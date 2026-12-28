/**
 * Praat Web — main application controller.
 * Wires audio decoding (WAV + NIST SPHERE), TextGrid parsing/editing, DSP contours,
 * high-DPI Canvas rendering, Web Audio playback, search, metrics, analytics, and exports.
 */

import { decodeAudioArrayBuffer } from './audio.js';
import {
  parseTextGrid,
  serializeTextGrid,
  textGridToCsv,
  parseMetricsCsv,
  classifyLabel,
  findChildIntervals,
  cloneTextGrid,
} from './textgrid.js';
import { computePitchContour, computeIntensityContour } from './dsp.js';
import { analyzeAlignment, measureIntervalAcoustics, getWordsAndPhonesTiers } from './analytics.js';
import { PraatRenderer } from './renderer.js';

// ---------- Application State ----------
const state = {
  samples: [], // [{ id, title, audioUrl/audioBlob, textGridUrl/textGridText, corpus, speaker, originalFormat, sampleRate, duration, metrics, oovCount }]
  sampleId: null,
  activeSample: null,

  audioCtx: null,
  audioBuffer: null,
  mono: null,
  sampleRate: 16000,
  duration: 0,
  originalFormat: 'RIFF_WAVE',

  textGrid: null,
  analysis: null,
  pitch: null,
  intensity: null,

  // View & selection
  viewStart: 0,
  viewEnd: 5,
  cursorTime: 0,
  selStart: null,
  selEnd: null,
  selectedInterval: null, // { tierIndex, index }
  hoverBoundary: null, // { tierIndex, boundaryIndex }

  // Playback
  isPlaying: false,
  playheadTime: 0,
  playStartCtxTime: 0,
  playOffset: 0,
  playEnd: 0,
  playRate: 1.0,
  loop: false,
  sourceNode: null,
  rafId: null,

  // DSP & visual toggles
  showSpec: true,
  showPitch: true,
  showIntensity: true,
  windowMs: 5,
  maxFreq: 5000,
  dynamicRange: 55,
  preEmphasis: true,
  colormap: 'praat',
  colorPhones: true,

  // Search & highlighting
  searchQuery: '',
  searchMatches: [], // [{ tierIndex, index, xmin, xmax, text }]
  searchCursor: -1,
  highlightPhone: null,
  phoneSort: 'count',

  // Editing & undo stack
  editMode: false,
  undoStack: [],
  redoStack: [],
  isDirty: false,
};

// ---------- DOM Elements ----------
const $ = (id) => document.getElementById(id);

const canvas = $('praat-canvas');
const canvasWrap = $('canvas-wrap');
const renderer = new PraatRenderer(canvas);
const inlineInput = $('inline-label-input');
const tooltip = $('hover-tooltip');
const loadingOverlay = $('loading-overlay');
const loadingText = $('loading-text');
const dropOverlay = $('drop-overlay');
const toastEl = $('toast');

// ---------- Utilities ----------
let toastTimer = null;
function showToast(msg, durationMs = 2400) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, durationMs);
}

function setLoading(show, text = 'Loading…') {
  loadingText.textContent = text;
  loadingOverlay.hidden = !show;
}

function ensureAudioCtx() {
  if (!state.audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    state.audioCtx = new AudioCtx();
  }
  if (state.audioCtx.state === 'suspended') {
    state.audioCtx.resume().catch(() => {});
  }
  return state.audioCtx;
}

function fmtSec(val, digits = 3) {
  if (!Number.isFinite(val)) return '—';
  return `${val.toFixed(digits)}s`;
}

function fmtMs(val) {
  if (!Number.isFinite(val)) return '—';
  return `${(val * 1000).toFixed(val < 0.01 ? 1 : 0)} ms`;
}

function clampView(start, end) {
  const dur = Math.max(0.01, state.duration);
  const minSpan = Math.min(dur, 0.05);
  let span = Math.max(minSpan, Math.min(dur, end - start));
  let s = Math.max(0, start);
  let e = s + span;
  if (e > dur) {
    e = dur;
    s = Math.max(0, e - span);
  }
  state.viewStart = s;
  state.viewEnd = e;
}

function renderAll() {
  renderer.render(state);
  updateReadouts();
}

function updateReadouts() {
  const t = state.isPlaying ? state.playheadTime : state.cursorTime;
  $('readout-time').textContent = fmtSec(t);

  const hasSel = state.selStart !== null && state.selEnd !== null && Math.abs(state.selEnd - state.selStart) > 0.0005;
  const dur = hasSel ? Math.abs(state.selEnd - state.selStart) : Math.max(0, state.viewEnd - state.viewStart);
  $('readout-dur').textContent = fmtSec(dur);

  $('status-view-range').textContent = `${state.viewStart.toFixed(3)} – ${state.viewEnd.toFixed(3)} s`;

  const oovPill = $('status-oov-pill');
  const oovCount = state.analysis ? state.analysis.oovItems.length : 0;
  if (oovCount > 0) {
    oovPill.textContent = `${oovCount} OOV / spn`;
    oovPill.hidden = false;
  } else {
    oovPill.hidden = true;
  }

  $('btn-undo').disabled = state.undoStack.length === 0;
  $('btn-redo').disabled = state.redoStack.length === 0;
}

// ---------- Loading Samples ----------
async function init() {
  bindEvents();
  handleResize();

  try {
    const res = await fetch('./public/samples/manifest.json');
    if (res.ok) {
      const data = await res.json();
      state.samples = (data.samples || []).map((s) => ({ ...s, oovCount: null }));
    }
  } catch (err) {
    console.warn('Could not load sample manifest:', err);
  }

  renderSampleList();

  if (state.samples.length > 0) {
    await loadSample(state.samples[0].id);
    // Background scan OOV counts for badges in the sample list
    preloadOovBadges();
  }
}

async function preloadOovBadges() {
  for (const s of state.samples) {
    if (s.oovCount !== null) continue;
    try {
      const text = s.textGridText ?? (s.textGridUrl ? await (await fetch(s.textGridUrl)).text() : null);
      if (!text) continue;
      const tg = parseTextGrid(text);
      const a = analyzeAlignment(tg, s.duration || tg.xmax);
      s.oovCount = a.oovItems.length;
    } catch {
      s.oovCount = 0;
    }
  }
  renderSampleList();
}

async function loadSample(sampleId) {
  const sample = state.samples.find((s) => s.id === sampleId);
  if (!sample) return;

  stopPlayback();
  hideInlineEditor();
  setLoading(true, `Loading ${sample.title}…`);

  try {
    const audioCtx = ensureAudioCtx();

    let rawAudioBuf;
    if (sample.audioArrayBuffer) {
      rawAudioBuf = sample.audioArrayBuffer.slice(0);
    } else {
      const resp = await fetch(sample.audioUrl);
      if (!resp.ok) throw new Error(`Failed to fetch audio (${resp.status})`);
      rawAudioBuf = await resp.arrayBuffer();
    }

    const decoded = await decodeAudioArrayBuffer(rawAudioBuf, audioCtx);

    let tg = null;
    if (sample.textGridText) {
      tg = parseTextGrid(sample.textGridText);
    } else if (sample.textGridUrl) {
      const tgResp = await fetch(sample.textGridUrl);
      if (tgResp.ok) {
        tg = parseTextGrid(await tgResp.text());
      }
    }

    state.sampleId = sample.id;
    state.activeSample = sample;
    state.audioBuffer = decoded.audioBuffer;
    state.mono = decoded.mono;
    state.sampleRate = decoded.audioBuffer.sampleRate;
    state.duration = decoded.audioBuffer.duration;
    state.originalFormat = sample.originalFormat || decoded.format;
    state.textGrid = tg;
    state.undoStack = [];
    state.redoStack = [];
    state.isDirty = false;
    state.selectedInterval = null;
    state.selStart = null;
    state.selEnd = null;
    state.cursorTime = 0;
    state.highlightPhone = null;

    // Initial zoom: show readable first 6.5s for long files, full duration for short utterances
    if (state.duration > 10) {
      state.viewStart = 0;
      state.viewEnd = Math.min(state.duration, 6.5);
    } else {
      state.viewStart = 0;
      state.viewEnd = state.duration;
    }

    // Update header
    $('active-file-name').textContent = sample.title;
    const fmtLabel = state.originalFormat === 'NIST_SPHERE' ? 'SPHERE→PCM' : state.originalFormat.replace('_', ' ');
    const nativeSr = sample.sampleRate || state.sampleRate;
    $('active-file-meta').textContent = `${(nativeSr / 1000).toFixed(1)} kHz · ${state.duration.toFixed(2)}s · ${fmtLabel}`;

    // Compute acoustic contours once per file
    loadingText.textContent = 'Computing pitch & intensity contours…';
    await new Promise((r) => requestAnimationFrame(r));
    state.pitch = computePitchContour(state.mono, state.sampleRate);
    state.intensity = computeIntensityContour(state.mono, state.sampleRate);

    recomputeAnalysis();
    if (sample.oovCount === null && state.analysis) {
      sample.oovCount = state.analysis.oovItems.length;
    }

    renderer.invalidateSpectrogram();
    updateSearchMatches();
    renderSampleList();
    renderMfaMetrics();
    renderInspectorPanel();
    renderAnalyticsPanel();
    renderAll();
  } catch (err) {
    console.error(err);
    showToast(`Error: ${err.message}`, 4000);
  } finally {
    setLoading(false);
  }
}

function recomputeAnalysis() {
  state.analysis = state.textGrid ? analyzeAlignment(state.textGrid, state.duration) : null;
}

// ---------- File Drag & Drop / Open ----------
async function handleUserFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  const audioExts = /\.(wav|sph|mp3|ogg|flac|m4a)$/i;
  const tgExt = /\.textgrid$/i;
  const csvExt = /\.csv$/i;

  const audioFiles = files.filter((f) => audioExts.test(f.name));
  const tgFiles = files.filter((f) => tgExt.test(f.name));
  const csvFiles = files.filter((f) => csvExt.test(f.name));

  let importedMetrics = {};
  for (const cf of csvFiles) {
    const parsed = parseMetricsCsv(await cf.text());
    importedMetrics = { ...importedMetrics, ...parsed };
  }

  // Attach imported metrics to matching existing samples
  if (Object.keys(importedMetrics).length > 0) {
    for (const s of state.samples) {
      const m = importedMetrics[s.id.toLowerCase()];
      if (m) s.metrics = m;
    }
    showToast(`Loaded metrics for ${Object.keys(importedMetrics).length} file(s).`);
  }

  const tgMap = new Map();
  for (const tf of tgFiles) {
    const stem = tf.name.replace(/\.[^.]+$/, '').toLowerCase();
    tgMap.set(stem, await tf.text());
  }

  // If user dropped only a TextGrid onto the currently active recording, attach it directly
  if (audioFiles.length === 0 && tgFiles.length === 1 && state.activeSample) {
    const text = await tgFiles[0].text();
    try {
      const tg = parseTextGrid(text);
      state.textGrid = tg;
      state.activeSample.textGridText = text;
      state.undoStack = [];
      state.redoStack = [];
      state.selectedInterval = null;
      recomputeAnalysis();
      state.activeSample.oovCount = state.analysis.oovItems.length;
      renderSampleList();
      renderInspectorPanel();
      renderAnalyticsPanel();
      updateSearchMatches();
      renderAll();
      showToast(`Attached ${tgFiles[0].name} to ${state.activeSample.title}`);
    } catch (err) {
      showToast(`Invalid TextGrid: ${err.message}`, 3500);
    }
    return;
  }

  let firstNewId = null;
  for (const af of audioFiles) {
    const stem = af.name.replace(/\.[^.]+$/, '');
    const stemLower = stem.toLowerCase();
    const buf = await af.arrayBuffer();
    const tgText = tgMap.get(stemLower) || (tgFiles.length === 1 && audioFiles.length === 1 ? await tgFiles[0].text() : null);

    const existingIdx = state.samples.findIndex((s) => s.id.toLowerCase() === stemLower);
    const id = existingIdx >= 0 ? state.samples[existingIdx].id : `local_${stemLower}_${Date.now()}`;
    const entry = {
      id,
      title: stem,
      audioArrayBuffer: buf,
      textGridText: tgText,
      corpus: 'Local File',
      speaker: 'custom',
      originalFormat: 'LOCAL',
      sampleRate: 0,
      duration: 0,
      metrics: importedMetrics[stemLower] || null,
      oovCount: null,
    };

    if (existingIdx >= 0) state.samples[existingIdx] = entry;
    else state.samples.unshift(entry);

    if (!firstNewId) firstNewId = id;
  }

  if (firstNewId) {
    await loadSample(firstNewId);
    showToast(`Opened ${audioFiles.length} audio file(s).`);
  } else if (Object.keys(importedMetrics).length > 0) {
    renderMfaMetrics();
  }
}

// ---------- Playback Engine ----------
function togglePlay(mode = 'auto') {
  if (state.isPlaying) {
    stopPlayback();
    return;
  }
  if (!state.audioBuffer) return;

  const hasSel =
    state.selStart !== null &&
    state.selEnd !== null &&
    Math.abs(state.selEnd - state.selStart) > 0.005;

  let start, end;
  if (mode === 'visible') {
    start = state.viewStart;
    end = state.viewEnd;
  } else if (hasSel) {
    start = Math.min(state.selStart, state.selEnd);
    end = Math.max(state.selStart, state.selEnd);
  } else {
    start = state.viewStart;
    end = state.viewEnd;
  }

  playRange(start, end);
}

function playRange(start, end) {
  stopPlayback();
  if (!state.audioBuffer) return;

  const s = Math.max(0, Math.min(state.duration - 0.01, start));
  const e = Math.max(s + 0.01, Math.min(state.duration, end));

  const ctx = ensureAudioCtx();
  const src = ctx.createBufferSource();
  src.buffer = state.audioBuffer;
  src.playbackRate.value = state.playRate;
  if (state.loop) {
    src.loop = true;
    src.loopStart = s;
    src.loopEnd = e;
  }
  src.connect(ctx.destination);

  state.sourceNode = src;
  state.isPlaying = true;
  state.playOffset = s;
  state.playEnd = e;
  state.playheadTime = s;
  state.playStartCtxTime = ctx.currentTime;

  src.onended = () => {
    if (state.sourceNode === src && !state.loop) {
      stopPlayback();
    }
  };

  if (state.loop) src.start(0, s);
  else src.start(0, s, e - s);

  $('icon-play').hidden = true;
  $('icon-stop').hidden = false;
  $('play-label').textContent = 'Stop';

  const tick = () => {
    if (!state.isPlaying) return;
    const elapsed = (ctx.currentTime - state.playStartCtxTime) * state.playRate;
    const span = state.playEnd - state.playOffset;
    if (state.loop) {
      state.playheadTime = state.playOffset + (elapsed % span);
    } else {
      state.playheadTime = Math.min(state.playEnd, state.playOffset + elapsed);
      if (state.playheadTime >= state.playEnd - 0.002) {
        stopPlayback();
        return;
      }
    }
    renderer.render(state);
    updateReadouts();
    state.rafId = requestAnimationFrame(tick);
  };
  state.rafId = requestAnimationFrame(tick);
}

function stopPlayback() {
  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }
  if (state.sourceNode) {
    try {
      state.sourceNode.onended = null;
      state.sourceNode.stop();
      state.sourceNode.disconnect();
    } catch {
      // Ignore already-stopped nodes
    }
    state.sourceNode = null;
  }
  state.isPlaying = false;
  $('icon-play').hidden = false;
  $('icon-stop').hidden = true;
  $('play-label').textContent = 'Play';
  renderAll();
}

// ---------- Zoom & Navigation ----------
function zoomBy(factor, anchorTime = null) {
  const span = state.viewEnd - state.viewStart;
  const newSpan = Math.max(0.05, Math.min(state.duration, span * factor));
  const anchor = anchorTime !== null ? anchorTime : (state.viewStart + state.viewEnd) / 2;
  const rel = (anchor - state.viewStart) / Math.max(0.0001, span);
  clampView(anchor - rel * newSpan, anchor + (1 - rel) * newSpan);
  renderAll();
}

function zoomToSelection() {
  if (state.selStart === null || state.selEnd === null) return;
  const s = Math.min(state.selStart, state.selEnd);
  const e = Math.max(state.selStart, state.selEnd);
  if (e - s < 0.005) return;
  const pad = Math.max(0.02, (e - s) * 0.12);
  clampView(s - pad, e + pad);
  renderAll();
}

function jumpToRange(xmin, xmax, selectInfo = null, autoZoom = true) {
  state.selStart = xmin;
  state.selEnd = xmax;
  state.cursorTime = xmin;
  if (selectInfo) {
    state.selectedInterval = selectInfo;
  }
  if (autoZoom) {
    const dur = Math.max(0.05, xmax - xmin);
    const pad = Math.max(0.45, dur * 1.4);
    clampView(xmin - pad, xmax + pad);
  }
  renderInspectorPanel();
  renderAll();
}

// ---------- Search ----------
function updateSearchMatches() {
  const q = state.searchQuery.trim().toLowerCase();
  state.searchMatches = [];
  state.searchCursor = -1;
  const countEl = $('search-count');

  if (!q || !state.textGrid) {
    countEl.hidden = true;
    return;
  }

  state.textGrid.tiers.forEach((tier, tierIndex) => {
    if (tier.type !== 'IntervalTier') return;
    tier.intervals.forEach((iv, index) => {
      if (iv.text.toLowerCase().includes(q)) {
        state.searchMatches.push({ tierIndex, index, xmin: iv.xmin, xmax: iv.xmax, text: iv.text });
      }
    });
  });

  state.searchMatches.sort((a, b) => a.xmin - b.xmin);
  countEl.hidden = false;
  countEl.textContent = state.searchMatches.length > 0 ? `0/${state.searchMatches.length}` : '0/0';
}

function stepSearchMatch(dir = 1) {
  if (state.searchMatches.length === 0) return;
  state.searchCursor =
    (state.searchCursor + dir + state.searchMatches.length) % state.searchMatches.length;
  const m = state.searchMatches[state.searchCursor];
  $('search-count').textContent = `${state.searchCursor + 1}/${state.searchMatches.length}`;
  jumpToRange(m.xmin, m.xmax, { tierIndex: m.tierIndex, index: m.index }, true);
}

// ---------- Undo / Redo & TextGrid Editing ----------
function pushUndoSnapshot() {
  if (!state.textGrid) return;
  state.undoStack.push(cloneTextGrid(state.textGrid));
  if (state.undoStack.length > 50) state.undoStack.shift();
  state.redoStack = [];
  state.isDirty = true;
}

function undo() {
  if (state.undoStack.length === 0) return;
  state.redoStack.push(cloneTextGrid(state.textGrid));
  state.textGrid = state.undoStack.pop();
  state.selectedInterval = null;
  recomputeAnalysis();
  renderInspectorPanel();
  renderAnalyticsPanel();
  updateSearchMatches();
  renderAll();
  showToast('Undid last edit');
}

function redo() {
  if (state.redoStack.length === 0) return;
  state.undoStack.push(cloneTextGrid(state.textGrid));
  state.textGrid = state.redoStack.pop();
  state.selectedInterval = null;
  recomputeAnalysis();
  renderInspectorPanel();
  renderAnalyticsPanel();
  updateSearchMatches();
  renderAll();
  showToast('Redid edit');
}

function splitSelectedIntervalAtCursor() {
  if (!state.selectedInterval || !state.textGrid) return;
  const { tierIndex, index } = state.selectedInterval;
  const tier = state.textGrid.tiers[tierIndex];
  if (!tier || tier.type !== 'IntervalTier') return;
  const iv = tier.intervals[index];
  const t = state.cursorTime;
  if (!iv || t <= iv.xmin + 0.01 || t >= iv.xmax - 0.01) {
    showToast('Place cursor inside the selected interval first.');
    return;
  }

  pushUndoSnapshot();
  const right = {
    id: `${tierIndex}-${Date.now()}`,
    xmin: t,
    xmax: iv.xmax,
    text: '',
  };
  iv.xmax = t;
  tier.intervals.splice(index + 1, 0, right);
  recomputeAnalysis();
  renderInspectorPanel();
  renderAnalyticsPanel();
  renderAll();
  showToast('Split interval at cursor');
}

function mergeSelectedWithNext() {
  if (!state.selectedInterval || !state.textGrid) return;
  const { tierIndex, index } = state.selectedInterval;
  const tier = state.textGrid.tiers[tierIndex];
  if (!tier || tier.type !== 'IntervalTier') return;
  if (index >= tier.intervals.length - 1) {
    showToast('No next interval to merge with.');
    return;
  }

  pushUndoSnapshot();
  const cur = tier.intervals[index];
  const nxt = tier.intervals[index + 1];
  cur.xmax = nxt.xmax;
  cur.text = [cur.text, nxt.text].filter(Boolean).join(' ').trim();
  tier.intervals.splice(index + 1, 1);
  state.selStart = cur.xmin;
  state.selEnd = cur.xmax;
  recomputeAnalysis();
  renderInspectorPanel();
  renderAnalyticsPanel();
  renderAll();
  showToast('Merged with next interval');
}

let inlineEditTarget = null;
function openInlineEditor(tierIndex, index) {
  const tier = state.textGrid?.tiers[tierIndex];
  const box = renderer.layout.tiers.find((b) => b.tierIndex === tierIndex);
  if (!tier || tier.type !== 'IntervalTier' || !box) return;
  const iv = tier.intervals[index];
  if (!iv) return;

  const x1 = Math.max(renderer.layout.plotX, renderer.timeToX(iv.xmin, state));
  const x2 = Math.min(renderer.layout.plotX + renderer.layout.plotW, renderer.timeToX(iv.xmax, state));
  const w = Math.max(76, x2 - x1);

  inlineEditTarget = { tierIndex, index };
  inlineInput.value = iv.text;
  inlineInput.style.left = `${Math.max(4, Math.min(renderer.width - w - 4, (x1 + x2 - w) / 2))}px`;
  inlineInput.style.top = `${box.y + Math.floor((box.h - 28) / 2)}px`;
  inlineInput.style.width = `${w}px`;
  inlineInput.style.height = '28px';
  inlineInput.hidden = false;
  inlineInput.focus();
  inlineInput.select();
}

function commitInlineEditor() {
  if (!inlineEditTarget || inlineInput.hidden) return;
  const { tierIndex, index } = inlineEditTarget;
  const iv = state.textGrid?.tiers[tierIndex]?.intervals[index];
  if (iv && iv.text !== inlineInput.value) {
    pushUndoSnapshot();
    iv.text = inlineInput.value;
    recomputeAnalysis();
    if (state.activeSample) state.activeSample.oovCount = state.analysis.oovItems.length;
    updateSearchMatches();
    renderSampleList();
    renderInspectorPanel();
    renderAnalyticsPanel();
  }
  hideInlineEditor();
  renderAll();
}

function hideInlineEditor() {
  inlineEditTarget = null;
  inlineInput.hidden = true;
}

// ---------- Sidebar Rendering ----------
function renderSampleList() {
  const list = $('sample-list');
  $('sample-count').textContent = `${state.samples.length}`;
  list.innerHTML = '';

  for (const s of state.samples) {
    const btn = document.createElement('button');
    btn.className = `sample-item ${s.id === state.sampleId ? 'is-active' : ''}`;
    btn.type = 'button';
    const fmt = s.originalFormat === 'NIST_SPHERE' ? 'SPHERE' : s.originalFormat === 'LOCAL' ? 'LOCAL' : 'WAV';
    const oovBadge =
      s.oovCount && s.oovCount > 0 ? `<span class="tag-oov">${s.oovCount} spn</span>` : '';

    btn.innerHTML = `
      <div class="sample-top">
        <span class="sample-title mono">${escapeHtml(s.title)}</span>
        <span class="tag-fmt">${fmt}</span>
      </div>
      <div class="sample-sub">
        <span>${escapeHtml(s.speaker || 'unknown')}</span>
        <span class="mono">${s.duration ? `${s.duration.toFixed(2)}s` : '—'}</span>
        ${oovBadge}
      </div>
    `;
    btn.addEventListener('click', () => loadSample(s.id));
    list.appendChild(btn);
  }
}

function renderMfaMetrics() {
  const grid = $('mfa-metrics-grid');
  const note = $('mfa-speaker-note');
  const m = state.activeSample?.metrics;

  if (!m) {
    note.textContent = '';
    grid.innerHTML = `<div class="empty-note" style="grid-column:1/-1">No MFA alignment CSV loaded for this file. Drop <code>alignment_analysis.csv</code> anywhere to view scores.</div>`;
    return;
  }

  note.textContent = `MFA spk: ${m.speaker_mfa}`;
  const cards = [
    ['SNR', Number.isFinite(m.snr) ? `${m.snr.toFixed(2)} dB` : '—'],
    ['Overall LL', Number.isFinite(m.overall_log_likelihood) ? m.overall_log_likelihood.toFixed(2) : '—'],
    ['Speech LL', Number.isFinite(m.speech_log_likelihood) ? m.speech_log_likelihood.toFixed(2) : '—'],
    ['Phone Dur Dev', Number.isFinite(m.phone_duration_deviation) ? m.phone_duration_deviation.toFixed(2) : '—'],
  ];

  grid.innerHTML = cards
    .map(
      ([k, v]) => `
      <div class="metric-card">
        <div class="metric-label">${k}</div>
        <div class="metric-val mono">${v}</div>
      </div>`
    )
    .join('');
}

function renderInspectorPanel() {
  const details = $('selected-details');
  const playBtn = $('btn-play-selected');
  const editActions = $('edit-actions-section');
  editActions.hidden = !state.editMode;

  let selStart = null;
  let selEnd = null;
  let ivInfo = null;

  if (state.selectedInterval && state.textGrid) {
    const tier = state.textGrid.tiers[state.selectedInterval.tierIndex];
    const iv = tier?.type === 'IntervalTier' ? tier.intervals[state.selectedInterval.index] : null;
    if (iv) {
      selStart = iv.xmin;
      selEnd = iv.xmax;
      ivInfo = { tier, iv, tierIndex: state.selectedInterval.tierIndex, index: state.selectedInterval.index };
    }
  } else if (state.selStart !== null && state.selEnd !== null && Math.abs(state.selEnd - state.selStart) > 0.002) {
    selStart = Math.min(state.selStart, state.selEnd);
    selEnd = Math.max(state.selStart, state.selEnd);
  }

  if (selStart === null || selEnd === null || !state.mono) {
    playBtn.hidden = true;
    details.innerHTML = `<div class="empty-note">Click any word, phone, or drag a selection on the canvas to inspect its timing, child phones, and acoustics.</div>`;
  } else {
    playBtn.hidden = false;
    const dur = selEnd - selStart;
    const ac = measureIntervalAcoustics(selStart, selEnd, state.mono, state.sampleRate, state.pitch, state.intensity);

    let headerHtml = `<div class="sel-header"><span class="sel-label mono">Selection</span><span class="sel-tier">Custom</span></div>`;
    let childrenHtml = '';

    if (ivInfo) {
      const { tier, iv } = ivInfo;
      const cat = classifyLabel(iv.text, tier.name);
      const { phoneTier } = getWordsAndPhonesTiers(state.textGrid);
      const isWordTier = /word|orth|text/i.test(tier.name);
      const children = isWordTier && phoneTier ? findChildIntervals(iv, phoneTier) : [];
      const hasSpn = children.some((c) => classifyLabel(c.text, phoneTier.name) === 'oov');
      const isOov = cat === 'oov' || hasSpn;

      headerHtml = `
        <div class="sel-header">
          <span class="sel-label ${isWordTier ? '' : 'mono'}">${escapeHtml(iv.text || '(silence)')}</span>
          <span class="sel-tier ${isOov ? 'is-oov' : ''}">${isOov ? 'OOV / spn' : escapeHtml(tier.name)}</span>
        </div>
      `;

      if (children.length > 0) {
        childrenHtml = `
          <div class="micro-help" style="margin-top:8px">Aligned phones (${children.length}):</div>
          <div class="child-phones" id="child-phone-chips"></div>
        `;
      }
    }

    details.innerHTML = `
      ${headerHtml}
      <div class="metric-grid">
        <div class="metric-card"><div class="metric-label">Start</div><div class="metric-val mono">${selStart.toFixed(3)}s</div></div>
        <div class="metric-card"><div class="metric-label">End</div><div class="metric-val mono">${selEnd.toFixed(3)}s</div></div>
        <div class="metric-card"><div class="metric-label">Duration</div><div class="metric-val mono">${fmtMs(dur)}</div></div>
        <div class="metric-card"><div class="metric-label">RMS Level</div><div class="metric-val mono">${ac.rmsDb.toFixed(1)} dB</div></div>
        <div class="metric-card"><div class="metric-label">Mean F0</div><div class="metric-val mono">${ac.meanF0 ? `${ac.meanF0.toFixed(0)} Hz` : 'Unvoiced'}</div></div>
        <div class="metric-card"><div class="metric-label">Mean Int</div><div class="metric-val mono">${ac.meanIntensity ? `${ac.meanIntensity.toFixed(1)} dB` : '—'}</div></div>
      </div>
      ${childrenHtml}
    `;

    // Attach clickable child phone chips
    const chipsContainer = $('child-phone-chips');
    if (chipsContainer && ivInfo) {
      const { phoneTier } = getWordsAndPhonesTiers(state.textGrid);
      const phoneTierIndex = state.textGrid.tiers.indexOf(phoneTier);
      const children = findChildIntervals(ivInfo.iv, phoneTier);
      for (const ch of children) {
        const chIdx = phoneTier.intervals.indexOf(ch);
        const btn = document.createElement('button');
        btn.type = 'button';
        const isSpn = classifyLabel(ch.text, phoneTier.name) === 'oov';
        btn.className = `phone-chip mono ${isSpn ? 'is-oov' : ''}`;
        btn.textContent = `${ch.text || 'sil'} ${Math.round((ch.xmax - ch.xmin) * 1000)}`;
        btn.title = `${ch.text || '(silence)'} · ${fmtMs(ch.xmax - ch.xmin)} (click to play)`;
        btn.addEventListener('click', () => {
          jumpToRange(ch.xmin, ch.xmax, { tierIndex: phoneTierIndex, index: chIdx }, false);
          playRange(ch.xmin, ch.xmax);
        });
        chipsContainer.appendChild(btn);
      }
    }
  }

  // Flagged OOV / spn list
  const oovList = $('oov-list');
  const oovs = state.analysis ? state.analysis.oovItems : [];
  $('oov-count').textContent = `${oovs.length}`;
  if (oovs.length === 0) {
    oovList.innerHTML = `<div class="empty-note">No OOV or <code>spn</code> tokens in this file.</div>`;
  } else {
    oovList.innerHTML = '';
    for (const item of oovs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'jump-item is-oov';
      btn.innerHTML = `
        <div class="jump-main">
          <span class="jump-title mono">${escapeHtml(item.label)}</span>
          <span class="jump-sub">${escapeHtml(item.reason)} · ${fmtMs(item.duration)}</span>
        </div>
        <span class="jump-time mono">${item.xmin.toFixed(2)}s</span>
      `;
      btn.addEventListener('click', () => {
        const sel = item.tierIndex >= 0 ? { tierIndex: item.tierIndex, index: item.index } : null;
        jumpToRange(item.xmin, item.xmax, sel, true);
        playRange(Math.max(0, item.xmin - 0.15), Math.min(state.duration, item.xmax + 0.15));
      });
      oovList.appendChild(btn);
    }
  }

  // Longest pauses list
  const pauseList = $('pause-list');
  const pauses = state.analysis ? state.analysis.pauses.slice(0, 6) : [];
  $('pause-count').textContent = `${state.analysis ? state.analysis.pauses.length : 0}`;
  if (pauses.length === 0) {
    pauseList.innerHTML = `<div class="empty-note">No internal pauses ≥ 80 ms detected.</div>`;
  } else {
    pauseList.innerHTML = '';
    for (const p of pauses) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'jump-item';
      btn.innerHTML = `
        <div class="jump-main">
          <span class="jump-title">Pause</span>
          <span class="jump-sub">${fmtMs(p.duration)}</span>
        </div>
        <span class="jump-time mono">${p.xmin.toFixed(2)}s</span>
      `;
      btn.addEventListener('click', () => {
        const sel = p.tierIndex >= 0 ? { tierIndex: p.tierIndex, index: p.index } : null;
        jumpToRange(p.xmin, p.xmax, sel, true);
      });
      pauseList.appendChild(btn);
    }
  }
}

function renderAnalyticsPanel() {
  const summaryGrid = $('summary-metrics-grid');
  const chart = $('phone-chart');
  const outlierList = $('outlier-list');
  const a = state.analysis;

  if (!a) {
    summaryGrid.innerHTML = `<div class="empty-note" style="grid-column:1/-1">Load a TextGrid to compute speaking rate and phone statistics.</div>`;
    chart.innerHTML = '';
    outlierList.innerHTML = '';
    $('outlier-count').textContent = '0';
    return;
  }

  summaryGrid.innerHTML = [
    ['Words', `${a.wordCount}`],
    ['Phones', `${a.phoneCount}`],
    ['Words / sec', a.wordsPerSec.toFixed(2)],
    ['Phones / sec', a.phonesPerSec.toFixed(2)],
  ]
    .map(
      ([k, v]) => `
      <div class="metric-card">
        <div class="metric-label">${k}</div>
        <div class="metric-val mono">${v}</div>
      </div>`
    )
    .join('');

  const pctSpeech = Math.round(a.speechRatio * 100);
  $('ratio-speech').style.width = `${pctSpeech}%`;
  $('legend-speech').textContent = `Speech ${pctSpeech}% (${a.speechDur.toFixed(1)}s)`;
  $('legend-silence').textContent = `Silence ${100 - pctSpeech}% (${a.silenceDur.toFixed(1)}s)`;

  // Phone distribution chart
  const sortBy = state.phoneSort;
  const sorted = [...a.phoneStats].sort((x, y) =>
    sortBy === 'mean' ? y.mean - x.mean : y.count - x.count || y.mean - x.mean
  );
  const top = sorted.slice(0, 16);
  const maxVal = top.reduce((mx, item) => Math.max(mx, sortBy === 'mean' ? item.mean : item.count), 1);

  chart.innerHTML = '';
  for (const item of top) {
    const val = sortBy === 'mean' ? item.mean : item.count;
    const widthPct = Math.max(4, Math.round((val / maxVal) * 100));
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `phone-bar-row ${state.highlightPhone === item.label ? 'is-active' : ''}`;
    row.style.background = state.highlightPhone === item.label ? '' : 'transparent';
    row.title = `${item.label}: ${item.count}×, avg ${fmtMs(item.mean)}, median ${fmtMs(item.median)}`;
    const fillClass = item.category === 'vowel' ? 'is-vowel' : item.category === 'oov' ? 'is-oov' : '';
    row.innerHTML = `
      <span class="phone-bar-label mono">${escapeHtml(item.label)}</span>
      <span class="phone-bar-track"><span class="phone-bar-fill ${fillClass}" style="display:block;width:${widthPct}%"></span></span>
      <span class="phone-bar-val mono">${sortBy === 'mean' ? `${Math.round(item.mean * 1000)}ms` : `${item.count}×`}</span>
    `;
    row.addEventListener('click', () => {
      state.highlightPhone = state.highlightPhone === item.label ? null : item.label;
      renderAnalyticsPanel();
      renderAll();
    });
    chart.appendChild(row);
  }

  // Outliers list
  $('outlier-count').textContent = `${a.outliers.length}`;
  if (a.outliers.length === 0) {
    outlierList.innerHTML = `<div class="empty-note">No extreme duration outliers (|z| ≥ 2).</div>`;
  } else {
    outlierList.innerHTML = '';
    for (const o of a.outliers.slice(0, 8)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'jump-item';
      const sign = o.z > 0 ? '+' : '';
      btn.innerHTML = `
        <div class="jump-main">
          <span class="jump-title mono">${escapeHtml(o.label)} <small style="color:var(--ink-subtle)">(${sign}${o.z.toFixed(1)}σ)</small></span>
          <span class="jump-sub">${Math.round(o.duration * 1000)} ms vs avg ${Math.round(o.mean * 1000)} ms</span>
        </div>
        <span class="jump-time mono">${o.xmin.toFixed(2)}s</span>
      `;
      btn.addEventListener('click', () => {
        const sel = o.tierIndex >= 0 ? { tierIndex: o.tierIndex, index: o.index } : null;
        jumpToRange(o.xmin, o.xmax, sel, true);
        playRange(Math.max(0, o.xmin - 0.1), Math.min(state.duration, o.xmax + 0.1));
      });
      outlierList.appendChild(btn);
    }
  }
}

function switchTab(tabName) {
  document.querySelectorAll('.stab').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  ['corpus', 'inspector', 'analytics'].forEach((name) => {
    $(`panel-${name}`).hidden = name !== tabName;
  });
}

// ---------- Canvas Interaction ----------
let dragState = null;

function hitTestCanvas(x, y) {
  const L = renderer.layout;
  if (y >= L.minimap.y && y <= L.minimap.y + L.minimap.h) {
    return { zone: 'minimap' };
  }
  if (y >= L.ruler.y && y <= L.ruler.y + L.ruler.h) {
    return { zone: 'ruler' };
  }
  if (y >= L.waveform.y && y <= L.waveform.y + L.waveform.h) {
    return { zone: 'waveform' };
  }
  if (state.showSpec && y >= L.spectrogram.y && y <= L.spectrogram.y + L.spectrogram.h) {
    return { zone: 'spectrogram' };
  }
  for (const box of L.tiers) {
    if (y >= box.y && y <= box.y + box.h) {
      return { zone: 'tier', tierBox: box };
    }
  }
  return { zone: 'none' };
}

function findBoundaryNear(tierBox, x) {
  const tier = state.textGrid?.tiers[tierBox.tierIndex];
  if (!tier || tier.type !== 'IntervalTier') return null;
  for (let i = 1; i < tier.intervals.length; i++) {
    const bx = renderer.timeToX(tier.intervals[i].xmin, state);
    if (Math.abs(x - bx) <= 6) return i;
  }
  return null;
}

function findIntervalAt(tierIndex, time) {
  const tier = state.textGrid?.tiers[tierIndex];
  if (!tier || tier.type !== 'IntervalTier') return -1;
  for (let i = 0; i < tier.intervals.length; i++) {
    if (time >= tier.intervals[i].xmin && time <= tier.intervals[i].xmax) return i;
  }
  return -1;
}

function onCanvasPointerDown(e) {
  if (e.button !== 0 || !state.mono) return;
  commitInlineEditor();
  canvas.focus();

  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  const hit = hitTestCanvas(x, y);

  if (hit.zone === 'minimap' && x >= renderer.layout.plotX && x <= renderer.layout.plotX + renderer.layout.plotW) {
    const t = renderer.minimapXToTime(x, state);
    const span = state.viewEnd - state.viewStart;
    const vx1 = renderer.layout.plotX + (state.viewStart / state.duration) * renderer.layout.plotW;
    const vx2 = renderer.layout.plotX + (state.viewEnd / state.duration) * renderer.layout.plotW;
    if (x >= vx1 && x <= vx2) {
      dragState = { type: 'minimap-pan', startX: x, origStart: state.viewStart, span };
    } else {
      clampView(t - span / 2, t + span / 2);
      renderAll();
      dragState = { type: 'minimap-pan', startX: x, origStart: state.viewStart, span };
    }
    canvas.setPointerCapture(e.pointerId);
    return;
  }

  if (x < renderer.layout.plotX || x > renderer.layout.plotX + renderer.layout.plotW) return;
  const t = renderer.xToTime(x, state);

  if (hit.zone === 'tier') {
    const ti = hit.tierBox.tierIndex;
    if (state.editMode) {
      const bIdx = findBoundaryNear(hit.tierBox, x);
      if (bIdx !== null) {
        pushUndoSnapshot();
        dragState = { type: 'boundary', tierIndex: ti, boundaryIndex: bIdx };
        canvas.setPointerCapture(e.pointerId);
        return;
      }
    }
    const idx = findIntervalAt(ti, t);
    if (idx >= 0) {
      const iv = state.textGrid.tiers[ti].intervals[idx];
      state.selectedInterval = { tierIndex: ti, index: idx };
      state.selStart = iv.xmin;
      state.selEnd = iv.xmax;
      state.cursorTime = t;
      renderInspectorPanel();
      renderAll();
    }
    return;
  }

  // Waveform / Spectrogram / Ruler: click places cursor, drag selects range
  state.selectedInterval = null;
  state.cursorTime = t;
  state.selStart = t;
  state.selEnd = t;
  dragState = { type: 'select', anchor: t };
  canvas.setPointerCapture(e.pointerId);
  renderAll();
}

function onCanvasPointerMove(e) {
  if (!state.mono) return;
  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  const L = renderer.layout;

  if (dragState) {
    if (dragState.type === 'minimap-pan') {
      const dx = x - dragState.startX;
      const dt = (dx / L.plotW) * state.duration;
      clampView(dragState.origStart + dt, dragState.origStart + dt + dragState.span);
      renderAll();
    } else if (dragState.type === 'select') {
      const t = renderer.xToTime(x, state);
      state.selEnd = t;
      state.cursorTime = t;
      renderAll();
    } else if (dragState.type === 'boundary') {
      const tier = state.textGrid.tiers[dragState.tierIndex];
      const b = dragState.boundaryIndex;
      const left = tier.intervals[b - 1];
      const right = tier.intervals[b];
      const minDur = 0.005;
      const t = Math.max(left.xmin + minDur, Math.min(right.xmax - minDur, renderer.xToTime(x, state)));
      left.xmax = t;
      right.xmin = t;
      state.cursorTime = t;
      renderAll();
    }
    return;
  }

  // Hover updates
  const hit = hitTestCanvas(x, y);
  const inPlot = x >= L.plotX && x <= L.plotX + L.plotW;

  if (hit.zone === 'spectrogram' && inPlot) {
    const effMax = Math.min(state.maxFreq, state.sampleRate / 2);
    const freq = Math.round(((L.spectrogram.y + L.spectrogram.h - y) / L.spectrogram.h) * effMax);
    $('status-cursor-freq').textContent = `${freq} Hz`;
  } else {
    $('status-cursor-freq').textContent = '—';
  }

  let newHoverBoundary = null;
  if (hit.zone === 'tier' && inPlot && state.editMode) {
    const bIdx = findBoundaryNear(hit.tierBox, x);
    if (bIdx !== null) {
      newHoverBoundary = { tierIndex: hit.tierBox.tierIndex, boundaryIndex: bIdx };
      canvas.style.cursor = 'col-resize';
    } else {
      canvas.style.cursor = 'pointer';
    }
  } else if (hit.zone === 'minimap' && inPlot) {
    canvas.style.cursor = 'grab';
  } else if (hit.zone === 'tier' && inPlot) {
    canvas.style.cursor = 'pointer';
  } else {
    canvas.style.cursor = 'crosshair';
  }

  const prev = state.hoverBoundary;
  if (prev?.tierIndex !== newHoverBoundary?.tierIndex || prev?.boundaryIndex !== newHoverBoundary?.boundaryIndex) {
    state.hoverBoundary = newHoverBoundary;
    renderAll();
  }

  // Tooltip on tier hover
  if (hit.zone === 'tier' && inPlot && state.textGrid) {
    const t = renderer.xToTime(x, state);
    const idx = findIntervalAt(hit.tierBox.tierIndex, t);
    if (idx >= 0) {
      const tier = state.textGrid.tiers[hit.tierBox.tierIndex];
      const iv = tier.intervals[idx];
      const durMs = ((iv.xmax - iv.xmin) * 1000).toFixed(0);
      tooltip.textContent = `${iv.text || '(sil)'} · ${iv.xmin.toFixed(3)}–${iv.xmax.toFixed(3)}s (${durMs} ms)`;
      tooltip.style.left = `${Math.min(renderer.width - 210, Math.max(8, x + 12))}px`;
      tooltip.style.top = `${Math.max(8, hit.tierBox.y - 26)}px`;
      tooltip.hidden = false;
      return;
    }
  }
  tooltip.hidden = true;
}

function onCanvasPointerUp(e) {
  if (!dragState) return;
  const type = dragState.type;
  dragState = null;
  if (canvas.hasPointerCapture(e.pointerId)) {
    canvas.releasePointerCapture(e.pointerId);
  }
  if (type === 'select') {
    if (state.selStart !== null && state.selEnd !== null && Math.abs(state.selEnd - state.selStart) < 0.004) {
      state.selStart = null;
      state.selEnd = null;
    }
    renderInspectorPanel();
    renderAll();
  } else if (type === 'boundary') {
    recomputeAnalysis();
    renderInspectorPanel();
    renderAnalyticsPanel();
    renderAll();
  }
}

function onCanvasDoubleClick(e) {
  if (!state.mono || !state.textGrid) return;
  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  const hit = hitTestCanvas(x, y);
  if (hit.zone !== 'tier') return;

  const t = renderer.xToTime(x, state);
  const idx = findIntervalAt(hit.tierBox.tierIndex, t);
  if (idx < 0) return;
  const iv = state.textGrid.tiers[hit.tierBox.tierIndex].intervals[idx];

  if (state.editMode) {
    openInlineEditor(hit.tierBox.tierIndex, idx);
  } else {
    state.selectedInterval = { tierIndex: hit.tierBox.tierIndex, index: idx };
    state.selStart = iv.xmin;
    state.selEnd = iv.xmax;
    renderInspectorPanel();
    playRange(iv.xmin, iv.xmax);
  }
}

function onCanvasWheel(e) {
  if (!state.mono) return;
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const span = state.viewEnd - state.viewStart;

  if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    const dt = (delta / 400) * span;
    clampView(state.viewStart + dt, state.viewEnd + dt);
    renderAll();
  } else {
    const anchor = renderer.xToTime(x, state);
    const factor = e.deltaY < 0 ? 0.78 : 1.28;
    zoomBy(factor, anchor);
  }
}

// ---------- Exports ----------
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportTextGrid() {
  if (!state.textGrid) {
    showToast('No TextGrid loaded to export.');
    return;
  }
  const content = serializeTextGrid(state.textGrid);
  const name = `${state.activeSample?.title || 'alignment'}.TextGrid`;
  downloadBlob(new Blob([content], { type: 'text/plain;charset=utf-8' }), name);
  showToast(`Exported ${name}`);
}

function exportCsv() {
  if (!state.textGrid) {
    showToast('No TextGrid loaded to export.');
    return;
  }
  const content = textGridToCsv(state.textGrid, state.activeSample?.title || '');
  const name = `${state.activeSample?.title || 'alignment'}_intervals.csv`;
  downloadBlob(new Blob([content], { type: 'text/csv;charset=utf-8' }), name);
  showToast(`Exported ${name}`);
}

function exportPng() {
  canvas.toBlob((blob) => {
    if (!blob) return;
    const name = `${state.activeSample?.title || 'praat_web'}_${state.viewStart.toFixed(2)}-${state.viewEnd.toFixed(2)}s.png`;
    downloadBlob(blob, name);
    showToast(`Saved snapshot ${name}`);
  }, 'image/png');
}

// ---------- Edit Mode & Theme ----------
function toggleEditMode(force = null) {
  state.editMode = force !== null ? force : !state.editMode;
  $('btn-edit-mode').setAttribute('aria-pressed', String(state.editMode));
  $('edit-history-group').hidden = !state.editMode;
  const badge = $('status-mode');
  badge.textContent = state.editMode ? 'Edit Mode' : 'View Mode';
  badge.classList.toggle('is-editing', state.editMode);
  $('status-hint').textContent = state.editMode
    ? 'Drag tier boundaries to adjust · Double-click label to edit · Ctrl+Z to undo'
    : 'Click to place cursor · Drag to select · Double-click interval to play · Scroll to zoom';
  renderInspectorPanel();
  showToast(state.editMode ? 'Edit Mode enabled' : 'View Mode enabled');
}

function toggleTheme() {
  const html = document.documentElement;
  const next = html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  html.setAttribute('data-theme', next);
  $('icon-sun').hidden = next === 'dark';
  $('icon-moon').hidden = next !== 'dark';
  renderer.invalidateSpectrogram();
  renderAll();
}

// ---------- Event Binding ----------
function handleResize() {
  const rect = canvasWrap.getBoundingClientRect();
  renderer.resize(rect.width, rect.height);
  renderAll();
}

function bindEvents() {
  window.addEventListener('resize', handleResize);
  const ro = new ResizeObserver(handleResize);
  ro.observe(canvasWrap);

  // Canvas events
  canvas.addEventListener('pointerdown', onCanvasPointerDown);
  canvas.addEventListener('pointermove', onCanvasPointerMove);
  canvas.addEventListener('pointerup', onCanvasPointerUp);
  canvas.addEventListener('pointerleave', () => {
    tooltip.hidden = true;
    $('status-cursor-freq').textContent = '—';
  });
  canvas.addEventListener('dblclick', onCanvasDoubleClick);
  canvas.addEventListener('wheel', onCanvasWheel, { passive: false });

  // Inline editor
  inlineInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commitInlineEditor();
    else if (e.key === 'Escape') hideInlineEditor();
  });
  inlineInput.addEventListener('blur', commitInlineEditor);

  // Drag & drop files anywhere
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    dropOverlay.hidden = false;
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.hidden = true;
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    dropOverlay.hidden = true;
    if (e.dataTransfer?.files?.length) handleUserFiles(e.dataTransfer.files);
  });

  // Topbar buttons
  $('btn-open-files').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', (e) => {
    if (e.target.files?.length) handleUserFiles(e.target.files);
    e.target.value = '';
  });
  $('btn-edit-mode').addEventListener('click', () => toggleEditMode());
  $('btn-undo').addEventListener('click', undo);
  $('btn-redo').addEventListener('click', redo);
  $('btn-theme').addEventListener('click', toggleTheme);
  $('btn-toggle-sidebar').addEventListener('click', () => {
    const sb = $('sidebar');
    const collapsed = sb.classList.toggle('is-collapsed');
    $('btn-toggle-sidebar').setAttribute('aria-expanded', String(!collapsed));
    handleResize();
  });

  // Export menu
  const expBtn = $('btn-export');
  const expMenu = $('export-menu');
  expBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = expMenu.hidden;
    expMenu.hidden = !open;
    expBtn.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', () => {
    expMenu.hidden = true;
    expBtn.setAttribute('aria-expanded', 'false');
  });
  $('export-textgrid').addEventListener('click', exportTextGrid);
  $('export-csv').addEventListener('click', exportCsv);
  $('export-png').addEventListener('click', exportPng);

  // Shortcuts modal
  $('btn-shortcuts').addEventListener('click', () => ($('shortcuts-modal').hidden = false));
  $('btn-close-shortcuts').addEventListener('click', () => ($('shortcuts-modal').hidden = true));
  $('shortcuts-modal').addEventListener('click', (e) => {
    if (e.target === $('shortcuts-modal')) $('shortcuts-modal').hidden = true;
  });

  // Transport controls
  $('btn-play').addEventListener('click', () => togglePlay('auto'));
  $('btn-play-visible').addEventListener('click', () => togglePlay('visible'));
  $('btn-loop').addEventListener('click', () => {
    state.loop = !state.loop;
    $('btn-loop').setAttribute('aria-pressed', String(state.loop));
  });
  $('select-speed').addEventListener('change', (e) => {
    state.playRate = parseFloat(e.target.value) || 1;
    if (state.sourceNode) state.sourceNode.playbackRate.value = state.playRate;
  });

  // Zoom controls
  $('btn-zoom-in').addEventListener('click', () => zoomBy(0.65));
  $('btn-zoom-out').addEventListener('click', () => zoomBy(1.5));
  $('btn-zoom-sel').addEventListener('click', zoomToSelection);
  $('btn-zoom-all').addEventListener('click', () => {
    clampView(0, state.duration);
    renderAll();
  });

  // Acoustic toggles
  $('toggle-spec').addEventListener('click', (e) => {
    state.showSpec = !state.showSpec;
    e.currentTarget.classList.toggle('is-active', state.showSpec);
    e.currentTarget.setAttribute('aria-pressed', String(state.showSpec));
    renderAll();
  });
  $('toggle-pitch').addEventListener('click', (e) => {
    state.showPitch = !state.showPitch;
    e.currentTarget.classList.toggle('is-active', state.showPitch);
    e.currentTarget.setAttribute('aria-pressed', String(state.showPitch));
    renderAll();
  });
  $('toggle-intensity').addEventListener('click', (e) => {
    state.showIntensity = !state.showIntensity;
    e.currentTarget.classList.toggle('is-active', state.showIntensity);
    e.currentTarget.setAttribute('aria-pressed', String(state.showIntensity));
    renderAll();
  });

  $('select-bandwidth').addEventListener('change', (e) => {
    state.windowMs = parseFloat(e.target.value) || 5;
    renderer.invalidateSpectrogram();
    renderAll();
  });
  $('select-colormap').addEventListener('change', (e) => {
    state.colormap = e.target.value;
    renderer.invalidateSpectrogram();
    renderAll();
  });
  $('select-maxfreq').addEventListener('change', (e) => {
    state.maxFreq = parseFloat(e.target.value) || 5000;
    renderer.invalidateSpectrogram();
    renderAll();
  });

  // Display settings
  $('slider-dynrange').addEventListener('input', (e) => {
    state.dynamicRange = parseInt(e.target.value, 10) || 55;
    $('val-dynrange').textContent = `${state.dynamicRange} dB`;
    renderer.invalidateSpectrogram();
    renderAll();
  });
  $('toggle-preemph').addEventListener('change', (e) => {
    state.preEmphasis = e.target.checked;
    renderer.invalidateSpectrogram();
    renderAll();
  });
  $('toggle-colorphones').addEventListener('change', (e) => {
    state.colorPhones = e.target.checked;
    renderAll();
  });

  // Search
  const searchInput = $('search-input');
  searchInput.addEventListener('input', () => {
    state.searchQuery = searchInput.value;
    updateSearchMatches();
    renderAll();
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      stepSearchMatch(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      searchInput.value = '';
      state.searchQuery = '';
      updateSearchMatches();
      renderAll();
      canvas.focus();
    }
  });

  // Sidebar tabs
  document.querySelectorAll('.stab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Status bar OOV pill jump
  $('status-oov-pill').addEventListener('click', () => {
    switchTab('inspector');
    if (state.analysis?.oovItems.length) {
      const first = state.analysis.oovItems[0];
      const sel = first.tierIndex >= 0 ? { tierIndex: first.tierIndex, index: first.index } : null;
      jumpToRange(first.xmin, first.xmax, sel, true);
    }
  });

  // Inspector & Edit buttons
  $('btn-play-selected').addEventListener('click', () => {
    if (state.selStart !== null && state.selEnd !== null) {
      playRange(Math.min(state.selStart, state.selEnd), Math.max(state.selStart, state.selEnd));
    }
  });
  $('btn-split-interval').addEventListener('click', splitSelectedIntervalAtCursor);
  $('btn-merge-next').addEventListener('click', mergeSelectedWithNext);
  $('select-phone-sort').addEventListener('change', (e) => {
    state.phoneSort = e.target.value;
    renderAnalyticsPanel();
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redo();
      return;
    }

    switch (e.key) {
      case ' ':
        e.preventDefault();
        togglePlay('auto');
        break;
      case 'Tab':
        e.preventDefault();
        togglePlay('visible');
        break;
      case 'Escape':
        stopPlayback();
        $('shortcuts-modal').hidden = true;
        break;
      case 'l':
      case 'L':
        $('btn-loop').click();
        break;
      case 'i':
      case 'I':
        zoomBy(0.65);
        break;
      case 'o':
      case 'O':
        zoomBy(1.5);
        break;
      case 's':
      case 'S':
        zoomToSelection();
        break;
      case 'a':
      case 'A':
        clampView(0, state.duration);
        renderAll();
        break;
      case 'e':
      case 'E':
        toggleEditMode();
        break;
      case 'ArrowLeft': {
        e.preventDefault();
        const span = state.viewEnd - state.viewStart;
        const step = span * (e.shiftKey ? 0.5 : 0.2);
        clampView(state.viewStart - step, state.viewEnd - step);
        renderAll();
        break;
      }
      case 'ArrowRight': {
        e.preventDefault();
        const span = state.viewEnd - state.viewStart;
        const step = span * (e.shiftKey ? 0.5 : 0.2);
        clampView(state.viewStart + step, state.viewEnd + step);
        renderAll();
        break;
      }
      case '/':
        e.preventDefault();
        $('search-input').focus();
        break;
      case '?':
        $('shortcuts-modal').hidden = !$('shortcuts-modal').hidden;
        break;
    }
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Boot
init();

/**
 * High-DPI synchronized Canvas renderer for Praat Web:
 * - Overview minimap with draggable viewport brush
 * - Time ruler with adaptive major/minor ticks
 * - Waveform pane (envelope + individual samples when zoomed in)
 * - Spectrogram pane (cached offscreen ImageData for smooth 60fps playhead & panning)
 * - Pitch (F0) & Intensity (dB) contour overlays
 * - Interactive multi-tier TextGrid stack (IntervalTier + TextTier)
 * - Selection bracket, cursor crosshair, OOV highlighting, search highlights, red playhead
 */

import { computeSpectrogramSlice, computeWaveformBins, getColormap } from './dsp.js';
import { classifyLabel, findChildIntervals } from './textgrid.js';

export const LEFT_AXIS_W = 58;
export const RIGHT_AXIS_W = 48;

export class PraatRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.dpr = window.devicePixelRatio || 1;
    this.width = 0;
    this.height = 0;

    // Offscreen spectrogram cache so playhead / selection drags never recompute FFT!
    this.specCanvas = document.createElement('canvas');
    this.specCtx = this.specCanvas.getContext('2d');
    this.specCacheKey = '';

    // Overview waveform cache
    this.overviewCacheKey = '';
    this.overviewBins = null;

    // Dynamic vertical layout computed on each render
    this.layout = {
      plotX: LEFT_AXIS_W,
      plotW: 400,
      minimap: { y: 0, h: 32 },
      ruler: { y: 32, h: 22 },
      waveform: { y: 54, h: 120 },
      spectrogram: { y: 174, h: 180 },
      tiers: [], // [{ tierIndex, name, type, y, h }]
    };
  }

  resize(width, height) {
    this.dpr = window.devicePixelRatio || 1;
    this.width = Math.max(200, Math.floor(width));
    this.height = Math.max(240, Math.floor(height));
    this.canvas.width = Math.floor(this.width * this.dpr);
    this.canvas.height = Math.floor(this.height * this.dpr);
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
  }

  computeLayout(state) {
    const plotX = LEFT_AXIS_W;
    const rightAxis = state.showSpec && (state.showPitch || state.showIntensity) ? RIGHT_AXIS_W : 16;
    const plotW = Math.max(100, this.width - plotX - rightAxis);

    const minimapH = 30;
    const rulerH = 22;
    const tiersList = state.textGrid ? state.textGrid.tiers : [];
    const tierCount = tiersList.length;
    const tierH = tierCount > 0 ? Math.min(54, Math.max(38, Math.floor((this.height * 0.25) / Math.max(1, tierCount)))) : 0;
    const totalTiersH = tierCount * tierH;
    const signalAreaH = Math.max(110, this.height - minimapH - rulerH - totalTiersH);

    let waveH = signalAreaH;
    let specH = 0;
    if (state.showSpec) {
      waveH = Math.round(signalAreaH * 0.36);
      specH = signalAreaH - waveH;
    }

    const minimap = { y: 0, h: minimapH };
    const ruler = { y: minimapH, h: rulerH };
    const waveform = { y: minimapH + rulerH, h: waveH };
    const spectrogram = { y: waveform.y + waveH, h: specH };

    const tiers = tiersList.map((tier, idx) => ({
      tierIndex: idx,
      name: tier.name,
      type: tier.type,
      y: spectrogram.y + specH + idx * tierH,
      h: tierH,
    }));

    this.layout = { plotX, plotW, rightAxis, minimap, ruler, waveform, spectrogram, tiers };
    return this.layout;
  }

  timeToX(time, state) {
    const span = Math.max(0.0001, state.viewEnd - state.viewStart);
    return this.layout.plotX + ((time - state.viewStart) / span) * this.layout.plotW;
  }

  xToTime(x, state) {
    const span = Math.max(0.0001, state.viewEnd - state.viewStart);
    const ratio = (x - this.layout.plotX) / this.layout.plotW;
    return state.viewStart + Math.max(0, Math.min(1, ratio)) * span;
  }

  minimapXToTime(x, state) {
    const dur = Math.max(0.001, state.duration);
    const ratio = (x - this.layout.plotX) / this.layout.plotW;
    return Math.max(0, Math.min(1, ratio)) * dur;
  }

  getPalette() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    return isDark
      ? {
          isDark: true,
          bg: '#111821',
          axisBg: '#151d28',
          subtleBg: '#17202c',
          border: '#253142',
          borderStrong: '#33435a',
          text: '#e2e8f0',
          muted: '#8ea0b8',
          grid: 'rgba(148, 163, 184, 0.14)',
          wave: '#cbd5e1',
          waveCenter: 'rgba(148, 163, 184, 0.35)',
          accent: '#60a5fa',
          selFill: 'rgba(96, 165, 250, 0.16)',
          selStroke: '#60a5fa',
          pitch: '#60a5fa',
          intensity: '#2dd4bf',
          playhead: '#f87171',
          oovFill: 'rgba(251, 146, 60, 0.18)',
          oovText: '#fdba74',
          vowelFill: 'rgba(96, 165, 250, 0.10)',
          vowelText: '#93c5fd',
          silenceFill: 'rgba(15, 23, 42, 0.45)',
          searchFill: 'rgba(250, 204, 21, 0.24)',
          searchStroke: '#eab308',
          boundary: '#4b5e78',
          boundaryActive: '#60a5fa',
        }
      : {
          isDark: false,
          bg: '#ffffff',
          axisBg: '#f8fafc',
          subtleBg: '#f1f5f9',
          border: '#dfe4ec',
          borderStrong: '#c2cbd8',
          text: '#111827',
          muted: '#526072',
          grid: 'rgba(15, 23, 42, 0.07)',
          wave: '#1e293b',
          waveCenter: 'rgba(15, 23, 42, 0.18)',
          accent: '#1d4ed8',
          selFill: 'rgba(29, 78, 216, 0.10)',
          selStroke: '#1d4ed8',
          pitch: '#1d4ed8',
          intensity: '#0f766e',
          playhead: '#dc2626',
          oovFill: 'rgba(234, 88, 12, 0.14)',
          oovText: '#9a3412',
          vowelFill: 'rgba(29, 78, 216, 0.07)',
          vowelText: '#1e40af',
          silenceFill: 'rgba(241, 245, 249, 0.85)',
          searchFill: 'rgba(250, 204, 21, 0.30)',
          searchStroke: '#ca8a04',
          boundary: '#64748b',
          boundaryActive: '#1d4ed8',
        };
  }

  invalidateSpectrogram() {
    this.specCacheKey = '';
  }

  render(state) {
    const ctx = this.ctx;
    const p = this.getPalette();
    this.computeLayout(state);

    ctx.save();
    ctx.scale(this.dpr, this.dpr);

    // Clear full canvas
    ctx.fillStyle = p.bg;
    ctx.fillRect(0, 0, this.width, this.height);

    // Axis gutter backgrounds
    ctx.fillStyle = p.axisBg;
    ctx.fillRect(0, 0, this.layout.plotX, this.height);
    if (this.layout.rightAxis > 16) {
      ctx.fillRect(this.layout.plotX + this.layout.plotW, 0, this.layout.rightAxis, this.height);
    }

    if (!state.mono || state.duration <= 0) {
      ctx.fillStyle = p.muted;
      ctx.font = '500 13px Inter, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Load a recording or select a sample to inspect alignment.', this.width / 2, this.height / 2);
      ctx.restore();
      return;
    }

    this.drawMinimap(ctx, state, p);
    this.drawRuler(ctx, state, p);
    this.drawWaveform(ctx, state, p);
    if (state.showSpec) {
      this.drawSpectrogram(ctx, state, p);
    }
    this.drawTiers(ctx, state, p);
    this.drawSelectionOverlay(ctx, state, p);
    this.drawCursorAndPlayhead(ctx, state, p);
    this.drawPaneBorders(ctx, state, p);

    ctx.restore();
  }

  drawMinimap(ctx, state, p) {
    const { plotX, plotW, minimap } = this.layout;
    ctx.fillStyle = p.subtleBg;
    ctx.fillRect(plotX, minimap.y, plotW, minimap.h);

    // Label in left gutter
    ctx.fillStyle = p.muted;
    ctx.font = '600 9.5px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText('ALL', plotX - 8, minimap.y + minimap.h / 2);

    const key = `${state.sampleId}:${Math.round(plotW)}`;
    if (this.overviewCacheKey !== key) {
      this.overviewBins = computeWaveformBins(state.mono, state.sampleRate, 0, state.duration, plotW);
      this.overviewCacheKey = key;
    }

    const midY = minimap.y + minimap.h / 2;
    const ampH = minimap.h * 0.42;
    const { mins, maxs } = this.overviewBins;
    ctx.fillStyle = p.isDark ? 'rgba(148,163,184,0.45)' : 'rgba(71,85,105,0.4)';
    for (let x = 0; x < mins.length; x++) {
      const y1 = midY - maxs[x] * ampH;
      const y2 = midY - mins[x] * ampH;
      ctx.fillRect(plotX + x, y1, 1, Math.max(1, y2 - y1));
    }

    // Viewport brush
    const vx1 = plotX + (state.viewStart / state.duration) * plotW;
    const vx2 = plotX + (state.viewEnd / state.duration) * plotW;
    ctx.fillStyle = p.isDark ? 'rgba(96, 165, 250, 0.22)' : 'rgba(29, 78, 216, 0.14)';
    ctx.fillRect(vx1, minimap.y + 1, Math.max(3, vx2 - vx1), minimap.h - 2);
    ctx.strokeStyle = p.accent;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(vx1 + 0.5, minimap.y + 1.5, Math.max(3, vx2 - vx1) - 1, minimap.h - 3);
  }

  drawRuler(ctx, state, p) {
    const { plotX, plotW, ruler } = this.layout;
    ctx.fillStyle = p.axisBg;
    ctx.fillRect(plotX, ruler.y, plotW, ruler.h);

    const span = state.viewEnd - state.viewStart;
    const step = pickTickStep(span, plotW);
    const first = Math.ceil(state.viewStart / step) * step;

    ctx.strokeStyle = p.borderStrong;
    ctx.fillStyle = p.muted;
    ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';

    const decimals = step < 0.01 ? 3 : step < 0.1 ? 2 : step < 1 ? 1 : 0;

    for (let t = first; t <= state.viewEnd + step * 0.001; t += step) {
      const x = Math.round(this.timeToX(t, state)) + 0.5;
      if (x < plotX || x > plotX + plotW) continue;
      ctx.beginPath();
      ctx.moveTo(x, ruler.y + ruler.h - 6);
      ctx.lineTo(x, ruler.y + ruler.h);
      ctx.stroke();
      if (x > plotX + 20 && x < plotX + plotW - 20) {
        ctx.fillText(`${t.toFixed(decimals)}s`, x, ruler.y + ruler.h - 7);
      }
    }

    // Duration label in left gutter
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${span.toFixed(span < 1 ? 3 : 2)}s`, plotX - 8, ruler.y + ruler.h / 2);
  }

  drawWaveform(ctx, state, p) {
    const { plotX, plotW, waveform } = this.layout;
    const midY = waveform.y + waveform.h / 2;
    const ampH = waveform.h * 0.44;

    // Horizontal center line & +/- 0.5 guides
    ctx.strokeStyle = p.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(plotX, midY - ampH * 0.5);
    ctx.lineTo(plotX + plotW, midY - ampH * 0.5);
    ctx.moveTo(plotX, midY + ampH * 0.5);
    ctx.lineTo(plotX + plotW, midY + ampH * 0.5);
    ctx.stroke();

    ctx.strokeStyle = p.waveCenter;
    ctx.beginPath();
    ctx.moveTo(plotX, midY + 0.5);
    ctx.lineTo(plotX + plotW, midY + 0.5);
    ctx.stroke();

    // Axis labels
    ctx.fillStyle = p.muted;
    ctx.font = '500 9.5px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText('+1.0', plotX - 7, waveform.y + 11);
    ctx.fillText('0.0', plotX - 7, midY);
    ctx.fillText('−1.0', plotX - 7, waveform.y + waveform.h - 11);

    // Waveform drawing
    ctx.save();
    ctx.beginPath();
    ctx.rect(plotX, waveform.y, plotW, waveform.h);
    ctx.clip();

    const bins = computeWaveformBins(state.mono, state.sampleRate, state.viewStart, state.viewEnd, plotW);
    if (bins.raw) {
      ctx.strokeStyle = p.wave;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      const { startIdx, endIdx } = bins;
      for (let i = startIdx; i < endIdx; i++) {
        const t = i / state.sampleRate;
        const x = this.timeToX(t, state);
        const y = midY - state.mono[i] * ampH;
        if (i === startIdx) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    } else {
      ctx.fillStyle = p.wave;
      const { mins, maxs } = bins;
      for (let x = 0; x < mins.length; x++) {
        const y1 = midY - maxs[x] * ampH;
        const y2 = midY - mins[x] * ampH;
        ctx.fillRect(plotX + x, y1, 1, Math.max(1, y2 - y1));
      }
    }

    ctx.restore();
  }

  drawSpectrogram(ctx, state, p) {
    const { plotX, plotW, spectrogram } = this.layout;
    if (spectrogram.h < 20) return;

    const effMaxFreq = Math.min(state.maxFreq, state.sampleRate / 2);
    const cacheKey = [
      state.sampleId,
      state.viewStart.toFixed(4),
      state.viewEnd.toFixed(4),
      Math.round(plotW),
      Math.round(spectrogram.h),
      state.windowMs,
      effMaxFreq,
      state.dynamicRange,
      state.preEmphasis ? 1 : 0,
      state.colormap,
      p.isDark ? 'd' : 'l',
    ].join('|');

    if (this.specCacheKey !== cacheKey) {
      const targetW = Math.max(16, Math.min(1100, Math.round(plotW)));
      const spec = computeSpectrogramSlice(state.mono, state.sampleRate, {
        viewStart: state.viewStart,
        viewEnd: state.viewEnd,
        widthPx: targetW,
        windowMs: state.windowMs,
        maxFreq: effMaxFreq,
        preEmphasis: state.preEmphasis,
      });

      this.specCanvas.width = spec.cols;
      this.specCanvas.height = spec.bins;
      const img = this.specCtx.createImageData(spec.cols, spec.bins);
      const px = img.data;
      const lut = getColormap(state.colormap, p.isDark);
      const maxDb = spec.maxDb;
      const minDb = maxDb - state.dynamicRange;
      const invRange = 1 / Math.max(1, maxDb - minDb);

      for (let c = 0; c < spec.cols; c++) {
        const colOff = c * spec.bins;
        for (let b = 0; b < spec.bins; b++) {
          const db = spec.data[colOff + b];
          let norm = (db - minDb) * invRange;
          if (norm < 0) norm = 0;
          else if (norm > 1) norm = 1;
          const lutIdx = Math.round(norm * 255) * 3;
          const row = spec.bins - 1 - b;
          const outIdx = (row * spec.cols + c) * 4;
          px[outIdx] = lut[lutIdx];
          px[outIdx + 1] = lut[lutIdx + 1];
          px[outIdx + 2] = lut[lutIdx + 2];
          px[outIdx + 3] = 255;
        }
      }
      this.specCtx.putImageData(img, 0, 0);
      this.specCacheKey = cacheKey;
    }

    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.specCanvas, plotX, spectrogram.y, plotW, spectrogram.h);

    // Subtle frequency gridlines & left Hz axis
    ctx.strokeStyle = p.isDark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)';
    ctx.fillStyle = p.muted;
    ctx.font = '500 9.5px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    const fStep = effMaxFreq >= 6000 ? 2000 : 1000;
    for (let f = 0; f <= effMaxFreq; f += fStep) {
      const y = spectrogram.y + spectrogram.h - (f / effMaxFreq) * spectrogram.h;
      if (f > 0 && f < effMaxFreq) {
        ctx.beginPath();
        ctx.moveTo(plotX, y + 0.5);
        ctx.lineTo(plotX + plotW, y + 0.5);
        ctx.stroke();
      }
      const labelY = f === 0 ? y - 7 : f === effMaxFreq ? y + 7 : y;
      ctx.fillText(f === 0 ? '0 Hz' : `${f}`, plotX - 7, labelY);
    }

    // Overlays (clipped to spectrogram pane)
    ctx.save();
    ctx.beginPath();
    ctx.rect(plotX, spectrogram.y, plotW, spectrogram.h);
    ctx.clip();

    if (state.showIntensity && state.intensity) {
      this.drawIntensityOverlay(ctx, state, p);
    }
    if (state.showPitch && state.pitch) {
      this.drawPitchOverlay(ctx, state, p);
    }
    ctx.restore();

    // Right axis labels for Pitch (Hz) / Intensity (dB)
    if (state.showPitch || state.showIntensity) {
      ctx.textAlign = 'left';
      const rx = plotX + plotW + 6;
      if (state.showPitch && state.pitch) {
        ctx.fillStyle = p.pitch;
        ctx.fillText(`${state.pitch.maxF0}Hz`, rx, spectrogram.y + 9);
        ctx.fillText(`${state.pitch.minF0}Hz`, rx, spectrogram.y + spectrogram.h - 9);
      } else if (state.showIntensity && state.intensity) {
        ctx.fillStyle = p.intensity;
        ctx.fillText(`${state.intensity.maxDb}dB`, rx, spectrogram.y + 9);
        ctx.fillText(`${state.intensity.minDb}dB`, rx, spectrogram.y + spectrogram.h - 9);
      }
    }
  }

  drawPitchOverlay(ctx, state, p) {
    const { spectrogram } = this.layout;
    const { times, f0, minF0, maxF0 } = state.pitch;
    const invRange = 1 / (maxF0 - minF0);

    // Light halo for contrast over dark spectrogram regions
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    const drawPass = (stroke, width) => {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = width;
      ctx.beginPath();
      let penDown = false;
      let prevVal = 0;
      let prevT = -1;
      for (let i = 0; i < times.length; i++) {
        const t = times[i];
        if (t < state.viewStart - 0.05) continue;
        if (t > state.viewEnd + 0.05) break;
        const val = f0[i];
        if (val <= 0) {
          penDown = false;
          prevVal = 0;
          continue;
        }
        const x = this.timeToX(t, state);
        const y = spectrogram.y + spectrogram.h - ((val - minF0) * invRange) * spectrogram.h;
        const bigJump =
          prevVal > 0 && (Math.abs(val - prevVal) / prevVal > 0.32 || t - prevT > 0.035);
        if (!penDown || bigJump) {
          ctx.moveTo(x, y);
          penDown = true;
        } else {
          ctx.lineTo(x, y);
        }
        prevVal = val;
        prevT = t;
      }
      ctx.stroke();
    };

    drawPass(p.isDark ? 'rgba(11,15,20,0.65)' : 'rgba(255,255,255,0.75)', 4);
    drawPass(p.pitch, 2);
  }

  drawIntensityOverlay(ctx, state, p) {
    const { spectrogram } = this.layout;
    const { times, db, minDb, maxDb } = state.intensity;
    const invRange = 1 / Math.max(1, maxDb - minDb);

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    const drawPass = (stroke, width) => {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = width;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < times.length; i++) {
        const t = times[i];
        if (t < state.viewStart - 0.05) continue;
        if (t > state.viewEnd + 0.05) break;
        const x = this.timeToX(t, state);
        const norm = Math.max(0, Math.min(1, (db[i] - minDb) * invRange));
        const y = spectrogram.y + spectrogram.h - norm * spectrogram.h;
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    };

    drawPass(p.isDark ? 'rgba(11,15,20,0.55)' : 'rgba(255,255,255,0.65)', 3);
    drawPass(p.intensity, 1.5);
  }

  drawTiers(ctx, state, p) {
    if (!state.textGrid) return;
    const { plotX, plotW, tiers } = this.layout;
    const searchLower = (state.searchQuery || '').trim().toLowerCase();
    const highlightPhone = state.highlightPhone;
    const phoneTier = state.textGrid.tiers.find((t) => /phone|segment/i.test(t.name));

    for (const box of tiers) {
      const tier = state.textGrid.tiers[box.tierIndex];

      // Left tier name
      ctx.fillStyle = p.muted;
      ctx.font = '600 10.5px "Inter", -apple-system, sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(truncateLabel(tier.name, 8), plotX - 7, box.y + box.h / 2);

      // Clip tier area
      ctx.save();
      ctx.beginPath();
      ctx.rect(plotX, box.y, plotW, box.h);
      ctx.clip();

      if (tier.type === 'IntervalTier') {
        const isWordTier = /word|orth|text/i.test(tier.name);

        for (let i = 0; i < tier.intervals.length; i++) {
          const iv = tier.intervals[i];
          if (iv.xmax <= state.viewStart || iv.xmin >= state.viewEnd) continue;

          const x1 = Math.max(plotX, this.timeToX(iv.xmin, state));
          const x2 = Math.min(plotX + plotW, this.timeToX(iv.xmax, state));
          const w = x2 - x1;
          const cat = classifyLabel(iv.text, tier.name);

          // Check if word contains an spn child phone
          let hasSpnChild = false;
          if (isWordTier && phoneTier && cat !== 'silence' && cat !== 'oov') {
            const children = findChildIntervals(iv, phoneTier);
            hasSpnChild = children.some((c) => classifyLabel(c.text, phoneTier.name) === 'oov');
          }

          const isSelected =
            state.selectedInterval &&
            state.selectedInterval.tierIndex === box.tierIndex &&
            state.selectedInterval.index === i;

          const isSearchMatch =
            searchLower.length > 0 && iv.text.toLowerCase().includes(searchLower);

          const isPhoneHighlight =
            highlightPhone && !isWordTier && iv.text === highlightPhone;

          // Fill interval background
          if (isSearchMatch || isPhoneHighlight) {
            ctx.fillStyle = p.searchFill;
            ctx.fillRect(x1, box.y, w, box.h);
          } else if (isSelected) {
            ctx.fillStyle = p.selFill;
            ctx.fillRect(x1, box.y, w, box.h);
          } else if (cat === 'silence') {
            ctx.fillStyle = p.silenceFill;
            ctx.fillRect(x1, box.y, w, box.h);
          } else if (cat === 'oov' || hasSpnChild) {
            ctx.fillStyle = p.oovFill;
            ctx.fillRect(x1, box.y, w, box.h);
          } else if (state.colorPhones && cat === 'vowel') {
            ctx.fillStyle = p.vowelFill;
            ctx.fillRect(x1, box.y, w, box.h);
          }

          // Top subtle warning bar for OOV/spn
          if (cat === 'oov' || hasSpnChild) {
            ctx.fillStyle = p.oovText;
            ctx.fillRect(x1, box.y, w, 2.5);
          }

          // Left boundary line
          const bx = this.timeToX(iv.xmin, state);
          if (bx >= plotX && bx <= plotX + plotW) {
            const isHoveredBoundary =
              state.hoverBoundary &&
              state.hoverBoundary.tierIndex === box.tierIndex &&
              state.hoverBoundary.boundaryIndex === i;
            ctx.strokeStyle = isHoveredBoundary ? p.boundaryActive : p.boundary;
            ctx.lineWidth = isHoveredBoundary ? 2.5 : 1;
            ctx.beginPath();
            ctx.moveTo(Math.round(bx) + 0.5, box.y);
            ctx.lineTo(Math.round(bx) + 0.5, box.y + box.h);
            ctx.stroke();

            // Subtle vertical guide up into waveform/spectrogram on selected boundary or edit mode hover
            if (isHoveredBoundary || isSelected) {
              ctx.save();
              ctx.strokeStyle = p.accent;
              ctx.globalAlpha = 0.28;
              ctx.lineWidth = 1;
              ctx.setLineDash([3, 3]);
              ctx.beginPath();
              ctx.moveTo(Math.round(bx) + 0.5, this.layout.waveform.y);
              ctx.lineTo(Math.round(bx) + 0.5, box.y);
              ctx.stroke();
              ctx.restore();
            }
          }

          // Label text
          if (w >= 14 && iv.text) {
            const fontSize = w < 26 ? 9.5 : isWordTier ? 12 : 11;
            ctx.font = `${isSelected || cat === 'oov' || hasSpnChild ? '650' : '500'} ${fontSize}px ${
              isWordTier ? 'Inter, -apple-system, sans-serif' : '"JetBrains Mono", ui-monospace, monospace'
            }`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            if (cat === 'oov' || hasSpnChild) ctx.fillStyle = p.oovText;
            else if (state.colorPhones && cat === 'vowel') ctx.fillStyle = p.vowelText;
            else ctx.fillStyle = p.text;

            const maxChars = Math.max(1, Math.floor((w - 6) / (fontSize * 0.58)));
            ctx.fillText(truncateLabel(iv.text, maxChars), (x1 + x2) / 2, box.y + box.h / 2);
          }
        }
      } else {
        // Point tier (TextTier)
        for (const pt of tier.points) {
          if (pt.time < state.viewStart || pt.time > state.viewEnd) continue;
          const x = Math.round(this.timeToX(pt.time, state)) + 0.5;
          ctx.strokeStyle = p.accent;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(x, box.y);
          ctx.lineTo(x, box.y + box.h);
          ctx.stroke();
          ctx.fillStyle = p.text;
          ctx.font = '500 10.5px "JetBrains Mono", ui-monospace, monospace';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(pt.mark, x + 4, box.y + box.h / 2);
        }
      }

      ctx.restore();
    }
  }

  drawSelectionOverlay(ctx, state, p) {
    if (state.selStart === null || state.selEnd === null) return;
    const s = Math.min(state.selStart, state.selEnd);
    const e = Math.max(state.selStart, state.selEnd);
    if (e - s < 0.0005) return;

    const { plotX, plotW, waveform, spectrogram } = this.layout;
    const topY = waveform.y;
    const botY = spectrogram.y + spectrogram.h;
    const x1 = Math.max(plotX, this.timeToX(s, state));
    const x2 = Math.min(plotX + plotW, this.timeToX(e, state));
    if (x2 <= x1) return;

    ctx.fillStyle = p.selFill;
    ctx.fillRect(x1, topY, x2 - x1, botY - topY);

    ctx.strokeStyle = p.selStroke;
    ctx.lineWidth = 1.25;
    if (s >= state.viewStart && s <= state.viewEnd) {
      const lx = Math.round(this.timeToX(s, state)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(lx, topY);
      ctx.lineTo(lx, botY);
      ctx.stroke();
    }
    if (e >= state.viewStart && e <= state.viewEnd) {
      const rx = Math.round(this.timeToX(e, state)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(rx, topY);
      ctx.lineTo(rx, botY);
      ctx.stroke();
    }
  }

  drawCursorAndPlayhead(ctx, state, p) {
    const { plotX, plotW, ruler, minimap } = this.layout;

    // Static cursor
    const ct = state.cursorTime;
    if (ct >= state.viewStart && ct <= state.viewEnd && !state.isPlaying) {
      const x = Math.round(this.timeToX(ct, state)) + 0.5;
      ctx.strokeStyle = p.accent;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(x, ruler.y + ruler.h);
      ctx.lineTo(x, this.height);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Active playhead
    if (state.isPlaying) {
      const pt = state.playheadTime;
      const mx = plotX + (pt / state.duration) * plotW;
      ctx.strokeStyle = p.playhead;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(mx, minimap.y);
      ctx.lineTo(mx, minimap.y + minimap.h);
      ctx.stroke();

      if (pt >= state.viewStart && pt <= state.viewEnd) {
        const x = Math.round(this.timeToX(pt, state)) + 0.5;
        ctx.strokeStyle = p.playhead;
        ctx.lineWidth = 1.75;
        ctx.beginPath();
        ctx.moveTo(x, ruler.y);
        ctx.lineTo(x, this.height);
        ctx.stroke();

        // Top marker triangle
        ctx.fillStyle = p.playhead;
        ctx.beginPath();
        ctx.moveTo(x - 5, ruler.y + 1);
        ctx.lineTo(x + 5, ruler.y + 1);
        ctx.lineTo(x, ruler.y + 8);
        ctx.closePath();
        ctx.fill();
      }
    }
  }

  drawPaneBorders(ctx, state, p) {
    const { plotX, plotW, minimap, ruler, waveform, spectrogram, tiers } = this.layout;
    ctx.strokeStyle = p.border;
    ctx.lineWidth = 1;

    // Horizontal dividers
    const hLines = [
      minimap.y + minimap.h,
      ruler.y + ruler.h,
      waveform.y + waveform.h,
      ...(state.showSpec ? [spectrogram.y + spectrogram.h] : []),
      ...tiers.map((t) => t.y + t.h),
    ];

    for (const y of hLines) {
      ctx.beginPath();
      ctx.moveTo(0, Math.round(y) + 0.5);
      ctx.lineTo(this.width, Math.round(y) + 0.5);
      ctx.stroke();
    }

    // Left / right vertical plot borders
    ctx.beginPath();
    ctx.moveTo(plotX - 0.5, 0);
    ctx.lineTo(plotX - 0.5, this.height);
    ctx.moveTo(plotX + plotW + 0.5, 0);
    ctx.lineTo(plotX + plotW + 0.5, this.height);
    ctx.stroke();
  }
}

function pickTickStep(span, widthPx) {
  const targetTicks = Math.max(4, Math.floor(widthPx / 95));
  const raw = span / targetTicks;
  const steps = [0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60];
  for (const s of steps) {
    if (s >= raw) return s;
  }
  return 60;
}

function truncateLabel(str, maxChars) {
  if (!str) return '';
  if (str.length <= maxChars) return str;
  if (maxChars <= 1) return str[0];
  return str.slice(0, maxChars - 1) + '…';
}

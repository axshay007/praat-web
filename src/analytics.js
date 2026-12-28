/**
 * Quantitative alignment quality metrics, OOV/spn detection, pause profiling,
 * phone duration statistics, and acoustic interval summaries.
 */

import { classifyLabel, findChildIntervals } from './textgrid.js';
import { computeSignalStats } from './audio.js';

export function getWordsAndPhonesTiers(tg) {
  if (!tg || !tg.tiers) return { wordTier: null, phoneTier: null };
  const intervalTiers = tg.tiers.filter((t) => t.type === 'IntervalTier');
  const wordTier =
    intervalTiers.find((t) => /word|orth|utt|text/i.test(t.name)) || intervalTiers[0] || null;
  const phoneTier =
    intervalTiers.find((t) => /phone|segment|ipa|arpa/i.test(t.name)) ||
    (intervalTiers.length > 1 ? intervalTiers[1] : null);
  return { wordTier, phoneTier: phoneTier !== wordTier ? phoneTier : null };
}

export function analyzeAlignment(tg, duration) {
  const { wordTier, phoneTier } = getWordsAndPhonesTiers(tg);
  const totalDur = duration || tg.xmax || 0;

  let speechDur = 0;
  let silenceDur = 0;
  let wordCount = 0;
  let phoneCount = 0;
  let spnPhoneCount = 0;
  const oovItems = [];
  const pauses = [];
  const phoneStatsMap = new Map();
  const nonSilencePhones = [];

  const wordTierIndex = wordTier ? tg.tiers.indexOf(wordTier) : -1;
  const phoneTierIndex = phoneTier ? tg.tiers.indexOf(phoneTier) : -1;

  if (wordTier) {
    wordTier.intervals.forEach((iv, idx) => {
      const cat = classifyLabel(iv.text, wordTier.name);
      const dur = Math.max(0, iv.xmax - iv.xmin);
      const isEdge = idx === 0 || idx === wordTier.intervals.length - 1;
      if (cat === 'silence') {
        silenceDur += dur;
        if (!isEdge && dur >= 0.08) {
          pauses.push({ xmin: iv.xmin, xmax: iv.xmax, duration: dur, tier: wordTier.name, tierIndex: wordTierIndex, index: idx });
        }
      } else {
        speechDur += dur;
        wordCount++;
        const childPhones = phoneTier ? findChildIntervals(iv, phoneTier) : [];
        const hasSpn = childPhones.some((p) => classifyLabel(p.text, phoneTier.name) === 'oov');
        if (cat === 'oov' || hasSpn) {
          oovItems.push({
            xmin: iv.xmin,
            xmax: iv.xmax,
            duration: dur,
            label: iv.text || '<unk>',
            tier: wordTier.name,
            tierIndex: wordTierIndex,
            index: idx,
            reason: cat === 'oov' ? 'OOV token' : 'Aligned to spn',
            phones: childPhones.map((p) => p.text).filter(Boolean),
          });
        }
      }
    });
  }

  if (phoneTier) {
    phoneTier.intervals.forEach((iv, idx) => {
      const cat = classifyLabel(iv.text, phoneTier.name);
      const dur = Math.max(0, iv.xmax - iv.xmin);
      if (cat === 'silence') {
        if (!wordTier) silenceDur += dur;
        return;
      }
      if (!wordTier) speechDur += dur;
      phoneCount++;
      if (cat === 'oov') {
        spnPhoneCount++;
        if (!wordTier) {
          oovItems.push({
            xmin: iv.xmin,
            xmax: iv.xmax,
            duration: dur,
            label: iv.text,
            tier: phoneTier.name,
            tierIndex: phoneTierIndex,
            index: idx,
            reason: 'spn/OOV phone',
            phones: [iv.text],
          });
        }
      } else {
        nonSilencePhones.push({ iv, label: iv.text, dur, cat, tierIndex: phoneTierIndex, index: idx });
      }

      const key = iv.text;
      let entry = phoneStatsMap.get(key);
      if (!entry) {
        entry = { label: key, category: cat, count: 0, durations: [], totalDur: 0 };
        phoneStatsMap.set(key, entry);
      }
      entry.count++;
      entry.totalDur += dur;
      entry.durations.push(dur);
    });
  }

  const phoneStats = Array.from(phoneStatsMap.values()).map((entry) => {
    const sorted = [...entry.durations].sort((a, b) => a - b);
    const mean = entry.totalDur / entry.count;
    const variance =
      entry.durations.reduce((acc, d) => acc + (d - mean) ** 2, 0) / entry.count;
    const std = Math.sqrt(variance);
    const median =
      sorted.length % 2 === 1
        ? sorted[(sorted.length - 1) >> 1]
        : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
    return {
      label: entry.label,
      category: entry.category,
      count: entry.count,
      totalDur: entry.totalDur,
      mean,
      median,
      std,
      min: sorted[0],
      max: sorted[sorted.length - 1],
    };
  });

  phoneStats.sort((a, b) => b.count - a.count || b.mean - a.mean);

  // Compute phone duration z-score outliers
  const statLookup = new Map(phoneStats.map((s) => [s.label, s]));
  const outliers = [];
  for (const item of nonSilencePhones) {
    const s = statLookup.get(item.label);
    if (!s || s.count < 3 || s.std < 0.005) continue;
    const z = (item.dur - s.mean) / s.std;
    if (Math.abs(z) >= 2.0) {
      outliers.push({
        label: item.label,
        category: item.cat,
        xmin: item.iv.xmin,
        xmax: item.iv.xmax,
        tierIndex: item.tierIndex,
        index: item.index,
        duration: item.dur,
        mean: s.mean,
        z,
      });
    }
  }
  outliers.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));

  pauses.sort((a, b) => b.duration - a.duration);

  const effectiveTotal = Math.max(0.001, totalDur);
  const effectiveSpeech = Math.max(0.001, speechDur);

  return {
    totalDur,
    speechDur,
    silenceDur,
    speechRatio: Math.min(1, speechDur / effectiveTotal),
    wordCount,
    phoneCount,
    spnPhoneCount,
    oovItems,
    pauses,
    wordsPerSec: wordCount / effectiveSpeech,
    phonesPerSec: phoneCount / effectiveSpeech,
    overallWordsPerSec: wordCount / effectiveTotal,
    phoneStats,
    outliers: outliers.slice(0, 12),
    hasWordTier: Boolean(wordTier),
    hasPhoneTier: Boolean(phoneTier),
  };
}

/**
 * Compute acoustic measurements inside [start, end] for the Inspector card.
 */
export function measureIntervalAcoustics(start, end, mono, sampleRate, pitch, intensity) {
  const sIdx = Math.floor(start * sampleRate);
  const eIdx = Math.ceil(end * sampleRate);
  const signal = computeSignalStats(mono, sIdx, eIdx);

  let f0Sum = 0;
  let f0Count = 0;
  let f0Min = Infinity;
  let f0Max = -Infinity;
  if (pitch) {
    for (let i = 0; i < pitch.times.length; i++) {
      const t = pitch.times[i];
      if (t < start) continue;
      if (t > end) break;
      const v = pitch.f0[i];
      if (v > 0) {
        f0Sum += v;
        f0Count++;
        if (v < f0Min) f0Min = v;
        if (v > f0Max) f0Max = v;
      }
    }
  }

  let intSum = 0;
  let intCount = 0;
  let intMax = -Infinity;
  if (intensity) {
    for (let i = 0; i < intensity.times.length; i++) {
      const t = intensity.times[i];
      if (t < start) continue;
      if (t > end) break;
      const v = intensity.db[i];
      intSum += v;
      intCount++;
      if (v > intMax) intMax = v;
    }
  }

  return {
    peak: signal.peak,
    rmsDb: signal.rmsDb,
    meanF0: f0Count > 0 ? f0Sum / f0Count : null,
    minF0: f0Count > 0 ? f0Min : null,
    maxF0: f0Count > 0 ? f0Max : null,
    voicedFrames: f0Count,
    meanIntensity: intCount > 0 ? intSum / intCount : null,
    maxIntensity: intCount > 0 ? intMax : null,
  };
}

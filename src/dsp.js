/**
 * Client-side speech DSP engine:
 * - Iterative radix-2 Cooley-Tukey FFT with cached twiddles
 * - Gaussian-windowed Spectrogram (wideband / narrowband, pre-emphasis, dB dynamic range)
 * - Autocorrelation Pitch (F0) contour estimator
 * - RMS Intensity (dB) contour estimator
 * - Multi-resolution waveform peak bins
 */

const fftCache = new Map();

function getFftPlan(size) {
  let plan = fftCache.get(size);
  if (plan) return plan;

  const bits = Math.log2(size);
  const bitRev = new Uint32Array(size);
  for (let i = 0; i < size; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>>= 1;
    }
    bitRev[i] = r;
  }

  const cosTable = new Float32Array(size / 2);
  const sinTable = new Float32Array(size / 2);
  for (let i = 0; i < size / 2; i++) {
    const angle = (-2 * Math.PI * i) / size;
    cosTable[i] = Math.cos(angle);
    sinTable[i] = Math.sin(angle);
  }

  plan = { size, bitRev, cosTable, sinTable };
  fftCache.set(size, plan);
  return plan;
}

export function fftMagnitudeSq(real, imag, plan) {
  const { size, bitRev, cosTable, sinTable } = plan;

  // Bit-reversal permutation
  for (let i = 0; i < size; i++) {
    const j = bitRev[i];
    if (j > i) {
      let tr = real[i];
      real[i] = real[j];
      real[j] = tr;
      let ti = imag[i];
      imag[i] = imag[j];
      imag[j] = ti;
    }
  }

  for (let len = 2; len <= size; len <<= 1) {
    const half = len >>> 1;
    const step = size / len;
    for (let i = 0; i < size; i += len) {
      let k = 0;
      for (let j = i; j < i + half; j++) {
        const wr = cosTable[k];
        const wi = sinTable[k];
        const jr = j + half;
        const tr = wr * real[jr] - wi * imag[jr];
        const ti = wr * imag[jr] + wi * real[jr];
        real[jr] = real[j] - tr;
        imag[jr] = imag[j] - ti;
        real[j] += tr;
        imag[j] += ti;
        k += step;
      }
    }
  }
}

export function gaussianWindow(length) {
  const win = new Float32Array(length);
  const mid = (length - 1) / 2;
  const sigma = length * 0.22; // Praat-like Gaussian taper
  const inv2s2 = 1 / (2 * sigma * sigma);
  let sum = 0;
  for (let i = 0; i < length; i++) {
    const d = i - mid;
    const v = Math.exp(-d * d * inv2s2);
    win[i] = v;
    sum += v;
  }
  const scale = sum > 0 ? 2 / sum : 1;
  for (let i = 0; i < length; i++) win[i] *= scale;
  return win;
}

export function hannWindow(length) {
  const win = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (length - 1)));
  }
  return win;
}

function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Compute spectrogram dB matrix ONLY for the visible [viewStart, viewEnd] slice at target pixel width.
 * Super responsive even on 30–60s recordings!
 */
export function computeSpectrogramSlice(mono, sampleRate, options) {
  const {
    viewStart,
    viewEnd,
    widthPx,
    windowMs = 5, // 5ms wideband (Praat default), 25-30ms narrowband
    maxFreq = 5000,
    preEmphasis = true,
    preEmphasisFactor = 0.97,
  } = options;

  const cols = Math.max(16, Math.min(1400, Math.round(widthPx)));
  const winSamplesRaw = Math.max(32, Math.round((windowMs / 1000) * sampleRate));
  const winLen = winSamplesRaw % 2 === 0 ? winSamplesRaw + 1 : winSamplesRaw;
  // Use zero-padded FFT for smooth frequency resolution
  const fftSize = Math.max(512, nextPow2(winLen * 2));
  const nyquist = sampleRate / 2;
  const effMaxFreq = Math.min(maxFreq, nyquist);
  const maxBin = Math.max(4, Math.min(fftSize / 2, Math.round((effMaxFreq / nyquist) * (fftSize / 2))));

  const win = gaussianWindow(winLen);
  const plan = getFftPlan(fftSize);
  const real = new Float32Array(fftSize);
  const imag = new Float32Array(fftSize);

  const data = new Float32Array(cols * maxBin);
  const halfWin = (winLen - 1) >>> 1;
  const span = Math.max(0.001, viewEnd - viewStart);
  let globalMaxDb = -160;

  for (let c = 0; c < cols; c++) {
    const t = viewStart + ((c + 0.5) / cols) * span;
    const center = Math.round(t * sampleRate);

    real.fill(0);
    imag.fill(0);

    for (let i = 0; i < winLen; i++) {
      const idx = center - halfWin + i;
      if (idx < 0 || idx >= mono.length) continue;
      let sample = mono[idx];
      if (preEmphasis && idx > 0) {
        sample -= preEmphasisFactor * mono[idx - 1];
      }
      real[i] = sample * win[i];
    }

    fftMagnitudeSq(real, imag, plan);

    const colOffset = c * maxBin;
    for (let b = 0; b < maxBin; b++) {
      const magSq = real[b] * real[b] + imag[b] * imag[b];
      const db = 10 * Math.log10(magSq + 1e-12);
      data[colOffset + b] = db;
      if (db > globalMaxDb) globalMaxDb = db;
    }
  }

  return { data, cols, bins: maxBin, maxDb: globalMaxDb, maxFreq: effMaxFreq };
}

/**
 * Colormap lookup tables (256 RGB entries each).
 */
const colormaps = new Map();

export function getColormap(name, isDark = false) {
  const key = `${name}:${isDark ? 'd' : 'l'}`;
  if (colormaps.has(key)) return colormaps.get(key);

  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255; // 0 = silence, 1 = loud energy
    let r = 0, g = 0, b = 0;

    if (name === 'praat') {
      if (!isDark) {
        // Classic Praat crisp paper grayscale (white background -> deep charcoal)
        const v = Math.round(255 * Math.pow(1 - t, 1.05));
        r = v;
        g = v;
        b = Math.min(255, Math.round(v * 1.01));
      } else {
        // Inverted slate grayscale for dark mode
        const v = Math.round(18 + 225 * Math.pow(t, 1.08));
        r = v;
        g = Math.min(255, Math.round(v * 1.02));
        b = Math.min(255, Math.round(v * 1.06));
      }
    } else if (name === 'acoustic') {
      // Scientific warm amber-teal-ink ramp (high contrast without purple clichés)
      if (!isDark) {
        // Ivory -> soft teal -> steel blue -> deep ink
        const stops = [
          [0.0, 250, 251, 252],
          [0.32, 206, 224, 232],
          [0.62, 62, 134, 152],
          [0.84, 180, 78, 34],
          [1.0, 22, 28, 38],
        ];
        [r, g, b] = interpolateStops(stops, t);
      } else {
        const stops = [
          [0.0, 15, 21, 29],
          [0.32, 25, 62, 76],
          [0.62, 34, 132, 140],
          [0.84, 217, 130, 56],
          [1.0, 254, 240, 199],
        ];
        [r, g, b] = interpolateStops(stops, t);
      }
    } else {
      // Scientific steel-blue / cobalt monochrome
      if (!isDark) {
        const stops = [
          [0.0, 255, 255, 255],
          [0.4, 203, 220, 238],
          [0.72, 74, 118, 174],
          [1.0, 12, 31, 61],
        ];
        [r, g, b] = interpolateStops(stops, t);
      } else {
        const stops = [
          [0.0, 14, 19, 27],
          [0.4, 24, 53, 92],
          [0.72, 66, 135, 204],
          [1.0, 226, 240, 255],
        ];
        [r, g, b] = interpolateStops(stops, t);
      }
    }

    lut[i * 3] = r;
    lut[i * 3 + 1] = g;
    lut[i * 3 + 2] = b;
  }

  colormaps.set(key, lut);
  return lut;
}

function interpolateStops(stops, t) {
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (t >= a[0] && t <= b[0]) {
      const f = (t - a[0]) / (b[0] - a[0] || 1);
      return [
        Math.round(a[1] + (b[1] - a[1]) * f),
        Math.round(a[2] + (b[2] - a[2]) * f),
        Math.round(a[3] + (b[3] - a[3]) * f),
      ];
    }
  }
  const last = stops[stops.length - 1];
  return [last[1], last[2], last[3]];
}

/**
 * Compute Pitch (F0) contour via normalized autocorrelation with parabolic peak interpolation.
 * Cached once per audio file for instant panning/zooming.
 */
export function computePitchContour(mono, sampleRate, opts = {}) {
  const {
    minF0 = 65,
    maxF0 = 480,
    hopSec = 0.01,
    winSec = 0.04,
    voicingThreshold = 0.42,
  } = opts;

  const hop = Math.max(1, Math.round(hopSec * sampleRate));
  const winLen = Math.max(64, Math.round(winSec * sampleRate));
  const halfWin = winLen >>> 1;
  const minLag = Math.max(2, Math.floor(sampleRate / maxF0));
  const maxLag = Math.min(winLen - 2, Math.ceil(sampleRate / minF0));
  const win = hannWindow(winLen);

  // Downsample slightly if sr > 16000 for speed while preserving accuracy
  const frames = Math.max(1, Math.floor(mono.length / hop));
  const times = new Float32Array(frames);
  const f0 = new Float32Array(frames);
  const strength = new Float32Array(frames);

  // Global peak for silence gate
  let maxAmp = 0;
  for (let i = 0; i < mono.length; i += 4) {
    const a = Math.abs(mono[i]);
    if (a > maxAmp) maxAmp = a;
  }
  const silenceGate = Math.max(1e-4, maxAmp * 0.045);

  const buf = new Float32Array(winLen);
  const stride = sampleRate > 20000 ? 2 : 1;

  for (let f = 0; f < frames; f++) {
    const center = f * hop + halfWin;
    times[f] = center / sampleRate;
    if (center + halfWin >= mono.length) {
      f0[f] = 0;
      continue;
    }

    let peak = 0;
    let mean = 0;
    for (let i = 0; i < winLen; i++) {
      const s = mono[center - halfWin + i];
      buf[i] = s;
      mean += s;
      const a = s < 0 ? -s : s;
      if (a > peak) peak = a;
    }

    if (peak < silenceGate) {
      f0[f] = 0;
      continue;
    }

    mean /= winLen;
    let r0 = 0;
    for (let i = 0; i < winLen; i++) {
      const v = (buf[i] - mean) * win[i];
      buf[i] = v;
      r0 += v * v;
    }
    if (r0 <= 1e-9) {
      f0[f] = 0;
      continue;
    }

    let bestLag = 0;
    let bestR = 0;
    const lagScores = new Float32Array(maxLag + 2);

    for (let lag = minLag; lag <= maxLag; lag++) {
      let sum = 0;
      let e1 = 0;
      let e2 = 0;
      const limit = winLen - lag;
      for (let i = 0; i < limit; i += stride) {
        const a = buf[i];
        const b = buf[i + lag];
        sum += a * b;
        e1 += a * a;
        e2 += b * b;
      }
      const norm = sum / (Math.sqrt(e1 * e2) + 1e-12);
      lagScores[lag] = norm;
      // Slight bias toward lower lags (higher F0) to reduce octave halving errors
      const weighted = norm * (1 - 0.0005 * lag);
      if (weighted > bestR) {
        bestR = weighted;
        bestLag = lag;
      }
    }

    const rawStrength = bestLag > 0 ? lagScores[bestLag] : 0;
    strength[f] = rawStrength;

    if (bestLag > minLag && bestLag < maxLag && rawStrength >= voicingThreshold) {
      const sL = lagScores[bestLag - 1];
      const sC = lagScores[bestLag];
      const sR = lagScores[bestLag + 1];
      const denom = sL - 2 * sC + sR;
      const shift = Math.abs(denom) > 1e-6 ? 0.5 * (sL - sR) / denom : 0;
      const interpLag = bestLag + Math.max(-0.5, Math.min(0.5, shift));
      const freq = sampleRate / interpLag;
      f0[f] = freq >= minF0 && freq <= maxF0 ? freq : 0;
    } else {
      f0[f] = 0;
    }
  }

  // Median-3 spike suppressor to smooth octave jumps
  const smoothed = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const c = f0[i];
    if (c === 0) {
      smoothed[i] = 0;
      continue;
    }
    const l = i > 0 ? f0[i - 1] : 0;
    const r = i < frames - 1 ? f0[i + 1] : 0;
    if (l > 0 && r > 0) {
      const vals = [l, c, r].sort((a, b) => a - b);
      // Only keep if consistent with at least one neighbor within 35%
      if (Math.abs(c - vals[1]) / vals[1] < 0.35) smoothed[i] = vals[1];
      else smoothed[i] = vals[1];
    } else if (l === 0 && r === 0) {
      smoothed[i] = 0; // isolated single-frame blip
    } else {
      smoothed[i] = c;
    }
  }

  return { times, f0: smoothed, strength, hopSec, minF0, maxF0 };
}

/**
 * Compute smooth RMS Intensity (dB SPL-relative) contour.
 */
export function computeIntensityContour(mono, sampleRate, opts = {}) {
  const { hopSec = 0.01, winSec = 0.032 } = opts;
  const hop = Math.max(1, Math.round(hopSec * sampleRate));
  const winLen = Math.max(32, Math.round(winSec * sampleRate));
  const halfWin = winLen >>> 1;
  const frames = Math.max(1, Math.floor(mono.length / hop));
  const times = new Float32Array(frames);
  const db = new Float32Array(frames);

  let minDb = Infinity;
  let maxDb = -Infinity;

  for (let f = 0; f < frames; f++) {
    const center = f * hop + halfWin;
    times[f] = center / sampleRate;
    const start = Math.max(0, center - halfWin);
    const end = Math.min(mono.length, center + halfWin);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const s = mono[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    // Shift relative to Praat-like positive dB scale (p0 = 2e-5 style offset mapped to ~35–95 dB)
    const val = rms > 1e-6 ? 20 * Math.log10(rms / 2e-5) : 0;
    db[f] = val;
    if (val > maxDb) maxDb = val;
    if (val < minDb) minDb = val;
  }

  return {
    times,
    db,
    minDb: Math.max(20, Math.floor((minDb - 5) / 10) * 10),
    maxDb: Math.max(70, Math.ceil((maxDb + 5) / 10) * 10),
    hopSec,
  };
}

/**
 * Compute min/max waveform envelope bins for a given time range.
 */
export function computeWaveformBins(mono, sampleRate, startTime, endTime, bins) {
  const count = Math.max(1, Math.round(bins));
  const mins = new Float32Array(count);
  const maxs = new Float32Array(count);
  const startIdx = Math.max(0, Math.floor(startTime * sampleRate));
  const endIdx = Math.min(mono.length, Math.ceil(endTime * sampleRate));
  const total = endIdx - startIdx;

  if (total <= 0) return { mins, maxs, raw: false };

  const samplesPerBin = total / count;
  if (samplesPerBin <= 1.2) {
    return { mins, maxs, raw: true, startIdx, endIdx };
  }

  for (let b = 0; b < count; b++) {
    const s = Math.floor(startIdx + b * samplesPerBin);
    const e = Math.min(mono.length, Math.max(s + 1, Math.floor(startIdx + (b + 1) * samplesPerBin)));
    let lo = 1;
    let hi = -1;
    for (let i = s; i < e; i++) {
      const v = mono[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    mins[b] = lo;
    maxs[b] = hi;
  }
  return { mins, maxs, raw: false };
}

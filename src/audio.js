/**
 * Audio loading, NIST SPHERE (.sph / disguised .wav) decoding, and metadata utilities.
 * Handles BU Radio Corpus NIST_1A files natively in the browser alongside standard RIFF WAV/MP3/FLAC/OGG.
 */

export function parseNistSphereHeader(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 16) return null;
  const magic = String.fromCharCode(...bytes.slice(0, 7));
  if (magic !== 'NIST_1A') return null;

  const headerSizeStr = String.fromCharCode(...bytes.slice(8, 16)).trim();
  const headerSize = parseInt(headerSizeStr, 10);
  if (!Number.isFinite(headerSize) || headerSize <= 0 || headerSize > bytes.length) {
    throw new Error(`Invalid NIST SPHERE header size: "${headerSizeStr}"`);
  }

  const headerText = new TextDecoder('ascii').decode(bytes.slice(0, headerSize));
  const meta = {};
  for (const line of headerText.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 3 && parts[1].startsWith('-')) {
      meta[parts[0]] = parts.slice(2).join(' ');
    }
  }
  return { headerSize, meta };
}

export function decodeNistSphere(buffer, audioCtx) {
  const parsed = parseNistSphereHeader(buffer);
  if (!parsed) return null;

  const { headerSize, meta } = parsed;
  const sampleRate = parseInt(meta.sample_rate || '16000', 10);
  const channels = parseInt(meta.channel_count || '1', 10);
  const bytesPerSample = parseInt(meta.sample_n_bytes || '2', 10);
  const coding = (meta.sample_coding || 'pcm').toLowerCase();
  const byteFormat = meta.sample_byte_format || '01'; // '01' = LE, '10' = BE

  if (!coding.includes('pcm')) {
    throw new Error(
      `Unsupported NIST SPHERE encoding "${coding}". Only linear PCM is supported in-browser.`
    );
  }

  const littleEndian = byteFormat !== '10';
  const view = new DataView(buffer, headerSize);
  const totalSamples = Math.floor(view.byteLength / bytesPerSample);
  const frameCount = Math.floor(totalSamples / channels);

  const audioBuffer = audioCtx.createBuffer(channels, frameCount, sampleRate);
  const chData = Array.from({ length: channels }, (_, c) => audioBuffer.getChannelData(c));

  if (bytesPerSample === 2) {
    let offset = 0;
    for (let i = 0; i < frameCount; i++) {
      for (let c = 0; c < channels; c++) {
        chData[c][i] = view.getInt16(offset, littleEndian) / 32768;
        offset += 2;
      }
    }
  } else if (bytesPerSample === 1) {
    let offset = 0;
    for (let i = 0; i < frameCount; i++) {
      for (let c = 0; c < channels; c++) {
        chData[c][i] = (view.getUint8(offset) - 128) / 128;
        offset += 1;
      }
    }
  } else if (bytesPerSample === 4) {
    let offset = 0;
    for (let i = 0; i < frameCount; i++) {
      for (let c = 0; c < channels; c++) {
        chData[c][i] = view.getInt32(offset, littleEndian) / 2147483648;
        offset += 4;
      }
    }
  } else {
    throw new Error(`Unsupported NIST SPHERE sample width: ${bytesPerSample} bytes`);
  }

  return {
    audioBuffer,
    format: 'NIST_SPHERE',
    meta,
  };
}

export async function decodeAudioArrayBuffer(buffer, audioCtx) {
  const sphere = decodeNistSphere(buffer, audioCtx);
  if (sphere) {
    return {
      audioBuffer: sphere.audioBuffer,
      mono: mixToMono(sphere.audioBuffer),
      format: 'NIST_SPHERE',
      meta: sphere.meta,
    };
  }

  // Copy buffer because decodeAudioData detaches it
  const copy = buffer.slice(0);
  const audioBuffer = await audioCtx.decodeAudioData(copy);
  return {
    audioBuffer,
    mono: mixToMono(audioBuffer),
    format: detectAudioFormat(buffer),
    meta: {},
  };
}

export function detectAudioFormat(buffer) {
  const bytes = new Uint8Array(buffer, 0, Math.min(12, buffer.byteLength));
  const ascii = String.fromCharCode(...bytes);
  if (ascii.startsWith('NIST_1A')) return 'NIST_SPHERE';
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WAVE') return 'RIFF_WAVE';
  if (ascii.startsWith('fLaC')) return 'FLAC';
  if (ascii.startsWith('OggS')) return 'OGG';
  if (ascii.startsWith('ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'MP3';
  return 'AUDIO';
}

export function mixToMono(audioBuffer) {
  const { numberOfChannels, length } = audioBuffer;
  if (numberOfChannels === 1) {
    return new Float32Array(audioBuffer.getChannelData(0));
  }
  const out = new Float32Array(length);
  for (let c = 0; c < numberOfChannels; c++) {
    const ch = audioBuffer.getChannelData(c);
    for (let i = 0; i < length; i++) out[i] += ch[i];
  }
  const inv = 1 / numberOfChannels;
  for (let i = 0; i < length; i++) out[i] *= inv;
  return out;
}

export function computeSignalStats(mono, startIdx = 0, endIdx = mono.length) {
  const s = Math.max(0, startIdx);
  const e = Math.min(mono.length, endIdx);
  if (e <= s) return { peak: 0, rms: 0, rmsDb: -96 };
  let peak = 0;
  let sumSq = 0;
  for (let i = s; i < e; i++) {
    const v = mono[i];
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / (e - s));
  const rmsDb = rms > 1e-7 ? 20 * Math.log10(rms) : -96;
  return { peak, rms, rmsDb };
}

export function findNearestZeroCrossing(mono, sampleRate, time, searchWindowSec = 0.004) {
  const idx = Math.round(time * sampleRate);
  const radius = Math.max(1, Math.round(searchWindowSec * sampleRate));
  const start = Math.max(1, idx - radius);
  const end = Math.min(mono.length - 1, idx + radius);
  let bestIdx = idx;
  let bestDist = Infinity;
  for (let i = start; i <= end; i++) {
    if ((mono[i - 1] <= 0 && mono[i] >= 0) || (mono[i - 1] >= 0 && mono[i] <= 0)) {
      const dist = Math.abs(i - idx);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
  }
  return bestIdx / sampleRate;
}

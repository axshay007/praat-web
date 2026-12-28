/**
 * Praat TextGrid parser (Long & Short ooTextFile formats), serializer,
 * CSV exporter, MFA metrics CSV parser, and phone/word classifier.
 */

const ARPABET_VOWELS = new Set([
  'AA', 'AE', 'AH', 'AO', 'AW', 'AY', 'EH', 'ER', 'EY', 'IH', 'IY', 'OW', 'OY', 'UH', 'UW',
]);

const IPA_VOWEL_RE = /[aeiouæɑɒɔəɚɛɜɝɪɨʊʌyøœɐɘɵɤɯʉ]/i;
const SILENCE_LABELS = new Set(['', 'sil', 'sp', '<sil>', '#']);
const OOV_LABELS = new Set(['<unk>', 'spn', 'oov', 'nsn', '<noise>', '<unk/>']);

/**
 * Classify a tier interval label as 'silence' | 'oov' | 'vowel' | 'consonant' | 'word'
 */
export function classifyLabel(label, tierName = '') {
  const clean = (label ?? '').trim();
  const lower = clean.toLowerCase();
  if (SILENCE_LABELS.has(lower)) return 'silence';
  if (OOV_LABELS.has(lower)) return 'oov';

  const t = tierName.toLowerCase();
  const isPhoneTier = t.includes('phone') || t.includes('phoneme') || t.includes('segment');
  if (isPhoneTier) {
    const base = clean.replace(/[0-2ˈˌː]/g, '').toUpperCase();
    if (ARPABET_VOWELS.has(base)) return 'vowel';
    if (clean.length <= 4 && IPA_VOWEL_RE.test(clean) && !/[bdfghjklmnpqrstvwxzθðʃʒŋ]/i.test(clean)) {
      return 'vowel';
    }
    return 'consonant';
  }
  return 'word';
}

/**
 * Tokenize a Praat ooTextFile stream into strings, numbers, and symbols.
 */
function tokenizePraat(text) {
  const tokens = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch <= ' ') {
      i++;
      continue;
    }
    // Comment line starting with '!'
    if (ch === '!') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    // Quoted string ("" escapes a literal quote inside Praat strings)
    if (ch === '"') {
      let s = '';
      i++;
      while (i < n) {
        if (text[i] === '"') {
          if (i + 1 < n && text[i + 1] === '"') {
            s += '"';
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          s += text[i++];
        }
      }
      tokens.push({ type: 'string', value: s });
      continue;
    }
    // Skip labels/punctuation in long format (e.g. `xmin =`, `item [1]:`)
    if (ch === '[' || ch === ']' || ch === '=' || ch === ':') {
      i++;
      continue;
    }
    // Read bare word or number
    let start = i;
    while (i < n && text[i] > ' ' && !'[]="!:'.includes(text[i])) i++;
    const raw = text.slice(start, i);
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(raw)) {
      tokens.push({ type: 'number', value: parseFloat(raw) });
    } else if (raw === '<exists>' || raw === '<absent>') {
      tokens.push({ type: 'flag', value: raw });
    } else {
      tokens.push({ type: 'word', value: raw });
    }
  }
  return tokens;
}

/**
 * Parse a Praat TextGrid file (both Long and Short ooTextFile formats).
 */
export function parseTextGrid(rawText) {
  const cleanText = rawText.replace(/^\uFEFF/, '');
  const tokens = tokenizePraat(cleanText);
  let pos = 0;

  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const nextNumber = () => {
    while (pos < tokens.length && tokens[pos].type !== 'number') pos++;
    if (pos >= tokens.length) throw new Error('Unexpected end of TextGrid while expecting number');
    return tokens[pos++].value;
  };
  const nextString = () => {
    while (pos < tokens.length && tokens[pos].type !== 'string') pos++;
    if (pos >= tokens.length) throw new Error('Unexpected end of TextGrid while expecting string');
    return tokens[pos++].value;
  };

  // Validate header loosely
  const headerSlice = tokens.slice(0, 12).filter((t) => t.type === 'string').map((t) => t.value);
  if (headerSlice.length >= 2 && headerSlice[1] !== 'TextGrid') {
    throw new Error(`Expected Object class "TextGrid", found "${headerSlice[1]}"`);
  }
  // Consume File type and Object class strings
  nextString();
  nextString();

  const xmin = nextNumber();
  const xmax = nextNumber();

  // Skip <exists> flag
  while (pos < tokens.length && tokens[pos].type !== 'flag' && tokens[pos].type !== 'number') pos++;
  if (peek()?.type === 'flag') next();

  const tierCount = nextNumber();
  const tiers = [];

  for (let t = 0; t < tierCount; t++) {
    // In long format there is `item [1]:` before `class = "IntervalTier"`.
    // Skip any index number before the tier class string.
    while (pos < tokens.length && tokens[pos].type !== 'string') pos++;
    const tierClass = nextString();
    const name = nextString();
    const tmin = nextNumber();
    const tmax = nextNumber();
    const count = nextNumber();

    if (tierClass === 'IntervalTier') {
      const intervals = [];
      for (let k = 0; k < count; k++) {
        // In long format, `intervals [1]:` emits an extra integer `1` right after `intervals`.
        if (peek()?.type === 'word' && peek().value === 'intervals') {
          next(); // 'intervals'
          if (peek()?.type === 'number') next(); // index k+1
        }
        const iMin = nextNumber();
        const iMax = nextNumber();
        const text = nextString();
        intervals.push({
          id: `${t}-${k}`,
          xmin: iMin,
          xmax: iMax,
          text,
        });
      }
      tiers.push({
        type: 'IntervalTier',
        name,
        xmin: tmin,
        xmax: tmax,
        intervals,
      });
    } else if (tierClass === 'TextTier') {
      const points = [];
      for (let k = 0; k < count; k++) {
        if (peek()?.type === 'word' && peek().value === 'points') {
          next();
          if (peek()?.type === 'number') next();
        }
        const time = nextNumber();
        const mark = nextString();
        points.push({
          id: `${t}-${k}`,
          time,
          mark,
        });
      }
      tiers.push({
        type: 'TextTier',
        name,
        xmin: tmin,
        xmax: tmax,
        points,
      });
    }
  }

  return { xmin, xmax, tiers };
}

function escapePraatString(s) {
  return String(s ?? '').replace(/"/g, '""');
}

function fmtTime(val) {
  if (!Number.isFinite(val)) return '0';
  const r = Math.round(val * 1e6) / 1e6;
  return Number.isInteger(r) ? `${r}` : String(r);
}

/**
 * Serialize a TextGrid object back into valid Praat Long ooTextFile format.
 */
export function serializeTextGrid(tg) {
  const lines = [
    'File type = "ooTextFile"',
    'Object class = "TextGrid"',
    '',
    `xmin = ${fmtTime(tg.xmin)}`,
    `xmax = ${fmtTime(tg.xmax)}`,
    'tiers? <exists>',
    `size = ${tg.tiers.length}`,
    'item []:',
  ];

  tg.tiers.forEach((tier, ti) => {
    lines.push(`    item [${ti + 1}]:`);
    lines.push(`        class = "${tier.type}"`);
    lines.push(`        name = "${escapePraatString(tier.name)}"`);
    lines.push(`        xmin = ${fmtTime(tier.xmin)}`);
    lines.push(`        xmax = ${fmtTime(tier.xmax)}`);

    if (tier.type === 'IntervalTier') {
      lines.push(`        intervals: size = ${tier.intervals.length}`);
      tier.intervals.forEach((iv, ii) => {
        lines.push(`        intervals [${ii + 1}]:`);
        lines.push(`            xmin = ${fmtTime(iv.xmin)}`);
        lines.push(`            xmax = ${fmtTime(iv.xmax)}`);
        lines.push(`            text = "${escapePraatString(iv.text)}"`);
      });
    } else {
      lines.push(`        points: size = ${tier.points.length}`);
      tier.points.forEach((pt, pi) => {
        lines.push(`        points [${pi + 1}]:`);
        lines.push(`            number = ${fmtTime(pt.time)}`);
        lines.push(`            mark = "${escapePraatString(pt.mark)}"`);
      });
    }
  });

  return lines.join('\n') + '\n';
}

/**
 * Export all tiers to a tidy CSV string.
 */
export function textGridToCsv(tg, fileName = '') {
  const rows = [['file', 'tier', 'label', 'start_s', 'end_s', 'duration_ms', 'category']];
  for (const tier of tg.tiers) {
    if (tier.type === 'IntervalTier') {
      for (const iv of tier.intervals) {
        const durMs = (iv.xmax - iv.xmin) * 1000;
        const cat = classifyLabel(iv.text, tier.name);
        rows.push([
          csvEscape(fileName),
          csvEscape(tier.name),
          csvEscape(iv.text),
          iv.xmin.toFixed(6),
          iv.xmax.toFixed(6),
          durMs.toFixed(2),
          cat,
        ]);
      }
    } else {
      for (const pt of tier.points) {
        rows.push([
          csvEscape(fileName),
          csvEscape(tier.name),
          csvEscape(pt.mark),
          pt.time.toFixed(6),
          pt.time.toFixed(6),
          '0.00',
          'point',
        ]);
      }
    }
  }
  return rows.map((r) => r.join(',')).join('\n') + '\n';
}

function csvEscape(val) {
  const s = String(val ?? '');
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * Parse MFA alignment_analysis.csv into a map keyed by lowercase file stem.
 */
export function parseMetricsCsv(csvText) {
  const lines = csvText.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  if (lines.length < 2) return {};
  const headers = lines[0].split(',').map((h) => h.trim());
  const out = {};
  for (let i = 1; i < lines.length; i++) {
    const vals = lines[i].split(',').map((v) => v.trim());
    const row = {};
    headers.forEach((h, idx) => {
      row[h] = vals[idx] ?? '';
    });
    const key = (row.file || '').replace(/\.[^.]+$/, '').toLowerCase();
    if (!key) continue;
    out[key] = {
      begin: parseFloat(row.begin) || 0,
      end: parseFloat(row.end) || 0,
      speaker_mfa: row.speaker || 'unknown',
      overall_log_likelihood: parseFloat(row.overall_log_likelihood),
      speech_log_likelihood: parseFloat(row.speech_log_likelihood),
      phone_duration_deviation: parseFloat(row.phone_duration_deviation),
      snr: parseFloat(row.snr),
    };
  }
  return out;
}

/**
 * Find child intervals in phoneTier overlapping an interval [xmin, xmax].
 */
export function findChildIntervals(parentInterval, childTier, eps = 0.002) {
  if (!parentInterval || !childTier || childTier.type !== 'IntervalTier') return [];
  const results = [];
  for (const iv of childTier.intervals) {
    if (iv.xmax <= parentInterval.xmin + eps) continue;
    if (iv.xmin >= parentInterval.xmax - eps) break;
    results.push(iv);
  }
  return results;
}

/**
 * Deep clone a TextGrid object (for undo/redo snapshots).
 */
export function cloneTextGrid(tg) {
  return {
    xmin: tg.xmin,
    xmax: tg.xmax,
    tiers: tg.tiers.map((tier) =>
      tier.type === 'IntervalTier'
        ? { ...tier, intervals: tier.intervals.map((iv) => ({ ...iv })) }
        : { ...tier, points: tier.points.map((pt) => ({ ...pt })) }
    ),
  };
}

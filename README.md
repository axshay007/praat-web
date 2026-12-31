# Praat Web — Interactive Forced Alignment Explorer

**Live Demo**: [https://axshay007.github.io/praat-web/](https://axshay007.github.io/praat-web/)

A zero-dependency, browser-based **Praat-style acoustic viewer and TextGrid alignment explorer** built with vanilla HTML, CSS, ES modules, Canvas 2D, and Web Audio API.

Pre-loaded with all **6 recordings, TextGrids, and MFA quality metrics** from `IIITH_assignment` (with NIST SPHERE `F2BJRLP*.wav` files cleanly converted to RIFF WAV — and native in-browser NIST SPHERE decoding when dragging and dropping raw files!).

## Features

- **Synchronized High-DPI Visualization**: Overview minimap with draggable viewport brush, adaptive time ruler, waveform envelope (zooms cleanly to individual samples), and real-time Gaussian-windowed FFT spectrogram.
- **Acoustic Overlays**: Wideband (5 ms) / Narrowband (25 ms) spectrogram toggle, pre-emphasis filter (`0.97`), dynamic range slider, 3 colormaps (Praat Grayscale, Acoustic, Cobalt), autocorrelation **Pitch (`F0`)** contour, and RMS **Intensity (`dB`)** contour.
- **Interactive Multi-Tier TextGrids**: Supports both Long and Short Praat `ooTextFile` formats (`IntervalTier` and `TextTier`). Click to inspect timing/acoustics and child phones, double-click to play, subtle tinting for vowels & silences, and automatic amber flagging for **OOV / `spn` / `<unk>`** tokens (including words whose aligned child phone is `spn`).
- **In-Browser Alignment Editing**: Toggle **Edit Mode (`E`)** to drag tier boundaries smoothly, double-click labels to rename inline, split at cursor, merge intervals, and Undo/Redo (`Ctrl+Z` / `Ctrl+Y`).
- **Playback & Navigation**: Play selection / visible range, loop, variable speed (`0.5×–1.5×`), smooth red playhead, search across words & phones (`/` + `Enter`), and full keyboard shortcuts (`?`).
- **Alignment Quality Analytics**: MFA CSV metrics (SNR, log-likelihoods, phone duration deviation), speaking rate (words/s, phones/s), speech/silence ratio bar, clickable phone duration bar chart (highlights occurrences on timeline), and z-score duration outlier jumps.
- **Client-Side Exports**: Export edited `.TextGrid`, full `.csv` interval table, or crisp `.png` snapshot.
- **Drag & Drop Any Local Files**: Supports RIFF `.wav`, **NIST SPHERE (`.sph` / disguised `.wav`)**, `.mp3`, `.flac`, `.ogg`, `.TextGrid`, and MFA `alignment_analysis.csv`.

## Quick Start

No build step or `npm install` needed — serve the directory with any static HTTP server:

```bash
cd praat-web
python3 -m http.server 4173
```

Then open `http://localhost:4173` in your browser.

## Project Structure

```text
praat-web/
├── index.html                 # Application shell & controls
├── styles.css                 # Light/Dark scientific studio design system
├── src/
│   ├── app.js                 # State, playback, editing, search, exports, UI wiring
│   ├── renderer.js            # High-DPI Canvas renderer + spectrogram cache
│   ├── dsp.js                 # Radix-2 FFT, spectrogram, pitch F0, intensity, binning
│   ├── textgrid.js            # Praat TextGrid long/short parser, serializer, CSV export
│   ├── audio.js               # Audio decoding + native NIST SPHERE parser
│   └── analytics.js           # Speaking rate, OOV/spn flagging, pauses, phone stats
├── tools/
│   └── prepare_samples.py     # Convert NIST SPHERE/WAV + TextGrids into manifest.json
└── public/samples/            # Pre-converted RIFF WAVs, TextGrids, CSV, manifest.json
```

## Keyboard Shortcuts

| Key | Action |
|---|---|
| `Space` | Play / Stop selection or visible window |
| `Tab` | Play visible window |
| `L` | Toggle loop playback |
| `I` / `O` | Zoom in / Zoom out |
| `S` / `A` | Zoom to selection / Show all |
| `←` / `→` | Pan view (`Shift` for larger step) |
| `E` | Toggle Edit Mode |
| `Ctrl+Z` / `Y` | Undo / Redo tier edits |
| `/` | Focus word/phone search |
| `?` | Show shortcuts dialog |

## Adding Your Own Corpus

```bash
python3 tools/prepare_samples.py \
  --audio-dir /path/to/wavs \
  --textgrid-dir /path/to/textgrids \
  --csv /path/to/alignment_analysis.csv \
  --out-dir public/samples
```

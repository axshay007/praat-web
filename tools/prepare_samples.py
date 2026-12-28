#!/usr/bin/env python3
"""
Prepare audio + Praat TextGrid pairs for Praat Web.
Automatically converts NIST SPHERE (.sph or disguised .wav) files to standard RIFF WAV
and writes public/samples/manifest.json.

Usage:
    python3 tools/prepare_samples.py \
        --audio-dir ../axshay007/IIITH_assignment/transcript_audio_data \
        --textgrid-dir ../axshay007/IIITH_assignment/output \
        --csv ../axshay007/IIITH_assignment/output/alignment_analysis.csv \
        --out-dir public/samples
"""

import argparse
import csv
import json
import shutil
import wave
from pathlib import Path


def read_sphere_file(path: Path):
    raw = path.read_bytes()
    if not raw.startswith(b"NIST_1A"):
        return None
    header_size = int(raw[8:16].strip())
    header_text = raw[:header_size].decode("ascii", errors="ignore")
    meta = {}
    for line in header_text.splitlines():
        parts = line.strip().split()
        if len(parts) >= 3 and parts[1].startswith("-"):
            meta[parts[0]] = " ".join(parts[2:])
    return meta, raw[header_size:]


def load_metrics_csv(csv_path: Path | None):
    if not csv_path or not csv_path.exists():
        return {}
    metrics = {}
    with csv_path.open(newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            key = row["file"].strip().lower()
            metrics[key] = {
                "begin": float(row["begin"]),
                "end": float(row["end"]),
                "speaker_mfa": row["speaker"].strip(),
                "overall_log_likelihood": float(row["overall_log_likelihood"]),
                "speech_log_likelihood": float(row["speech_log_likelihood"]),
                "phone_duration_deviation": float(row["phone_duration_deviation"]),
                "snr": float(row["snr"]),
            }
    return metrics


def main():
    parser = argparse.ArgumentParser(description="Convert audio + TextGrids into Praat Web samples.")
    parser.add_argument("--audio-dir", type=Path, required=True)
    parser.add_argument("--textgrid-dir", type=Path, required=True)
    parser.add_argument("--csv", type=Path, default=None)
    parser.add_argument("--out-dir", type=Path, default=Path("public/samples"))
    args = parser.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    metrics = load_metrics_csv(args.csv)

    tg_map = {p.stem.lower(): p for p in args.textgrid_dir.glob("*.TextGrid")}
    tg_map.update({p.stem.lower(): p for p in args.textgrid_dir.glob("*.textgrid")})

    manifest = []
    audio_files = sorted(
        list(args.audio_dir.glob("*.wav"))
        + list(args.audio_dir.glob("*.WAV"))
        + list(args.audio_dir.glob("*.sph"))
    )

    for audio_path in audio_files:
        stem = audio_path.stem.lower()
        tg_path = tg_map.get(stem)
        if not tg_path:
            print(f"Skipping {audio_path.name}: no matching TextGrid found.")
            continue

        dst_wav = args.out_dir / f"{stem}.wav"
        dst_tg = args.out_dir / f"{stem}.TextGrid"
        shutil.copy2(tg_path, dst_tg)

        sphere = read_sphere_file(audio_path)
        if sphere:
            meta, pcm = sphere
            sr = int(meta["sample_rate"])
            ch = int(meta["channel_count"])
            sw = int(meta["sample_n_bytes"])
            if meta.get("sample_byte_format", "01") == "10" and sw == 2:
                b = bytearray(pcm)
                b[0::2], b[1::2] = b[1::2], b[0::2]
                pcm = bytes(b)
            with wave.open(str(dst_wav), "wb") as w:
                w.setnchannels(ch)
                w.setsampwidth(sw)
                w.setframerate(sr)
                w.writeframes(pcm)
            orig_format = "NIST_SPHERE"
            corpus = meta.get("corpus_id", "unknown")
            speaker = meta.get("speaker_id", "unknown")
        else:
            shutil.copy2(audio_path, dst_wav)
            orig_format = "RIFF_WAVE"
            corpus = "corpus"
            speaker = stem.split("_")[0]

        with wave.open(str(dst_wav), "rb") as cw:
            sr = cw.getframerate()
            ch = cw.getnchannels()
            dur = cw.getnframes() / sr

        manifest.append(
            {
                "id": stem,
                "title": stem,
                "audioUrl": f"./public/samples/{stem}.wav",
                "textGridUrl": f"./public/samples/{stem}.TextGrid",
                "corpus": corpus,
                "speaker": speaker,
                "originalFormat": orig_format,
                "sampleRate": sr,
                "channels": ch,
                "duration": round(dur, 6),
                "metrics": metrics.get(stem),
            }
        )
        print(f"Prepared {stem} ({orig_format}, {sr}Hz, {dur:.3f}s)")

    manifest_path = args.out_dir / "manifest.json"
    manifest_path.write_text(json.dumps({"samples": manifest}, indent=2), encoding="utf-8")
    print(f"Wrote {manifest_path} ({len(manifest)} samples)")


if __name__ == "__main__":
    main()

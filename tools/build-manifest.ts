#!/usr/bin/env tsx
/**
 * Write voices.json: what each voice has, and where the speech sits in each
 * word file. Run before tagging a release, and commit the result.
 *
 *   npm run manifest            # all voices
 *   npm run manifest -- --check # exit 1 if voices.json is out of date
 *
 * {
 *   "timing": { ...the silence settings used },
 *   "voices": {
 *     "c": {
 *       "words": { "cat": { "fileDuration": 812, "speechStart": 190, "speechEnd": 640 }, ... },
 *       "arpa": ["AA", "AE", ...],
 *       "phonemes": ["cons_b", ...]
 *     },
 *     "r": { ... }
 *   }
 * }
 *
 * The app reads this for availability (which voice has which file) and for the
 * letter animation timings, which are spread across [speechStart, speechEnd].
 *
 * The timing algorithm is the one LP's scripts/build-phonetic-index.ts used
 * (silencedetect, merge near-adjacent silences, take the leading and trailing
 * blocks), moved here so it runs once per release, beside the files.
 */
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import FFMPEGstatic from 'ffmpeg-static';

const run = promisify(execFile);
const FFMPEG = FFMPEGstatic as unknown as string;
const ROOT = path.resolve(__dirname, '..');
const VOICES = path.join(ROOT, 'voices');
const OUT = path.join(ROOT, 'voices.json');

/**
 * Chosen empirically against Colin's (v1) word recordings. Check Rebecca's
 * against them before trusting: softer word endings could read as silence.
 */
const TIMING = {
  /** dB threshold below which audio is considered silence */
  noiseThresholdDb: -30,
  /** Minimum duration (seconds) for a region to count as silence */
  minSilenceDurationSec: 0.03,
  /** Max gap (ms) between adjacent silence regions to merge them */
  mergeGapMs: 30,
  /** A trailing silence region qualifies if it ends within this many ms of file end */
  trailingProximityMs: 120,
  /** A leading silence region must start within this many ms of file start */
  leadingProximityMs: 10,
};

export interface AudioTimingMs { fileDuration: number; speechStart: number; speechEnd: number }
interface Region { startMs: number; endMs: number }

/**
 * Duration is the container's (as ffprobe reports it), not the decoded sample
 * count: decoding drops the mp3 encoder padding (25-110 ms), which moves the
 * "trailing silence near the end" test and clips final stops (up: 430 -> 234).
 * The v1 timings LP shipped used the container duration.
 */
async function analyze(file: string): Promise<AudioTimingMs> {
  const { stderr: err } = await run(
    FFMPEG,
    ['-hide_banner', '-i', file, '-af',
      `silencedetect=noise=${TIMING.noiseThresholdDb}dB:d=${TIMING.minSilenceDurationSec}`, '-f', 'null', '-'],
  );
  const stderr = String(err);
  const d = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!d) throw new Error(`no duration for ${file}`);
  const fileDuration = Math.round((+d[1] * 3600 + +d[2] * 60 + parseFloat(d[3])) * 1000);

  const regions: Region[] = [];
  let pending: number | null = null;
  for (const line of stderr.split('\n')) {
    const s = line.match(/silence_start:\s*(-?[0-9.]+)/);
    if (s) { pending = Math.max(0, parseFloat(s[1])); continue; }
    const e = line.match(/silence_end:\s*([0-9.]+)/);
    if (e) {
      regions.push({ startMs: Math.round((pending ?? 0) * 1000), endMs: Math.round(parseFloat(e[1]) * 1000) });
      pending = null;
    }
  }
  if (pending !== null) regions.push({ startMs: Math.round(pending * 1000), endMs: fileDuration });

  return { fileDuration, ...speechBounds(merge(regions), fileDuration) };
}

function merge(regions: Region[]): Region[] {
  if (!regions.length) return [];
  const sorted = [...regions].sort((a, b) => a.startMs - b.startMs);
  const out: Region[] = [{ ...sorted[0] }];
  for (const r of sorted.slice(1)) {
    const prev = out[out.length - 1];
    if (r.startMs - prev.endMs <= TIMING.mergeGapMs) prev.endMs = Math.max(prev.endMs, r.endMs);
    else out.push({ ...r });
  }
  return out;
}

function speechBounds(regions: Region[], fileDuration: number): { speechStart: number; speechEnd: number } {
  let speechStart = 0;
  for (const r of regions) if (r.startMs <= TIMING.leadingProximityMs) speechStart = r.endMs;

  // Trailing silence: ends near file end, or what follows it is shorter than
  // the silence itself (a noise/fade tail, not speech). Earliest one wins.
  let speechEnd = fileDuration;
  for (const r of regions) {
    if (r.startMs <= speechStart) continue;
    const after = fileDuration - r.endMs;
    const nearEnd = r.endMs >= fileDuration - TIMING.trailingProximityMs;
    const tail = after > 0 && after < r.endMs - r.startMs;
    if (nearEnd || tail) { speechEnd = r.startMs; break; }
  }
  if (speechEnd <= speechStart) return { speechStart: 0, speechEnd: fileDuration };
  return { speechStart, speechEnd };
}

function names(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.mp3')).map((f) => f.slice(0, -4)).sort();
}

async function pool<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < xs.length) { const k = next++; out[k] = await f(xs[k]); }
  }));
  return out;
}

async function main() {
  const check = process.argv.includes('--check');
  const voices: Record<string, unknown> = {};
  for (const v of fs.readdirSync(VOICES).filter((d) => fs.statSync(path.join(VOICES, d)).isDirectory()).sort()) {
    const words = names(path.join(VOICES, v, 'words'));
    const timings = await pool(words, 8, (w) => analyze(path.join(VOICES, v, 'words', `${w}.mp3`)));
    voices[v] = {
      words: Object.fromEntries(words.map((w, k) => [w, timings[k]])),
      arpa: names(path.join(VOICES, v, 'arpa')),
      phonemes: names(path.join(VOICES, v, 'phonemes')),
    };
    console.log(`${v}: ${words.length} words, ${(voices[v] as { arpa: string[] }).arpa.length} arpa`);
  }
  const json = JSON.stringify({ timing: TIMING, voices }, null, 1) + '\n';
  if (check) {
    const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    if (cur !== json) { console.error('voices.json is out of date: npm run manifest'); process.exit(1); }
    console.log('voices.json is current');
    return;
  }
  fs.writeFileSync(OUT, json);
  console.log(`wrote ${path.relative(ROOT, OUT)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });

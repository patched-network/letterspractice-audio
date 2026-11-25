#!/usr/bin/env tsx
/**
 * Split recorder takes into one .wav per item, using the recorder's markers
 * rather than counting silences (cf. split-words.ts).
 *
 *   npm run split-marked -- sessions/<session> [--noise -40dB] [--no-highpass]
 *
 * Reads   <session>/01-raw/take-NN.{pcm|wav,json}
 * Writes  <session>/03-split/words/<word>.wav
 *         <session>/03-split/arpa/<PHONEME>.wav     (ALL-CAPS names)
 *         <session>/leftover.txt                    (items never kept, in list order)
 *         <session>/split-report.txt                (anything worth a listen)
 *
 * Each kept item's window runs from the previous keypress to its own, plus a
 * short tail (people press while a sound is still decaying). Within the window,
 * silencedetect finds the speech; the cut is that span plus SEGMENT_PADDING,
 * clamped to the window. With several kept takes of one item, the last wins.
 *
 * The 80 Hz highpass (RECORDING.md §2) is applied at the cut unless
 * --no-highpass. Then normalize as usual:
 *   npm run normalize -- <session>/03-split/words -o <session>/04-normalized/words
 */
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import FFMPEGstatic from 'ffmpeg-static';

const run = promisify(execFile);
const FFMPEG = FFMPEGstatic as unknown as string;

const SEGMENT_PADDING = 0.2; // s, as split-words.ts
const TAIL = 0.3; // s past the keypress
const MIN_SPEECH = 0.08; // s; shorter than this is a click, not a take
const LONG_SPEECH = 2.0; // s; longer suggests a double take or chatter

interface Segment { i: number; name: string; start: number; end: number; status: string }
interface Take { take: string; list: string; sampleRate: number; segments: Segment[]; stoppedAt?: number }

const args = process.argv.slice(2);
const flag = (f: string) => { const k = args.indexOf(f); if (k < 0) return null; return args.splice(k, 2)[1]; };
const noise = flag('--noise') ?? '-40dB';
const hpIdx = args.indexOf('--no-highpass');
const highpass = hpIdx < 0;
if (!highpass) args.splice(hpIdx, 1);
const SESSION = args[0];
if (!SESSION || !fs.existsSync(path.join(SESSION, '01-raw'))) {
  console.error('Usage: npm run split-marked -- sessions/<session> [--noise -40dB] [--no-highpass]');
  process.exit(2);
}
const RAW = path.join(SESSION, '01-raw');
const OUT = path.join(SESSION, '03-split');

function inputArgs(take: Take): string[] {
  const wav = path.join(RAW, `${take.take}.wav`);
  const pcm = path.join(RAW, `${take.take}.pcm`);
  // The .pcm is always complete up to the last flush; the .wav only exists for stopped takes.
  return fs.existsSync(pcm)
    ? ['-f', 's16le', '-ar', String(take.sampleRate), '-ac', '1', '-i', pcm]
    : ['-i', wav];
}

async function speechSpan(input: string[], t0: number, t1: number): Promise<[number, number] | null> {
  const { stderr } = await run(FFMPEG, [
    '-hide_banner', '-ss', t0.toFixed(3), '-to', t1.toFixed(3), ...input,
    '-af', `${highpass ? 'highpass=f=80:poles=2,' : ''}silencedetect=noise=${noise}:d=0.15`, '-f', 'null', '-',
  ]).catch((e) => e);
  const dur = t1 - t0;
  // Speech = complement of silences within [0, dur]
  const sil: [number, number][] = [];
  let open: number | null = null;
  for (const line of String(stderr).split('\n')) {
    const s = line.match(/silence_start: (-?[\d.]+)/);
    const e = line.match(/silence_end: ([\d.]+)/);
    if (s) open = Math.max(0, parseFloat(s[1]));
    if (e && open !== null) { sil.push([open, parseFloat(e[1])]); open = null; }
  }
  if (open !== null) sil.push([open, dur]);
  let lo = 0, hi = dur;
  if (sil.length && sil[0][0] <= 0.01) lo = sil[0][1];
  if (sil.length && sil[sil.length - 1][1] >= dur - 0.01) hi = sil[sil.length - 1][0];
  if (hi - lo < MIN_SPEECH) return null;
  return [t0 + lo, t0 + hi];
}

async function main() {
  const takes: Take[] = fs.readdirSync(RAW).filter((f) => /^take-\d+\.json$/.test(f)).sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(RAW, f), 'utf8')));
  if (!takes.length) { console.error(`No takes in ${RAW}`); process.exit(1); }

  // Last kept take of each name wins.
  const chosen = new Map<string, { take: Take; seg: Segment }>();
  for (const take of takes) for (const seg of take.segments) {
    if (seg.status === 'ok') chosen.set(seg.name, { take, seg });
  }

  const report: string[] = [];
  let n = 0;
  for (const [name, { take, seg }] of chosen) {
    const sr = take.sampleRate;
    const w0 = seg.start / sr;
    const w1 = seg.end / sr + TAIL;
    const input = inputArgs(take);
    const span = await speechSpan(input, w0, w1);
    const where = `${take.take} @ ${w0.toFixed(1)}s`;
    if (!span) { report.push(`NO SPEECH  ${name}  (${where})`); continue; }
    const len = span[1] - span[0];
    if (len > LONG_SPEECH) report.push(`LONG ${len.toFixed(1)}s  ${name}  (${where}): double take?`);
    if (span[1] >= w1 - 0.02) report.push(`RUNS PAST KEY  ${name}  (${where}): tail may be cut`);
    const a = Math.max(w0, span[0] - SEGMENT_PADDING);
    const b = Math.min(w1, span[1] + SEGMENT_PADDING);
    const dir = path.join(OUT, /^[A-Z_]+$/.test(name) ? 'arpa' : 'words');
    fs.mkdirSync(dir, { recursive: true });
    await run(FFMPEG, [
      '-y', '-hide_banner', '-loglevel', 'error', '-ss', a.toFixed(3), '-to', b.toFixed(3), ...input,
      ...(highpass ? ['-af', 'highpass=f=80:poles=2'] : []), '-c:a', 'pcm_s16le', path.join(dir, `${name}.wav`),
    ]);
    n++;
  }

  // Leftovers, in list order, from the most recent take's list.
  const listFile = path.resolve(__dirname, '..', takes[takes.length - 1].list ?? '');
  if (fs.existsSync(listFile)) {
    const left: string[] = [];
    for (const line of fs.readFileSync(listFile, 'utf8').split('\n')) {
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith('#')) { left.push(t); continue; }
      if (!chosen.has(t.split(/\s+/)[0])) left.push(t);
    }
    const cleaned = left.filter((l, k) => !(l.startsWith('#') && (k + 1 >= left.length || left[k + 1].startsWith('#'))));
    fs.writeFileSync(path.join(SESSION, 'leftover.txt'), cleaned.join('\n') + '\n');
    console.log(`leftover.txt: ${cleaned.filter((l) => !l.startsWith('#')).length} items not yet kept`);
  }
  fs.writeFileSync(path.join(SESSION, 'split-report.txt'), report.join('\n') + '\n');
  console.log(`Split ${n} items into ${OUT}/{words,arpa}`);
  if (report.length) console.log(`${report.length} to check (split-report.txt):\n  ` + report.join('\n  '));
}

main().catch((e) => { console.error(e); process.exit(1); });

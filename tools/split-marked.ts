#!/usr/bin/env tsx
/**
 * Split recorder takes into one .wav per item, using the recorder's markers
 * rather than counting silences (cf. split-words.ts).
 *
 *   npm run split-marked -- sessions/<session> [--noise -40dB] [--no-highpass]
 *
 * Reads   <session>/01-raw/take-NN.{pcm|wav,json}
 *         <session>/02-denoised/take-NN.wav          (if present: used instead of the raw audio)
 * Writes  <session>/03-split/words/<word>.wav
 *         <session>/03-split/arpa/<PHONEME>.wav     (ALL-CAPS names)
 *         <session>/leftover.txt                    (items never kept, in list order)
 *         <session>/split-report.txt                (anything worth a listen)
 *
 * Each kept item's window runs from the previous keypress to its own, plus a
 * short tail (people press while a sound is still decaying). Within the window,
 * silencedetect finds the sound; the cut is the utterance (the longest blob plus
 * neighbours within MERGE_GAP; stray ticks are dropped) plus SEGMENT_PADDING,
 * clamped to the window. With several kept takes of one item, the last wins.
 *
 * <session>/review.json (from the recorder's /review page) can, per item and take:
 *   rerecord: keep the cut but report it and list it in leftover.txt;
 *   onsets:   a hand-placed speech start; sound before it is ignored.
 * 03-split/cuts.json records where each cut sits in its take, for that page.
 *
 * Whole-take processing (e.g. Audacity noise reduction profiled on the take's
 * opening room tone) goes in 02-denoised/ under the same name. It must keep the
 * take's length and timing: the markers are sample positions. A file that is
 * shorter or longer than the raw take is refused.
 *
 * The 80 Hz highpass (RECORDING.md §2) is applied at the cut unless
 * --no-highpass (pass that if 02-denoised already has it; doubling it is harmless). Then normalize as usual:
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
/** sessions/<s>/review.json, written by the recorder's /review page. Entries apply to the named take only. */
interface Review {
  rerecord?: Record<string, { take: string; note?: string; at?: string }>;
  onsets?: Record<string, { take: string; t: number }>; // t: seconds into the take
}
interface Take { take: string; list: string; sampleRate: number; segments: Segment[]; stoppedAt?: number; inputs?: number[] }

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

const DENOISED = path.join(SESSION, '02-denoised');
const LENGTH_TOLERANCE = 0.03; // s; container rounding, not a real shift

async function durationOf(file: string): Promise<{ seconds: number; rate: number }> {
  const { stderr } = await run(FFMPEG, ['-hide_banner', '-i', file], {}).catch((e) => e);
  const d = String(stderr).match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const r = String(stderr).match(/Audio:.*?(\d+) Hz/);
  if (!d || !r) throw new Error(`can't read ${file}`);
  return { seconds: +d[1] * 3600 + +d[2] * 60 + parseFloat(d[3]), rate: +r[1] };
}

/** The audio to cut from: 02-denoised/<take>.wav if present (and safe), else the raw take. */
async function inputArgs(take: Take): Promise<string[]> {
  const wav = path.join(RAW, `${take.take}.wav`);
  const pcm = path.join(RAW, `${take.take}.pcm`);
  // The .pcm is always complete up to the last flush; the .wav only exists for stopped takes.
  const raw = fs.existsSync(pcm)
    ? ['-f', 's16le', '-ar', String(take.sampleRate), '-ac', '1', '-i', pcm]
    : ['-i', wav];
  const rawSeconds = fs.existsSync(pcm) ? fs.statSync(pcm).size / 2 / take.sampleRate : (await durationOf(wav)).seconds;

  const processed = path.join(DENOISED, `${take.take}.wav`);
  if (!fs.existsSync(processed)) {
    console.log(`${take.take}: raw audio`);
    return raw;
  }
  const p = await durationOf(processed);
  if (p.rate !== take.sampleRate) {
    throw new Error(`${processed} is ${p.rate} Hz but the take is ${take.sampleRate} Hz: export at the take's rate (markers are sample positions)`);
  }
  if (Math.abs(p.seconds - rawSeconds) > LENGTH_TOLERANCE) {
    throw new Error(`${processed} is ${p.seconds.toFixed(3)} s but the raw take is ${rawSeconds.toFixed(3)} s: the processing changed the length, so the markers no longer line up`);
  }
  console.log(`${take.take}: ${path.relative(SESSION, processed)}`);
  return ['-i', processed];
}

/** Non-silent stretches of [t0, t1], in absolute seconds. */
async function blobs(input: string[], t0: number, t1: number): Promise<[number, number][]> {
  const { stderr } = await run(FFMPEG, [
    '-hide_banner', '-ss', t0.toFixed(3), '-to', t1.toFixed(3), ...input,
    '-af', `${highpass ? 'highpass=f=80:poles=2,' : ''}silencedetect=noise=${noise}:d=0.03`, '-f', 'null', '-',
  ]).catch((e) => e);
  const dur = t1 - t0;
  const sil: [number, number][] = [];
  let open: number | null = null;
  for (const line of String(stderr).split('\n')) {
    const s = line.match(/silence_start: (-?[\d.]+)/);
    const e = line.match(/silence_end: ([\d.]+)/);
    if (s) open = Math.max(0, parseFloat(s[1]));
    if (e && open !== null) { sil.push([open, parseFloat(e[1])]); open = null; }
  }
  if (open !== null) sil.push([open, dur]);
  const out: [number, number][] = [];
  let at = 0;
  for (const [a, b] of sil) { if (a > at + 0.001) out.push([t0 + at, t0 + a]); at = Math.max(at, b); }
  if (at < dur - 0.001) out.push([t0 + at, t0 + dur]);
  return out;
}

/**
 * Where a key/pointer press could be heard: the event is stamped with the
 * samples captured so far, and input latency puts its sound a little later.
 */
const CLICK_BEFORE = 0.1; // measured on a laptop keyboard: press noise starts 30-50 ms before the stamp
const CLICK_AFTER = 0.15;
const CLICK_MAX = 0.15; // a blob this short inside a click zone is the click

/** Blobs within this gap of the anchor blob belong to the same utterance (covers stop closures). */
const MERGE_GAP = 0.35;
/** A left-out blob at least this long is worth a listen. */
const STRAY_REPORT = 0.12;

/**
 * The utterance: anchored on the longest blob, grown through neighbours less than
 * MERGE_GAP apart. Everything else (noise ticks, a stray breath, a second attempt) is stray.
 */
function cluster(blobs: [number, number][]): { span: [number, number] | null; stray: [number, number][] } {
  if (!blobs.length) return { span: null, stray: [] };
  let k = 0;
  blobs.forEach((b, i) => { if (b[1] - b[0] > blobs[k][1] - blobs[k][0]) k = i; });
  let lo = k, hi = k;
  while (lo > 0 && blobs[lo][0] - blobs[lo - 1][1] < MERGE_GAP) lo--;
  while (hi < blobs.length - 1 && blobs[hi + 1][0] - blobs[hi][1] < MERGE_GAP) hi++;
  return { span: [blobs[lo][0], blobs[hi][1]], stray: [...blobs.slice(0, lo), ...blobs.slice(hi + 1)] };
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

  const reviewFile = path.join(SESSION, 'review.json');
  const review: Review = fs.existsSync(reviewFile) ? JSON.parse(fs.readFileSync(reviewFile, 'utf8')) : {};
  const rerecord = new Set<string>();
  const cutsMeta: Record<string, { dir: string; take: string; start: number; end: number; onset: number; manual: boolean }> = {};

  const report: string[] = [];
  const written = new Set<string>();
  let n = 0;
  let clicks = 0;
  const inputs = new Map<string, string[]>();
  for (const [name, { take, seg }] of chosen) {
    const sr = take.sampleRate;
    const w0 = seg.start / sr;
    const w1 = seg.end / sr + TAIL;
    if (!inputs.has(take.take)) inputs.set(take.take, await inputArgs(take));
    const input = inputs.get(take.take)!;
    const where = `${take.take} @ ${w0.toFixed(1)}s`;
    const zones = (take.inputs ?? []).map((x) => [x / sr - CLICK_BEFORE, x / sr + CLICK_AFTER] as const)
      .filter(([z0, z1]) => z1 > w0 && z0 < w1);
    const inZone = ([b0, b1]: [number, number]) => zones.some(([z0, z1]) => b0 < z1 && b1 > z0);
    const all = await blobs(input, w0, w1);
    const speech = all.filter((bl) => !(bl[1] - bl[0] <= CLICK_MAX && inZone(bl)));
    clicks += all.length - speech.length;
    const manual = review.onsets?.[name]?.take === take.take ? review.onsets[name].t : null;
    const { span, stray } = cluster(manual === null ? speech : speech.filter((bl) => bl[1] > manual));
    if (span && manual !== null) span[0] = Math.max(manual, w0);
    if (review.rerecord?.[name]?.take === take.take) {
      rerecord.add(name);
      const note = review.rerecord[name].note;
      report.push(`RE-RECORD  ${name}  (${where})${note ? `: ${note}` : ''}`);
    }
    if (!span || span[1] - span[0] < MIN_SPEECH) { report.push(`NO SPEECH  ${name}  (${where})`); continue; }
    for (const [b0, b1] of stray) {
      if (b1 - b0 >= STRAY_REPORT) {
        report.push(`EXTRA SOUND ${(b1 - b0).toFixed(2)}s at +${(b0 - w0).toFixed(1)}s  ${name}  (${where}): left out; double take?`);
      }
    }
    if (zones.some(([z0, z1]) => z0 + CLICK_BEFORE > span[0] && z1 - CLICK_AFTER < span[1])) {
      report.push(`KEY DURING SPEECH  ${name}  (${where}): listen for a click`);
    }
    const len = span[1] - span[0];
    if (len > LONG_SPEECH) report.push(`LONG ${len.toFixed(1)}s  ${name}  (${where}): double take?`);
    if (span[1] >= w1 - 0.02) report.push(`RUNS PAST KEY  ${name}  (${where}): tail may be cut`);
    // Pad, but stop short of any click zone on either side.
    let a = Math.max(w0, span[0] - SEGMENT_PADDING);
    let b = Math.min(w1, span[1] + SEGMENT_PADDING);
    for (const [z0, z1] of zones) {
      if (z1 <= span[0] && z1 > a) a = z1;
      if (z0 >= span[1] && z0 < b) b = z0;
    }
    const sub = /^[A-Z_]+$/.test(name) ? 'arpa' : 'words';
    cutsMeta[name] = { dir: sub, take: take.take, start: a, end: b, onset: span[0], manual: manual !== null };
    const dir = path.join(OUT, sub);
    fs.mkdirSync(dir, { recursive: true });
    written.add(path.join(dir, `${name}.wav`));
    await run(FFMPEG, [
      '-y', '-hide_banner', '-loglevel', 'error', '-ss', a.toFixed(3), '-to', b.toFixed(3), ...input,
      ...(highpass ? ['-af', 'highpass=f=80:poles=2'] : []), '-ac', '1', '-c:a', 'pcm_s16le', path.join(dir, `${name}.wav`),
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
      const nm = t.split(/\s+/)[0];
      if (!chosen.has(nm) || rerecord.has(nm)) left.push(t);
    }
    const cleaned = left.filter((l, k) => !(l.startsWith('#') && (k + 1 >= left.length || left[k + 1].startsWith('#'))));
    fs.writeFileSync(path.join(SESSION, 'leftover.txt'), cleaned.join('\n') + '\n');
    console.log(`leftover.txt: ${cleaned.filter((l) => !l.startsWith('#')).length} items not yet kept`);
  }
  // Cuts from an earlier run that this run didn't make (item now NO SPEECH, take deleted) are stale.
  let stale = 0;
  for (const sub of ['arpa', 'words']) {
    const d = path.join(OUT, sub);
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d)) {
      const fp = path.join(d, f);
      if (f.endsWith('.wav') && !written.has(fp)) { fs.unlinkSync(fp); stale++; }
    }
  }
  if (stale) console.log(`removed ${stale} stale cut(s) from an earlier split`);
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'cuts.json'), JSON.stringify(cutsMeta, null, 1));
  fs.writeFileSync(path.join(SESSION, 'split-report.txt'), report.join('\n') + '\n');
  console.log(`Split ${n} items into ${OUT}/{words,arpa}; ignored ${clicks} click-like blips at key/pointer events`);
  if (report.length) console.log(`${report.length} to check (split-report.txt):\n  ` + report.join('\n  '));
}

main().catch((e) => { console.error(e); process.exit(1); });

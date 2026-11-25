#!/usr/bin/env tsx
/**
 * Recorder: a prompter + capture page for recording a word/phoneme list.
 *
 *   npm run record -- <session> <list> [--port 7771]
 *   npm run record -- voice2-r sessions/voice2/r-list.txt
 *
 * Serves tools/recorder/index.html and saves into sessions/<session>/01-raw/:
 *   take-NN.pcm    raw audio as it arrives (s16le mono, appended every ~2 s,
 *                  so a crash loses seconds, not the session)
 *   take-NN.json   markers: which stretch of the take is which item
 *   take-NN.wav    written when the take is stopped (for Audacity / validate)
 *
 * Then: npm run split-marked -- sessions/<session>   (see RECORDING.md),
 * or use /review, which lists the cuts in 03-split/, plays them, and can re-run the split.
 */
import http from 'http';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import FFMPEGstatic from 'ffmpeg-static';

const FFMPEG = FFMPEGstatic as unknown as string;
const ROOT = path.resolve(__dirname, '../..');

const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const PORT = portIdx >= 0 ? Number(args.splice(portIdx, 2)[1]) : 7771;
const [session, listArg] = args;
if (!session || !listArg || !/^[\w.-]+$/.test(session)) {
  console.error('Usage: npm run record -- <session-name> <list-file> [--port 7771]');
  process.exit(2);
}
const LIST = path.resolve(ROOT, listArg);
if (!fs.existsSync(LIST)) {
  console.error(`No list at ${LIST}`);
  process.exit(2);
}
const SESSION_DIR = path.join(ROOT, 'sessions', session);
const RAW = path.join(SESSION_DIR, '01-raw');
const SPLIT = path.join(SESSION_DIR, '03-split');
const REVIEW = path.join(SESSION_DIR, 'review.json');

type Review = {
  rerecord: Record<string, { take: string; note?: string; at: string }>;
  onsets: Record<string, { take: string; t: number }>;
};
function readReview(): Review {
  const r = fs.existsSync(REVIEW) ? JSON.parse(fs.readFileSync(REVIEW, 'utf8')) : {};
  return { rerecord: r.rerecord ?? {}, onsets: r.onsets ?? {} };
}
fs.mkdirSync(RAW, { recursive: true });

const TAKE_RE = /^take-\d{2,}$/;

function takes(): string[] {
  return fs
    .readdirSync(RAW)
    .filter((f) => /^take-\d+\.json$/.test(f))
    .sort()
    .map((f) => f.replace(/\.json$/, ''));
}

function body(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res: http.ServerResponse, code: number, data: unknown, type = 'application/json') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const take = url.searchParams.get('take') ?? '';
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'index.html')), 'text/html');
    }
    if (req.method === 'GET' && url.pathname === '/review') {
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'review.html')), 'text/html');
    }
    if (req.method === 'GET' && url.pathname === '/api/cuts') {
      const cuts: { dir: string; name: string; mtime: number }[] = [];
      for (const dir of ['arpa', 'words']) {
        const d = path.join(SPLIT, dir);
        if (!fs.existsSync(d)) continue;
        for (const f of fs.readdirSync(d)) {
          if (f.endsWith('.wav')) cuts.push({ dir, name: f.slice(0, -4), mtime: fs.statSync(path.join(d, f)).mtimeMs });
        }
      }
      const rep = path.join(SESSION_DIR, 'split-report.txt');
      const meta = path.join(SPLIT, 'cuts.json');
      return send(res, 200, {
        session,
        list: fs.readFileSync(LIST, 'utf8'),
        cuts,
        meta: fs.existsSync(meta) ? JSON.parse(fs.readFileSync(meta, 'utf8')) : {},
        review: readReview(),
        report: fs.existsSync(rep) ? fs.readFileSync(rep, 'utf8') : '',
      });
    }
    if (req.method === 'GET' && url.pathname === '/cut') {
      const dir = url.searchParams.get('dir') ?? '';
      const name = url.searchParams.get('name') ?? '';
      if (!['arpa', 'words'].includes(dir) || !/^[\w'-]+$/.test(name)) return send(res, 400, { error: 'bad cut' });
      const f = path.join(SPLIT, dir, `${name}.wav`);
      if (!fs.existsSync(f)) return send(res, 404, { error: 'no such cut' });
      return send(res, 200, fs.readFileSync(f), 'audio/wav');
    }
    if (req.method === 'POST' && url.pathname === '/api/review') {
      // {name, take, rerecord?: boolean, note?: string, onset?: number | null}
      const j = JSON.parse((await body(req)).toString('utf8'));
      if (typeof j.name !== 'string' || !TAKE_RE.test(j.take ?? '')) return send(res, 400, { error: 'bad review' });
      const r = readReview();
      if (j.rerecord === true) r.rerecord[j.name] = { take: j.take, note: j.note || undefined, at: new Date().toISOString() };
      if (j.rerecord === false) delete r.rerecord[j.name];
      if (typeof j.onset === 'number' && isFinite(j.onset)) r.onsets[j.name] = { take: j.take, t: Math.round(j.onset * 1000) / 1000 };
      if (j.onset === null) delete r.onsets[j.name];
      fs.writeFileSync(REVIEW, JSON.stringify(r, null, 1) + '\n');
      return send(res, 200, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/split') {
      const noise = url.searchParams.get('noise') ?? '-40dB';
      if (!/^-\d{1,2}(\.\d)?dB$/.test(noise)) return send(res, 400, { error: 'noise must look like -55dB' });
      const out = await new Promise<string>((resolve) =>
        execFile(
          process.execPath,
          [...process.execArgv, path.join(ROOT, 'tools', 'split-marked.ts'), path.relative(ROOT, SESSION_DIR), '--noise', noise],
          { cwd: ROOT },
          (err, stdout, stderr) => resolve(String(stdout) + String(stderr) + (err ? `\n(exit ${err.code})` : '')),
        ),
      );
      console.log(`✂ split-marked --noise ${noise}`);
      return send(res, 200, { out });
    }
    if (req.method === 'GET' && url.pathname === '/api/config') {
      const prior = takes().map((t) => JSON.parse(fs.readFileSync(path.join(RAW, `${t}.json`), 'utf8')));
      return send(res, 200, {
        session,
        listPath: path.relative(ROOT, LIST),
        list: fs.readFileSync(LIST, 'utf8'),
        takes: prior,
        review: readReview(),
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/take') {
      const n = takes().length + 1;
      const id = `take-${String(n).padStart(2, '0')}`;
      fs.writeFileSync(path.join(RAW, `${id}.json`), JSON.stringify({ take: id, segments: [] }));
      fs.writeFileSync(path.join(RAW, `${id}.pcm`), Buffer.alloc(0));
      console.log(`▶ ${id}`);
      return send(res, 200, { take: id });
    }
    if (!TAKE_RE.test(take)) return send(res, 400, { error: 'bad take' });

    if (req.method === 'POST' && url.pathname === '/api/pcm') {
      fs.appendFileSync(path.join(RAW, `${take}.pcm`), await body(req));
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/markers') {
      const json = JSON.parse((await body(req)).toString('utf8'));
      fs.writeFileSync(path.join(RAW, `${take}.json`), JSON.stringify(json, null, 1));
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/finish') {
      const meta = JSON.parse(fs.readFileSync(path.join(RAW, `${take}.json`), 'utf8'));
      const rate = String(meta.sampleRate ?? 48000);
      await new Promise<void>((resolve, reject) =>
        execFile(
          FFMPEG,
          ['-y', '-f', 's16le', '-ar', rate, '-ac', '1', '-i', path.join(RAW, `${take}.pcm`), path.join(RAW, `${take}.wav`)],
          (err) => (err ? reject(err) : resolve()),
        ),
      );
      const ok = (meta.segments ?? []).filter((s: { status: string }) => s.status === 'ok').length;
      console.log(`■ ${take}: ${ok} items kept, stopped at #${meta.stoppedAt}`);
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Recorder: http://127.0.0.1:${PORT}/`);
  console.log(`  session ${session} -> ${path.relative(ROOT, RAW)}/`);
  console.log(`  list    ${path.relative(ROOT, LIST)}`);
  console.log(`  prior takes: ${takes().length}`);
});

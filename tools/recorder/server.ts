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
 * Then: npm run split-marked -- sessions/<session>   (see RECORDING.md)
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
const RAW = path.join(ROOT, 'sessions', session, '01-raw');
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
    if (req.method === 'GET' && url.pathname === '/api/config') {
      const prior = takes().map((t) => JSON.parse(fs.readFileSync(path.join(RAW, `${t}.json`), 'utf8')));
      return send(res, 200, {
        session,
        listPath: path.relative(ROOT, LIST),
        list: fs.readFileSync(LIST, 'utf8'),
        takes: prior,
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

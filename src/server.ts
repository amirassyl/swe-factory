import express from 'express';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/;
type StartRun = (options: { idea: string; run: string; dir: string }) => Promise<unknown>;

function latestLog(root: string) {
  if (!fs.existsSync(root)) return;
  let latest: { id: string; file: string; modified: number } | undefined;
  for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || !safeId.test(dir.name)) continue;
    const file = path.join(root, dir.name, 'events.jsonl');
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() && (!latest || stat.mtimeMs > latest.modified)) {
      latest = { id: dir.name, file, modified: stat.mtimeMs };
    }
  }
  return latest;
}

// Only newline-terminated records are committed. A writer may be midway through the tail.
function records(file: string): unknown[] {
  const content = fs.readFileSync(file, 'utf8');
  return content.slice(0, content.lastIndexOf('\n') + 1).split('\n').filter(Boolean)
    .map(line => JSON.parse(line));
}

export function createDashboard(root: string, startRun: StartRun, publicDir = path.resolve('public')) {
  const app = express();
  let active: string | undefined;
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(req.hostname)) return res.sendStatus(403);
    next();
  });
  app.post('/run', express.json({ limit: '32kb' }), (req, res) => {
    const origin = req.get('origin');
    if (origin && origin !== 'http://' + req.get('host')) return res.sendStatus(403);
    if (!req.is('application/json')) return res.sendStatus(415);
    const idea = req.body?.idea;
    if (typeof idea !== 'string' || !idea.trim()) return res.status(400).json({ error: 'Enter an idea.' });
    if (active) return res.status(409).json({ error: 'A run is in progress.', runId: active });
    const run = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
    active = run;
    Promise.resolve().then(() => startRun({ idea: idea.trim(), run, dir: path.join(root, run) }))
      .catch(error => console.error('Factory run failed:', run, error instanceof Error ? error.message : error))
      .finally(() => { active = undefined; });
    res.status(202).json({ runId: run });
  });
  app.get('/replay', (_req, res) => {
    const log = latestLog(root);
    res.set('Cache-Control', 'no-store').json(log ? records(log.file) : []);
  });
  app.get('/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.flushHeaders();
    const [previousId, offset] = (req.get('last-event-id') || '').split('/');
    let id = previousId;
    let count = Number(offset) || 0;
    let modified = -1;
    function tick() {
      try {
        const log = latestLog(root);
        if (!log || (id === log.id && modified === log.modified)) return;
        if (id !== log.id) { id = log.id; count = 0; }
        const items = records(log.file);
        for (const item of items.slice(count)) {
          count++;
          res.write('id: ' + id + '/' + count + '\ndata: ' + JSON.stringify(item) + '\n\n');
        }
        modified = log.modified;
      } catch (error) {
        console.error('Error reading factory events:', error);
        res.end();
      }
    }
    const poll = setInterval(tick, 400);
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000);
    res.on('close', () => { clearInterval(poll); clearInterval(heartbeat); });
    tick();
  });
  app.use('/preview/:run', (req, res) => {
    const id = req.params.run;
    if (!safeId.test(id)) return res.sendStatus(404);
    const assets = path.join(root, id, 'app/public');
    const relative = decodeURIComponent(req.path).replace(/^\/+/, '') || 'index.html';
    if (relative.split('/').some(part => part.startsWith('.'))) return res.sendStatus(404);
    try {
      const file = fs.realpathSync(path.join(assets, relative));
      const canonicalAssets = path.join(fs.realpathSync(root), id, 'app/public');
      if (!file.startsWith(canonicalAssets + path.sep) || !fs.statSync(file).isFile()) return res.sendStatus(404);
      res.set({
        'Content-Security-Policy': "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; frame-ancestors 'self'",
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Access-Control-Allow-Origin': '*',
      }).sendFile(file);
    } catch { res.sendStatus(404); }
  });
  app.use(express.static(publicDir));
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { runFactory } = await import('./engine.js');
  const port = Number(process.env.PORT || 3000);
  createDashboard(path.resolve(process.env.RUNS_DIR || 'runs'), runFactory)
    .listen(port, '127.0.0.1', () => console.log('Dashboard at http://127.0.0.1:' + port));
}

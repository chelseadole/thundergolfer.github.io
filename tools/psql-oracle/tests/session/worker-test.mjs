// Browser test for js/psql/worker.js + worker-client.js in headless system Chrome.
//
//   cd tools/psql-oracle && npm i --no-save puppeteer-core   # once; not a saved dependency
//   node tests/session/worker-test.mjs [httpPort]
//
// Serves the repo root with python3 -m http.server, opens worker-test.html twice (cold
// HTTP cache, then warm), and prints the checks and timings. Needs network access to
// cdn.jsdelivr.net (PGlite 0.6.3).
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let puppeteer;
try { puppeteer = (await import('puppeteer-core')).default; } catch {
  console.error('puppeteer-core is not installed: cd tools/psql-oracle && npm i --no-save puppeteer-core');
  process.exit(2);
}

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const port = Number(process.argv[2] || 8775);

const http = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', root],
  { stdio: ['ignore', 'ignore', 'pipe'] });
await new Promise((resolve) => {
  http.stderr.on('data', () => {});
  const poll = async () => {
    try { await fetch(`http://127.0.0.1:${port}/`); resolve(); } catch { setTimeout(poll, 100); }
  };
  poll();
});

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run'] });
let failed = 0;
try {
  const page = await browser.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 404/.test(m.text())) console.log('[console]', m.text()); });
  page.on('response', (r) => { if (r.status() >= 400 && !r.url().endsWith('/favicon.ico')) console.log('[http]', r.status(), r.url()); });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  for (const label of ['cold HTTP cache', 'warm HTTP cache']) {
    const url = `http://127.0.0.1:${port}/tools/psql-oracle/tests/session/worker-test.html`;
    if (label.startsWith('cold')) await page.goto(url); else await page.reload();
    await page.waitForFunction('window.__results && window.__results.done', { timeout: 180000, polling: 200 });
    const res = await page.evaluate('window.__results');
    const bad = res.checks.filter((c) => !c.ok);
    failed += bad.length;
    console.log(`\n== ${label}: ${res.checks.length - bad.length}/${res.checks.length} checks passed`);
    for (const c of bad) console.log('FAIL', c.name, JSON.stringify(c.extra).slice(0, 500));
    console.log(`snapshot: ${(res.snapshotBytes / 1e6).toFixed(1)} MB`);
    for (const [k, v] of Object.entries(res.timings)) console.log(`${k}: ${typeof v === 'number' ? v.toFixed(0) + ' ms' : JSON.stringify(v)}`);
  }
} finally {
  await browser.close();
  http.kill();
}
process.exit(failed ? 1 : 0);

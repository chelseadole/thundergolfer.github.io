/**
 * terminal.js — browser UI for the psql 19 terminal on the home page.
 *
 * The database is PGlite in a Web Worker (worker-client.js); everything psql
 * prints comes from psql.js. This file only handles the DOM: input, history,
 * prompts, Ctrl+C / Ctrl+L / Ctrl+D, and lazy startup.
 *
 * Input/history handling adapted from "steve-cv" by Stephen Brandon,
 * https://github.com/slb350/steve-cv, used under the MIT License:
 *
 *   MIT License
 *   Copyright (c) 2026 Stephen Brandon
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a
 *   copy of this software and associated documentation files (the "Software"),
 *   to deal in the Software without restriction, including without limitation
 *   the rights to use, copy, modify, merge, publish, distribute, sublicense,
 *   and/or sell copies of the Software, and to permit persons to whom the
 *   Software is furnished to do so, subject to the following conditions:
 *
 *   The above copyright notice and this permission notice shall be included in
 *   all copies or substantial portions of the Software.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 *   FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
 *   DEALINGS IN THE SOFTWARE.
 */

import { PsqlWorkerClient } from './worker-client.js';
import { Psql } from './psql.js';

const SEED_URL = new URL('../../psql/seed.sql', import.meta.url).href;

let body, output, inputLine, promptEl, input;
let client = null, psql = null, started = false, queue = Promise.resolve();
let histIndex = 0;
let completions = null, lastTab = 0;

// Tab completion: backslash commands, schema objects and columns, SQL keywords.
// A simplified readline-style completer, not a port of psql's tab-complete.c.
const SLASH = ['\\a', '\\C', '\\c', '\\conninfo', '\\copyright', '\\d', '\\d+', '\\da', '\\dD', '\\df',
  '\\di', '\\dn', '\\dp', '\\ds', '\\dt', '\\dt+', '\\dT', '\\du', '\\dv', '\\dv+', '\\dx', '\\dconfig',
  '\\echo', '\\encoding', '\\errverbose', '\\f', '\\g', '\\gdesc', '\\gexec', '\\gset', '\\gx', '\\h',
  '\\H', '\\if', '\\elif', '\\else', '\\endif', '\\l', '\\l+', '\\p', '\\pset', '\\q', '\\qecho',
  '\\r', '\\s', '\\set', '\\sf', '\\sv', '\\t', '\\T', '\\timing', '\\unset', '\\warn', '\\x', '\\z', '\\?'];
const KEYWORDS = ['ALL', 'AND', 'ANALYZE', 'ARRAY', 'AS', 'ASC', 'BEGIN', 'BETWEEN', 'BY', 'CASE', 'CAST', 'COMMIT',
  'COUNT', 'CROSS', 'CURRENT_DATE', 'DESC', 'DISTINCT', 'ELSE', 'END', 'EXCEPT', 'EXISTS', 'EXPLAIN', 'EXTRACT',
  'FALSE', 'FILTER', 'FROM', 'FULL', 'GROUP', 'HAVING', 'ILIKE', 'IN', 'INNER', 'INTERSECT', 'INTERVAL', 'IS', 'JOIN',
  'LATERAL', 'LEFT', 'LIKE', 'LIMIT', 'NOT', 'NULL', 'NULLS', 'OFFSET', 'ON', 'OR', 'ORDER', 'OUTER', 'OVER',
  'PARTITION', 'RIGHT', 'ROLLBACK', 'SELECT', 'SET', 'SHOW', 'TABLE', 'THEN', 'TRUE', 'UNION', 'UNNEST', 'USING',
  'VALUES', 'WHEN', 'WHERE', 'WINDOW', 'WITH'];

async function loadCompletions() {
  const r = await client.exec(
    "SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace " +
    "WHERE n.nspname = 'public' AND c.relkind IN ('r','v','m','p') " +
    "UNION SELECT DISTINCT a.attname FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid " +
    "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace " +
    "WHERE n.nspname = 'public' AND c.relkind IN ('r','v','m','p') AND a.attnum > 0 AND NOT a.attisdropped");
  const names = r.results && r.results[0] && r.results[0].rows ? r.results[0].rows.map((row) => row[0]) : [];
  completions = names;
}

function complete() {
  const pos = input.selectionStart;
  const before = input.value.slice(0, pos);
  const m = /(\\[A-Za-z+?]*|[A-Za-z_][A-Za-z0-9_$]*)$/.exec(before);
  const word = m ? m[1] : '';
  let pool;
  if (word.startsWith('\\')) pool = SLASH;
  else {
    const lower = word === word.toLowerCase();
    pool = [...(completions || []), ...KEYWORDS.map((k) => (lower && word ? k.toLowerCase() : k))];
  }
  const matches = [...new Set(pool.filter((c) => c.toLowerCase().startsWith(word.toLowerCase())))].sort();
  if (!matches.length) return;
  const insert = (text) => {
    input.value = before.slice(0, before.length - word.length) + text + input.value.slice(pos);
    const at = before.length - word.length + text.length;
    input.setSelectionRange(at, at);
  };
  if (matches.length === 1) { insert(matches[0] + ' '); return; }
  let prefix = matches[0];
  for (const c of matches) while (!c.toLowerCase().startsWith(prefix.toLowerCase())) prefix = prefix.slice(0, -1);
  const now = Date.now();
  if (prefix.length > word.length) { insert(matches.find((c) => c.length >= prefix.length).slice(0, prefix.length)); lastTab = now; return; }
  if (now - lastTab < 1500) {
    // second Tab: list candidates in columns, like readline
    const w = Math.max(...matches.map((c) => c.length)) + 2;
    const per = Math.max(1, Math.floor(termColumns() / w));
    let out = '';
    matches.forEach((c, i) => { out += c.padEnd(w); if ((i + 1) % per === 0) out = out.trimEnd() + '\n'; });
    echo(promptEl.textContent, input.value);
    note(out.trimEnd() + '\n');
  }
  lastTab = now;
}

// Make http(s) URLs and email addresses in output clickable. The text itself is
// unchanged, so the terminal still shows exactly what psql printed.
const LINK_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|https?:\/\/[^\s|"'<>{},]+|\b(?:[A-Za-z0-9-]+\.)+(?:com|org|net|io|dev|us|eu|fm|co|edu|be)(?:\/[^\s|"'<>{},]*)?/g;

// A value wrapped onto several lines is still one link: when a URL runs to the right edge, the
// next line's first word continues it, and every fragment links to the whole address.
function findLinks(text) {
  const links = [];
  let from = 0;
  for (const m of text.matchAll(LINK_RE)) {
    if (m.index < from) continue;
    const frags = [[m.index, m.index + m[0].length]];
    let end = m.index + m[0].length;
    for (;;) {
      const eol = text.indexOf('\n', end);
      const lineStart = text.lastIndexOf('\n', end - 1) + 1;
      const lineEnd = eol < 0 ? text.length : eol;
      if (!/^ ?$/.test(text.slice(end, lineEnd)) || lineEnd - lineStart < renderedCols - 1 || eol < 0) break;
      const next = /^ +([^\s|"'<>{},]+)/.exec(text.slice(eol + 1, text.indexOf('\n', eol + 1) < 0 ? undefined : text.indexOf('\n', eol + 1)));
      if (!next) break;
      const start = eol + 1 + next[0].length - next[1].length;
      frags.push([start, start + next[1].length]);
      end = start + next[1].length;
    }
    // Trailing punctuation is not part of the address.
    const last = frags[frags.length - 1];
    const trail = /[.;:)]+$/.exec(text.slice(last[0], last[1]));
    if (trail) last[1] -= trail[0].length;
    if (last[1] <= last[0]) frags.pop();
    from = frags[frags.length - 1][1];
    links.push({ frags, url: frags.map(([x, y]) => text.slice(x, y)).join('') });
  }
  return links;
}

function appendText(el, text) {
  let last = 0;
  for (const { frags, url } of findLinks(text)) {
    const href = /^https?:\/\//.test(url) ? url : url.includes('@') && !url.includes('/') ? 'mailto:' + url : 'https://' + url;
    for (const [x, y] of frags) {
      if (x > last) el.append(text.slice(last, x));
      const a = document.createElement('a');
      a.className = 'terminal-link';
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = text.slice(x, y);
      el.append(a);
      last = y;
    }
  }
  if (last < text.length) el.append(text.slice(last));
}

function write(text, stream) {
  if (!text) return;
  const last = output.lastElementChild;
  if (last && last.dataset.stream === stream && !last.dataset.closed) {
    appendText(last, text);
  } else {
    const span = document.createElement('span');
    span.className = stream === 'err' ? 'psql-err' : 'psql-out';
    span.dataset.stream = stream;
    appendText(span, text);
    output.appendChild(span);
  }
  scroll();
}

function note(text) {
  const span = document.createElement('span');
  span.className = 'boot-dim';
  span.dataset.closed = '1';
  span.textContent = text;
  output.appendChild(span);
  scroll();
}

function echo(prompt, line) {
  const span = document.createElement('span');
  span.className = 'psql-echo';
  span.dataset.closed = '1';
  span.textContent = prompt + line + '\n';
  output.appendChild(span);
}

function scroll() { requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; }); }

function termColumns() {
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
  probe.textContent = 'M'.repeat(20);
  body.appendChild(probe);
  const cw = probe.getBoundingClientRect().width / 20 || 8;
  probe.remove();
  const cs = getComputedStyle(body);
  const inner = body.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  // Phones: keep 2 columns of slack so rounding or a late font swap never pushes a line past the edge,
  // where CSS would re-wrap it from the left margin.
  return Math.max(20, Math.floor(inner / cw) - (isPhone ? 2 : 0));
}

function showPrompt() {
  promptEl.textContent = psql ? psql.prompt() : '';
  inputLine.style.display = '';
  input.disabled = false;
  input.focus({ preventScroll: true });
  scroll();
}

async function start() {
  if (started) return;
  started = true;
  try {
    client = new PsqlWorkerClient({ workerUrl: new URL('./worker.js', import.meta.url) });
    await client.start({ seedUrl: SEED_URL });
    // Measure columns with the final font, not the fallback it swaps from.
    try { await document.fonts.ready; } catch {}
    newSession();
    loadCompletions().catch(() => {});
  } catch {
    note('Could not start the in-browser database (it is loaded from a CDN).\nCheck your connection and reload to try again.\n');
  }
}

function newSession() {
  psql = new Psql({ conn: client, write });
  log = [];
  psql.popt.termColumns = termColumns();
  // Not psql: when the wrapped format is used, break at word boundaries without
  // psql's "." wrap markers. (Only the start-up query asks for wrapped.)
  psql.popt.wordWrap = true;
  // Phones: like a ~/.psqlrc with \\x auto, so wide results switch to records.
  if (isPhone) {
    psql.popt.expanded = 'auto';
    // ...and \\pset format wrapped, so long values wrap to the screen instead of running off it.
    psql.popt.format = 'wrapped';
    // Shorter prompt on phones, like a ~/.psqlrc with \\set PROMPT1/PROMPT2.
    psql.setVariable('PROMPT1', 'cdole%R%x%# ');
    psql.setVariable('PROMPT2', 'cdole%R%x%# ');
  }
  write(psql.banner(), 'out');
  histIndex = psql.history.length;
  // Optional query to run on start, typed at the prompt like any other input.
  const preload = (isPhone && body.dataset.preloadPhone) || body.dataset.preload;
  if (preload) {
    echo(psql.prompt(), preload);
    run(preload, false);
  } else {
    showPrompt();
  }
}

function exited() {
  note('\n[psql exited. Press Enter to start a new session.]\n');
  psql = null;
  showPrompt();
}

// Lines the visitor has run this session, so results can be re-rendered when the window width changes.
let log = [];
let renderedCols = 0;

function run(line, record = true) {
  if (record) log.push(line);
  inputLine.style.display = 'none';
  queue = queue.then(async () => {
    psql.popt.termColumns = renderedCols = termColumns();
    await psql.feedLine(line);
    histIndex = psql.history.length;
    if (psql.terminated) exited(); else showPrompt();
  });
}

const isPhone = matchMedia('(max-width: 40em), (pointer: coarse)').matches;

// Results are laid out for the width they ran at, and the browser re-wraps them from the left margin
// when the window narrows. So when the width changes, start over and replay the session at the new width.
let resizeTimer;
function rerenderOnResize() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!psql || psql.busy || inputLine.style.display === 'none' || termColumns() === renderedCols) return;
    const saved = log, draft = input.value;
    output.textContent = '';
    newSession();
    queue = queue.then(async () => {
      inputLine.style.display = 'none';
      for (const line of saved) {
        if (psql.terminated) break;
        echo(psql.prompt(), line);
        psql.popt.termColumns = renderedCols = termColumns();
        await psql.feedLine(line);
      }
      log = saved;
      histIndex = psql.history.length;
      if (psql.terminated) exited(); else { showPrompt(); input.value = draft; }
    });
  }, 250);
}

function cancelOrClear() {
  if (psql.busy) { psql.interrupt(); return; }
  echo(promptEl.textContent, input.value + '^C');
  input.value = '';
  psql.interrupt().then(showPrompt);
}

function historyUp() {
  const h = psql.history;
  if (!h.length) return;
  histIndex = Math.max(0, histIndex - 1);
  input.value = h[histIndex].replace(/\n/g, ' ');
}

function historyDown() {
  const h = psql.history;
  if (!h.length) return;
  histIndex = Math.min(h.length, histIndex + 1);
  input.value = histIndex < h.length ? h[histIndex].replace(/\n/g, ' ') : '';
}

function submitLine(line) {
  input.value = '';
  echo(promptEl.textContent, line);
  run(line);
}

function onKey(e) {
  if (!psql) {
    if (e.key === 'Enter' && client) { e.preventDefault(); output.textContent = ''; newSession(); }
    return;
  }
  if (e.key === 'Tab') { e.preventDefault(); complete(); return; }
  if (e.key === 'Enter') { e.preventDefault(); submitLine(input.value); return; }
  if (e.key === 'c' && e.ctrlKey && !window.getSelection().toString()) { e.preventDefault(); cancelOrClear(); return; }
  if (e.key === 'l' && e.ctrlKey) { e.preventDefault(); output.textContent = ''; return; }
  if (e.key === 'd' && e.ctrlKey && input.value === '') {
    e.preventDefault();
    echo(promptEl.textContent, '\\q');
    exited();
    return;
  }
  if (e.key === 'ArrowUp') { e.preventDefault(); historyUp(); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); historyDown(); }
}

// Phones: hint chips run their command when tapped.
function setupTouch() {
  if (!isPhone) return;
  for (const chip of document.querySelectorAll('.psql-hints kbd[data-run]')) {
    chip.classList.add('psql-chip-run');
    chip.setAttribute('role', 'button');
    chip.addEventListener('click', () => {
      if (!psql || psql.busy || inputLine.style.display === 'none') return;
      submitLine(chip.dataset.run);
    });
  }
  // Keep the prompt above the on-screen keyboard.
  if (window.visualViewport) {
    visualViewport.addEventListener('resize', () => {
      if (document.activeElement === input) inputLine.scrollIntoView({ block: 'nearest' });
      scroll();
    });
  }
}

function init() {
  body = document.getElementById('terminal');
  output = document.getElementById('output');
  inputLine = document.getElementById('input-line');
  promptEl = document.getElementById('prompt');
  input = document.getElementById('command-input');
  inputLine.style.display = 'none';
  input.addEventListener('keydown', onKey);
  setupTouch();
  window.addEventListener('resize', rerenderOnResize);
  body.addEventListener('click', () => {
    if (!window.getSelection().toString()) { start(); input.focus({ preventScroll: true }); }
  });
  // Boot lazily, once the terminal scrolls into view.
  const io = new IntersectionObserver((entries) => {
    if (entries.some((en) => en.isIntersecting)) { io.disconnect(); start(); }
  });
  io.observe(body);
}

// help.js loads sql_help.json with a top-level await, so this module may run
// after DOMContentLoaded has already fired.
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();

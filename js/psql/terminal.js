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

function write(text, stream) {
  if (!text) return;
  const last = output.lastElementChild;
  if (last && last.dataset.stream === stream && !last.dataset.closed) {
    last.textContent += text;
  } else {
    const span = document.createElement('span');
    span.className = stream === 'err' ? 'psql-err' : 'psql-out';
    span.dataset.stream = stream;
    span.textContent = text;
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
  return Math.max(20, Math.floor(inner / cw));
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
  note('Starting PostgreSQL in your browser (PGlite)...\n');
  try {
    client = new PsqlWorkerClient({ workerUrl: new URL('./worker.js', import.meta.url) });
    await client.start({ seedUrl: SEED_URL });
    newSession();
  } catch (e) {
    console.error(e);
    note('Could not start the in-browser database (it is loaded from a CDN).\nCheck your connection and reload to try again.\n');
  }
}

function newSession() {
  psql = new Psql({ conn: client, write });
  psql.popt.termColumns = termColumns();
  write(psql.banner(), 'out');
  histIndex = psql.history.length;
  showPrompt();
}

function exited() {
  note('\n[psql exited. Press Enter to start a new session.]\n');
  psql = null;
  showPrompt();
}

function run(line) {
  inputLine.style.display = 'none';
  queue = queue.then(async () => {
    psql.popt.termColumns = termColumns();
    await psql.feedLine(line);
    histIndex = psql.history.length;
    if (psql.terminated) exited(); else showPrompt();
  });
}

function onKey(e) {
  if (!psql) {
    if (e.key === 'Enter' && client) { e.preventDefault(); output.textContent = ''; newSession(); }
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    const line = input.value;
    input.value = '';
    echo(promptEl.textContent, line);
    run(line);
    return;
  }
  if (e.key === 'c' && e.ctrlKey && !window.getSelection().toString()) {
    e.preventDefault();
    if (psql.busy) { psql.interrupt(); return; }
    echo(promptEl.textContent, input.value + '^C');
    input.value = '';
    psql.interrupt().then(showPrompt);
    return;
  }
  if (e.key === 'l' && e.ctrlKey) { e.preventDefault(); output.textContent = ''; return; }
  if (e.key === 'd' && e.ctrlKey && input.value === '') {
    e.preventDefault();
    echo(promptEl.textContent, '\\q');
    exited();
    return;
  }
  const h = psql.history;
  if (e.key === 'ArrowUp' && h.length) {
    e.preventDefault();
    histIndex = Math.max(0, histIndex - 1);
    input.value = h[histIndex].replace(/\n/g, ' ');
  } else if (e.key === 'ArrowDown' && h.length) {
    e.preventDefault();
    histIndex = Math.min(h.length, histIndex + 1);
    input.value = histIndex < h.length ? h[histIndex].replace(/\n/g, ' ') : '';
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

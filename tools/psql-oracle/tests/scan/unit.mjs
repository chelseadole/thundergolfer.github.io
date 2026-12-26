// Unit checks for scan.js behavior the pty oracle cannot observe directly.
// usage: node tools/psql-oracle/tests/scan/unit.mjs
import assert from 'node:assert/strict';
import { PsqlScanner, escapeLiteral, escapeIdentifier } from '../../../../js/psql/scan.js';

let n = 0;
function t(name, fn) {
  fn();
  n++;
  console.log('ok  ', name);
}

function events(sc, line) {
  sc.feed(line);
  const out = [];
  for (;;) {
    const ev = sc.next();
    if (ev.type === 'need_more') return out;
    out.push(ev);
    if (ev.type === 'backslash') return out; // caller reads args
  }
}

t('sqlid / sqlidhack dequote and downcase', () => {
  const sc = new PsqlScanner();
  assert.deepEqual(events(sc, String.raw`\c FOO"Bar""x"BAZ;; "Q"`), [{ type: 'backslash', command: 'c' }]);
  assert.equal(sc.slashArg('sqlid', { semicolon: true }), 'fooBar"xbaz');
  assert.equal(sc.slashArg('sqlidhack', { semicolon: true }), 'Q');
  assert.equal(sc.lastQuote, '"');
  assert.equal(sc.slashArg('sqlid'), null);
  assert.deepEqual(sc.slashEnd(), []);
});

t('semicolon stripping only of unquoted trailing chars', () => {
  const sc = new PsqlScanner();
  events(sc, String.raw`\x on;; 'a;';`);
  assert.equal(sc.slashArg('normal', { semicolon: true }), 'on');
  assert.equal(sc.slashArg('normal', { semicolon: true }), 'a;');
});

t('filepipe takes rest of line after |', () => {
  const sc = new PsqlScanner();
  events(sc, String.raw`\o   | cat -n  \x`);
  assert.equal(sc.slashArg('filepipe'), '| cat -n  \\x');
  assert.equal(sc.slashArg('filepipe'), null);
});

t('backticks are not executed without onBacktick', () => {
  const sc = new PsqlScanner({ getVariable: (n) => (n === 'v' ? "it's" : undefined) });
  events(sc, "\\echo a`rm -rf :v :'v'`b");
  assert.equal(sc.slashArg('normal'), "a`rm -rf it's 'it'\"'\"'s'`b");
  assert.deepEqual(sc.lastBackticks, ["rm -rf it's 'it'\"'\"'s'"]);
  assert.equal(sc.lastQuote, '`');
});

t('extra args returned unexpanded by slashEnd', () => {
  const sc = new PsqlScanner({ getVariable: () => 'X', onBacktick: () => { throw new Error('ran'); } });
  events(sc, '\\x on :v `date` \\echo hi');
  assert.equal(sc.slashArg('normal'), 'on');
  assert.deepEqual(sc.slashEnd(), [':v', 'date']);
  // next() continues with the following command on the same line
  assert.deepEqual(sc.next(), { type: 'backslash', command: 'echo' });
});

t('slashEnd error discards rest of line incl. other commands', () => {
  const sc = new PsqlScanner();
  assert.deepEqual(events(sc, String.raw`\bogus a \echo b`), [{ type: 'backslash', command: 'bogus' }]);
  sc.slashEnd({ error: true });
  assert.deepEqual(sc.next(), { type: 'need_more' });
});

t('COPY FROM STDIN counting', () => {
  const sc = new PsqlScanner();
  const ev = events(sc, String.raw`COPY t (a) FROM STDIN \; copy s.t from stdin; COPY t TO STDOUT;`);
  assert.deepEqual(ev.map((e) => e.copyStdinCount), [2, 0]);
});

t('escape helpers match libpq', () => {
  assert.equal(escapeLiteral("a'b"), "'a''b'");
  assert.equal(escapeLiteral('a\\b'), " E'a\\\\b'");
  assert.equal(escapeIdentifier('a"b'), '"a""b"');
});

t('std strings off: plain quote is an escape string', () => {
  const sc = new PsqlScanner({ stdStrings: false });
  assert.deepEqual(events(sc, String.raw`SELECT 'a\'b;';`), [{ type: 'send', sql: String.raw`SELECT 'a\'b;';`, copyStdinCount: 0 }]);
  sc.stdStrings = true;
  assert.deepEqual(events(sc, String.raw`SELECT 'a\';`), [{ type: 'send', sql: String.raw`SELECT 'a\';`, copyStdinCount: 0 }]);
});

t('sendBuffer re-executes previous when empty', () => {
  const sc = new PsqlScanner();
  events(sc, 'SELECT 1;');
  const ev = events(sc, '\\g');
  assert.equal(ev[0].command, 'g');
  sc.slashEnd();
  assert.equal(sc.sendBuffer(), 'SELECT 1;');
  assert.equal(sc.previousBuffer, 'SELECT 1;');
});

t('assistance words', () => {
  assert.equal(PsqlScanner.assistanceWord('help'), 'help');
  assert.equal(PsqlScanner.assistanceWord('HELP ; '), 'help');
  assert.equal(PsqlScanner.assistanceWord('help me'), null);
  assert.equal(PsqlScanner.assistanceWord(' quit'), null);
  assert.equal(PsqlScanner.assistanceWord('exit;'), 'exit');
  assert.equal(PsqlScanner.assistanceWord('\\q foo'), 'q');
});

console.log(`\n${n} passed`);

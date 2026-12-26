#!/usr/bin/env python3
"""Drive the REAL psql interactively through a pty, one line at a time.

usage: pty_psql.py PORT < cases.json > results.json

cases.json: [{"name": ..., "lines": [...]}, ...]
For each case a fresh psql session is started with prompts that encode %R and %l,
query output discarded (-o /dev/null) and every query sent to the server logged
(-L logfile).  For each input line we record the stdout text psql printed while
handling it (excluding prompts), the stderr text, and the prompt shown next.
"""
import json, os, pty, select, subprocess, sys, tempfile, termios, time, re

PSQL = os.path.expanduser('~/Library/Caches/psql-oracle/pg19/bin/psql')
PROMPT_RE = re.compile(r'<<P([12])\|([^|]*)\|([^>]*)>>')


def read_until_prompt(fd, buf, timeout=10.0):
    end = time.time() + timeout
    while True:
        m = PROMPT_RE.search(buf)
        if m:
            return buf, m
        left = end - time.time()
        if left <= 0:
            return buf, None
        r, _, _ = select.select([fd], [], [], left)
        if not r:
            continue
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            return buf, None
        if not chunk:
            return buf, None
        buf += chunk.decode('utf-8', 'replace')


def drain(fd, wait=0.05):
    out = b''
    while True:
        r, _, _ = select.select([fd], [], [], wait)
        if not r:
            break
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        out += chunk
    return out.decode('utf-8', 'replace')


def run_case(port, lines, extra_args):
    logf = tempfile.NamedTemporaryFile(delete=False, suffix='.log')
    logf.close()
    master, slave = pty.openpty()
    attrs = termios.tcgetattr(slave)
    attrs[3] &= ~(termios.ECHO | termios.ECHONL)
    termios.tcsetattr(slave, termios.TCSANOW, attrs)
    env = dict(os.environ, PGSSLMODE='disable', PGGSSENCMODE='disable', PAGER='cat',
               PSQL_PAGER='cat', LC_ALL='C.UTF-8', TERM='dumb')
    errr, errw = os.pipe()
    proc = subprocess.Popen(
        [PSQL, '-X', '-q', '-n', '-h', '127.0.0.1', '-p', str(port), '-U', 'visitor',
         '-d', 'chelsea_dole', '-o', '/dev/null', '-L', logf.name, '-P', 'pager=off',
         '-v', 'PROMPT1=<<P1|%R|%l>>', '-v', 'PROMPT2=<<P2|%R|%l>>'] + extra_args,
        stdin=slave, stdout=slave, stderr=errw, env=env, close_fds=True)
    os.close(slave)
    os.close(errw)
    buf, m = read_until_prompt(master, '')
    steps = []
    if not m:
        raise RuntimeError('no initial prompt: ' + buf + drain(errr))
    buf = buf[m.end():]
    for line in lines:
        os.write(master, (line + '\n').encode('utf-8'))
        buf, m = read_until_prompt(master, buf)
        err = drain(errr, 0.02)
        if not m:
            steps.append({'out': buf, 'err': err, 'prompt': None})
            break
        steps.append({'out': buf[:m.start()], 'err': err,
                      'prompt': {'n': int(m.group(1)), 'R': m.group(2), 'l': m.group(3)}})
        buf = buf[m.end():]
    os.write(master, b'\x04')
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
    os.close(master)
    os.close(errr)
    with open(logf.name, encoding='utf-8', errors='replace') as f:
        log = f.read()
    os.unlink(logf.name)
    queries = []
    head = '/******** QUERY *********/\n'
    tail = '\n/************************/\n\n'
    pos = 0
    while True:
        i = log.find(head, pos)
        if i < 0:
            break
        j = log.find(tail, i + len(head))
        queries.append(log[i + len(head):j])
        pos = j + len(tail)
    return {'steps': steps, 'queries': queries}


def main():
    port = int(sys.argv[1])
    cases = json.load(sys.stdin)
    results = []
    for c in cases:
        results.append(run_case(port, c['lines'], c.get('args', [])))
    json.dump(results, sys.stdout)


if __name__ == '__main__':
    main()

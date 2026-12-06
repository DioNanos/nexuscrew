'use strict';

// Loaded by the Node test runner and by every isolated test worker before the
// test module.  A unique HOME per process prevents a test that forgets one
// explicit path from reading or mutating the operator's real NexusCrew state.
const fs = require('node:fs');
const path = require('node:path');

const root = process.env.NEXUSCREW_TEST_HOME_ROOT;
if (!root) throw new Error('NEXUSCREW_TEST_HOME_ROOT is required by the test harness');

// La home da cui stiamo per allontanarci e' QUELLA VERA dell'operatore. Da qui
// in poi nessuna scrittura deve piu' cadere li' dentro: la guardia avvolge i
// punti di scrittura di fs e, se succede, il processo di test esce con 1 anche
// se i suoi test sono verdi - cosi' una HOME dimenticata fa rumore invece di
// lasciare un file finto nella home di chi lavora (e' successo il 18/10 con la
// cache della scoperta modelli). Vedi tests/real-home-guard.cjs.
const { creaGuardia } = require('./real-home-guard.cjs');
const guardia = creaGuardia({
  testRoot: root,
  cwd: path.join(__dirname, '..'),
});
guardia.installa();
globalThis.__ncRealHomeGuard = guardia;
process.on('exit', () => {
  const motivo = guardia.verifica();
  if (!motivo) return;
  process.stderr.write(`\nNexusCrew test containment: ${motivo}\n`);
  process.exitCode = 1;
});

const home = path.join(root, `pid-${process.pid}`);
const configHome = path.join(home, '.config');
fs.mkdirSync(configHome, { recursive: true, mode: 0o700 });
// One socket directory per test worker. A shared private socket was safe for
// the operator but still let independent test files race while the last tmux
// session made a server exit and another file created its first session.
const tmuxBase = process.env.NEXUSCREW_TEST_TMUX_ROOT || path.join(root, 'tmux');
const tmuxRoot = path.join(tmuxBase, `pid-${process.pid}`);
fs.mkdirSync(tmuxRoot, { recursive: true, mode: 0o700 });

// A private TMPDIR per test process. Without one, parallel test files share
// os.tmpdir() and race on the same content-addressed paths (e.g. the VL node
// pin cache); children spawned by a test inherit the private directory. The
// name is short on purpose: fixtures bind unix sockets below TMPDIR and the
// whole path must fit sockaddr_un's sun_path; the single-char prefix buys one
// byte of headroom under that limit.
const tmpDir = fs.mkdtempSync(path.join(root, 't'));

process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.XDG_CONFIG_HOME = configHome;
process.env.NEXUSCREW_CONFIG_FILE = path.join(home, '.nexuscrew', 'config.json');
process.env.NEXUSCREW_AUTO_UPDATE = '0';
process.env.TMPDIR = tmpDir;
process.env.TMUX_TMPDIR = tmuxRoot;
delete process.env.TMUX;
delete process.env.TMUX_PANE;

// The refusal to launch a cell whose control socket fits under no name
// (VL_SOCKET_PATH_TOO_LONG) is unconditional in the daemon: neither the
// environment nor the configuration lifts it. The homes this harness gives
// the tests lie deeper than any name fits and no real socket is ever opened
// under them, so the exception is handed in HERE, by the harness, with a
// program call in the test process. This file is not published: package.json
// lists what ships, and tests/ is not in it.
// A test may copy this harness into a tree of its own that keeps no
// lib/fleet (tests/run-isolated-anomaly-keeps-root.test.js copies only
// lib/cli). There the daemon is never loaded and there is nothing to hand
// the exception to. The file's absence is the one case tolerated, and it is
// decided by looking for the file. Wherever the file is there nothing is
// caught: a daemon that fails to load, or a hand-in that fails, takes the
// test process down.
const managed = path.join(__dirname, '..', 'lib', 'fleet', 'managed.js');
if (fs.existsSync(managed)) {
  require(managed).setVlSocketRefusalExceptionForTestsOnly(() => true);
}

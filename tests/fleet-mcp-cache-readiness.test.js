'use strict';
// Adattatore readiness MCP dalla cache client (versionato 2.1.280).
// Copre: encoding cwd, boot stamp, stati per-server sul SOLO boot corrente
// (mai log vecchi), tolleranza a righe malformate/schema variabile (error
// senza debug), attesa bounded con deadline composta e cancellazione.
const { test, mock } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ADAPTER_CLIENT_VERSION, bootStampOf, defaultCacheRoot, encodeCwdForCache, encodeServerForCache, readinessNow, waitMcpReadiness,
} = require('../lib/fleet/mcp-cache-readiness.js');

function tmpRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-mcp-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeBoot(root, cwd, server, stamp, lines) {
  const dir = path.join(root, encodeCwdForCache(cwd), `mcp-logs-${encodeServerForCache(server)}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${stamp}.jsonl`),
    lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

const START = Date.parse('2026-09-22T18:00:00.000Z');
const START_STAMP = bootStampOf(START);

test('bootStampOf riproduce lo stamp dei boot file del client ed ordina come il tempo', () => {
  assert.strictEqual(bootStampOf(Date.parse('2026-09-22T18:46:09.220Z')), '2026-09-22T18-46-09-220Z');
  assert.ok(bootStampOf(START) < bootStampOf(START + 1), 'ordinamento lessicografico = temporale');
});

test('encodeCwdForCache sostituisce ogni non-alfanumerico (forma misurata 2.1.280)', () => {
  assert.strictEqual(encodeCwdForCache('/tmp/nc-gateb/cwd-p2'), '-tmp-nc-gateb-cwd-p2');
  assert.strictEqual(encodeCwdForCache('/home/tester/Dev/.worktrees/WorkerX'), '-home-tester-Dev--worktrees-WorkerX');
});

test('readinessNow: ready/failed/pending sul boot corrente, record error senza debug = failed', () => {
  const root = tmpRoot({ after() {} });
  const cwd = '/tmp/probe-xyz';
  writeBoot(root, cwd, 'slow', START_STAMP, [
    { debug: 'Starting connection with timeout of 30000ms', timestamp: 'x', sessionId: 's1' },
    { debug: 'Successfully connected (transport: stdio) in 6068ms', timestamp: 'x', sessionId: 's1' },
  ]);
  writeBoot(root, cwd, 'dead', START_STAMP, [
    { debug: 'Starting connection with timeout of 30000ms' },
    { error: 'Connection failed (CONNECTION_CLOSED): Connection closed', timestamp: 'x' },
  ]);
  writeBoot(root, cwd, 'still', START_STAMP, [
    { debug: 'Starting connection with timeout of 30000ms' },
  ]);
  const r = readinessNow({ cacheRoot: root, cwd, expectedServers: ['slow', 'dead', 'still'], notBeforeMs: START });
  assert.deepStrictEqual(r.ready, ['slow']);
  assert.deepStrictEqual(r.failed, ['dead']);
  assert.deepStrictEqual(r.pending, ['still']);
  assert.strictEqual(r.state, 'pending');
  assert.strictEqual(r.adapterClientVersion, '2.1.280');
  assert.strictEqual(ADAPTER_CLIENT_VERSION, '2.1.280');
});

test('readinessNow: ensemble concluso senza pending = degraded; attesa vuota = ready', () => {
  const root = tmpRoot({ after() {} });
  const cwd = '/tmp/probe-xyz';
  writeBoot(root, cwd, 'ok', START_STAMP, [
    { debug: 'Successfully connected (transport: stdio) in 407ms' },
  ]);
  writeBoot(root, cwd, 'ko', START_STAMP, [
    { error: 'Connection failed (CONNECTION_CLOSED): Connection closed' },
  ]);
  const r = readinessNow({ cacheRoot: root, cwd, expectedServers: ['ok', 'ko'], notBeforeMs: START });
  assert.strictEqual(r.state, 'degraded');
  assert.deepStrictEqual(r.pending, []);
  const empty = readinessNow({ cacheRoot: root, cwd, expectedServers: [], notBeforeMs: START });
  assert.strictEqual(empty.state, 'ready');
});

test('readinessNow: log di generazioni precedenti NON sbloccano (boot corrente soltanto)', () => {
  const root = tmpRoot({ after() {} });
  const cwd = '/tmp/probe-xyz';
  const old = bootStampOf(START - 60000);
  writeBoot(root, cwd, 'gen0', old, [
    { debug: 'Successfully connected (transport: stdio) in 100ms' },
  ]);
  const r = readinessNow({ cacheRoot: root, cwd, expectedServers: ['gen0'], notBeforeMs: START });
  assert.strictEqual(r.servers.gen0, 'pending', 'handshake vecchio mai ready per la generazione nuova');
  assert.strictEqual(r.state, 'pending');
});

test('readinessNow: righe malformate e file spazzatura sono ignorati senza crash', () => {
  const root = tmpRoot({ after() {} });
  const cwd = '/tmp/probe-xyz';
  const dir = path.join(root, encodeCwdForCache(cwd), 'mcp-logs-weird');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = bootStampOf(START);
  fs.writeFileSync(path.join(dir, `${stamp}.jsonl`), '{non-json\n\n{"chiave":"strana"}\n[1,2]\nnull\n');
  const r = readinessNow({ cacheRoot: root, cwd, expectedServers: ['weird'], notBeforeMs: START });
  assert.strictEqual(r.servers.weird, 'pending');
});

test('waitMcpReadiness: ritorna subito su insieme concluso (anche degraded), attesa su pending, cancel', async () => {
  const root = tmpRoot({ after() {} });
  const cwd = '/tmp/probe-xyz';
  writeBoot(root, cwd, 'ok', START_STAMP, [{ debug: 'Successfully connected (transport: stdio) in 10ms' }]);
  writeBoot(root, cwd, 'ko', START_STAMP, [{ error: 'Connection failed (CONNECTION_CLOSED): x' }]);
  const done = await waitMcpReadiness({
    params: { cacheRoot: root, cwd, expectedServers: ['ok', 'ko'], notBeforeMs: START },
    deadlineMs: START + 20000,
  });
  assert.strictEqual(done.cancelled, undefined);
  assert.strictEqual(done.state, 'degraded');
  assert.strictEqual(done.timedOut, false);

  let polls = 0;
  let t = START;
  const becomesReady = await waitMcpReadiness({
    params: { cacheRoot: root, cwd: '/tmp/non-esiste-mai', expectedServers: ['x'], notBeforeMs: START },
    deadlineMs: START + 60,
    pollMs: 20,
    sleepImpl: async () => { polls += 1; t += 30; },
    nowImpl: () => t,
  });
  assert.strictEqual(becomesReady.timedOut, true);
  assert.strictEqual(becomesReady.state, 'pending');
  assert.ok(polls > 0);

  const cancelled = await waitMcpReadiness({
    params: { cacheRoot: root, cwd: '/tmp/non-esiste-mai', expectedServers: ['x'], notBeforeMs: START },
    deadlineMs: Date.now() + 60000,
    isCancelled: () => true,
  });
  assert.strictEqual(cancelled.cancelled, true);
});

test('encodeServerForCache normalizza i caratteri fuori da [A-Za-z0-9-] come Claude Code', () => {
  assert.strictEqual(encodeServerForCache('memory'), 'memory');
  assert.strictEqual(encodeServerForCache('mcp-vision-rs'), 'mcp-vision-rs');
  assert.strictEqual(encodeServerForCache('playwright_desktop'), 'playwright-desktop');
  assert.strictEqual(
    encodeServerForCache('claude.ai Interactive Brokers (IBKR)'),
    'claude-ai-Interactive-Brokers--IBKR-',
  );
  assert.strictEqual(encodeServerForCache('plugin:playwright:playwright'), 'plugin-playwright-playwright');
});

test('readinessNow trova i log dei server con underscore, punti, spazi e parentesi preservando i nomi attesi', () => {
  const root = tmpRoot({ after() {} });
  const cwd = '/tmp/probe-norm';
  const expected = ['memory', 'playwright_desktop', 'claude.ai Interactive Brokers (IBKR)'];
  for (const name of expected) {
    writeBoot(root, cwd, name, START_STAMP, [
      { debug: 'Starting connection with timeout of 30000ms' },
      { debug: 'Successfully connected (transport: stdio) in 50ms' },
    ]);
  }
  const r = readinessNow({ cacheRoot: root, cwd, expectedServers: expected, notBeforeMs: START });
  assert.strictEqual(r.state, 'ready');
  assert.deepStrictEqual(r.ready, [...expected].sort());
  assert.deepStrictEqual(r.pending, []);
  assert.strictEqual(r.servers['playwright_desktop'], 'ready');
  assert.strictEqual(r.servers['claude.ai Interactive Brokers (IBKR)'], 'ready');
});

test('readinessNow con collisione di normalizzazione: due nomi distinti leggono la stessa cartella senza errore', () => {
  const root = tmpRoot({ after() {} });
  const cwd = '/tmp/probe-collision';
  // Claude Code scrive entrambi in mcp-logs-foo-bar: i due nomi restano chiavi distinte in servers
  // ma condividono la stessa directory di log normalizzata.
  writeBoot(root, cwd, 'foo_bar', START_STAMP, [
    { debug: 'Successfully connected (transport: stdio) in 20ms' },
  ]);
  const r = readinessNow({ cacheRoot: root, cwd, expectedServers: ['foo_bar', 'foo.bar'], notBeforeMs: START });
  assert.strictEqual(r.state, 'ready');
  assert.strictEqual(r.servers['foo_bar'], 'ready');
  assert.strictEqual(r.servers['foo.bar'], 'ready');
  assert.deepStrictEqual(r.ready, ['foo.bar', 'foo_bar']);
});

// ── Server stderr non è un guasto; Successfully connected prevale ──────────────
// Measured: the client records the server's stderr as an error without a debug
// field before the connection lands, and "Successfully connected" arrives after.
// Quello NON è un guasto: ignorarlo è la differenza fra l'insieme che si chiude
// in anticipo come failed e l'attesa onesta fino alla connessione. Guasto resta
// «Connection failed» (in debug o in error) o qualunque altro error.
test('readinessNow: record "Server stderr:" senza debug NON è un guasto (pending finché non connesso)', (t) => {
  const root = tmpRoot(t);
  const cwd = '/tmp/probe-stderr';
  writeBoot(root, cwd, 'chatty', START_STAMP, [
    { debug: 'Starting connection with timeout of 30000ms', timestamp: 'x' },
    { error: 'Server stderr: mcp server listening on stdio', timestamp: 'x' },
  ]);
  const r = readinessNow({ cacheRoot: root, cwd, expectedServers: ['chatty'], notBeforeMs: START });
  assert.strictEqual(r.servers.chatty, 'pending', 'lo stderr da solo non conclude il boot');
  assert.strictEqual(r.state, 'pending');
});

test('readinessNow: stderr poi Successfully connected = ready (boot memory-like)', (t) => {
  const root = tmpRoot(t);
  const cwd = '/tmp/probe-stderr';
  writeBoot(root, cwd, 'memory', START_STAMP, [
    { debug: 'Starting connection with timeout of 30000ms' },
    { error: 'Server stderr: [memory] listening', timestamp: 'x' },
    { debug: 'Successfully connected (transport: stdio) in 6068ms' },
  ]);
  const r = readinessNow({ cacheRoot: root, cwd, expectedServers: ['memory'], notBeforeMs: START });
  assert.strictEqual(r.servers.memory, 'ready');
  assert.strictEqual(r.state, 'ready');
});

test('readinessNow: stderr poi Connection failed = failed (guasto vero dopo lo stderr)', (t) => {
  const root = tmpRoot(t);
  const cwd = '/tmp/probe-stderr';
  writeBoot(root, cwd, 'broken', START_STAMP, [
    { debug: 'Starting connection with timeout of 30000ms' },
    { error: 'Server stderr: browser did not answer yet', timestamp: 'x' },
    { debug: 'Connection failed after 30000ms (CONNECTION_CLOSED): Connection closed' },
    { error: 'Connection failed (CONNECTION_TIMEOUT)', timestamp: 'x' },
  ]);
  const r = readinessNow({ cacheRoot: root, cwd, expectedServers: ['broken'], notBeforeMs: START });
  assert.strictEqual(r.servers.broken, 'failed');
  assert.strictEqual(r.state, 'degraded');
});

test('readinessNow: Successfully connected prevale su un error precedente (error poi ready)', (t) => {
  const root = tmpRoot(t);
  const cwd = '/tmp/probe-stderr';
  writeBoot(root, cwd, 'retry', START_STAMP, [
    { error: 'Connection failed (CONNECTION_CLOSED): Connection closed', timestamp: 'x' },
    { debug: 'Successfully connected (transport: stdio) in 1200ms' },
  ]);
  const r = readinessNow({ cacheRoot: root, cwd, expectedServers: ['retry'], notBeforeMs: START });
  assert.strictEqual(r.servers.retry, 'ready');
});

// ── Cartella della cache per piattaforma ───────────────────────────────────────
// Su macOS il client scrive i log MCP in ~/Library/Caches/claude-cli-nodejs
// (convenzione cache utente di darwin); altrove resta ~/.cache. La root di
// default NON è mai più hardcoded come Linux-only.
test('defaultCacheRoot: darwin → ~/Library/Caches/claude-cli-nodejs, altri → ~/.cache/claude-cli-nodejs', () => {
  assert.strictEqual(
    defaultCacheRoot({ platform: 'darwin', homedir: '/Users/tester' }),
    '/Users/tester/Library/Caches/claude-cli-nodejs',
  );
  assert.strictEqual(
    defaultCacheRoot({ platform: 'linux', homedir: '/home/tester' }),
    '/home/tester/.cache/claude-cli-nodejs',
  );
});

test('readinessNow senza cacheRoot usa defaultCacheRoot (default Linux invariato)', (t) => {
  const home = tmpRoot(t);
  const cwd = '/tmp/probe-default';
  const saved = mock.method(os, 'homedir', () => home);
  try {
    const root = defaultCacheRoot({ platform: process.platform, homedir: home });
    writeBoot(root, cwd, 'alpha', START_STAMP, [
      { debug: 'Successfully connected (transport: stdio) in 42ms' },
    ]);
    const r = readinessNow({ cwd, expectedServers: ['alpha'], notBeforeMs: START });
    assert.strictEqual(r.servers.alpha, 'ready');
    assert.strictEqual(r.state, 'ready');
  } finally {
    saved.mock.restore();
  }
});

'use strict';
// il 409 del runtime deve identificare lo scrittore quando il lock reale
// contiene un pid valido. Nessun seam del writer lock: il test scrive un
// `.writer-lock.json` vero nella targetRoot temporanea, con un figlio spawn vivo.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { loadDefinitions, leggiStarttimeProc } = require('../lib/fleet/definitions.js');
const { createBuiltinRuntime } = require('../lib/fleet/runtime.js');

function figlioVivo(t) {
  const f = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000000);'], { detached: true, stdio: 'ignore' });
  f.unref();
  t.after(() => { try { process.kill(f.pid, 'SIGKILL'); } catch (_) { /* già uscito */ } });
  return f;
}

function mondo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-runtime-writer-'));
  const home = path.join(root, 'home');
  const filesRoot = path.join(home, 'NexusFiles');
  const cwd = path.join(home, 'cwd');
  fs.mkdirSync(cwd, { recursive: true });
  const defsPath = path.join(root, 'fleet.json');
  fs.writeFileSync(defsPath, JSON.stringify({
    schemaVersion: 1,
    engines: [{ id: 'e', label: 'E', managed: { client: 'claude', provider: 'native', model: '', permissionPolicy: 'unsafe' } }],
    cells: [{ id: 'X', tmuxSession: 'cloud-X', cwd, engine: 'e', boot: false }],
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, home, filesRoot, defsPath };
}

function runtimePer(m) {
  const runtime = createBuiltinRuntime({
    cfg: { filesRoot: m.filesRoot, launchReadyMs: 0, activityHooks: false, log: () => {}, env: {} },
    home: m.home,
    defsPath: m.defsPath,
    tmuxBin: '/bin/true',
    readonly: () => false,
    ensureProtection: async () => {},
    launchBroker: { issue: async () => ({}), revoke: async () => {}, close: async () => {} },
    boot: loadDefinitions(m.defsPath),
  });
  return runtime;
}

function scriviLock(filesRoot, dato, modo = 0o600) {
  const dir = path.join(filesRoot, 'launch-targets');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, '.writer-lock.json');
  fs.writeFileSync(file, `${JSON.stringify(dato)}\n`, { mode: modo });
  fs.chmodSync(file, modo);
  return file;
}

test('runtime 409 altro-scrittore: messaggio e payload bounded contengono il pid del lock reale', async (t) => {
  const m = mondo(t);
  const vivo = figlioVivo(t);
  scriviLock(m.filesRoot, { v: 1, pid: vivo.pid, starttime: leggiStarttimeProc(vivo.pid), token: 'runtime-owner' });
  const runtime = runtimePer(m);
  await assert.rejects(() => runtime.up('X'), (e) => e.status === 409
    && e.fleetCode === 'STOP_UNKNOWN'
    && e.message.includes(`(altro-scrittore pid ${vivo.pid}): preflight rifiutato`)
    && e.data
    && e.data.writerLock
    && e.data.writerLock.codice === 'altro-scrittore'
    && e.data.writerLock.pid === vivo.pid
    && Object.keys(e.data.writerLock).length === 2);
  runtime.shutdown();
});

test('runtime 409 senza pid valido: nessun segmento pid e payload solo codice', async (t) => {
  const m = mondo(t);
  // Modo 0644: record non accettabile, quindi niente pid diagnostico da promuovere.
  scriviLock(m.filesRoot, { v: 1, pid: 1, starttime: 1, token: 'non-nostro' }, 0o644);
  const runtime = runtimePer(m);
  await assert.rejects(() => runtime.up('X'), (e) => e.status === 409
    && e.fleetCode === 'STOP_UNKNOWN'
    && e.message.includes('(illeggibile): preflight rifiutato')
    && !e.message.includes('pid ')
    && e.data
    && e.data.writerLock
    && e.data.writerLock.codice === 'illeggibile'
    && !('pid' in e.data.writerLock)
    && Object.keys(e.data.writerLock).length === 1);
  runtime.shutdown();
});

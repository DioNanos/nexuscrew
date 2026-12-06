'use strict';
// Contratto additivo `hostDetail` nella risposta di `down()` e `POST /api/fleet/down`:
// - `host` resta sempre la stringa storica (`host-already-stopped`, `host-stopped-clean`, `not-vl`, ...);
// - `hostDetail` (`{ stopSent, race, via, spawned }`) distingue «stop inviato» da
//   «host già uscito», propaga `race`/`via`/`spawned`, richiede `stopStarted === true`
//   per `stopSent=true`, preserva `race` se osservata in una qualsiasi fase avviata
//   e consolida la barriera pre-gruppo `prima` con `chiudiHostPoiLease`, `resolved-dead`
//   e `attested-recovery`;
// - per celle non-VL `hostDetail` è omesso (`'hostDetail' in res === false`).
//
// File separato rispetto ai test esistenti del down così nessun test storico
// viene modificato e i casi del contratto `hostDetail` restano isolati e
// leggibili in un'unica suite dedicata.

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const express = require('express');

// PRIMA di ogni require che carica il runtime: `runtime.js` destruttura
// `fermaHost` al load time, quindi il seam va installato prima di caricare
// `builtin.js` / `runtime.js`. Conserviamo il riferimento reale per il test
// unitario su `vl-host-stop.js` (avvio legacy fallito).
const hostStop = require('../lib/fleet/vl-host-stop.js');
const fermaHostReale = hostStop.fermaHost;
let risposte = [];
const chiamate = [];
hostStop.fermaHost = async function seamFermaHost(args) {
  chiamate.push(args);
  if (risposte.length === 0) {
    throw new Error('seamFermaHost: coda risposte esaurita');
  }
  const prossima = risposte.length > 1 ? risposte.shift() : risposte[0];
  return typeof prossima === 'function' ? prossima(args) : prossima;
};

const { atomicWrite, loadDefinitions } = require('../lib/fleet/definitions.js');
const { createBuiltinFleet } = require('../lib/fleet/builtin.js');
const { createBuiltinRuntime } = require('../lib/fleet/runtime.js');
const { createLeaseManager } = require('../lib/fleet/cell-lease-server.js');
const { startLeaseClient } = require('../lib/fleet/lease-client.js');
const processIdentity = require('../lib/fleet/process-identity.js');
const gruppo = require('../lib/fleet/group-stop.js');
const { fleetRoutes } = require('../lib/fleet/routes.js');
const { OWNER_INSTANCE_ID, scriptVlFintoConHost, preparaHostFinto } = require('./helpers/vl-attestato.js');

const SESSIONE_VL = 'cloud-CellaVl';
const SESSIONE_SH = 'cloud-CellaSh';
const CELLA_REC = 'CellaVlRec';
const NOME_REC = 'cloud-CellaVlRec';
const SESSIONE_REC = '$9';

function impostaRisposte(lista) {
  chiamate.length = 0;
  risposte = lista.slice();
}

function hexId() { return crypto.randomBytes(8).toString('hex'); }

function attendi(check, ms = 4000, passo = 20) {
  const fine = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tick = () => {
      let v = null;
      try { v = check(); } catch (e) { reject(e); return; }
      if (v) { resolve(v); return; }
      if (Date.now() > fine) { reject(new Error('attesa scaduta')); return; }
      setTimeout(tick, passo);
    };
    tick();
  });
}

// Verifica identità kernel (starttime + uid da /proc) prima di segnalare un PID
// letto da file nella pulizia del banco, così un PID riciclato non viene mai toccato.
function leggiIdentitaProc(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fine = stat.lastIndexOf(')');
    if (fine < 0) return null;
    const campi = stat.slice(fine + 2).trim().split(/\s+/);
    const starttime = Number(campi[19]);
    const rigaUid = fs.readFileSync(`/proc/${pid}/status`, 'utf8')
      .split('\n').find((r) => r.startsWith('Uid:'));
    const uid = rigaUid ? Number(rigaUid.trim().split(/\s+/)[2]) : null;
    if (!Number.isSafeInteger(starttime) || !Number.isSafeInteger(uid)) return null;
    return { pid, starttime, uid };
  } catch (_) {
    return null;
  }
}

function leggiIdentitaDaFile(filePath) {
  try {
    const d = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!d || !Number.isInteger(d.pid) || d.pid <= 0 || !Number.isSafeInteger(d.starttime) || !Number.isSafeInteger(d.uid)) {
      return null;
    }
    return d;
  } catch (_) {
    return null;
  }
}

function terminaSeIdentico(attesa) {
  if (!attesa || !Number.isInteger(attesa.pid) || attesa.pid <= 0) return;
  const attuale = leggiIdentitaProc(attesa.pid);
  if (!attuale) return;
  if (attuale.starttime !== attesa.starttime || attuale.uid !== attesa.uid) return;
  if (attuale.uid !== process.getuid()) return;
  try { process.kill(attesa.pid, 'SIGKILL'); } catch (_) {}
}

// Snippet condiviso negli script fake-tmux per registrare `{ pid, starttime, uid }`
// dell'host finto subito dopo lo spawn, così il cleanup verifica l'identità prima del segnale.
const SNIPPET_REGISTRA_HOST_ID = `
function registraHostId(pidFile, idFile) {
  try {
    const p = Number(fs.readFileSync(pidFile, 'utf8').trim()) || 0;
    if (p <= 0) return;
    const stat = fs.readFileSync('/proc/' + p + '/stat', 'utf8');
    const fine = stat.lastIndexOf(')');
    if (fine < 0) return;
    const starttime = Number(stat.slice(fine + 2).trim().split(/\\s+/)[19]);
    const rigaUid = fs.readFileSync('/proc/' + p + '/status', 'utf8')
      .split('\\n').find((r) => r.startsWith('Uid:'));
    const uid = rigaUid ? Number(rigaUid.trim().split(/\\s+/)[2]) : null;
    if (Number.isSafeInteger(starttime) && Number.isSafeInteger(uid)) {
      fs.writeFileSync(idFile, JSON.stringify({ pid: p, starttime, uid }));
    }
  } catch (_) {}
}
`;

function mondo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-down-host-detail-'));
  const home = path.join(root, 'home');
  // Permessi espliciti umask-independent: gli antenati della root vl non devono
  // essere group-writable.
  fs.mkdirSync(home, { recursive: true, mode: 0o755 });
  fs.chmodSync(home, 0o755);
  const cwdVl = path.join(home, 'CellaVl');
  const cwdSh = path.join(home, 'CellaSh');
  fs.mkdirSync(cwdVl, { recursive: true });
  fs.mkdirSync(cwdSh, { recursive: true });
  const binDir = path.join(home, '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });

  const vlBin = path.join(binDir, 'vl');
  const hostScript = preparaHostFinto(root);
  const hostpid = path.join(root, 'hostpid');
  const hostid = path.join(root, 'hostid.json');
  const vllog = path.join(root, 'vl.log');
  fs.writeFileSync(hostpid, '0\n');
  fs.writeFileSync(vlBin, scriptVlFintoConHost({ hostpid, vllog }), { mode: 0o755 });
  fs.chmodSync(vlBin, 0o755);

  const shBin = path.join(binDir, 'fake-sh');
  fs.writeFileSync(shBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(shBin, 0o755);

  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: { nexuscrew: { command: 'nexuscrew' } },
  }), { mode: 0o600 });
  const filesRoot = path.join(home, 'NexusFiles');
  fs.mkdirSync(filesRoot, { recursive: true });
  const catalogoVl = path.join(home, '.config', 'vl');
  fs.mkdirSync(catalogoVl, { recursive: true });
  fs.writeFileSync(path.join(catalogoVl, 'config.toml'), '[profiles.work]\nmodel = "m-work"\n');

  const statoPath = path.join(root, 'sessions.txt');
  fs.writeFileSync(statoPath, '');
  const tmuxBin = path.join(root, 'fake-tmux.cjs');
  const script = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const HOSTSCRIPT = ${JSON.stringify(hostScript)};
const HOSTPID = ${JSON.stringify(hostpid)};
const HOSTID = ${JSON.stringify(hostid)};
const S_VL = ${JSON.stringify(SESSIONE_VL)};
const S_SH = ${JSON.stringify(SESSIONE_SH)};
${SNIPPET_REGISTRA_HOST_ID}
const argv = process.argv.slice(2);
const args = argv[0] === '-S' ? argv.slice(2) : argv;
if (args[0] === '-C') {
  if (process.argv.includes('new-session')) {
    const { spawnSync: creaSync } = require('node:child_process');
    const rCrea = creaSync(process.execPath, [__filename].concat(process.argv.slice(2).filter((a) => a !== '-C')), { encoding: 'utf8' });
    const corpoCrea = (s) => (s ? (s.endsWith('\\n') ? s : s + '\\n') : '');
    if ((rCrea.status || 0) === 0) process.stdout.write('%begin 1 0 1\\n' + corpoCrea(rCrea.stdout) + '%end 1 0 1\\n');
    else process.stdout.write('%begin 1 0 1\\n' + corpoCrea(rCrea.stderr) + '%error 1 0 1\\n');
  } else {
    process.stdout.write('%begin 1 0 1\\nnc-control-open\\n%end 1 0 1\\n');
  }
  const { spawnSync } = require('node:child_process');
  let n = 0; let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const riga = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!riga) continue;
      if (riga === 'display-message -p nc-control-open') continue;
      n += 1;
      const r = spawnSync(process.execPath,
        [__filename, '-S', process.argv[3] || 'x'].concat(riga.split(/\\s+/)), { encoding: 'utf8' });
      if ((r.status || 0) === 0) {
        process.stdout.write('%begin 1 ' + n + ' 1\\n' + (r.stdout || '') + '%end 1 ' + n + ' 1\\n');
      } else {
        process.stdout.write('%begin 1 ' + n + ' 1\\n' + (r.stderr || '') + '%error 1 ' + n + ' 1\\n');
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
  return;
}

const STATO = ${JSON.stringify(statoPath)};
const cmd = args[0] || '';
const vive = () => fs.readFileSync(STATO, 'utf8').split('\\n').filter(Boolean);
const risolvi = (b) => {
  if (b === S_VL || b === '$5') return S_VL;
  if (b === S_SH || b === '$6') return S_SH;
  return '';
};
if (cmd === 'list-sessions') { for (const n of vive()) process.stdout.write(n + '\\t1\\n'); process.exit(0); }
if (cmd === 'new-session') {
  const iS = args.indexOf('-s');
  const nome = iS >= 0 ? String(args[iS + 1] || '') : S_VL;
  if (vive().includes(nome)) { process.stderr.write('duplicate session: ' + nome + '\\n'); process.exit(1); }
  fs.writeFileSync(STATO, vive().concat([nome]).join('\\n') + '\\n');
  if (nome === S_VL) {
    const { spawnSync: riavviaHost } = require('node:child_process');
    riavviaHost(process.execPath, [HOSTSCRIPT, '--respawn', HOSTPID]);
    registraHostId(HOSTPID, HOSTID);
    process.stdout.write('$5\\t@1\\t%9\\n');
    process.exit(0);
  }
  process.stdout.write('$6\\t@2\\t%10\\n');
  process.exit(0);
}
if (cmd === 'display-message') {
  const iF = args.indexOf('-F');
  const fmt = (iF >= 0 ? args[iF + 1] : args[args.length - 1]) || '';
  if (fmt.includes('socket_path')) { process.stdout.write('/tmp/nc-fake/socket\\t4242\\n'); process.exit(0); }
  if (fmt.includes('@nc_delivery')) { process.stdout.write('submitted\\n'); process.exit(0); }
  if ((typeof fmt === 'string' ? fmt : process.argv.join(' ')).includes('pane_pid')) { process.stdout.write('4242\\t2222\\n'); process.exit(0); }
  const pane = args.includes(S_SH) || args.includes('$6') ? '%10' : '%9';
  process.stdout.write('0\\t\\t' + pane + '\\n');
  process.exit(0);
}
if (cmd === 'capture-pane') { process.stdout.write(''); process.exit(0); }
if (cmd === 'kill-session') {
  const bersaglio = String(args[args.length - 1] || '').replace(/^=/, '');
  const mia = risolvi(bersaglio);
  if (mia) fs.writeFileSync(STATO, vive().filter((n) => n !== mia).map((n) => n + '\\n').join(''));
  process.exit(0);
}
if (cmd === 'has-session') {
  const bersaglio = String(args[args.length - 1] || '').replace(/^=/, '');
  const mia = risolvi(bersaglio);
  process.exit(mia && vive().includes(mia) ? 0 : 1);
}
process.exit(0);
`;
  fs.writeFileSync(tmuxBin, script, { mode: 0o755 });
  fs.chmodSync(tmuxBin, 0o755);

  const defsPath = path.join(root, 'fleet.json');
  atomicWrite(defsPath, {
    schemaVersion: 1,
    engines: [
      {
        id: 'vl.native', label: 'VL', rc: false,
        managed: { client: 'vl', provider: 'native', model: '', permissionPolicy: 'standard' },
      },
      {
        id: 'sh', label: 'Shell', command: shBin, args: ['-i'], promptMode: 'send-keys',
      },
    ],
    cells: [
      { id: 'CellaVl', tmuxSession: SESSIONE_VL, cwd: cwdVl, engine: 'vl.native', boot: false, prompt: 'Leggi CLAUDE.md e parti' },
      { id: 'CellaSh', tmuxSession: SESSIONE_SH, cwd: cwdSh, engine: 'sh', boot: false },
    ],
  });

  let adesso = 0;
  const clock = { now: () => adesso, advance: (ms) => { adesso += ms; } };
  const launchBroker = {
    issue: async () => ({ socketPath: path.join(root, 'broker.sock'), nonce: 'a'.repeat(64) }),
    revoke: async () => {},
    close: async () => {},
  };
  const cfgBase = {
    home, fleetDefsPath: defsPath, tmuxBin,
    ensureTmuxProtection: async () => {}, launchBroker, platform: 'linux', env: {},
    launchReadyMs: 0, vlLaunchCooldownMs: 0,
    now: clock.now, monotonicNow: clock.now,
    identityOwnerInstanceId: OWNER_INSTANCE_ID,
  };
  t.after(() => {
    terminaSeIdentico(leggiIdentitaDaFile(hostid));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root, home, filesRoot,
    async fleet() {
      const f = await createBuiltinFleet({ ...cfgBase, filesRoot });
      t.after(() => f.close().catch(() => {}));
      return f;
    },
  };
}

// Fixture dedicata a riconciliazione (`resolved-dead`) e recupero nella stessa
// `down` (`attested-recovery`), con supervisore reale osservabile in /proc e
// cleanup con verifica kernel dell'identità del processo.
function creaMondoRecupero(t, { cfgExtra = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-down-host-rec-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true, mode: 0o755 });
  fs.chmodSync(home, 0o755);
  const cwd = path.join(home, CELLA_REC);
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  const logPath = path.join(root, 'vl.log');
  fs.writeFileSync(logPath, '');
  const hostScript = preparaHostFinto(root);
  const hostpid = path.join(root, 'hostpid');
  const hostid = path.join(root, 'hostid.json');
  fs.writeFileSync(hostpid, '0\n');
  const vlBin = path.join(home, '.local', 'bin', 'vl');
  fs.writeFileSync(vlBin, scriptVlFintoConHost({ hostpid, vllog: logPath }), { mode: 0o755 });
  fs.chmodSync(vlBin, 0o755);
  const catalogo = path.join(home, '.config', 'vl');
  fs.mkdirSync(catalogo, { recursive: true });
  fs.writeFileSync(path.join(catalogo, 'config.toml'), '[profiles.work]\nmodel = "m"\n');
  const filesRoot = path.join(home, 'NexusFiles');
  fs.mkdirSync(filesRoot);
  const statoPath = path.join(root, 'sessions.json');
  fs.writeFileSync(statoPath, '[]');

  const paneChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000);'],
    { detached: true, stdio: 'ignore' });
  paneChild.unref();
  let paneIdentita = null;
  const tmuxBin = path.join(root, 'fake-tmux.cjs');
  const script = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const argv = process.argv.slice(2);
const args = argv[0] === '-S' ? argv.slice(2) : argv;
const HOSTSCRIPT = ${JSON.stringify(hostScript)};
const HOSTPID = ${JSON.stringify(hostpid)};
const HOSTID = ${JSON.stringify(hostid)};
const STATO = ${JSON.stringify(statoPath)};
const NOME = ${JSON.stringify(NOME_REC)};
const PANE_PID = ${paneChild.pid};
${SNIPPET_REGISTRA_HOST_ID}
const leggi = () => { try { return JSON.parse(fs.readFileSync(STATO, 'utf8')); } catch (_) { return []; } };
const scrivi = (l) => fs.writeFileSync(STATO, JSON.stringify(l));
const sessioneViva = () => leggi().some((x) => x.nome === NOME);
if (args[0] === '-C') {
  if (process.argv.includes('new-session')) {
    const { spawnSync: creaSync } = require('node:child_process');
    const rCrea = creaSync(process.execPath, [__filename].concat(process.argv.slice(2).filter((a) => a !== '-C')), { encoding: 'utf8' });
    const corpo = (s) => (s ? (s.endsWith('\\n') ? s : s + '\\n') : '');
    if ((rCrea.status || 0) === 0) process.stdout.write('%begin 1 0 1\\n' + corpo(rCrea.stdout) + '%end 1 0 1\\n');
    else process.stdout.write('%begin 1 0 1\\n' + corpo(rCrea.stderr) + '%error 1 0 1\\n');
  } else {
    process.stdout.write('%begin 1 0 1\\nnc-control-open\\n%end 1 0 1\\n');
  }
  const poll = setInterval(() => {
    if (!sessioneViva()) process.exit(0);
  }, 10);
  let n = 0; let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const riga = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!riga) continue;
      if (riga === 'display-message -p nc-control-open') continue;
      if (!sessioneViva()) process.exit(0);
      n += 1;
      const { spawnSync } = require('node:child_process');
      const r = spawnSync(process.execPath, [__filename, '-S', 'x'].concat(riga.split(/\\s+/)), { encoding: 'utf8' });
      if ((r.status || 0) === 0) process.stdout.write('%begin 1 ' + n + ' 1\\n' + (r.stdout || '') + '%end 1 ' + n + ' 1\\n');
      else process.stdout.write('%begin 1 ' + n + ' 1\\n' + (r.stderr || '') + '%error 1 ' + n + ' 1\\n');
    }
  });
  process.stdin.on('end', () => { clearInterval(poll); process.exit(0); });
  return;
}
const cmd = (a) => a[0] || '';
if (cmd(args) === 'new-session') {
  { const { spawnSync: riavviaHost } = require('node:child_process');
    riavviaHost(process.execPath, [HOSTSCRIPT, '--respawn', HOSTPID]);
    registraHostId(HOSTPID, HOSTID); }
  const s = { nome: NOME, id: ${JSON.stringify(SESSIONE_REC)}, w: '@9', p: '%9' };
  scrivi(leggi().concat([s]));
  process.stdout.write(s.id + '\\t' + s.w + '\\t' + s.p + '\\n'); process.exit(0);
}
if (cmd(args) === 'kill-session') {
  const bersaglio = args[args.length - 1];
  scrivi(leggi().filter((x) => x.id !== bersaglio && x.nome !== bersaglio));
  process.exit(0);
}
if (cmd(args) === 'has-session') {
  const bersaglio = args[args.length - 1];
  const nome = bersaglio.startsWith('=') ? bersaglio.slice(1) : bersaglio;
  if (leggi().some((x) => x.id === bersaglio || x.nome === nome)) process.exit(0);
  process.stderr.write('can\\'t find session: ' + nome + '\\n');
  process.exit(1);
}
if (cmd(args) === 'display-message') {
  const iF = args.indexOf('-F');
  const fmt = (iF >= 0 ? args[iF + 1] : args[args.length - 1]) || '';
  if (fmt.includes('socket_path')) { process.stdout.write('/tmp/nc-fake/socket\\t4242\\n'); process.exit(0); }
  if (fmt.includes('pane_pid')) { process.stdout.write('99999\\t' + PANE_PID + '\\n'); process.exit(0); }
  if (fmt.includes('pane_dead')) { process.stdout.write('0\\t0\\t%9\\n'); process.exit(0); }
  process.stdout.write('0\\t\\t%9\\n'); process.exit(0);
}
if (cmd(args) === 'list-sessions') {
  for (const s of leggi()) process.stdout.write(s.nome + '\\t1\\n');
  process.exit(0);
}
if (cmd(args) === 'capture-pane') { process.stdout.write(''); process.exit(0); }
process.exit(0);
`;
  fs.writeFileSync(tmuxBin, script, { mode: 0o755 });
  fs.chmodSync(tmuxBin, 0o755);

  const defsPath = path.join(root, 'fleet.json');
  atomicWrite(defsPath, {
    schemaVersion: 1,
    engines: [{
      id: 'vl.native', label: 'VL',
      managed: { client: 'vl', provider: 'native', model: '', permissionPolicy: 'standard' },
    }],
    cells: [{ id: CELLA_REC, tmuxSession: NOME_REC, cwd, engine: 'vl.native', boot: false }],
  });

  let payloadLancio = null;
  const mgr = createLeaseManager({ home });
  const statoOrig = mgr.status.bind(mgr);
  mgr.status = (id) => {
    const r = statoOrig(id);
    return r && r.state === 'grace' ? { ...r, state: 'expired' } : r;
  };
  const runtimes = [];
  const nuovoRuntime = () => {
    const rt = createBuiltinRuntime({
      cfg: { launchReadyMs: 0, filesRoot, activityHooks: true, vlLaunchCooldownMs: 0, groupStopBudgetMs: 4000, log: () => {}, env: {}, ...cfgExtra },
      home, defsPath, tmuxBin, readonly: () => false,
      identityOwnerInstanceId: OWNER_INSTANCE_ID,
      launchBroker: {
        issue: async (req) => { payloadLancio = req; return { socketPath: path.join(root, 'broker.sock'), nonce: 'b'.repeat(64) }; },
        revoke: async () => {}, close: async () => {},
      },
      leaseManager: mgr,
      boot: loadDefinitions(defsPath),
    });
    runtimes.push(rt);
    return rt;
  };
  const runtime = nuovoRuntime();

  t.after(() => {
    terminaSeIdentico(leggiIdentitaDaFile(hostid));
    terminaSeIdentico(paneIdentita);
    for (const rt of runtimes) {
      try { rt.shutdown(); } catch (_) {}
    }
    try { mgr.close(); } catch (_) {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    root, home, filesRoot, mgr, runtime, nuovoRuntime, paneChild,
    attendiSupervisoreVivo: async () => {
      paneIdentita = await attendi(() => leggiIdentitaProc(paneChild.pid));
      return paneIdentita;
    },
    uccidiSupervisore: async () => {
      if (!paneIdentita) paneIdentita = leggiIdentitaProc(paneChild.pid);
      terminaSeIdentico(paneIdentita);
      await attendi(() => !leggiIdentitaProc(paneChild.pid));
    },
    spegniHostFinto: () => {
      terminaSeIdentico(leggiIdentitaDaFile(hostid));
      try { fs.writeFileSync(hostpid, '0\n'); } catch (_) {}
    },
    payloadLancio: () => payloadLancio,
    spegniSessione: () => fs.writeFileSync(statoPath, '[]'),
  };
}

function attaccaSupervisore(t, w, { onKillGruppo = null } = {}) {
  const { control } = w.payloadLancio() || {};
  assert.ok(control && control.launchId && control.token, 'payload del lancio senza canale di controllo');
  const pairPath = path.join(w.root, `pair-${hexId()}.sock`);
  let serverSide = null;
  const srv = net.createServer((sock) => { serverSide = sock; });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(pairPath, () => {
      const clientSide = net.connect(pairPath, () => {
        (async () => {
          await attendi(() => serverSide);
          assert.equal(w.mgr.attachInitial(CELLA_REC, serverSide, { generation: 0 }), true);
          let morto = false;
          const paneId = leggiIdentitaProc(w.paneChild.pid);
          const coord = gruppo.creaCoordinatore({
            token: control.token, launchId: control.launchId,
            monoNow: () => Number(process.hrtime.bigint() / 1000000n),
            sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
            killGruppo: (sig) => {
              if (sig !== 'SIGTERM' || morto) return;
              morto = true;
              terminaSeIdentico(paneId);
              if (typeof onKillGruppo === 'function') onKillGruppo();
              w.spegniSessione();
            },
            osserva: () => (morto
              ? { inGruppo: 0, fuoriGruppo: 0, qualita: 'noti' }
              : { inGruppo: 1, fuoriGruppo: 0, qualita: 'noti' }),
            invia: (frame) => leaseCtl.sendControl(frame),
            svuota: async () => {
              await leaseCtl.svuota();
              try { clientSide.end(); } catch (_) {}
            },
            cancellaDelivery: async () => null,
            scriviLog: () => {},
            dichiaraStopping: () => {},
            disarmaLegacy: () => {},
            installaIgnoraTerm: () => {},
          });
          var leaseCtl = startLeaseClient(clientSide, {
            stablePath: path.join(w.root, 'no-lease.sock'),
            launchEpoch: hexId(),
            onControlFrame: (frame) => { coord.onFrame(frame); },
          });
          const spegni = () => {
            try { leaseCtl.stop(); } catch (_) {}
            try { clientSide.destroy(); } catch (_) {}
            try { serverSide.destroy(); } catch (_) {}
            srv.close();
          };
          t.after(() => { spegni(); });
          resolve({ coord, spegni });
        })().catch(reject);
      });
      clientSide.once('error', reject);
    });
  });
}

function bootRouteOnly(t, fleet) {
  const app = express();
  app.use('/api/fleet', fleetRoutes(Promise.resolve(fleet)));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  return new Promise((resolve) => server.once('listening', () => {
    resolve(`http://127.0.0.1:${server.address().port}`);
  }));
}

function procFinto(output, code, opz = {}) {
  const {
    spawn: emitSpawn = true,
    errorePreSpawn = null,
    errorePostSpawn = null,
    emitClose = true,
    onKill = null,
  } = opz;
  const p = new EventEmitter();
  p.stdout = new EventEmitter();
  p.stderr = new EventEmitter();
  p.kill = (sig) => { if (typeof onKill === 'function') onKill(sig); };
  p.unref = () => {};
  queueMicrotask(() => {
    if (errorePreSpawn) {
      p.emit('error', errorePreSpawn);
      if (emitClose) p.emit('close', code);
      return;
    }
    if (emitSpawn) p.emit('spawn');
    if (errorePostSpawn) p.emit('error', errorePostSpawn);
    if (output) p.stdout.emit('data', Buffer.from(output));
    if (emitClose) p.emit('close', code);
  });
  return p;
}

test('caso 1: host già uscito prima dello stop — host resta stringa e hostDetail dichiara stopSent=false', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  impostaRisposte([
    { outcome: 'host-already-stopped', spawned: 1, stopStarted: false },
    { outcome: 'host-already-stopped', spawned: 0, stopStarted: false },
  ]);

  assert.equal((await fleet.up('CellaVl')).ok, true);
  const down = await fleet.down('CellaVl');
  assert.equal(down.ok, true);
  assert.equal(down.host, 'host-already-stopped');
  assert.deepEqual(down.hostDetail, {
    stopSent: false,
    race: false,
    via: null,
    spawned: 1,
  });
  assert.equal(chiamate.length, 2);
});

test('caso 2: stop inviato via internal con race server_absent — hostDetail propaga stopSent=true e race=true', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  impostaRisposte([
    { outcome: 'host-already-stopped', spawned: 2, via: 'internal', race: true, stopStarted: true },
    { outcome: 'host-already-stopped', spawned: 0, stopStarted: false },
  ]);

  assert.equal((await fleet.up('CellaVl')).ok, true);
  const down = await fleet.down('CellaVl');
  assert.equal(down.ok, true);
  assert.equal(down.host, 'host-already-stopped');
  assert.deepEqual(down.hostDetail, {
    stopSent: true,
    race: true,
    via: 'internal',
    spawned: 2,
  });
});

test('caso 3: stop pulito via internal e via legacy — host=host-stopped-clean e hostDetail coerente', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();

  impostaRisposte([
    { outcome: 'host-already-stopped', spawned: 0, stopStarted: false },
    { outcome: 'host-stopped-clean', spawned: 2, via: 'internal', stopStarted: true },
  ]);
  assert.equal((await fleet.up('CellaVl')).ok, true);
  const downInternal = await fleet.down('CellaVl');
  assert.equal(downInternal.ok, true);
  assert.equal(downInternal.host, 'host-stopped-clean');
  assert.deepEqual(downInternal.hostDetail, {
    stopSent: true,
    race: false,
    via: 'internal',
    spawned: 2,
  });

  impostaRisposte([
    { outcome: 'host-already-stopped', spawned: 0, stopStarted: false },
    { outcome: 'host-stopped-clean', spawned: 2, via: 'legacy', stopStarted: true },
  ]);
  assert.equal((await fleet.up('CellaVl')).ok, true);
  const downLegacy = await fleet.down('CellaVl');
  assert.equal(downLegacy.ok, true);
  assert.equal(downLegacy.host, 'host-stopped-clean');
  assert.deepEqual(downLegacy.hostDetail, {
    stopSent: true,
    race: false,
    via: 'legacy',
    spawned: 2,
  });
});

test('caso 4: barriera pre-gruppo prima ferma host (host-stopped-clean) e chiudiHostPoiLease vede host-already-stopped — consolidato in hostDetail', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  impostaRisposte([
    { outcome: 'host-stopped-clean', spawned: 2, via: 'internal', stopStarted: true },
    { outcome: 'host-already-stopped', spawned: 0, stopStarted: false },
  ]);

  assert.equal((await fleet.up('CellaVl')).ok, true);
  const down = await fleet.down('CellaVl');
  assert.equal(down.ok, true);
  assert.equal(down.host, 'host-already-stopped', 'host resta la stringa del passaggio finale per compatibilità');
  assert.deepEqual(down.hostDetail, {
    stopSent: true,
    race: false,
    via: 'internal',
    spawned: 2,
  }, 'lo stop inviato nella barriera pre-gruppo prima non va perso');
});

test('caso 5: cella non-VL — host=not-vl e hostDetail assente', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  impostaRisposte([]);

  assert.equal((await fleet.up('CellaSh')).ok, true);
  const down = await fleet.down('CellaSh');
  assert.equal(down.ok, true);
  assert.equal(down.host, 'not-vl');
  assert.equal(Object.prototype.hasOwnProperty.call(down, 'hostDetail'), false);
  assert.equal(chiamate.length, 0, 'fermaHost non viene invocato per celle non-VL');
});

test('caso 6: route HTTP POST /api/fleet/down espone host stringa e hostDetail verbatim (e lo omette su non-VL)', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  const base = await bootRouteOnly(t, fleet);

  impostaRisposte([
    { outcome: 'host-already-stopped', spawned: 2, via: 'internal', race: true, stopStarted: true },
    { outcome: 'host-already-stopped', spawned: 0, stopStarted: false },
  ]);
  assert.equal((await fleet.up('CellaVl')).ok, true);
  const rVl = await fetch(`${base}/api/fleet/down`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cell: 'CellaVl' }),
  });
  assert.equal(rVl.status, 200);
  const bodyVl = await rVl.json();
  assert.equal(bodyVl.ok, true);
  assert.equal(typeof bodyVl.host, 'string');
  assert.equal(bodyVl.host, 'host-already-stopped');
  assert.deepEqual(bodyVl.hostDetail, {
    stopSent: true,
    race: true,
    via: 'internal',
    spawned: 2,
  });

  impostaRisposte([]);
  assert.equal((await fleet.up('CellaSh')).ok, true);
  const rSh = await fetch(`${base}/api/fleet/down`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cell: 'CellaSh' }),
  });
  assert.equal(rSh.status, 200);
  const bodySh = await rSh.json();
  assert.equal(bodySh.ok, true);
  assert.equal(bodySh.host, 'not-vl');
  assert.equal(Object.prototype.hasOwnProperty.call(bodySh, 'hostDetail'), false);
});

test('caso 7: due fasi entrambe con via e race nella prima — race resta true e via descrive l\'ultimo comando realmente avviato', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  impostaRisposte([
    { outcome: 'host-already-stopped', spawned: 2, via: 'internal', race: true, stopStarted: true },
    { outcome: 'host-stopped-clean', spawned: 2, via: 'legacy', stopStarted: true },
  ]);

  assert.equal((await fleet.up('CellaVl')).ok, true);
  const down = await fleet.down('CellaVl');
  assert.equal(down.ok, true);
  assert.equal(down.host, 'host-stopped-clean');
  assert.deepEqual(down.hostDetail, {
    stopSent: true,
    race: true,
    via: 'legacy',
    spawned: 4,
  });
});

test('caso 8: lancia() e fermaHost — spawn riuscito, errore pre-spawn senza close, errore dopo spawn con esito storico intatto, close mancante dopo SIGKILL e stopStarted assente in runtime', async (t) => {
  const rec = {
    HOME: '/tmp/nc-fake-home',
    XDG_STATE_HOME: '/tmp/nc-fake-state',
    XDG_DATA_HOME: '/tmp/nc-fake-data',
    XDG_CONFIG_HOME: '/tmp/nc-fake-cfg',
    serverRoot: '/tmp/nc-fake-state/vl/host-v1',
  };
  const statoLiveLegacy = `${JSON.stringify({ schema_version: 1, state: 'live', capabilities: [] })}\n`;
  const statoLiveInternal = `${JSON.stringify({ schema_version: 1, state: 'live', capabilities: ['host_stop_v1'] })}\n`;
  const statoNone = `${JSON.stringify({ schema_version: 1, state: 'none', capabilities: [] })}\n`;
  const ackJson = `${JSON.stringify({ ok: true, reason: 'shutdown_ack' })}\n`;

  // 8a-1: spawn riuscito (evento 'spawn' + 'close') -> stopStarted=true
  let nOk = 0;
  const esitoSpawnOk = await fermaHostReale({
    record: rec,
    bin: '/usr/bin/false',
    budgetMs: 3000,
    monoNow: () => 0,
    isolamento: 'isolato',
    spawnImpl: (_bin, args) => {
      if (args[0] === 'host') {
        nOk += 1;
        return procFinto(nOk === 1 ? statoLiveLegacy : statoNone, 0, { spawn: true });
      }
      return procFinto('', 0, { spawn: true });
    },
  });
  assert.equal(esitoSpawnOk.outcome, 'host-stopped-clean');
  assert.equal(esitoSpawnOk.via, 'legacy');
  assert.equal(esitoSpawnOk.stopStarted, true);
  assert.equal(esitoSpawnOk.spawned, 3);

  // 8a-2: throw sincrono sul comando legacy `shutdown` -> stopStarted=false
  let nSync = 0;
  const esitoSync = await fermaHostReale({
    record: rec,
    bin: '/usr/bin/false',
    budgetMs: 3000,
    monoNow: () => 0,
    isolamento: 'isolato',
    spawnImpl: (_bin, args) => {
      if (args[0] === 'host') {
        nSync += 1;
        return procFinto(nSync === 1 ? statoLiveLegacy : statoNone, 0, { spawn: true });
      }
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    },
  });
  assert.equal(esitoSync.outcome, 'host-stopped-clean');
  assert.equal(esitoSync.via, 'legacy');
  assert.equal(esitoSync.stopStarted, false);
  assert.equal(esitoSync.spawned, 3);

  // 8a-3: errore pre-spawn SENZA `close` -> risolve subito con stopStarted=false
  let nPre = 0;
  const esitoPreSpawn = await fermaHostReale({
    record: rec,
    bin: '/usr/bin/false',
    budgetMs: 3000,
    monoNow: () => 0,
    isolamento: 'isolato',
    spawnImpl: (_bin, args) => {
      if (args[0] === 'host') {
        nPre += 1;
        return procFinto(nPre === 1 ? statoLiveLegacy : statoNone, 0, { spawn: true });
      }
      return procFinto('', null, {
        spawn: false,
        errorePreSpawn: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
        emitClose: false,
      });
    },
  });
  assert.equal(esitoPreSpawn.outcome, 'host-stopped-clean');
  assert.equal(esitoPreSpawn.via, 'legacy');
  assert.equal(esitoPreSpawn.stopStarted, false);
  assert.equal(esitoPreSpawn.spawned, 3);

  // 8a-4: errore DOPO `spawn` seguito da `close` valido su `internal host-stop`
  // e su `host status` — esito storico invariato (né STOP_UNATTESTED né STATUS_UNUSABLE)
  let nPostStop = 0;
  const esitoPostSpawnStop = await fermaHostReale({
    record: rec,
    bin: '/usr/bin/false',
    budgetMs: 3000,
    monoNow: () => 0,
    isolamento: 'isolato',
    spawnImpl: (_bin, args) => {
      if (args[0] === 'host') {
        nPostStop += 1;
        return procFinto(nPostStop === 1 ? statoLiveInternal : statoNone, 0, { spawn: true });
      }
      return procFinto(ackJson, 0, {
        spawn: true,
        errorePostSpawn: Object.assign(new Error('EPIPE'), { code: 'EPIPE' }),
        emitClose: true,
      });
    },
  });
  assert.equal(esitoPostSpawnStop.outcome, 'host-stopped-clean');
  assert.equal(esitoPostSpawnStop.via, 'internal');
  assert.equal(esitoPostSpawnStop.stopStarted, true);

  const esitoPostSpawnProbe = await fermaHostReale({
    record: rec,
    bin: '/usr/bin/false',
    budgetMs: 3000,
    monoNow: () => 0,
    isolamento: 'isolato',
    spawnImpl: () => procFinto(statoNone, 0, {
      spawn: true,
      errorePostSpawn: Object.assign(new Error('EPIPE'), { code: 'EPIPE' }),
      emitClose: true,
    }),
  });
  assert.equal(esitoPostSpawnProbe.outcome, 'host-already-stopped');
  assert.equal(esitoPostSpawnProbe.stopStarted, false);

  // 8a-5: `close` mancante dopo SIGKILL — la Promise si risolve comunque con TIMEOUT.
  // Il budget è quello degli altri sotto-casi: `tempoStop` toglie 2000 ms di riserva e
  // 200 di margine, quindi sotto i 2250 ms `fermaHost` esce con BUDGET prima di
  // lanciare il comando di stop e `kill` non viene mai chiamato.
  let killRicevuto = null;
  const esitoNoClose = await fermaHostReale({
    record: rec,
    bin: '/usr/bin/false',
    budgetMs: 3000,
    monoNow: () => 0,
    isolamento: 'isolato',
    spawnImpl: (_bin, args) => {
      if (args[0] === 'host') return procFinto(statoLiveInternal, 0, { spawn: true });
      return procFinto('', null, {
        spawn: true,
        emitClose: false,
        onKill: (sig) => { killRicevuto = sig; },
      });
    },
  });
  assert.equal(killRicevuto, 'SIGKILL');
  assert.equal(esitoNoClose.outcome, 'host-stop-failed');
  assert.equal(esitoNoClose.code, 'TIMEOUT');
  assert.equal(esitoNoClose.via, 'internal');
  assert.equal(esitoNoClose.stopStarted, true);

  // 8b: runtime down() con stopStarted=false e con stopStarted assente -> stopSent=false, via=null
  const w = mondo(t);
  const fleet = await w.fleet();
  impostaRisposte([
    { outcome: 'host-already-stopped', spawned: 0, stopStarted: false },
    { outcome: 'host-stopped-clean', spawned: 2, via: 'legacy', stopStarted: false },
  ]);
  assert.equal((await fleet.up('CellaVl')).ok, true);
  const down = await fleet.down('CellaVl');
  assert.equal(down.ok, true);
  assert.equal(down.host, 'host-stopped-clean');
  assert.deepEqual(down.hostDetail, {
    stopSent: false,
    race: false,
    via: null,
    spawned: 2,
  });

  impostaRisposte([
    { outcome: 'host-already-stopped', spawned: 0 },
    { outcome: 'host-stopped-clean', spawned: 2, via: 'internal' },
  ]);
  assert.equal((await fleet.up('CellaVl')).ok, true);
  const downAssente = await fleet.down('CellaVl');
  assert.equal(downAssente.ok, true);
  assert.equal(downAssente.host, 'host-stopped-clean');
  assert.deepEqual(downAssente.hostDetail, {
    stopSent: false,
    race: false,
    via: null,
    spawned: 2,
  }, 'stopStarted assente non è prova di avvio');
});

test('caso 9: riconciliazione (resolved-dead senza canale) — propaga host stringa e hostDetail dal ramo ternario', async (t) => {
  const w = creaMondoRecupero(t);
  await w.attendiSupervisoreVivo();
  assert.equal((await w.runtime.up(CELLA_REC)).ok, true);

  w.spegniSessione();
  await w.uccidiSupervisore();
  w.runtime.shutdown();

  impostaRisposte([
    { outcome: 'host-already-stopped', spawned: 2, via: 'internal', race: true, stopStarted: true },
  ]);
  const rtRiavviato = w.nuovoRuntime();
  const esito = await rtRiavviato.down(CELLA_REC);
  assert.equal(esito.ok, true);
  assert.equal(esito.outcome, 'resolved-dead');
  assert.equal(esito.host, 'host-already-stopped');
  assert.deepEqual(esito.hostDetail, {
    stopSent: true,
    race: true,
    via: 'internal',
    spawned: 2,
  });
  assert.equal(chiamate.length, 1);
});

test('caso 10: attested-recovery nella stessa down — consolida hostPrimaEsito nel recupero', async (t) => {
  const w = creaMondoRecupero(t);
  await w.attendiSupervisoreVivo();
  assert.equal((await w.runtime.up(CELLA_REC)).ok, true);
  const sup = await attaccaSupervisore(t, w);
  assert.ok(sup);

  impostaRisposte([
    { outcome: 'host-stopped-clean', spawned: 2, via: 'internal', stopStarted: true },
    { outcome: 'host-already-stopped', spawned: 0, stopStarted: false },
  ]);
  const esito = await w.runtime.down(CELLA_REC);
  assert.equal(esito.ok, true);
  assert.equal(esito.outcome, 'attested-recovery');
  assert.equal(esito.host, 'host-already-stopped');
  assert.deepEqual(esito.hostDetail, {
    stopSent: true,
    race: false,
    via: 'internal',
    spawned: 2,
  });
  assert.equal(chiamate.length, 2);
});

test('caso 11: riconciliazione passiva (prova boot) con primaEsito già eseguito — preserva hostDetail della fase prima', async (t) => {
  const nodoReale = hostStop.identitaNodoKernel();
  assert.ok(nodoReale && nodoReale.bootId, 'identitaNodoKernel reale necessaria per il test');
  let bootCorrente = nodoReale.bootId;
  const bootDiverso = nodoReale.bootId === '22222222-2222-2222-2222-222222222222'
    ? '11111111-1111-1111-1111-111111111111'
    : '22222222-2222-2222-2222-222222222222';
  let paneProcErrore = false;
  let w = null;
  w = creaMondoRecupero(t, {
    cfgExtra: {
      identitaNodoKernel: () => ({ ...nodoReale, bootId: bootCorrente }),
      leggiIdentitaProc: (pid) => {
        if (paneProcErrore && w && pid === w.paneChild.pid) return { esito: 'errore' };
        return processIdentity.leggiIdentitaProc(pid, { platform: 'linux' });
      },
    },
  });
  await w.attendiSupervisoreVivo();
  assert.equal((await w.runtime.up(CELLA_REC)).ok, true);
  const sup = await attaccaSupervisore(t, w, {
    onKillGruppo: () => {
      // Dopo che `prima` ha già girato: rendiamo illeggibile /proc del pane e
      // cambiamo bootId così `valutaLancio` sceglie `prova='boot'` (ramo passivo
      // di `riconciliaLancio`). L'host finto viene spento come lo lascerebbe la
      // fase `prima`; la barriera passiva però si ferma prima: nel mondo finto la
      // radice `host-v1` non esiste (il runtime non la crea, vl-roots.js:44-48), e
      // `barrieraHostPassiva` la dichiara assente senza arrivare alla sonda (`none`).
      w.spegniHostFinto();
      paneProcErrore = true;
      bootCorrente = bootDiverso;
    },
  });
  assert.ok(sup);

  impostaRisposte([
    { outcome: 'host-already-stopped', spawned: 2, via: 'internal', race: true, stopStarted: true },
  ]);
  const esito = await w.runtime.down(CELLA_REC);
  assert.equal(esito.ok, true);
  assert.equal(esito.outcome, 'attested-recovery');
  assert.equal(esito.host, 'root-absent', "conferma ingresso nel ramo barrieraHostPassiva: positivo al primo controllo (runtime.js:4324), prima della sonda di capacità");
  assert.equal(chiamate.length, 1, 'fermaHost eseguito solo in prima, non nella barriera passiva');
  assert.deepEqual(esito.hostDetail, {
    stopSent: true,
    race: true,
    via: 'internal',
    spawned: 2,
  });
});

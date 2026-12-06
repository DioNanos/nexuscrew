'use strict';
// Re-attestation of a replaced VL host in qualificaIsolamentoHost.
// All async probes happen in the parent; the final synchronous check + atomic
// rename + dir fsync is executed by the claim-section child holding `flock -F`
// via `vl-roots.reattestCommit` (`op: 'reattest-commit'` in `vl-claim-section.js`).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const host = require('../lib/fleet/vl-host-stop.js');
const vlRoots = require('../lib/fleet/vl-roots.js');
const sezione = require('../lib/fleet/vl-claim-section.js');
const { PID_NS_ANDROID_NO_PIDNS } = require('../lib/fleet/process-identity.js');

const OWNER = 'ab'.repeat(16);
const LAUNCH_ID = 'cd'.repeat(8);
const CELL_ID = 'CellaReattest';
const BOOT = '11111111-2222-4333-8444-555555555555';
const ALTRO_BOOT = '99999999-2222-4333-8444-555555555555';
const NS = '4026533000';
const ALTRO_NS = '4026539999';
const UID = typeof process.getuid === 'function' ? process.getuid() : 1000;
const COORD = { pgid: 7, sid: 9 };
const CAPS = ['host_stop_v1', 'host_peer_identity_v1', 'host_stop_expected_v1'];
const FIXED_NOW = 1795843200000;

function identita(extra = {}) {
  const pid = extra.pid !== undefined ? extra.pid : 500;
  return {
    state: 'live',
    source: 'kernel-peer-v1',
    instanceId: OWNER,
    pid,
    uid: UID,
    bootId: BOOT,
    pidNamespaceInode: NS,
    startTicks: '1000',
    pgid: pid,
    sid: pid,
    ...extra,
  };
}

function peerVerificatoDa(id) {
  return {
    schema_version: 1,
    state: 'verified',
    pid: id.pid,
    uid: id.uid,
    starttime: Number(id.startTicks),
    boot_id: id.bootId,
    pidns: /^[0-9]+$/.test(String(id.pidNamespaceInode)) ? Number(id.pidNamespaceInode) : id.pidNamespaceInode,
    pgid: id.pgid,
    sid: id.sid,
  };
}

function statoLive(osservata, serverRoot, extra = {}) {
  return {
    schema_version: 1,
    state: 'live',
    declared_pid: osservata.pid,
    pid_number_in_use: true,
    server_root: serverRoot,
    capabilities: CAPS,
    peer_identity_support: 'supported',
    peer_identity: peerVerificatoDa(osservata),
    ...extra,
  };
}

const STATO_NONE = {
  schema_version: 1,
  state: 'none',
  declared_pid: null,
  pid_number_in_use: null,
  capabilities: CAPS,
  peer_identity_support: 'supported',
};

function proc(uscita, code = 0) {
  const p = new EventEmitter();
  p.stdout = new EventEmitter();
  p.stderr = new EventEmitter();
  p.kill = () => { queueMicrotask(() => p.emit('close', null)); return true; };
  p.unref = () => {};
  queueMicrotask(() => {
    p.emit('spawn');
    if (uscita !== undefined && uscita !== null) {
      p.stdout.emit('data', Buffer.from(`${JSON.stringify(uscita)}\n`, 'utf8'));
    }
    p.emit('close', code);
  });
  return p;
}

function formatFdinfoLock(pid, lockStat, mode = 'WRITE') {
  const d = BigInt(lockStat.dev);
  const maj = Number(((d >> 8n) & 0xfffn) | ((d >> 32n) & 0xfffff000n)).toString(16).padStart(2, '0');
  const min = Number((d & 0xffn) | ((d >> 12n) & 0xffffff00n)).toString(16).padStart(2, '0');
  return [
    'pos:\t0',
    'flags:\t02100002',
    `ino:\t${lockStat.ino}`,
    `lock:\t1: FLOCK  ADVISORY  ${mode} ${pid} ${maj}:${min}:${lockStat.ino} 0 EOF`,
    '',
  ].join('\n');
}

function statLine(pid, startTicks, { state = 'S', pgid = pid, sid = pid } = {}) {
  const campi = [
    state, '1', String(pgid), String(sid),
    '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0',
    String(startTicks),
  ];
  return `${pid} (vl) ${campi.join(' ')}\n`;
}

function procFsUnificato({
  pid, lockStat, fdinfo, fdinfoErr = null,
  statByPid = {}, bootId = BOOT, selfNsIno = Number(NS), bootErr = null, nsErr = null,
} = {}) {
  const enoent = () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; return e; };
  return {
    readdirSync: (p) => {
      if (pid && p === `/proc/${pid}/fd`) return ['0', '7'];
      throw enoent();
    },
    statSync: (p) => {
      if (pid && p === `/proc/${pid}/fd/7`) return { dev: lockStat.dev, ino: lockStat.ino };
      if (p === '/proc/self/ns/pid') {
        if (nsErr) throw nsErr;
        return { ino: selfNsIno };
      }
      const mNs = /^\/proc\/(\d+)\/ns\/pid$/.exec(p);
      if (mNs) {
        const entry = statByPid[Number(mNs[1])];
        if (!entry) throw enoent();
        return { ino: entry.nsIno };
      }
      throw enoent();
    },
    readFileSync: (p) => {
      if (pid && p === `/proc/${pid}/fdinfo/7`) {
        if (fdinfoErr) throw fdinfoErr;
        return typeof fdinfo === 'function' ? fdinfo() : fdinfo;
      }
      if (p === '/proc/sys/kernel/random/boot_id') {
        if (bootErr) throw bootErr;
        return `${bootId}\n`;
      }
      const mStat = /^\/proc\/(\d+)\/stat$/.exec(p);
      if (mStat) {
        const entry = statByPid[Number(mStat[1])];
        if (!entry) throw enoent();
        return typeof entry.stat === 'function' ? entry.stat() : entry.stat;
      }
      const mStatus = /^\/proc\/(\d+)\/status$/.exec(p);
      if (mStatus) {
        const entry = statByPid[Number(mStatus[1])];
        if (!entry) throw enoent();
        return `Name:\tvl\nUid:\t${entry.uid}\t${entry.uid}\t${entry.uid}\t${entry.uid}\n`;
      }
      throw enoent();
    },
    lstatSync: (p) => fs.lstatSync(p),
  };
}

function osservatoreDefault(registrataPid, osservata, { hostFermo = () => false, regAbsent = true } = {}) {
  return (pid) => {
    if (pid === registrataPid && regAbsent) {
      return { state: 'absent', node: { bootId: BOOT, pidNamespaceInode: NS } };
    }
    if (pid === osservata.pid) {
      if (hostFermo()) return { state: 'absent', node: { bootId: BOOT, pidNamespaceInode: NS } };
      return { state: 'observed', processState: 'S', identity: osservata };
    }
    return { state: 'absent', node: { bootId: BOOT, pidNamespaceInode: NS } };
  };
}

// Drives the REAL vl-claim-section.eseguiSezione('reattest-commit') synchronously
// with synthetic procFs/fsImpl (for fast deterministic unit tests of every branch).
function commitViaSezione({ procFs, fsImpl = fs, primaDiSezione = null, onEsito = null } = {}) {
  return async (opts) => {
    if (typeof primaDiSezione === 'function') await primaDiSezione(opts);
    const req = {
      v: 1,
      op: 'reattest-commit',
      requestId: crypto.randomBytes(8).toString('hex'),
      root: opts.root,
      launchId: opts.launchId,
      ownerInstanceId: opts.ownerInstanceId,
      cellId: opts.cellId,
      claimsDir: vlRoots.dirClaim(opts.home),
      lockPath: path.join(vlRoots.dirClaim(opts.home), `${sezione.hashRadice(opts.root)}.lock`),
      sectionBudgetMs: Math.max(1, Math.min(opts.budgetMs || 4000, 60000)),
      commit: opts.commit,
    };
    const err = sezione.validaRichiesta(req);
    assert.equal(err, null, `validaRichiesta(reattest-commit) deve accettare: ${err}`);
    const esito = sezione.eseguiSezione(req, { fsImpl, procFs });
    if (typeof onEsito === 'function') onEsito(esito);
    return { ok: esito.ok === true && esito.outcome === 'committed', outcome: esito.outcome, code: esito.code || null, lockHeld: true };
  };
}

function leggiTraccia(tracePath) {
  if (!fs.existsSync(tracePath)) return [];
  return fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).map((r) => JSON.parse(r));
}

async function conPiattaforma(piattaforma, fn) {
  const orig = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: piattaforma, configurable: true });
  try { return await fn(); } finally { Object.defineProperty(process, 'platform', orig); }
}

async function creaMondo(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-host-retest-'));
  fs.chmodSync(root, 0o700);
  const home = path.join(root, 'h');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.chmodSync(home, 0o700);
  const stateDir = root;
  const serverRoot = path.join(stateDir, 'state', 'vl', 'host-v1');
  const vlDir = path.join(serverRoot, 'server', '.vl');
  fs.mkdirSync(vlDir, { recursive: true, mode: 0o700 });
  for (const d of [
    path.join(stateDir, 'state'),
    path.join(stateDir, 'state', 'vl'),
    serverRoot,
    path.join(serverRoot, 'server'),
    vlDir,
  ]) {
    fs.chmodSync(d, 0o700);
  }
  const lockPath = path.join(vlDir, 'lock');
  fs.writeFileSync(lockPath, '', { mode: 0o600 });
  fs.chmodSync(lockPath, 0o600);
  const lockStat = fs.lstatSync(lockPath);

  const sockPath = path.join(vlDir, 'control.sock');
  let srv = null;
  if (opts.conSocket !== false) {
    srv = net.createServer();
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(sockPath, resolve);
    });
    fs.chmodSync(sockPath, 0o600);
  }

  const ncDir = path.join(home, '.nexuscrew');
  const claimsDir = path.join(ncDir, 'vl-root-claims');
  fs.mkdirSync(claimsDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(ncDir, 0o700);
  fs.chmodSync(claimsDir, 0o700);
  const hash = crypto.createHash('sha256').update(Buffer.from(serverRoot, 'utf8')).digest('hex');
  const leasePath = path.join(claimsDir, `${hash}.lease`);
  const reservePath = path.join(claimsDir, `${hash}.reserve`);
  const claimLockPath = path.join(claimsDir, `${hash}.lock`);
  if (opts.conClaim !== false) {
    fs.writeFileSync(leasePath, JSON.stringify({
      v: 1,
      kind: 'lease',
      root: serverRoot,
      ownerInstanceId: OWNER,
      cellId: opts.leaseCellId || CELL_ID,
      launchId: opts.leaseLaunchId || LAUNCH_ID,
    }), { mode: 0o600 });
    fs.chmodSync(leasePath, 0o600);
  }

  const bin = path.join(home, 'vl');
  fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(bin, 0o755);

  const registrata = identita(opts.registrata || { pid: 500, startTicks: '1000' });
  const base = host.contestoIniziale({
    launchId: LAUNCH_ID,
    vlBin: bin,
    vlBinSha256: host.sha256File(bin),
    XDG_STATE_HOME: path.join(stateDir, 'state'),
    XDG_DATA_HOME: path.join(stateDir, 'data'),
    XDG_CONFIG_HOME: path.join(stateDir, 'config'),
    HOME: home,
    uid: UID,
    serverRoot,
    ts: 1,
  });
  let record = host.completaIdentita(base, registrata);
  assert.ok(record, 'record iniziale completo');
  if (opts.reattest) record = { ...record, reattest: opts.reattest };
  host.scriviContesto(stateDir, record);
  const ctxPath = path.join(stateDir, 'host-context.json');
  const tracePath = host.dirTracciaRiattestazione(stateDir);

  t.after(async () => {
    if (srv) await new Promise((r) => srv.close(() => r()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    root, home, stateDir, serverRoot, lockPath, lockStat, sockPath,
    leasePath, reservePath, claimLockPath, bin, registrata, record, ctxPath, tracePath,
  };
}

// Spawns a REAL detached process (`pid === pgid === sid`) holding a REAL Linux
// `FLOCK ADVISORY WRITE` on `lockFilePath` via the pinned `flock -F` binary.
async function avviaTitolareLockReale(t, pin, lockFilePath) {
  const holdCode = 'process.stdout.write("locked\\n");process.stdin.resume();process.stdin.on("end",()=>process.exit(0));';
  const child = spawn(pin.flock, ['-F', '-x', '--', lockFilePath, pin.node, '-e', holdCode], {
    detached: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C' },
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch (_) {} });
  const pronto = await new Promise((resolve) => {
    let buf = '';
    const timer = setTimeout(() => resolve(false), 5000);
    child.stdout.on('data', (b) => {
      buf += b.toString('utf8');
      if (buf.includes('locked\n')) { clearTimeout(timer); resolve(true); }
    });
    child.once('error', () => { clearTimeout(timer); resolve(false); });
    child.once('close', () => { clearTimeout(timer); resolve(false); });
  });
  assert.equal(pronto, true, 'titolare reale del flock avviato');
  return child;
}

test('1) registrata morta e osservata della stessa cella: commit via sezione claim con provenienza e stop internal', async (t) => {
  const fx = await creaMondo(t);
  const osservata = identita({ pid: 600, startTicks: '2000' });
  const procFs = procFsUnificato({
    pid: 600, lockStat: fx.lockStat,
    fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
    statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
  });
  let ora = 10000;
  const log = [];
  const stopArgs = [];
  let hostFermo = false;
  const spawnImpl = (_bin, args) => {
    if (args[0] === 'host' && args[1] === 'status') {
      return proc(hostFermo ? STATO_NONE : statoLive(osservata, fx.serverRoot));
    }
    if (args[0] === 'internal' && args[1] === 'host-stop') {
      stopArgs.push(args.slice());
      hostFermo = true;
      return proc({ ok: true, reason: 'shutdown_ack' });
    }
    throw new Error(`comando imprevisto: ${args.join(' ')}`);
  };
  const ossKernel = osservatoreDefault(fx.registrata.pid, osservata, { hostFermo: () => hostFermo });

  const quali = await host.qualificaIsolamentoHost({
    stateDir: fx.stateDir, record: fx.record, bin: fx.bin, instanceId: OWNER,
    home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID,
    budgetMs: 10000, monoNow: () => ora, nowMs: () => FIXED_NOW,
    spawnImpl, osservaPeer: () => osservata, osservaKernel: ossKernel,
    provaAssenzaPid: (pid) => (pid === fx.registrata.pid ? 'absent' : 'exists'),
    identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
    identitaCoordinatore: () => COORD,
    osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
    reattestCommitImpl: commitViaSezione({ procFs }),
    log: (m) => log.push(m),
  });

  assert.equal(quali.isolamento, 'isolato');
  assert.equal(quali.motivo, 'isolato');
  assert.equal(quali.reattested, true);
  assert.deepEqual(quali.record.hostIdentity, osservata);
  assert.ok(log.includes('host-identity-reattested'));

  const letto = host.leggiContesto(fx.stateDir);
  assert.ok(letto && !letto.errore);
  assert.deepEqual(letto.hostIdentity, osservata);
  assert.deepEqual(letto.reattest, {
    reattestedFrom: fx.registrata,
    deathProof: 'absent',
    at: new Date(FIXED_NOW).toISOString(),
  });
  assert.equal(host.haProvenienzaRiattestazione(letto), true);

  // Closed schema rejects malformed provenance.
  const badCtxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-host-bad-'));
  t.after(() => fs.rmSync(badCtxDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(badCtxDir, 'host-context.json'), JSON.stringify({
    ...letto, reattest: { ...letto.reattest, extra: 1 },
  }));
  assert.equal(host.leggiContesto(badCtxDir).errore, 'provenienza');

  const esito = await host.fermaHost({
    record: quali.record, bin: fx.bin, budgetMs: quali.residuoMs,
    monoNow: () => ora, deadlineAt: ora + quali.residuoMs,
    isolamento: quali.isolamento, probeIniziale: quali.probe,
    requireInternalStop: quali.reattested === true,
    spawnImpl, osservaKernel: ossKernel,
    identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
    attesaImpl: async (ms) => { ora += ms; },
  });
  assert.equal(esito.outcome, 'host-stopped-clean');
  assert.equal(esito.via, 'internal');
  assert.equal(esito.stopStarted, true);
  assert.deepEqual(stopArgs[0].slice(-2), ['--expected', host.tuplaAttesaDaRecord(quali.record)]);

  // Death proof via recycled old PID (different startTicks in same domain).
  const fxReused = await creaMondo(t);
  const procReused = procFsUnificato({
    pid: 600, lockStat: fxReused.lockStat,
    fdinfo: formatFdinfoLock(600, fxReused.lockStat, 'WRITE'),
    statByPid: {
      500: { stat: statLine(500, 9999), uid: UID, nsIno: Number(NS) },
      600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) },
    },
  });
  const qualiReused = await host.qualificaIsolamentoHost({
    stateDir: fxReused.stateDir, record: fxReused.record, bin: fxReused.bin, instanceId: OWNER,
    home: fxReused.home, ownerInstanceId: OWNER, cellId: CELL_ID,
    budgetMs: 10000, monoNow: () => 10000, nowMs: () => FIXED_NOW,
    spawnImpl: () => proc(statoLive(osservata, fxReused.serverRoot)),
    osservaPeer: () => osservata,
    osservaKernel: host.osservatoreKernel(procReused),
    identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
    identitaCoordinatore: () => COORD,
    osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procReused }),
    reattestCommitImpl: commitViaSezione({ procFs: procReused }),
  });
  assert.equal(qualiReused.isolamento, 'isolato');
  assert.equal(host.leggiContesto(fxReused.stateDir).reattest.deathProof, 'pid-reused');
});

test('2) registrata viva con startTicks diverso: ignoto, nessuna scrittura', async (t) => {
  for (const caso of [
    { nome: 'registrata viva', obs: identita({ pid: 600, startTicks: '2000' }), ticks500: 1000 },
    { nome: 'stesso pid startTicks diverso', obs: identita({ pid: 500, startTicks: '2000' }), ticks500: 2000 },
  ]) {
    const fx = await creaMondo(t);
    const primaBytes = fs.readFileSync(fx.ctxPath);
    const procFs = procFsUnificato({
      pid: caso.obs.pid, lockStat: fx.lockStat,
      fdinfo: formatFdinfoLock(caso.obs.pid, fx.lockStat, 'WRITE'),
      statByPid: {
        500: { stat: statLine(500, caso.ticks500), uid: UID, nsIno: Number(NS) },
        600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) },
      },
    });
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record: fx.record, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
      spawnImpl: () => proc(statoLive(caso.obs, fx.serverRoot)),
      osservaPeer: () => caso.obs,
      osservaKernel: host.osservatoreKernel(procFs),
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
      reattestCommitImpl: commitViaSezione({ procFs }),
    });
    assert.equal(quali.isolamento, 'ignoto', caso.nome);
    assert.deepEqual(fs.readFileSync(fx.ctxPath), primaBytes, caso.nome);
  }
});

test('3) osservata con un\'altra root, senza lock o fdinfo inaccessibile: ignoto', async (t) => {
  const osservata = identita({ pid: 600, startTicks: '2000' });
  const ossKernel = osservatoreDefault(500, osservata);
  const eacces = Object.assign(new Error('EACCES'), { code: 'EACCES' });
  for (const c of [
    { nome: 'altra root', opts: {}, rootOut: (fx) => path.join(fx.home, 'altra-root'), fdinfo: (fx) => formatFdinfoLock(600, fx.lockStat, 'WRITE') },
    { nome: 'senza lock', opts: {}, rootOut: (fx) => fx.serverRoot, fdinfo: (fx) => `pos:\t0\nino:\t${fx.lockStat.ino}\n` },
    { nome: 'claim altra cella', opts: { leaseCellId: 'AltraCella' }, rootOut: (fx) => fx.serverRoot, fdinfo: (fx) => formatFdinfoLock(600, fx.lockStat, 'WRITE') },
    { nome: 'socket assente', opts: { conSocket: false }, rootOut: (fx) => fx.serverRoot, fdinfo: (fx) => formatFdinfoLock(600, fx.lockStat, 'WRITE') },
    { nome: 'fdinfo EACCES', opts: {}, rootOut: (fx) => fx.serverRoot, fdinfoErr: eacces },
  ]) {
    const fx = await creaMondo(t, c.opts);
    const primaBytes = fs.readFileSync(fx.ctxPath);
    const procFs = procFsUnificato({
      pid: 600, lockStat: fx.lockStat,
      fdinfo: c.fdinfo ? c.fdinfo(fx) : undefined, fdinfoErr: c.fdinfoErr || null,
      statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
    });
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record: fx.record, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
      spawnImpl: () => proc(statoLive(osservata, c.rootOut(fx))),
      osservaPeer: () => osservata, osservaKernel: ossKernel, provaAssenzaPid: () => 'absent',
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
      reattestCommitImpl: commitViaSezione({ procFs }),
    });
    assert.equal(quali.isolamento, 'ignoto', c.nome);
    assert.deepEqual(fs.readFileSync(fx.ctxPath), primaBytes, c.nome);
  }
});

test('4) pidns diverso e 5) pid != pgid o pid != sid: ignoto', async (t) => {
  for (const variante of [
    { nome: 'pidns diverso', extra: { pid: 600, startTicks: '2000', pidNamespaceInode: ALTRO_NS } },
    { nome: 'pid != pgid', extra: { pid: 600, pgid: 601, sid: 600, startTicks: '2000' } },
    { nome: 'pid != sid', extra: { pid: 600, pgid: 600, sid: 601, startTicks: '2000' } },
  ]) {
    const fx = await creaMondo(t);
    const primaBytes = fs.readFileSync(fx.ctxPath);
    const osservata = identita(variante.extra);
    const procFs = procFsUnificato({
      pid: 600, lockStat: fx.lockStat,
      fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
      statByPid: { 600: { stat: statLine(600, 2000, { pgid: osservata.pgid, sid: osservata.sid }), uid: UID, nsIno: Number(osservata.pidNamespaceInode) } },
    });
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record: fx.record, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
      spawnImpl: () => proc(statoLive(osservata, fx.serverRoot)),
      osservaPeer: () => osservata,
      osservaKernel: osservatoreDefault(500, osservata),
      provaAssenzaPid: () => 'absent',
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
      reattestCommitImpl: commitViaSezione({ procFs }),
    });
    assert.equal(quali.isolamento, 'ignoto', variante.nome);
    assert.deepEqual(fs.readFileSync(fx.ctxPath), primaBytes, variante.nome);
  }
});

test('6) ENOENT senza dominio o senza prova indipendente di assenza (hidepid/EPERM/incerto): ignoto', async (t) => {
  const osservata = identita({ pid: 600, startTicks: '2000' });
  const nsErr = Object.assign(new Error('EACCES'), { code: 'EACCES' });
  const bareEnoentFs = procFsUnificato({ statByPid: {}, nsErr });
  for (const caso of [
    { nome: 'ENOENT senza dominio', oss: host.osservatoreKernel(bareEnoentFs), assenza: () => 'absent' },
    { nome: 'absent altro boot', oss: (p) => (p === 500 ? { state: 'absent', node: { bootId: ALTRO_BOOT, pidNamespaceInode: NS } } : { state: 'observed', processState: 'S', identity: osservata }), assenza: () => 'absent' },
    { nome: 'kill(0) exists (hidepid/EPERM)', oss: osservatoreDefault(500, osservata), assenza: () => 'exists' },
    { nome: 'kill(0) unverifiable', oss: osservatoreDefault(500, osservata), assenza: () => 'unverifiable' },
  ]) {
    const fx = await creaMondo(t);
    const primaBytes = fs.readFileSync(fx.ctxPath);
    const procFs = procFsUnificato({
      pid: 600, lockStat: fx.lockStat,
      fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
      statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
    });
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record: fx.record, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
      spawnImpl: () => proc(statoLive(osservata, fx.serverRoot)),
      osservaPeer: () => osservata, osservaKernel: caso.oss, provaAssenzaPid: caso.assenza,
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
      reattestCommitImpl: commitViaSezione({ procFs }),
    });
    assert.equal(quali.isolamento, 'ignoto', caso.nome);
    assert.deepEqual(fs.readFileSync(fx.ctxPath), primaBytes, caso.nome);
  }
});

test('7) peer unverified/assente, stato non live e sostituzione/zombie dopo lock: ignoto', async (t) => {
  const osservata = identita({ pid: 600, startTicks: '2000' });
  for (const c of [
    { nome: 'peer_identity null', extra: { peer_identity: null } },
    { nome: 'peer_identity unverified', extra: { peer_identity: { schema_version: 1, state: 'unverified' } } },
    { nome: 'stato lock', extra: { state: 'lock' } },
    { nome: 'senza host_stop_expected_v1', extra: { capabilities: ['host_stop_v1', 'host_peer_identity_v1'] } },
    { nome: 'zombie dopo lock', extra: {}, postObs: { state: 'observed', processState: 'Z', identity: osservata } },
  ]) {
    const fx = await creaMondo(t);
    const primaBytes = fs.readFileSync(fx.ctxPath);
    const procFs = procFsUnificato({
      pid: 600, lockStat: fx.lockStat,
      fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
      statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
    });
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record: fx.record, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
      spawnImpl: () => proc(statoLive(osservata, fx.serverRoot, c.extra)),
      osservaPeer: () => osservata,
      osservaKernel: (p) => (p === 500
        ? { state: 'absent', node: { bootId: BOOT, pidNamespaceInode: NS } }
        : (c.postObs || { state: 'observed', processState: 'S', identity: osservata })),
      provaAssenzaPid: () => 'absent',
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
      reattestCommitImpl: commitViaSezione({ procFs }),
    });
    assert.equal(quali.isolamento, 'ignoto', c.nome);
    assert.deepEqual(fs.readFileSync(fx.ctxPath), primaBytes, c.nome);
  }
});

test('8) cambio lease (anche stessi id/byte diversi o kind diverso), reserve, contesto (ts), socket rimosso/sostituito, flock host perso o peer cambiato -> aborted, nessun rename', async (t) => {
  const osservata = identita({ pid: 600, startTicks: '2000' });
  for (const caso of [
    {
      nome: 'lease sostituita prima del commit',
      codiceAtteso: 'LEASE',
      muta: (fx) => fs.writeFileSync(fx.leasePath, JSON.stringify({
        v: 1, kind: 'lease', root: fx.serverRoot,
        ownerInstanceId: OWNER, cellId: 'AltraCella', launchId: LAUNCH_ID,
      }), { mode: 0o600 }),
    },
    {
      nome: 'lease riscritta con stessi identificatori ma byte diversi',
      codiceAtteso: 'LEASE',
      muta: (fx) => fs.writeFileSync(fx.leasePath, JSON.stringify({
        v: 1, kind: 'lease', root: fx.serverRoot,
        ownerInstanceId: OWNER, cellId: CELL_ID, launchId: LAUNCH_ID, rewritten: true,
      }), { mode: 0o600 }),
    },
    {
      nome: 'lease riscritta con kind diverso',
      codiceAtteso: 'LEASE',
      muta: (fx) => fs.writeFileSync(fx.leasePath, JSON.stringify({
        v: 1, kind: 'own', root: fx.serverRoot,
        ownerInstanceId: OWNER, cellId: CELL_ID, launchId: LAUNCH_ID,
      }), { mode: 0o600 }),
    },
    {
      nome: 'reserve comparsa prima del commit',
      codiceAtteso: 'RESERVE',
      muta: (fx) => fs.writeFileSync(fx.reservePath, '{"v":1}', { mode: 0o600 }),
    },
    {
      nome: 'contesto modificato in un campo diverso da launchId e tupla (ts)',
      codiceAtteso: 'CONTEXT_CHANGED',
      muta: (fx) => {
        const mod = { ...fx.record, ts: 999999 };
        fs.writeFileSync(fx.ctxPath, JSON.stringify(mod), { mode: 0o600 });
      },
    },
    {
      nome: 'socket rimosso con peer vivo e lock tenuto',
      codiceAtteso: 'SOCKET_CHANGED',
      muta: (fx) => fs.unlinkSync(fx.sockPath),
    },
    {
      nome: 'socket sostituito (inode diverso) con peer vivo e lock tenuto',
      codiceAtteso: 'SOCKET_CHANGED',
      muta: async (fx) => {
        fs.unlinkSync(fx.sockPath);
        const srv2 = net.createServer();
        await new Promise((resolve, reject) => {
          srv2.once('error', reject);
          srv2.listen(fx.sockPath, resolve);
        });
        fs.chmodSync(fx.sockPath, 0o600);
        t.after(() => new Promise((r) => srv2.close(() => r())));
      },
    },
    {
      nome: 'flock host perso con processo ancora vivo prima del commit',
      codiceAtteso: 'HOST_LOCK',
      muta: (_fx, st) => { st.lockTenuto = false; },
    },
    {
      nome: 'peer cambiato (startTicks/zombie) prima del commit',
      codiceAtteso: 'PEER_CHANGED',
      muta: (_fx, st) => { st.peerState = 'Z'; },
    },
  ]) {
    const fx = await creaMondo(t);
    const { record, foto } = host.leggiContestoConFoto(fx.stateDir);
    const primaBytes = fs.readFileSync(fx.ctxPath);
    const st = { lockTenuto: true, peerState: 'S' };
    let renameChiamato = false;
    let esitoSezione = null;
    const procFs = procFsUnificato({
      pid: 600, lockStat: fx.lockStat,
      fdinfo: () => (st.lockTenuto
        ? formatFdinfoLock(600, fx.lockStat, 'WRITE')
        : `pos:\t0\nino:\t${fx.lockStat.ino}\n`),
      statByPid: {
        600: { stat: () => statLine(600, 2000, { state: st.peerState }), uid: UID, nsIno: Number(NS) },
      },
    });
    const fsSpy = {
      ...fs,
      renameSync: (a, b) => {
        if (b === fx.ctxPath) renameChiamato = true;
        return fs.renameSync(a, b);
      },
    };
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record, recordFoto: foto, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
      nowMs: () => FIXED_NOW,
      spawnImpl: () => proc(statoLive(osservata, fx.serverRoot)),
      osservaPeer: () => osservata,
      osservaKernel: osservatoreDefault(500, osservata),
      provaAssenzaPid: () => 'absent',
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
      reattestCommitImpl: commitViaSezione({
        procFs,
        fsImpl: fsSpy,
        primaDiSezione: () => caso.muta(fx, st),
        onEsito: (e) => { esitoSezione = e; },
      }),
    });
    assert.equal(quali.isolamento, 'ignoto', caso.nome);
    assert.equal(renameChiamato, false, `${caso.nome}: nessun rename`);
    assert.equal(esitoSezione && esitoSezione.outcome, 'aborted', caso.nome);
    assert.equal(esitoSezione && esitoSezione.code, caso.codiceAtteso, caso.nome);
    if (!caso.nome.startsWith('contesto')) {
      assert.deepEqual(fs.readFileSync(fx.ctxPath), primaBytes, caso.nome);
    } else {
      assert.equal(host.leggiContesto(fx.stateDir).ts, 999999, 'modifica al contesto non sovrascritta');
    }
    assert.equal(fs.readdirSync(fx.stateDir).filter((n) => n.includes('.tmp-')).length, 0, `${caso.nome}: temp rimosso`);
  }
});

test('9) crash prima del rename -> vecchio contesto intatto, retry completo riparte da capo', async (t) => {
  const fx = await creaMondo(t);
  const primaBytes = fs.readFileSync(fx.ctxPath);
  const osservata = identita({ pid: 600, startTicks: '2000' });
  const procFs = procFsUnificato({
    pid: 600, lockStat: fx.lockStat,
    fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
    statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
  });
  const fsFailBefore = {
    ...fs,
    renameSync: (a, b) => {
      if (b === fx.ctxPath) { const e = new Error('EIO'); e.code = 'EIO'; throw e; }
      return fs.renameSync(a, b);
    },
  };
  const q1 = await host.qualificaIsolamentoHost({
    stateDir: fx.stateDir, record: fx.record, bin: fx.bin, instanceId: OWNER,
    home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
    nowMs: () => FIXED_NOW,
    spawnImpl: () => proc(statoLive(osservata, fx.serverRoot)),
    osservaPeer: () => osservata,
    osservaKernel: osservatoreDefault(500, osservata),
    provaAssenzaPid: () => 'absent',
    identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
    identitaCoordinatore: () => COORD,
    osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
    reattestCommitImpl: commitViaSezione({ procFs, fsImpl: fsFailBefore }),
  });
  assert.equal(q1.isolamento, 'ignoto');
  assert.equal(q1.uncertain, undefined);
  assert.deepEqual(fs.readFileSync(fx.ctxPath), primaBytes);
  assert.equal(host.leggiContesto(fx.stateDir).reattest, undefined);

  const q2 = await host.qualificaIsolamentoHost({
    stateDir: fx.stateDir, record: host.leggiContesto(fx.stateDir), bin: fx.bin, instanceId: OWNER,
    home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
    nowMs: () => FIXED_NOW + 1000,
    spawnImpl: () => proc(statoLive(osservata, fx.serverRoot)),
    osservaPeer: () => osservata,
    osservaKernel: osservatoreDefault(500, osservata),
    provaAssenzaPid: () => 'absent',
    identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
    identitaCoordinatore: () => COORD,
    osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
    reattestCommitImpl: commitViaSezione({ procFs }),
  });
  assert.equal(q2.isolamento, 'isolato');
  assert.equal(q2.reattested, true);
  assert.deepEqual(host.leggiContesto(fx.stateDir).hostIdentity, osservata);
});

test('10) crash dopo rename con fsync fallito -> incerto e zero stop; retry riqualifica senza traccia e ferma via internal', async (t) => {
  const fx = await creaMondo(t);
  const osservata = identita({ pid: 600, startTicks: '2000' });
  const procFs = procFsUnificato({
    pid: 600, lockStat: fx.lockStat,
    fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
    statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
  });
  const fsFailAfter = {
    ...fs,
    fsyncSync: () => { const e = new Error('EIO'); e.code = 'EIO'; throw e; },
  };
  const q1 = await host.qualificaIsolamentoHost({
    stateDir: fx.stateDir, record: fx.record, bin: fx.bin, instanceId: OWNER,
    home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
    nowMs: () => FIXED_NOW,
    spawnImpl: () => proc(statoLive(osservata, fx.serverRoot)),
    osservaPeer: () => osservata,
    osservaKernel: osservatoreDefault(500, osservata),
    provaAssenzaPid: () => 'absent',
    identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
    identitaCoordinatore: () => COORD,
    osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
    reattestCommitImpl: commitViaSezione({ procFs, fsImpl: fsFailAfter }),
  });
  assert.equal(q1.isolamento, 'ignoto');
  assert.equal(q1.uncertain, true);

  fs.writeFileSync(fx.tracePath, '{ traccia corrotta\n');
  const ctxSuDisco = host.leggiContesto(fx.stateDir);
  assert.deepEqual(ctxSuDisco.hostIdentity, osservata);
  assert.equal(host.haProvenienzaRiattestazione(ctxSuDisco), true);

  let ora = 10000;
  let hostFermo = false;
  const stopArgs = [];
  const spawnImpl = (_bin, args) => {
    if (args[0] === 'host' && args[1] === 'status') return proc(hostFermo ? STATO_NONE : statoLive(osservata, fx.serverRoot));
    if (args[0] === 'internal' && args[1] === 'host-stop') {
      stopArgs.push(args.slice());
      hostFermo = true;
      return proc({ ok: true, reason: 'shutdown_ack' });
    }
    throw new Error(`comando imprevisto: ${args.join(' ')}`);
  };
  const ossKernel = osservatoreDefault(500, osservata, { hostFermo: () => hostFermo });
  const q2 = await host.qualificaIsolamentoHost({
    stateDir: fx.stateDir, record: ctxSuDisco, bin: fx.bin, instanceId: OWNER,
    home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => ora,
    spawnImpl, osservaPeer: () => osservata, osservaKernel: ossKernel,
    identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
    identitaCoordinatore: () => COORD,
  });
  assert.equal(q2.isolamento, 'isolato');
  assert.equal(q2.reattested, true);

  const esito = await host.fermaHost({
    record: q2.record, bin: fx.bin, budgetMs: q2.residuoMs,
    monoNow: () => ora, deadlineAt: ora + q2.residuoMs,
    isolamento: q2.isolamento, probeIniziale: q2.probe,
    requireInternalStop: q2.reattested === true,
    spawnImpl, osservaKernel: ossKernel,
    identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
    attesaImpl: async (ms) => { ora += ms; },
  });
  assert.equal(esito.outcome, 'host-stopped-clean');
  assert.equal(esito.via, 'internal');
  assert.deepEqual(stopArgs[0].slice(-2), ['--expected', host.tuplaAttesaDaRecord(q2.record)]);
});

test('11) retry su contesto con provenienza senza capacita expected -> STOP_UNATTESTED, zero spawn legacy', async (t) => {
  const vecchia = identita({ pid: 500, startTicks: '1000' });
  const nuova = identita({ pid: 600, startTicks: '2000' });
  const fx = await creaMondo(t, {
    registrata: nuova,
    reattest: { reattestedFrom: vecchia, deathProof: 'absent', at: new Date(FIXED_NOW).toISOString() },
  });
  const statoSenzaExpected = statoLive(nuova, fx.serverRoot, { capabilities: ['host_stop_v1'] });
  const quali = await host.qualificaIsolamentoHost({
    stateDir: fx.stateDir, record: fx.record, bin: fx.bin, instanceId: OWNER,
    home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
    spawnImpl: () => proc(statoSenzaExpected),
    osservaPeer: () => nuova,
    identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
    identitaCoordinatore: () => COORD,
  });
  assert.equal(quali.isolamento, 'isolato');
  assert.equal(quali.reattested, true);

  let spawned = 0;
  const esito = await host.fermaHost({
    record: quali.record, bin: fx.bin, budgetMs: quali.residuoMs, monoNow: () => 10000,
    isolamento: quali.isolamento, probeIniziale: quali.probe,
    spawnImpl: () => { spawned += 1; return proc({ ok: true, reason: 'shutdown_ack' }); },
  });
  assert.equal(esito.outcome, 'host-stop-failed');
  assert.equal(esito.code, 'STOP_UNATTESTED');
  assert.equal(spawned, 0);
});

test('12) peer cambiato dopo il rename -> stop rifiutato sulla connessione dal CLI --expected', async (t) => {
  const fx = await creaMondo(t);
  const osservata = identita({ pid: 600, startTicks: '2000' });
  const procFs = procFsUnificato({
    pid: 600, lockStat: fx.lockStat,
    fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
    statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
  });
  const stopArgs = [];
  const spawnImpl = (_bin, args) => {
    if (args[0] === 'host' && args[1] === 'status') return proc(statoLive(osservata, fx.serverRoot));
    if (args[0] === 'internal' && args[1] === 'host-stop') {
      stopArgs.push(args.slice());
      return proc({ ok: false, reason: 'peer_mismatch' }, 1);
    }
    throw new Error(`comando imprevisto: ${args.join(' ')}`);
  };
  const quali = await host.qualificaIsolamentoHost({
    stateDir: fx.stateDir, record: fx.record, bin: fx.bin, instanceId: OWNER,
    home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
    nowMs: () => FIXED_NOW, spawnImpl, osservaPeer: () => osservata,
    osservaKernel: osservatoreDefault(500, osservata),
    provaAssenzaPid: () => 'absent',
    identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
    identitaCoordinatore: () => COORD,
    osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
    reattestCommitImpl: commitViaSezione({ procFs }),
  });
  assert.equal(quali.isolamento, 'isolato');

  const esito = await host.fermaHost({
    record: quali.record, bin: fx.bin, budgetMs: quali.residuoMs, monoNow: () => 10000,
    isolamento: quali.isolamento, probeIniziale: quali.probe,
    requireInternalStop: true, spawnImpl,
  });
  assert.equal(esito.outcome, 'host-stop-failed');
  assert.equal(esito.code, 'HOST_PEER_MISMATCH');
  assert.equal(esito.reason, 'peer_mismatch');
  assert.equal(esito.via, 'internal');
  assert.deepEqual(stopArgs[0].slice(-2), ['--expected', host.tuplaAttesaDaRecord(quali.record)]);
});

test('13) traccia corrotta/enorme/FIFO non blocca down ordinario; guasto traccia dopo commit non cambia esito; rotazione 64 KiB', async (t) => {
  for (const modo of ['corrotta', 'enorme', 'fifo']) {
    const fx = await creaMondo(t);
    if (modo === 'corrotta') fs.writeFileSync(fx.tracePath, '{ non json\n');
    else if (modo === 'enorme') fs.writeFileSync(fx.tracePath, 'x'.repeat(80 * 1024));
    else {
      const rFifo = spawnSync('mkfifo', ['-m', '0600', fx.tracePath], { encoding: 'utf8' });
      if (rFifo.status !== 0) continue;
    }
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record: fx.record, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
      spawnImpl: () => proc(statoLive(fx.registrata, fx.serverRoot)),
      osservaPeer: () => fx.registrata,
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
    });
    assert.equal(quali.isolamento, 'isolato', modo);
    assert.equal(quali.reattested, undefined, modo);
  }

  {
    const fx = await creaMondo(t);
    const osservata = identita({ pid: 600, startTicks: '2000' });
    const procFs = procFsUnificato({
      pid: 600, lockStat: fx.lockStat,
      fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
      statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
    });
    const fsTracciaRotta = {
      ...fs,
      openSync: (p, flags, mode) => {
        if (p === fx.tracePath) { const e = new Error('EIO'); e.code = 'EIO'; throw e; }
        return fs.openSync(p, flags, mode);
      },
    };
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record: fx.record, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
      nowMs: () => FIXED_NOW, fsImpl: fsTracciaRotta,
      spawnImpl: () => proc(statoLive(osservata, fx.serverRoot)),
      osservaPeer: () => osservata,
      osservaKernel: osservatoreDefault(500, osservata),
      provaAssenzaPid: () => 'absent',
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
      reattestCommitImpl: commitViaSezione({ procFs }),
    });
    assert.equal(quali.isolamento, 'isolato');
    assert.equal(quali.reattested, true);
    assert.deepEqual(host.leggiContesto(fx.stateDir).hostIdentity, osservata);
  }

  {
    const fx = await creaMondo(t);
    fs.writeFileSync(fx.tracePath, `${'a'.repeat(65500)}\n`, { mode: 0o600 });
    const ok = host.scriviTracciaRiattestazione(fx.stateDir, { event: 'rot', at: '2026-11-28T00:00:00Z' });
    assert.equal(ok, true);
    assert.equal(fs.existsSync(`${fx.tracePath}.1`), true);
    assert.ok(fs.statSync(fx.tracePath).size < 1024);
  }
});

test('14) marker Android senza inode reale di pidns -> ignoto, nessuna scrittura', async (t) => {
  await conPiattaforma('android', async () => {
    const regAndroid = identita({ pid: 500, startTicks: '1000', pidNamespaceInode: PID_NS_ANDROID_NO_PIDNS });
    const obsAndroid = identita({ pid: 600, startTicks: '2000', pidNamespaceInode: PID_NS_ANDROID_NO_PIDNS });
    const fx = await creaMondo(t, { registrata: regAndroid });
    const primaBytes = fs.readFileSync(fx.ctxPath);
    const procFs = procFsUnificato({
      pid: 600, lockStat: fx.lockStat,
      fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
    });
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record: fx.record, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
      spawnImpl: () => proc(statoLive(obsAndroid, fx.serverRoot)),
      osservaPeer: () => obsAndroid,
      osservaKernel: (pid) => (pid === 500
        ? { state: 'absent', node: { bootId: BOOT, pidNamespaceInode: PID_NS_ANDROID_NO_PIDNS } }
        : { state: 'observed', processState: 'S', identity: obsAndroid }),
      provaAssenzaPid: () => 'absent',
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: PID_NS_ANDROID_NO_PIDNS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
      reattestCommitImpl: commitViaSezione({ procFs }),
    });
    assert.equal(quali.isolamento, 'ignoto');
    assert.deepEqual(fs.readFileSync(fx.ctxPath), primaBytes);
  });
});

test('15) prova reale: contesa sullo stesso flock della claim -> ignoto entro il budget, nessun rename', async (t) => {
  const fx = await creaMondo(t);
  const pin = vlRoots.preparaPin(fx.home, vlRoots.MANIFEST);
  if (!pin || !pin.ok) {
    t.skip(`pin flock non disponibile in questo ambiente (${pin && pin.code})`);
    return;
  }
  assert.ok(vlRoots.preparaLock(fx.claimLockPath), 'lock claim preparato');
  // Real host holder (detached, real FLOCK WRITE on server/.vl/lock).
  const hostProc = await avviaTitolareLockReale(t, pin, fx.lockPath);
  const osservata = host.osservaPeerKernel(hostProc.pid, OWNER);
  assert.ok(osservata, 'osservaPeerKernel legge il processo host reale');
  // Real mutator holding the EXACT SAME claim flock (<hash>.lock).
  const holderClaim = await avviaTitolareLockReale(t, pin, fx.claimLockPath);

  // Align registered bootId/pidns to the real host so (a)+(b) pass and we hit real flock contention.
  const regReale = {
    ...fx.registrata,
    bootId: osservata.bootId,
    pidNamespaceInode: osservata.pidNamespaceInode,
    pid: 2147483000,
  };
  const recordReale = { ...fx.record, hostIdentity: regReale };
  host.scriviContesto(fx.stateDir, recordReale);
  const primaBytes = fs.readFileSync(fx.ctxPath);
  const { record, foto } = host.leggiContestoConFoto(fx.stateDir);

  let esitoReale = null;
  // budgetMs = 12000 lascia ~9800 ms a budgetCommit (al netto di POST_PROBE_RESERVE_MS+MARGIN_MS=2200),
  // abbastanza per coprire la verifica sincrona di preparaPin (hashing runtime Node in vl-node-runtime.js)
  // anche su container carichi (~3.2s) e far entrare davvero flock in contesa su LOCK_TIMEOUT.
  const budgetMs = 12000;
  const monoNow = () => Number(process.hrtime.bigint() / 1000000n);
  const t0 = process.hrtime.bigint();
  try {
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record, recordFoto: foto, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID,
      budgetMs, monoNow,
      spawnImpl: () => proc(statoLive(osservata, fx.serverRoot)),
      reattestCommitImpl: async (opts) => {
        esitoReale = await vlRoots.reattestCommit(opts);
        return esitoReale;
      },
    });
    const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.equal(quali.isolamento, 'ignoto', 'contesa flock -> ignoto entro budget');
    assert.equal(esitoReale && esitoReale.code, 'LOCK_TIMEOUT', `atteso LOCK_TIMEOUT: ${JSON.stringify(esitoReale)}`);
    assert.ok(elapsedMs >= 200, `atteso tempo di contesa reale >= 200ms, misurato ${elapsedMs.toFixed(1)}ms`);
    assert.ok(elapsedMs <= budgetMs, `contesa flock oltre il budget (${elapsedMs.toFixed(1)}ms > ${budgetMs}ms)`);
    assert.deepEqual(fs.readFileSync(fx.ctxPath), primaBytes, 'nessun rename durante contesa');
    assert.equal(fs.readdirSync(fx.stateDir).filter((n) => n.includes('.tmp-')).length, 0);
  } finally {
    try { holderClaim.stdin.end(); } catch (_) {}
    try { hostProc.stdin.end(); } catch (_) {}
  }
});

test('16) prova reale: figlio titolare del flock ucciso prima del rename -> nessun rename e ignoto; senza kill committa davvero', async (t) => {
  const fx = await creaMondo(t);
  const pin = vlRoots.preparaPin(fx.home, vlRoots.MANIFEST);
  if (!pin || !pin.ok) {
    t.skip(`pin flock non disponibile in questo ambiente (${pin && pin.code})`);
    return;
  }
  const hostProc = await avviaTitolareLockReale(t, pin, fx.lockPath);
  const osservata = host.osservaPeerKernel(hostProc.pid, OWNER);
  assert.ok(osservata, 'osservaPeerKernel legge il processo host reale');
  const regReale = {
    ...fx.registrata,
    bootId: osservata.bootId,
    pidNamespaceInode: osservata.pidNamespaceInode,
    pid: 2147483000,
  };
  const recordReale = { ...fx.record, hostIdentity: regReale };
  host.scriviContesto(fx.stateDir, recordReale);
  const primaBytes = fs.readFileSync(fx.ctxPath);
  const { record, foto } = host.leggiContestoConFoto(fx.stateDir);

  const holdDir = path.join(fx.root, 'hold');
  fs.mkdirSync(holdDir, { mode: 0o700 });

  // (16a) Child pauses right at `prima-rename` and is SIGKILLed before renameSync.
  let killedChild = false;
  const qualiKill = await host.qualificaIsolamentoHost({
    stateDir: fx.stateDir, record, recordFoto: foto, bin: fx.bin, instanceId: OWNER,
    home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID,
    budgetMs: 8000, monoNow: () => Date.now(),
    spawnImpl: () => proc(statoLive(osservata, fx.serverRoot)),
    reattestCommitImpl: (opts) => vlRoots.reattestCommit({
      ...opts,
      holdDir,
      holdAt: 'prima-rename',
      onChild: (child) => {
        const poll = setInterval(() => {
          let nomi = [];
          try { nomi = fs.readdirSync(holdDir); } catch (_) { return; }
          const marker = nomi.find((n) => n.startsWith('entered-') && n.endsWith('-prima-rename'));
          if (marker) {
            clearInterval(poll);
            killedChild = true;
            try { child.kill('SIGKILL'); } catch (_) {}
          }
        }, 15);
        t.after(() => clearInterval(poll));
        child.once('close', () => clearInterval(poll));
      },
    }),
  });
  assert.equal(killedChild, true, 'il figlio reale ha raggiunto prima-rename ed e\' stato ucciso');
  assert.equal(qualiKill.isolamento, 'ignoto');
  assert.deepEqual(fs.readFileSync(fx.ctxPath), primaBytes, 'nessun rename se il figlio muore prima');
  assert.equal(fs.readdirSync(fx.stateDir).filter((n) => n.includes('.tmp-')).length, 0);

  // (16b) Real child without kill completes the full real flock + /proc + rename + fsync commit.
  const qualiOk = await host.qualificaIsolamentoHost({
    stateDir: fx.stateDir, record, recordFoto: foto, bin: fx.bin, instanceId: OWNER,
    home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID,
    budgetMs: 8000, monoNow: () => Date.now(), nowMs: () => FIXED_NOW,
    spawnImpl: () => proc(statoLive(osservata, fx.serverRoot)),
  });
  assert.equal(qualiOk.isolamento, 'isolato');
  assert.equal(qualiOk.reattested, true);
  const dopo = host.leggiContesto(fx.stateDir);
  assert.deepEqual(dopo.hostIdentity, osservata);
  assert.equal(dopo.reattest.reattestedFrom.pid, regReale.pid);
  assert.equal(dopo.reattest.deathProof, 'absent');
  try { hostProc.stdin.end(); } catch (_) {}
});

test('17) schema chiuso commit/peer, invariante leader, kind lease indipendente dall\'hash, e main() non passa mai deps', async (t) => {
  const fx = await creaMondo(t);
  const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
  const tmpPath = path.join(fx.stateDir, 'host-context.json.tmp-fix5');
  fs.writeFileSync(tmpPath, '{"v":1}', { mode: 0o600 });
  const ctxSt = fs.lstatSync(fx.ctxPath);
  const leaseSt = fs.lstatSync(fx.leasePath);
  const rootSt = fs.lstatSync(fx.serverRoot);
  const srvSt = fs.lstatSync(path.join(fx.serverRoot, 'server'));
  const vlSt = fs.lstatSync(path.join(fx.serverRoot, 'server', '.vl'));
  const sockSt = fs.lstatSync(fx.sockPath);
  const baseCommit = {
    ctxPath: fx.ctxPath,
    tmpPath,
    ctxSha256: sha(fs.readFileSync(fx.ctxPath)),
    ctxDev: ctxSt.dev,
    ctxIno: ctxSt.ino,
    tmpSha256: sha(fs.readFileSync(tmpPath)),
    leaseSha256: sha(fs.readFileSync(fx.leasePath)),
    leaseDev: leaseSt.dev,
    leaseIno: leaseSt.ino,
    rootDev: rootSt.dev,
    rootIno: rootSt.ino,
    serverDev: srvSt.dev,
    serverIno: srvSt.ino,
    vlDev: vlSt.dev,
    vlIno: vlSt.ino,
    sockDev: sockSt.dev,
    sockIno: sockSt.ino,
    lockFilePath: fx.lockPath,
    lockDev: fx.lockStat.dev,
    lockIno: fx.lockStat.ino,
    peer: {
      pid: 600, uid: UID, bootId: BOOT, pidNamespaceInode: NS,
      startTicks: '2000', pgid: 600, sid: 600,
    },
  };
  const baseReq = {
    v: 1,
    op: 'reattest-commit',
    requestId: '0123456789abcdef',
    root: fx.serverRoot,
    launchId: LAUNCH_ID,
    ownerInstanceId: OWNER,
    cellId: CELL_ID,
    claimsDir: vlRoots.dirClaim(fx.home),
    lockPath: fx.claimLockPath,
    sectionBudgetMs: 4000,
    commit: baseCommit,
  };
  assert.equal(sezione.validaRichiesta(baseReq), null, 'frame valido accettato');

  // Chiavi estranee in commit, in peer e nel frame top-level -> refused.
  const extraCommit = { ...baseReq, commit: { ...baseCommit, extra: 1 } };
  assert.equal(sezione.validaRichiesta(extraCommit), 'commit');
  assert.equal(sezione.eseguiSezione(extraCommit).outcome, 'refused');

  const extraPeer = { ...baseReq, commit: { ...baseCommit, peer: { ...baseCommit.peer, extra: 1 } } };
  assert.equal(sezione.validaRichiesta(extraPeer), 'peer');
  assert.equal(sezione.eseguiSezione(extraPeer).outcome, 'refused');

  const extraTop = { ...baseReq, deps: { fsImpl: {}, procFs: {} } };
  assert.equal(sezione.validaRichiesta(extraTop), 'request');

  // Tupla non leader (pid != pgid o pgid != sid) -> refused sia in validaRichiesta che in eseguiSezione.
  for (const badPeer of [
    { ...baseCommit.peer, pgid: 601 },
    { ...baseCommit.peer, sid: 601 },
    { ...baseCommit.peer, pgid: 601, sid: 601 },
  ]) {
    const nonLeader = { ...baseReq, commit: { ...baseCommit, peer: badPeer } };
    assert.equal(sezione.validaRichiesta(nonLeader), 'peer');
    const es = sezione.eseguiSezione(nonLeader);
    assert.equal(es.outcome, 'refused');
    assert.equal(es.code, 'peer');
  }

  // kind !== 'lease' rifiutato anche se leaseSha256/dev/ino coincidono con il file su disco.
  fs.writeFileSync(fx.leasePath, JSON.stringify({
    v: 1, kind: 'own', root: fx.serverRoot,
    ownerInstanceId: OWNER, cellId: CELL_ID, launchId: LAUNCH_ID,
  }), { mode: 0o600 });
  const badKindSt = fs.lstatSync(fx.leasePath);
  const badKindReq = {
    ...baseReq,
    commit: {
      ...baseCommit,
      leaseSha256: sha(fs.readFileSync(fx.leasePath)),
      leaseDev: badKindSt.dev,
      leaseIno: badKindSt.ino,
    },
  };
  const badKindRes = sezione.eseguiSezione(badKindReq);
  assert.equal(badKindRes.outcome, 'aborted');
  assert.equal(badKindRes.code, 'LEASE');

  // Prova che main() non passa mai deps:
  // 1) invocazione reale di vl-claim-section.js via stdin con deps nel frame top-level o in commit -> refused.
  const sectionPath = path.join(__dirname, '..', 'lib', 'fleet', 'vl-claim-section.js');
  for (const frame of [extraTop, extraCommit]) {
    const r = spawnSync(process.execPath, [sectionPath], {
      input: `${JSON.stringify(frame)}\n`,
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(r.status, 0);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, false);
    assert.equal(parsed.outcome, 'refused');
  }
  // 2) verifica su sorgente di main(): eseguiSezione viene invocata con un solo argomento (mai deps).
  const src = fs.readFileSync(sectionPath, 'utf8');
  const mMain = /async function main\(\)\s*\{[\s\S]*?\n\}/.exec(src);
  assert.ok(mMain, 'funzione main presente in vl-claim-section.js');
  const calls = mMain[0].match(/eseguiSezione\([^)]*\)/g) || [];
  assert.deepEqual(calls, ['eseguiSezione(letto.dato)'], 'main() non passa mai deps a eseguiSezione');
  // 3) sotto flock reale, un frame inspect con campo top-level deps avvelenato viene eseguito con fs reale (deps ignorato).
  const pin = vlRoots.preparaPin(fx.home, vlRoots.MANIFEST);
  if (pin && pin.ok) {
    assert.ok(vlRoots.preparaLock(fx.claimLockPath));
    const inspectPoison = {
      v: 1, op: 'inspect', requestId: 'fedcba9876543210',
      root: fx.serverRoot, ownerInstanceId: OWNER, cellId: CELL_ID,
      claimsDir: vlRoots.dirClaim(fx.home), lockPath: fx.claimLockPath,
      sectionBudgetMs: 4000,
      deps: { fsImpl: 'poison', procFs: 'poison' },
    };
    const rReal = spawnSync(pin.flock, ['-F', '-x', '-w', '2', '-E', String(sezione.CONFLICT_CODE), '--', fx.claimLockPath, pin.node, pin.helper], {
      input: `${JSON.stringify(inspectPoison)}\n`,
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(rReal.status, 0);
    const out = JSON.parse(rReal.stdout.trim());
    assert.equal(out.ok, true);
    assert.equal(out.outcome, 'inspected');
  }
});

test('18) socket sostituito durante il probe -> ignoto zero rename; socket perso solo sulla seconda lettura nel figlio dopo flock+peer -> SOCKET_CHANGED', async (t) => {
  const osservata = identita({ pid: 600, startTicks: '2000' });

  // (18a) Socket replaced BETWEEN pre-probe lstat and end of probe, while peer is alive and holds FLOCK WRITE.
  {
    const fx = await creaMondo(t);
    const { record, foto } = host.leggiContestoConFoto(fx.stateDir);
    const primaBytes = fs.readFileSync(fx.ctxPath);
    const inoPrima = fs.lstatSync(fx.sockPath).ino;
    let commitInvocato = false;
    const procFs = procFsUnificato({
      pid: 600, lockStat: fx.lockStat,
      fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
      statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
    });
    const spawnCheScambiaSocket = () => {
      const p = new EventEmitter();
      p.stdout = new EventEmitter();
      p.stderr = new EventEmitter();
      p.kill = () => { queueMicrotask(() => p.emit('close', null)); return true; };
      p.unref = () => {};
      queueMicrotask(async () => {
        p.emit('spawn');
        fs.unlinkSync(fx.sockPath);
        const srv2 = net.createServer();
        await new Promise((resolve, reject) => {
          srv2.once('error', reject);
          srv2.listen(fx.sockPath, resolve);
        });
        fs.chmodSync(fx.sockPath, 0o600);
        t.after(() => new Promise((r) => srv2.close(() => r())));
        assert.notEqual(fs.lstatSync(fx.sockPath).ino, inoPrima, 'inode socket effettivamente sostituito durante il probe');
        p.stdout.emit('data', Buffer.from(JSON.stringify(statoLive(osservata, fx.serverRoot)), 'utf8'));
        p.emit('close', 0);
      });
      return p;
    };
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record, recordFoto: foto, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
      spawnImpl: spawnCheScambiaSocket,
      osservaPeer: () => osservata,
      osservaKernel: osservatoreDefault(500, osservata),
      provaAssenzaPid: () => 'absent',
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
      reattestCommitImpl: async () => { commitInvocato = true; return { ok: true, outcome: 'committed' }; },
    });
    assert.equal(quali.isolamento, 'ignoto', 'socket sostituito durante il probe -> ignoto');
    assert.equal(quali.reattestRefused, 'appartenenza:sockPreProbe');
    assert.equal(commitInvocato, false, 'nessun tentativo di commit dopo scambio socket nel probe');
    assert.deepEqual(fs.readFileSync(fx.ctxPath), primaBytes, 'nessun rename');
  }

  // (18b) Fails EXCLUSIVELY on the SECOND socket read inside the child, AFTER flock and peer checks pass.
  {
    const fx = await creaMondo(t);
    const { record, foto } = host.leggiContestoConFoto(fx.stateDir);
    const primaBytes = fs.readFileSync(fx.ctxPath);
    let sockReadsInChild = 0;
    let lockCheckedInChild = false;
    let peerReadsInChild = 0;
    let renameChiamato = false;
    let esitoSezione = null;
    const baseProcFs = procFsUnificato({
      pid: 600, lockStat: fx.lockStat,
      fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
      statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
    });
    const procFsChild = {
      ...baseProcFs,
      readFileSync: (p, enc) => {
        if (p.includes('/fdinfo/')) lockCheckedInChild = true;
        if (p === '/proc/600/stat') {
          peerReadsInChild += 1;
          // On the 2nd /proc/600/stat read (end of verificaPeerVivoKernel), remove control.sock
          // so the 1st socket check, flock check, and peer check all PASS and ONLY the 2nd socket read fails.
          if (peerReadsInChild === 2 && fs.existsSync(fx.sockPath)) fs.unlinkSync(fx.sockPath);
        }
        return baseProcFs.readFileSync(p, enc);
      },
    };
    const fsChildSpy = {
      ...fs,
      lstatSync: (p) => {
        if (p === fx.sockPath) sockReadsInChild += 1;
        return fs.lstatSync(p);
      },
      renameSync: (a, b) => {
        if (b === fx.ctxPath) renameChiamato = true;
        return fs.renameSync(a, b);
      },
    };
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record, recordFoto: foto, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
      nowMs: () => FIXED_NOW,
      spawnImpl: () => proc(statoLive(osservata, fx.serverRoot)),
      osservaPeer: () => osservata,
      osservaKernel: osservatoreDefault(500, osservata),
      provaAssenzaPid: () => 'absent',
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: baseProcFs }),
      reattestCommitImpl: commitViaSezione({
        procFs: procFsChild,
        fsImpl: fsChildSpy,
        onEsito: (e) => { esitoSezione = e; },
      }),
    });
    assert.equal(quali.isolamento, 'ignoto');
    assert.equal(lockCheckedInChild, true, 'verifica FLOCK eseguita prima del fallimento');
    assert.equal(peerReadsInChild, 2, 'verifica peer completata prima della seconda lettura socket');
    assert.equal(sockReadsInChild, 2, 'fallito esclusivamente sulla seconda lettura del socket nel figlio');
    assert.equal(esitoSezione && esitoSezione.outcome, 'aborted');
    assert.equal(esitoSezione && esitoSezione.code, 'SOCKET_CHANGED');
    assert.equal(quali.reattestRefused, 'commit:SOCKET_CHANGED');
    assert.equal(renameChiamato, false, 'nessun rename');
    assert.deepEqual(fs.readFileSync(fx.ctxPath), primaBytes);
  }
});

test('19) provaAppartenenzaCella senza sockPreProbe (undefined/null) -> false, e socket assente prima del probe -> ignoto zero commit', async (t) => {
  const osservata = identita({ pid: 600, startTicks: '2000' });
  const fx = await creaMondo(t);
  const procFs = procFsUnificato({
    pid: 600, lockStat: fx.lockStat,
    fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
    statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
  });
  const baseArgs = {
    stateDir: fx.stateDir, record: fx.record, stato: statoLive(osservata, fx.serverRoot),
    osservata, home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID,
    osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
    osservaKernel: osservatoreDefault(500, osservata),
  };
  assert.equal(host.provaAppartenenzaCella(baseArgs), false, 'sockPreProbe undefined -> false');
  assert.equal(host.provaAppartenenzaCella({ ...baseArgs, sockPreProbe: null }), false, 'sockPreProbe null -> false');

  // Socket absent before the probe, created only during the probe -> ignoto, zero commit.
  const fxNoPre = await creaMondo(t, { conSocket: false });
  const primaBytes = fs.readFileSync(fxNoPre.ctxPath);
  const procFs2 = procFsUnificato({
    pid: 600, lockStat: fxNoPre.lockStat,
    fdinfo: formatFdinfoLock(600, fxNoPre.lockStat, 'WRITE'),
    statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
  });
  let commitInvocato = false;
  const spawnCheCreaSocket = () => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { queueMicrotask(() => p.emit('close', null)); return true; };
    p.unref = () => {};
    queueMicrotask(async () => {
      p.emit('spawn');
      const srv = net.createServer();
      await new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(fxNoPre.sockPath, resolve);
      });
      fs.chmodSync(fxNoPre.sockPath, 0o600);
      t.after(() => new Promise((r) => srv.close(() => r())));
      p.stdout.emit('data', Buffer.from(JSON.stringify(statoLive(osservata, fxNoPre.serverRoot)), 'utf8'));
      p.emit('close', 0);
    });
    return p;
  };
  const quali = await host.qualificaIsolamentoHost({
    stateDir: fxNoPre.stateDir, record: fxNoPre.record, bin: fxNoPre.bin, instanceId: OWNER,
    home: fxNoPre.home, ownerInstanceId: OWNER, cellId: CELL_ID, budgetMs: 10000, monoNow: () => 10000,
    spawnImpl: spawnCheCreaSocket,
    osservaPeer: () => osservata,
    osservaKernel: osservatoreDefault(500, osservata),
    provaAssenzaPid: () => 'absent',
    identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
    identitaCoordinatore: () => COORD,
    osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs2 }),
    reattestCommitImpl: async () => { commitInvocato = true; return { ok: true, outcome: 'committed' }; },
  });
  assert.equal(quali.isolamento, 'ignoto');
  assert.equal(commitInvocato, false);
  assert.deepEqual(fs.readFileSync(fxNoPre.ctxPath), primaBytes);
});

test('20) probe status del down passa --profile se presente (profiloDaArgv) e resta invariato senza profilo', async (t) => {
  const osservata = identita({ pid: 600, startTicks: '2000' });

  // (20a) Con profilo ricavato da argv (`-p work`): qualificaIsolamentoHost passa `--profile work`
  // allo status e ottiene `peer_identity: verified`; senza `--profile` lo stesso host simulato
  // risponde `unverified` (come VL reale su ProfileMismatch).
  {
    const fx = await creaMondo(t);
    const { record, foto } = host.leggiContestoConFoto(fx.stateDir);
    const procFs = procFsUnificato({
      pid: 600, lockStat: fx.lockStat,
      fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
      statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
    });
    const statusArgs = [];
    const spawnConProfilo = (_bin, args) => {
      statusArgs.push(args.slice());
      const iP = args.indexOf('--profile');
      const okProf = iP >= 0 && args[iP + 1] === 'work';
      return proc(okProf
        ? statoLive(osservata, fx.serverRoot)
        : statoLive(osservata, fx.serverRoot, { peer_identity: { schema_version: 1, state: 'unverified' } }));
    };
    const profilo = host.profiloDaArgv(['-p', 'work']);
    assert.equal(profilo, 'work');
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record, recordFoto: foto, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, profile: profilo,
      budgetMs: 10000, monoNow: () => 10000, nowMs: () => FIXED_NOW,
      spawnImpl: spawnConProfilo,
      osservaPeer: () => osservata,
      osservaKernel: osservatoreDefault(500, osservata),
      provaAssenzaPid: () => 'absent',
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
      reattestCommitImpl: commitViaSezione({ procFs }),
    });
    assert.deepEqual(statusArgs[0], ['host', 'status', '--json', '--server-root', fx.serverRoot, '--profile', 'work']);
    assert.equal(quali.isolamento, 'isolato');
    assert.equal(quali.reattested, true);

    // Post-ack status probe in fermaHost riceve a sua volta `--profile work`.
    const ackArgs = [];
    const altroPeer = identita({ pid: 700, startTicks: '3000' });
    const esitoStop = await host.fermaHost({
      record: quali.record, bin: fx.bin, budgetMs: 10000, monoNow: () => 10000,
      isolamento: quali.isolamento, probeIniziale: quali.probe,
      profile: profilo, requireInternalStop: true,
      spawnImpl: (_bin, args) => {
        if (args[0] === 'internal' && args[1] === 'host-stop') return proc({ ok: true, reason: 'shutdown_ack' });
        ackArgs.push(args.slice());
        const iP = args.indexOf('--profile');
        const okProf = iP >= 0 && args[iP + 1] === 'work';
        return proc(okProf
          ? statoLive(altroPeer, fx.serverRoot)
          : statoLive(altroPeer, fx.serverRoot, { peer_identity: { schema_version: 1, state: 'unverified' } }));
      },
      attesaImpl: async () => {},
    });
    assert.deepEqual(ackArgs[0], ['host', 'status', '--json', '--server-root', fx.serverRoot, '--profile', 'work']);
    assert.equal(esitoStop.code, 'HOST_PEER_MISMATCH');
  }

  // (20b) Senza profilo nell'argv: nessun `--profile` passato allo status (comportamento invariato).
  {
    const fx = await creaMondo(t);
    const { record, foto } = host.leggiContestoConFoto(fx.stateDir);
    const procFs = procFsUnificato({
      pid: 600, lockStat: fx.lockStat,
      fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
      statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
    });
    const statusArgs = [];
    const profilo = host.profiloDaArgv(['--json']);
    assert.equal(profilo, null);
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record, recordFoto: foto, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, profile: profilo,
      budgetMs: 10000, monoNow: () => 10000, nowMs: () => FIXED_NOW,
      spawnImpl: (_bin, args) => { statusArgs.push(args.slice()); return proc(statoLive(osservata, fx.serverRoot)); },
      osservaPeer: () => osservata,
      osservaKernel: osservatoreDefault(500, osservata),
      provaAssenzaPid: () => 'absent',
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
      reattestCommitImpl: commitViaSezione({ procFs }),
    });
    assert.deepEqual(statusArgs[0], ['host', 'status', '--json', '--server-root', fx.serverRoot]);
    assert.equal(quali.isolamento, 'isolato');
    assert.equal(quali.reattested, true);
  }
});

test('21) schema launchProfile, priorita sul ripiego, malformato -> ignoto e vocabolario chiuso reattestRefused', async (t) => {
  const osservata = identita({ pid: 600, startTicks: '2000' });

  // (21a) Validazione schema chiuso di launchProfile (valido, null, assente storico, malformato).
  {
    const fx = await creaMondo(t);
    const base = host.leggiContesto(fx.stateDir);
    assert.equal(base.launchProfile, undefined, 'contesto storico senza launchProfile accettato');
    host.scriviContesto(fx.stateDir, { ...base, launchProfile: 'work' });
    assert.equal(host.leggiContesto(fx.stateDir).launchProfile, 'work');
    host.scriviContesto(fx.stateDir, { ...base, launchProfile: null });
    assert.equal(host.leggiContesto(fx.stateDir).launchProfile, null);
    for (const bad of ['', '../bad', 'a b', 123, '-lead']) {
      host.scriviContesto(fx.stateDir, { ...base, launchProfile: bad });
      const err = host.leggiContesto(fx.stateDir);
      assert.equal(err.errore, 'profilo', `malformato rifiutato: ${JSON.stringify(bad)}`);
      assert.equal(err.launchId, base.launchId);
    }
  }

  // (21b) record.launchProfile batte sempre il ripiego `profile` (sia stringa sia null) e resta dopo riattestazione.
  {
    const fx = await creaMondo(t);
    const base = host.leggiContesto(fx.stateDir);
    host.scriviContesto(fx.stateDir, { ...base, launchProfile: 'work' });
    const { record, foto } = host.leggiContestoConFoto(fx.stateDir);
    const procFs = procFsUnificato({
      pid: 600, lockStat: fx.lockStat,
      fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
      statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
    });
    const statusArgs = [];
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record, recordFoto: foto, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, profile: 'other',
      budgetMs: 10000, monoNow: () => 10000, nowMs: () => FIXED_NOW,
      spawnImpl: (_bin, args) => { statusArgs.push(args.slice()); return proc(statoLive(osservata, fx.serverRoot)); },
      osservaPeer: () => osservata,
      osservaKernel: osservatoreDefault(500, osservata),
      provaAssenzaPid: () => 'absent',
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
      reattestCommitImpl: commitViaSezione({ procFs }),
    });
    assert.deepEqual(statusArgs[0], ['host', 'status', '--json', '--server-root', fx.serverRoot, '--profile', 'work']);
    assert.equal(quali.isolamento, 'isolato');
    assert.equal(quali.record.launchProfile, 'work');
    assert.equal(host.leggiContesto(fx.stateDir).launchProfile, 'work');

    const ackArgs = [];
    const esitoStop = await host.fermaHost({
      record: quali.record, bin: fx.bin, budgetMs: 10000, monoNow: () => 10000,
      isolamento: quali.isolamento, probeIniziale: quali.probe,
      profile: 'other', requireInternalStop: true,
      spawnImpl: (_bin, args) => {
        if (args[0] === 'internal' && args[1] === 'host-stop') return proc({ ok: true, reason: 'shutdown_ack' });
        ackArgs.push(args.slice());
        return proc(statoLive(identita({ pid: 700, startTicks: '3000' }), fx.serverRoot));
      },
      attesaImpl: async () => {},
    });
    assert.deepEqual(ackArgs[0], ['host', 'status', '--json', '--server-root', fx.serverRoot, '--profile', 'work']);
    assert.equal(esitoStop.code, 'HOST_PEER_MISMATCH');

    // launchProfile: null ignora il ripiego `profile: 'other'` (nessun --profile).
    const nullArgs = [];
    await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record: { ...base, launchProfile: null }, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID, profile: 'other',
      budgetMs: 10000, monoNow: () => 10000,
      spawnImpl: (_bin, args) => { nullArgs.push(args.slice()); return proc({ state: 'none' }); },
    });
    assert.deepEqual(nullArgs[0], ['host', 'status', '--json', '--server-root', fx.serverRoot]);
  }

  // (21c) record.launchProfile malformato in memoria -> isolamento ignoto, zero spawn, zero commit.
  {
    const fx = await creaMondo(t);
    const badRec = { ...fx.record, launchProfile: '../bad' };
    let spawns = 0;
    const quali = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record: badRec, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID,
      budgetMs: 10000, monoNow: () => 10000,
      spawnImpl: () => { spawns += 1; return proc(statoLive(osservata, fx.serverRoot)); },
    });
    assert.equal(quali.isolamento, 'ignoto');
    assert.equal(quali.motivo, 'profilo');
    assert.equal(spawns, 0);
    const stop = await host.fermaHost({
      record: badRec, bin: fx.bin, budgetMs: 10000, monoNow: () => 10000,
      isolamento: 'isolato',
      spawnImpl: () => { spawns += 1; return proc({ state: 'none' }); },
    });
    assert.equal(stop.code, 'IDENTITY_UNKNOWN');
    assert.equal(stop.spawned, 0);
    assert.equal(spawns, 0);
  }

  // (21d) vocabolario chiuso su reattestRefused — codici inattesi normalizzati a <fase>:other.
  {
    const fx = await creaMondo(t);
    const { record, foto } = host.leggiContestoConFoto(fx.stateDir);
    const procFs = procFsUnificato({
      pid: 600, lockStat: fx.lockStat,
      fdinfo: formatFdinfoLock(600, fx.lockStat, 'WRITE'),
      statByPid: { 600: { stat: statLine(600, 2000), uid: UID, nsIno: Number(NS) } },
    });
    const qMorte = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record, recordFoto: foto, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID,
      budgetMs: 10000, monoNow: () => 10000,
      spawnImpl: () => proc(statoLive(osservata, fx.serverRoot)),
      osservaPeer: () => osservata,
      osservaKernel: () => ({ state: 'unverifiable', reason: 'secret:/home/user/x' }),
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
    });
    assert.equal(qMorte.isolamento, 'ignoto');
    assert.equal(qMorte.reattestRefused, 'morte:other');

    const qCommit = await host.qualificaIsolamentoHost({
      stateDir: fx.stateDir, record, recordFoto: foto, bin: fx.bin, instanceId: OWNER,
      home: fx.home, ownerInstanceId: OWNER, cellId: CELL_ID,
      budgetMs: 10000, monoNow: () => 10000, nowMs: () => FIXED_NOW,
      spawnImpl: () => proc(statoLive(osservata, fx.serverRoot)),
      osservaPeer: () => osservata,
      osservaKernel: osservatoreDefault(500, osservata),
      provaAssenzaPid: () => 'absent',
      identitaNodo: () => ({ bootId: BOOT, pidNamespaceInode: NS }),
      identitaCoordinatore: () => COORD,
      osservaLock: (o) => host.osservaLockKernel({ ...o, fsImpl: procFs }),
      reattestCommitImpl: async () => ({ ok: false, outcome: 'aborted', code: 'UNEXPECTED_LEAK_42' }),
    });
    assert.equal(qCommit.isolamento, 'ignoto');
    assert.equal(qCommit.reattestRefused, 'commit:other');
    assert.equal(host.motivoRiattestRifiutata('fase-ignota', 'x'), 'other:other');
  }
});

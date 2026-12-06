'use strict';
// lib/fleet/fleet-doctor-legacy-launches.js — assisted recovery for legacy
// 0.9.83/0.9.84 launch records whose supervisor/node identity cannot be proven
// (v1 with null panePid/paneStarttime and v2 without qualified identity/boot
// fields) plus orphaned writer/takeover locks.
//
// Runs outside the daemon (no in-memory canaliControllo or leaseManager): every
// decision comes from on-disk files and real process/tmux probes. Any live or
// indeterminate daemon, writer lock, takeover mutex, persisted lease or tmux
// session blocks quarantine (fail-closed). Quarantine is strictly reversible
// (rename into a newly created launch-targets-quarantine-<ts>/ directory with
// a durable manifest + sha256, never delete) and restores moved files on error.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const writerLock = require('./launch-writer-lock.js');
const processIdentity = require('./process-identity.js');
const { leaseStateDir, cellStateFile } = require('./cell-lease-server.js');
const { esitoAssenzaSessione } = require('./runtime.js');
const pidfile = require('../cli/pidfile.js');

const DIR = 'launch-targets';
const DIR_QUARANTENA = 'launch-targets-quarantine';
const MOTIVO = 'legacy-null-identity';
const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RE_PID_NS_NUM = /^[0-9]{1,20}$/;
const FASI_V2_SENZA_ID = new Set(['prepared', 'creating', 'aborted']);
const FASI_V2_TUTTE = new Set(['prepared', 'creating', 'created', 'attested', 'aborted']);
const PIATTAFORME_UNIT = Object.freeze({
  linux: 'ticks',
  android: 'ticks',
  darwin: 'epoch-sec',
});

function sha256File(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

function sessioneValida(sessione) {
  return typeof sessione === 'string' && sessione.length > 0
    && !sessione.includes('/') && !sessione.includes('\\')
    && !sessione.includes('\0') && sessione !== '.' && sessione !== '..';
}

function percorsoDentro(baseReale, candidatoReale) {
  return candidatoReale === baseReale || candidatoReale.startsWith(`${baseReale}${path.sep}`);
}

function verificaDirSicura(dirPath, baseReale = null) {
  let st;
  try {
    st = fs.lstatSync(dirPath);
  } catch (e) {
    return { ok: false, motivo: e && e.code === 'ENOENT' ? 'assente' : 'illeggibile' };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, motivo: st.isSymbolicLink() ? 'symlink' : 'non-directory' };
  }
  let reale;
  try {
    reale = fs.realpathSync(dirPath);
  } catch (_) {
    return { ok: false, motivo: 'illeggibile' };
  }
  if (baseReale !== null && !percorsoDentro(baseReale, reale)) {
    return { ok: false, motivo: 'fuori-radice' };
  }
  return { ok: true, reale };
}

function verificaFileRegolareInDir(filePath, dirReale) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (e) {
    return { ok: false, motivo: e && e.code === 'ENOENT' ? 'assente' : 'illeggibile' };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, motivo: st.isSymbolicLink() ? 'symlink' : 'non-file' };
  }
  let reale;
  try {
    reale = fs.realpathSync(filePath);
  } catch (_) {
    return { ok: false, motivo: 'illeggibile' };
  }
  if (path.dirname(reale) !== dirReale) {
    return { ok: false, motivo: 'fuori-radice' };
  }
  return { ok: true, reale };
}

function leggiRecordLegacy(dir, dirReale, nome) {
  const file = path.join(dir, nome);
  const check = verificaFileRegolareInDir(file, dirReale);
  if (!check.ok) return { stato: 'illeggibile', file, motivo: check.motivo };
  try {
    const dato = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!dato || typeof dato !== 'object' || Array.isArray(dato)) return { stato: 'illeggibile', file };
    return { stato: 'presente', file, dato };
  } catch (_) {
    return { stato: 'illeggibile', file };
  }
}

function haIdentityV1Valida(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (raw.v !== 1) return false;
  if (typeof raw.platform !== 'string' || !Object.prototype.hasOwnProperty.call(PIATTAFORME_UNIT, raw.platform)) {
    return false;
  }
  return raw.unit === PIATTAFORME_UNIT[raw.platform];
}

function haIdentitaNodoValida(dato) {
  const bootOk = typeof dato.bootId === 'string' && RE_UUID.test(dato.bootId);
  // The pid namespace of the node is an inode, or the Darwin marker; a record
  // may also carry the Android marker when its own identity says android. The
  // platform that admits it is the one the record declares, so the marker is
  // an admitted form on any node that reads the file, like the Darwin marker:
  // a shape, not a proof that the record speaks of this node.
  const pidNsOk = typeof dato.pidNs === 'string' && (
    RE_PID_NS_NUM.test(dato.pidNs)
    || dato.pidNs === processIdentity.PID_NS_DARWIN
    || (dato.identity && dato.identity.platform === 'android'
        && dato.pidNs === processIdentity.PID_NS_ANDROID_NO_PIDNS)
  );
  return bootOk && pidNsOk;
}

// Legacy 0.9.83/0.9.84 relic:
// - v1 record missing valid panePid or paneStarttime;
// - v2 record without a qualified v1 identity object whose node/supervisor
//   identity is null/unprovable (exactly how 0.9.83/0.9.84 wrote Darwin
//   records: bootId=null, pidNs=null, paneStarttime/holdStarttime missing).
// Valid Linux v1/v2 records and 0.9.85 v2 records with identity/boot/starttime
// are never proposed.
function eRelittoLegacy(dato) {
  if (!dato || typeof dato !== 'object' || Array.isArray(dato)) return false;
  if (dato.version === undefined || dato.version === 1) {
    const pidOk = Number.isSafeInteger(dato.panePid) && dato.panePid > 0;
    const stOk = Number.isFinite(dato.paneStarttime);
    return !pidOk || !stOk;
  }
  if (dato.version === 2) {
    if (!FASI_V2_TUTTE.has(dato.phase)) return false;
    if (haIdentityV1Valida(dato.identity)) return false;
    const nodoOk = haIdentitaNodoValida(dato);
    if (nodoOk) return false;
    if (dato.phase === 'attested') {
      const pidOk = Number.isSafeInteger(dato.panePid) && dato.panePid > 0;
      const stOk = Number.isFinite(dato.paneStarttime);
      return !pidOk || !stOk;
    }
    if (dato.phase === 'created') {
      return !Number.isFinite(dato.holdStarttime) && !Number.isFinite(dato.serverStarttime);
    }
    return FASI_V2_SENZA_ID.has(dato.phase);
  }
  return false;
}

function leggiLock(file, opts) {
  let c;
  try {
    c = writerLock.leggi(file);
  } catch (_) {
    return { stato: 'illeggibile' };
  }
  if (c.stato !== 'presente') return { stato: c.stato };
  let vivo = null;
  try {
    const res = writerLock.proprietarioVivo(c.dato, opts && opts.lockOpts);
    vivo = typeof res === 'boolean' ? res : null;
  } catch (_) {
    vivo = null;
  }
  return { stato: 'presente', pid: c.dato.pid || null, vivo };
}

function leggiDemone(opts) {
  const impl = opts && typeof opts.leggiDemone === 'function' ? opts.leggiDemone : null;
  if (impl) return impl();
  try {
    const home = (opts && opts.home) || (opts && opts.config && opts.config.home) || os.homedir();
    const file = (opts && opts.pidfile) || pidfile.defaultPidfilePath(home);
    const platform = (opts && opts.procOpts && opts.procOpts.platform !== undefined)
      ? opts.procOpts.platform
      : (opts && opts.platform !== undefined ? opts.platform : process.platform);
    const identityOpts = { ...(opts && opts.procOpts ? opts.procOpts : {}), platform };
    const inspOpts = {
      ...(opts && opts.pidfileOpts ? opts.pidfileOpts : {}),
      identityOpts,
    };
    if ((platform === 'linux' || platform === 'android')
      && typeof inspOpts.readProcessStartImpl !== 'function'
      && typeof inspOpts.readProcessStartV2Impl !== 'function'
      && typeof inspOpts.readProcStatImpl !== 'function') {
      inspOpts.readProcessStartImpl = (pid) => {
        const r = processIdentity.leggiIdentitaProc(pid, identityOpts);
        return r && r.esito === 'presente' && Number.isSafeInteger(r.nascita)
          ? `linux:${r.nascita}` : null;
      };
      inspOpts.readProcessStartV2Impl = (pid) => {
        const r = processIdentity.leggiIdentitaProc(pid, identityOpts);
        return r && r.esito === 'presente' && Number.isSafeInteger(r.nascita)
          ? { v: 1, platform, value: r.nascita } : null;
      };
    }
    const ispezione = pidfile.inspectPidfile(file, inspOpts);
    if (ispezione.state === 'absent') return { stato: 'assente' };
    if (ispezione.state === 'stale') {
      return { stato: 'assente', pid: ispezione.meta ? ispezione.meta.pid : null, motivo: ispezione.proof || 'stale' };
    }
    if (ispezione.state === 'alive') {
      return { stato: 'presente', pid: ispezione.meta ? ispezione.meta.pid : null, vivo: true };
    }
    return {
      stato: 'ignoto',
      pid: ispezione.meta ? ispezione.meta.pid : null,
      motivo: ispezione.reason || ispezione.state,
    };
  } catch (_) {
    return { stato: 'ignoto' };
  }
}

function costruisciCfgLease(opts) {
  const base = (opts && opts.leaseCfg && typeof opts.leaseCfg === 'object')
    ? opts.leaseCfg
    : ((opts && opts.config && typeof opts.config === 'object') ? opts.config : {});
  return {
    ...base,
    ...(opts && opts.home ? { home: opts.home } : {}),
    ...(opts && opts.launchRuntimeDir ? { launchRuntimeDir: opts.launchRuntimeDir } : {}),
    ...(opts && opts.leaseStateDir ? { leaseStateDir: opts.leaseStateDir } : {}),
  };
}

function leggiSingoloFileLease(file, ora) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if (e && e.code === 'ENOENT') return { stato: 'assente' };
    return { stato: 'ignoto' };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { stato: 'ignoto' };
  let dato;
  try {
    dato = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return { stato: 'ignoto' };
  }
  if (!dato || typeof dato !== 'object' || Array.isArray(dato) || !Number.isFinite(dato.graceDeadline)) {
    return { stato: 'ignoto' };
  }
  return { stato: 'presente', vivo: dato.graceDeadline > ora, graceDeadline: dato.graceDeadline };
}

function scansionaDirLease(dirLease, ora) {
  const dirCheck = verificaDirSicura(dirLease);
  if (!dirCheck.ok) {
    return dirCheck.motivo === 'assente' ? { stato: 'assente' } : { stato: 'ignoto' };
  }
  let voci;
  try {
    voci = fs.readdirSync(dirLease);
  } catch (_) {
    return { stato: 'ignoto' };
  }
  let trovato = false;
  let maxDeadline = -Infinity;
  for (const nome of voci) {
    if (!nome.endsWith('.json')) continue;
    const r = leggiSingoloFileLease(path.join(dirLease, nome), ora);
    if (r.stato === 'ignoto') return { stato: 'ignoto', file: nome };
    if (r.stato === 'presente') {
      trovato = true;
      if (r.graceDeadline > maxDeadline) maxDeadline = r.graceDeadline;
      if (r.vivo === true) return { stato: 'presente', vivo: true, graceDeadline: r.graceDeadline, file: nome };
    }
  }
  return trovato ? { stato: 'presente', vivo: false, graceDeadline: maxDeadline } : { stato: 'assente' };
}

function leggiLeasePerCandidato(cfgLease, cellId, sessione, opts) {
  const ora = (opts && typeof opts.ora === 'function') ? opts.ora() : Date.now();
  const dirLease = leaseStateDir(cfgLease);
  const dirCheck = verificaDirSicura(dirLease);
  if (!dirCheck.ok) {
    return dirCheck.motivo === 'assente' ? { stato: 'assente' } : { stato: 'ignoto' };
  }
  if (typeof cellId === 'string' && cellId.length > 0) {
    const file = cellStateFile(cfgLease, cellId);
    return leggiSingoloFileLease(file, ora);
  }
  // Legacy v1 record has no cellId: check the session filename first, and also
  // guard against any active or unreadable lease in the shared lease dir.
  const diretto = leggiSingoloFileLease(cellStateFile(cfgLease, sessione), ora);
  if (diretto.stato === 'ignoto' || (diretto.stato === 'presente' && diretto.vivo === true)) {
    return diretto;
  }
  const globale = scansionaDirLease(dirLease, ora);
  if (globale.stato === 'ignoto' || (globale.stato === 'presente' && globale.vivo === true)) {
    return globale;
  }
  return diretto.stato === 'presente' ? diretto : globale;
}

async function sondaTmux(record, opts) {
  const impl = opts && typeof opts.tmuxHasSession === 'function' ? opts.tmuxHasSession : null;
  const socket = typeof record.tmuxSocket === 'string' ? record.tmuxSocket : '';
  const hasId = typeof record.sessionId === 'string' && record.sessionId.length > 0;
  let target = '';
  if (hasId) {
    target = record.sessionId;
  } else if (record.versione === 2 && FASI_V2_SENZA_ID.has(record.phase) && sessioneValida(record.sessione)) {
    target = `=${record.sessione}`;
  } else {
    // Missing sessionId on v1 or materialized v2 record: never assume absent.
    return 'ignoto';
  }
  try {
    const r = impl
      ? await impl(socket, target)
      : await hasSessionReale(socket, target, opts);
    return r === 'presente' || r === 'assente' || r === 'ignoto' ? r : 'ignoto';
  } catch (_) {
    return 'ignoto';
  }
}

function hasSessionReale(socket, target, opts) {
  if (typeof target !== 'string' || target.length === 0) {
    return Promise.resolve('ignoto');
  }
  return new Promise((resolve) => {
    const { execFile } = require('node:child_process');
    const bin = (opts && opts.tmuxBin) || 'tmux';
    const args = socket ? ['-S', socket, 'has-session', '-t', target] : ['has-session', '-t', target];
    execFile(bin, args, { timeout: 3000, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (!err) return resolve('presente');
      const code = typeof err.code === 'number' ? err.code : null;
      if (esitoAssenzaSessione({ err, code, stdout: stdout || '', stderr: stderr || '' })) {
        return resolve('assente');
      }
      resolve('ignoto');
    });
  });
}

function bloccoDi(stato) {
  if (!stato) return null;
  const lock = stato.lock;
  if (lock.stato === 'presente' && lock.vivo !== false) {
    return { motivo: lock.vivo === true ? 'writer-vivo' : 'writer-ignoto', pid: lock.pid };
  }
  if (lock.stato === 'illeggibile') return { motivo: 'writer-illeggibile' };
  const mx = stato.takeover;
  if (mx.stato === 'presente' && mx.vivo !== false) {
    return { motivo: mx.vivo === true ? 'takeover-vivo' : 'takeover-ignoto', pid: mx.pid };
  }
  if (mx.stato === 'illeggibile') return { motivo: 'takeover-illeggibile' };
  const d = stato.demone;
  if (d.stato !== 'assente') return { motivo: 'demone-attivo-o-ignoto', pid: d.pid || null };
  for (const c of stato.candidati) {
    if (c.prove.tmux === 'presente') return { motivo: 'canale-presente', sessione: c.sessione };
    if (c.prove.tmux === 'ignoto') return { motivo: 'canale-ignoto', sessione: c.sessione };
    if (c.prove.lease.stato === 'presente' && c.prove.lease.vivo !== false) {
      return { motivo: 'lease-vivo', sessione: c.sessione };
    }
    if (c.prove.lease.stato === 'ignoto') return { motivo: 'lease-ignoto', sessione: c.sessione };
  }
  if (stato.leaseGlobale) {
    if (stato.leaseGlobale.stato === 'presente' && stato.leaseGlobale.vivo !== false) {
      return { motivo: 'lease-vivo', file: stato.leaseGlobale.file || null };
    }
    if (stato.leaseGlobale.stato === 'ignoto') {
      return { motivo: 'lease-ignoto', file: stato.leaseGlobale.file || null };
    }
  }
  return null;
}

async function analizza(filesRoot, opts = {}) {
  const rootCheck = verificaDirSicura(filesRoot);
  if (!rootCheck.ok) {
    return { ok: false, motivo: rootCheck.motivo === 'symlink' ? 'radice-symlink' : 'radice-illeggibile' };
  }
  const dir = path.join(filesRoot, DIR);
  const dirCheck = verificaDirSicura(dir, rootCheck.reale);
  if (!dirCheck.ok) {
    if (dirCheck.motivo === 'assente') return { ok: false, motivo: 'launch-targets-assente' };
    if (dirCheck.motivo === 'symlink' || dirCheck.motivo === 'fuori-radice') {
      return { ok: false, motivo: 'launch-targets-non-sicura' };
    }
    return { ok: false, motivo: 'illeggibile' };
  }
  let nomi;
  try {
    nomi = fs.readdirSync(dir);
  } catch (e) {
    return { ok: false, motivo: e && e.code === 'ENOENT' ? 'launch-targets-assente' : 'illeggibile' };
  }
  const cfgLease = costruisciCfgLease(opts);
  const ora = (opts && typeof opts.ora === 'function') ? opts.ora() : Date.now();
  const stato = {
    filesRoot,
    rootReale: rootCheck.reale,
    dirReale: dirCheck.reale,
    candidati: [],
    lockOrfani: [],
    scartati: 0,
    illeggibili: 0,
    lock: leggiLock(path.join(dir, writerLock.NOME), opts),
    takeover: leggiLock(path.join(dir, writerLock.NOME_MUTEX), opts),
    demone: leggiDemone(opts),
    leaseGlobale: scansionaDirLease(leaseStateDir(cfgLease), ora),
  };
  if (stato.lock.stato === 'presente' && stato.lock.vivo === false) {
    stato.lockOrfani.push({
      nome: writerLock.NOME,
      file: path.join(dir, writerLock.NOME),
      pid: stato.lock.pid,
      motivo: 'writer-lock-orfano',
    });
  }
  if (stato.takeover.stato === 'presente' && stato.takeover.vivo === false) {
    stato.lockOrfani.push({
      nome: writerLock.NOME_MUTEX,
      file: path.join(dir, writerLock.NOME_MUTEX),
      pid: stato.takeover.pid,
      motivo: 'takeover-lock-orfano',
    });
  }
  for (const nome of nomi) {
    if (nome.startsWith('.') || !nome.endsWith('.json')) continue;
    const sessione = nome.slice(0, -'.json'.length);
    if (!sessioneValida(sessione)) { stato.illeggibili += 1; continue; }
    const r = leggiRecordLegacy(dir, dirCheck.reale, nome);
    if (r.stato !== 'presente') { stato.illeggibili += 1; continue; }
    if (!eRelittoLegacy(r.dato)) { stato.scartati += 1; continue; }
    const versione = r.dato.version === undefined ? 1 : r.dato.version;
    const phase = versione === 2 && typeof r.dato.phase === 'string' ? r.dato.phase : null;
    const cellId = typeof r.dato.cellId === 'string' && r.dato.cellId.length > 0 ? r.dato.cellId : null;
    const ownerInstanceId = typeof r.dato.ownerInstanceId === 'string' ? r.dato.ownerInstanceId : null;
    const sessionId = typeof r.dato.sessionId === 'string' ? r.dato.sessionId : null;
    const tmuxSocket = typeof r.dato.tmuxSocket === 'string' ? r.dato.tmuxSocket : '';
    stato.candidati.push({
      sessione,
      cellId,
      ownerInstanceId,
      phase,
      file: r.file,
      motivo: MOTIVO,
      versione,
      family: r.dato.family === 'vl' || r.dato.family === 'other' ? r.dato.family : null,
      launchId: typeof r.dato.launchId === 'string' ? r.dato.launchId : null,
      sessionId,
      paneId: typeof r.dato.paneId === 'string' ? r.dato.paneId : null,
      tmuxSocket,
      bootId: typeof r.dato.bootId === 'string' ? r.dato.bootId : null,
      pidNs: typeof r.dato.pidNs === 'string' ? r.dato.pidNs : null,
      serverPid: Number.isFinite(r.dato.serverPid) ? r.dato.serverPid : null,
      panePid: Number.isFinite(r.dato.panePid) ? r.dato.panePid : null,
      paneStarttime: Number.isFinite(r.dato.paneStarttime) ? r.dato.paneStarttime : null,
      prove: {
        tmux: await sondaTmux({
          versione,
          phase,
          sessione,
          tmuxSocket,
          sessionId: sessionId || '',
        }, opts),
        lease: leggiLeasePerCandidato(cfgLease, cellId, sessione, opts),
      },
    });
  }
  stato.blocco = bloccoDi(stato);
  return { ok: true, ...stato };
}

function scriviManifest(dirDest, voci, opts) {
  const ora = (opts && typeof opts.ora === 'function') ? opts.ora() : Date.now();
  const manifest = {
    creatoTs: ora,
    motivo: MOTIVO,
    reversibile: true,
    annulla: 'riporta ogni file al suo percorso "originale" (mv): nessun file e\' stato cancellato',
    files: voci,
  };
  const corpo = `${JSON.stringify(manifest, null, 2)}\n`;
  const tmp = path.join(dirDest, `.manifest-${crypto.randomBytes(6).toString('hex')}.tmp`);
  const file = path.join(dirDest, 'manifest.json');
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, corpo);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  const d = fs.openSync(dirDest, 'r');
  try { fs.fsyncSync(d); } finally { fs.closeSync(d); }
  return file;
}

async function quarantena(filesRoot, opts = {}) {
  if (opts.conferma !== true) return { ok: false, motivo: 'conferma-mancante' };
  const stato = await analizza(filesRoot, opts);
  if (!stato.ok) return stato;
  if (stato.blocco) return { ok: false, motivo: 'blocco', blocco: stato.blocco };
  if (stato.candidati.length === 0 && stato.lockOrfani.length === 0) {
    return { ok: false, motivo: 'nessun-relitto' };
  }
  const ora = (opts && typeof opts.ora === 'function') ? opts.ora() : Date.now();
  const dirDest = path.join(filesRoot, `${DIR_QUARANTENA}-${ora}`);
  const renameImpl = (opts && typeof opts.renameSync === 'function') ? opts.renameSync : fs.renameSync;

  // Destination must not pre-exist (prevents overwriting prior quarantines or
  // following a pre-planted symlink outside filesRoot).
  try {
    fs.lstatSync(dirDest);
    return { ok: false, motivo: 'destinazione-esistente' };
  } catch (e) {
    if (!e || e.code !== 'ENOENT') return { ok: false, motivo: 'destinazione-illeggibile' };
  }

  let destCreato = false;
  const spostati = [];
  try {
    fs.mkdirSync(dirDest, { mode: 0o700 });
    destCreato = true;
    const destCheck = verificaDirSicura(dirDest, stato.rootReale);
    if (!destCheck.ok) {
      throw new Error(`destinazione non sicura: ${destCheck.motivo}`);
    }
    const voci = [];
    const aggiungi = (file, nome) => {
      if (!sessioneValida(nome)) throw new Error(`nome non valido: ${nome}`);
      const srcCheck = verificaFileRegolareInDir(file, stato.dirReale);
      if (!srcCheck.ok) throw new Error(`sorgente non sicura (${srcCheck.motivo}): ${nome}`);
      const dest = path.join(destCheck.reale, nome);
      if (path.dirname(path.resolve(dest)) !== destCheck.reale) {
        throw new Error(`destinazione fuori quarantena: ${nome}`);
      }
      renameImpl(file, dest);
      spostati.push({ dest, file });
      voci.push({
        originale: path.relative(stato.rootReale, srcCheck.reale),
        quarantena: nome,
        sha256: sha256File(dest),
        bytes: fs.statSync(dest).size,
      });
    };
    for (const c of stato.candidati) aggiungi(c.file, `${c.sessione}.json`);
    for (const l of stato.lockOrfani) aggiungi(l.file, l.nome);
    const manifest = scriviManifest(destCheck.reale, voci, opts);
    const d = fs.openSync(stato.rootReale, 'r');
    try { fs.fsyncSync(d); } finally { fs.closeSync(d); }
    return {
      ok: true,
      motivo: MOTIVO,
      directory: destCheck.reale,
      manifest,
      spostati: voci.length,
      voci,
    };
  } catch (e) {
    let ripristinati = 0;
    for (let i = spostati.length - 1; i >= 0; i -= 1) {
      try {
        fs.renameSync(spostati[i].dest, spostati[i].file);
        ripristinati += 1;
      } catch (_) { /* reported in return value */ }
    }
    if (destCreato) {
      try { fs.rmdirSync(dirDest); } catch (_) { /* leave non-empty or foreign dir */ }
    }
    return { ok: false, motivo: 'scrittura', errore: String((e && e.message) || e), ripristinati };
  }
}

module.exports = { analizza, quarantena, MOTIVO, eRelittoLegacy, hasSessionReale };

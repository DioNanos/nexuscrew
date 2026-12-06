'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const processIdentity = require('../fleet/process-identity.js');
const pidfile = require('../cli/pidfile.js');

const PACKAGE_NAME = require('../../package.json').name;
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const LOCK_SCHEMA_VERSION = 2;
const RE_BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PIATTAFORME_UNIT = Object.freeze({
  linux: 'ticks',
  android: 'ticks',
  darwin: 'epoch-sec',
});

function parseVersion(value) {
  const m = VERSION_RE.exec(String(value || '').trim());
  if (!m) return null;
  return {
    raw: m[0],
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

function compareIdentifier(a, b) {
  const an = /^[0-9]+$/.test(a);
  const bn = /^[0-9]+$/.test(b);
  if (an && bn) return Number(a) === Number(b) ? 0 : Number(a) > Number(b) ? 1 : -1;
  if (an !== bn) return an ? -1 : 1;
  return a === b ? 0 : a > b ? 1 : -1;
}

function compareVersions(a, b) {
  const av = parseVersion(a);
  const bv = parseVersion(b);
  if (!av || !bv) throw new Error('versione semver non valida');
  for (const key of ['major', 'minor', 'patch']) {
    if (av[key] !== bv[key]) return av[key] > bv[key] ? 1 : -1;
  }
  if (!av.prerelease.length && !bv.prerelease.length) return 0;
  if (!av.prerelease.length) return 1;
  if (!bv.prerelease.length) return -1;
  const n = Math.max(av.prerelease.length, bv.prerelease.length);
  for (let i = 0; i < n; i += 1) {
    if (av.prerelease[i] === undefined) return -1;
    if (bv.prerelease[i] === undefined) return 1;
    const c = compareIdentifier(av.prerelease[i], bv.prerelease[i]);
    if (c) return c;
  }
  return 0;
}

function registryVersion(stdout) {
  const raw = String(stdout || '')
    .replace(/^\uFEFF/, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .trim();
  const candidates = [];
  const add = (value) => {
    if (typeof value !== 'string') return;
    const parsed = parseVersion(value);
    if (parsed) candidates.push(parsed.raw);
  };
  try {
    const decoded = JSON.parse(raw);
    if (typeof decoded === 'string') add(decoded);
    else if (Array.isArray(decoded)) decoded.forEach(add);
    else if (decoded && typeof decoded === 'object') add(decoded.version);
  } catch (_) {
    // npm versions differ in whether --json returns a JSON scalar or a plain
    // line.  Notices may also precede the value, so inspect complete lines but
    // never extract a semver from the middle of arbitrary text.
    for (const line of raw.split(/\r?\n/)) add(line.trim().replace(/^['"]|['"]$/g, ''));
  }
  const unique = [...new Set(candidates)];
  if (unique.length !== 1) throw new Error('npm ha restituito una versione non valida');
  return unique[0];
}

function stableRuntimeDir(home) {
  const dir = path.join(path.resolve(String(home || '')), '.nexuscrew');
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('directory runtime NexusCrew non sicura');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

function scrubError(error) {
  return String((error && error.message) || error || 'errore sconosciuto')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/https?:\/\/[^\s/@:]+:[^\s/@]+@/gi, 'https://***@')
    .replace(/\/(?:home|Users|data\/data\/com\.termux\/files\/home)\/[^\s:]+/g, '<local-path>')
    .replace(/(?:Bearer\s+)?[A-Za-z0-9_-]{40,}/gi, '***')
    .slice(0, 300);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function bootIdValido(v) {
  return typeof v === 'string' && RE_BOOT_ID.test(v) ? v : null;
}

function nascitaValida(v) {
  return Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function validaIdentity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.v !== 1) return null;
  if (typeof raw.platform !== 'string' || !Object.prototype.hasOwnProperty.call(PIATTAFORME_UNIT, raw.platform)) {
    return null;
  }
  const unitAttesa = PIATTAFORME_UNIT[raw.platform];
  if (raw.unit !== unitAttesa) return null;
  const out = { v: 1, platform: raw.platform, unit: unitAttesa };
  if (raw.starttime !== undefined) {
    const st = nascitaValida(raw.starttime);
    if (st === null) return null;
    out.starttime = st;
  }
  if (raw.bootId !== undefined) {
    const bid = bootIdValido(raw.bootId);
    if (bid === null) return null;
    out.bootId = bid;
  }
  return out;
}

function piattaformaCorrente(opts) {
  return opts && opts.platform !== undefined ? opts.platform : process.platform;
}

function identityOptsFrom(opts = null) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const out = {};
  if (o.platform !== undefined) out.platform = o.platform;
  if (o.fs) out.fs = o.fs;
  if (typeof o.leggiStat === 'function') out.leggiStat = o.leggiStat;
  if (typeof o.esisteProc === 'function') out.esisteProc = o.esisteProc;
  if (typeof o.kill0 === 'function') out.kill0 = o.kill0;
  if (typeof o.execPs === 'function') out.execPs = o.execPs;
  if (typeof o.execSysctl === 'function') out.execSysctl = o.execSysctl;
  return out;
}

function leggiBootCorrente(opts = null) {
  if (opts && typeof opts.bootIdImpl === 'function') {
    return bootIdValido(opts.bootIdImpl());
  }
  return bootIdValido(pidfile.readBootIdV2(identityOptsFrom(opts)));
}

function leggiProcCorrente(pid, opts = null) {
  if (opts && typeof opts.identitaProcImpl === 'function') {
    const r = opts.identitaProcImpl(pid);
    if (r && typeof r === 'object'
      && (r.esito === 'presente' || r.esito === 'assente' || r.esito === 'indeterminata')) {
      return r;
    }
    return { esito: 'indeterminata', nascita: null };
  }
  return processIdentity.leggiIdentitaProc(pid, identityOptsFrom(opts));
}

function pidAssenteEsrch(pid, opts = null) {
  if (!Number.isInteger(pid) || pid < 1) return true;
  const fn = opts && typeof opts.kill0 === 'function' ? opts.kill0 : (p) => process.kill(p, 0);
  try {
    fn(pid);
    return false;
  } catch (e) {
    return Boolean(e && e.code === 'ESRCH');
  }
}

function buildLockIdentity(pid, opts = null) {
  const platform = piattaformaCorrente(opts);
  const unit = Object.prototype.hasOwnProperty.call(PIATTAFORME_UNIT, platform)
    ? PIATTAFORME_UNIT[platform]
    : null;
  let processStartV2 = null;
  if (opts && typeof opts.readProcessStartV2Impl === 'function') {
    const v = opts.readProcessStartV2Impl(pid);
    if (pidfile.isValidProcessStartV2(v)) processStartV2 = v;
  } else if (opts && typeof opts.identitaProcImpl === 'function') {
    const r = leggiProcCorrente(pid, opts);
    if (unit && r.esito === 'presente' && nascitaValida(r.nascita) !== null) {
      processStartV2 = { v: 1, platform, value: r.nascita };
    }
  } else {
    const probed = pidfile.probeProcessStartV2(pid, identityOptsFrom(opts));
    if (pidfile.isValidProcessStartV2(probed.value)) processStartV2 = probed.value;
  }
  const starttime = processStartV2 ? processStartV2.value : null;
  const bootId = leggiBootCorrente(opts);
  const identity = unit
    ? {
      v: 1,
      platform,
      unit,
      ...(starttime !== null ? { starttime } : {}),
      ...(bootId !== null ? { bootId } : {}),
    }
    : null;
  return {
    ...(processStartV2 !== null ? { processStartV2 } : {}),
    ...(bootId !== null ? { bootId } : {}),
    ...(identity !== null ? { identity } : {}),
  };
}

function contrattoCompatibile(record, opts = null) {
  const platform = piattaformaCorrente(opts);
  const unit = Object.prototype.hasOwnProperty.call(PIATTAFORME_UNIT, platform)
    ? PIATTAFORME_UNIT[platform]
    : null;
  if (record && record.identity !== undefined) {
    const id = validaIdentity(record.identity);
    if (!id || !unit || id.platform !== platform || id.unit !== unit) return false;
  }
  if (record && record.processStartV2 !== undefined) {
    if (!pidfile.isValidProcessStartV2(record.processStartV2)) return false;
    if (record.processStartV2.platform !== platform) return false;
  }
  if (record && record.identity !== undefined && record.processStartV2 !== undefined) {
    const id = validaIdentity(record.identity);
    if (!id || id.platform !== record.processStartV2.platform) return false;
    if (id.starttime !== undefined && id.starttime !== record.processStartV2.value) return false;
  }
  return true;
}

function estraiBootIdRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const hasTop = record.bootId !== undefined;
  const top = bootIdValido(record.bootId);
  if (hasTop && top === null) return null;
  const id = record.identity !== undefined ? validaIdentity(record.identity) : null;
  const hasNested = Boolean(id && id.bootId !== undefined);
  const nested = hasNested ? bootIdValido(id.bootId) : null;
  if (top !== null && nested !== null && top !== nested) return null;
  return nested !== null ? nested : top;
}

function bootDiversoComprovato(record, opts = null) {
  if (!contrattoCompatibile(record, opts)) return false;
  const bootRecord = estraiBootIdRecord(record);
  if (bootRecord === null) return false;
  const bootCorrente = leggiBootCorrente(opts);
  if (bootCorrente === null) return false;
  return bootRecord !== bootCorrente;
}

// Il titolare e' morto SOLO con prova esplicita (bootId diverso valido dello
// stesso contratto, PID assente provato, o nascita valida dello stesso
// contratto diversa). Ogni caso legacy vivo o non confrontabile resta vivo.
function lockHolderAlive(record, opts = null) {
  if (!record || typeof record !== 'object' || !Number.isInteger(record.pid) || record.pid < 1) {
    return false;
  }
  if (bootDiversoComprovato(record, opts)) return false;

  const proc = leggiProcCorrente(record.pid, opts);
  if (proc.esito === 'assente') return false;
  if (proc.esito === 'indeterminata') {
    return !pidAssenteEsrch(record.pid, opts);
  }
  if (!contrattoCompatibile(record, opts)) return true;

  const platform = piattaformaCorrente(opts);
  const nascitaAttuale = nascitaValida(proc.nascita);
  const liveV2 = (opts && typeof opts.readProcessStartV2Impl === 'function')
    ? opts.readProcessStartV2Impl(record.pid)
    : (nascitaAttuale !== null && Object.prototype.hasOwnProperty.call(PIATTAFORME_UNIT, platform)
      ? { v: 1, platform, value: nascitaAttuale }
      : null);

  if (record.processStartV2 !== undefined) {
    const cmp = pidfile.compareProcessStartV2(record.processStartV2, liveV2);
    if (cmp === 'mismatch') return false;
    return true;
  }
  const id = record.identity !== undefined ? validaIdentity(record.identity) : null;
  const nascitaReg = id ? nascitaValida(id.starttime) : null;
  if (nascitaReg !== null && nascitaAttuale !== null) {
    return nascitaAttuale === nascitaReg;
  }
  return true;
}

function readLock(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value)
      && Number.isInteger(value.pid) && typeof value.token === 'string'
      ? value
      : null;
  } catch (_) { return null; }
}

function unlinkIfToken(file, expectedToken, { allowCorrupt = false } = {}) {
  const cur = readLock(file);
  if (cur !== null) {
    if (expectedToken === undefined || cur.token !== expectedToken) return false;
  } else if (!allowCorrupt) {
    return false;
  }
  try {
    fs.unlinkSync(file);
    return true;
  } catch (e) {
    if (e && e.code === 'ENOENT') return true;
    throw e;
  }
}

function writeLock(file, value, flags = 'wx') {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`, { flag: flags, mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function acquireUpdateLock(file, pid = process.pid, token = crypto.randomBytes(16).toString('hex'), opts = {}) {
  const nowFn = (opts && typeof opts.now === 'function') ? opts.now : Date.now;
  const idFields = buildLockIdentity(pid, opts);
  const payload = {
    v: LOCK_SCHEMA_VERSION,
    pid,
    token,
    createdAt: nowFn(),
    ...idFields,
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { writeLock(file, payload); return { ok: true, token }; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const current = readLock(file);
      if (current && lockHolderAlive(current, opts)) return { ok: false, current };
      if (opts && typeof opts.onBeforeUnlink === 'function') opts.onBeforeUnlink(current);
      if (current) {
        unlinkIfToken(file, current.token);
      } else {
        unlinkIfToken(file, undefined, { allowCorrupt: true });
      }
    }
  }
  return { ok: false, current: readLock(file) };
}

function adoptUpdateLock(file, token, pid = process.pid, opts = {}) {
  const current = readLock(file);
  if (!current || current.token !== token) return false;
  const nowFn = (opts && typeof opts.now === 'function') ? opts.now : Date.now;
  const {
    processStart: _oldStart,
    processStartV2: _oldStartV2,
    bootId: _oldBootId,
    identity: _oldIdentity,
    ...base
  } = current;
  const idFields = buildLockIdentity(pid, opts);
  const next = {
    ...base,
    v: LOCK_SCHEMA_VERSION,
    pid,
    adoptedAt: nowFn(),
    ...idFields,
  };
  const tmp = `${file}.${pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    writeLock(tmp, next);
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

function releaseUpdateLock(file, token) {
  const current = readLock(file);
  if (!current || current.token !== token) return false;
  try { return unlinkIfToken(file, token); } catch (_) { return false; }
}

function readState(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return {};
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (_) { return {}; }
}

function writeState(file, value) {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error('update state target non sicuro');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

// Freni contro il ciclo install -> restart -> reinstall. Stato persistito nel file di stato:
//   installs: { <versione>: [epochMs, ...] }  lastInstallAt: epochMs
const MAX_INSTALLS_PER_VERSION = 2;
const INSTALL_WINDOW_MS = 24 * 60 * 60 * 1000;
const MIN_BETWEEN_INSTALLS_MS = 60 * 60 * 1000;

function recentInstalls(state, version, now) {
  const list = state && state.installs && Array.isArray(state.installs[version]) ? state.installs[version] : [];
  return list.filter((t) => Number.isFinite(t) && now - t < INSTALL_WINDOW_MS && t <= now + 60_000);
}

// {ok:true} oppure {ok:false, reason}. Solo per gli aggiornamenti automatici: l'apply manuale non e' frenato.
function installGate(state, version, now = Date.now()) {
  const recent = recentInstalls(state, version, now);
  if (recent.length >= MAX_INSTALLS_PER_VERSION) {
    return { ok: false, reason: `backoff: ${recent.length} installazioni di ${version} nelle ultime 24 h, nessun'altra automatica` };
  }
  const last = Number(state && state.lastInstallAt);
  if (Number.isFinite(last) && last <= now + 60_000 && now - last < MIN_BETWEEN_INSTALLS_MS) {
    return { ok: false, reason: `backoff: ultimo aggiornamento ${Math.round((now - last) / 60000)} min fa, ne servono almeno 60 fra due` };
  }
  return { ok: true };
}

// Registra un tentativo di install (versione + istante) potando cio' che e' fuori finestra.
function recordInstall(state, version, now = Date.now()) {
  const installs = {};
  for (const [v, list] of Object.entries((state && state.installs) || {})) {
    const kept = recentInstalls(state, v, now);
    if (kept.length) installs[v] = kept;
  }
  installs[version] = [...(installs[version] || []), now];
  return { ...state, installs, lastInstallAt: now };
}

// Ritardo del PRIMO check dopo l'avvio: un demone che riparte spesso non deve richiamare il registry ogni volta.
// Se l'ultimo check e' recente (e non nel futuro) si aspetta il resto dell'intervallo.
function initialCheckDelayMs({ lastCheckedAt, now = Date.now(), intervalMs, initialDelayMs }) {
  const at = Date.parse(lastCheckedAt || '');
  if (!Number.isFinite(at) || at > now) return initialDelayMs;
  const age = now - at;
  return age < intervalMs ? Math.max(initialDelayMs, intervalMs - age) : initialDelayMs;
}

module.exports = {
  MAX_INSTALLS_PER_VERSION, INSTALL_WINDOW_MS, MIN_BETWEEN_INSTALLS_MS, installGate, recordInstall, initialCheckDelayMs,
  PACKAGE_NAME, VERSION_RE, parseVersion, compareVersions, registryVersion,
  scrubError, pidAlive, lockHolderAlive, readLock, unlinkIfToken,
  acquireUpdateLock, adoptUpdateLock, releaseUpdateLock,
  buildLockIdentity, bootDiversoComprovato, contrattoCompatibile,
  leggiProcCorrente, pidAssenteEsrch, LOCK_SCHEMA_VERSION,
  readState, writeState, stableRuntimeDir,
};

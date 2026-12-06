'use strict';
// Process and node identity, behind one explicit contract.
//
// The two families are deliberately separate: reading a PID never reads the
// boot identity of the node, and reading the node never parses /proc/<pid>.
// Linux and Android/Termux keep their fs-only procfs implementation; Darwin
// process identity uses kill(pid, 0) + /bin/ps with a fixed C/UTC environment
// and strict parsing, behind explicit seams so it can be tested on Linux
// without spawning real commands.

const fs = require('node:fs');
const childProcess = require('node:child_process');

function processoIndeterminato() { return { esito: 'indeterminata', nascita: null }; }
const RE_BOOT_ID_LINUX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PIATTAFORME_PROCFS = new Set(['linux', 'android']);

const PS_BIN_DARWIN = '/bin/ps';
const SYSCTL_BIN_DARWIN = '/usr/sbin/sysctl';
const CMD_TIMEOUT_MS_DARWIN = 2000;
const ENV_DARWIN = Object.freeze({
  PATH: '/bin:/usr/bin',
  LC_ALL: 'C',
  TZ: 'UTC',
});
const PID_NS_DARWIN = 'darwin-host';
// Android keeps /proc/<pid>/ns/pid out of the reach of an application (ENOENT).
// The node then carries this marker in place of the inode. It is not a decimal
// number, so no reader that expects an inode takes it. It is taken only when
// the platform passed here is android and that file is missing; where that
// platform comes from is not for this module to say.
const PID_NS_ANDROID_NO_PIDNS = 'android-no-pidns';
const GIORNI_SETTIMANA_C = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
const MESI_C = Object.freeze({
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
});
const RE_PS_DARWIN = /^([IRSTUZ][A-Za-z0-9+<>=]*)\s+([A-Z][a-z]{2})\s+([A-Z][a-z]{2})\s+([1-9]|[12][0-9]|3[01])\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/;
const RE_PID_NS_PROCFS = /^[1-9][0-9]*$/;

// Memoizzazione per processo su Darwin (saltata con seam custom).
const cachePropriaDarwin = { valore: null };
const cacheBootDarwin = { valore: null };

const CONTRATTO_V1 = Object.freeze({
  v: 1,
  processo: Object.freeze({
    esiti: Object.freeze(['presente', 'assente', 'indeterminata']),
    leggiIdentitaProc: 'ternaria',
    leggiStarttimeProc: 'binaria',
  }),
  nodo: Object.freeze({
    esiti: Object.freeze(['presente', 'indeterminata']),
    leggi: Object.freeze(['bootId', 'pidNamespaceInode']),
    pidNsDarwin: PID_NS_DARWIN,
    pidNsAndroidNoPidns: PID_NS_ANDROID_NO_PIDNS,
  }),
  piattaforme: Object.freeze({
    linux: Object.freeze({ io: 'fs', comandiEsterni: false }),
    android: Object.freeze({
      io: 'fs',
      kernel: 'termux-procfs',
      pidNsFallback: PID_NS_ANDROID_NO_PIDNS,
      comandiEsterni: false,
    }),
    darwin: Object.freeze({
      io: 'ps+sysctl',
      processo: true,
      nodo: true,
      pidNamespaceInode: PID_NS_DARWIN,
      comandiEsterni: true,
    }),
  }),
});

function opzioniIdentita(input = {}) {
  const opzioni = input || {};
  return {
    platform: opzioni.platform === undefined ? process.platform : opzioni.platform,
    fs: opzioni.fs || fs,
    leggiStat: opzioni.leggiStat,
    esisteProc: opzioni.esisteProc,
    kill0: opzioni.kill0,
    execPs: opzioni.execPs,
    execSysctl: opzioni.execSysctl,
    cacheSelf: opzioni.cacheSelf,
    cacheBoot: opzioni.cacheBoot,
  };
}

function bootIdLinux({ fs: fsImpl }) {
  try {
    const b = fsImpl.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    // Linux emits lowercase UUIDs. Keep the kernel contract strict and do not
    // normalize alternate spellings in this compatibility layer.
    return RE_BOOT_ID_LINUX.test(b) ? b : null;
  } catch (_) { return null; }
}

// Only ENOENT counts, and only on android: when the namespace file is there its
// inode is read as on Linux, and any other error (EACCES, EIO, a malformed
// link) leaves the node unknown.
function identitaNodoLinux({ fs: fsImpl, platform }) {
  const bootId = bootIdLinux({ fs: fsImpl });
  if (!bootId) return null;
  try {
    const ino = fsImpl.statSync('/proc/self/ns/pid').ino;
    if (!Number.isSafeInteger(ino) || ino <= 0) return null;
    return { bootId, pidNamespaceInode: String(ino) };
  } catch (e) {
    if (platform === 'android' && e && e.code === 'ENOENT') {
      return { bootId, pidNamespaceInode: PID_NS_ANDROID_NO_PIDNS };
    }
    return null;
  }
}

function statLinux(pid, { fs: fsImpl, leggiStat }) {
  const leggi = typeof leggiStat === 'function' ? leggiStat
    : (p) => fsImpl.readFileSync(p, 'utf8');
  return leggi(`/proc/${pid}/stat`);
}

function procVisibile({ fs: fsImpl, esisteProc }) {
  try {
    return typeof esisteProc === 'function'
      ? Boolean(esisteProc())
      : fsImpl.existsSync('/proc/self/stat');
  } catch (_) { return false; }
}

function leggiIdentitaProcLinux(pid, opzioni) {
  let stat;
  try {
    stat = statLinux(pid, opzioni);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return procVisibile(opzioni)
        ? { esito: 'assente', nascita: null }
        : processoIndeterminato();
    }
    return processoIndeterminato();
  }
  if (typeof stat !== 'string' || stat.length === 0) return processoIndeterminato();
  const chiuso = stat.lastIndexOf(')');
  if (chiuso < 0) return processoIndeterminato();
  const dopo = stat.slice(chiuso + 1);
  if (!dopo.startsWith(' ')) return processoIndeterminato();
  const campi = dopo.slice(1).split(' ');
  if (campi.length < 20) return processoIndeterminato();
  if (campi[0].length !== 1) return processoIndeterminato();
  for (let i = 1; i <= 19; i += 1) {
    const token = campi[i];
    const forma = i === 19 ? /^(0|[1-9][0-9]*)$/ : /^-?(0|[1-9][0-9]*)$/;
    if (typeof token !== 'string' || !forma.test(token)) return processoIndeterminato();
    const n = Number(token);
    if (!Number.isSafeInteger(n) || String(n) !== token) return processoIndeterminato();
  }
  // Z (zombie) e X (in uscita): il pid c'e' ancora, ma il processo e'
  // terminato. Lo stato viaggia con l'identita', come su Darwin, cosi' chi
  // la legge distingue un vivo da un terminato.
  return campi[0] === 'Z' || campi[0] === 'X'
    ? { esito: 'presente', nascita: Number(campi[19]), stato: 'zombie' }
    : { esito: 'presente', nascita: Number(campi[19]) };
}

function verificaKill0(pid, kill0Impl) {
  const fn = typeof kill0Impl === 'function' ? kill0Impl : (p) => process.kill(p, 0);
  try {
    fn(pid);
    return 'vivo';
  } catch (e) {
    if (e && e.code === 'ESRCH') return 'esrch';
    if (e && e.code === 'EPERM') return 'eperm';
    return 'errore';
  }
}

function eseguiComandoDarwin(bin, args, execImpl) {
  const opts = {
    encoding: 'utf8',
    env: { ...ENV_DARWIN },
    timeout: CMD_TIMEOUT_MS_DARWIN,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  try {
    if (typeof execImpl === 'function') {
      const r = execImpl(bin, args, opts);
      if (!r || typeof r !== 'object') {
        return { status: null, stdout: '', signal: null, error: new Error('invalid command result') };
      }
      return {
        status: typeof r.status === 'number' ? r.status : (r.error || r.signal ? null : 0),
        stdout: typeof r.stdout === 'string' ? r.stdout : '',
        signal: r.signal || null,
        error: r.error || null,
      };
    }
    const stdout = childProcess.execFileSync(bin, args, opts);
    return { status: 0, stdout: typeof stdout === 'string' ? stdout : '', signal: null, error: null };
  } catch (e) {
    return {
      status: e && typeof e.status === 'number' ? e.status : null,
      stdout: e && typeof e.stdout === 'string' ? e.stdout : '',
      signal: e && e.signal ? e.signal : null,
      error: e || new Error('command failed'),
    };
  }
}

function eseguiPsDarwin(pid, execPsImpl) {
  return eseguiComandoDarwin(PS_BIN_DARWIN, ['-p', String(pid), '-o', 'state=,lstart='], execPsImpl);
}

function analizzaRigaPsDarwin(stdout) {
  if (typeof stdout !== 'string') return null;
  const righe = stdout.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
  if (righe.length !== 1) return null;
  const m = RE_PS_DARWIN.exec(righe[0]);
  if (!m) return null;
  const [, stateToken, dow, mon, dayStr, hhStr, mmStr, ssStr, yyyyStr] = m;
  if (!Object.prototype.hasOwnProperty.call(MESI_C, mon)) return null;
  const mese = MESI_C[mon];
  const giorno = Number(dayStr);
  const ora = Number(hhStr);
  const min = Number(mmStr);
  const sec = Number(ssStr);
  const anno = Number(yyyyStr);
  if (anno < 1970 || anno > 2999 || ora > 23 || min > 59 || sec > 59) return null;
  const ms = Date.UTC(anno, mese, giorno, ora, min, sec);
  const d = new Date(ms);
  if (
    d.getUTCFullYear() !== anno
    || d.getUTCMonth() !== mese
    || d.getUTCDate() !== giorno
    || d.getUTCHours() !== ora
    || d.getUTCMinutes() !== min
    || d.getUTCSeconds() !== sec
    || GIORNI_SETTIMANA_C[d.getUTCDay()] !== dow
  ) {
    return null;
  }
  const nascita = Math.floor(ms / 1000);
  if (!Number.isSafeInteger(nascita) || nascita <= 0) return null;
  return stateToken[0] === 'Z'
    ? { esito: 'presente', nascita, stato: 'zombie' }
    : { esito: 'presente', nascita };
}

function analizzaBootUuidDarwin(stdout) {
  if (typeof stdout !== 'string') return null;
  const righe = stdout.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
  if (righe.length !== 1) return null;
  const norm = righe[0].toLowerCase();
  return RE_BOOT_ID_LINUX.test(norm) ? norm : null;
}

function bootIdDarwin(opzioni) {
  const haSeamCustom = typeof opzioni.execSysctl === 'function';
  const slotCache = opzioni.cacheBoot && typeof opzioni.cacheBoot === 'object'
    ? opzioni.cacheBoot
    : (!haSeamCustom ? cacheBootDarwin : null);
  if (slotCache && typeof slotCache.valore === 'string') {
    return slotCache.valore;
  }
  const res = eseguiComandoDarwin(SYSCTL_BIN_DARWIN, ['-n', 'kern.bootsessionuuid'], opzioni.execSysctl);
  if (res.status !== 0 || res.signal || res.error) return null;
  const uuid = analizzaBootUuidDarwin(res.stdout);
  if (!uuid) return null;
  if (slotCache) slotCache.valore = uuid;
  return uuid;
}

function identitaNodoDarwin(opzioni) {
  const bootId = bootIdDarwin(opzioni);
  if (!bootId) return null;
  return { bootId, pidNamespaceInode: PID_NS_DARWIN };
}

function pidNsValido(pidNs, platform = process.platform) {
  if (typeof pidNs !== 'string' || pidNs.length === 0) return false;
  if (platform === 'android' && pidNs === PID_NS_ANDROID_NO_PIDNS) return true;
  if (PIATTAFORME_PROCFS.has(platform)) {
    if (!RE_PID_NS_PROCFS.test(pidNs)) return false;
    const n = Number(pidNs);
    return Number.isSafeInteger(n) && String(n) === pidNs;
  }
  if (platform === 'darwin') return pidNs === PID_NS_DARWIN;
  return false;
}

function leggiIdentitaProcDarwin(pid, opzioni) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return processoIndeterminato();
  const haSeamCustom = typeof opzioni.kill0 === 'function' || typeof opzioni.execPs === 'function';
  const slotCache = pid === process.pid
    ? (opzioni.cacheSelf && typeof opzioni.cacheSelf === 'object'
      ? opzioni.cacheSelf
      : (!haSeamCustom ? cachePropriaDarwin : null))
    : null;
  if (slotCache && slotCache.valore) {
    return { ...slotCache.valore };
  }

  // Fast-path kill(pid, 0): solo ESRCH prova l'assenza senza invocare ps.
  if (verificaKill0(pid, opzioni.kill0) === 'esrch') {
    return { esito: 'assente', nascita: null };
  }

  const res = eseguiPsDarwin(pid, opzioni.execPs);
  const testo = typeof res.stdout === 'string' ? res.stdout.trim() : '';

  // ps vuoto con uscita 1 (o 0 vuoto senza errori di esecuzione): l'assenza
  // vale SOLO se ricontrollata con ESRCH su kill(pid, 0).
  const erroreEsecuzione = Boolean(res.signal)
    || (res.error && (res.status === null || Boolean(res.error.code)));
  if (!erroreEsecuzione && testo === '' && (res.status === 1 || res.status === 0)) {
    return verificaKill0(pid, opzioni.kill0) === 'esrch'
      ? { esito: 'assente', nascita: null }
      : processoIndeterminato();
  }
  if (res.status !== 0 || erroreEsecuzione) return processoIndeterminato();

  const parsed = analizzaRigaPsDarwin(res.stdout);
  if (!parsed) return processoIndeterminato();
  if (slotCache && parsed.esito === 'presente' && parsed.stato !== 'zombie') {
    slotCache.valore = { ...parsed };
  }
  return parsed;
}

function leggiIdentitaProc(pid, opzioni = {}) {
  const o = opzioniIdentita(opzioni);
  if (PIATTAFORME_PROCFS.has(o.platform)) return leggiIdentitaProcLinux(pid, o);
  if (o.platform === 'darwin') return leggiIdentitaProcDarwin(pid, o);
  return processoIndeterminato();
}

function leggiStarttimeProc(pid, opzioni = {}) {
  const o = opzioniIdentita(opzioni);
  if (PIATTAFORME_PROCFS.has(o.platform)) {
    try {
      const stat = statLinux(pid, o);
      const coda = stat.slice(stat.lastIndexOf(')') + 2);
      const st = Number(coda.split(' ')[19]);
      return Number.isFinite(st) ? st : null;
    } catch (_) { return null; }
  }
  if (o.platform === 'darwin') {
    const r = leggiIdentitaProcDarwin(pid, o);
    return r.esito === 'presente' ? r.nascita : null;
  }
  return null;
}

function opzioniNodo(fsOrOpzioni) {
  if (fsOrOpzioni && typeof fsOrOpzioni.statSync === 'function'
    && typeof fsOrOpzioni.readFileSync === 'function') {
    return opzioniIdentita({ fs: fsOrOpzioni });
  }
  return opzioniIdentita(fsOrOpzioni);
}

// API procfs-only usate da vl-host-stop.js (osservatoreKernel): restano
// vincolate a PIATTAFORME_PROCFS finche' l'osservatore non gestisce host senza /proc.
function bootIdKernel(fsOrOpzioni = fs) {
  const o = opzioniNodo(fsOrOpzioni);
  return PIATTAFORME_PROCFS.has(o.platform) ? bootIdLinux(o) : null;
}

function identitaNodoKernel(fsOrOpzioni = fs) {
  const o = opzioniNodo(fsOrOpzioni);
  return PIATTAFORME_PROCFS.has(o.platform) ? identitaNodoLinux(o) : null;
}

// API di NODO multipiattaforma (Linux/Android via procfs, Darwin via sysctl
// kern.bootsessionuuid + pidNamespaceInode sintetico 'darwin-host').
function bootIdNodo(fsOrOpzioni = {}) {
  const o = opzioniNodo(fsOrOpzioni);
  if (PIATTAFORME_PROCFS.has(o.platform)) return bootIdLinux(o);
  if (o.platform === 'darwin') return bootIdDarwin(o);
  return null;
}

function identitaNodo(fsOrOpzioni = {}) {
  const o = opzioniNodo(fsOrOpzioni);
  if (PIATTAFORME_PROCFS.has(o.platform)) return identitaNodoLinux(o);
  if (o.platform === 'darwin') return identitaNodoDarwin(o);
  return null;
}

module.exports = {
  CONTRATTO_V1,
  PID_NS_DARWIN,
  PID_NS_ANDROID_NO_PIDNS,
  leggiIdentitaProc,
  leggiStarttimeProc,
  eseguiComandoDarwin,
  bootIdKernel,
  identitaNodoKernel,
  bootIdNodo,
  identitaNodo,
  pidNsValido,
};

'use strict';
// Processo di sezione del claim. Parte gia' sotto flock -F:
// l'fd del lock e' ereditato e resta aperto per tutta la lettura, la
// decisione e la pubblicazione. Un solo frame in ingresso, una sola risposta.
// La pubblicazione e' fs.link del temporaneo gia' sincronizzato. Mai rename.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Stesso primitivo di ripiego della pubblicazione esclusiva usato dal resto
// del prodotto (exclusive-publish.js), qui INLINATO perche' questo file e'
// l'helper pinnato della sezione critica: pubblicato come copia isolata e
// verificato per hash, non puo' caricare moduli mutabili del repo. Algoritma
// e garanzie sono gli stessi: link(2) dove permesso; SOLO sui cinque errno
// negati (EACCES, EPERM, ENOSYS, ENOTSUP, EXDEV) creazione esclusiva
// O_CREAT|O_EXCL|O_RDWR|O_NOFOLLOW 0600, scrittura completa con scritture
// corte, rilettura dall'offset zero, fsync, fsync della directory e
// ricontrollo dell'identita' della directory. Nessuna apparizione atomica:
// un nome parziale vale «occupato/incerto» e non si ripara ne' si elimina.
const LINK_NEGATO = new Set(['EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EXDEV']);

function codiceErrore(e, predefinito) {
  return e && typeof e.code === 'string' ? e.code : predefinito;
}

function scriviTuttoFd(fd, buf) {
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off, off);
    if (!(n > 0)) { const e = new Error('short write'); e.code = 'EIO'; throw e; }
    off += n;
  }
}

function rileggiFd(fd, lunghezza) {
  const out = Buffer.alloc(lunghezza);
  let off = 0;
  while (off < lunghezza) {
    const n = fs.readSync(fd, out, off, lunghezza - off, off);
    if (!(n > 0)) { const e = new Error('short read'); e.code = 'EIO'; throw e; }
    off += n;
  }
  const extra = Buffer.alloc(1);
  if (fs.readSync(fd, extra, 0, 1, lunghezza) !== 0) { const e = new Error('longer'); e.code = 'EIO'; throw e; }
  return out;
}

function fsyncDirNoFollow(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function pubblicaEsclusiva({ src, dest, bytes } = {}) {
  if (typeof src !== 'string' || typeof dest !== 'string') {
    return { status: 'failed-before-create', code: 'EINVAL' };
  }
  try {
    fs.linkSync(src, dest);
    return { status: 'published', via: 'link' };
  } catch (e) {
    if (e && e.code === 'EEXIST') return { status: 'exists' };
    if (!e || !LINK_NEGATO.has(e.code)) return { status: 'failed-before-create', code: codiceErrore(e, 'EIO') };
  }
  let buf;
  try {
    buf = typeof bytes === 'function' ? bytes() : bytes;
  } catch (e) {
    return { status: 'failed-before-create', code: codiceErrore(e, 'EIO') };
  }
  if (!Buffer.isBuffer(buf)) return { status: 'failed-before-create', code: 'EINVAL' };
  const dir = path.dirname(dest);
  let dirPrima;
  try { dirPrima = fs.lstatSync(dir); } catch (e) { return { status: 'failed-before-create', code: codiceErrore(e, 'EIO') }; }
  if (!dirPrima.isDirectory() || dirPrima.isSymbolicLink()) return { status: 'failed-before-create', code: 'ENOTDIR' };
  let fd;
  try {
    fd = fs.openSync(dest, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  } catch (e) {
    if (e && e.code === 'EEXIST') return { status: 'exists' };
    return { status: 'failed-before-create', code: codiceErrore(e, 'EIO') };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1
      || (typeof process.getuid === 'function' && st.uid !== process.getuid())) {
      throw Object.assign(new Error('unexpected object'), { code: 'EBADF' });
    }
    scriviTuttoFd(fd, buf);
    if (fs.fstatSync(fd).size !== buf.length) throw Object.assign(new Error('size'), { code: 'EIO' });
    if (!rileggiFd(fd, buf.length).equals(buf)) throw Object.assign(new Error('content'), { code: 'EIO' });
    fs.fsyncSync(fd);
    fsyncDirNoFollow(dir);
    const dirDopo = fs.lstatSync(dir);
    if (!dirDopo.isDirectory() || dirDopo.dev !== dirPrima.dev || dirDopo.ino !== dirPrima.ino) {
      throw Object.assign(new Error('directory changed'), { code: 'ESTALE' });
    }
    const finale = fs.lstatSync(dest);
    const stFd = fs.fstatSync(fd);
    if (!finale.isFile() || finale.isSymbolicLink() || finale.dev !== stFd.dev || finale.ino !== stFd.ino
      || (finale.mode & 0o777) !== 0o600 || finale.nlink !== 1) {
      throw Object.assign(new Error('final name changed'), { code: 'ESTALE' });
    }
    return { status: 'published', via: 'create' };
  } catch (e) {
    return { status: 'uncertain-after-create', code: codiceErrore(e, 'EIO') };
  } finally {
    try { fs.closeSync(fd); } catch (_) { /* best-effort */ }
  }
}

const CAP_RIGA = 8192;
const CONFLICT_CODE = 73;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function rispondi(out) {
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

function canonicaRadice(root) {
  if (typeof root !== 'string' || root.length < 2 || root.length > 4096) return null;
  if (!path.isAbsolute(root) || root.includes('\0')) return null;
  const pezzi = root.split(path.sep).filter((p) => p.length > 0);
  if (pezzi.length === 0 || pezzi.some((p) => p === '.' || p === '..')) return null;
  let acc = path.parse(root).root;
  for (let i = 0; i < pezzi.length; i += 1) {
    const next = path.join(acc, pezzi[i]);
    let st;
    try { st = fs.lstatSync(next); } catch (e) {
      if (!e || e.code !== 'ENOENT') return null;
      return path.join(acc, ...pezzi.slice(i));
    }
    if (st.isSymbolicLink()) return null;
    if (i < pezzi.length - 1 && !st.isDirectory()) return null;
    acc = next;
  }
  try { return fs.realpathSync(acc); } catch (_) { return null; }
}

function hashRadice(root) {
  return sha256(Buffer.from(root, 'utf8'));
}

function nome(claimsDir, hash, suffix) {
  return path.join(claimsDir, `${hash}.${suffix}`);
}

function leggiJson(file) {
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) {
    if (e && e.code === 'ENOENT') return { stato: 'assente' };
    return { stato: 'errore' };
  }
  let o;
  try { o = JSON.parse(buf.toString('utf8')); } catch (_) { return { stato: 'corrotto' }; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { stato: 'corrotto' };
  return { stato: 'presente', dato: o };
}

function fsyncFile(file) {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function fsyncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function scriviTemp(claimsDir, hash, dato) {
  const tmp = nome(claimsDir, hash, `tmp-${crypto.randomBytes(8).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(dato));
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return tmp;
}

function pubblica(claimsDir, hash, suffix, dato) {
  const finale = nome(claimsDir, hash, suffix);
  const tmp = scriviTemp(claimsDir, hash, dato);
  // Stesso primitivo condiviso del resto del prodotto: link(2) dove e'
  // permesso, e SOLO sui cinque errno negati la creazione esclusiva verificata
  // per descrittore (perdita dichiarata dell'apparizione atomica). Un nome
  // parziale vale «occupato/incerto»: nessun concorrente lo ripara o elimina.
  const pub = pubblicaEsclusiva({ src: tmp, dest: finale, bytes: Buffer.from(JSON.stringify(dato), 'utf8') });
  puntoProva('dopo-link');
  if (pub.status === 'exists') {
    try { fs.unlinkSync(tmp); } catch (_) { /* il temporaneo non e' autorevole */ }
    return { esito: 'esiste' };
  }
  if (pub.status === 'published') {
    // Con link(2) il nome finale e' il temporaneo stesso: l'entrata si rende
    // durevole PRIMA di togliere il temporaneo. Con la creazione esclusiva la
    // directory e' gia' stata sincronizzata dal primitivo.
    try { fsyncDir(claimsDir); } catch (_) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      return { esito: 'incerto', code: 'FSYNC_DIR' };
    }
    try { fs.unlinkSync(tmp); } catch (_) { /* il nome finale e' gia' il record */ }
    try { fsyncDir(claimsDir); } catch (_) { return { esito: 'incerto', code: 'FSYNC_DIR' }; }
    return { esito: 'pubblicato', file: finale };
  }
  try { fs.unlinkSync(tmp); } catch (_) { /* il temporaneo non e' autorevole */ }
  if (pub.status === 'failed-before-create') {
    // Nulla creato: solo un rifiuto di permesso e' un rifiuto netto; ogni
    // altro errore del link resta incerto, come prima del ripiego.
    const rifiuto = new Set(['EXDEV', 'EPERM', 'EACCES', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS']);
    if (rifiuto.has(pub.code)) return { esito: 'rifiutato', code: pub.code };
    return { esito: 'incerto', code: pub.code || 'LINK' };
  }
  // Nome creato ma non verificabile: resta com'e' (occupato/incerto), nessuno
  // lo ripara o lo toglie; il creatore non lo dichiara acquisito.
  return { esito: 'incerto', code: pub.code || 'CREATE' };
}

function puntoProva(nomePunto) {
  const dir = process.env.VL_CLAIM_HOLD_DIR;
  if (!dir) return;
  const solo = process.env.VL_CLAIM_HOLD_AT;
  if (solo && solo !== nomePunto) return;
  const id = `${process.pid}-${nomePunto}`;
  try { fs.writeFileSync(path.join(dir, `entered-${id}`), '1'); } catch (_) { return; }
  const via = path.join(dir, `go-${id}`);
  const limite = Date.now() + 4000;
  while (!fs.existsSync(via)) {
    if (Date.now() > limite) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

function riservaIncerta(claimsDir, hash, dato) {
  const file = nome(claimsDir, hash, 'reserve');
  try {
    if (fs.existsSync(file)) return;
    const tmp = scriviTemp(claimsDir, hash, dato);
    // Anche la riserva usa il primitivo condiviso: esclusiva, verificata,
    // mai una sostituzione del nome di un altro.
    const pub = pubblicaEsclusiva({ src: tmp, dest: file, bytes: Buffer.from(JSON.stringify(dato), 'utf8') });
    try { fs.unlinkSync(tmp); } catch (_) {}
    if (pub.status === 'published') {
      try { fsyncDir(claimsDir); } catch (_) { /* la riserva e' osservabile, non autorevole */ }
    }
  } catch (_) { /* la riserva osservabile, se c'e', basta; non si cancella nulla */ }
}

// Tombstone del record lease: riscrive il NOME .lease con un record che
// dichiara il rilascio in corso. Serve alla finestra fra la rimozione del
// record vero e il commit di quella rimozione: in quella finestra il nome
// resta occupato da un record valido, quindi nessun claim può passare, e lo
// stato su disco distingue «rilascio iniziato e non committato» da «root
// libera». Contenuto syncato sul file, poi l'entrata di directory.
function scriviTomba(claimsDir, hash, dato) {
  const file = nome(claimsDir, hash, 'lease');
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(dato));
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fsyncDir(claimsDir);
}

function togliSync(claimsDir, hash, suffix) {
  try { fs.unlinkSync(nome(claimsDir, hash, suffix)); } catch (e) {
    if (!e || e.code !== 'ENOENT') return 'UNLINK';
  }
  try {
    fsyncDir(claimsDir);
    return null;
  } catch (_) {
    return 'FSYNC_DIR';
  }
}

const COMMIT_KEYS = new Set([
  'ctxPath', 'tmpPath', 'lockFilePath',
  'ctxSha256', 'tmpSha256', 'ctxDev', 'ctxIno',
  'leaseSha256', 'leaseDev', 'leaseIno',
  'rootDev', 'rootIno', 'serverDev', 'serverIno', 'vlDev', 'vlIno',
  'sockDev', 'sockIno', 'lockDev', 'lockIno',
  'peer',
]);
const PEER_KEYS = new Set(['pid', 'uid', 'bootId', 'pidNamespaceInode', 'startTicks', 'pgid', 'sid']);
const REQ_COMMIT_KEYS = new Set([
  'v', 'op', 'requestId', 'root', 'launchId', 'ownerInstanceId', 'cellId',
  'claimsDir', 'lockPath', 'sectionBudgetMs', 'commit',
]);

function haChiaviEsatte(obj, attese) {
  const chiavi = Object.keys(obj);
  return chiavi.length === attese.size && chiavi.every((k) => attese.has(k));
}

function validaCommit(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c) || !haChiaviEsatte(c, COMMIT_KEYS)) return 'commit';
  for (const k of ['ctxPath', 'tmpPath', 'lockFilePath']) {
    if (typeof c[k] !== 'string' || !c[k] || c[k].length > 4096 || !path.isAbsolute(c[k]) || c[k].includes('\0')) return k;
  }
  if (path.basename(c.ctxPath) !== 'host-context.json') return 'ctxPath';
  if (path.dirname(c.tmpPath) !== path.dirname(c.ctxPath) || !path.basename(c.tmpPath).startsWith('host-context.json.tmp-')) return 'tmpPath';
  for (const k of ['ctxSha256', 'tmpSha256', 'leaseSha256']) {
    if (typeof c[k] !== 'string' || !/^[a-f0-9]{64}$/.test(c[k])) return k;
  }
  for (const k of [
    'ctxDev', 'ctxIno', 'leaseDev', 'leaseIno',
    'rootDev', 'rootIno', 'serverDev', 'serverIno', 'vlDev', 'vlIno',
    'sockDev', 'sockIno', 'lockDev', 'lockIno',
  ]) {
    if (!Number.isSafeInteger(c[k]) || c[k] < 0) return k;
  }
  const p = c.peer;
  if (!p || typeof p !== 'object' || Array.isArray(p) || !haChiaviEsatte(p, PEER_KEYS)) return 'peer';
  if (!Number.isSafeInteger(p.pid) || p.pid <= 1) return 'peer';
  if (!Number.isSafeInteger(p.uid) || p.uid < 0) return 'peer';
  if (!Number.isSafeInteger(p.pgid) || p.pgid <= 0 || !Number.isSafeInteger(p.sid) || p.sid <= 0) return 'peer';
  if (p.pid !== p.pgid || p.pgid !== p.sid) return 'peer';
  if (typeof p.bootId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.bootId)) return 'peer';
  if (typeof p.pidNamespaceInode !== 'string' || !/^[0-9]+$/.test(p.pidNamespaceInode)) return 'peer';
  if (typeof p.startTicks !== 'string' || !/^[0-9]+$/.test(p.startTicks)) return 'peer';
  return null;
}

function validaRichiesta(o) {
  if (!o || o.v !== 1) return 'versione';
  if (o.op !== 'claim' && o.op !== 'release' && o.op !== 'inspect' && o.op !== 'reattest-commit') return 'op';
  if (typeof o.requestId !== 'string' || !/^[a-f0-9]{16}$/.test(o.requestId)) return 'requestId';
  if (typeof o.claimsDir !== 'string' || !path.isAbsolute(o.claimsDir)) return 'claimsDir';
  if (typeof o.root !== 'string') return 'root';
  if (o.op !== 'inspect' && (typeof o.launchId !== 'string' || !/^[a-f0-9]{16}$/.test(o.launchId))) return 'launchId';
  if (typeof o.ownerInstanceId !== 'string' || o.ownerInstanceId.length < 1 || o.ownerInstanceId.length > 128) return 'owner';
  if (typeof o.cellId !== 'string' || o.cellId.length < 1 || o.cellId.length > 64) return 'cell';
  if (!Number.isSafeInteger(o.sectionBudgetMs) || o.sectionBudgetMs < 1 || o.sectionBudgetMs > 60000) return 'budget';
  if (o.op === 'reattest-commit') {
    if (!haChiaviEsatte(o, REQ_COMMIT_KEYS)) return 'request';
    return validaCommit(o.commit);
  }
  return null;
}

function lockTenuto(lockPath) {
  if (typeof lockPath !== 'string' || !lockPath) return false;
  let nomi;
  try { nomi = fs.readdirSync('/proc/self/fd'); } catch (_) { return false; }
  for (const n of nomi) {
    try {
      if (fs.readlinkSync(path.join('/proc/self/fd', n)) === lockPath) return true;
    } catch (_) { /* fd chiuso nel frattempo */ }
  }
  return false;
}

function recordStesso(dato, req, conLancio) {
  if (!dato || dato.v !== 1 || dato.root !== req.root) return false;
  if (dato.ownerInstanceId !== req.ownerInstanceId || dato.cellId !== req.cellId) return false;
  if (conLancio && dato.launchId !== req.launchId) return false;
  return true;
}

function leggiFileNoFollow(file, fsImpl, checkMode) {
  let fd = null;
  try {
    fd = fsImpl.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fsImpl.fstatSync(fd);
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (!st || !st.isFile() || (checkMode && (st.mode & 0o077) !== 0)) return null;
    if (uid !== null && typeof st.uid === 'number' && st.uid !== uid) return null;
    const buf = fsImpl.readFileSync(fd);
    const stNome = fsImpl.lstatSync(file);
    if (!stNome || stNome.isSymbolicLink() || stNome.dev !== st.dev || stNome.ino !== st.ino) return null;
    return { st, buf };
  } catch (_) { return null; } finally {
    if (fd !== null) { try { fsImpl.closeSync(fd); } catch (_) {} }
  }
}

function verificaFlockHost(c, fsImpl, procFs) {
  let stLock;
  try { stLock = fsImpl.lstatSync(c.lockFilePath); } catch (_) { return false; }
  if (!stLock || stLock.isSymbolicLink() || !stLock.isFile() || stLock.dev !== c.lockDev || stLock.ino !== c.lockIno) return false;
  const d = BigInt(c.lockDev);
  const major = Number(((d >> 8n) & 0xfffn) | ((d >> 32n) & 0xfffff000n));
  const minor = Number((d & 0xffn) | ((d >> 12n) & 0xffffff00n));
  const inoAtteso = String(c.lockIno);
  const pid = c.peer.pid;
  let fds;
  try { fds = procFs.readdirSync(`/proc/${pid}/fd`); } catch (_) { return false; }
  if (!Array.isArray(fds)) return false;
  const reLock = /^\s*lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+([0-9a-fA-F]+):([0-9a-fA-F]+):(\d+)\s+/;
  for (const fd of fds) {
    if (typeof fd !== 'string' || !/^\d+$/.test(fd)) continue;
    let fdSt;
    try { fdSt = procFs.statSync(`/proc/${pid}/fd/${fd}`); } catch (_) { continue; }
    if (!fdSt || fdSt.dev !== c.lockDev || fdSt.ino !== c.lockIno) continue;
    let info;
    try { info = procFs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8'); } catch (_) { continue; }
    if (typeof info !== 'string') continue;
    for (const riga of info.split('\n')) {
      const m = reLock.exec(riga);
      if (!m || Number(m[1]) !== pid) continue;
      if (parseInt(m[2], 16) !== major || parseInt(m[3], 16) !== minor || m[4] !== inoAtteso) continue;
      let dopo;
      try { dopo = fsImpl.lstatSync(c.lockFilePath); } catch (_) { return false; }
      return !!dopo && !dopo.isSymbolicLink() && dopo.isFile() && dopo.dev === c.lockDev && dopo.ino === c.lockIno;
    }
  }
  return false;
}

function parseStatPeer(testo) {
  if (typeof testo !== 'string') return null;
  const fine = testo.lastIndexOf(')');
  if (fine < 0) return null;
  const campi = testo.slice(fine + 2).trim().split(/\s+/);
  if (campi.length < 20) return null;
  return {
    prefisso: testo.slice(0, fine + 1),
    stato: campi[0],
    ppid: campi[1],
    pgid: Number(campi[2]),
    sid: Number(campi[3]),
    startTicks: String(Number(campi[19])),
  };
}

function verificaPeerVivoKernel(peer, procFs) {
  let prima;
  try { prima = parseStatPeer(procFs.readFileSync(`/proc/${peer.pid}/stat`, 'utf8')); } catch (_) { return false; }
  if (!prima || prima.stato === 'Z') return false;
  if (prima.pgid !== peer.pgid || prima.sid !== peer.sid || prima.startTicks !== peer.startTicks) return false;
  try {
    const riga = procFs.readFileSync(`/proc/${peer.pid}/status`, 'utf8').split('\n').find((r) => r.startsWith('Uid:'));
    if (!riga || Number(riga.trim().split(/\s+/)[2]) !== peer.uid) return false;
  } catch (_) { return false; }
  try {
    if (String(procFs.statSync(`/proc/${peer.pid}/ns/pid`).ino) !== peer.pidNamespaceInode) return false;
  } catch (_) { return false; }
  try {
    if (procFs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() !== peer.bootId) return false;
  } catch (_) { return false; }
  let dopo;
  try { dopo = parseStatPeer(procFs.readFileSync(`/proc/${peer.pid}/stat`, 'utf8')); } catch (_) { return false; }
  return !!dopo && dopo.stato !== 'Z' && dopo.prefisso === prima.prefisso && dopo.ppid === prima.ppid
    && dopo.pgid === peer.pgid && dopo.sid === peer.sid && dopo.startTicks === peer.startTicks;
}

function verificaDirPrivata(dirPath, dev, ino, uid, fsImpl) {
  let st;
  try { st = fsImpl.lstatSync(dirPath); } catch (_) { return false; }
  if (!st || st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o777) !== 0o700) return false;
  if (typeof st.uid === 'number' && st.uid !== uid) return false;
  return st.dev === dev && st.ino === ino;
}

function verificaSocketHost(canon, c, fsImpl) {
  let st;
  try { st = fsImpl.lstatSync(path.join(canon, 'server', '.vl', 'control.sock')); } catch (_) { return false; }
  if (!st || st.isSymbolicLink() || typeof st.isSocket !== 'function' || !st.isSocket()) return false;
  if ((st.mode & 0o077) !== 0) return false;
  if (typeof st.uid === 'number' && st.uid !== c.peer.uid) return false;
  return st.dev === c.sockDev && st.ino === c.sockIno;
}

function eseguiReattestCommit(req, base, dir, hash, canon, inizio, deps) {
  const fsImpl = (deps && deps.fsImpl) || fs;
  const procFs = (deps && deps.procFs) || fs;
  const errCommit = validaCommit(req.commit);
  if (errCommit) return { ...base, ok: false, outcome: 'refused', code: errCommit };
  const abort = (code) => ({ ...base, ok: false, outcome: 'aborted', code });
  const c = req.commit;
  if (c.lockFilePath !== path.join(canon, 'server', '.vl', 'lock')
    || path.join(path.dirname(c.ctxPath), 'state', 'vl', 'host-v1') !== canon) {
    return abort('ROOT_MISMATCH');
  }
  // 1. Lease first (full dev/ino/sha256 fingerprint + kind === 'lease'), then reserve absent.
  const leaseFile = leggiFileNoFollow(nome(dir, hash, 'lease'), fsImpl, true);
  if (!leaseFile || leaseFile.st.dev !== c.leaseDev || leaseFile.st.ino !== c.leaseIno
    || sha256(leaseFile.buf) !== c.leaseSha256) {
    return abort('LEASE');
  }
  let lease;
  try { lease = JSON.parse(leaseFile.buf.toString('utf8')); } catch (_) { return abort('LEASE'); }
  if (!lease || lease.kind !== 'lease' || lease.released === true || !recordStesso(lease, req, true)) {
    return abort('LEASE');
  }
  try {
    fsImpl.lstatSync(nome(dir, hash, 'reserve'));
    return abort('RESERVE');
  } catch (e) {
    if (!e || e.code !== 'ENOENT') return abort('RESERVE');
  }
  // 2. Full host-context.json fingerprint + prepared temp file intact.
  const ctxFile = leggiFileNoFollow(c.ctxPath, fsImpl, false);
  if (!ctxFile || ctxFile.st.dev !== c.ctxDev || ctxFile.st.ino !== c.ctxIno || sha256(ctxFile.buf) !== c.ctxSha256) {
    return abort('CONTEXT_CHANGED');
  }
  const tmpFile = leggiFileNoFollow(c.tmpPath, fsImpl, true);
  if (!tmpFile || sha256(tmpFile.buf) !== c.tmpSha256) return abort('TEMP_CHANGED');
  // 3. Membership layout (root, server, .vl, control.sock) via lstat no-follow.
  if (!verificaDirPrivata(canon, c.rootDev, c.rootIno, c.peer.uid, fsImpl)
    || !verificaDirPrivata(path.join(canon, 'server'), c.serverDev, c.serverIno, c.peer.uid, fsImpl)
    || !verificaDirPrivata(path.join(canon, 'server', '.vl'), c.vlDev, c.vlIno, c.peer.uid, fsImpl)) {
    return abort('LAYOUT');
  }
  if (!verificaSocketHost(canon, c, fsImpl)) return abort('SOCKET_CHANGED');
  // 4. Host FLOCK WRITE still held by observed PID on unchanged lock inode.
  if (!verificaFlockHost(c, fsImpl, procFs)) return abort('HOST_LOCK');
  // 5. Observed PID re-read from kernel: same birth, leader, alive, non-zombie.
  if (!verificaPeerVivoKernel(c.peer, procFs)) return abort('PEER_CHANGED');
  // 6. Re-verify control.sock inode after lock+peer checks (binds verified peer to socket).
  if (!verificaSocketHost(canon, c, fsImpl)) return abort('SOCKET_CHANGED');
  if (Number(process.hrtime.bigint() / 1000000n) - inizio > req.sectionBudgetMs) return abort('BUDGET');
  puntoProva('prima-rename');
  // 7. Atomic rename while holding the claim flock.
  try { fsImpl.renameSync(c.tmpPath, c.ctxPath); } catch (_) { return abort('RENAME'); }
  // 8. Directory fsync after rename; failure is uncertain (context already replaced).
  try {
    const fdDir = fsImpl.openSync(path.dirname(c.ctxPath), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { fsImpl.fsyncSync(fdDir); } finally { fsImpl.closeSync(fdDir); }
  } catch (_) {
    return { ...base, ok: false, outcome: 'uncertain', code: 'FSYNC_DIR' };
  }
  return { ...base, ok: true, outcome: 'committed' };
}

function eseguiSezione(req, deps) {
  const base = { v: 1, requestId: req.requestId, lockHeld: false };
  const inizio = Number(process.hrtime.bigint() / 1000000n);
  const canon = canonicaRadice(req.root);
  if (!canon || canon !== req.root) return { ...base, ok: false, outcome: 'refused', code: 'ROOT' };
  if (Number(process.hrtime.bigint() / 1000000n) - inizio > req.sectionBudgetMs) {
    return { ...base, ok: false, outcome: 'refused', code: 'BUDGET' };
  }
  const hash = hashRadice(canon);
  const dir = req.claimsDir;
  if (req.op === 'reattest-commit') {
    return eseguiReattestCommit(req, base, dir, hash, canon, inizio, deps);
  }
  if (fs.existsSync(nome(dir, hash, 'reserve'))) {
    return { ...base, ok: false, outcome: 'uncertain', code: 'RESERVE' };
  }
  if (req.op === 'inspect') {
    const own = leggiJson(nome(dir, hash, 'own'));
    const lease = leggiJson(nome(dir, hash, 'lease'));
    if (own.stato === 'corrotto' || own.stato === 'errore' || lease.stato === 'corrotto' || lease.stato === 'errore') {
      return { ...base, ok: false, outcome: 'uncertain', code: 'CORRUPT' };
    }
    return {
      ...base, ok: true, outcome: 'inspected',
      own: own.stato === 'presente' ? own.dato : null,
      lease: lease.stato === 'presente' ? lease.dato : null,
    };
  }
  if (req.op === 'claim') {
    const own = leggiJson(nome(dir, hash, 'own'));
    if (own.stato === 'corrotto' || own.stato === 'errore') {
      return { ...base, ok: false, outcome: 'uncertain', code: 'CORRUPT' };
    }
    if (own.stato === 'presente' && !recordStesso(own.dato, req, false)) {
      return { ...base, ok: false, outcome: 'collision', code: 'VL_ROOT_COLLISION' };
    }
    const lease = leggiJson(nome(dir, hash, 'lease'));
    if (lease.stato === 'corrotto' || lease.stato === 'errore') {
      return { ...base, ok: false, outcome: 'uncertain', code: 'CORRUPT' };
    }
    if (lease.stato === 'presente' && !recordStesso(lease.dato, req, true)) {
      return { ...base, ok: false, outcome: 'collision', code: 'VL_ROOT_COLLISION' };
    }
    puntoProva('dopo-lettura');
    if (own.stato === 'assente') {
      const pub = pubblica(dir, hash, 'own', {
        v: 1, kind: 'own', root: canon, ownerInstanceId: req.ownerInstanceId, cellId: req.cellId,
      });
      if (pub.esito === 'esiste') return { ...base, ok: false, outcome: 'collision', code: 'VL_ROOT_COLLISION' };
      if (pub.esito !== 'pubblicato') {
        if (pub.esito === 'incerto') riservaIncerta(dir, hash, { v: 1, kind: 'reserve', op: 'claim', launchId: req.launchId, root: canon });
        return { ...base, ok: false, outcome: pub.esito === 'incerto' ? 'uncertain' : 'refused', code: pub.code || 'PUBLISH' };
      }
    }
    if (lease.stato === 'assente') {
      const pub = pubblica(dir, hash, 'lease', {
        v: 1, kind: 'lease', root: canon, ownerInstanceId: req.ownerInstanceId,
        cellId: req.cellId, launchId: req.launchId,
      });
      if (pub.esito === 'esiste') return { ...base, ok: false, outcome: 'collision', code: 'VL_ROOT_COLLISION' };
      if (pub.esito !== 'pubblicato') {
        if (pub.esito === 'incerto') riservaIncerta(dir, hash, { v: 1, kind: 'reserve', op: 'claim', launchId: req.launchId, root: canon });
        return { ...base, ok: false, outcome: pub.esito === 'incerto' ? 'uncertain' : 'refused', code: pub.code || 'PUBLISH' };
      }
    }
    return { ...base, ok: true, outcome: 'claimed' };
  }
  const lease = leggiJson(nome(dir, hash, 'lease'));
  if (lease.stato === 'corrotto' || lease.stato === 'errore') {
    return { ...base, ok: false, outcome: 'uncertain', code: 'CORRUPT' };
  }
  // `not-held` NON e' un'unica cosa: una lease ASSENTE (mai presa o gia'
  // rilasciata: il rilascio e' ripetibile) e una lease di UN ALTRO (altro
  // launchId, owner o cella) sono casi opposti. Sotto il lock della claim si
  // distinguono: l'assenza prosegue, il mismatch blocca e non e' mai
  // un'assenza.
  if (lease.stato === 'assente') {
    return { ...base, ok: true, outcome: 'not-held' };
  }
  if (!recordStesso(lease.dato, req, true)) {
    return { ...base, ok: false, outcome: 'mismatch', code: 'VL_ROOT_COLLISION' };
  }
  puntoProva('dopo-lettura');
  const intent = pubblica(dir, hash, 'reserve', {
    v: 1, kind: 'reserve', op: 'release', launchId: req.launchId, root: canon,
  });
  if (intent.esito !== 'pubblicato' && intent.esito !== 'esiste') {
    return { ...base, ok: false, outcome: 'uncertain', code: intent.code || 'RESERVE' };
  }
  // Protocollo di rilascio write-ahead: la riserva resta su disco PER TUTTA
  // la mutazione e il nome .lease resta occupato (record vero, poi tombstone)
  // finche' la rimozione del record non e' committata. Ogni confine e'
  // syncato prima di procedere; un fallimento a qualunque confine lascia
  // SU DISCO una barriera gia' persistente (la riserva) invece di promettere
  // un'esclusione da ricreare con I/O best-effort dopo averla tolta.
  puntoProva('prima-unlink-lease');
  const toltoLease = togliSync(dir, hash, 'lease');
  if (toltoLease === 'UNLINK') {
    return { ...base, ok: false, outcome: 'uncertain', code: 'UNLINK' };
  }
  if (toltoLease === 'FSYNC_DIR') {
    return { ...base, ok: false, outcome: 'uncertain', code: 'FSYNC_DIR' };
  }
  try {
    scriviTomba(dir, hash, {
      v: 1, kind: 'lease', released: true, root: canon,
      ownerInstanceId: req.ownerInstanceId, cellId: req.cellId, launchId: req.launchId,
    });
  } catch (e) {
    return { ...base, ok: false, outcome: 'uncertain', code: (e && e.code) || 'TOMBSTONE' };
  }
  puntoProva('dopo-tomba');
  const toltaTomba = togliSync(dir, hash, 'lease');
  if (toltaTomba === 'UNLINK') {
    return { ...base, ok: false, outcome: 'uncertain', code: 'UNLINK' };
  }
  if (toltaTomba === 'FSYNC_DIR') {
    return { ...base, ok: false, outcome: 'uncertain', code: 'FSYNC_DIR' };
  }
  // Punto di commit: l'assenza del record lease e' durevole. Da qui in poi
  // la root e' davvero libera e un errore successivo e' solo pulizia della
  // riserva: si dichiara cosi', senza restituire un uncertain che prometta
  // un'esclusione che non esiste piu'.
  const toltaRiserva = togliSync(dir, hash, 'reserve');
  if (toltaRiserva === 'UNLINK') {
    return { ...base, ok: false, outcome: 'uncertain', code: 'RESERVE' };
  }
  if (toltaRiserva === 'FSYNC_DIR') {
    return { ...base, ok: true, outcome: 'released', code: 'RESERVE_CLEANUP' };
  }
  return { ...base, ok: true, outcome: 'released' };
}

function leggiRichiesta(budgetMs) {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    let chiuso = false;
    const finisci = (errore, dato) => {
      if (chiuso) return;
      chiuso = true;
      clearTimeout(limite);
      process.stdin.removeAllListeners('data');
      process.stdin.removeAllListeners('end');
      process.stdin.removeAllListeners('error');
      resolve(errore ? { errore } : { dato });
    };
    const limite = setTimeout(() => finisci('BUDGET'), budgetMs);
    const unaRiga = () => {
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return { errore: 'EOF_PARZIALE' };
      const resto = buf.slice(nl + 1);
      if (resto.some((b) => b !== 0x0a)) return { errore: 'EXTRA' };
      try {
        return { dato: JSON.parse(buf.slice(0, nl).toString('utf8')) };
      } catch (_) {
        return { errore: 'JSON' };
      }
    };
    process.stdin.on('data', (chunk) => {
      const pezzo = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      buf = Buffer.concat([buf, pezzo]);
      if (buf.length > CAP_RIGA) finisci('CAP');
    });
    process.stdin.on('end', () => {
      if (buf.length === 0) { finisci('EOF'); return; }
      const letto = unaRiga();
      finisci(letto.errore || null, letto.dato);
    });
    process.stdin.on('error', () => finisci('EOF'));
  });
}

async function main() {
  const letto = await leggiRichiesta(5000);
  if (letto.errore || !letto.dato) {
    rispondi({ v: 1, ok: false, outcome: 'refused', code: letto.errore || 'EOF', requestId: null, lockHeld: false });
    return 0;
  }
  const err = validaRichiesta(letto.dato);
  if (err) {
    rispondi({ v: 1, ok: false, outcome: 'refused', code: err, requestId: letto.dato.requestId || null, lockHeld: false });
    return 0;
  }
  const tenuto = lockTenuto(letto.dato.lockPath);
  if (!tenuto) {
    rispondi({ v: 1, ok: false, outcome: 'refused', code: 'LOCK_FD_ABSENT', requestId: letto.dato.requestId, lockHeld: false });
    return 0;
  }
  const esito = eseguiSezione(letto.dato);
  esito.lockHeld = true;
  rispondi(esito);
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch(() => { process.exitCode = 1; });
}

module.exports = {
  canonicaRadice, hashRadice, eseguiSezione, validaRichiesta, CONFLICT_CODE, pubblicare: pubblica,
  pubblicaEsclusiva,
};

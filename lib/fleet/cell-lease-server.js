'use strict';

// LeaseManager lato server per il lease del supervisore di una cella Live host.
//
// Fetta 2b: l'autenticazione del reconnect e' un proof HMAC
// firmato con un verifier PER-INSTALLAZIONE — la capability statica condivisa
// Della 2a e' REVOCATA, non affiancata (/). Solo il server conosce il
// Segreto; il supervisore presenta un proof firmato con claims ed expiry (
// issuedAt+60s). Il proof supervisore arriva al detentore sul canale lease
// (on attach and on every refresh) and never transits to the child.
//
// Storage per-cella: un file per cella in <run>/cell-leases/. Il
// refresh di una cella rilegge e riscrive SOLO il proprio file: scompare la
// read-modify-write dell'intero store condiviso, la race su di essa e
// l'amplificazione O(N^2) misurata in 2a (N letture + N scritture complete
// per ciclo di 20s). L'invariante di recovery post-restart e' preservato ed
// affinato: un file corrotto salta solo la propria cella, non lo store intero
// (closed with tests). Per-cell state JSON uses <sanitizeCell(cellId)>.json
// under <run>/cell-leases/, while the lease Unix domain socket validates
// CELL_ID_RE first and keeps legacy cell-<cellId>.sock whenever it fits the
// platform sun_path UTF-8 byte budget (otherwise cell~<32hex>.sock).
//
// Key rotation (suspended by declared choice): finche' la finestra di
// sovrapposizione non e' fissata la chiave NON ruota; la verifica interroga
// comunque la LISTA delle chiavi vive (oggi una) perche' quella e' la forma
// Richiesta da quando la rotazione sara' attivata. Fail-closed sulla
// Verifica; lo stato durevole non contiene mai il segreto, solo
// Identificativo e impronta nel meta del verifier; la verifica rende
// Osservabile quale chiave ha firmato (via log del keyId).
//
// Side effect isolati e iniettabili (seams) per testabilita', come altrove nel
// fleet (cell-exec.js, launch-broker.js). Protocollo sul socket lease:
// line-oriented JSON, un messaggio per riga.
// Supervisor -> server: {"type":"generation","generation":..}
//   supervisor -> server: {"type":"refresh"}
//   supervisor -> server: {"type":"reconnect","generation":..,"proof":{..}}
//   server     -> supervisor: {"type":"lease","leaseId":..,"proof":{..}}
//                          | {"type":"ack","proof":{..}} | {"type":"deny"}

const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const L = require('./cell-lease.js');
const { runtimeDir, ensureRuntimeDir } = require('./launch-broker.js');
const { loadOrCreateVerifier, signProof, verifyProof, PROOF_TTL_MS } = require('./lease-verifier.js');
const { validDaemonChallenge, validVerifyExpected } = require('./lease-client.js');
const controlProtocol = require('./control-protocol.js');
const promptSnapshot = require('./prompt-snapshot.js');
const { createLeaseLog } = require('./lease-log.js');
const { createJtiRegistry } = require('./lease-jti.js');
const processIdentity = require('./process-identity.js');

const PIATTAFORME_PROCFS = new Set(['linux', 'android']);
const POLL_MS_PROCFS = 20;
const POLL_MS_DARWIN = 100;
// Dominio della firma del legame del controllo persistito (HMAC della chiave per
// installazione: un file alterato non riarma nulla).
const CONTROL_BINDING_DOMAIN = 'nexuscrew-cell-control-binding-v1';

function procfsStatZombie(stat) {
  if (typeof stat !== 'string') return false;
  const idx = stat.lastIndexOf(')');
  if (idx < 0) return false;
  const dopo = stat.slice(idx + 1);
  if (!dopo.startsWith(' ')) return false;
  const state = dopo.slice(1).split(' ')[0];
  return state === 'Z' || state === 'X';
}

function statoDaIdentita(identita, statProcfs = null) {
  if (!identita || typeof identita !== 'object') return { stato: 'ignoto' };
  if (identita.esito === 'assente') return { stato: 'terminato' };
  if (identita.esito === 'indeterminata') return { stato: 'ignoto' };
  if (identita.esito === 'presente') {
    if (identita.stato === 'zombie' || procfsStatZombie(statProcfs)) {
      return { stato: 'terminato' };
    }
    if (Number.isSafeInteger(identita.nascita) && identita.nascita > 0) {
      return { stato: 'vivo', starttime: identita.nascita };
    }
    return { stato: 'ignoto' };
  }
  return { stato: 'ignoto' };
}

function sanitizeCell(cellId) {
  return String(cellId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
}

function leaseStateDir(cfg = {}) {
  return cfg.leaseStateDir || path.join(runtimeDir(cfg), 'cell-leases');
}

function cellStateFile(cfg = {}, cellId) {
  return path.join(leaseStateDir(cfg), `${sanitizeCell(cellId)}.json`);
}

// cellId ammesso dalle API child: stessa forma usata dalle route fleet.
const CELL_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
function validCellId(cellId) { return typeof cellId === 'string' && CELL_ID_RE.test(cellId); }

const SUN_PATH_LIMIT_LINUX = 107;
const SUN_PATH_LIMIT_DARWIN = 103;
const SHORT_SOCKET_DIGEST_RE = /^[a-f0-9]{32}$/;

/**
 * Return the conservative usable sockaddr_un.sun_path UTF-8 byte budget
 * (103 B on macOS/darwin, 107 B on Linux/Android, excluding the NUL terminator).
 */
function socketPathLimit(platform = process.platform) {
  return platform === 'darwin' ? SUN_PATH_LIMIT_DARWIN : SUN_PATH_LIMIT_LINUX;
}

/**
 * Deterministically resolve the lease Unix socket path inside `dir` for a validated cellId.
 * Keeps `cell-<cellId>.sock` byte-identical when its UTF-8 byte length fits the platform
 * `sun_path` budget; otherwise maps to `cell~<32hex>.sock` via SHA-256 of the full cellId.
 */
function resolveStablePath(dir, cellId, { platform = process.platform, digestFn } = {}) {
  if (!validCellId(cellId)) {
    return { ok: false, reason: 'invalid-cell-id' };
  }
  const limit = socketPathLimit(platform);
  if (typeof dir !== 'string' || !dir) {
    return { ok: false, reason: 'invalid-dir', bytes: 0, limit };
  }
  const legacyPath = path.join(dir, `cell-${cellId}.sock`);
  const legacyBytes = Buffer.byteLength(legacyPath, 'utf8');
  if (legacyBytes <= limit) {
    return { ok: true, path: legacyPath, mode: 'legacy', bytes: legacyBytes, limit };
  }
  const rawDigest = typeof digestFn === 'function'
    ? digestFn(cellId)
    : crypto.createHash('sha256').update(cellId, 'utf8').digest('hex').slice(0, 32);
  if (typeof rawDigest !== 'string' || !SHORT_SOCKET_DIGEST_RE.test(rawDigest)) {
    return { ok: false, reason: 'digest-invalid' };
  }
  const shortPath = path.join(dir, `cell~${rawDigest}.sock`);
  const shortBytes = Buffer.byteLength(shortPath, 'utf8');
  if (shortBytes > limit) {
    return { ok: false, reason: 'path-too-long', bytes: shortBytes, limit };
  }
  return { ok: true, path: shortPath, mode: 'short', bytes: shortBytes, limit };
}

// Il formato che il runtime produce per un'identity.
// Condiviso da loadPersisted (primo ingresso, al boot) e track (secondo
// ingresso): la validazione e' UNA, non due copie da tenere allineate.
const EPOCH_RE = /^[a-f0-9]{16}$/;

// Confine del consumo: un proof e' consumato UNA volta, IN-PROCESS. Il
// registro dei jti muore col processo server: dopo un restart un proof non
// ancora scaduto puo' ripresentarsi (la firma e l'expiry restano il gate).
// Garanzia piu' forte (single-use cross-restart) NON promessa dal contratto.
const JTI_CAP = 4096;
const CHALLENGE_FRAME_LIMIT = 8 * 1024;
// Cap of the prepare requests waiting for an ack in an entry and epoch: the
// request past it is refused before the write.
const MAX_PREPARE_PENDING = 64;

function createLeaseManager(cfg = {}, seams = {}) {
  const dir = runtimeDir(cfg);
  const stateDir = leaseStateDir(cfg);
  const now = seams.now || Date.now;
  const setTimer = seams.setTimeout || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = seams.clearTimeout || ((t) => { if (t) clearTimeout(t); });
  // Orologio MONOTONO per le scadenze della consultazione del proprietario:
  // un timer in ritardo non allunga il limite.
  const monoNow = seams.monotonicNow || (() => Number(process.hrtime.bigint() / 1000000n));
  const netImpl = seams.net || net;
  const fsImpl = seams.fs || fs;
  const platform = seams.platform !== undefined
    ? seams.platform
    : (cfg && cfg.platform !== undefined ? cfg.platform : process.platform);
  const processIdentityImpl = (seams.processIdentity && typeof seams.processIdentity === 'object')
    ? seams.processIdentity
    : ((cfg && cfg.processIdentity && typeof cfg.processIdentity === 'object') ? cfg.processIdentity : processIdentity);
  const kill0Impl = typeof seams.kill0 === 'function'
    ? seams.kill0
    : (cfg && typeof cfg.kill0 === 'function' ? cfg.kill0 : undefined);
  const execPsImpl = typeof seams.execPs === 'function'
    ? seams.execPs
    : (cfg && typeof cfg.execPs === 'function' ? cfg.execPs : undefined);
  const risolviPollMs = (requested) => {
    const base = Number.isSafeInteger(requested) && requested > 0
      ? requested
      : (platform === 'darwin' ? POLL_MS_DARWIN : POLL_MS_PROCFS);
    return platform === 'darwin' ? Math.max(POLL_MS_DARWIN, base) : base;
  };
  const defaultPollMs = risolviPollMs(
    seams.pollMs !== undefined ? seams.pollMs : (cfg ? cfg.pollMs : undefined),
  );
  const procDisponibile = () => {
    if (typeof seams.procDisponibile === 'function') return Boolean(seams.procDisponibile());
    if (
      typeof seams.leggiStato === 'function'
      || typeof seams.leggiStarttime === 'function'
      || typeof seams.leggiIdentitaProc === 'function'
    ) return true;
    if (platform === 'darwin') return true;
    if (!PIATTAFORME_PROCFS.has(platform)) return false;
    try {
      return fsImpl.existsSync('/proc/self/stat');
    } catch (_) {
      return false;
    }
  };
  const leggiStatoProc = (pid) => {
    if (platform === 'darwin') {
      const identita = processIdentityImpl.leggiIdentitaProc(pid, {
        platform: 'darwin',
        ...(kill0Impl ? { kill0: kill0Impl } : {}),
        ...(execPsImpl ? { execPs: execPsImpl } : {}),
      });
      return statoDaIdentita(identita);
    }
    if (PIATTAFORME_PROCFS.has(platform)) {
      let statLetto = null;
      let esrchLetto = false;
      const identita = processIdentityImpl.leggiIdentitaProc(pid, {
        platform,
        fs: fsImpl,
        leggiStat: (p) => {
          try {
            statLetto = fsImpl.readFileSync(p, 'utf8');
            return statLetto;
          } catch (e) {
            if (e && e.code === 'ESRCH') esrchLetto = true;
            throw e;
          }
        },
      });
      if (esrchLetto && identita && identita.esito === 'indeterminata') {
        try {
          if (fsImpl.existsSync('/proc/self/stat')) return { stato: 'terminato' };
        } catch (_) { /* fail-closed */ }
      }
      return statoDaIdentita(identita, statLetto);
    }
    return { stato: 'ignoto' };
  };
  const leggiStato = (pid) => {
    if (typeof seams.leggiStato === 'function') return seams.leggiStato(pid);
    if (typeof seams.leggiIdentitaProc === 'function') {
      return statoDaIdentita(seams.leggiIdentitaProc(pid, { platform }));
    }
    if (typeof seams.leggiStarttime === 'function') {
      const res = seams.leggiStarttime(pid);
      if (res === null) return { stato: 'terminato' };
      if (typeof res === 'object' && res && res.stato) return res;
      if (Number.isFinite(res)) return { stato: 'vivo', starttime: res };
      return { stato: 'ignoto' };
    }
    return leggiStatoProc(pid);
  };
  // Diagnostica del lease: sink ESPLICITO (cfg.leaseLog) con contratto redatto,
  // non il cfg.log globale. Con sink assente tutto tace; con sink guasto ogni
  // scrittura e' assorbita (il lease non cambia esito).
  const leaseLog = createLeaseLog({ write: cfg.leaseLog, detail: cfg.leaseDetail === true });
  const identityAuthority = cfg.identityAuthority || null;
  // Ascoltatori del canale di controllo. Il cfg storico resta il
  // primo; il runtime ne aggiunge uno senza sostituirlo. L'ammissione di un
  // frame non e' l'esito del down.
  const ascoltatoriControl = [];
  if (typeof cfg.onControlFrame === 'function') ascoltatoriControl.push(cfg.onControlFrame);

  // cellId -> entry:
  //   { launchEpoch, stablePath, stableServer, lease, socket, graceTimer, graceDeadline, lastCommit }
  // lease/socket/lastCommit vivono in memoria (persi al restart); launchEpoch/
  // GraceDeadline sono anche persistiti PER CELLA. lastCommit è il frutto
  // Dell'ultimo commitBound riuscito: t/deadline/issuedAt da cui derivare
  // i proof senza rileggere il clock. Su disco, accanto a launchEpoch e
  // graceDeadline, sta anche il legame del controllo {launchId, tokenHash,
  // epoch, mac}: l'hash del token e' MATERIALE DI AUTENTICAZIONE del canale di
  // controllo (il protocollo ammette un frame proprio su quell'hash, mai sul
  // token) e va protetto come una credenziale: file per cella a 0600 nella
  // radice privata della runtime, mai loggato ne' esposto. Non e' la prova
  // HMAC del reconnect, che vive nel supervisore e di cui qui si verifica la
  // firma. Il token di lancio in chiaro non sta ne' in entry ne' su disco.
  const cells = new Map();
  let closed = false;
  let closeInitiated = false;
  let closeDrainPromise = null;
  let closeDrainResolve = null;
  let closeDrainSettled = false;
  let openSeq = 0;
  let closeFailures = 0;
  let residualHistoryCount = 0;
  const recordedResidualTokens = new Set();
  // Owned UDS servers and accepted/adopted transport sockets tracked until
  // their physical 'close' events arrive.
  const trackedServers = new Map(); // server -> { server, closeEmitted, closeRequested, closeFailed, attestable, nonAttestableCounted }
  const trackedSockets = new Map(); // socket -> { socket, closeEmitted, destroyRequested, destroyFailed, attestable }
  // sp -> { cellId, opToken, source, persistent }
  const endpointOwners = new Map();
  // opToken -> { opToken, cellId, sp, server, priorOwner, serverClosed, serverEmittedClose, listenCompleted, finishRequestedAfterAbort, logicalSettled, physicalSettled, abortedByClose, residualUnknown, abortLogical }
  const inFlightOpens = new Map();
  // opToken -> { opToken, cellId, sp, server, sockDev, sockIno, serverClosed, unlinked, closeHooked, state }
  const unresolvedOpens = new Map();

  function hasDrainingWork() {
    for (const openRec of inFlightOpens.values()) {
      if (!openRec.physicalSettled && !openRec.residualUnknown) return true;
    }
    for (const unres of unresolvedOpens.values()) {
      if (unres.state === 'pending-at-close') return true;
    }
    for (const srvRec of trackedServers.values()) {
      if (!srvRec.closeEmitted && srvRec.attestable && !srvRec.closeFailed) return true;
    }
    for (const sockRec of trackedSockets.values()) {
      if (!sockRec.closeEmitted && sockRec.attestable && !sockRec.destroyFailed) return true;
    }
    return false;
  }

  let closeFinalizeQueued = false;

  function finalizeWhenClosed() {
    closeFinalizeQueued = false;
    if (!closed || closeDrainSettled || !closeDrainResolve) return;
    if (hasDrainingWork()) return;
    closeDrainSettled = true;
    closeDrainResolve(closeSnapshotCounts());
  }

  function maybeResolveWhenClosed() {
    if (!closed || closeDrainSettled || !closeDrainResolve) return;
    if (hasDrainingWork()) return;
    if (closeFinalizeQueued) return;
    // Defer finalization past synchronous close listeners/callbacks in this dispatch
    // so errors and residuals recorded after the initial 'close' observer are included.
    closeFinalizeQueued = true;
    queueMicrotask(finalizeWhenClosed);
  }

  function registerOwnedServer(server) {
    if (!server) return null;
    const existing = trackedServers.get(server);
    if (existing) return existing;
    const attestable = typeof server.once === 'function';
    const rec = {
      server,
      closeEmitted: false,
      closeRequested: false,
      closeFailed: false,
      closeFailureCounted: false,
      attestable,
      nonAttestableCounted: false,
    };
    trackedServers.set(server, rec);
    if (attestable) {
      server.once('close', () => {
        rec.closeEmitted = true;
        trackedServers.delete(server);
        maybeResolveWhenClosed();
      });
    }
    return rec;
  }

  function recordCloseFailureOnce(rec) {
    if (!rec) return;
    rec.closeFailed = true;
    if ((closed || closeInitiated) && !rec.closeFailureCounted) {
      rec.closeFailureCounted = true;
      closeFailures += 1;
    }
  }

  function requestServerClose(server, { allowNotRunning = false, onError = null } = {}) {
    if (!server) return { ok: true, closeThrew: false };
    const rec = registerOwnedServer(server);
    if (rec.closeEmitted) return { ok: !rec.closeFailed, closeThrew: false };
    if (!rec.attestable) {
      if (!rec.nonAttestableCounted) {
        rec.nonAttestableCounted = true;
        recordCloseFailureOnce(rec);
      }
      if (typeof onError === 'function') onError(new Error('cell-lease: server is not attestable'));
      maybeResolveWhenClosed();
      return { ok: false, closeThrew: true };
    }
    if (rec.closeRequested) {
      if (rec.closeFailed && (closed || closeInitiated) && !rec.closeFailureCounted) {
        rec.closeFailureCounted = true;
        closeFailures += 1;
      }
      return { ok: !rec.closeFailed, closeThrew: rec.closeFailed };
    }
    rec.closeRequested = true;
    try {
      server.close((cbErr) => {
        if (cbErr && !(allowNotRunning && cbErr.code === 'ERR_SERVER_NOT_RUNNING')) {
          recordCloseFailureOnce(rec);
          if (typeof onError === 'function') onError(cbErr);
        }
        maybeResolveWhenClosed();
      });
      return { ok: true, closeThrew: false };
    } catch (err) {
      recordCloseFailureOnce(rec);
      if (typeof onError === 'function') onError(err);
      maybeResolveWhenClosed();
      return { ok: false, closeThrew: true };
    }
  }

  function registerOwnedSocket(socket) {
    if (!socket) return null;
    const existing = trackedSockets.get(socket);
    if (existing) return existing;
    const attestable = typeof socket.once === 'function';
    const rec = {
      socket,
      closeEmitted: false,
      destroyRequested: false,
      destroyFailed: false,
      attestable,
    };
    trackedSockets.set(socket, rec);
    if (attestable) {
      socket.once('close', () => {
        rec.closeEmitted = true;
        trackedSockets.delete(socket);
        maybeResolveWhenClosed();
      });
    }
    return rec;
  }

  function destroyTrackedSocket(socket, { countFailure = false } = {}) {
    if (!socket) return true;
    const rec = registerOwnedSocket(socket);
    if (rec.closeEmitted) return true;
    if (rec.destroyRequested) return !rec.destroyFailed;
    rec.destroyRequested = true;
    if (!rec.attestable) {
      rec.destroyFailed = true;
      if (countFailure) closeFailures += 1;
      maybeResolveWhenClosed();
      return false;
    }
    if (typeof socket.destroy !== 'function') {
      rec.destroyFailed = true;
      if (countFailure) closeFailures += 1;
      maybeResolveWhenClosed();
      return false;
    }
    try {
      socket.destroy();
      return true;
    } catch (_) {
      rec.destroyFailed = true;
      if (countFailure) closeFailures += 1;
      maybeResolveWhenClosed();
      return false;
    }
  }

  function ownerRecord(sp) {
    return endpointOwners.get(sp) || null;
  }

  function ownerCellId(sp) {
    const mapped = endpointOwners.get(sp);
    return mapped ? mapped.cellId : null;
  }

  function hasPendingOpenOnPath(sp, excludeOpToken = null) {
    for (const rec of inFlightOpens.values()) {
      if (rec.sp === sp && rec.opToken !== excludeOpToken && !rec.physicalSettled) {
        return true;
      }
    }
    return false;
  }

  function releaseOwnerIfOwned(sp, opToken, restoreRec = null) {
    const cur = endpointOwners.get(sp);
    if (!cur || cur.opToken !== opToken) return false;
    if (restoreRec && restoreRec.persistent === true) {
      endpointOwners.set(sp, { ...restoreRec });
    } else {
      endpointOwners.delete(sp);
    }
    return true;
  }

  function lstatSafe(target) {
    try {
      return fsImpl.lstatSync(target);
    } catch (err) {
      return { error: err };
    }
  }

  function isValidStatId(value) {
    return (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'bigint';
  }

  function isQualifiedSocketStat(st) {
    return Boolean(
      st
      && !st.error
      && (typeof st.isSymbolicLink !== 'function' || !st.isSymbolicLink())
      && typeof st.isSocket === 'function'
      && st.isSocket()
      && isValidStatId(st.dev)
      && isValidStatId(st.ino)
    );
  }

  function trySafeUnlinkResidualPath(sp, sockDev, sockIno) {
    if (!sp) return true;
    const st = lstatSafe(sp);
    if (st && st.error) {
      return st.error.code === 'ENOENT';
    }
    if (!isValidStatId(sockDev) || !isValidStatId(sockIno)) {
      return false;
    }
    if (!isQualifiedSocketStat(st)) return false;
    if (st.dev !== sockDev || st.ino !== sockIno) {
      return false;
    }
    try {
      fsImpl.unlinkSync(sp);
      return true;
    } catch (err) {
      return Boolean(err && err.code === 'ENOENT');
    }
  }

  function settleResidualAfterServerClose(opToken, server) {
    const rec = unresolvedOpens.get(opToken);
    if (!rec || rec.server !== server) return;
    rec.serverClosed = true;
    if (closed) {
      if (rec.state === 'pending-at-close') {
        unresolvedOpens.delete(opToken);
        releaseOwnerIfOwned(rec.sp, opToken, null);
      }
      maybeResolveWhenClosed();
      return;
    }
    if (!rec.unlinked) {
      rec.unlinked = trySafeUnlinkResidualPath(rec.sp, rec.sockDev, rec.sockIno);
    }
    if (rec.serverClosed && rec.unlinked) {
      unresolvedOpens.delete(opToken);
      releaseOwnerIfOwned(rec.sp, opToken, null);
    }
    maybeResolveWhenClosed();
  }

  function recordResidual({ opToken, cellId, sp, server = null, serverClosed = false, unlinked = false, state = 'cleanup-failed' }) {
    const prev = unresolvedOpens.get(opToken);
    const st = sp ? lstatSafe(sp) : null;
    const hasDiskStat = isQualifiedSocketStat(st);
    const sockDev = prev && prev.sockDev !== undefined ? prev.sockDev : (hasDiskStat ? st.dev : null);
    const sockIno = prev && prev.sockIno !== undefined ? prev.sockIno : (hasDiskStat ? st.ino : null);
    const resolvedUnlinked = Boolean(
      unlinked
      || (prev && prev.unlinked)
      || (sp && st && st.error && st.error.code === 'ENOENT')
    );
    const rec = {
      opToken,
      cellId,
      sp,
      server: server || (prev ? prev.server : null),
      sockDev,
      sockIno,
      serverClosed: Boolean(serverClosed || (prev && prev.serverClosed)),
      unlinked: resolvedUnlinked,
      closeHooked: Boolean(prev && prev.closeHooked),
      state: (state === 'cleanup-failed' || (prev && prev.state === 'cleanup-failed'))
        ? 'cleanup-failed'
        : state,
    };
    unresolvedOpens.set(opToken, rec);
    if (!recordedResidualTokens.has(opToken)) {
      recordedResidualTokens.add(opToken);
      residualHistoryCount += 1;
    }
    if (sp) {
      endpointOwners.set(sp, { cellId, opToken, source: 'residual', persistent: true });
    }
    if (rec.server && typeof rec.server.once === 'function' && !rec.closeHooked) {
      rec.closeHooked = true;
      rec.server.once('close', () => settleResidualAfterServerClose(opToken, rec.server));
    }
    return rec;
  }

  function closeSnapshotCounts() {
    let unresolved = 0;
    for (const rec of unresolvedOpens.values()) {
      if (rec.state === 'pending-at-close' || rec.state === 'cleanup-failed') {
        unresolved += 1;
      }
    }
    const pendingServers = trackedServers.size;
    const pendingSockets = trackedSockets.size;
    const closedNow = closed === true;
    return {
      closed: closedNow,
      quiescent: (
        closedNow
        && inFlightOpens.size === 0
        && unresolved === 0
        && pendingServers === 0
        && pendingSockets === 0
        && closeFailures === 0
      ),
      pendingOpens: inFlightOpens.size,
      unresolvedOpens: unresolved,
      pendingServers,
      pendingSockets,
      closeFailures,
      historicalResiduals: residualHistoryCount,
    };
  }

  function resolveCellSocket(cellId) {
    return resolveStablePath(dir, cellId, {
      platform: seams.platform,
      digestFn: seams.socketDigest,
    });
  }

  function findPathBlocker(sp, cellId) {
    const mapped = endpointOwners.get(sp);
    if (mapped) {
      if (mapped.cellId !== cellId) {
        return { kind: 'conflict', cellId: mapped.cellId };
      }
      if (mapped.source === 'residual' || mapped.source === 'uncertain-persist') {
        return { kind: mapped.source, cellId: mapped.cellId };
      }
    }
    for (const [otherId, otherEntry] of cells) {
      if (otherId !== cellId && otherEntry && otherEntry.stablePath === sp) {
        return { kind: 'conflict', cellId: otherId };
      }
    }
    return null;
  }

  function assertNoSocketConflict(sp, cellId) {
    const blocker = findPathBlocker(sp, cellId);
    if (!blocker) return;
    if (blocker.kind === 'residual' || blocker.kind === 'uncertain-persist') {
      leaseLog.log({ event: 'commit-failed', cell: cellId, reason: blocker.kind, ts: now() });
      throw new Error(`cell-lease: endpoint blocked by ${blocker.kind}`);
    }
    leaseLog.log({ event: 'commit-failed', cell: cellId, reason: 'socket-conflict', ts: now() });
    throw new Error('cell-lease: endpoint conflict with another cell');
  }

  function logAndThrowSocketError(cellId, resolved) {
    let reason = 'socket-path';
    let msg = 'cell-lease: socket path exceeds platform limit';
    if (resolved.reason === 'invalid-cell-id') {
      reason = 'invalid-cell-id';
      msg = 'cell-lease: invalid cell identifier';
    } else if (resolved.reason === 'invalid-dir') {
      reason = 'invalid-dir';
      msg = 'cell-lease: invalid runtime directory';
    }
    leaseLog.log({
      event: 'commit-failed',
      ...(validCellId(cellId) ? { cell: cellId } : {}),
      reason,
      ts: now(),
    });
    throw new Error(msg);
  }

  // Verifier per-installazione: file dedicato 0o600 nella runtime dir,
  // distinto dai token di liveness e dal segreto del bridge audio. Lazy: nasce
  // al primo proof, cosi' un manager che non firma mai non lascia file in giro.
  let verifier = null;
  function ensureVerifier() {
    // Il noop esplicito qui e' voluto: il messaggio di fallimento meta del
    // verifier e' testo libero, fuori dal contratto redatto del lease.
    if (!verifier) verifier = loadOrCreateVerifier({ dir, fsImpl: fs, log: () => {} });
    return verifier;
  }
  // Le chiavi vive per la verifica (-ready, oggi una: sospesa).
  const liveKeys = () => [ensureVerifier()];

  // --- Legame del controllo persistito per cella ---------------------------------
  // Il controllo dello stop si arma al lancio e vive in memoria: dopo il
  // riavvio del demone una cella viva restava «unqualified» fino al rilancio.
  // Accanto a {launchEpoch, graceDeadline} si persiste ora anche il legame del
  // lancio {launchId, hash del token, epoca}, FIRMATO con HMAC della chiave per
  // installazione: un file alterato non riarma nulla (resta unqualified) invece
  // di dare un attested che la fermata cooperativa smentirebbe. Mai il token.
  // La prova del record di lancio (stesso lancio, supervisore vivo dalla stessa
  // nascita) non e' di questo modulo: la registra il runtime, che possiede il
  // record. Senza, nessun riarmo.
  const provaLancio = { fn: null };
  function registraProvaLancio(fn) {
    provaLancio.fn = typeof fn === 'function' ? fn : null;
  }
  // Marcatura incerta del record di lancio: la seconda barriera di una revoca
  // che non arriva sul disco. La registra il runtime, che possiede il record.
  const marcaturaIncerto = { fn: null };
  function registraMarcaturaIncerto(fn) {
    marcaturaIncerto.fn = typeof fn === 'function' ? fn : null;
  }
  function firmaControlBinding(cellId, entry, { launchId, tokenHash, epoch }) {
    const mac = crypto.createHmac('sha256', ensureVerifier().secret)
      .update(`${CONTROL_BINDING_DOMAIN}\n${cellId}\n${entry.launchEpoch}\n${launchId}\n${tokenHash}\n${epoch}`, 'utf8')
      .digest('hex');
    return { launchId, tokenHash, epoch, mac };
  }
  // Forma del legame letto da disco (fail-closed: ogni difetto = assente). La
  // firma si verifica al riarmo, dove la chiave e' gia in uso per il proof.
  function formaControlBinding(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (typeof raw.launchId !== 'string' || !/^[a-f0-9]{16}$/.test(raw.launchId)) return null;
    if (typeof raw.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(raw.tokenHash)) return null;
    if (!Number.isSafeInteger(raw.epoch) || raw.epoch < 0) return null;
    if (typeof raw.mac !== 'string' || !/^[a-f0-9]{64}$/.test(raw.mac)) return null;
    return { launchId: raw.launchId, tokenHash: raw.tokenHash, epoch: raw.epoch, mac: raw.mac };
  }
  function bindingControlloAutentico(cellId, entry, binding) {
    if (!binding) return false;
    try {
      const attesa = Buffer.from(firmaControlBinding(cellId, entry, binding).mac, 'hex');
      return crypto.timingSafeEqual(attesa, Buffer.from(binding.mac, 'hex'));
    } catch (_) { return false; }
  }
  // Riarmo provato, SOLO sulla riconnessione dopo il riavvio (lease nulla) e
  // DOPO i cancelli di oggi (proof HMAC, bound di grazia): legame autentico
  // (stesso launchEpoch: sta nella firma) e poi il record su disco del lancio
  // col supervisore vivo dalla stessa nascita. Nessuna prova, nessun riarmo:
  // la cella resta unqualified come prima. Un legame non autentico si lascia
  // cadere; una prova del record mancata no (la riconnessione seguente, entro
  // il bound, la rilegge).
  function tentaRiarmoControllo(cellId, entry) {
    const binding = entry.controlBinding;
    if (entry.controlRevoked) {
      leaseLog.log({ event: 'denied', cell: cellId, gate: 'control-rearm', reason: 'revoked', ts: now() });
      return null;
    }
    if (!bindingControlloAutentico(cellId, entry, binding)) {
      entry.controlBinding = null;
      leaseLog.log({ event: 'denied', cell: cellId, gate: 'control-rearm', reason: 'binding', ts: now() });
      return null;
    }
    // La prova e' registrata PRIMA che il boot esponga gli endpoint (la
    // registra chi costruisce la flotta, poi il runtime con le definizioni
    // vive): qui si legge, sincrona. Senza, nessun riarmo.
    let provato = false;
    try {
      provato = typeof provaLancio.fn === 'function' && provaLancio.fn(cellId, binding.launchId) === true;
    } catch (_) { provato = false; }
    if (!provato) {
      leaseLog.log({ event: 'denied', cell: cellId, gate: 'control-rearm', reason: 'record', ts: now() });
      return null;
    }
    return binding;
  }

  // Il controllo si arma dal legame autentico (verificatore dall'hash, lancio,
  // epoche): la successiva non e' mai piu bassa di quella che il coordinatore
  // ha gia visto, né di quella gia esposta su questa connessione.
  function armaControlloDaLegame(cellId, entry, binding) {
    const verifier = controlProtocol.creaVerificatore();
    verifier.armaDaHash(binding.tokenHash);
    entry.controlVerifier = verifier;
    entry.controlLaunchId = binding.launchId;
    entry.controlEpochs = controlProtocol.creaEpoche(Math.max(binding.epoch, entry.controlEpoch || 0));
    entry.controlDedup = controlProtocol.creaDedup();
  }

  // Revoca resa durevole: il legame deve sparire dal file per cella. Fino a
  // una scrittura riuscita la revoca resta da completare (anche su esito
  // incerto: il disco non si conosce) e si ritenta a ogni revoca e a ogni
  // riconnessione. Intanto il riarmo e' rifiutato: un legame nullo in memoria
  // non bastava a dire «revocato».
  function completaRevocaControl(cellId, entry) {
    if (!entry.controlRevokePending) return true;
    const esito = persistEntry(cellId, entry);
    if (esito === 'committed') {
      entry.controlRevokePending = false;
      return true;
    }
    leaseLog.log({ event: 'commit-failed', cell: cellId, reason: 'control-revoke', ts: now() });
    return false;
  }

  // Seconda barriera di una revoca che non arriva sul disco: il record del
  // lancio revocato si marca incerto (lo scrive il runtime, che possiede il
  // record). Al riavvio il riarmo chiede il legame presente E il record non
  // incerto: basta una delle due scritture. Senza funzione registrata, o con
  // la marcatura mancata, la revoca non e' durevole. Il ritento della scrittura
  // del legame resta aperto: appena il disco accetta, il legame sparisce.
  function barrieraRecordIncerto(cellId, entry) {
    const launchId = entry.controlRevocaLaunchId;
    if (typeof launchId !== 'string' || !launchId || typeof marcaturaIncerto.fn !== 'function') return false;
    let marcato = false;
    try { marcato = marcaturaIncerto.fn(cellId, launchId) === true; } catch (_) { marcato = false; }
    if (!marcato) return false;
    leaseLog.log({ event: 'denied', cell: cellId, gate: 'control-revoke', reason: 'record-uncertain', ts: now() });
    return true;
  }

  // Registro transazionale dei jti: prenotazione, consumo definitivo e
  // rilascio padronale sono ATTI SEPARATI (lib/fleet/lease-jti.js). Il
  // registro vive in memoria e muore col processo: dopo un restart un proof
  // non scaduto puo' ripresentarsi (firma + expiry restano il gate).
  const jtiRegistry = createJtiRegistry({
    cap: Number.isSafeInteger(cfg.jtiCap) && cfg.jtiCap > 0 ? cfg.jtiCap : JTI_CAP,
  });

  // Proof supervisore (kind 'lease'): tupla con leaseId, generation
  // Corrente, expiry issuedAt+60s. Emissione == firma: non c'e' stato di
  // sessione da tenere, il detentore presenta il proof cosi' com'e'.
  // Per the amended contract: quando il proof nasce da un commit del
  // bound, issuedAt è DERIVATO da D (D − PROOF_TTL_MS), mai letto dal clock:
  // expiresAt = issuedAt + TTL è esattamente D, senza toccare verifyProof,
  // KIND_FIELDS o wire.
  function issueLeaseProof(cellId, entry, lease, { issuedAt } = {}) {
    return signProof(ensureVerifier(), {
      kind: 'lease',
      cellId,
      launchEpoch: entry.launchEpoch,
      leaseId: lease.leaseId,
      generation: String(lease.generation),
      jti: crypto.randomBytes(8).toString('hex'),
      issuedAt: issuedAt != null ? issuedAt : now(),
    }, { now });
  }

  function cellStatePath(cellId) { return cellStateFile({ leaseStateDir: stateDir }, cellId); }

  // Lettura PER CELLA. ENOENT = cella sconosciuta (legittimo); qualunque
  // altro errore (EIO, parse, forma) = illeggibile: propaga, perche' una
  // scrittura che ignora un file illeggibile cancellerebbe lo stato di quella
  // cella senza saperlo.
  function readPersistedCell(cellId) {
    let raw;
    try {
      raw = fsImpl.readFileSync(cellStatePath(cellId), 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      throw e;
    }
    const obj = JSON.parse(raw);
    // Forma del dato: la root deve essere l'entry attesa: plain-object
    // con i campi del formato per-cell. Qualunque altra cosa e' illeggibile.
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error(`store lease: entry per-cella non e' un oggetto: ${sanitizeCell(cellId)}`);
    }
    return obj;
  }

  function writePersistedCell(cellId, entryData) {
    // The outcome is never swallowed: l'esito NON si ingoia — ritornato perche' il refresh (e il
    // proof) dipende dal commit effettivo del bound. Il log resta diagnostico.
    // TRE esiti, non un booleano: 'committed' (effetto durevole applicato),
    // 'clean' (fallimento sicuramente anteriore a ogni effetto: nessuna write
    // invocata), 'uncertain' (fallimento oltre il punto di non ritorno: l'effetto
    // sul record NON si puo' escludere — un esito false non lo dimostra assente).
    let pastPointOfNoReturn = false;
    try {
      ensureRuntimeDir(dir);
      fsImpl.mkdirSync(stateDir, { recursive: true });
      const target = cellStatePath(cellId);
      const tmp = `${target}.${process.pid}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify(entryData), { mode: 0o600 });
      // Punto di non ritorno: da qui un errore non dimostra l'assenza dell'effetto
      // (il rename puo' aver agito sul record prima di segnalarlo al caller).
      pastPointOfNoReturn = true;
      fsImpl.renameSync(tmp, target);
      try { fsImpl.chmodSync(target, 0o600); } catch (_) {}
      return 'committed';
    } catch (e) {
      leaseLog.log({
        event: 'commit-failed',
        cell: cellId,
        reason: pastPointOfNoReturn ? 'persist-uncertain' : 'persist',
        ts: now(),
      });
      return pastPointOfNoReturn ? 'uncertain' : 'clean';
    }
  }

  // Persiste il bound di UNA cella leggendo e scrivendo SOLO il suo file.
  // Non esiste piu' la read-modify-write dell'intero store condiviso.
  // The persisted graceDeadline SEMPRE valorizzato come intero valido (mai
  // null) — bound durevole per rifiutare reconnect oltre la grace post-restart
  // Live = now + PROOF_TTL_MS (the live anchor is the proof lifetime,
  // not the grace); in grace = the armGrace bound; refresh renews it.

  function persistEntry(cellId, entry) {
    return writePersistedCell(cellId, {
      launchEpoch: entry.launchEpoch,
      graceDeadline: entry.graceDeadline,
      ...(entry.controlBinding ? { control: entry.controlBinding } : {}),
    });
  }

  // One deadline D per (cell, incarnation): UNA deadline D per (cella,
  // incarnazione). Il bound persistito e l'expiry del proof NON sono due valori
  // coordinati: sono LO STESSO VALORE. La transazione legge il clock UNA volta
  // sola; D = max(D corrente, t + PROOF_TTL_MS) — monotona non decrescente
  //; il proof nasce con issuedAt = D − PROOF_TTL_MS, quindi expiresAt
  // === D per costruzione e verifyProof (expiresAt === issuedAt + TTL) resta
  // intatto. La persistenza è SINCRONA (writeFileSync + renameSync) e l'intera
  // transazione update→persist→ACK+proof vive in un solo giro di event loop:
  // Indivisibile. La serializzazione viene dal runtime (/) —
  // dichiarato qui, non assunto altrove.
  // L'ancora del bound LIVE è la vita del proof (PROOF_TTL_MS), non la grace:
  // GRACE_MS remains the anchor of the EOF grace. The two values currently
  // coincide (60s): the semantic anchor changes, not the number.
  function commitBound(cellId, entry) {
    const t = now(); // unica lettura del clock per l'intera transazione
    const proposed = t + PROOF_TTL_MS;
    const current = Number.isSafeInteger(entry.graceDeadline) && entry.graceDeadline > 0 ? entry.graceDeadline : 0;
    const D = Math.max(current, proposed); // Mai all'indietro
    if (D <= t) {
      // D già scaduta al commit NON è un successo: niente ACK, niente
      // proof. Con proposed = t + TTL è irraggiungibile per costruzione; la
      // guardia resta perché vieta l'implementazione alternativa (D derivata
      // da dati stantii) che il contratto esclude.
      leaseLog.log({ event: 'commit-failed', cell: cellId, reason: 'deadline', ts: now() });
      entry.lastPersist = 'clean'; // nessuna write tentata: nessun effetto possibile
      return null;
    }
    const prev = entry.graceDeadline;
    entry.graceDeadline = D;
    const persist = persistEntry(cellId, entry);
    // Esito del persist in memoria (come lastCommit, SOLO in memoria: il
    // formato per-cella su disco non cambia): il caller del bind distingue il
    // fallimento CLEAN — retry ammesso, prenotazione jti rilasciabile —
    // dall'INCERTO, in cui l'effetto non e' escluso e la prenotazione resta.
    entry.lastPersist = persist;
    if (persist !== 'committed') {
      entry.graceDeadline = prev; // rollback: nessun commit, nessun ACK
      return null;
    }
    return { t, deadline: D, issuedAt: D - PROOF_TTL_MS };
  }

  function clearGraceTimer(entry) {
    if (entry.graceTimer) { clearTimer(entry.graceTimer); entry.graceTimer = null; }
  }

  function armGraceTimer(cellId, entry) {
    clearGraceTimer(entry);
    // Non-extendable deadline, armed once.
    const ms = Math.max(0, (entry.lease.graceDeadline - now()));
    entry.graceTimer = setTimer(() => {
      const e = cells.get(cellId);
      if (!e || !e.lease || e.lease.leaseId !== entry.lease.leaseId) return;
      // Grace scaduta senza reconnect: lease terminal. L'eligibilita' (binding host)
      // e' out-of-scope 2a; qui marchiamo il lease come expired.
      leaseLog.log({ event: 'terminal', cell: cellId, reason: 'grace', generation: entry.lease.generation, ts: now() });
    }, ms);
    if (entry.graceTimer && typeof entry.graceTimer.unref === 'function') entry.graceTimer.unref();
  }

  // Consultazioni del fence del proprietario in volo: legate a (entry, socket,
  // epoca di connessione, nonce). Ogni cambio di connessione le scarta.
  const PROMPT_SNAPSHOT_MAX_INFLIGHT = 4;
  const PROMPT_SNAPSHOT_TIMEOUT_MS = 250;

  function chiudiConsultazioni(entry, reason) {
    if (!entry || !entry.promptWaiters) return;
    const waiters = [...entry.promptWaiters.values()];
    entry.promptWaiters.clear();
    for (const w of waiters) {
      clearTimer(w.timer);
      w.resolve({ ok: false, reason });
    }
  }

  // Prepare-ack cache: ONE entry per cell, bound to launch, epoch, generation,
  // socket identity and the hash of the armed verifier. It is read only; it is
  // filled only from an admitted prepare-ack correlated to a prepare really
  // sent on that epoch. It does not survive a reconnect or a restart: it lives
  // in memory and every invalidation clears it.
  function invalidaPrepareCache(entry) {
    if (!entry) return;
    entry.prepareCache = null;
  }

  function pendingPrepareDi(entry) {
    if (!entry.preparePending) entry.preparePending = new Map();
    return entry.preparePending;
  }

  // Ownership counter of the prepared requests: the rollback removes only the
  // reservation this very operation acquired, never a previous one that
  // happens to carry the same request id.
  let prepareSeq = 0;

  // Binding under which a preparation is authoritative: launch, epoch,
  // generation, socket identity and the armed verifier hash. It is captured
  // when the prepare is admitted and compared again when its ack arrives, so a
  // value that changed in between cannot adopt that ack.
  function bindingCorrente(entry) {
    return {
      launchId: entry.controlLaunchId,
      epoch: entry.controlEpoch,
      generation: entry.lease ? entry.lease.generation : null,
      socket: entry.socket,
      verifierHash: entry.controlVerifier ? entry.controlVerifier.hash : '',
    };
  }

  function stessoBinding(uno, altro) {
    return !!uno && !!altro
      && uno.launchId === altro.launchId
      && uno.epoch === altro.epoch
      && uno.generation === altro.generation
      && uno.socket === altro.socket
      && uno.verifierHash === altro.verifierHash;
  }

  // The post-stop latch belongs to the launch and epoch it was issued for: the
  // same launch re-armed in the same epoch stays cold, while a different launch
  // needs its own fresh proof and does not inherit the latch.
  function latchPostStop(entry) {
    const latch = entry.prepareBlocked;
    return !!latch && typeof latch.launchId === 'string'
      && latch.launchId === entry.controlLaunchId
      && latch.epoch === entry.controlEpoch;
  }

  function detachSocket(entry, { countFailure = false } = {}) {
    chiudiConsultazioni(entry, 'connection-replaced');
    invalidaPrepareCache(entry);
    if (entry.preparePending) entry.preparePending.clear();
    if (!entry.socket) return;
    const sock = entry.socket;
    const eofFn = entry._socketCloseFn;
    entry._socketCloseFn = null;
    try { sock.removeAllListeners('data'); } catch (_) {}
    try {
      if (eofFn && typeof sock.removeListener === 'function') {
        sock.removeListener('close', eofFn);
      }
    } catch (_) {}
    try { sock.removeAllListeners('end'); } catch (_) {}
    destroyTrackedSocket(sock, { countFailure });
    entry.socket = null;
  }

  function bindLiveSocket(cellId, entry, socket, { lease, residuo } = {}) {
    registerOwnedSocket(socket);
    if (closed) {
      destroyTrackedSocket(socket, { countFailure: true });
      return false;
    }
    // Persiste il bound PRIMA di associare il socket. Se il
    // record non committa, rollback e ritorna false: il caller non dichiarera' lease.
    // Diverso da EOF (onEOF): li una write fallita lascia un bound ANTERIORE (fail-closed
    // anticipato, accettabile); qui il bind prometterebbe stato live senza commit durevole.
    // Il commit passa da commitBound — UNA deadline, monotona, ancorata alla
    // vita del proof. entry.lastCommit (SOLO in memoria: il formato per-cella su
    // disco non cambia) porta t/issuedAt al caller, perché il proof del frame
    // lease nasca derivato da D senza nuove letture di clock.
    const commit = commitBound(cellId, entry);
    if (!commit) return false;
    detachSocket(entry);
    entry.lease = lease;
    entry.socket = socket;
    entry.lastCommit = commit;
    clearGraceTimer(entry);
    // Canale di controllo: ogni (ri)connessione apre
    // un'epoca NUOVA. I frame di controllo di epoca precedente NON sono
    // autoritativi (no-op), e ogni frame in ingresso deve portare l'hash del
    // token armato al lancio di QUESTA cella. Il dedup per requestId rende
    // il messaggio idempotente lato server.
    if (!entry.controlEpochs) {
      entry.controlEpochs = controlProtocol.creaEpoche();
      entry.controlDedup = controlProtocol.creaDedup();
    }
    // Il legame persistito segue l'epoca: dopo un riavvio il controllo riarma
    // da un'epoca mai piu bassa di quella che il coordinatore ha gia visto.
    // Il contatore su disco non torna MAI indietro: una candidata non superiore
    // all'epoca salvata (bind senza riarmo, contatore da zero) non lo riscrive.
    // L'epoca si espone SOLO dopo la persistenza: se la scrittura del legame
    // fallisce, in memoria torna il legame durevole e il controllo di questa
    // connessione resta disarmato (nessuna epoca esposta senza legame).
    const candidata = entry.controlEpochs.nuova();
    const legame = entry.controlBinding && !entry.controlRevoked ? entry.controlBinding : null;
    if (legame && candidata > legame.epoch) {
      let esito = null;
      try {
        entry.controlBinding = firmaControlBinding(cellId, entry, { ...legame, epoch: candidata });
        esito = persistEntry(cellId, entry);
      } catch (_) { esito = null; }
      // In memoria resta il legame PIU' ALTO che il disco puo' contenere: il
      // firmato anche su esito incerto (la scrittura puo' aver agito), il
      // precedente solo su fallimento sicuro o firma impossibile.
      if (esito !== 'committed' && esito !== 'uncertain') entry.controlBinding = legame;
      if (esito !== 'committed') {
        if (entry.controlVerifier) entry.controlVerifier.revoca();
        entry.controlVerifier = null;
        entry.controlLaunchId = null;
        leaseLog.log({ event: 'commit-failed', cell: cellId, reason: 'control-binding', ts: now() });
      }
    }
    entry.controlEpoch = candidata;
    // Every (re)bind opens a new epoch: the previous channel's cache and its
    // waiting requests can no longer be consulted or correlated.
    invalidaPrepareCache(entry);
    if (entry.preparePending) entry.preparePending.clear();
    const onLine = (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'challengeProof') {
        handleChallengeProof(cellId, entry, socket, msg);
        return;
      }
      if (msg.type === 'verify') {
        handleVerify(cellId, entry, socket, msg);
        return;
      }
      if (msg.type === 'generation') {
        handleGeneration(cellId, entry, socket, msg);
        return;
      }
      if (msg.type === 'promptSnapshotResult') {
        handlePromptSnapshotResult(cellId, entry, socket, msg);
        return;
      }
      if (msg.type === 'refresh') {
        // Supervisor-side heartbeat: the refresh commits THE deadline D — monotonic,
        // and it is the expiry of the proof about to be born — and ONLY if the
        // Commit is durable does it emit ACK+proof IN ONE SINGLE FRAME.
        // If persistence does not commit, the refresh is NOT a success — no ACK,
        // No proof (/8.4): the holder keeps the old proof, which expires:
        // fail-closed by expiry, not by silence.
        const cur = cells.get(cellId);
        if (cur && cur.lease && cur.socket === socket) {
          const commit = commitBound(cellId, cur);
          if (commit) {
            const refreshed = L.refresh(cur.lease, { now: commit.t });
            if (refreshed) cur.lease = refreshed;
            cur.lastCommit = commit;
            writeSafe(socket, { type: 'ack', proof: issueLeaseProof(cellId, cur, cur.lease, { issuedAt: commit.issuedAt }) });
          } else {
            leaseLog.log({ event: 'commit-failed', cell: cellId, reason: 'refresh-unbound', ts: now() });
          }
        }
        return;
      }
      // Messaggi non riconosciuti su una connessione gia' associata sono ignorati:
      // reconnect e identita' si presentano sull'endpoint stabile, non qui.
    };
    // PARSER UNICO della connessione: frame lease ({type}) e frame di
    // controllo ({op}) vivono sullo stesso filo e sullo stesso accumulatore
    // per byte, decodificato solo a riga completa. Chiave della garanzia:
    // NON esistono due accumuli paralleli che si dividono lo stream — una
    // riga spezzata su due chunk (anche dentro una sequenza UTF-8) viene
    // ricomposta qui, per entrambe le famiglie.
    const parser = controlProtocol.creaParserIbrido({
      capRiga: CHALLENGE_FRAME_LIMIT,
      onFrame: (frame) => handleControlFrame(cellId, entry, frame),
      onLeaseLine: onLine,
      onRotto: (motivo) => {
        leaseLog.log({ event: 'eof', cell: cellId, reason: 'control-broken', ts: now() });
        try { socket.destroy(); } catch (_) {}
      },
    });
    const onData = (chunk) => {
      parser.spingiBytes(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    };
    const onEOF = () => {
      // residuo non consegnato = frame troncato: il protocollo e' rotto,
      // nessun effetto oltre alla chiusura (la grace e' la reazione lease).
      parser.fine();
      if (closed) return;
      const cur = cells.get(cellId);
      if (!cur || cur.socket !== socket) return; // gia' sostituita da un reconnect
      invalidaPrepareCache(cur);
      if (cur.preparePending) cur.preparePending.clear();
      leaseLog.log({ event: 'eof', cell: cellId, reason: 'connection-lost', ts: now() });
      chiudiConsultazioni(cur, 'connection-lost');
      // EOF arms a SINGLE monotonic Live -> Grace transition; deadline
      // not extendable. armGrace is a no-op if already in grace.
      const g = L.armGrace(cur.lease, { now: now() });
      if (g) cur.lease = g;
      // We persist the new grace bound to reject stale reconnects
      // post-restart (the live lease does not survive, but the reject bound does).
      const graceBound = cur.lease && cur.lease.graceDeadline != null ? cur.lease.graceDeadline : now() + L.GRACE_MS;
      cur.graceDeadline = Math.max(
        Number.isSafeInteger(cur.graceDeadline) && cur.graceDeadline > 0 ? cur.graceDeadline : 0,
        graceBound,
      );
      persistEntry(cellId, cur);
      armGraceTimer(cellId, cur);
    };
    entry._socketCloseFn = onEOF;
    socket.setEncoding('utf8');
    socket.on('data', onData);
    socket.once('close', onEOF);
    socket.once('end', onEOF);
    // Questo E' il socket
    // su cui il server SCRIVE (l'ack di refresh — proprio dove l'EPIPE nasce se
    // il peer muore mentre la write e' in volo). Un EventEmitter che emette
    // 'error' senza listener fa un throw che termina l'INTERO processo — non
    // muore la cella, muore NexusCrew con dentro tutte le celle. Assorbe
    // l'errore, non lo propaga: la naturale 'close' che segue attiva comunque
    // onEOF (grace), la stessa forma del close-handler di onStableConnection.
    socket.once('error', () => {
      leaseLog.log({ event: 'transport-error', cell: cellId, reason: 'socket', ts: now() });
      try { socket.destroy(); } catch (_) {}
    });
    // Byte gia' letti dall'handler dell'handshake (reconnect) prima di questo
    // bind: entrano nel parser come primo input, nulla si perde.
    if (typeof residuo === 'string' && residuo.length > 0) {
      parser.spingiBytes(Buffer.from(residuo, 'utf8'));
    }
    return true;
  }

  // Gate dei frame di controllo IN INGRESSO (coordinatore -> NC). Tre chiavi,
  // tutte fail-closed verso il NO-OP silenzioso (la connessione lease resta
  // vitale: un frame spurio non abbatte il canale): epoca di connessione
  // corrente, hash del token armato per questo lancio, dedup requestId.
  // L'ammissione NON e' l'esito: consegna solo l'osservazione al hook.
  function handleControlFrame(cellId, entry, frame) {
    if (!Number.isSafeInteger(frame.epoch) || frame.epoch !== entry.controlEpoch) {
      return;
    }
    if (typeof frame.launchId !== 'string' || !entry.controlLaunchId || frame.launchId !== entry.controlLaunchId) {
      return;
    }
    const hashPresentato = frame.payload && typeof frame.payload.tokenHash === 'string' ? frame.payload.tokenHash : null;
    if (!entry.controlVerifier || !hashPresentato || !entry.controlVerifier.verifica(hashPresentato)) {
      return;
    }
    if (entry.controlDedup && !entry.controlDedup.nuovo(frame.requestId)) return; // idempotenza: gia' visto
    // The cache is filled ONLY from a prepare-ack correlated to a prepare really
    // sent on this epoch: any authentic ack is not enough. After a stop the same
    // epoch does not become warm again.
    if (frame.op === 'prepare-ack') {
      const richiesta = frame.payload && frame.payload.stopRequestId;
      const pending = entry.preparePending;
      const originario = pending && typeof richiesta === 'string' ? pending.get(richiesta) : null;
      if (originario
        && stessoBinding(originario, bindingCorrente(entry))
        && !latchPostStop(entry)) {
        pending.delete(richiesta);
        // The cache keeps the binding of the admitted request, never the
        // values read now: an ack sent under an older generation cannot
        // become proof of the current one.
        // Diagnostic timestamp from the manager clock at the accepted filling;
        // it is never read to decide a hit and never renews a caller deadline.
        entry.prepareCache = { ...originario, recordedAt: monoNow() };
      }
    }
    for (const ascolta of ascoltatoriControl) {
      try { ascolta(cellId, frame); } catch (_) { /* diagnostica */ }
    }
  }

  function writeSafe(socket, obj) {
    if (!socket || socket.destroyed) return;
    try { socket.write(`${JSON.stringify(obj)}\n`); } catch (_) {}
  }

  function validLaunchSubject(subject, cellId, entry) {
    if (!subject || typeof subject !== 'object' || Array.isArray(subject)) return false;
    const keys = Object.keys(subject);
    if (keys.length !== 4
      || !['ownerInstanceId', 'cellId', 'incarnationId', 'launchEpoch'].every((key) => Object.hasOwn(subject, key))) return false;
    return ['ownerInstanceId', 'cellId', 'incarnationId', 'launchEpoch']
      .every((key) => typeof subject[key] === 'string' && subject[key].length > 0 && subject[key].length <= 128)
      && subject.cellId === cellId && subject.launchEpoch === entry.launchEpoch;
  }

  function setLaunchSubject(cellId, subject) {
    if (!validCellId(cellId)) return false;
    const entry = cells.get(cellId);
    if (!entry || entry.subject || entry.lease || entry.socket) return false;
    if (!validLaunchSubject(subject, cellId, entry)) return false;
    entry.subject = { ...subject };
    return true;
  }

  // Il canale verify espone l'enum COMPLETO del contratto v1: a differenza
  // del relay challenge-proof (che collassa i motivi sensibili), qui la
  // diagnostica puntuale e' parte del contratto — il daemon decide il
  // fail-closed.
  function identityVerifyReason(reason) {
    const known = new Set([
      'malformed', 'expired', 'bad-proof', 'replay', 'challenge-replay',
      'revoked', 'generation', 'ownerInstanceId', 'cellId',
      'incarnationId', 'launchEpoch', 'challenge_mismatch',
    ]);
    return known.has(reason) ? reason : 'identity-unverified';
  }

  function identityRelayReason(reason) {
    if (reason === 'expired') return 'expired';
    if (reason === 'replay' || reason === 'challenge-replay') return 'replay';
    if (['audience', 'daemonBootId', 'connectionId'].includes(reason)) return 'audience';
    return 'identity-unverified';
  }

  function validChallengeProofRequest(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
    const keys = Object.keys(msg);
    if (keys.length !== 4 || !['type', 'requestId', 'generation', 'challenge'].every((key) => Object.hasOwn(msg, key))) return false;
    const requestIdOk = (typeof msg.requestId === 'string' && msg.requestId.length > 0 && msg.requestId.length <= 128)
      || Number.isSafeInteger(msg.requestId);
    return msg.type === 'challengeProof' && requestIdOk
      && Number.isSafeInteger(msg.generation) && msg.generation >= 0
      && validDaemonChallenge(msg.challenge);
  }

  // Transizione di generazione della connessione viva. Solo stessa
  // generazione (idempotente) o +1 (restart del supervisore); generazioni
  // arbitrarie restano deny -> il relay fail-closed (revoked) non cambia.
  function validGenerationRequest(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
    const keys = Object.keys(msg);
    return keys.length === 2 && msg.type === 'generation'
      && Number.isSafeInteger(msg.generation) && msg.generation >= 0;
  }

  function handleGeneration(cellId, entry, socket, msg) {
    if (!validGenerationRequest(msg)) {
      writeSafe(socket, { type: 'generationDeny', generation: msg && Number.isSafeInteger(msg.generation) ? msg.generation : -1 });
      return;
    }
    const current = cells.get(cellId);
    if (!current || current !== entry || entry.socket !== socket
      || !entry.lease || !L.isLive(entry.lease)) {
      writeSafe(socket, { type: 'generationDeny', generation: msg.generation });
      return;
    }
    if (msg.generation !== entry.lease.generation
      && msg.generation !== entry.lease.generation + 1) {
      writeSafe(socket, { type: 'generationDeny', generation: msg.generation });
      return;
    }
    // L'avanzamento PRIMA dell'ACK e' voluto (at-least-once): se l'ACK si
    // perde, il client ritenta con la STESSA generazione e qui e' idempotente
    // (== corrente -> ACK). L'ordine inverso lascerebbe il server stantio con
    // un client che crede di aver transizionato.
    // Only an effective transition invalidates: the idempotent repeat with the
    // same generation is not a transition and keeps cache and pending as they
    // are.
    const transizione = msg.generation !== entry.lease.generation;
    entry.lease.generation = msg.generation;
    if (transizione) {
      invalidaPrepareCache(entry);
      if (entry.preparePending) entry.preparePending.clear();
    }
    writeSafe(socket, { type: 'generationAck', generation: msg.generation });
  }

  function handlePromptSnapshotResult(cellId, entry, socket, msg) {
    const current = cells.get(cellId);
    // Risposta su un socket sostituito, entry diversa o lease non piu' viva:
    // scartata, e nessun waiter ne risente.
    if (!current || current !== entry || entry.socket !== socket
      || !entry.lease || !L.isLive(entry.lease)) return;
    if (!promptSnapshot.validResult(msg)) return;
    const waiter = entry.promptWaiters && entry.promptWaiters.get(msg.nonce);
    if (!waiter || waiter.socket !== socket || waiter.epoch !== entry.controlEpoch) return;
    entry.promptWaiters.delete(msg.nonce);
    clearTimer(waiter.timer);
    // Scadenza verificata AL CONSUMO sull'orologio monotono: armare il timer
    // non basta se il suo callback e' in ritardo. Ciclo revocato/chiuso nel
    // frattempo: nessun dato qualificato.
    if (monoNow() > waiter.scadenza) { waiter.resolve({ ok: false, reason: 'timeout' }); return; }
    if (waiter.ciclo !== (entry.promptCiclo || 0)) { waiter.resolve({ ok: false, reason: 'revoked' }); return; }
    waiter.resolve({
      ok: true,
      launchId: msg.launchId,
      applicable: msg.applicable,
      generation: msg.generation,
      ...(msg.mcp ? { mcp: msg.mcp } : {}),
      // Identita' della connessione che ha risposto: il chiamante la ricontrolla
      // con promptSnapshotBinding() prima di comporre.
      epoch: waiter.epoch,
      ciclo: waiter.ciclo,
      leaseId: entry.lease.leaseId,
    });
  }

  // Una consultazione BREVE, di sola lettura, del fence del proprietario sul
  // lease autenticato. Non arma il controllo di stop, non scrive, non attende
  // la conclusione della consegna. Timeout monotono locale (250 ms); tetto
  // fisso di consultazioni in volo per cella. Risultato non attestabile =
  // { ok: false, reason } con motivo dal catalogo chiuso.
  function readPromptSnapshot(cellId, opts = {}) {
    if (!validCellId(cellId)) return Promise.resolve({ ok: false, reason: 'invalid-cell' });
    const entry = cells.get(cellId);
    if (!entry || !entry.lease || !entry.socket || entry.socket.destroyed) {
      return Promise.resolve({ ok: false, reason: 'no-lease' });
    }
    if (!L.isLive(entry.lease)) return Promise.resolve({ ok: false, reason: 'lease-not-live' });
    if (!entry.promptWaiters) entry.promptWaiters = new Map();
    if (entry.promptWaiters.size >= PROMPT_SNAPSHOT_MAX_INFLIGHT) {
      return Promise.resolve({ ok: false, reason: 'busy' });
    }
    const timeoutMs = Number.isSafeInteger(opts.timeoutMs) && opts.timeoutMs > 0
      && opts.timeoutMs <= PROMPT_SNAPSHOT_TIMEOUT_MS ? opts.timeoutMs : PROMPT_SNAPSHOT_TIMEOUT_MS;
    const nonce = crypto.randomBytes(16).toString('hex');
    const socket = entry.socket;
    return new Promise((resolve) => {
      const waiter = {
        resolve, socket, epoch: entry.controlEpoch, timer: null,
        ciclo: entry.promptCiclo || 0, scadenza: monoNow() + timeoutMs,
      };
      waiter.timer = setTimer(() => {
        if (entry.promptWaiters && entry.promptWaiters.get(nonce) === waiter) {
          entry.promptWaiters.delete(nonce);
          resolve({ ok: false, reason: 'timeout' });
        }
      }, timeoutMs);
      if (waiter.timer && typeof waiter.timer.unref === 'function') waiter.timer.unref();
      entry.promptWaiters.set(nonce, waiter);
      try {
        if (socket.destroyed || !socket.writable) throw new Error('closed');
        socket.write(`${JSON.stringify({ type: 'promptSnapshot', v: promptSnapshot.SNAPSHOT_VERSION, nonce })}\n`);
      } catch (_) {
        if (entry.promptWaiters.get(nonce) === waiter) entry.promptWaiters.delete(nonce);
        clearTimer(waiter.timer);
        resolve({ ok: false, reason: 'write-failed' });
      }
    });
  }

  // La connessione che ha risposto e' ancora quella corrente e il lease e'
  // ancora vivo (stessa epoca, stesso leaseId)?
  function promptSnapshotBinding(cellId, { epoch, leaseId, ciclo } = {}) {
    const entry = cells.get(cellId);
    return !!(entry && entry.lease && entry.socket && !entry.socket.destroyed
      && L.isLive(entry.lease) && entry.controlEpoch === epoch && entry.lease.leaseId === leaseId
      && (ciclo === undefined || ciclo === (entry.promptCiclo || 0)));
  }

  function validCellRequestId(value) {
  return (typeof value === 'string' && value.length > 0 && value.length <= 128)
    || Number.isSafeInteger(value);
}

function validVerifyRequest(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  if (!validCellRequestId(msg.requestId)) return false;
  if (msg.v !== 1) return false;
  if (!Number.isSafeInteger(msg.generation) || msg.generation < 0) return false;
  if (!msg.proof || typeof msg.proof !== 'object' || Array.isArray(msg.proof)) return false;
  // Verify v1.1: la tupla attesa {nonce, connectionId, daemonBootId, audience}
  // e' opzionale (retro-compat v1) ma, se presente, ha schema chiuso.
  if (Object.hasOwn(msg, 'expected') && !validVerifyExpected(msg.expected)) return false;
  return true;
}

function handleChallengeProof(cellId, entry, socket, msg) {
    if (!validChallengeProofRequest(msg)) {
      writeSafe(socket, { type: 'challengeProofResult', requestId: msg && msg.requestId, ok: false, reason: 'identity-unverified' });
      return;
    }
    const current = cells.get(cellId);
    if (!current || current !== entry || entry.socket !== socket
      || !entry.lease || !L.isLive(entry.lease)
      || entry.lease.generation !== msg.generation || !entry.subject) {
      writeSafe(socket, { type: 'challengeProofResult', requestId: msg.requestId, ok: false, reason: 'revoked' });
      return;
    }
    if (!identityAuthority || typeof identityAuthority.issueConnectionProof !== 'function') {
      writeSafe(socket, { type: 'challengeProofResult', requestId: msg.requestId, ok: false, reason: 'authority-unavailable' });
      return;
    }
    const issued = identityAuthority.issueConnectionProof({
      subject: { ...entry.subject },
      challenge: msg.challenge,
      generation: msg.generation,
    });
    if (!issued || issued.ok !== true) {
      const reason = identityRelayReason(issued && issued.reason);
      writeSafe(socket, { type: 'challengeProofResult', requestId: msg.requestId, ok: false, reason });
      return;
    }
    writeSafe(socket, { type: 'challengeProofResult', requestId: msg.requestId, ok: true, proof: issued.proof });
  }

  //  verifica ONLINE di un identity proof presso l'authority. Il proof
  // viaggia, ma la decisione resta qui: l'authority ri-calcola l'HMAC, la
  // finestra temporale, il replay (nonce single-use) e la revoca (jti), e i
  // claims vengono confrontati col SUBJECT AUTENTICATO del lancio — mai con
  // Campi del messaggio (-bis). Fail-closed: qualunque esito non ok resta
  // una negazione motivata, il canale non apre nulla.
  function handleVerify(cellId, entry, socket, msg) {
    if (!validVerifyRequest(msg)) {
      writeSafe(socket, { type: 'verifyResult', requestId: msg && msg.requestId, ok: false, v: 1, reason: 'identity-unverified' });
      return;
    }
    const current = cells.get(cellId);
    if (!current || current !== entry || entry.socket !== socket
      || !entry.lease || !L.isLive(entry.lease)
      || entry.lease.generation !== msg.generation || !entry.subject) {
      writeSafe(socket, { type: 'verifyResult', requestId: msg.requestId, ok: false, v: 1, reason: 'revoked' });
      return;
    }
    if (!identityAuthority || typeof identityAuthority.verifyChallengeProof !== 'function') {
      writeSafe(socket, { type: 'verifyResult', requestId: msg.requestId, ok: false, v: 1, reason: 'authority-unavailable' });
      return;
    }
    const subject = entry.subject;
    const checked = identityAuthority.verifyChallengeProof(msg.proof, {
      ownerInstanceId: subject.ownerInstanceId,
      cellId: subject.cellId,
      incarnationId: subject.incarnationId,
      launchEpoch: subject.launchEpoch,
      // Verify v1.1: la tupla attesa del daemon viaggia nella richiesta e
      // vincola il proof alla challenge emessa (mai claims del client).
      ...(msg.expected ? msg.expected : {}),
    });
    if (!checked || checked.ok !== true) {
      const reason = identityVerifyReason(checked && checked.reason);
      writeSafe(socket, { type: 'verifyResult', requestId: msg.requestId, ok: false, v: 1, reason });
      return;
    }
    const c = checked.claims;
    writeSafe(socket, {
      type: 'verifyResult', requestId: msg.requestId, ok: true, v: 1,
      // Verify v1.1: TUTTI i campi che entrano nel binding VL, gia'
      // normalizzati (nessun campo puo' arrivare dal client). issuerOwner =
      // ownerInstanceId (mappatura legacy remote.rs:384), notBefore =
      // issuedAt, origin e' il contesto del canale lease locale; tmuxSession,
      // bindingId e scopes arrivano dal proof firmato dell'authority.
      claims: {
        ownerInstanceId: c.ownerInstanceId,
        issuerOwner: c.ownerInstanceId,
        cellId: c.cellId,
        audience: c.audience,
        incarnationId: c.incarnationId,
        launchEpoch: c.launchEpoch,
        daemonBootId: c.daemonBootId,
        connectionId: c.connectionId,
        nonce: c.nonce,
        issuedAt: c.issuedAt,
        notBefore: c.issuedAt,
        expiresAt: c.expiresAt,
        generation: c.generation,
        tmuxSession: c.tmuxSession,
        bindingId: c.bindingId,
        scopes: c.scopes,
        origin: 'local_tui',
      },
    });
  }

  function onStableConnection(cellId, socket) {
    registerOwnedSocket(socket);
    if (closed) {
      destroyTrackedSocket(socket, { countFailure: true });
      return;
    }
    // Stable endpoint: reconnect. Reads identity + proof, validates. Il
    // RESIDUO oltre la prima riga (handshake + frame successivi nello stesso
    // chunk) passa al parser della connessione bindata: nessun byte letto
    // due parser, nessun byte perso.
    leaseLog.log({ event: 'reconnect-start', cell: cellId, ts: now() });
    let buf = '';
    const onData = (chunk) => {
      if (closed) {
        destroyTrackedSocket(socket, { countFailure: true });
        return;
      }
      buf += chunk.toString();
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      let msg; try { msg = JSON.parse(line); } catch (_) { writeSafe(socket, { type: 'deny' }); socket.destroy(); return; }
      socket.removeAllListeners('data');
      handleReconnect(cellId, socket, msg, buf);
    };
    socket.setEncoding('utf8');
    socket.on('data', onData);
    socket.once('close', () => { try { socket.destroy(); } catch (_) {} });
    // Stesso motivo di bindLiveSocket: il server scrive
    // 'deny' su questo socket (onData sopra, JSON malformato); senza un
    // handler 'error' un peer che muore mentre quella write e' in volo manda
    // in throw fatale l'intero processo. Se la connessione avanza a
    // handleReconnect->bindLiveSocket, questo handler resta attivo insieme al
    // suo (entrambi fanno solo destroy: innocuo, mai un secondo effetto).
    socket.once('error', () => {
      leaseLog.log({ event: 'transport-error', cell: cellId, reason: 'socket', ts: now() });
      try { socket.destroy(); } catch (_) {}
    });
  }

  function denyReconnect(socket) {
    writeSafe(socket, { type: 'deny' });
    socket.destroy();
  }

  function handleReconnect(cellId, socket, msg, residuo) {
    if (closed) {
      destroyTrackedSocket(socket, { countFailure: true });
      return;
    }
    leaseLog.log({ event: 'attempt', cell: cellId, ts: now() });
    if (!msg || msg.type !== 'reconnect') {
      leaseLog.log({ event: 'denied', cell: cellId, gate: 'message', reason: 'message', ts: now() });
      return denyReconnect(socket);
    }
    const entry = cells.get(cellId);
    if (!entry) {
      leaseLog.log({ event: 'denied', cell: cellId, gate: 'unknown-cell', reason: 'unknown-cell', ts: now() });
      return denyReconnect(socket);
    }
    // : l'autenticazione del reconnect e' il proof HMAC. La capability
    // statica della 2a e' revocata: un messaggio senza proof (o col vecchio
    // campo capability) e' negato qui, senza confronti verso segreti condivisi.
    // Fail-closed — forma, firma, claims attesi, expiry: ogni difetto e' deny.
    const out = verifyProof(liveKeys(), msg.proof, {
      now,
      expect: {
        kind: 'lease',
        cellId,
        launchEpoch: entry.launchEpoch,
        // leaseId atteso SOLO con lease vivo in memoria: post-restart il lease
        // does not survive, and the gate stays signature+expiry+grace-bound.
        ...(entry.lease ? { leaseId: entry.lease.leaseId } : {}),
      },
    });
    if (!out.ok) {
      leaseLog.log({ event: 'denied', cell: cellId, gate: 'proof', reason: out.reason, ts: now() });
      return denyReconnect(socket);
    }
    const generation = Number.isInteger(msg.generation) && msg.generation >= 0 ? msg.generation : (entry.lease ? entry.lease.generation : 0);
    // A VERIFIABLE generation transition (not merely non-decreasing). An honest
    // supervisor (cell-exec.js) advances the generation by EXACTLY +1 on every
    // child restart and always presents its current generation on reconnect.
    // The expected transition is therefore `=== current` (same restart,
    // retry/reattach) or `=== current + 1` (one supervisor restart). An arbitrary
    // jump forward (e.g. 0->99) or backward is NOT a transition an honest
    // client would produce: deny. Missing msg.generation -> fallback to current
    // (compat), accepted. Post-restart (entry.lease null) there is no persisted
    // generation to validate: signature + grace bound stay the gate.
    if (entry.lease && Number.isInteger(msg.generation)) {
      const cur = entry.lease.generation;
      if (msg.generation !== cur && msg.generation !== cur + 1) {
        leaseLog.log({ event: 'denied', cell: cellId, gate: 'generation', reason: 'generation', ts: now() });
        return denyReconnect(socket);
      }
    }
    // Past the grace the reconnect is refused. With a live entry.lease
    // reattach handles it (null on an expired grace). Post-restart (lease null) we
    // use the per-cell persisted grace bound, now ALWAYS set: if the request
    // arrives AT or past the deadline, refuse (>= aligned with cell-lease.js).
    // Recovery post-restart con supervisore/child vivi solo ENTRO il bound live.
    if (!entry.lease && now() >= entry.graceDeadline) {
      leaseLog.log({ event: 'denied', cell: cellId, gate: 'grace', reason: 'grace', ts: now() });
      return denyReconnect(socket);
    }
    const base = entry.lease || L.openLease({ cellId, launchEpoch: entry.launchEpoch, generation, leaseId: L.newLeaseId(), now: now() });
    const reattached = entry.lease
      ? L.reattach(entry.lease, { leaseId: L.newLeaseId(), generation, now: now() })
      : base;
    if (!reattached) {
      leaseLog.log({ event: 'denied', cell: cellId, gate: 'reattach', reason: 'reattach', ts: now() });
      return denyReconnect(socket);
    }
    // Gate puri completati: ogni rifiuto sopra non lascia effetti, quindi il
    // proof legittimo potra' ripresentarsi fino alla propria scadenza. Da qui
    // inizia la transazione: prenotazione del jti contro una seconda
    // ammissione concorrente o rientrante. L'intero tratto fino al commit e'
    // SINCRONO (nessun await fra prenotazione, bind e finalizzazione): la
    // race e' esclusa dal tratto stesso, nessun fence aggiuntivo serve.
    const jtiHold = jtiRegistry.reserve(msg.proof.jti, msg.proof.expiresAt, now());
    if (!jtiHold) {
      leaseLog.log({ event: 'denied', cell: cellId, gate: 'replay', reason: 'replay', ts: now() });
      return denyReconnect(socket);
    }
    // Dopo il riavvio (lease nulla) e oltre i cancelli di sopra (proof HMAC,
    // bound di grazia): riarmo provato del controllo dal legame persistito.
    // Nella stessa vita del demone il controllo resta armato in memoria e qui
    // non si entra.
    // Una revoca non ancora divenuta durevole si completa prima di ogni altra
    // scrittura del file per cella.
    if (entry.controlRevokePending) completaRevocaControl(cellId, entry);
    const riarmo = (!entry.lease && entry.controlBinding) ? tentaRiarmoControllo(cellId, entry) : null;
    if (riarmo) {
      // La prova e' sincrona ma legge il record e, su Darwin, chiama ps: il
      // tempo che passa puo' consumare il bound. La grazia originale e la
      // scadenza del proof si rileggono DOPO la prova e PRIMA di armare il
      // controllo o di rinnovare il bound (commitBound, nel bind qui sotto).
      // Nessun effetto lasciato: la prenotazione del jti si rilascia.
      if (now() >= entry.graceDeadline || !(msg.proof.expiresAt > now())) {
        jtiRegistry.release(jtiHold);
        leaseLog.log({ event: 'denied', cell: cellId, gate: 'grace', reason: 'grace-after-proof', ts: now() });
        return denyReconnect(socket);
      }
      armaControlloDaLegame(cellId, entry, riarmo);
    }
    // NEW lease (new leaseId), same identity. Binds the new connection.
    if (!bindLiveSocket(cellId, entry, socket, { lease: reattached, residuo })) {
      // Bind fallito: la prenotazione si rilascia SOLO se il fallimento e'
      // sicuramente anteriore al commit ('clean', nessun effetto pubblicato) —
      // solo allora il proof ancora valido potra' riprovare. Se l'esito e'
      // INCERTO (write oltre il punto di non ritorno) o il commit e' riuscito,
      // la prenotazione RESTA presa: il jti scade con il proof stesso e non
      // torna MAI in circolo su un'esito non dimostrato.
      if (entry.lastPersist !== 'uncertain') jtiRegistry.release(jtiHold);
      if (riarmo) {
        entry.controlVerifier.revoca();
        entry.controlVerifier = null;
        entry.controlLaunchId = null;
      }
      leaseLog.log({ event: 'denied', cell: cellId, gate: 'bind', reason: entry.lastPersist === 'uncertain' ? 'bind-uncertain' : 'bind', ts: now() });
      return denyReconnect(socket);
    }
    // Consumo definitivo PRIMA di esporre il successo (frame lease sotto):
    // dopo un bind committato il jti non torna disponibile mai piu'. Se il
    // consumo non riesce (prenotazione svanita: solo la scadenza la rimuove),
    // il tentativo NON e' un successo: nessun frame lease, fail-closed.
    if (!jtiRegistry.commit(jtiHold)) {
      leaseLog.log({ event: 'commit-failed', cell: cellId, reason: 'jti', ts: now() });
      return denyReconnect(socket);
    }
    // Riga di successo redatta: scadenza del proof consegnato (= deadline del
    // bound appena committato) e chiave del verifier, niente leaseId grezzo.
    leaseLog.log({
      event: 'reconnected', cell: cellId, generation: reattached.generation,
      deadline: reattached.graceDeadline, verifierKeyId: out.keyId, ts: now(),
      // Il tag dice cio' che vale DOPO il bind: il controllo armato.
      ...(riarmo && controlArmato(cellId) ? { tag: 'control-rearmed' } : {}),
    });
    // Il proof del frame lease nasce DAL commit appena fatto (issuedAt =
    // D − TTL): stessa deadline del bound appena persistito, non una lettura di
    // clock nuova. bindLiveSocket riuscito implica commit fatto: il ramo senza
    // proof è difensivo (fail-closed: il detentore resta col proof pregresso,
    // coperto dalla stessa D monotona).
    const commitIssuedAt = entry.lastCommit ? entry.lastCommit.issuedAt : null;
    writeSafe(socket, commitIssuedAt != null
      ? { type: 'lease', leaseId: reattached.leaseId, proof: issueLeaseProof(cellId, entry, reattached, { issuedAt: commitIssuedAt }) }
      : { type: 'lease', leaseId: reattached.leaseId });
  }

  // --- API pubblica ---

  // cellId -> { opToken, sp, entry, promise }
  const inFlightCellOpens = new Map();

  // Opens the per-cell stable UDS endpoint 0o600, reusing the entry's known
  // identity and stablePath. Idempotent: if the entry already has a live
  // stableServer it does nothing, and concurrent callers on the same cellId
  // coalesce onto the single in-flight open instead of unlinking/listening twice.
  async function openEndpointCoalesced(cellId, entry, { reserveToken = null } = {}) {
    if (closed) {
      throw new Error('cell-lease: manager is closed');
    }
    const existingOpen = inFlightCellOpens.get(cellId);
    if (existingOpen) {
      const sp = await existingOpen.promise;
      if (closed) {
        throw new Error('cell-lease: manager is closed');
      }
      if (entry && entry !== existingOpen.entry && existingOpen.entry && existingOpen.entry.stableServer) {
        entry.stablePath = existingOpen.entry.stablePath;
        entry.stableServer = existingOpen.entry.stableServer;
        entry.ownedEndpoint = existingOpen.entry.ownedEndpoint;
      }
      return { stablePath: sp, openedByCaller: false, opToken: existingOpen.opToken };
    }
    if (entry.stableServer) {
      return {
        stablePath: entry.stablePath,
        openedByCaller: false,
        opToken: ownerRecord(entry.stablePath)?.opToken || null,
      };
    }

    let sp = entry.stablePath;
    if (!sp) {
      const resolved = resolveCellSocket(cellId);
      if (!resolved.ok) logAndThrowSocketError(cellId, resolved);
      sp = resolved.path;
    } else if (!validCellId(cellId) || Buffer.byteLength(sp, 'utf8') > socketPathLimit(seams.platform)) {
      logAndThrowSocketError(cellId, { ok: false, reason: validCellId(cellId) ? 'path-too-long' : 'invalid-cell-id' });
    }
    assertNoSocketConflict(sp, cellId);
    const existingOwner = ownerRecord(sp);
    const priorOwner = (existingOwner && existingOwner.persistent === true && existingOwner.cellId === cellId)
      ? { ...existingOwner }
      : null;
    const opToken = reserveToken != null && existingOwner && existingOwner.opToken === reserveToken
      ? reserveToken
      : ++openSeq;
    const ownerPersistent = priorOwner !== null;
    endpointOwners.set(sp, { cellId, opToken, source: 'open', persistent: ownerPersistent });

    const openRec = {
      opToken,
      cellId,
      sp,
      server: null,
      priorOwner,
      serverClosed: false,
      serverEmittedClose: false,
      listenCompleted: false,
      finishRequestedAfterAbort: false,
      logicalSettled: false,
      physicalSettled: false,
      abortedByClose: false,
      residualUnknown: false,
      abortLogical: null,
    };
    inFlightOpens.set(opToken, openRec);

    const cellOpenRec = { opToken, sp, entry, promise: null };
    inFlightCellOpens.set(cellId, cellOpenRec);

    const openPromise = (async () => {
      let cleanupFailed = false;
      try {
        ensureRuntimeDir(dir);
        if (closed || openRec.abortedByClose || ownerRecord(sp)?.opToken !== opToken) {
          throw new Error('cell-lease: open aborted before bind');
        }
        try { fsImpl.unlinkSync(sp); } catch (_) {}
        const server = netImpl.createServer((sock) => onStableConnection(cellId, sock));
        const srvRec = registerOwnedServer(server);
        openRec.server = server;
        await new Promise((resolve, reject) => {
          const finishLogicalReject = (err) => {
            if (openRec.logicalSettled) return;
            openRec.logicalSettled = true;
            reject(err);
          };
          const finishLogicalResolve = () => {
            if (openRec.logicalSettled) return;
            openRec.logicalSettled = true;
            resolve();
          };
          const finishPhysical = ({ keepResidual = false, closeFailed = false } = {}) => {
            if (openRec.physicalSettled) return;
            const hasPendingServerClose = Boolean(
              openRec.server
              && !openRec.serverEmittedClose
              && srvRec
              && srvRec.attestable
              && !srvRec.closeFailed
              && !closeFailed
              && !cleanupFailed
              && !openRec.residualUnknown
            );
            if (hasPendingServerClose && !keepResidual) {
              openRec.finishRequestedAfterAbort = true;
              return;
            }
            openRec.physicalSettled = true;
            inFlightOpens.delete(opToken);
            if (keepResidual || cleanupFailed || openRec.residualUnknown || closeFailed || (srvRec && !srvRec.attestable)) {
              recordResidual({
                opToken,
                cellId,
                sp,
                server,
                serverClosed: Boolean(!closeFailed && openRec.serverEmittedClose),
                unlinked: false,
                state: 'cleanup-failed',
              });
              maybeResolveWhenClosed();
              return;
            }
            const unres = unresolvedOpens.get(opToken);
            if (unres && unres.state === 'pending-at-close') {
              unresolvedOpens.delete(opToken);
              releaseOwnerIfOwned(sp, opToken, null);
            }
            maybeResolveWhenClosed();
          };
          openRec.abortLogical = () => {
            finishLogicalReject(new Error('cell-lease: manager is closed'));
          };

          const onServerClose = () => {
            openRec.serverEmittedClose = true;
            openRec.serverClosed = true;
            if (closed || openRec.abortedByClose || openRec.finishRequestedAfterAbort) {
              finishPhysical({ keepResidual: cleanupFailed || openRec.residualUnknown });
            }
            maybeResolveWhenClosed();
          };
          if (typeof server.once === 'function') {
            server.once('close', onServerClose);
          }

          const onListenError = (err) => {
            const closeRes = requestServerClose(server, {
              allowNotRunning: true,
              onError: () => {
                cleanupFailed = true;
                openRec.residualUnknown = true;
                openRec.serverClosed = false;
                recordResidual({
                  opToken,
                  cellId,
                  sp,
                  server,
                  serverClosed: false,
                  unlinked: false,
                  state: 'cleanup-failed',
                });
              },
            });
            openRec.serverClosed = closeRes.ok;
            if (closeRes.closeThrew) {
              cleanupFailed = true;
              openRec.residualUnknown = true;
            }
            if ((closed || openRec.abortedByClose) && !openRec.serverEmittedClose && !closeRes.closeThrew && srvRec.attestable) {
              recordResidual({
                opToken,
                cellId,
                sp,
                server,
                serverClosed: false,
                unlinked: false,
                state: 'pending-at-close',
              });
              openRec.finishRequestedAfterAbort = true;
            } else {
              finishPhysical({
                keepResidual: closeRes.closeThrew || !srvRec.attestable,
                closeFailed: closeRes.closeThrew || !srvRec.attestable,
              });
            }
            finishLogicalReject(err);
          };
          if (typeof server.once === 'function') {
            server.once('error', onListenError);
          }
          // Niente piu' set/restore di process.umask:
          // process.umask e' GLOBALE e la coppia set/restore non e' atomica: sotto
          // openEndpoint concorrenti il restore di uno ripristinava lo 0o177 appena
          // settato dall'altro e il processo restava driftato. La protezione e'
          // (1) la directory owner-only verificata a OGNI bind (ensureRuntimeDir,
          // subito PRIMA del listen, eseguita non presupposta) e (2) il chmod 0o600
          // forzato qui sotto, che NON ingoia il fallimento.
          server.listen(sp, () => {
            openRec.listenCompleted = true;
            if (typeof server.removeListener === 'function') {
              server.removeListener('error', onListenError);
            }
            server.unref();
            // Refuse late chmod/unlink/publish once manager closed or ownership changed.
            if (closed || openRec.abortedByClose || ownerRecord(sp)?.opToken !== opToken) {
              const closeRes = requestServerClose(server, {
                allowNotRunning: openRec.abortedByClose,
                onError: () => {
                  cleanupFailed = true;
                  openRec.residualUnknown = true;
                  openRec.serverClosed = false;
                  recordResidual({
                    opToken,
                    cellId,
                    sp,
                    server,
                    serverClosed: false,
                    unlinked: false,
                    state: 'cleanup-failed',
                  });
                },
              });
              openRec.serverClosed = closeRes.ok;
              if (closeRes.closeThrew) {
                cleanupFailed = true;
                openRec.residualUnknown = true;
              }
              finishPhysical({
                keepResidual: closeRes.closeThrew || openRec.residualUnknown || !srvRec.attestable,
                closeFailed: closeRes.closeThrew || !srvRec.attestable,
              });
              finishLogicalReject(new Error('cell-lease: open aborted by close'));
              return;
            }
            // The chmod enforces/verifies 0o600; its failure must NOT be swallowed.
            try {
              fsImpl.chmodSync(sp, 0o600);
            } catch (e) {
              const closeRes = requestServerClose(server, {
                allowNotRunning: false,
                onError: () => {
                  cleanupFailed = true;
                  openRec.residualUnknown = true;
                  openRec.serverClosed = false;
                },
              });
              const serverCloseFailed = closeRes.closeThrew || !srvRec.attestable;
              if (serverCloseFailed) {
                cleanupFailed = true;
              } else {
                openRec.serverClosed = true;
              }
              let unlinkOk = false;
              if (!closed && !openRec.abortedByClose && ownerRecord(sp)?.opToken === opToken) {
                try {
                  fsImpl.unlinkSync(sp);
                  unlinkOk = true;
                } catch (ue) {
                  if (ue && ue.code === 'ENOENT') {
                    unlinkOk = true;
                  } else {
                    cleanupFailed = true;
                  }
                }
              }
              if (cleanupFailed || closed || openRec.abortedByClose || !openRec.serverEmittedClose) {
                if (cleanupFailed) openRec.residualUnknown = true;
                if (serverCloseFailed) {
                  // Server was never closed cleanly; residual must remain locked until attested server close.
                  openRec.serverClosed = false;
                }
                if (cleanupFailed || openRec.residualUnknown || closed || openRec.abortedByClose) {
                  recordResidual({
                    opToken,
                    cellId,
                    sp,
                    server,
                    serverClosed: Boolean(!serverCloseFailed && openRec.serverEmittedClose),
                    unlinked: unlinkOk,
                    state: (cleanupFailed || openRec.residualUnknown) ? 'cleanup-failed' : 'pending-at-close',
                  });
                }
              }
              finishPhysical({ keepResidual: cleanupFailed || openRec.residualUnknown, closeFailed: serverCloseFailed });
              finishLogicalReject(e);
              return;
            }
            if (closed || openRec.abortedByClose || ownerRecord(sp)?.opToken !== opToken) {
              const closeRes = requestServerClose(server, {
                allowNotRunning: false,
                onError: () => {
                  cleanupFailed = true;
                  openRec.residualUnknown = true;
                  openRec.serverClosed = false;
                  recordResidual({
                    opToken,
                    cellId,
                    sp,
                    server,
                    serverClosed: false,
                    unlinked: false,
                    state: 'cleanup-failed',
                  });
                },
              });
              openRec.serverClosed = closeRes.ok;
              if (closeRes.closeThrew) {
                cleanupFailed = true;
                openRec.residualUnknown = true;
              }
              finishPhysical({
                keepResidual: closeRes.closeThrew || openRec.residualUnknown || !srvRec.attestable,
                closeFailed: closeRes.closeThrew || !srvRec.attestable,
              });
              finishLogicalReject(new Error('cell-lease: open aborted by close'));
              return;
            }
            // Keep openRec in inFlightOpens across publication so close() between
            // listen resolution and entry.stableServer assignment still censors it.
            finishLogicalResolve();
          });
        });
      } catch (e) {
        if (!openRec.server) {
          openRec.physicalSettled = true;
          inFlightOpens.delete(opToken);
        } else if (!openRec.physicalSettled && !openRec.serverEmittedClose && !(cleanupFailed || openRec.residualUnknown)) {
          openRec.finishRequestedAfterAbort = true;
        }
        const unres = unresolvedOpens.get(opToken);
        if (cleanupFailed || openRec.residualUnknown || unres) {
          recordResidual({
            opToken,
            cellId,
            sp,
            server: openRec.server,
            serverClosed: Boolean(openRec.serverEmittedClose),
            unlinked: false,
            state: (cleanupFailed || openRec.residualUnknown) ? 'cleanup-failed' : (unres ? unres.state : 'cleanup-failed'),
          });
        } else if (!openRec.server || openRec.serverEmittedClose || (!closed && !openRec.abortedByClose)) {
          releaseOwnerIfOwned(sp, opToken, closed ? null : priorOwner);
        }
        maybeResolveWhenClosed();
        throw e;
      }
      if (closed || openRec.abortedByClose || ownerRecord(sp)?.opToken !== opToken) {
        const srvRec = openRec.server ? registerOwnedServer(openRec.server) : null;
        const closeRes = openRec.server
          ? requestServerClose(openRec.server, {
            allowNotRunning: false,
            onError: () => {
              openRec.residualUnknown = true;
              recordResidual({
                opToken,
                cellId,
                sp,
                server: openRec.server,
                serverClosed: false,
                unlinked: false,
                state: 'cleanup-failed',
              });
            },
          })
          : { ok: true, closeThrew: false };
        const abortCleanupErr = closeRes.closeThrew || (srvRec && !srvRec.attestable);
        if (openRec.serverEmittedClose && !abortCleanupErr && !openRec.residualUnknown) {
          openRec.physicalSettled = true;
          inFlightOpens.delete(opToken);
          unresolvedOpens.delete(opToken);
          releaseOwnerIfOwned(sp, opToken, null);
        } else if (abortCleanupErr || openRec.residualUnknown) {
          openRec.residualUnknown = true;
          openRec.physicalSettled = true;
          inFlightOpens.delete(opToken);
          recordResidual({
            opToken,
            cellId,
            sp,
            server: openRec.server,
            serverClosed: false,
            unlinked: false,
            state: 'cleanup-failed',
          });
        } else {
          openRec.finishRequestedAfterAbort = true;
          recordResidual({
            opToken,
            cellId,
            sp,
            server: openRec.server,
            serverClosed: false,
            unlinked: false,
            state: 'pending-at-close',
          });
        }
        maybeResolveWhenClosed();
        throw new Error('cell-lease: open aborted by close');
      }
      entry.stablePath = sp;
      entry.stableServer = openRec.server;
      entry.ownedEndpoint = true;
      endpointOwners.set(sp, { cellId, opToken, source: 'live', persistent: true });
      openRec.physicalSettled = true;
      inFlightOpens.delete(opToken);
      return sp;
    })();

    cellOpenRec.promise = openPromise;
    try {
      const openedPath = await openPromise;
      return { stablePath: openedPath, openedByCaller: true, opToken: cellOpenRec.opToken };
    } finally {
      if (inFlightCellOpens.get(cellId) === cellOpenRec) {
        inFlightCellOpens.delete(cellId);
      }
    }
  }

  async function openEndpoint(cellId, entry, opts = {}) {
    const res = await openEndpointCoalesced(cellId, entry, opts);
    return res.stablePath;
  }

  // track() serializzato PER CELLA. Due track
  // simultanei sulla stessa cella vedevano entrambi cells.get() vuoto, generavano
  // due identity divergenti e il perdente restava con un'identity inutile. La
  // catena per cellId fa attendere al secondo la fine del primo; poi
  // l'idempotenza esistente fa riusare la STESSA identity.
  const trackGates = new Map(); // cellId -> Promise<void> (completamento del turno)
  function track(cellId) {
    if (closed) {
      return Promise.reject(new Error('cell-lease: manager is closed'));
    }
    const prev = trackGates.get(cellId) || Promise.resolve();
    const run = prev.then(() => trackSerialized(cellId));
    const next = run.then(() => {}, () => {});
    trackGates.set(cellId, next);
    next.then(() => { if (trackGates.get(cellId) === next) trackGates.delete(cellId); });
    return run;
  }

  // Apertura lato server in up(): genera launchEpoch, persiste PER CELLA, apre
  // l'endpoint stabile UDS 0o600. Ritorna i dati da inserire nel payload.
  // 2b: nessuna capability nel ritorno — il proof supervisore arriva sul canale
  // lease all'attach, non nel payload (il detentore lo riceve dal server).
  // Chiamata SOLO tramite track() qui sopra (serializzazione per cella).
  async function trackSerialized(cellId) {
    if (closed) {
      throw new Error('cell-lease: manager is closed');
    }
    const resolved = resolveCellSocket(cellId);
    if (!resolved.ok) {
      logAndThrowSocketError(cellId, resolved);
    }
    assertNoSocketConflict(resolved.path, cellId);

    const existing = cells.get(cellId);
    const hadExisting = !!existing;
    // Snapshot live cell state before open/persist so a persistence failure
    // restores the active lease, endpoint, and ownership instead of deleting a live entry.
    const existingSnapshot = existing ? {
      launchEpoch: existing.launchEpoch,
      stablePath: existing.stablePath, stableServer: existing.stableServer,
      ownedEndpoint: existing.ownedEndpoint === true,
      lease: existing.lease, socket: existing.socket, graceTimer: existing.graceTimer,
      graceDeadline: existing.graceDeadline, subject: existing.subject,
    } : null;
    const serverBeforeOpen = existing ? existing.stableServer : null;
    const targetPath = (existing && existing.stablePath) || resolved.path;
    assertNoSocketConflict(targetPath, cellId);

    const reservedHere = !hadExisting && !ownerRecord(targetPath);
    const reserveToken = reservedHere ? ++openSeq : (ownerRecord(targetPath)?.opToken || null);
    if (reservedHere) {
      endpointOwners.set(targetPath, { cellId, opToken: reserveToken, source: 'track', persistent: false });
    }

    try {
      ensureRuntimeDir(dir);
      // Validate persisted epoch format on the second entry point too (same 16-hex invariant as boot);
      // unreadable or malformed records yield null so a fresh valid identity can repair disk state.
      let persistedEpoch = null;
      try {
        const persisted = readPersistedCell(cellId);
        if (persisted && typeof persisted.launchEpoch === 'string' && EPOCH_RE.test(persisted.launchEpoch)) {
          persistedEpoch = persisted.launchEpoch;
        }
      } catch (e) {
        leaseLog.log({ event: 'commit-failed', cell: cellId, reason: 'persist-read', ts: now() });
      }
      // Reuse existing memory or valid persisted launchEpoch across restarts;
      // never rotate identity for an already known cell.
      const launchEpoch = (existing && existing.launchEpoch)
        || persistedEpoch
        || crypto.randomBytes(8).toString('hex');
      const entry = existing
        || { launchEpoch, stablePath: targetPath, stableServer: null, ownedEndpoint: false, lease: null, socket: null, graceTimer: null,
          graceDeadline: now() + PROOF_TTL_MS, lastCommit: null };
      entry.launchEpoch = launchEpoch;
      if (!entry.stablePath) entry.stablePath = targetPath;
      const openRes = await openEndpointCoalesced(cellId, entry, { reserveToken });
      if (closed) {
        if (!hadExisting && openRes.openedByCaller && entry.stableServer) {
          try {
            entry.stableServer.close();
          } catch (_) {
            closeFailures += 1;
            const residTok = reserveToken || openRes.opToken || ++openSeq;
            recordResidual({
              opToken: residTok,
              cellId,
              sp: targetPath,
              server: entry.stableServer,
              serverClosed: false,
              unlinked: false,
              state: 'cleanup-failed',
            });
          }
          entry.stableServer = null;
        }
        throw new Error('cell-lease: manager is closed');
      }
      cells.set(cellId, entry);
      const persistOutcome = persistEntry(cellId, entry);
      if (persistOutcome !== 'committed') {
        // Distinguish rollback: restore snapshot and prior server/ownership for an existing live/loaded
        // cell, whereas a brand-new unpersisted cell tears down its new socket and releases ownership unless cleanup/rename outcome is uncertain.
        if (hadExisting) {
          entry.launchEpoch = existingSnapshot.launchEpoch;
          entry.lease = existingSnapshot.lease;
          entry.socket = existingSnapshot.socket;
          entry.graceTimer = existingSnapshot.graceTimer;
          entry.graceDeadline = existingSnapshot.graceDeadline;
          entry.subject = existingSnapshot.subject;
          if (persistOutcome === 'uncertain') entry.lastPersist = 'uncertain';
          if (openRes.openedByCaller && entry.stableServer && entry.stableServer !== serverBeforeOpen) {
            const rolledBackServer = entry.stableServer;
            const rbSrvRec = registerOwnedServer(rolledBackServer);
            const residTok = reserveToken || openRes.opToken || ++openSeq;
            const rbRes = requestServerClose(rolledBackServer, {
              allowNotRunning: false,
              onError: () => {
                recordResidual({
                  opToken: residTok,
                  cellId,
                  sp: targetPath,
                  server: rolledBackServer,
                  serverClosed: false,
                  unlinked: false,
                  state: 'cleanup-failed',
                });
              },
            });
            if (rbRes.closeThrew || (rbSrvRec && !rbSrvRec.attestable)) {
              recordResidual({
                opToken: residTok,
                cellId,
                sp: targetPath,
                server: rolledBackServer,
                serverClosed: false,
                unlinked: false,
                state: 'cleanup-failed',
              });
            }
            entry.stableServer = serverBeforeOpen;
            entry.stablePath = existingSnapshot.stablePath;
            entry.ownedEndpoint = existingSnapshot.ownedEndpoint;
          }
          cells.set(cellId, entry);
        } else {
          cells.delete(cellId);
          let cleanupErr = false;
          let closeThrew = false;
          let unlinkOk = false;
          const failedSrv = openRes.openedByCaller ? entry.stableServer : null;
          const residTok = reserveToken || openRes.opToken || ++openSeq;
          let failedSrvRec = null;
          if (failedSrv) {
            failedSrvRec = registerOwnedServer(failedSrv);
            const failCloseRes = requestServerClose(failedSrv, {
              allowNotRunning: false,
              onError: () => {
                recordResidual({
                  opToken: residTok,
                  cellId,
                  sp: targetPath,
                  server: failedSrv,
                  serverClosed: false,
                  unlinked: unlinkOk,
                  state: 'cleanup-failed',
                });
              },
            });
            closeThrew = failCloseRes.closeThrew || (failedSrvRec && !failedSrvRec.attestable);
            if (closeThrew) cleanupErr = true;
            if (!closeThrew && ownerCellId(entry.stablePath) === cellId) {
              try {
                fsImpl.unlinkSync(entry.stablePath);
                unlinkOk = true;
              } catch (ue) {
                if (ue && ue.code === 'ENOENT') {
                  unlinkOk = true;
                } else {
                  cleanupErr = true;
                }
              }
            }
          }
          if (cleanupErr) {
            recordResidual({
              opToken: residTok,
              cellId,
              sp: targetPath,
              server: failedSrv,
              serverClosed: Boolean(!closeThrew && failedSrvRec && failedSrvRec.closeEmitted),
              unlinked: unlinkOk,
              state: 'cleanup-failed',
            });
          } else if (persistOutcome === 'uncertain') {
            const uncTok = reserveToken || openRes.opToken || ++openSeq;
            endpointOwners.set(targetPath, { cellId, opToken: uncTok, source: 'uncertain-persist', persistent: true });
          } else if (reservedHere) {
            releaseOwnerIfOwned(targetPath, reserveToken, null);
          }
        }
        const persistErr = new Error(
          persistOutcome === 'uncertain'
            ? `cell-lease: track(${cellId}) persist outcome uncertain`
            : `cell-lease: track(${cellId}) not persisted: store unwritable`,
        );
        persistErr.persistOutcome = persistOutcome;
        throw persistErr;
      }
      return { stablePath: entry.stablePath, launchEpoch };
    } catch (err) {
      if (reservedHere && !cells.has(cellId) && ownerRecord(targetPath)?.source !== 'residual'
        && ownerRecord(targetPath)?.source !== 'uncertain-persist') {
        releaseOwnerIfOwned(targetPath, reserveToken, null);
      }
      throw err;
    }
  }

  // Production recovery (fail-closed): at server boot the map is empty
  // and no lease survives. We reload the per-cell persisted
  // {launchEpoch, graceDeadline} and REOPEN the stable endpoint for every
  // known cell, so that a live supervisor reconnecting after the restart
  // finds the endpoint. The proof check needs no rebuilt state: the verifier
  // key is persisted per-installation.
  let booted = false;

  async function boot() {
    if (closed) {
      throw new Error('cell-lease: manager is closed');
    }
    const skippedActive = [];
    loadPersisted({ skippedActive });
    const initialTargets = [...cells.keys()];
    for (const cellId of initialTargets) {
      if (closed) {
        throw new Error('cell-lease: manager is closed');
      }
      const entry = cells.get(cellId);
      if (!entry || entry.stableServer) continue;
      const blocker = findPathBlocker(entry.stablePath, cellId);
      if (blocker) {
        leaseLog.log({
          event: 'commit-failed',
          cell: cellId,
          reason: blocker.kind === 'conflict' ? 'socket-conflict' : blocker.kind,
          ts: now(),
        });
        continue;
      }
      try {
        await openEndpointCoalesced(cellId, entry);
      } catch (e) {
        if (closed) throw e;
        leaseLog.log({ event: 'commit-failed', cell: cellId, reason: 'endpoint', ts: now() });
      }
    }
    for (const cellId of skippedActive) {
      if (closed) {
        throw new Error('cell-lease: manager is closed');
      }
      const pending = trackGates.get(cellId) || inFlightCellOpens.get(cellId)?.promise;
      if (pending) {
        try {
          await pending;
        } catch (e) {
          if (closed) throw e;
        }
      }
      if (closed) {
        throw new Error('cell-lease: manager is closed');
      }
      if (!cells.has(cellId)) {
        loadSinglePersistedCell(cellId);
        if (cells.has(cellId)) {
          leaseLog.log({ event: 'commit-failed', cell: cellId, reason: 'endpoint', ts: now() });
        }
      }
    }
    if (closed) {
      throw new Error('cell-lease: manager is closed');
    }
    // Una riga di inizio, redatta: la diagnostica del lease e' viva da qui.
    leaseLog.log({ event: 'lease-start', ts: now() });
    booted = true;
  }

  // Readiness DI NODO del manager: il manager è stato avviato (boot
  // completato) e ogni endpoint stabile aperto è effettivamente in ascolto.
  // NON è lo stato per cella (quello è status(cellId)): gli stati per cella
  // possono estendere questa superficie senza cambiarne il significato.
  // Derivato dallo stato vivo del manager, mai da un flag di configurazione.
  function readiness() {
    const entries = [...cells.values()];
    return {
      booted: booted === true,
      listening: entries.filter((e) => e.stableServer && e.stableServer.listening === true).length,
      tracked: entries.length,
      ...closeSnapshotCounts(),
    };
  }

  // Initial one-shot broker connection: authenticated by the broker nonce;
  // here we bind the connection to the lease (first contact).
  // attachInitial writes nothing on the wire. While the payload is delivered
  // the channel belongs to the broker protocol (length-prefixed u32 frames):
  // a JSON line written before the payload would corrupt the receivePayload
  // read and the child would never be born — measured by the gate
  // (internal review, positive result). The supervisor proof arrives with the
  // ACK of the first refresh, which the lease-client sends IMMEDIATELY at
  // startup: the attach->first-ack window without a held proof is fail-closed
  // (reconnect refused -> grace -> onLost), consistent with the model that no
  // persisted commit means no promised recovery.
  function attachInitial(cellId, socket, { generation = 0 } = {}) {
    registerOwnedSocket(socket);
    if (closed) {
      destroyTrackedSocket(socket, { countFailure: true });
      return false;
    }
    const entry = cells.get(cellId);
    if (!entry) return false;
    const lease = L.openLease({ cellId, launchEpoch: entry.launchEpoch, generation, leaseId: L.newLeaseId(), now: now() });
    if (!lease) return false;
    return bindLiveSocket(cellId, entry, socket, { lease });
  }

  // --- Canale di controllo del ciclo di stop ---

  // Arma il ticket di controllo di un lancio: il TOKEN vive solo nel payload
  // di lancio (canale broker autenticato dal nonce one-shot) e nel
  // coordinatore; qui resta SOLO l'hash sha256. Il ticket e' legato alla
  // cella di QUESTA entry e al launchId del lancio in corso. Ritorna l'hash
  // (diagnostica pubblica), mai il token.
  function armControl(cellId, { launchId, token } = {}) {
    if (!validCellId(cellId)) return null;
    if (typeof launchId !== 'string' || !/^[a-f0-9]{16}$/.test(launchId)) return null;
    if (typeof token !== 'string' || token.length === 0 || token.length > 256) return null;
    const entry = cells.get(cellId);
    if (!entry) return null;
    if (!entry.controlEpochs) {
      entry.controlEpochs = controlProtocol.creaEpoche();
      entry.controlDedup = controlProtocol.creaDedup();
    }
    const verifier = entry.controlVerifier || controlProtocol.creaVerificatore();
    let hash;
    try { hash = verifier.arma(token); } catch (_) { return null; }
    entry.controlVerifier = verifier;
    entry.controlLaunchId = launchId;
    // Un lancio nuovo chiude la revoca del lancio precedente.
    entry.controlRevoked = false;
    // Legame persistito: dopo un riavvio del demone il controllo di QUESTO
    // lancio riarma solo da qui e solo con tutte le prove. Un fallimento qui
    // non tocca il lancio: costa solo la riattestazione.
    try {
      entry.controlBinding = firmaControlBinding(cellId, entry, {
        launchId, tokenHash: hash, epoch: entry.controlEpoch || 0,
      });
      if (persistEntry(cellId, entry) === 'committed') entry.controlRevokePending = false;
    } catch (_) {
      entry.controlBinding = null;
    }
    // Re-arm (even the same launch with a different token): the previous
    // ticket's cache is no longer valid and its waiting requests cannot
    // correlate.
    invalidaPrepareCache(entry);
    if (entry.preparePending) entry.preparePending.clear();
    return { hash };
  }

  // Revoca a fine lancio (down completato o lancio fallito): da qui nessun
  // frame di controllo e' piu' ammesso per la cella.
  function revokeControl(cellId) {
    const entry = cells.get(cellId);
    if (!entry) return false;
    if (entry.controlVerifier) entry.controlVerifier.revoca();
    entry.controlLaunchId = null;
    // Revoca DUREVOLE, a esito gestito: nessun riarmo da qui (flag in
    // memoria) e nessun legame su disco. Finche la scrittura non riesce la
    // revoca resta da completare: l'esito e' false, il riarmo e' rifiutato
    // lo stesso e la scrittura si ritenta a ogni revoca e a ogni
    // riconnessione (completaRevocaControl).
    entry.controlRevoked = true;
    if (entry.controlBinding) {
      // Il lancio del legame: la barriera di riserva marca il SUO record.
      entry.controlRevocaLaunchId = entry.controlBinding.launchId;
      entry.controlBinding = null;
      entry.controlRevokePending = true;
    }
    // Barriera a DUE fonti indipendenti: se il legame non sparisce dal disco,
    // si marca incerto il record del lancio (il riarmo lo chiede non incerto).
    let durevole = completaRevocaControl(cellId, entry);
    if (!durevole) durevole = barrieraRecordIncerto(cellId, entry);
    invalidaPrepareCache(entry);
    if (entry.preparePending) entry.preparePending.clear();
    // Il ciclo osservativo di questo lancio e' chiuso: ogni consultazione in
    // volo e ogni fotografia gia' ottenuta perdono il binding. Non dipende da
    // controlArmato (la lettura dopo un restart non arma nulla): e' un'epoca
    // separata.
    entry.promptCiclo = (entry.promptCiclo || 0) + 1;
    chiudiConsultazioni(entry, 'revoked');
    return durevole;
  }

  // Chiusura ANTICIPATA della lease EFFETTIVA di un lancio provato uscito
  // (canale di controllo morto, risposta del teardown persa): la grace armata
  // dall'EOF non ha piu' un supervisore che possa farla scadere e bloccherebbe
  // l'up successivo con LEASE_BLOCKS. La transizione e' CONDIZIONATA al
  // launchId del controllo armato: se il binding appartiene a un ALTRO lancio
  // questa lease non e' un effetto del down in corso e resta al suo
  // proprietario. La lease diventa expired ora — resta il bound persistito,
  // cosi' un reconnect tardivo resta rifiutato — e non si cancella.
  function rilasciaLeaseDelLancio(cellId, launchId) {
    const entry = cells.get(cellId);
    if (!entry || !entry.lease) return false;
    if (typeof launchId !== 'string' || !launchId) return false;
    if (entry.controlLaunchId !== launchId) return false;
    const t = now();
    if (L.isExpired(entry.lease, { now: t })) return false;
    clearGraceTimer(entry);
    entry.lease = { ...entry.lease, state: 'grace', graceDeadline: t };
    entry.graceDeadline = Math.max(
      Number.isSafeInteger(entry.graceDeadline) && entry.graceDeadline > 0 ? entry.graceDeadline : 0,
      t,
    );
    leaseLog.log({ event: 'terminal', cell: cellId, reason: 'launch-closed', generation: entry.lease.generation, ts: t });
    persistEntry(cellId, entry);
    return true;
  }

  // Spedisce un frame di controllo (NC -> coordinatore) sulla connessione
  // viva della cella. SOLO scrittura: l'esito del ciclo di stop non e' mai
  // l'ACK della write, e' cio' che il coordinatore ossvera e dichiara.
  function sendControl(cellId, frame) {
    const entry = cells.get(cellId);
    if (!entry) return false;
    // The stop invalidates AT ONCE, before encoding and writing: even a failed
    // write leaves the cache cold and the same epoch cannot become warm again
    // with a late prepare-ack.
    if (frame && frame.op === 'stop') {
      invalidaPrepareCache(entry);
      // No pending record survives the normative invalidation, and the latch
      // carries the launch it was issued for, not just the epoch.
      if (entry.preparePending) entry.preparePending.clear();
      entry.prepareBlocked = { launchId: entry.controlLaunchId, epoch: entry.controlEpoch };
    }
    if (!entry.socket || entry.socket.destroyed) return false;
    const isPrepare = !!frame && frame.op === 'prepare';
    let prenotazione = null;
    if (isPrepare) {
      const pending = pendingPrepareDi(entry);
      // Only a request that carries the launch armed for this cell can become
      // authoritative. A frame for another launch is still written as before,
      // but it is not censused, so its ack can never correlate.
      const autorevole = typeof frame.launchId === 'string' && frame.launchId === entry.controlLaunchId;
      if (autorevole && !pending.has(frame.requestId)) {
        // Cap of the waiting requests in an entry and epoch: the prepare past
        // the 64th is refused BEFORE the write.
        const epoca = entry.controlEpoch;
        let correnti = 0;
        for (const voce of pending.values()) if (voce && voce.epoch === epoca) correnti += 1;
        if (correnti >= MAX_PREPARE_PENDING) return false;
        prenotazione = { ...bindingCorrente(entry), seq: ++prepareSeq };
        pending.set(frame.requestId, prenotazione);
      }
    }
    const sgancia = () => {
      if (!prenotazione) return;
      const pending = entry.preparePending;
      if (pending && pending.get(frame.requestId) === prenotazione) pending.delete(frame.requestId);
    };
    // L'epoca corrente della connessione viene iniettata QUI: e' il server
    // che la conosce, il chiamante non la calcola.
    let line;
    try { line = controlProtocol.codifica({ ...frame, epoch: entry.controlEpoch }); } catch (_) { sgancia(); return false; }
    try { entry.socket.write(line); return true; } catch (_) { sgancia(); return false; }
  }

  // Epoca corrente del canale di controllo (diagnostica/verifica).
  function controlEpoch(cellId) {
    const entry = cells.get(cellId);
    return entry ? entry.controlEpoch : 0;
  }

  function controlArmato(cellId) {
    const entry = cells.get(cellId);
    const hash = entry && entry.controlVerifier ? entry.controlVerifier.hash : '';
    return !!(entry && entry.controlLaunchId && typeof hash === 'string' && hash.length === 64);
  }

  function controlConnesso(cellId) {
    const entry = cells.get(cellId);
    return !!(entry && entry.socket && !entry.socket.destroyed && entry.socket.writable);
  }

  // SYNCHRONOUS read-only consultation of the prepare-ack cache. TRUE only if
  // EVERY binding matches the present — launch, epoch, generation, socket
  // identity, hash of the armed verifier — the manager is not closed, the
  // channel is writable, no stop has latched the epoch, and the caller deadline
  // is finite and strictly ahead of the caller clock. No mutable object leaves
  // this function: a boolean.
  function consultaPrepareCache(cellId, { launchId, deadlineAt, monoNow: orologioCaller } = {}) {
    const entry = cells.get(cellId);
    if (!entry || closed || closeInitiated) return false;
    const cache = entry.prepareCache;
    if (!cache) return false;
    if (latchPostStop(entry)) return false;
    if (typeof launchId !== 'string' || launchId !== cache.launchId) return false;
    if (entry.controlLaunchId !== cache.launchId) return false;
    if (!entry.controlVerifier || entry.controlVerifier.hash !== cache.verifierHash) return false;
    if (entry.controlEpoch !== cache.epoch) return false;
    const socket = entry.socket;
    if (!socket || socket !== cache.socket || socket.destroyed || socket.writable !== true) return false;
    const generation = entry.lease ? entry.lease.generation : null;
    if (generation !== cache.generation) return false;
    if (!Number.isFinite(deadlineAt)) return false;
    // The caller clock is mandatory for an hit: the manager cannot attest the
    // time domain of a deadline it was merely handed, so a missing, mistyped,
    // throwing or non-finite callback is a miss. The manager clock stays for
    // the diagnostic timestamp only.
    if (typeof orologioCaller !== 'function') return false;
    let adesso;
    try { adesso = orologioCaller(); } catch (_) { return false; }
    if (!Number.isFinite(adesso)) return false;
    return deadlineAt > adesso;
  }

  function controlLaunchIdDi(cellId) {
    const entry = cells.get(cellId);
    return entry && typeof entry.controlLaunchId === 'string' ? entry.controlLaunchId : null;
  }

  function ascoltaControl(fn) {
    if (typeof fn !== 'function') return () => {};
    ascoltatoriControl.push(fn);
    return () => {
      const i = ascoltatoriControl.indexOf(fn);
      if (i >= 0) ascoltatoriControl.splice(i, 1);
    };
  }

  function suChiusuraControl(cellId, cb) {
    const entry = cells.get(cellId);
    const sock = entry && entry.socket;
    if (typeof cb !== 'function') return () => {};
    if (!sock || sock.destroyed) {
      queueMicrotask(cb);
      return () => {};
    }
    const onClose = () => { try { cb(); } catch (_) {} };
    sock.once('close', onClose);
    return () => { try { sock.off('close', onClose); } catch (_) {} };
  }

  // Riscontro reale di uscita del supervisore: prova distinta da EOF,
  // correlata al launchId e all'identita' del supervisore (panePid + starttime pre-stop).
  async function attendiUscita(cellId, opts = {}) {
    // Il motivo e' un'enumerazione bounded: dice QUALE prova e' mancata, senza
    // trascinare errori grezzi nel record pubblico.
    const no = (motivo) => ({ provato: false, motivo });
    const entry = cells.get(cellId);
    if (!entry) return no('sessione');
    const reqLaunchId = typeof opts === 'string' ? opts : (opts && opts.launchId);
    if (reqLaunchId && entry.controlLaunchId && entry.controlLaunchId !== reqLaunchId) {
      return no('launch');
    }
    const pid = typeof opts === 'object' && Number.isInteger(opts.panePid) && opts.panePid > 0
      ? opts.panePid : null;
    if (!pid) return no('pid');
    if (!procDisponibile()) return no('proc');

    // L'identita' DEVE essere stata catturata prima dello stop; nessun fallback
    // o ricattura tardiva dopo lo stop.
    if (!opts || typeof opts !== 'object' || opts.starttime == null || !Number.isFinite(opts.starttime)) {
      return no('starttime');
    }
    const expectedStarttime = opts.starttime;
    // Quanto si aspetta la prova: il chiamante passa il RESIDUO della propria
    // deadline (la down), cosi' la prova dura quanto il budget che la down ha
    // davvero. Il default resta quello storico per i chiamanti che non lo
    // passano; il tetto esterno resta al chiamante (conLimite).
    const timeoutMs = Number.isSafeInteger(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.min(opts.timeoutMs, 60000) : 500;
    const pollMs = risolviPollMs(opts.pollMs !== undefined ? opts.pollMs : defaultPollMs);

    // How long the close of the lease socket is awaited before moving on to
    // the polling of the pid. 100 ms by default (every caller that does not
    // pass the option). `attesaChiusuraMs` is passed only by the down when its
    // exit window was granted: the socket may then close later than 100 ms and
    // the wait runs up to that value, never past `timeoutMs`.
    const attesaChiusuraMs = Number.isSafeInteger(opts.attesaChiusuraMs) && opts.attesaChiusuraMs > 0
      ? opts.attesaChiusuraMs : 100;
    const inizioChiusura = now();
    if (entry.socket && !entry.socket.destroyed) {
      await new Promise((resolve) => {
        const onEnd = () => resolve();
        entry.socket.once('close', onEnd);
        setTimer(onEnd, Math.min(attesaChiusuraMs, timeoutMs));
      });
      if (entry.socket && !entry.socket.destroyed) return no('canale');
    }

    // With the option, the polling of the pid runs in the SAME residual: what
    // the close wait consumed is not given twice. Without it, as ever.
    const timeoutPolling = Number.isSafeInteger(opts.attesaChiusuraMs) && opts.attesaChiusuraMs > 0
      ? Math.max(0, timeoutMs - (now() - inizioChiusura)) : timeoutMs;
    const waitStart = now();
    while (now() - waitStart < timeoutPolling) {
      const cur = leggiStato(pid);
      if (cur.stato === 'terminato') {
        return { provato: true, pid, launchId: entry.controlLaunchId || reqLaunchId };
      }
      if (cur.stato === 'vivo' && cur.starttime !== expectedStarttime) {
        return { provato: true, pid, launchId: entry.controlLaunchId || reqLaunchId };
      }
      await new Promise((r) => setTimer(r, pollMs));
    }
    const finalCur = leggiStato(pid);
    if (finalCur.stato === 'terminato') {
      return { provato: true, pid, launchId: entry.controlLaunchId || reqLaunchId };
    }
    if (finalCur.stato === 'vivo' && finalCur.starttime !== expectedStarttime) {
      return { provato: true, pid, launchId: entry.controlLaunchId || reqLaunchId };
    }
    return no('scaduta');
  }

  const osservaUscita = attendiUscita;

  // At server boot (fail-closed): the map is empty. We reload only the
  // {launchEpoch, graceDeadline} persisted PER CELL, to recognize the
  // identities (the proof carries them signed) and to reject reconnects past
  // the grace. No lease/eligibility survives.
  // Un file malformato/corrotto salta la PROPRIA cella (logged); le altre
  // caricano. Con lo store unico di 2a un parse error buttava tutte.
  function loadSinglePersistedCell(cellId) {
    if (!validCellId(cellId)) {
      leaseLog.log({ event: 'commit-failed', reason: 'persist-entry', ts: now() });
      return false;
    }
    if (cells.has(cellId)) return false;
    let info;
    try {
      info = readPersistedCell(cellId);
    } catch (e) {
      leaseLog.log({ event: 'commit-failed', cell: cellId, reason: 'persist-entry', ts: now() });
      return false;
    }
    if (!info) return false;
    // Forma <> semantica: il runtime produce launchEpoch
    // come hex di 16 char. Fail-closed: formato errato = entry saltata.
    if (typeof info.launchEpoch !== 'string' || !EPOCH_RE.test(info.launchEpoch)) {
      leaseLog.log({ event: 'commit-failed', cell: cellId, reason: 'persist-entry', ts: now() });
      return false;
    }
    const resolved = resolveCellSocket(cellId);
    if (!resolved.ok) {
      leaseLog.log({ event: 'commit-failed', cell: cellId, reason: 'socket-path', ts: now() });
      return false;
    }
    const blocker = findPathBlocker(resolved.path, cellId);
    if (blocker) {
      leaseLog.log({
        event: 'commit-failed',
        cell: cellId,
        reason: blocker.kind === 'conflict' ? 'socket-conflict' : blocker.kind,
        ts: now(),
      });
      return false;
    }
    endpointOwners.set(resolved.path, {
      cellId,
      opToken: ++openSeq,
      source: 'recovery',
      persistent: true,
    });
    // L'endpoint stabile viene (ri)aperto da boot()/track(); qui registriamo
    // solo l'identita' nota + il bound di grace, cosicche' handleReconnect possa
    // validarli anche quando la cella non sia ancora passata di nuovo per track().
    // Legame del controllo persistito: qui solo la FORMA (fail-closed: una forma
    // diversa e' un legame assente, la cella si ripara lo stesso). La firma si
    // verifica al riarmo.
    let controlBinding = null;
    if (info.control !== undefined && info.control !== null) {
      controlBinding = formaControlBinding(info.control);
      if (!controlBinding) {
        leaseLog.log({ event: 'commit-failed', cell: cellId, reason: 'control-binding', ts: now() });
      }
    }
    cells.set(cellId, {
      launchEpoch: info.launchEpoch,
      // A missing/unreadable/non-integer graceDeadline assente/illeggibile/non-intero = bound trattato come scaduto (0 -> deny sempre).
      // Forma <> semantica: un bound oltre now()+2*GRACE_MS non e' producibile
      // da questa fetta: trattato come scaduto (0). Tolleranza 2*GRACE_MS per un
      // restart durante la grace. Fail-closed: bound assurdo = scaduto.
      graceDeadline: (Number.isInteger(info.graceDeadline) && info.graceDeadline > 0
        && info.graceDeadline <= now() + 2 * L.GRACE_MS) ? info.graceDeadline : 0,
      ...(controlBinding ? { controlBinding } : {}),
      stablePath: resolved.path, stableServer: null, ownedEndpoint: false, lease: null, socket: null, graceTimer: null,
    });
    return true;
  }

  function loadPersisted({ skippedActive = null } = {}) {
    if (closed) {
      throw new Error('cell-lease: manager is closed');
    }
    let files;
    try {
      files = fsImpl.readdirSync(stateDir);
    } catch (e) {
      if (e && e.code !== 'ENOENT') leaseLog.log({ event: 'commit-failed', reason: 'persist-scan', ts: now() });
      return;
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const cellId = file.slice(0, -'.json'.length);
      if (!validCellId(cellId)) {
        leaseLog.log({ event: 'commit-failed', reason: 'persist-entry', ts: now() });
        continue;
      }
      if (cells.has(cellId)) continue;
      if (skippedActive && (trackGates.has(cellId) || inFlightCellOpens.has(cellId))) {
        skippedActive.push(cellId);
        continue;
      }
      loadSinglePersistedCell(cellId);
    }
  }

  // -- superficie child: register / refresh / recovery -------------------
  //
  // Tre metodi DISTINTI perche' i loro valori di ritorno non possono mentire
  // l'uno con l'altro: register puo' rispondere 'pending' (la cella non e'
  // ancora tracciata); refresh su una registration viva risponde 'live' con un
  // proof nuovo e NON ha stati pendenti; recovery riprende un'incarnazione con
  // un proof scaduto da poco. Un metodo unico costringerebbe 'refresh' a un
  // valore di ritorno che mente in uno dei due casi.
  //
  // IncarnationId e' PER-REGISTRATION, mai globale — il register di una
  // cella crea la propria incarnazione e non tocca le altre. Le registration
  // vivono in memoria e NON sopravvivono al restart del processo (coerente col
  // fail-closed lease model): after a server restart the child
  // re-registers (new incarnation).
  //
  // L'unita' dell'attempt e' la PRESENTAZIONE di recovery, non la
  // connessione — una connessione puo' portare piu' presentazioni, e contare
  // connessioni conterebbe la cosa sbagliata. Ogni presentazione (anche negata)
  // consuma un attempt della propria registration; oltre il cap la
  // registration e' chiusa e serve un register nuovo.
  const childRegs = new Map(); // cellId -> { incarnationId, createdAt, lastAt, recoveryAttempts }
  const RECOVERY_ATTEMPT_CAP = 8;
  // Finestre del child, derivate dalle misure del lease:
  // Un proof vive PROOF_TTL_MS (60s) dall'ultimo refresh;
  //   - il recovery accetta un proof scaduto da meno di una grace (L.GRACE_MS):
  //     il detentore ha saltato i refresh, non e' stato sostituito;
  //   - quindi la registration e' viva fino a lastAt + PROOF_TTL_MS + GRACE_MS.
  // Senza il margine di grace la finestra di recovery sarebbe VUOTA: la
  // registration morirebbe esattamente col proof che dovrebbe riprendere.
  const CHILD_REG_WINDOW_MS = PROOF_TTL_MS + L.GRACE_MS;
  const CHILD_PROOF_GRACE_MS = L.GRACE_MS;

  function issueChildProof(cellId, reg) {
    return signProof(ensureVerifier(), {
      kind: 'child',
      cellId,
      incarnationId: reg.incarnationId,
      jti: crypto.randomBytes(8).toString('hex'),
      issuedAt: now(),
    }, { now });
  }

  function childRegister(cellId, { authority = false } = {}) {
    if (!validCellId(cellId)) return { status: 'denied', reason: 'cellId' };
    if (!cells.has(cellId)) {
      // La cella non e' (ancora) tracciata dal lease del supervisore: il join e'
      // Pendente. Solo register puo' rispondere cosi'.
      return { status: 'pending', retryAfterMs: L.REFRESH_MS };
    }
    const launchSubject = cells.get(cellId) && cells.get(cellId).subject;
    const reg = {
      // In authority mode the launch subject is the single source of this value;
      // legacy registrations keep their per-registration incarnation.
      incarnationId: (authority === true && launchSubject && launchSubject.incarnationId)
        || crypto.randomBytes(8).toString('hex'),
      createdAt: now(),
      lastAt: now(),
      recoveryAttempts: 0,
      // La provenienza della registration decide se il proof child puo mai
      // autorizzare il percorso identity shared: una registration nata dal
      // percorso legacy resta legacy anche con firma valida.
      authority: authority === true,
    };
    childRegs.set(cellId, reg);
    return {
      status: 'registered', incarnationId: reg.incarnationId, proof: issueChildProof(cellId, reg),
      ...(reg.authority ? { identityMode: 'authority' } : {}),
    };
  }

  function childRefresh(cellId, proof) {
    const reg = childRegs.get(cellId);
    if (!reg) return { status: 'no-registration' };
    const out = verifyProof(liveKeys(), proof, {
      now,
      expect: { kind: 'child', cellId, incarnationId: reg.incarnationId },
    });
    if (!out.ok) return { status: 'denied', reason: out.reason };
    if (now() >= reg.lastAt + CHILD_REG_WINDOW_MS) return { status: 'expired' };
    reg.lastAt = now();
    return {
      status: 'live', incarnationId: reg.incarnationId, proof: issueChildProof(cellId, reg),
      ...(reg.authority ? { identityMode: 'authority' } : {}),
    };
  }

  // Introspezione READ-ONLY del proof child: verifica firma, expiry e stato
  // della registration SENZA consumare nulla e senza toccare lastAt. Serve al
  // bridge MCP per risolvere il contesto shared a ogni tools/call; un proof
  // consumato qui resterebbe presentabile (e viceversa), perche questo gate
  // non e' l'authorizer one-shot ma la consulta dello stato vivo.
  function childIntrospect(proof) {
    const out = verifyProof(liveKeys(), proof, { now, expect: { kind: 'child' } });
    if (!out.ok) {
      // Stessa semantica di refresh: un proof scaduto e' «expired», non un deny.
      return out.reason === 'expired' ? { status: 'expired' } : { status: 'denied', reason: out.reason };
    }
    const cellId = proof && proof.cellId;
    const reg = childRegs.get(cellId);
    if (!reg) return { status: 'denied', reason: 'no-registration' };
    if (reg.incarnationId !== (proof && proof.incarnationId)) {
      return { status: 'denied', reason: 'incarnation' };
    }
    if (reg.authority !== true) return { status: 'denied', reason: 'legacy-registration' };
    if (now() >= reg.lastAt + CHILD_REG_WINDOW_MS) return { status: 'expired' };
    return {
      status: 'live', cellId, incarnationId: reg.incarnationId,
      issuedAt: proof.issuedAt, expiresAt: proof.expiresAt, identityMode: 'authority',
    };
  }

  function childRecovery(cellId, proof) {
    const reg = childRegs.get(cellId);
    if (!reg) return { status: 'no-registration' };
    // La presentazione conta PRIMA dell'esito — anche un tentativo negato
    // consuma un attempt della registration.
    reg.recoveryAttempts += 1;
    if (reg.recoveryAttempts > RECOVERY_ATTEMPT_CAP) {
      return { status: 'denied', reason: 'attempt-bound' };
    }
    // Recovery (ResumeFirst): la firma dev'essere valida e i claims della
    // STESSA incarnazione; la scadenza e' tollerata entro una finestra di grace
    // (il proof e' morto per un gap di refresh, non per sostituzione). Oltre
    // quella finestra il proof non e' piu' presentabile NEanche in recovery:
    // per il child l'esito utile e' «expired, serve register», non un deny.
    const out = verifyProof(liveKeys(), proof, {
      now,
      expect: { kind: 'child', cellId, incarnationId: reg.incarnationId },
      graceMs: CHILD_PROOF_GRACE_MS,
    });
    if (!out.ok) {
      if (out.reason === 'expired') return { status: 'expired' };
      return { status: 'denied', reason: out.reason };
    }
    if (now() >= reg.lastAt + CHILD_REG_WINDOW_MS) return { status: 'expired' };
    // Riprende la STESSA incarnazione (non e' una re-registrazione) e consegna
    // un proof fresco: la registration torna viva.
    reg.lastAt = now();
    return { status: 'live', incarnationId: reg.incarnationId, proof: issueChildProof(cellId, reg) };
  }

  function status(cellId) {
    const entry = cells.get(cellId);
    if (!entry || !entry.lease) return { cellId, state: 'none' };
    const n = now();
    if (L.isLive(entry.lease)) return { cellId, state: 'live', leaseId: entry.lease.leaseId, generation: entry.lease.generation };
    if (L.isGrace(entry.lease, { now: n })) return { cellId, state: 'grace', leaseId: entry.lease.leaseId, graceDeadline: entry.lease.graceDeadline };
    if (L.isExpired(entry.lease, { now: n })) return { cellId, state: 'expired', leaseId: entry.lease.leaseId };
    return { cellId, state: 'none' };
  }

  function close() {
    if (closeInitiated) {
      return closeSnapshotCounts();
    }
    closeInitiated = true;
    closed = true;
    booted = false;
    closeDrainPromise = new Promise((resolve) => {
      closeDrainResolve = resolve;
    });
    for (const [cellId, entry] of cells) {
      chiudiConsultazioni(entry, 'shutdown');
      invalidaPrepareCache(entry);
      if (entry.preparePending) entry.preparePending.clear();
      clearGraceTimer(entry);
      detachSocket(entry, { countFailure: true });
      const owner = entry.stablePath ? ownerRecord(entry.stablePath) : null;
      const residTok = (owner && owner.opToken) || ++openSeq;
      let closeErr = false;
      if (entry.stableServer) {
        const srvRec = registerOwnedServer(entry.stableServer);
        const srvCloseRes = requestServerClose(entry.stableServer, {
          allowNotRunning: false,
          onError: () => {
            recordResidual({
              opToken: residTok,
              cellId,
              sp: entry.stablePath,
              server: entry.stableServer,
              serverClosed: false,
              unlinked: false,
              state: 'cleanup-failed',
            });
          },
        });
        if (srvCloseRes.closeThrew || (srvRec && !srvRec.attestable)) {
          closeErr = true;
        }
      }
      let unlinkErr = false;
      let didUnlink = false;
      if (
        !closeErr
        && entry.stablePath
        && entry.ownedEndpoint === true
        && !hasPendingOpenOnPath(entry.stablePath)
        && (!owner || (owner.cellId === cellId && owner.source !== 'residual' && owner.source !== 'uncertain-persist'))
      ) {
        try {
          fsImpl.unlinkSync(entry.stablePath);
          didUnlink = true;
        } catch (ue) {
          if (ue && ue.code === 'ENOENT') {
            didUnlink = true;
          } else {
            unlinkErr = true;
            closeFailures += 1;
          }
        }
        if (!closeErr && !unlinkErr && owner && owner.cellId === cellId) {
          endpointOwners.delete(entry.stablePath);
        }
      }
      if (closeErr || unlinkErr) {
        recordResidual({
          opToken: residTok,
          cellId,
          sp: entry.stablePath,
          server: entry.stableServer,
          serverClosed: Boolean(!closeErr && !entry.stableServer),
          unlinked: didUnlink,
          state: 'cleanup-failed',
        });
      }
    }
    for (const rec of [...unresolvedOpens.values()]) {
      if (rec.server && !rec.serverClosed) {
        requestServerClose(rec.server, {
          allowNotRunning: rec.state === 'pending-at-close',
          onError: () => {
            recordResidual({
              opToken: rec.opToken,
              cellId: rec.cellId,
              sp: rec.sp,
              server: rec.server,
              serverClosed: false,
              unlinked: false,
              state: 'cleanup-failed',
            });
          },
        });
      }
    }
    for (const openRec of [...inFlightOpens.values()]) {
      openRec.abortedByClose = true;
      let closeThrew = false;
      if (openRec.server && !openRec.serverClosed) {
        const srvRec = registerOwnedServer(openRec.server);
        const openCloseRes = requestServerClose(openRec.server, {
          allowNotRunning: !openRec.listenCompleted,
          onError: () => {
            openRec.residualUnknown = true;
            recordResidual({
              opToken: openRec.opToken,
              cellId: openRec.cellId,
              sp: openRec.sp,
              server: openRec.server,
              serverClosed: false,
              unlinked: false,
              state: 'cleanup-failed',
            });
          },
        });
        if (openCloseRes.closeThrew || (srvRec && !srvRec.attestable)) {
          closeThrew = true;
          openRec.residualUnknown = true;
        }
      }
      if (!openRec.physicalSettled) {
        recordResidual({
          opToken: openRec.opToken,
          cellId: openRec.cellId,
          sp: openRec.sp,
          server: openRec.server,
          serverClosed: Boolean(!closeThrew && openRec.serverEmittedClose),
          unlinked: false,
          state: openRec.residualUnknown ? 'cleanup-failed' : 'pending-at-close',
        });
      }
      if (typeof openRec.abortLogical === 'function') {
        openRec.abortLogical();
      }
    }
    for (const srvRec of trackedServers.values()) {
      if (!srvRec.closeEmitted && !srvRec.closeRequested) {
        requestServerClose(srvRec.server, { allowNotRunning: true });
      }
    }
    for (const sockRec of trackedSockets.values()) {
      destroyTrackedSocket(sockRec.socket, { countFailure: true });
    }
    for (const [sp, rec] of endpointOwners.entries()) {
      const keepForPending = hasPendingOpenOnPath(sp);
      const keepForResidual = rec && (rec.source === 'residual' || rec.source === 'uncertain-persist');
      if (!keepForPending && !keepForResidual) {
        endpointOwners.delete(sp);
      }
    }
    cells.clear();
    maybeResolveWhenClosed();
    return closeSnapshotCounts();
  }

  function whenClosed() {
    if (!closeDrainPromise) {
      return Promise.reject(new Error('cell-lease: close() has not been called'));
    }
    return closeDrainPromise;
  }

  return {
    boot, track, attachInitial, loadPersisted, status, close, whenClosed, _cells: cells,
    readiness, closeState: closeSnapshotCounts, _endpointOwners: endpointOwners,
    readPromptSnapshot, promptSnapshotBinding,
    armControl, revokeControl, rilasciaLeaseDelLancio, sendControl, controlEpoch,
    controlArmato, controlConnesso, controlLaunchId: controlLaunchIdDi,
    consultaPrepareCache,
    ascoltaControl, suChiusuraControl, registraProvaLancio, registraMarcaturaIncerto,
    attendiUscita, osservaUscita,
    setLaunchSubject, childRegister, childRefresh, childRecovery, childIntrospect,
  };
}

module.exports = { createLeaseManager, sanitizeCell, leaseStateDir, cellStateFile, resolveStablePath, socketPathLimit };

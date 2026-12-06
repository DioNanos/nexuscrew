'use strict';
// Pidfile con verified kill: metadata {pid, cmd, startTs}; kill verifica cmd+pid
// prima di signalare (no broad match by name). Il controllo pid+nascita riduce
// il PID reuse a una finestra residua fra verifica e segnale — non lo elimina;
// Dettaglio e motivo nel commento sopra il kill in killPidfile.
// Primario su Termux (serve --pidfile); opzionale --manual su linux/mac.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

let processIdentity = null;
try {
  processIdentity = require('../fleet/process-identity.js');
} catch (e) {
  if (!e || e.code !== 'MODULE_NOT_FOUND') throw e;
}

function defaultPidfilePath(home = os.homedir()) {
  return process.env.NEXUSCREW_PIDFILE || path.join(home, '.nexuscrew', 'nexuscrew.pid');
}

function readPidfile(p) {
  try {
    const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
    return (obj && typeof obj === 'object' && Number.isFinite(obj.pid)) ? obj : null;
  } catch (_) { return null; }
}

function currentUid() {
  try { return typeof process.getuid === 'function' ? process.getuid() : null; }
  catch (_) { return null; }
}

// `/proc/<pid>/stat` field 22 is the kernel start tick.  Unlike a PID or an
// argv it cannot be recreated by a later process.  macOS has no /proc, so a
// conservative `ps lstart` fallback still combines with UID, argv and runId.
//
// probeProcessStart espone anche la CAUSA del fallimento (non solo il suo
// esito): serve a writePidfile per distinguere, alla creazione, «questa
// piattaforma non sa attestare le nascite» (fatto stabile) da «il tentativo
// e' fallito su QUESTO pid per un motivo che non sappiamo escludere
// transitorio» (non un fatto sulla piattaforma). Guardando solo se il
// risultato e' null le due cose sono indistinguibili — ed e' esattamente
// l'errore di categoria che questa funzione evita: unsupported si dichiara
// SOLO quando ENTRAMBI i meccanismi (proc e ps) sono strutturalmente
// impossibili qui — /proc assente o negato con EACCES/EPERM (una policy di
// visibilita' di sistema, non un fatto su un pid), E il binario `ps` stesso
// non si trova (ENOENT sullo spawn, non un suo rifiuto degli argomenti, che
// potrebbe voler dire tante cose diverse e non le distinguiamo in modo
// affidabile). Ogni altro fallimento resta indeterminate: onesto, non
// generoso.
function parseProcStat(raw) {
  if (typeof raw !== 'string') return null;
  const line = raw.trim();
  const firstParen = line.indexOf('(');
  const lastParen = line.lastIndexOf(')');
  if (firstParen <= 0 || lastParen <= firstParen) return null;
  const pidPart = line.slice(0, firstParen).trim();
  if (!/^\d+$/.test(pidPart)) return null;
  const fields = line.slice(lastParen + 1).trim().split(/\s+/);
  if (fields.length < 20) return null;
  const state = fields[0];
  const startTicks = fields[19]; // field 22, after state=field 3
  if (!state || state.length !== 1 || !/^\d+$/.test(startTicks)) return null;
  return {
    pid: Number(pidPart),
    comm: line.slice(firstParen + 1, lastParen),
    state,
    startTicks,
  };
}

function readProcStat(pid, readProcStatImpl) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (typeof readProcStatImpl === 'function') {
      const res = readProcStatImpl(pid);
      if (typeof res === 'string') return parseProcStat(res);
      if (res && typeof res === 'object' && typeof res.state === 'string' && /^\d+$/.test(String(res.startTicks || ''))) {
        return {
          pid: Number.isInteger(res.pid) ? res.pid : pid,
          comm: typeof res.comm === 'string' ? res.comm : '',
          state: res.state,
          startTicks: String(res.startTicks),
        };
      }
      return null;
    }
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return parseProcStat(raw);
  } catch (_) {
    return null;
  }
}

function probeProcessStart(pid, readProcStatImpl) {
  let procStructurallyBlocked = false;
  try {
    const parsed = typeof readProcStatImpl === 'function'
      ? readProcStat(pid, readProcStatImpl)
      : parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
    if (parsed && parsed.startTicks) return { value: `linux:${parsed.startTicks}`, cause: null };
  } catch (e) {
    const denied = e && (e.code === 'EACCES' || e.code === 'EPERM');
    const procMissing = e && e.code === 'ENOENT' && !fs.existsSync('/proc');
    procStructurallyBlocked = Boolean(denied || procMissing);
  }
  let psMissing = false;
  try {
    const text = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
    if (text) return { value: `ps:${text}`, cause: null };
  } catch (e) {
    psMissing = Boolean(e && e.code === 'ENOENT');
  }
  const unsupported = procStructurallyBlocked && psMissing;
  return { value: null, cause: unsupported ? 'unsupported' : 'indeterminate' };
}

function readProcessStart(pid, readProcStatImpl) {
  return probeProcessStart(pid, readProcStatImpl).value;
}

const V2_START_VERSION = 1;
const V2_PLATFORMS = new Set(['linux', 'android', 'darwin']);

function isValidProcessStartV2(v) {
  return Boolean(
    v && typeof v === 'object' && !Array.isArray(v)
    && v.v === V2_START_VERSION
    && typeof v.platform === 'string' && V2_PLATFORMS.has(v.platform)
    && Number.isSafeInteger(v.value) && v.value >= 0
  );
}

// V2 birth records only compare against V2 records with the exact same
// schema version and platform. Never compare across platforms or versions.
function compareProcessStartV2(expected, live) {
  if (!isValidProcessStartV2(expected)) return 'not-comparable';
  if (live === null || live === undefined) return 'unreadable';
  if (!isValidProcessStartV2(live)) return 'not-comparable';
  if (expected.v !== live.v || expected.platform !== live.platform) return 'not-comparable';
  return expected.value === live.value ? 'match' : 'mismatch';
}

function sameProcessStartV2(a, b) {
  return compareProcessStartV2(a, b) === 'match';
}

function isLegacyPsStart(v) {
  return typeof v === 'string' && v.startsWith('ps:');
}

function probeProcessStartV2(pid, opts = {}) {
  if (!processIdentity || typeof processIdentity.leggiIdentitaProc !== 'function') {
    return { value: null, esito: 'indeterminata', stato: null };
  }
  const o = opts && typeof opts === 'object' ? opts : {};
  const platform = o.platform === undefined ? process.platform : o.platform;
  if (!V2_PLATFORMS.has(platform)) return { value: null, esito: 'indeterminata', stato: null };
  const r = processIdentity.leggiIdentitaProc(pid, { ...o, platform });
  if (r && r.esito === 'presente' && Number.isSafeInteger(r.nascita) && r.nascita >= 0) {
    return {
      value: { v: V2_START_VERSION, platform, value: r.nascita },
      esito: 'presente',
      stato: r.stato || null,
    };
  }
  return { value: null, esito: (r && r.esito) || 'indeterminata', stato: null };
}

function readProcessStartV2(pid, opts = {}) {
  return probeProcessStartV2(pid, opts).value;
}

function resolveLiveProcessStartV2(pid, impl = {}) {
  if (typeof impl.readProcessStartV2Impl === 'function') {
    return { value: impl.readProcessStartV2Impl(pid), stato: null, source: 'v2-seam' };
  }
  if (typeof impl.readProcStatImpl === 'function' && typeof impl.readProcessStartImpl !== 'function') {
    const parsed = readProcStat(pid, impl.readProcStatImpl);
    if (!parsed || !parsed.startTicks) return { value: null, stato: null, source: 'procstat-seam' };
    const ticks = Number(parsed.startTicks);
    const platform = (impl.identityOpts && impl.identityOpts.platform) || process.platform;
    if (!V2_PLATFORMS.has(platform) || !Number.isSafeInteger(ticks) || ticks < 0) {
      return { value: null, stato: null, source: 'procstat-seam' };
    }
    const stato = (parsed.state === 'Z' || parsed.state === 'X') ? 'zombie' : null;
    return { value: { v: V2_START_VERSION, platform, value: ticks }, stato, source: 'procstat-seam' };
  }
  if (typeof impl.readProcessStartImpl === 'function') {
    return { value: null, stato: null, source: 'legacy-seam-only' };
  }
  const probed = probeProcessStartV2(pid, impl.identityOpts);
  return { value: probed.value, stato: probed.stato, source: 'v2-live' };
}

// Campi che SOLO writePidfile puo' scrivere: mai dal chiamante via `extra`.
// Con lo spread di extra per ultimo,
// writePidfile(f, pid, cmd, {processStart:'FINTO', attestation:'unsupported'})
// vinceva sul valore vero calcolato da probeProcessStart — un chiamante
// poteva scrivere un'attestazione INVENTATA. safeExtra la filtra qui, e i
// campi veri sono comunque scritti DOPO nello spread finale: due barriere,
// non una, perche' un bug nel filtro da solo basterebbe a riaprire il buco.
const RESERVED_META_FIELDS = new Set([
  'pid', 'cmd', 'startTs', 'uid', 'processStart', 'processStartV2', 'attestation',
  'serviceRunId', 'serviceGuard', 'bootId', 'bootIdV2',
]);

const RE_RUN_ID = /^[0-9a-f]{32}$/;
const RE_BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LIMITE_PIDFILE = 64 * 1024;

// Kernel boot identifier, when the platform exposes a valid one. Never taken
// from the environment or from a caller.
function readBootId() {
  try {
    const v = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim().toLowerCase();
    return RE_BOOT_ID.test(v) ? v : null;
  } catch (_) { return null; }
}

// Multi-platform node boot identifier backed by process-identity (procfs on
// Linux/Android, sysctl kern.bootsessionuuid on Darwin). Never forged from extra.
function readBootIdV2(opts = {}) {
  if (!processIdentity || typeof processIdentity.bootIdNodo !== 'function') {
    return readBootId();
  }
  const v = processIdentity.bootIdNodo(opts);
  return typeof v === 'string' && RE_BOOT_ID.test(v) ? v : null;
}

// Il marker di schema vive ACCANTO al pidfile (stessa directory, es.
// ~/.nexuscrew/), MAI dentro di esso: il pidfile e' il file sospetto, non e'
// lui a poter certificare se stesso. La sua presenza e' un evento ONE-WAY per
// installazione: "codice v2 ha scritto qui almeno una volta", non
// "l'attestazione e' riuscita" — writePidfile lo crea al primo successo,
// qualunque sia l'esito della sonda su quello specifico pid (se lo legassi
// al successo dell'attestazione, su una piattaforma davvero unsupported il
// marker non arriverebbe MAI e il bypass resterebbe aperto per sempre —
// proprio dove serve di piu' che si chiuda). Da quel momento in poi
// (killPidfile, sotto) un pidfile senza nessun campo di attestazione smette
// di essere spiegabile come "legittimo, pre-migrazione": diventa sospetto
// (downgrade, restore da backup, corruzione) e si rifiuta.
//
// TRE CONFINI DICHIARATI, non dedotti — chi indaga un incidente fra sei mesi
// deve trovarli qui, non scoprirli:
// 1. Un restore che riporta indietro l'INTERA directory (~/.nexuscrew/)
//    riporta indietro anche il marker: la finestra di bypass si RIAPRE. Non
//    e' un difetto di questa scelta — non esiste un posto migliore: accanto
//    al binario e' read-only, e l'update lo sovrascrive comunque.
// 2. Con NEXUSCREW_PIDFILE puntato a una directory nuova il marker non c'e',
//    quindi il bypass e' concesso li'. Nei test e' voluto (isolamento senza
//    un parametro home in piu' da cablare); in produzione vuol dire che chi
//    controlla quella variabile d'ambiente controlla anche la finestra — non
//    un confine di sicurezza reale (chi setta l'ambiente del processo ha gia'
//    vinto), ma va detto: il marker non e' una garanzia piu' forte di questa.
// 3. claimSchemaMarker (sotto) crea il marker al KILL, non solo
//    al write — quindi un pidfile che sta per essere RIMOSSO puo' lasciare
//    dietro un marker in una directory che magari non ospitera' mai piu' un
//    runtime. E' INNOCUO: il marker non ha altro effetto che rendere PIU'
//    caute le decisioni FUTURE su quella stessa directory (fail-closed per
//    meta senza attestazione, come se la migrazione fosse gia' avvenuta li'
//    — che e' vero: e' avvenuta, anche se il pidfile che l'ha innescata non
//    c'e' piu'). Il verso del residuo e' sempre quello sicuro: mai una
//    concessione in piu', al massimo un rifiuto in un caso limite di riuso
//    di un percorso abbandonato — coerente col confine 1 sopra.
function schemaMarkerPath(pidfilePath) {
  return path.join(path.dirname(pidfilePath), '.pidfile-schema-v2');
}

// Caso verificato: se .pidfile-schema-v2 esiste come DIRECTORY (o symlink, o
// qualunque cosa non sia un file regolare), il vecchio hasSchemaMarker
// tornava `false` per costruzione (isFile() falso), e ensureSchemaMarker
// ingoiava OGNI errore della creazione (EEXIST incluso) senza distinguere.
// Risultato: il marker non nasceva MAI, ogni writePidfile successiva
// ripeteva lo stesso fallimento silenzioso, e "nessun marker" veniva letto
// come "pre-migrazione" — concedendo ambiguous-compat PER SEMPRE, non un
// giro in piu'. L'errore di fondo: la scrittura e' best-effort per buoni
// motivi (non deve mai far fallire writePidfile), ma un fallimento della
// scrittura si traduceva in "stato assente", cioe' nella risposta
// PERMISSIVA. Un meccanismo che non riesce a determinare il proprio stato
// non deve concedere: deve chiudere. L'incertezza va nella direzione
// sicura, sempre — lo stesso principio di isAlive/isAttributable in questo
// file, applicato qui al marker invece che al pid.
//
// La decisione al KILL non LEGGE se il marker esiste: PROVA A CREARLO adesso
// (claimSchemaMarker). Leggerlo soltanto lasciava fuori il caso in cui la
// scrittura era fallita senza lasciare traccia sul percorso — disco pieno,
// sola lettura, permesso transitorio: il percorso resta libero, la lettura
// dice 'assente', e si concedeva per sempre. Una prova fatta ORA ha una
// risposta verificabile; un evento passato che nessuno ha osservato no.
//   'created'        — non c'era e la creazione riesce adesso: pre-migrazione
//                       vera -> ambiguous-compat concesso UNA volta, e da qui
//                       in poi il marker esiste per davvero.
//   'present'        — EEXIST su file regolare (mai symlink: lstat, non stat)
//                       -> post-migrazione, fail-closed.
//   'undeterminable' — EEXIST su un tipo non atteso, oppure la creazione
//                       fallisce ADESSO per qualunque motivo (ostacolo,
//                       ENOSPC, EROFS, permessi, race) -> fail-closed, con il
//                       motivo che nomina la causa. Il fallimento della
//                       scrittura non e' un effetto collaterale da temere: e'
//                       il segnale che produce la risposta sicura.
// `checkSchemaMarker` resta come lettura pura per diagnostica e test, ma non
// guida piu' nessuna decisione di sicurezza.
//
// COSTO DICHIARATO: su un'installazione nuova con un ostacolo gia' presente
// su quel percorso, la PRIMA fermata dopo l'aggiornamento fallisce invece di
// essere concessa (nessun modo di distinguere "ostacolo innocente" da
// "ostacolo messo li' apposta" — e non e' compito di questa funzione
// indovinarlo). E' il verso giusto: un errore che dice cosa succede e' meglio
// di un bypass che non lo dice — ma va scritto qui, non scoperto da chi
// indaga un incidente.
function checkSchemaMarker(pidfilePath) {
  const markerPath = schemaMarkerPath(pidfilePath);
  let st;
  try {
    st = fs.lstatSync(markerPath);
  } catch (e) {
    if (e && e.code === 'ENOENT') return { state: 'absent' };
    return { state: 'undeterminable', reason: `marker path not readable (${(e && e.code) || 'unknown error'})` };
  }
  if (st.isSymbolicLink()) return { state: 'undeterminable', reason: 'marker path is a symlink, not a regular file' };
  if (!st.isFile()) return { state: 'undeterminable', reason: 'marker path occupied by a non-regular-file' };
  return { state: 'present' };
}

// Wrapper booleano SOLO per lettura passiva (test, diagnostica esterna) —
// non guida piu' la decisione di sicurezza: vedi claimSchemaMarker sotto,
// che e' cosa killPidfile usa davvero. SOLO 'present' e' true.
// 'undeterminable' NON e' 'absent' — tornerebbe a leggere l'incertezza come
// permissiva, l'errore del giro precedente.
function hasSchemaMarker(pidfilePath) {
  return checkSchemaMarker(pidfilePath).state === 'present';
}

// Best-effort per costruzione: EEXIST (un altro processo ha appena scritto
// lo stesso marker, avvii concorrenti allo start) e' il caso NORMALE di un
// evento one-way, non un errore. Qualunque ALTRO fallimento (un ostacolo al
// path, permessi, disco pieno) non deve MAI far fallire writePidfile — il
// pidfile e' gia' stato scritto quando arriviamo qui, ed e' lui
// l'informazione che conta.
//
// Questa funzione NON garantisce nulla sul futuro — in precedenza il commento diceva "il
// prossimo killPidfile lo scoprira' da solo", ed era FALSO: se questa
// scrittura fallisce con ENOSPC/EROFS/quota/permesso transitorio, non resta
// NESSUNA traccia sul filesystem (il path resta ENOENT, esattamente come se
// non si fosse mai tentato) — una garanzia dichiarata che il codice non
// aveva. La chiusura vera non dipende da questa funzione: killPidfile (vedi
// claimSchemaMarker) non si fida di un evento passato non osservabile,
// riprova la creazione ADESSO, nell'istante in cui la decisione conta. Se
// funziona ancora qui (il caso comune: nessun ostacolo, disco con spazio) e'
// solo un'ottimizzazione — anticipa la migrazione al primo write invece di
// aspettare il primo kill su un meta ambiguo — non la fonte della garanzia.
function ensureSchemaMarker(pidfilePath) {
  try {
    fs.writeFileSync(schemaMarkerPath(pidfilePath), `${JSON.stringify({ since: Date.now() })}\n`,
      { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e && e.code === 'EEXIST') return; // normale: gia' scritto da un altro avvio
    // Qualunque altro fallimento: mai propagare. Non promettiamo che qualcun
    // altro se ne accorgera' — vedi claimSchemaMarker per la vera garanzia.
  }
}

// Decisione di sicurezza: checkSchemaMarker (sopra) guarda
// un EVENTO PASSATO — "il marker e' stato scritto" — che puo' fallire in
// silenzio senza lasciare traccia (vedi ensureSchemaMarker): il percorso
// resta ENOENT, indistinguibile da "mai tentato". claimSchemaMarker sposta
// la domanda da "e' successo in passato?" a "posso ADESSO?" — verificabile
// nell'istante in cui la decisione conta, non dedotta da una scrittura che
// potrebbe essere fallita senza lasciare traccia:
//   'created'        — non c'era, la creazione ORA riesce: il percorso era
//                       davvero libero, non solo "sembrava" (perche' una
//                       scrittura precedente era fallita in silenzio).
//                       Pre-migrazione per davvero — e ORA il marker esiste
//                       per davvero: i prossimi kill lo vedranno 'present'.
//   'present'        — EEXIST su un file regolare: gia' migrato (invariato).
//   'undeterminable' — EEXIST su un simlink/non-file, O la creazione
//                       fallisce ADESSO per qualunque altro motivo (ENOSPC,
//                       EROFS, EACCES/EPERM, EISDIR, una race): non sappiamo
//                       perche' in generale, ma sappiamo che ORA non si puo'
//                       scrivere qui — ed e' esattamente la domanda che
//                       conta, verificata nel momento giusto invece che
//                       dedotta da un momento passato che potrebbe mentire.
//
// killPidfile diventa, in questo solo ramo, una funzione che SCRIVE (crea un
// file nuovo), non solo rimuove: valutato deliberatamente, non per svista.
// Ogni chiamante che puo' leggere un pidfile in questa directory ha gia',
// nella prassi di questo prodotto, permesso di scrittura sulla STESSA
// directory (e' li' che pidfile.js scrive di suo — ~/.nexuscrew/ o
// l'override NEXUSCREW_PIDFILE): non attraversa un confine di permessi che
// non fosse gia' presupposto per arrivare a chiamare killPidfile affatto.
// Se la scrittura genuinamente non e' permessa o e' pericolosa li' (EROFS,
// policy), il ramo 'undeterminable' rifiuta — la scrittura fallita e'
// proprio il segnale che produce la risposta sicura, non un effetto
// collaterale da temere.
function claimSchemaMarker(pidfilePath) {
  const markerPath = schemaMarkerPath(pidfilePath);
  try {
    fs.writeFileSync(markerPath, `${JSON.stringify({ since: Date.now() })}\n`, { flag: 'wx', mode: 0o600 });
    return { state: 'created' };
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      let st;
      try { st = fs.lstatSync(markerPath); }
      catch (e2) { return { state: 'undeterminable', reason: `marker path not readable after EEXIST (${(e2 && e2.code) || 'unknown error'})` }; }
      if (st.isSymbolicLink()) return { state: 'undeterminable', reason: 'marker path is a symlink, not a regular file' };
      if (!st.isFile()) return { state: 'undeterminable', reason: 'marker path occupied by a non-regular-file' };
      return { state: 'present' };
    }
    return { state: 'undeterminable', reason: `marker not creatable now (${(e && e.code) || 'unknown error'})` };
  }
}

// Exclusive create (wx): fallisce se il pidfile esiste già (no overwrite silenzioso).
// La classificazione (attested/unsupported/indeterminate) si decide QUI, alla
// creazione, non al kill: e' un fatto su questo tentativo di attestazione,
// non qualcosa da ricalcolare piu' tardi con lo stesso rischio di confondere
// "non so attestare" con "non ci sono riuscito adesso" (vedi killPidfile).
//
// `service` porta i soli campi del servizio scritti dal codice fidato
// (serviceRunId, serviceGuard) piu' il boot id letto dal kernel: non passano
// mai da `extra` e vengono scritti per ultimi. Con `service` la creazione e'
// durevole (fsync del file e della directory) e ogni errore si propaga: nessun
// server parte su un record incerto.
function writePidfile(p, pid, cmd, extra = {}, service = null, impl = null) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const rawExtra = extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {};
  const safeExtra = {};
  for (const key of Object.keys(rawExtra)) {
    if (!RESERVED_META_FIELDS.has(key)) safeExtra[key] = rawExtra[key];
  }
  const hasImpl = Boolean(impl && typeof impl === 'object');
  const hasCustomPlatform = Boolean(
    hasImpl && impl.identityOpts && impl.identityOpts.platform !== undefined
    && impl.identityOpts.platform !== process.platform
  );
  const legacyProbe = hasImpl && typeof impl.probeProcessStartImpl === 'function'
    ? impl.probeProcessStartImpl(pid)
    : (hasCustomPlatform
      ? { value: null, cause: 'indeterminate' }
      : probeProcessStart(pid, hasImpl ? impl.readProcStatImpl : undefined));
  const { value: processStart, cause } = legacyProbe || { value: null, cause: 'indeterminate' };
  const rawStartV2 = hasImpl && typeof impl.readProcessStartV2Impl === 'function'
    ? impl.readProcessStartV2Impl(pid)
    : readProcessStartV2(pid, hasImpl ? impl.identityOpts : undefined);
  const processStartV2 = isValidProcessStartV2(rawStartV2) ? rawStartV2 : null;
  const rawBootIdV2 = hasImpl && typeof impl.readBootIdV2Impl === 'function'
    ? impl.readBootIdV2Impl()
    : readBootIdV2(hasImpl ? impl.identityOpts : undefined);
  const bootIdV2 = typeof rawBootIdV2 === 'string' && RE_BOOT_ID.test(rawBootIdV2) ? rawBootIdV2 : null;
  const uid = currentUid();
  const fidati = {};
  if (processStartV2) fidati.processStartV2 = processStartV2;
  if (bootIdV2) fidati.bootIdV2 = bootIdV2;
  if (service && typeof service === 'object') {
    if (typeof service.serviceRunId === 'string' && RE_RUN_ID.test(service.serviceRunId)) {
      fidati.serviceRunId = service.serviceRunId;
    }
    const g = service.serviceGuard;
    if (g && g.v === 1 && Number.isSafeInteger(g.dev) && Number.isSafeInteger(g.ino)) {
      fidati.serviceGuard = { v: 1, dev: g.dev, ino: g.ino };
    }
    const boot = readBootId();
    if (boot) fidati.bootId = boot;
  }
  const meta = JSON.stringify({
    ...safeExtra,
    pid, cmd: cmd || '', startTs: Date.now(),
    ...(uid === null ? {} : { uid }),
    ...(processStart ? { processStart } : (processStartV2 ? {} : { attestation: cause })),
    ...fidati,
  });
  if (!service) {
    fs.writeFileSync(p, meta + '\n', { flag: 'wx', mode: 0o600 });
    ensureSchemaMarker(p);
    return;
  }
  const fd = fs.openSync(p, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, meta + '\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  const fdDir = fs.openSync(path.dirname(p), fs.constants.O_RDONLY);
  try { fs.fsyncSync(fdDir); } finally { fs.closeSync(fdDir); }
  ensureSchemaMarker(p);
}

function evaluatePidExitProof(pid, opts = {}) {
  const {
    expectedProcessStart = null,
    expectedProcessStartV2 = null,
    expectedBootId = null,
    expectedBootIdV2 = null,
    expectedGuard = null,
    metaGuard = null,
    killImpl = process.kill,
    bootIdImpl = null,
    bootIdV2Impl = null,
    readProcessStartImpl = null,
    readProcessStartV2Impl = null,
    readProcStatImpl = null,
    identityOpts = undefined,
  } = opts;

  if (expectedGuard && metaGuard && metaGuard.v === 1
    && metaGuard.dev === expectedGuard.dev && metaGuard.ino === expectedGuard.ino) {
    return { exited: true, proof: 'guard' };
  }

  const ownership = pidOwnership(pid, killImpl);
  if (ownership === 'missing') return { exited: true, proof: 'esrch' };
  if (ownership !== 'owned') return { exited: false, state: 'indeterminate', reason: `kill-${ownership}` };

  if (typeof expectedBootIdV2 === 'string' && RE_BOOT_ID.test(expectedBootIdV2)) {
    const readBootV2 = typeof bootIdV2Impl === 'function'
      ? bootIdV2Impl
      : (typeof bootIdImpl === 'function' ? bootIdImpl : () => readBootIdV2(identityOpts));
    const bootV2Adesso = readBootV2();
    if (typeof bootV2Adesso === 'string' && RE_BOOT_ID.test(bootV2Adesso) && expectedBootIdV2 !== bootV2Adesso) {
      return { exited: true, proof: 'boot' };
    }
  } else if (typeof expectedBootId === 'string' && RE_BOOT_ID.test(expectedBootId)) {
    const readBoot = typeof bootIdImpl === 'function' ? bootIdImpl : readBootId;
    const bootAdesso = readBoot();
    if (typeof bootAdesso === 'string' && RE_BOOT_ID.test(bootAdesso) && expectedBootId !== bootAdesso) {
      return { exited: true, proof: 'boot' };
    }
  }

  const hasExpectedV2 = isValidProcessStartV2(expectedProcessStartV2);
  const hasExpectedLegacy = typeof expectedProcessStart === 'string' && expectedProcessStart.length > 0;
  if (expectedProcessStartV2 !== null && expectedProcessStartV2 !== undefined && !hasExpectedV2) {
    return { exited: false, state: 'indeterminate', reason: 'start-not-comparable' };
  }
  const useV2 = hasExpectedV2
    && !(typeof readProcessStartImpl === 'function' && typeof readProcessStartV2Impl !== 'function' && hasExpectedLegacy);

  if (useV2) {
    const liveV2 = resolveLiveProcessStartV2(pid, {
      readProcessStartV2Impl,
      readProcessStartImpl,
      readProcStatImpl,
      identityOpts,
    });
    const cmp = compareProcessStartV2(expectedProcessStartV2, liveV2.value);
    if (cmp === 'unreadable') return { exited: false, state: 'indeterminate', reason: 'start-unreadable' };
    if (cmp === 'not-comparable') return { exited: false, state: 'indeterminate', reason: 'start-not-comparable' };
    if (cmp === 'mismatch') return { exited: true, proof: 'birth' };

    if (liveV2.stato === 'zombie') {
      return { exited: true, proof: 'zombie' };
    }
    if (expectedProcessStartV2.platform === 'linux' || expectedProcessStartV2.platform === 'android') {
      const procStat = typeof readProcStatImpl === 'function'
        ? readProcStat(pid, readProcStatImpl)
        : readProcStat(pid);
      if (procStat && (procStat.state === 'Z' || procStat.state === 'X')
        && Number(procStat.startTicks) === expectedProcessStartV2.value) {
        return { exited: true, proof: 'zombie' };
      }
    }
    return { exited: false, state: 'alive' };
  }

  if (hasExpectedLegacy) {
    const statFromCustomImpl = typeof readProcStatImpl === 'function'
      ? readProcStat(pid, readProcStatImpl)
      : null;
    const live = typeof readProcessStartImpl === 'function'
      ? readProcessStartImpl(pid)
      : (typeof readProcStatImpl === 'function'
        ? (statFromCustomImpl ? `linux:${statFromCustomImpl.startTicks}` : null)
        : readProcessStart(pid));
    if (!live) return { exited: false, state: 'indeterminate', reason: 'start-unreadable' };
    const genere = (v) => String(v).split(':')[0];
    if (genere(live) !== genere(expectedProcessStart)) {
      return { exited: false, state: 'indeterminate', reason: 'start-not-comparable' };
    }
    if (live !== expectedProcessStart) {
      if (isLegacyPsStart(expectedProcessStart)) {
        return { exited: false, state: 'indeterminate', reason: 'legacy-start-mismatch' };
      }
      return { exited: true, proof: 'birth' };
    }

    // A zombie (Z) or dead (X) /proc/<pid>/stat entry counts as exited only
    // when its start time matches the attested process identity.
    if (expectedProcessStart.startsWith('linux:')) {
      const procStat = typeof readProcStatImpl === 'function'
        ? statFromCustomImpl
        : readProcStat(pid);
      if (procStat && (procStat.state === 'Z' || procStat.state === 'X')
        && `linux:${procStat.startTicks}` === expectedProcessStart) {
        return { exited: true, proof: 'zombie' };
      }
    }
    return { exited: false, state: 'alive' };
  }

  return { exited: false, state: 'indeterminate', reason: 'no-attestation' };
}

// Read-only judgement of a pid file with POSITIVE evidence only. Never
// removes, signals or repairs anything.
//   absent         no file (ENOENT and nothing else)
//   invalid        not a bounded regular file of ours, or not a pid record
//   stale          proven dead: ESRCH, a different readable birth of the same
//                  kind, a different kernel boot id, or the service guard
//   alive          same pid with the recorded birth
//   indeterminate  anything else: EPERM, other errors, birth or boot not
//                  readable or not comparable, no attestation. Not death.
// `impl.guard` is { dev, ino } of the service guard just acquired: a record
// that carries a v1 serviceGuard naming the same inode was written by a
// holder of that lock, which therefore no longer runs.
function inspectPidfile(p, impl = {}) {
  let fd = null;
  let st;
  let raw;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    st = fs.fstatSync(fd);
    const uid = currentUid();
    if (!st.isFile() || st.size > LIMITE_PIDFILE || (uid !== null && st.uid !== uid)) {
      return { state: 'invalid', reason: 'unsafe-file' };
    }
    raw = fs.readFileSync(fd, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { state: 'absent' };
    return { state: 'invalid', reason: `read-${(e && e.code) || 'error'}` };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* best-effort */ } }
  }
  let meta;
  try { meta = JSON.parse(raw); } catch (_) { return { state: 'invalid', reason: 'parse' }; }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)
    || !Number.isInteger(meta.pid) || meta.pid <= 0) {
    return { state: 'invalid', reason: 'schema' };
  }

  const identity = { dev: st.dev, ino: st.ino };
  const esito = (state, reason, proof) => ({ state, meta, identity, ...(reason ? { reason } : {}), ...(proof ? { proof } : {}) });

  const proof = evaluatePidExitProof(meta.pid, {
    expectedProcessStart: typeof meta.processStart === 'string' ? meta.processStart : null,
    expectedProcessStartV2: meta.processStartV2 !== undefined ? meta.processStartV2 : null,
    expectedBootId: typeof meta.bootId === 'string' ? meta.bootId : null,
    expectedBootIdV2: typeof meta.bootIdV2 === 'string' ? meta.bootIdV2 : null,
    expectedGuard: impl.guard || null,
    metaGuard: meta.serviceGuard || null,
    killImpl: impl.killImpl || process.kill,
    bootIdImpl: impl.bootIdImpl || null,
    bootIdV2Impl: impl.bootIdV2Impl || null,
    readProcessStartImpl: impl.readProcessStartImpl || null,
    readProcessStartV2Impl: impl.readProcessStartV2Impl || null,
    readProcStatImpl: impl.readProcStatImpl || null,
    identityOpts: impl.identityOpts || undefined,
  });
  if (proof.exited) return esito('stale', null, proof.proof);
  if (proof.state === 'alive') return esito('alive');
  return esito('indeterminate', proof.reason || 'unknown');
}

// Removes the record that `inspectPidfile` judged stale, only while the name
// still refers to that very object (matching inode/dev and recorded identity).
// Returns true if it was removed.
function removeStalePidfile(p, ispezione) {
  let fd = null;
  try {
    if (!ispezione || ispezione.state !== 'stale' || !ispezione.identity) return false;
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()
      || fstat.dev !== ispezione.identity.dev
      || fstat.ino !== ispezione.identity.ino) {
      return false;
    }
    const raw = fs.readFileSync(fd, 'utf8');
    let curMeta;
    try { curMeta = JSON.parse(raw); } catch (_) { return false; }
    if (!curMeta || typeof curMeta !== 'object' || Array.isArray(curMeta)) return false;
    if (ispezione.meta && ispezione.meta.pid !== undefined && curMeta.pid !== ispezione.meta.pid) return false;
    if (ispezione.meta && ispezione.meta.serviceRunId !== undefined
      && curMeta.serviceRunId !== ispezione.meta.serviceRunId) return false;
    if (ispezione.meta && ispezione.meta.generationId !== undefined
      && curMeta.generationId !== ispezione.meta.generationId) return false;
    fs.closeSync(fd);
    fd = null;
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()
      || st.dev !== ispezione.identity.dev || st.ino !== ispezione.identity.ino) return false;
    fs.unlinkSync(p);
    const fdDir = fs.openSync(path.dirname(p), fs.constants.O_RDONLY);
    try { fs.fsyncSync(fdDir); } finally { fs.closeSync(fdDir); }
    return true;
  } catch (_) {
    return false;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* best-effort */ } }
  }
}

// Self-cleanup of a service generation: removes the record only if it still
// names THIS run. A generation that is exiting late never removes the record
// of its successor.
function removeOwnPidfile(p, runId) {
  try {
    if (typeof runId !== 'string' || !RE_RUN_ID.test(runId)) return false;
    const meta = readPidfile(p);
    if (!meta || meta.serviceRunId !== runId || meta.pid !== process.pid) return false;
    fs.unlinkSync(p);
    return true;
  } catch (_) {
    return false;
  }
}

// La rimozione NON e' un unlink nudo. Il pidfile e' la prova che un processo
// e' vivo: togliere quello di un VIVO che non siamo noi significa cancellarla
// — chi governa quel processo (stop, doctor, supervisor) lo crederebbe morto,
// o peggio adotterebbe uno slot libero che e' occupato. La rimozione e'
// legittima in tre casi, verificati QUI:
//   1. il pidfile e' il NOSTRO (meta.pid === process.pid): self-cleanup;
//   2. e' STALE: il pid e' morto o non e' piu' attribuibile al cmd registrato;
//   3. non e' leggibile come pidfile: garbage, non il pidfile di nessuno.
// `allowLive: true` e' la garanzia del CHIAMANTE, non un bypass: killPidfile la
// usa DOPO un kill verificato del pid esatto del file; il supervisor dei tunnel
// dopo il match pid+runId del proprio spawn. Quelle vie verificano il soggetto
// per conto loro prima di dichiararlo. Ritorna false (e non tocca il file) se
// il pidfile appartiene a un vivo che non siamo noi e non c'e' garanzia.
function removePidfile(p, { allowLive = false, impl = {} } = {}) {
  const meta = readPidfile(p);
  if (!allowLive && meta && meta.pid !== process.pid && isAlive(meta, impl)) {
    return false; // pidfile di un processo vivo che non siamo noi: resta
  }
  try { fs.unlinkSync(p); } catch (_) {}
  return true;
}

// A PID can exist without belonging to this UID. Android commonly reuses PIDs
// across app sandboxes; kill(pid, 0) then returns EPERM and /proc is hidden.
// Keep generic existence separate from NexusCrew ownership so a foreign PID
// can never keep one of our pidfiles "alive" forever.
function pidOwnership(pid, killImpl = process.kill) {
  try {
    killImpl(pid, 0);
    return 'owned';
  } catch (e) {
    if (e && e.code === 'EPERM') return 'foreign';
    if (e && e.code === 'ESRCH') return 'missing';
    return 'unknown';
  }
}

function pidExists(pid, killImpl = process.kill) {
  const ownership = pidOwnership(pid, killImpl);
  return ownership === 'owned' || ownership === 'foreign';
}

function readCmdline(pid) {
  // Linux/Termux: /proc/<pid>/cmdline; fallback ps (mac)
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
  } catch (_) {
    try { return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim(); }
    catch (_) { return ''; }
  }
}

function cmdMatches(savedCmd, liveCmd) {
  if (!savedCmd || !liveCmd) return true; // conservativo: non posso verificare, assumo match (no broad-kill)
  return liveCmd.includes(savedCmd) || savedCmd.includes(liveCmd);
}

// true se il pid appartiene a questo UID, la NASCITA è ancora quella attestata
// dal pidfile e il cmd matcha (o non è verificabile).
// EPERM is deliberately false: NexusCrew must neither adopt nor signal a
// process owned by another Android/Linux user.
// La nascita (processStart, già scritta da writePidfile) decide PRIMA del cmd:
// cmdMatches è per inclusioni, quindi un comando più lungo del salvato matcha
// — due supervisor dello stesso tunnel, due serve, il restart di ieri. Se il
// numero è nato in un istante diverso da quello attestato, il proprietario è
// morto e il numero è di un altro: il pidfile è stale anche se il cmd «quadra».
// Non calcolabile (meta senza processStart: pidfile vecchio o /proc nascosto;
// lettura che ora non riesce: macOS senza ps) → nel dubbio vale il cmd, come
// sempre: mai dichiarare morto un vivo. Stessa identità e stessa asimmetria
// del lock delle definizioni (pid + nascita; il falso-morto non esiste).
function isAlive(meta, impl = {}) {
  if (!meta || !Number.isFinite(meta.pid)) return false;
  if (pidOwnership(meta.pid, impl.killImpl || process.kill) !== 'owned') return false;
  const hasV2 = isValidProcessStartV2(meta.processStartV2);
  const hasLegacy = typeof meta.processStart === 'string' && meta.processStart.length > 0;
  const useV2 = hasV2
    && !(typeof impl.readProcessStartImpl === 'function' && typeof impl.readProcessStartV2Impl !== 'function' && hasLegacy);
  if (useV2) {
    const liveV2 = resolveLiveProcessStartV2(meta.pid, impl);
    if (compareProcessStartV2(meta.processStartV2, liveV2.value) === 'mismatch') return false; // riassegnato
  } else if (hasLegacy && (meta.processStartV2 === undefined || hasV2)) {
    const liveStart = (impl.readProcessStartImpl || readProcessStart)(meta.pid);
    if (liveStart && liveStart !== meta.processStart && !isLegacyPsStart(meta.processStart)) {
      return false; // riassegnato
    }
  }
  if (meta.cmd) {
    const live = (impl.readCmdlineImpl || readCmdline)(meta.pid);
    if (live) return cmdMatches(meta.cmd, live);
  }
  return true;
}

// Strong ownership used by per-slot reverse supervisors.  Older generic
// pidfiles remain readable for lifecycle compatibility, but a rotatable slot
// is never stopped or adopted unless all four local facts are present.
function isAttributable(meta, impl = {}) {
  if (!meta || !Number.isFinite(meta.pid) || !Number.isInteger(meta.uid)) return false;
  const hasV2 = isValidProcessStartV2(meta.processStartV2);
  const hasLegacy = typeof meta.processStart === 'string' && meta.processStart.length > 0;
  if (!hasV2 && !hasLegacy) return false;
  const uid = impl.currentUidImpl ? impl.currentUidImpl() : currentUid();
  if (uid === null || uid !== meta.uid) return false;
  if (!isAlive(meta, impl)) return false;
  const useV2 = hasV2
    && !(typeof impl.readProcessStartImpl === 'function' && typeof impl.readProcessStartV2Impl !== 'function' && hasLegacy);
  if (useV2) {
    const liveV2 = resolveLiveProcessStartV2(meta.pid, impl);
    return compareProcessStartV2(meta.processStartV2, liveV2.value) === 'match';
  }
  if (meta.processStartV2 !== undefined && !hasV2) return false;
  const liveStart = (impl.readProcessStartImpl || readProcessStart)(meta.pid);
  return typeof liveStart === 'string' && liveStart === meta.processStart;
}

// Rimuove pidfile stale (pid morto o non verificabile). Ritorna true se rimosso.
function cleanStale(p, impl = {}) {
  const meta = readPidfile(p);
  if (!meta) return false;
  if (!isAlive(meta, impl)) { removePidfile(p); return true; }
  return false;
}

// Kill verificato: legge pidfile, verifica pid+cmd, signal. MAI broad match by name.
// Ritorna { killed, pid?, reason? }.
function killPidfile(p, signal = 'SIGTERM', impl = {}) {
  const meta = (impl.readPidfileImpl || readPidfile)(p);
  if (!meta) return { killed: false, reason: 'no pidfile' };
  if (impl.expectedIdentity && typeof impl.expectedIdentity === 'object') {
    const exp = impl.expectedIdentity;
    const identityChanged = (
      (exp.pid !== undefined && exp.pid !== null && meta.pid !== exp.pid)
      || (typeof exp.processStart === 'string' && exp.processStart && meta.processStart !== exp.processStart)
      || (isValidProcessStartV2(exp.processStartV2) && !sameProcessStartV2(exp.processStartV2, meta.processStartV2))
      || (typeof exp.bootId === 'string' && exp.bootId && meta.bootId !== exp.bootId)
      || (typeof exp.bootIdV2 === 'string' && exp.bootIdV2 && meta.bootIdV2 !== exp.bootIdV2)
      || (typeof exp.generationId === 'string' && exp.generationId && meta.generationId !== exp.generationId)
      || (typeof exp.serviceRunId === 'string' && exp.serviceRunId && meta.serviceRunId !== exp.serviceRunId)
    );
    if (identityChanged) {
      return { killed: false, reason: 'pidfile identity changed before signal; refusing to signal replacement process' };
    }
  }
  const killImpl = impl.killImpl || process.kill;
  const ownership = pidOwnership(meta.pid, killImpl);
  if (ownership === 'missing') {
    // ESRCH e' l'unica prova di morte che la sonda kill(pid,0) puo' dare.
    removePidfile(p);
    return { killed: false, reason: 'stale (pid dead)' };
  }
  if (ownership === 'foreign' || ownership === 'unknown') {
    // EPERM (un pid di un altro utente) e qualunque altro errore della sonda
    // NON sono morte attestata: sono indeterminate. Mai rm senza morte
    // attestata — rimuovere qui cancellerebbe la prova che un processo e'
    // vivo, e il pidfile e' nostro ma il processo no: un segnale non parte.
    return {
      killed: false,
      reason: ownership === 'foreign'
        ? 'pid not owned (EPERM): no proof of death, refusing to signal or remove'
        : 'pid probe indeterminate: no proof of death, refusing to signal or remove',
    };
  }
  if (meta.cmd) {
    const live = (impl.readCmdlineImpl || readCmdline)(meta.pid);
    if (live && !cmdMatches(meta.cmd, live)) {
      // PID reuse: processo diverso. Non killare. Rimuovi pidfile stale.
      removePidfile(p);
      return { killed: false, reason: 'pid reuse (cmd mismatch)', liveCmd: live };
    }
  }
  // PID reuse che il cmd NON vede: due processi con lo stesso comando (o un
  // comando che lo contiene). La nascita li distingue — ma solo AL MOMENTO DI
  // QUESTO CONTROLLO. Se la nascita letta ORA non corrisponde a quella
  // attestata, il proprietario è già morto e il numero è di un altro: qui la
  // garanzia regge, il pidfile è stale e si toglie senza segnalare.
  //
  // Quello che questa verifica NON copre: fra la lettura di liveStart qui e
  // killImpl() poco sotto non c'è atomicità. Se il proprietario muore in
  // quell'istante e il kernel riassegna il pid prima del kill, il segnale
  // parte verso il sostituto — identità confermata un momento fa, non nel
  // momento in cui conta. Questa finestra è intrinseca al modello pid+segnale
  // di POSIX (kill(2) non lega il segnale all'identità appena controllata) e
  // non si chiude qui: la verifica sopra riduce l'esposizione da "sempre" a
  // "l'istante fra questo controllo e il kill", non la elimina. La cura vera
  // è pidfd_open + pidfd_send_signal (il segnale è legato a un file
  // descriptor, non a un numero riassegnabile); Node non la espone senza un
  // addon nativo, e un addon per un prodotto che gira anche su Termux e
  // macOS costa più di quanto renda. Una rilettura dopo il kill non chiude
  // la finestra — è best-effort, non rilevazione certa: il riusato può
  // essere già uscito, e la rilettura corre a sua volta la stessa corsa. Non
  // aggiungerne una come se fosse una guardia.
  //
  // Prima di questo controllo (nascita, aggiunta dopo cmd) il segnale
  // partiva sul solo cmd, senza verifica di identità, per QUALUNQUE pidfile
  // senza processStart — vecchio o nuovo, piattaforma capace o no: era
  // esattamente il caso scoperto che lasciava scoperto quel percorso, perche'
  // "nessuna nascita nel meta" copriva sia "questa macchina non sa attestare"
  // sia "l'attestazione e' fallita alla creazione per un motivo che non
  // conosciamo" con lo STESSO comportamento permissivo. Il ramo sotto separa
  // i due casi guardando cosa writePidfile ha DICHIARATO al momento in cui
  // contava (probeProcessStart, sopra), non ricalcolando una sonda adesso —
  // rifarla qui confonderebbe di nuovo "non so attestare" con "non ci sono
  // riuscito in QUESTO istante".
  let unverifiedBirth = false;
  let schemaMarker = null; // calcolato pigro: solo se serve davvero (vedi sotto)
  const hasV2 = isValidProcessStartV2(meta.processStartV2);
  const hasLegacy = typeof meta.processStart === 'string' && meta.processStart.length > 0;
  const useV2 = hasV2
    && !(typeof impl.readProcessStartImpl === 'function' && typeof impl.readProcessStartV2Impl !== 'function' && hasLegacy);
  if (meta.processStartV2 !== undefined && !hasV2) {
    return { killed: false, reason: 'start unverifiable (refusing to signal)' };
  }
  if (useV2) {
    const liveV2 = resolveLiveProcessStartV2(meta.pid, impl);
    const cmp = compareProcessStartV2(meta.processStartV2, liveV2.value);
    if (cmp === 'mismatch') {
      removePidfile(p, { allowLive: true });
      return { killed: false, reason: 'pid reuse (start mismatch)' };
    }
    if (cmp !== 'match') {
      return { killed: false, reason: 'start unverifiable (refusing to signal)' };
    }
  } else if (hasLegacy) {
    const liveStart = (impl.readProcessStartImpl || readProcessStart)(meta.pid);
    if (liveStart && liveStart !== meta.processStart) {
      if (isLegacyPsStart(meta.processStart)) {
        // Legacy ps:<lstart> without V2 can drift on locale/TZ changes:
        // never remove the pidfile and never signal.
        return { killed: false, reason: 'legacy start mismatch (refusing)' };
      }
      removePidfile(p, { allowLive: true });
      return { killed: false, reason: 'pid reuse (start mismatch)' };
    }
    // Nascita ATTESTATA ma non rileggibile ora (/proc nascosto, ps assente,
    // permessi): l'identita' non e' verificabile, e questa e' un'operazione
    // DISTRUTTIVA. Il cmd da solo non discrimina — matcha per inclusioni, e
    // due processi con lo stesso comando si somigliano. Si rinuncia: un
    // segnale mancato costa un pidfile stale, un segnale sbagliato uccide il
    // processo di qualcun altro. Il pidfile NON si tocca: non sappiamo se sia
    // stale.
    if (!liveStart) {
      return { killed: false, reason: 'start unverifiable (refusing to signal)' };
    }
  } else if (meta.attestation === 'unsupported') {
    // DICHIARATO alla creazione: ne' /proc ne' `ps` esistevano affatto su
    // questa macchina (probeProcessStart, causa strutturale — non un pid
    // specifico che non rispondeva). Nessun pidfile su questa macchina potra'
    // MAI avere una nascita: qui e' dove un fail-closed spegnerebbe il
    // prodotto proprio dove serve (Termux, primario — vedi testa del file).
    // Si ricade sul criterio storico pid+cmd, ma DICHIARATO nel risultato
    // (unverifiedBirth sotto), non in silenzio.
    //
    // ONESTO NON VUOL DIRE SICURO: su una piattaforma davvero unsupported la
    // proprieta' "mai segnalare un PID solo ereditato" NON E' GARANTITA — un
    // pid morto qui e riassegnato a un processo nostro con cmd compatibile
    // riceve comunque il segnale, perche' senza nascita non c'e' modo di
    // vedere il riassegno. Dichiarare il degrado lo rende TRACCIABILE, non
    // lo chiude. Se un giorno serve la garanzia anche qui, la via non e' un
    // altro probe su PID/cmd (la stessa prova debole con un altro nome): serve
    // una prova ALTERNATIVA del proprietario — per esempio un runId verificato
    // contro un endpoint locale autenticato (non implementata).
    unverifiedBirth = 'unsupported';
  } else if (meta.attestation === 'indeterminate') {
    // Il codice NUOVO (questo, o una versione successiva a questo fix) ha
    // PROVATO ad attestare alla creazione e non ci e' riuscito per un motivo
    // che non sa classificare come proprieta' della piattaforma (vedi
    // probeProcessStart sopra) — sa che avrebbe potuto, su questo pid,
    // adesso, e non ce l'ha fatta. Trattarlo come "la piattaforma non sa
    // attestare" sarebbe un errore di categoria:
    // un'assenza non e' una proprieta' stabile solo perche' e' comoda da
    // leggere cosi'. Si rifiuta: il cmd da solo matcha per inclusioni, e non
    // basta a chi non sa nemmeno perche' la nascita manca QUI. Il pidfile
    // NON si tocca, per lo stesso motivo del ramo attestato-ma-illeggibile
    // sopra: non sappiamo se sia stale.
    return { killed: false, reason: 'unattested pidfile (attestation indeterminate: a fresh attempt failed): refusing to signal a pid identified only by cmd' };
  } else {
    // NE' processStart NE' attestation nel meta: non "il codice nuovo ha
    // provato e fallito" (quello e' il ramo indeterminate sopra) — e' un
    // pidfile scritto da un codice che l'attestazione non la conosceva
    // affatto, O un file scritto fuori da writePidfile del tutto (la stessa
    // forma di meta la puo' produrre anche un chiamante non nostro): "nessun
    // campo" da solo non prova la provenienza.
    //
    // La domanda che decide non e' piu' "il marker e' gia'
    // stato scritto?" (un evento passato che puo' fallire in silenzio —
    // vedi ensureSchemaMarker/claimSchemaMarker sopra) ma "posso scriverlo
    // ADESSO?" — claimSchemaMarker prova a crearlo in questo esatto istante:
    //   'created'        — non c'era davvero: QUESTA installazione non ha
    //                       ancora mai completato una scrittura v2. Pre-
    //                       migrazione per davvero, non solo "sembrava" —
    //                       compatibilita' ambigua concessa UNA volta, e ORA
    //                       il marker esiste per davvero: il prossimo kill
    //                       su questa directory lo vedra' 'present'.
    //   'present'        — codice v2 ha gia' scritto qui (o un kill
    //                       precedente l'ha appena creato): non e' piu'
    //                       spiegabile come pre-migrazione — sospetto
    //                       (downgrade, restore parziale del solo pidfile,
    //                       corruzione). Si rifiuta.
    //   'undeterminable' — la creazione fallisce ADESSO (ostacolo strutturale
    //                       — directory, symlink — o ENOSPC/EROFS/permesso
    //                       transitorio/una race): non sappiamo perche' in
    //                       generale, ma sappiamo che ORA non si puo'
    //                       scrivere qui, verificato nell'istante in cui
    //                       conta, non dedotto da uno passato. Si rifiuta.
    //
    // Caso verificato: trattare OGNI meta senza attestazione come
    // indeterminate rompe l'aggiornamento automatico per ogni nodo il cui
    // runtime e' ancora precedente a quando processStart e' nato (introdotto in
    // v0.9.0) — npm install sovrascrive pidfile.js PRIMA che il runner lo
    // richieda, il runner legge il pidfile VECCHIO del runtime in esecuzione,
    // killPidfile rifiuta, stopPortableRuntime torna killed:false,
    // restartRuntime lancia, l'update muore (lib/update/runner.js). Il nodo
    // resta indietro finche' qualcuno non interviene a mano — su un telefono
    // Termux spesso vuol dire mai. Il rischio del ramo pid+cmd (concesso solo
    // su 'created') e' quello che il prodotto ha GIA' in produzione oggi, ne'
    // piu' ne' meno: non lo peggioriamo. Il PID reuse che questo ramo non
    // vede richiede una coincidenza (numero riassegnato E cmd compatibile);
    // il blocco dell'aggiornamento sarebbe invece CERTO per ogni nodo in
    // questo stato, ogni volta. Fra un rischio raro gia' presente e un
    // guasto sicuro introdotto da noi, si sceglie di non introdurre il
    // guasto — decisione di prodotto, non mia.
    //
    // Alternative valutate e scartate: far degradare il runner invece di
    // morire (il difetto gia' visto sul campo che l'ingresso unico di
    // riavvio doveva chiudere); un ramo "legacy" permanente basato sulla sola
    // FORMA del meta (lasciava aperti per sempre restore da backup,
    // corruzione e downgrade); un marker
    // controllato ma mai riprovato al kill (una
    // scrittura fallita in silenzio riapre
    // lo stesso buco senza lasciare traccia).
    schemaMarker = (impl.claimSchemaMarkerImpl || claimSchemaMarker)(p);
    if (schemaMarker.state === 'created') {
      unverifiedBirth = 'ambiguous-compat';
    } else {
      const causa = schemaMarker.state === 'present' ? 'schema migration' : `marker state undeterminable: ${schemaMarker.reason}`;
      return { killed: false, reason: `unattested pidfile after ${causa}: refusing to signal a pid identified only by cmd` };
    }
  }
  try {
    // Qui si chiude la verifica e si entra nella finestra residua dichiarata
    // sopra: nessuna riverifica fra questo punto e il segnale, per scelta.
    killImpl(meta.pid, signal);
    // Chi ha ancora bisogno dell'identita' (escalation TERM -> KILL) chiede di
    // TENERE il pidfile: senza, la seconda fase non trova piu' nulla da
    // verificare e segnala il nulla credendo di aver segnalato il processo. Il
    // chiamante che tiene il file si assume l'onere di rimuoverlo dopo la prova
    // di uscita.
    const signaledIdentity = {
      processStart: typeof meta.processStart === 'string' ? meta.processStart : null,
      processStartV2: isValidProcessStartV2(meta.processStartV2) ? meta.processStartV2 : null,
      bootId: typeof meta.bootId === 'string' ? meta.bootId : null,
      bootIdV2: typeof meta.bootIdV2 === 'string' ? meta.bootIdV2 : null,
      generationId: typeof meta.generationId === 'string' ? meta.generationId : null,
      serviceRunId: typeof meta.serviceRunId === 'string' ? meta.serviceRunId : null,
    };
    if (impl.keepPidfile === true) {
      return {
        killed: true,
        pid: meta.pid,
        kept: true,
        ...signaledIdentity,
        ...(unverifiedBirth ? { unverifiedBirth } : {}),
      };
    }
    // allowLive: il segnale e' partito verso il pid VERIFICATO del file (cmd
    // matchato sopra): la rimozione e' giusta anche se il processo non e' ancora
    // sparito da /proc quando unlink gira.
    removePidfile(p, { allowLive: true });
    return {
      killed: true,
      pid: meta.pid,
      ...signaledIdentity,
      ...(unverifiedBirth ? { unverifiedBirth } : {}),
    };
  } catch (e) {
    return { killed: false, reason: e.message };
  }
}

module.exports = {
  defaultPidfilePath, readPidfile, writePidfile, removePidfile,
  currentUid, readProcessStart, probeProcessStart,
  probeProcessStartV2, readProcessStartV2, isValidProcessStartV2, compareProcessStartV2,
  parseProcStat, readProcStat,
  evaluatePidExitProof, pidOwnership, pidExists, readCmdline,
  isAlive, isAttributable, cleanStale, killPidfile,
  schemaMarkerPath, hasSchemaMarker, checkSchemaMarker, claimSchemaMarker,
  inspectPidfile, removeStalePidfile, removeOwnPidfile, readBootId, readBootIdV2,
};

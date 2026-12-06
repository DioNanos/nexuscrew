'use strict';
// Runtime del fleet built-in (estratto da builtin.js in modo behavior-preserving).
// Possiede lo stato condiviso (cache definizioni + sessioni tmux) ed espone:
//   status / up / down / restart / isCellSession   — contratto runtime
//   reloadDefs / findCell / findEngine / refreshSessions / commitDefs
//     — accessor allo store, riusati dal facade CRUD di builtin.js
//
// Tutto l'argv/env/readiness/redaction e' delegato al toolkit stateless
// launch.js. createBuiltinFleet() (builtin.js) istanzia questo runtime e
// costruisce sopra di esso il CRUD/schema/credentials.
//
// Il contratto pubblico, l'argv, l'env, i readiness check, la permission
// policy, la redazione e il testo degli errori sono INVARIATI rispetto a
// builtin.js prima dell'estrazione.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  loadDefinitions, validateCommandTrust, resolveCwd, leggiStarttimeProc,
  leggiIdentitaProc, isVlNewSessionSupported,
} = require('./definitions.js');
const processIdentity = require('./process-identity.js');
const aiDesktop = require('./ai-desktop.js');
const {
  describeManaged, resolveManagedEngine, discoverOllamaModels, discoverPiModels, extraModelsFrom,
  knownMcpServerNames, filesRootDi, vlCellBaseDir, vlCellSocketRefusal,
} = require('./managed.js');
const { sharedProbe: defaultEndpointProbe } = require('./endpoint-probe.js');
const { NC_SUPERVISOR_OPT } = require('../tmux/supervisor-pane.js');
const { sharedTmuxSocketPath, baseEreditataCella } = require('../runtime/env.js');
const { normalizzaLegacy: normalizzaAttesaBootstrap, valida: validaAttesaBootstrap } = require('./bootstrap-wait.js');
const {
  httpError, minimalEnv, tmuxExec,
  composeClientInvocation, alternateScreenArgs,
  waitAlive, waitStablePane, injectPrompt,
  redactSecrets, sanitizeEarlyDiagnostic,
} = require('./launch.js');
const {
  actionRequiredFor, vlPaneReadiness,
} = require('./prompt-delivery.js');
const { consumeVlNewSession, vlNewSessionStatus, verifyLauncherCaps } = require('./vl-session.js');
const { decideVlBootstrap } = require('./vl-bootstrap-claim.js');
const namesake = require('./namesake.js');

// Outcome of the initial vl prompt delivery, carried IN the up() result and
// derived from the supervisor's bounded report (state and reason are kept,
// notReady included). Closed-enum states:
//   'submitted'     — paste+Enter riusciti (solo trasporto, non esecuzione);
//   'skipped'       — skip NORMALE: respawn/riattacco nello stesso avvio
//                     (generation > 0). Non genera mai un avviso;
//   'not-delivered' — il primo prompt di QUESTO avvio NON è stato consegnato
//                     (claim non presa/non valida): da segnalare;
//   'failed'        — consegna fallita con certezza prima del paste (TUI non
//                     pronta compresa, con notReady bounded);
//   'uncertain'     — paste forse avvenuto o esito non ricevuto: da segnalare.
// Il recupero per not-delivered/failed/uncertain è RIAVVIARE la cella: un
// avvio nuovo porta una consegna nuova, mai un reinvio nello stesso avvio.
// Proiezione bounded dell'esito CANONICO nell'input dei vecchi adattatori
// (actionRequiredFor / vlBootstrapOutcomeFor): stessi enum e slug, nessuna
// seconda tabella del trasporto. `pending` e `unknown` senza esito non
// producono nulla: nessun bootstrap «fallito» inventato.
function consegnaDaCanonico(d) {
  if (!d || typeof d !== 'object') return null;
  if (d.state === 'submitted') return { delivered: true, state: 'submitted' };
  if (d.state === 'skipped') {
    const reason = typeof d.reason === 'string' ? d.reason : '';
    if (reason.startsWith('vl-bootstrap-')) {
      return { delivered: false, state: 'skipped-vl-bootstrap', notReady: reason.slice('vl-bootstrap-'.length) };
    }
    if (reason === 'not-ready' || reason === 'deadline-exceeded' || reason.startsWith('not-ready-')) {
      const kind = d.notReady || (reason.startsWith('not-ready-') ? reason : '');
      return {
        delivered: false,
        state: reason === 'deadline-exceeded' ? 'skipped-unknown' : 'skipped-not-ready',
        ...(kind ? { notReady: kind } : {}),
      };
    }
    return { delivered: false, state: reason === 'cancelled-pre-paste' ? 'cancelled' : reason };
  }
  if (d.state === 'unknown') {
    const reason = typeof d.reason === 'string' ? d.reason : '';
    if (reason === 'paste-only-no-enter') return { delivered: false, state: 'paste-delivered' };
    if (['delivery-unknown', 'staged-not-submitted', 'report-timeout', 'claim-settle-failed'].includes(reason)) {
      return { delivered: false, state: reason };
    }
  }
  return null;
}

function vlBootstrapOutcomeFor(delivery) {
  const state = delivery && typeof delivery.state === 'string' ? delivery.state : '';
  const notReady = delivery && typeof delivery.notReady === 'string' ? delivery.notReady : '';
  if (state === 'skipped-vl-bootstrap') {
    return notReady === 'generation'
      ? { state: 'skipped', reason: 'generation' }
      : { state: 'not-delivered', reason: notReady || 'no-proof' };
  }
  if (state === 'submitted') return { state: 'submitted' };
  if (state === 'delivery-unknown' || state === 'staged-not-submitted' || state === 'report-timeout'
    || state === 'claim-settle-failed') {
    return { state: 'uncertain', reason: state };
  }
  if (state) return { state: 'failed', reason: state, ...(notReady ? { notReady } : {}) };
  return null;
}

// has-session in SOLA LETTURA: l'unico esito che PROVA l'assenza della
// sessione e' quello con cui tmux dichiara una sessione inesistente — exit 1
// con il proprio messaggio «can't find session» (o «no server running»,
// l'equivalente gia' in uso in lifecycle/list). E il verdetto del server
// VIVO ma VUOTO: con exit-empty off e zero sessioni (lo stato che la
// protezione del server condiviso crea da se all'avvio) tmux risponde a
// has-session -t =X con exit 1 e lo stderr INTERO esattamente
// «no current target». Anche questo e' una sessione inesistente dichiarata
// da tmux, non un errore: prefissi, suffissi o righe accanto (nemmeno una
// riga innocua, nemmeno accanto a Permission denied) NON sono il verdetto,
// perche' uno stderr contaminato e' indistinguibile da un errore vero.
// Timeout ed errori di esecuzione (kill, segnale, exit diverso, stderr
// sconosciuto, API rifiutata) NON sono prove: una lettura fallita non conta
// come prova riuscita e l'assenza resta non dichiarabile.
const ASSENZA_SESSIONE_RE = /can't find session|no server running/i;
const ASSENZA_SESSIONE_SERVER_VUOTO = 'no current target';
// Normalizza SOLO la terminazione di riga (CRLF e i ritorno a capo finali):
// ogni altro byte dello stderr fa parte del verdetto e lo cambia.
function stderrComeRiga(s) {
  return String(s || '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}
// Presenza di una sessione PROVATA sul canale posseduto: solo un verdetto
// affermativo (`ok === true`) prova che la cella vive. `{ok:false}` (comando
// fallito), `{morto:true}` (canale morto, nessun verdetto), `{}` o null NON
// sono un duplicato vivo: chi decide fra duplicato e pratica irrisolta usa
// questa funzione, e un timeout non diventa mai uno skip.
function presenzaProvata(has) {
  return !!(has && has.ok === true);
}

function esitoAssenzaSessione(r) {
  if (!(r && r.err
    && r.err.killed !== true
    && !r.err.signal
    && r.code === 1)) return false;
  const stderr = String(r.stderr || '');
  if (ASSENZA_SESSIONE_RE.test(stderr)) return true;
  return stderrComeRiga(stderr) === ASSENZA_SESSIONE_SERVER_VUOTO;
}

// list-sessions: il verdetto POSITIVO di ELENCO VUOTO — un server vivo con
// zero sessioni esce 0 con stdout E stderr esattamente vuoti. E' un fatto
// dell'elenco, tenuto SEPARATO dal predicato degli errori di has-session:
// un exit 0 senza testo NON prova l'assenza di nessuna sessione cercata
// (display-message -p '#{session_id}' con target =X esce 0 e vuoto anche
// con la sessione viva) e un errore di lettura NON e' un elenco vuoto.
function esitoElencoVuoto(r) {
  return !!(r && !r.err
    && r.code === 0
    && String(r.stdout || '') === ''
    && String(r.stderr || '') === '');
}

// Attestazione dell'assenza della sessione SUL canale di controllo posseduto:
// la gemella del canale di esitoAssenzaSessione (CLI). Solo il verdetto
// SPECIFICO di has-session sul target richiesto («can't find session: $N»,
// marcato `assente` dal canale) prova l'assenza. La sola MORTE del client non
// attesta niente — EOF, timeout e sostituzione del server sono indistinguibi-
// li dalla fine della sessione, e nessuna correlazione temporale li distingue
// — e un errore generico del comando e' un comando fallito, non un verdetto.
// Nel dubbio: false, e il giudizio resta al censimento / STOP_UNKNOWN.
// Mai un client nuovo per «rivedere»: il canale e' quello posseduto o niente.
function attestazioneAssenzaCanale(canale, sessionId, timeoutMs) {
  if (!canale || typeof canale.morto !== 'function' || canale.morto()) {
    return Promise.resolve(false);
  }
  if (typeof canale.hasSession !== 'function') return Promise.resolve(false);
  // Il budget della fase si PORTA alla lettura: un has-session che parte dopo la
  // scadenza non apre una finestra da cinque secondi. SENZA budget non si parte
  // affatto: il default di cinque secondi e' esattamente la finestra che questo
  // seam esiste per non aprire, e un taglio esterno (Promise.race) chiude
  // l'attesa del chiamante, non la richiesta gia' partita. Esito: «non
  // attestata» (false), mai una promozione ad assenza.
  if (!Number.isFinite(timeoutMs)) return Promise.resolve(false);
  const tetto = Math.floor(timeoutMs);
  if (tetto <= 0) return Promise.resolve(false);
  return Promise.resolve()
    .then(() => canale.hasSession(sessionId, Math.min(tetto, 5000)))
    .then((has) => !!(has && has.assente === true))
    .catch(() => false);
}

const {
  pubblicaSelettoreLancio, rimuoviSelettoreLancio, potaTerminali,
  registraLancioCorrente, leggiLancioCorrente, leggiDiagnosiTerminaleCorrente,
  leggiEsitoPromptCorrente, esitoPromptEPersistito,
} = require('../files/activity.js');
const { composePromptDeliveryQualified, promptDeliveryApplicable } = require('./prompt-outcome.js');
const launchTarget = require('./launch-target.js');
const launchWriterLock = require('./launch-writer-lock.js');
// Catene di serializzazione del ciclo di vita, condivise da TUTTI i runtime del processo.
const catenePerRadiceCella = new Map();
let contatoreRuntime = 0;
const { valutaLancio, osservaSessione, sondaSocketCorrente, sondaVetoIdentitaIncerta, validaAttestazione, BLOCCHI } = require('./launch-reconcile.js');
const tmuxControl = require('./tmux-control.js');
const {
  attendiFermataGruppo, FINESTRA_USCITA_OLTRE_MAX_MS, attendiPreparazione, esitoGruppoPulito, codiceEsito, rilasciaLeaseDelLancio,
  leggiPgrp, leggiPgrpDaProcessi, leggiProcessiDarwin, osservaGruppoDopoUscita,
} = require('./group-stop.js');
const {
  radiceServer, riserva, rilascia, qualificaAssenzaRadice, qualificaRadiceInLettura, osservaClaim,
  stessaImprontaRadice, creaTracciatoreClaim,
} = require('./vl-roots.js');
const vlNodeCensus = require('./vl-node-census.js');
const vlHostStop = require('./vl-host-stop.js');
const {
  scriviContesto, pinBinario, verificaPin, fermaHost, leggiContesto, dirPin, contestoIniziale,
  qualificaIsolamentoHost, verificaCapacitaPeerStop, envDalRecord,
  registraIdentitaPeer, profiloDaArgv, ESITI_STOP_ATTESO: ESITI_STOP_ATTESTATI,
} = require('./vl-host-stop.js');

// Budget del rollback POSSSEDUTO di una readiness VL fallita: una
// deadline TOTALE monotona (default 30 s, tetto coerente con BUDGET_MS di
// vl-host-stop), una scadenza DI FASE al 60% per foto/preparazione/stop/
// uscita (mai la totale al modulo di stop) e la riserva minima con cui il
// tempo di chiusura host→claim→commit può PARTIRE (il probe finale di
// fermaHost è già contato dal modulo: POST_PROBE_RESERVE_MS).
const READINESS_ROLLBACK_MS_DEFAULT = 30000;
const MIN_RESIDUO_CHIUSURA_MS = 2000;

// Insieme MCP MATERIALIZZATO della cella — le chiavi del file che
// writeCellMcpConfig (managed.js) scrive PRIMA dello spawn. Un server non
// concesso non esiste per il launch, quindi non e' atteso dal gate.
const MCP_BUDGET_DEFAULT_MS = 20000; // tetto approvato per il gate MCP

function cellMcpExpectedServers(home, cellId) {
  const fs = require('node:fs');
  try {
    const p = path.join(home, '.nexuscrew', 'cell-mcp', `${cellId}.json`);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) return [];
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    const servers = parsed && typeof parsed === 'object' && parsed.mcpServers
      && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
      ? parsed.mcpServers : null;
    return servers ? Object.keys(servers).sort() : [];
  } catch (_) { return []; }
}

// Celle claude LEGACY (nessun materializzato cell-mcp): l'atteso e' la config
// nota al client (le tre sorgenti di `knownMcpServerNames`) meno cio' che la
// cella nega con `cell.mcp`. RESIDUO DICHIARATO: plugin, connettori e
// configurazione gestita di sistema non sono enumerabili e restano fuori
// dall'atteso — il gate copre cio' che e' enumerabile, mai promette il totale.
function legacyMcpExpectedServers(home, cwd, cell) {
  const noti = [...(knownMcpServerNames(home, cwd) || [])];
  if (!noti.length) return [];
  const voluti = cell && Array.isArray(cell.mcp) ? cell.mcp : null;
  if (voluti === null) return [...noti].sort();
  const concessi = new Set(voluti.filter((n) => typeof n === 'string'));
  return [...noti].filter((n) => concessi.has(n)).sort();
}

// Payload readiness per il supervisore: cwd reale della cella + attese + tetto
// MCP. Priorita' all'insieme MATERIALIZZATO (cell-mcp); per le claude legacy
// ricade sulla config nota meno i negati. undefined quando la cella non ha
// server attesi (niente gate: consegna come kimi, che da 0.8.47 non ha gate).
function buildMcpReadinessPayload(cell, realCwd, home, cfg) {
  const expectedServers = cellMcpExpectedServers(home, cell.id).length
    ? cellMcpExpectedServers(home, cell.id)
    : legacyMcpExpectedServers(home, realCwd, cell);
  if (!expectedServers.length) return undefined;
  return {
    cwd: realCwd,
    expectedServers,
    budgetMs: Math.max(0, Math.min(120000, Number(cfg && cfg.mcpReadyBudgetMs) || MCP_BUDGET_DEFAULT_MS)),
  };
}

// TTL della cache status (ms): scaduto, status rilegge tmux + defs da disco.
const STATUS_TTL_MS = 2000;

// Pausa minima fra due lanci della STESSA cella vl (ms). Il default è i 10 s
// del contratto; configurabile via cfg.vlLaunchCooldownMs (0 lo disattiva,
// il tetto alto è 1 h). Il clock è il MONOTONO (seam cfg.monotonicNow nei test):
// un balzo dell'orologio di parete non accorcia la pausa minima.
const VL_LAUNCH_COOLDOWN_DEFAULT_MS = 10000;
const VL_LAUNCH_COOLDOWN_MAX_MS = 3600000;

function clampCooldown(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return VL_LAUNCH_COOLDOWN_DEFAULT_MS;
  return Math.max(0, Math.min(VL_LAUNCH_COOLDOWN_MAX_MS, Math.floor(n)));
}

function findCell(defs, id) { return defs.cells.find((c) => c.id === id) || null; }
function findEngine(defs, id) { return defs.engines.find((e) => e.id === id) || null; }

// Contratto hostDetail: stopSent=true solo con stopStarted===true (campo assente non è prova),
// race=true se una qualsiasi fase avviata ha visto una race, via descrive l'ultimo stop realmente
// avviato (altrimenti null). Helper puro di modulo, condiviso da creaPercorsoRiconciliazione e downSerializzato.
function costruisciHostDetail(hostEsito, primaEsito = null) {
  if (!hostEsito || hostEsito.outcome === 'not-vl' || hostEsito.outcome === 'never-materialized') {
    return null;
  }
  const viaAvviataDi = (e) => (
    e && (e.via === 'internal' || e.via === 'legacy') && e.stopStarted === true ? e.via : null
  );
  const spawnedDi = (e) => (e && Number.isInteger(e.spawned) && e.spawned >= 0 ? e.spawned : 0);
  const viaPrima = viaAvviataDi(primaEsito);
  const viaDopo = viaAvviataDi(hostEsito);
  const via = viaDopo || viaPrima || null;
  const stopSent = via !== null;
  const race = Boolean((viaPrima && primaEsito.race) || (viaDopo && hostEsito.race));
  const spawned = spawnedDi(primaEsito) + spawnedDi(hostEsito);
  return { stopSent, race, via, spawned };
}

// ---------------------------------------------------------------------------
// createBuiltinRuntime(ctx)
//   ctx: { cfg, home, defsPath, tmuxBin, readonly, launchBroker, boot,
//          ensureProtection }
//   boot = definizioni iniziali (loadDefinitions, non null: il caller gia'
//   e' tornato unavailable su garbage).
// ---------------------------------------------------------------------------
// Preflight identita': un'authority configurata ma non costruibile
// REFUTA il lancio della cella protetta invece di degradarla a standalone in
// silenzio. Il motivo non contiene valori: e' la stessa stringa che il
// risolutore (lib/fleet/managed.js) mette su `identityAuthorityUnavailable`.
// Il codice e' stabile e destinato all'operatore, come gli altri IDENTITY_*.
function identityLaunchRefusal(launchEngine) {
  const reason = launchEngine && launchEngine.identityAuthorityUnavailable;
  if (!reason) return null;
  return {
    status: 500,
    code: 'IDENTITY_AUTHORITY_UNAVAILABLE',
    message: `fleet identity: authority configurata ma non costruibile (${reason}); `
      + 'la cella protetta non parte',
  };
}

// Motivi bounded dell'uscita non provata: quelli che il manager puo' dire.
// Un valore fuori elenco non passa: diventa il valore fisso, cosi' il `data`
// del rifiuto non porta mai testo libero.
const MOTIVI_USCITA = new Set([
  'sessione', 'launch', 'pid', 'proc', 'starttime', 'canale', 'scaduta', 'errore', 'non-provata',
]);
function motivoUscitaBounded(v) {
  return typeof v === 'string' && MOTIVI_USCITA.has(v) ? v : 'non-provata';
}

// Testo per l'operatore della diagnosi di quarantena. Solo i campi
// bounded del motivo: modo atteso/trovato, proprietario, link, bit speciali,
// catena. Nessun path, nessun valore libero.
function testoMotivoQuarantena(m) {
  if (!m || typeof m !== 'object') return '';
  const parti = [];
  const atteso = typeof m.atteso === 'string' && /^[0-7]{3,4}$/.test(m.atteso) ? m.atteso : '0700';
  const trovato = typeof m.trovato === 'string' && /^[0-7]{3,4}$/.test(m.trovato) ? m.trovato : null;
  parti.push(`expected mode ${atteso}${trovato ? `, found ${trovato}` : ''}`);
  parti.push(m.uidNostro === false ? 'foreign owner' : 'our owner');
  if (m.symlink === true) parti.push('it is a symbolic link');
  if (m.speciali === true) parti.push('special bits present');
  if (m.scrivibileDaAltri === true) parti.push('writable by group/others');
  if (typeof m.punto === 'string' && m.punto === 'catena') parti.push('chain not qualifiable');
  if (typeof m.errore === 'string') parti.push(`error ${m.errore}`);
  return `quarantine dir not qualified: ${parti.join(', ')}`;
}

// Proiezione del catalogo per il lease child: SOLO id e sessione tmux
// EFFETTIVA (override o default canonico) già normalizzati dal parser — la
// lettura stretta non deriva né rinormalizza nulla. L'esito è esplicito:
// defs assenti/non conformi diventano un errore tipizzato, non una lista
// vuota. Pura e esportata: la usano il provider (leaseCellCatalog) e i test
// della fixture, cosi' la proiezione vive in un posto solo.
function leaseCellSnapshot(defs) {
  if (!defs || !Array.isArray(defs.cells)) {
    return { ok: false, code: 'LEASE_CATALOG_UNAVAILABLE' };
  }
  return {
    ok: true,
    cells: Object.freeze(defs.cells.map((c) => Object.freeze({ id: c.id, tmuxSession: c.tmuxSession }))),
  };
}

const RE_UUID_NODO = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// L'incarnazione registrata e' VIVA, con la stessa nascita letta dal lettore
// di identita': un pid presente ma zombie (Darwin lo dice, Linux e Android
// dallo stato di /proc) e' un processo terminato, non una prova. Mai throw.
function incarnazioneVivaCon(identitaProc, pid, attesa) {
  if (!(Number.isSafeInteger(pid) && pid > 1) || !Number.isFinite(attesa)) return false;
  let id;
  try { id = identitaProc(pid); } catch (_) { return false; }
  return !!(id && typeof id === 'object' && id.esito === 'presente' && id.stato !== 'zombie'
    && Number.isFinite(id.nascita) && id.nascita === attesa);
}

// Prova del lancio e marcatura del record per il RIARMO del canale di controllo
// di stop dopo il riavvio del demone (cell-lease-server). Le costruisce chi
// ha cfg e le definizioni: il bootstrap, PRIMA che il boot del lease manager
// esponga gli endpoint, e poi il runtime con le definizioni vive. I seam non
// passati si leggono da cfg come fa il runtime.
function creaProveRiarmo({ cfg = null, defsDi, ...seams } = {}) {
  const c = cfg || {};
  const piattoforma = seams.platform !== undefined ? seams.platform
    : (c.platform !== undefined ? c.platform : process.platform);
  const procIdentity = (seams.processIdentity && typeof seams.processIdentity === 'object')
    ? seams.processIdentity
    : ((c.processIdentity && typeof c.processIdentity === 'object') ? c.processIdentity : processIdentity);
  const leggiIdentita = typeof seams.identitaProc === 'function'
    ? seams.identitaProc
    : (typeof c.leggiIdentitaProc === 'function'
      ? c.leggiIdentitaProc
      : (typeof procIdentity.leggiIdentitaProc === 'function'
        ? (pid) => procIdentity.leggiIdentitaProc(pid, { platform: piattoforma })
        : (pid) => processIdentity.leggiIdentitaProc(pid, { platform: piattoforma })));
  const nodoOra = typeof seams.identitaNodo === 'function'
    ? seams.identitaNodo
    : (typeof c.identitaNodoKernel === 'function'
      ? () => c.identitaNodoKernel()
      : (typeof procIdentity.identitaNodo === 'function'
        ? () => procIdentity.identitaNodo({ platform: piattoforma })
        : () => vlHostStop.identitaNodoKernel()));
  const ownerOra = typeof seams.ownerDi === 'function'
    ? seams.ownerDi
    : () => (typeof c.identityOwnerInstanceId === 'function' ? c.identityOwnerInstanceId() : c.identityOwnerInstanceId);
  const defs = () => { try { return defsDi() || null; } catch (_) { return null; } };
  const radice = () => { try { return filesRootDi(c); } catch (_) { return null; } };
  const cellaDi = (cellId) => {
    const d = defs();
    return d && Array.isArray(d.cells) ? d.cells.find((x) => x.id === cellId) || null : null;
  };
  const recordDi = (cella) => {
    const root = radice();
    const letto = root ? launchTarget.leggi(root, cella.tmuxSession) : null;
    return letto && letto.stato === 'presente' ? letto.record || null : null;
  };
  // Il record v2 parla del nodo di adesso con TUTTA l'identita', dichiarata e
  // coincidente: piattaforma, bootId, namespace dei processi, owner. Un campo
  // nullo o un nodo non leggibile non provano nulla: su procfs la nascita dei
  // processi e' relativa al boot, senza il bootId non dimostra l'incarnazione.
  // (Il riaggancio del canale tmux ha la prova piu' larga, in createBuiltinRuntime.)
  function identitaNodoDichiarata(record) {
    if (!record || record.version !== 2 || !record.identity || record.identity.platform !== piattoforma) return false;
    const nodo = nodoOra();
    if (!nodo || typeof nodo.bootId !== 'string' || !RE_UUID_NODO.test(nodo.bootId)
      || nodo.pidNamespaceInode === undefined || nodo.pidNamespaceInode === null) return false;
    const owner = ownerOra();
    return record.bootId === nodo.bootId
      && record.pidNs === String(nodo.pidNamespaceInode)
      && typeof owner === 'string' && owner.length > 0 && record.ownerInstanceId === owner;
  }
  return {
    // Sola lettura, mai throw: false = nessun riarmo, la cella resta unqualified.
    provaLancio(cellId, launchId) {
      try {
        const cella = cellaDi(cellId);
        if (!cella || typeof launchId !== 'string' || !launchId) return false;
        const record = recordDi(cella);
        if (!record || record.version !== 2 || record.qualificato !== true || record.incerto === true) return false;
        if (record.cellId !== cellId || record.launchId !== launchId || record.phase !== 'attested') return false;
        if (!identitaNodoDichiarata(record)) return false;
        return incarnazioneVivaCon(leggiIdentita, record.panePid, record.paneStarttime);
      } catch (_) { return false; }
    },
    // Marcatura incerta del record del lancio revocato: SOLO se il record su
    // disco e' ancora quello (per nome di sessione si scriverebbe il lancio nuovo).
    marcaIncerto(cellId, launchId) {
      try {
        const cella = cellaDi(cellId);
        if (!cella || typeof launchId !== 'string' || !launchId) return false;
        const record = recordDi(cella);
        if (!record || record.launchId !== launchId) return false;
        return launchTarget.marcaIncerto(radice(), cella.tmuxSession) === true;
      } catch (_) { return false; }
    },
  };
}

// Barriera durevole di un down rimasto indeterminato: DUE scritture
// indipendenti. La prima e' la marcatura incerta del record del lancio; se
// quella non arriva su disco, la seconda e' la revoca del legame del controllo
// (al riavvio il riarmo chiede il legame presente E il record non incerto:
// basta una delle due). L'esito dice quale delle due ha tenuto.
function barrieraDownIncerto({ marcaIncerto, root, sessione, revokeControl }) {
  let marcato = false;
  try { marcato = marcaIncerto(root, sessione) === true; } catch (_) { marcato = false; }
  if (marcato) return { marcato: true, revocato: false };
  let revocato = false;
  try { revocato = typeof revokeControl === 'function' && revokeControl() === true; } catch (_) { revocato = false; }
  return { marcato: false, revocato };
}

function createBuiltinRuntime(ctx) {
  const {
    cfg, home, defsPath, tmuxBin, readonly, launchBroker, leaseManager, boot, ensureProtection,
    // Modalità operativa di lancio con supervisione obbligatoria: la attiva il
    // daemon quando il lease manager esiste (builtin con cellLeaseEnabled). In
    // questa modalità un lancio che non può armare lease o control viene
    // rifiutato PRIMA del ticket: nessun payload senza supervisione, e la
    // modalità dichiarata con manager assente rifiuta allo stesso modo. I
    // caller diretti di test senza modalità restano compatibili.
    cellLeaseRequired = false,
    identityAuthority = null, identityMode = 'legacy', identityOwnerInstanceId = null,
    // Seam di test della riserva della root vl: la produzione usa il modulo
    // vl-roots, i test possono osservare/iniettare la corsa fra il preflight
    // read-only della claim e la riserva stessa (una lease che appare in
    // quella finestra e' una collisione DOPO il record prepared).
    riservaRootClaim: riservaRootClaim = riserva,
    rilasciaRootClaim: rilasciaRootClaim = rilascia,
    // Seam di test della lettura TERNARIA dell'identita' del supervisore nel
    // recupero a tre prove del down: la produzione usa process-identity.
    leggiIdentitaProc: identitaProcSeamArg = null,
    // Seam di test della tabella dei processi (pid -> { pgrp, stato }) che su
    // Darwin sostituisce /proc nello stop del gruppo; la produzione usa ps.
    leggiProcessi: leggiProcessiArg = null,
    // Sonda del socket ESATTO corrente (ramo dead-boot): seam iniettabile;
    // il default e la net.connect reale, read-only e bounded.
    sondaSocket: sondaSeam = sondaSocketCorrente,
    // Seam NUMERICO della nascita (leggiStarttimeProc -> number|null), distinto
    // dalla lettura TERNARIA qui sopra: l'attestazione di sola lettura confronta
    // numeri, e passarle un oggetto la fa rifiutare sempre.
    leggiStarttimeProc: starttimeSeamArg = null,
    platform: platformArg = undefined,
    processIdentity: processIdentityArg = null,
    attestaAssenzaNuovaConnessione: attestaSeam = tmuxControl.attestaAssenzaNuovaConnessione,
    // Diagnostica STRETTA dell'attesa di prontezza: il server la connette al
    // suo registro; il runtime non conosce lo store e non stampa il valore
    // invalido. Una sola voce per configurazione effettiva (questa, letta al
    // boot): non un evento a ogni up, poll o GET.
    diagnosticaAttesa: diagnosticaAttesa = null,
  } = ctx;
  const platformSeam = platformArg !== undefined
    ? platformArg
    : (cfg && cfg.platform !== undefined ? cfg.platform : process.platform);
  const processIdentitySeam = (processIdentityArg && typeof processIdentityArg === 'object')
    ? processIdentityArg
    : ((cfg && cfg.processIdentity && typeof cfg.processIdentity === 'object') ? cfg.processIdentity : processIdentity);
  const identitaProcSeamCustom = typeof identitaProcSeamArg === 'function'
    ? identitaProcSeamArg
    : (cfg && typeof cfg.leggiIdentitaProc === 'function' ? cfg.leggiIdentitaProc : null);
  const identitaProcSeam = identitaProcSeamCustom || ((pid) => (
    typeof processIdentitySeam.leggiIdentitaProc === 'function'
      ? processIdentitySeam.leggiIdentitaProc(pid, { platform: platformSeam })
      : leggiIdentitaProc(pid, { platform: platformSeam })
  ));
  // Solo Darwin: senza /proc il gruppo dei processi si legge dalla tabella di
  // ps. Linux e Android restano sul percorso /proc (nessuna tabella).
  const leggiProcessiSeam = platformSeam === 'darwin'
    ? (typeof leggiProcessiArg === 'function'
      ? leggiProcessiArg
      : (cfg && typeof cfg.leggiProcessi === 'function' ? cfg.leggiProcessi : () => leggiProcessiDarwin()))
    : null;
  const starttimeSeamCustom = typeof starttimeSeamArg === 'function'
    ? starttimeSeamArg
    : (cfg && typeof cfg.leggiStarttimeProc === 'function' ? cfg.leggiStarttimeProc : null);
  const starttimeSeam = starttimeSeamCustom || ((pid) => {
    if (typeof processIdentitySeam.leggiStarttimeProc === 'function') {
      return processIdentitySeam.leggiStarttimeProc(pid, { platform: platformSeam });
    }
    if (typeof processIdentitySeam.leggiIdentitaProc === 'function') {
      const r = processIdentitySeam.leggiIdentitaProc(pid, { platform: platformSeam });
      return r && r.esito === 'presente' && Number.isSafeInteger(r.nascita) ? r.nascita : null;
    }
    return leggiStarttimeProc(pid);
  });
  const leggiNascitaValida = (pid) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    const n = starttimeSeam(pid);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  };
  const identityDaemonBootId = cfg.identityDaemonBootId || crypto.randomBytes(16).toString('hex');
  // Il valore legacy si normalizza una volta qui: se non e' usabile si dichiara
  // con un codice fisso, senza stamparlo, e non si ripete.
  {
    const esitoAttesa = normalizzaAttesaBootstrap(cfg.bootstrapReadyWaitMs);
    if (esitoAttesa.causa === 'invalido' && typeof diagnosticaAttesa === 'function') {
      try { diagnosticaAttesa('BOOTSTRAP_WAIT_INVALID'); } catch (_) { /* la diagnostica non ferma il boot */ }
    }
  }
  if (cfg && !cfg.filesRoot && typeof home === 'string' && home) {
    cfg.filesRoot = path.join(home, 'NexusFiles');
  }
  let cache = { at: 0, defs: boot, sessions: new Set() };

  // --- Serializzazione dei lanci per cella (contratto vl, generale) ----------
  // Due up() concorrenti della STESSA cella si serializzano su una catena di
  // promise: il secondo vede lo stato lasciato dal primo (sessione viva ->
  // 409 di preflight) invece di correre contro di lui sulla new-session. Il
  // 409 resta la rete finale; il lock toglie la corsa. Celle diverse non si
  // toccano. La mappa vive nel runtime (per processo): i nodi non condividono
  // lanci, quindi non c'è niente da coordinare fuori processo.
  // L'esclusione del ciclo di vita e' per PROCESSO, chiave radice dei file
  // + cella: due runtime dello stesso processo sulla stessa radice e cella si
  // mettono in fila come due richieste dello stesso runtime (il lock di
  // scrittore su file conta i possessori ma non serializza le operazioni).
  // Senza radice dei file la chiave resta privata del runtime.
  const tagRuntimePrivato = `privato-${++contatoreRuntime}`;
  const chiaveCiclo = (cellId) => {
    const radice = filesRootDi(cfg);
    return `${radice ? path.resolve(radice) : tagRuntimePrivato}\0${cellId}`;
  };
  const launchLocks = {
    get: (cellId) => catenePerRadiceCella.get(chiaveCiclo(cellId)),
    set: (cellId, v) => catenePerRadiceCella.set(chiaveCiclo(cellId), v),
    delete: (cellId) => catenePerRadiceCella.delete(chiaveCiclo(cellId)),
  };
  // Timestamp (seam cfg.now) dell'ultimo lancio PER CELLA vl: base della
  // pausa minima fra due lanci della stessa cella.
  const vlLastLaunchAt = new Map();
  // Lancio CORRENTE per sessione — l'autorita' di lettura della diagnosi
  // terminale: { launchId, canale }. Popolato a ogni up() da chi possiede il
  // ciclo di vita, PRIMA dello spawn: vale per questo processo quando resta
  // almeno una traccia durevole (una delle DUE locazioni del registro); se
  // nessuna delle due e' scrivibile il lancio viene rifiutato, perche' dopo
  // un riavvio il registro rimasto indietro tornerebbe autorevole. Dopo un
  // riavvio la stessa verita' si ricostruisce dal registro su file
  // (launch-registry, due locazioni, vince la piu' recente): mai dall'ultimo
  // selettore leggibile, che puo' essere quello di un lancio precedente
  // rimasto li' per una pubblicazione fallita.
  const lanciCorrenti = new Map();
  // Connessioni di controllo tmux possedute dai lanci VIVI di questo processo
  // una per sessione di cella, aperta ALLA CREAZIONE
  // e tenuta fino al teardown. Chiave = sessione tmux della cella. Un down
  // senza canale in questa mappa non ha continuita' dimostrabile con il
  // server della creazione: identita' non verificabile, nessuna azione.
  const canaliControllo = new Map();
  // Sessioni il cui teardown e' finito in esito INDETERMINATO in QUESTO
  // processo e la cui persistenza del marker incerto non e' dimostrata
  // (scrittura fallita o root assente). E' la guardia che non dipende dal
  // marker appena mancato: finche' la sessione e' qui dentro, un nuovo up e'
  // rifiutato anche se il record su disco non porta il flag. Recovery durevole:
  // un down che si conclude pulito (o che trova il lancio gia' risolto fuori
  // banda, record assente) svuota la guardia; senza di cio' resta bloccante
  // per la vita del processo.
  const esitiIncerti = new Set();

  // UN SOLO writer del runtime per filesRoot. Il confronto del record per
  // sha256 al commit della riconciliazione non e' una compare-and-swap
  // atomica: il vincolo che lo rende sufficiente e' questo lock di scrittore
  // (lib/fleet/launch-writer-lock.js), preso alla prima mutazione e rilasciato
  // allo shutdown. Un secondo processo NC sulla stessa radice si ferma.
  let scrittoreToken = null;
  let disarmed = false;
  let shutdownRequested = false;
  let writerLockReleaseAttempted = false;
  let writerLockReleased = false;
  let writerLockReleaseFailed = false;
  let writerLockReleaseOutcome = null;
  let opsDrainExpired = false;
  const inFlightOps = new Set();
  const inFlightWaiters = new Set();
  const nowMono = typeof cfg.nowMono === 'function' ? cfg.nowMono : () => performance.now();
  const setTimer = typeof cfg.setTimer === 'function' ? cfg.setTimer : setTimeout;
  const clearTimer = typeof cfg.clearTimer === 'function' ? cfg.clearTimer : clearTimeout;
  const claimTracker = creaTracciatoreClaim({
    nowMono,
    setTimer,
    clearTimer,
  });
  // Process census registration: synchronous, right after the tracker is
  // created and BEFORE this runtime is exposed or can reach vl-roots and
  // the qualified Node runtime. The readState closure reads the live
  // runtime and tracker state whenever the census snapshots the process.
  // When the admission fence is closed the registration returns null and
  // the factory refuses: a new runtime may never produce or use V past the
  // fence, and no record is added.
  const censusToken = vlNodeCensus.registerProducer(() => {
    const c = claimTracker.snapshot();
    return {
      disarmed,
      inFlightOps: inFlightOps.size,
      canCleanupOwnedResources: !opsDrainExpired && claimTracker.canCleanupOwnedResources(),
      activeCount: c.activeCount,
      attestedActive: c.attestedActive,
      unattestedCount: c.unattestedCount,
      drainExpired: c.drainExpired,
    };
  });
  if (censusToken === null) {
    throw new Error('fleet runtime admission is closed by the process shutdown fence');
  }

  function disarmedError(phase = 'preflight') {
    return httpError(503, 'the fleet runtime is stopping, try again after restart', null, {
      phase, code: 'RUNTIME_DISARMED',
    });
  }

  function releaseWriterLockIfSettled() {
    if (!shutdownRequested || inFlightOps.size > 0 || !scrittoreToken) return false;
    writerLockReleaseAttempted = true;
    const radice = filesRootDi(cfg);
    if (!radice) {
      scrittoreToken = null;
      writerLockReleased = true;
      writerLockReleaseFailed = false;
      writerLockReleaseOutcome = 'released';
      return true;
    }
    const token = scrittoreToken;
    const res = launchWriterLock.rilasciaDettaglio(radice, token);
    writerLockReleaseOutcome = res && typeof res.outcome === 'string' ? res.outcome : 'error';
    if (res && res.ok === true) {
      scrittoreToken = null;
      writerLockReleased = true;
      writerLockReleaseFailed = false;
      return true;
    }
    if (writerLockReleaseOutcome !== 'unlink-failed') {
      scrittoreToken = null;
    }
    writerLockReleased = false;
    writerLockReleaseFailed = true;
    return false;
  }

  function finishInFlightOp(opToken) {
    inFlightOps.delete(opToken);
    if (inFlightOps.size === 0) {
      releaseWriterLockIfSettled();
      for (const wake of [...inFlightWaiters]) wake();
    }
  }
  function assicuraScrittore(fase) {
    const radice = filesRootDi(cfg);
    if (!radice) return;
    // Il possesso si RIVERIFICA a ogni mutazione: il token in memoria non
    // basta se il file su disco non e' piu' il nostro.
    if (scrittoreToken) {
      if (launchWriterLock.verifica(radice, scrittoreToken)) return;
      throw httpError(409,
        `il lock di scrittore dei lanci non e' piu' nostro (${fase} rifiutato)`,
        null, { phase: fase, code: 'STOP_UNKNOWN' });
    }
    const r = launchWriterLock.acquisisci(radice);
    if (!r.ok) {
      const pid = Number.isSafeInteger(r.pid) && r.pid > 0 ? r.pid : null;
      const scrittore = pid === null ? '' : ` pid ${pid}`;
      const writerLock = pid === null
        ? { codice: r.codice }
        : { codice: r.codice, pid };
      throw httpError(409,
        `un altro processo NC scrive i lanci su questa radice dei file (${r.codice}${scrittore}): ${fase} rifiutato`,
        { writerLock }, { phase: fase, code: 'STOP_UNKNOWN' });
    }
    scrittoreToken = r.token;
  }
  // Un commit di riconciliazione rimasto a meta' (journal sul disco) si
  // completa PRIMA di qualunque altra cosa; finche' non e' completato nessun
  // lancio puo' partire.
  function completaCommitPendente(cell, fase) {
    const radice = filesRootDi(cfg);
    if (!radice) return;
    const r = launchTarget.completaCommit(radice, cell.tmuxSession);
    if (r.stato === 'bloccato') {
      esitiIncerti.add(cell.tmuxSession);
      const diagnosi = testoMotivoQuarantena(r.motivo);
      throw httpError(409,
        `commit di riconciliazione incompleto per la cella ${cell.id} (${r.codice})${diagnosi ? `; ${diagnosi}` : ''}: nessun lancio finche' non e' completato`,
        r.motivo ? { riconciliazione: { codice: r.codice, motivoQuarantena: r.motivo } } : null,
        { phase: fase, code: 'STOP_UNKNOWN' });
    }
    if (r.stato === 'completato') esitiIncerti.delete(cell.tmuxSession);
  }
  const nowMs = () => (typeof cfg.now === 'function' ? cfg.now() : Date.now());

  // ---------------------------------------------------------------------------
  // Attestazione esplicita del portatore del token fleet su un record v1 NON
  // provabile (via attest del reconcile). Un record per richiesta, traccia
  // durevole PRE-mutazione, mai in blocco. La CAS della conferma lega l'atto
  // alla tupla {record, nodo, boot} riverificata al momento della conferma.
  // ---------------------------------------------------------------------------
  const AVVERTENZE_ATTEST = Object.freeze([
    'the same-named session absent on the current server and the expired lease do NOT prove the death of survivors on other servers, sessions or sockets',
    "the base's ENOENT is NOT physical proof: a qualified base may have been moved with the host still alive: hostAssente is YOUR assertion, the daemon does not verify it",
    "the act closes the file of THIS record, it does not touch or stop any host, and it does not prove any death",
  ]);
  const hasNodoSeam = typeof cfg.identitaNodoKernel === 'function';
  const identitaNodoOra = () => (hasNodoSeam
    ? cfg.identitaNodoKernel()
    : (typeof processIdentitySeam.identitaNodo === 'function'
      ? processIdentitySeam.identitaNodo({ platform: platformSeam })
      : vlHostStop.identitaNodoKernel()));
  const ownerNodoOra = () => {
    const o = typeof identityOwnerInstanceId === 'function' ? identityOwnerInstanceId() : identityOwnerInstanceId;
    return typeof o === 'string' && /^[a-f0-9]{32}$/.test(o) ? o : null;
  };
  // Base canonica della cella: 'assente' (ENOENT), 'presente', 'irrisolvibile'.
  // L'assenza NON e' una prova fisica: la base puo' essere stata spostata.
  function statoBaseCella(cell) {
    const owner = typeof identityOwnerInstanceId === 'function'
      ? identityOwnerInstanceId() : (identityOwnerInstanceId || 'local');
    let base = null;
    let root = null;
    try {
      base = vlCellBaseDir(home, owner, cell.id);
      root = radiceServer(home, owner, cell.id);
    } catch (_) { return { stato: 'irrisolvibile', pathCanoniche: [] }; }
    if (!base || !root) return { stato: 'irrisolvibile', pathCanoniche: [] };
    const pathCanoniche = [base, root];
    let st;
    try {
      st = fs.lstatSync(base);
    } catch (e) {
      return { stato: e && e.code === 'ENOENT' ? 'assente' : 'irrisolvibile', pathCanoniche };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return { stato: 'irrisolvibile', pathCanoniche };
    return { stato: 'presente', pathCanoniche };
  }
  // ---------------------------------------------------------------------------
  // CONFERMA PER IDENTITA' INCERTA DEL SERVER (archivia-identita-incerta).
  // Classe candidata UNICA: record leggibile e GIA' MATERIALIZZATO, morte del
  // supervisore PROVATA in modo ternario, lease none/expired, bloccato SOLO
  // dall'identita' del server (nessun PID, o PID senza nascita; mai un server
  // dimostrato o un socket sostituito). L'atto sostituisce quella sola
  // incertezza con la verifica dell'operatore; la sonda del listener e' un veto
  // separato e questa funzione resta un giudizio puro sul verdetto.
  // ---------------------------------------------------------------------------
  function classeIdentitaIncerta(letto, valutazione, record) {
    const rifiuta = (motivo, extra = {}) => ({ ok: false, motivo, ...extra });
    if (!letto || letto.stato !== 'presente' || !record) return rifiuta('RECORD');
    if (record.version === 2 && record.qualificato !== true) return rifiuta('RECORD_NOT_QUALIFIED');
    // A1 — il perimetro 2A si legge sui CAMPI: idoneo = PID ASSENTE o PID senza
    // nascita. Con la nascita il record nomina un listener qualificato e la
    // prova che manca e' di macchina; un pid su socket diverso non e' sondabile
    // qui e resta l'escalation all'owner.
    const pidNominato = Number.isSafeInteger(record.serverPid) && record.serverPid > 0;
    const nascitaNota = Number.isFinite(record.serverStarttime);
    if (pidNominato && nascitaNota) return rifiuta('SERVER_QUALIFIED', { server: 'qualified' });
    if (pidNominato && record.tmuxSocket !== sharedTmuxSocketPath()) {
      return rifiuta('SERVER_REPLACED', { server: 'replaced-unknown' });
    }
    // A2 — la prova va legata al RECORD: owner e namespace espliciti devono
    // coincidere con i locali, o l'assenza osservata qui non riguarda la
    // pratica. Il legacy senza quei campi resta ammesso: non c'e' nulla da
    // legare, ed e' il trattamento esplicito.
    if (record.version === 2) {
      const ownerLocale = ownerNodoOra();
      if (record.ownerInstanceId != null && record.ownerInstanceId !== ownerLocale) {
        return rifiuta('OWNER_MISMATCH', { owner: 'diverso' });
      }
      const nodoLocale = identitaNodoOra();
      const nsLocale = nodoLocale && nodoLocale.pidNamespaceInode != null
        ? String(nodoLocale.pidNamespaceInode) : null;
      // A2 — se il record NOMINA un namespace, un'identita' locale parziale non
      // basta: si rifiuta esplicitamente, mai un silenzio che valga come prova.
      if (record.pidNs != null) {
        if (nsLocale === null) return rifiuta('NAMESPACE_UNVERIFIABLE', { namespace: 'sconosciuto' });
        if (String(record.pidNs) !== nsLocale) {
          return rifiuta('NAMESPACE_MISMATCH', { namespace: 'diverso' });
        }
      }
    }
    if (valutazione.classificazione === 'never-materialized') return rifiuta('NOT_MATERIALIZED');
    if (valutazione.classificazione === 'legacy-unprovable') return rifiuta('LEGACY_UNPROVABLE');
    if (valutazione.blocchi.includes(BLOCCHI.SUPERVISOR_ALIVE)) return rifiuta('SUPERVISOR_ALIVE');
    if (record.family !== 'other' && record.family !== 'vl') return rifiuta('FAMILY_NOT_ATTESTABLE');
    if (valutazione.classificazione !== 'proven-dead') return rifiuta('CLASSIFICATION');
    if (valutazione.prova !== 'ternary' || valutazione.proofs.supervisor !== 'dead-by-identity') {
      return rifiuta('SUPERVISOR_NOT_PROVEN_DEAD');
    }
    // Ogni blocco che NON sia l'identita' del server e' un divieto pieno
    // (sessione, lease, budget, letture ignote) e viene prima: e' quello che
    // l'operatore deve vedere.
    const altri = valutazione.blocchi.filter((b) => b !== 'SERVER_UNKNOWN');
    if (altri.length) return rifiuta('BLOCKERS', { blocchi: altri });
    // 'unknown' = nessun server nominato; 'unqualified-alive' = PID senza
    // nascita. 'replaced-unknown', 'dead' e 'same' restano fuori: li' il record
    // nomina o qualifica un altro listener.
    if (valutazione.proofs.server !== 'unknown' && valutazione.proofs.server !== 'unqualified-alive') {
      return rifiuta('SERVER_NOT_UNCERTAIN', { server: valutazione.proofs.server });
    }
    if (valutazione.proofs.lease !== 'none' && valutazione.proofs.lease !== 'expired') {
      return rifiuta('LEASE', { lease: valutazione.proofs.lease });
    }
    return { ok: true };
  }
  // Host della stessa classe: per `other` non c'e' host da provare (not-vl);
  // per `vl` serve la prova di macchina POSITIVA nel contesto canonico — root
  // assente nella base qualificata, oppure host `none` — e MAI un host vivo.
  async function provaHostIdentitaIncerta(record, barrieraHostPassiva, opz = {}) {
    if (record.family === 'other') return { ok: true, host: 'not-vl' };
    const h = await barrieraHostPassiva(record, opz);
    if (!h || !h.ok) return { ok: false, motivo: 'HOST_BARRIER', host: h ? h.host : 'unresolvable' };
    if (h.host !== 'root-absent' && h.host !== 'none') return { ok: false, motivo: 'HOST_BARRIER', host: h.host };
    return { ok: true, host: h.host };
  }
  const AVVERTENZE_INCERTA = Object.freeze([
    'an absent session on the CURRENT listener proves nothing about the recorded server: the act replaces only the missing MACHINE identity of the server with YOUR verification on the owner',
    'check the owner for that session under ANY name: a renamed session does not answer to the recorded name, and the original ids mean nothing on another server',
    'the act quarantines THIS record: it stops and starts nothing, and the next up still runs its own preflight',
  ]);
  // Stato della lease di controllo, in un posto solo: enum chiuso, qualunque
  // lettura che non conclude e' `unreadable` (mai un default che autorizza).
  function statoLeaseCella(cell) {
    try {
      const st = leaseManager && typeof leaseManager.status === 'function'
        ? leaseManager.status(cell.id) : { state: 'none' };
      const stato = st && typeof st === 'object' ? st.state : null;
      if (stato === 'none' || stato === 'expired' || stato === 'grace' || stato === 'live') return stato;
    } catch (_) { /* sotto: unreadable */ }
    return 'unreadable';
  }
  // A6 — l'anteprima produce un token FIRMATO con scadenza, legato a cella,
  // launchId, sha256 del record, owner e boot: nessuno stato server per pratica,
  // la chiave e' del processo e il resto viaggia nel token. Scaduto, manomesso o
  // di un'altra pratica e' `PREVIEW_STALE`: si rifa' l'anteprima.
  const segretoAnteprima = crypto.randomBytes(32);
  const TTL_ANTEPRIMA_MS = 120000;
  function firmaAnteprima(p) {
    const corpo = Buffer.from(JSON.stringify(p)).toString('base64url');
    const sig = crypto.createHmac('sha256', segretoAnteprima).update(corpo).digest('hex');
    return `${corpo}.${sig}`;
  }
  function verificaAnteprima(token, atteso) {
    if (typeof token !== 'string' || token.length > 1024) return false;
    const [corpo, sig] = token.split('.');
    if (!corpo || !sig || !/^[0-9a-f]{64}$/.test(sig)) return false;
    const mia = crypto.createHmac('sha256', segretoAnteprima).update(corpo).digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(mia, 'hex'))) return false;
    let p = null;
    try { p = JSON.parse(Buffer.from(corpo, 'base64url').toString('utf8')); } catch (_) { return false; }
    // C3 — il TTL vive sul clock MONOTONO: un arretramento dell'ora di parete
    // non riapre un token scaduto. L'ora mostrata all'operatore viaggia separata.
    if (!p || typeof p !== 'object' || !Number.isFinite(p.e) || p.e <= cooldownNow()) return false;
    return p.c === atteso.cell && p.l === atteso.launchId && p.h === atteso.sha256
      && p.o === atteso.owner && p.b === atteso.bootId;
  }
  // Journal di commit pendente per la sessione, in SOLA LETTURA (l'anteprima
  // non completa mai niente: riferisce lo stato da risolvere). lstat: un link
  // pendente E' un artefatto presente. Solo ENOENT e' un'assenza provata; ogni
  // altro errore (EACCES, EIO) e' «non verificabile» e vale come pendente.
  function journalPendente(targetRoot, sessione) {
    try {
      fs.lstatSync(launchTarget.percorsoJournal(targetRoot, sessione));
      return true;
    } catch (e) {
      return !(e && e.code === 'ENOENT');
    }
  }

  // FASE 1 — anteprima: NESSUNA mutazione e nessuno stato server-side. Zero
  // scritture: niente writer lock, nessun completamento di commit pendenti.
  async function anteprimaAttestazione(cell, percorso, launchId) {
    const { targetRoot, fotografa, osservaOmonima, sondaVeto, barrieraHostPassiva, valuta } = percorso;
    const letto = launchTarget.leggi(targetRoot, cell.tmuxSession);
    const fuori = (extra = {}) => ({ ok: true, cell: cell.id, launchId, outcome: 'anteprima', ...extra });
    // Un commit pendente e' una pratica CORRENTE da risolvere, non «nulla da
    // fare»: l'anteprima lo riferisce e non conclude. Da qui in poi e' assente.
    if (journalPendente(targetRoot, cell.tmuxSession)) {
      return fuori({
        journalPendente: true, blocchi: ['COMMIT_PENDENTE'], classification: 'commit-pendente',
        ...(letto.stato === 'presente' && letto.record ? { currentLaunchId: letto.record.launchId } : {}),
      });
    }
    if (letto.stato === 'assente') return fuori({ outcome: 'not-needed', classification: 'none' });
    if (letto.stato !== 'presente' || !letto.record) {
      return fuori({ classification: 'unreadable', blockers: ['RECORD_UNREADABLE'] });
    }
    const record = letto.record;
    if (record.launchId !== launchId) return fuori({ outcome: 'launch-mismatch', currentLaunchId: record.launchId });
    const foto = fotografa(letto);
    const valutazione = await valuta(letto);
    const omonima = await osservaOmonima(record);
    const base = statoBaseCella(cell);
    const nodo = identitaNodoOra();
    let contesto = 'n/d';
    if (base.stato === 'presente') {
      let ctx = null;
      try { ctx = leggiContesto(base.pathCanoniche[0]); } catch (_) { ctx = null; }
      contesto = ctx && !ctx.errore
        ? (ctx.launchId === record.launchId ? 'del-lancio' : 'straniero')
        : 'illeggibile';
    }
    let supervisore = 'nessun-pid';
    if (Number.isSafeInteger(record.panePid) && record.panePid > 0) {
      let id = null;
      try { id = await identitaProcSeam(record.panePid); } catch (_) { id = null; }
      const esito = id && typeof id === 'object' ? id.esito : null;
      supervisore = esito === 'assente' ? 'assente' : esito === 'presente' ? 'presente' : 'indeterminata';
    }
    // Lease letta direttamente: per un v1 non provabile il valutatore si ferma
    // prima delle letture, l'anteprima no.
    const lease = statoLeaseCella(cell);
    // Idoneita' per identita' incerta (additiva, il legacy resta): la stessa
    // funzione di giudizio della conferma; la sonda del listener qui e' solo
    // evidenza, e per un record non idoneo i motivi sono codici chiusi.
    const idoneo = classeIdentitaIncerta(letto, valutazione, record);
    if (idoneo.ok && !foto) { idoneo.ok = false; idoneo.motivo = 'RECORD_UNREADABLE'; }
    // Flag S2b spento sul nodo: la variante non si propone, e l'anteprima dice
    // perche'.
    if (idoneo.ok && cfg.reconcileServerUncertainAttest === false) {
      idoneo.ok = false; idoneo.motivo = 'NOT_ENABLED';
    }
    let hostIncertain = { ok: true, host: 'not-vl' };
    let veto = null;
    if (idoneo.ok) {
      hostIncertain = await provaHostIdentitaIncerta(record, barrieraHostPassiva, { crea: false });
      if (!hostIncertain.ok) { idoneo.ok = false; idoneo.motivo = hostIncertain.motivo; idoneo.host = hostIncertain.host; }
      veto = await sondaVeto(record);
      if (veto.esito !== 'assente') { idoneo.ok = false; idoneo.motivo = veto.esito === 'presente' ? 'SESSION_PRESENT' : 'SESSION_UNKNOWN'; }
    }
    return fuori({
      classification: valutazione.classificazione,
      recordSha256: foto ? foto.sha256 : null,
      // C3 — il token si emette SOLO per un'anteprima idonea: una foto
      // ricevuta con condizioni diverse non si ricicla. Scadenza monotona.
      previewToken: foto && idoneo.ok ? firmaAnteprima({
        c: cell.id, l: launchId, h: foto.sha256,
        o: ownerNodoOra(), b: nodo && typeof nodo.bootId === 'string' ? nodo.bootId : null,
        e: cooldownNow() + TTL_ANTEPRIMA_MS,
      }) : null,
      family: record.family,
      ownerInstanceId: ownerNodoOra(),
      bootId: nodo && typeof nodo.bootId === 'string' ? nodo.bootId : null,
      pidNs: nodo && nodo.pidNamespaceInode != null ? String(nodo.pidNamespaceInode) : null,
      base,
      evidenze: {
        canaleVivo: valutazione.classificazione === 'live',
        lancioInCorso: valutazione.classificazione === 'busy',
        omonima: omonima ? omonima.sessione : null,
        lease,
        supervisore,
        contesto,
      },
      atteso: { hostAssente: record.family === 'other' ? false : base.stato === 'assente' },
      avvertenza: AVVERTENZE_ATTEST,
      // Aggiuntivo: la variante chiusa dell'atto, o null, con i motivi del
      // rifiuto. Nessun path e nessun testo del record: solo enum e la sonda.
      eligibleAttestation: idoneo.ok
        ? {
          variante: 'archivia-identita-incerta',
          version: record.version,
          phase: record.phase || null,
          family: record.family,
          sessione: cell.tmuxSession,
          ora: new Date(nowMs()).toISOString(),
          atteso: { hostAssente: record.family !== 'other' },
          evidenze: {
            server: {
              // Cosa il record NOMINA, e cosa prova: un PID senza nascita
              // non dimostra nessun listener.
              pidNominato: Number.isSafeInteger(record.serverPid) && record.serverPid > 0,
              nascita: Number.isFinite(record.serverStarttime) ? 'nota' : 'assente',
              prova: valutazione.proofs.server,
            },
            supervisore: valutazione.proofs.supervisor,
            lease,
            host: hostIncertain.host,
            // 'assente' qui e' l'assenza di veto su QUESTO listener, non la
            // morte del server originario.
            sonda: { esito: veto ? veto.esito : 'ignota', oggetto: veto ? veto.oggetto : null },
            idOriginali: valutazione.proofs.sessionIdOriginale || null,
          },
          avvertenza: AVVERTENZE_INCERTA,
        }
        : null,
      ...(idoneo.ok ? {} : { motiviRifiuto: [idoneo.motivo, ...(idoneo.blocchi || [])] }),
    });
  }

  // Coda COMUNE alle due conferme: intent durevole, barriera della traccia,
  // claim esatta e commit riusato. L'ordine delle guardie resta nei chiamanti;
  // qui c'e' solo cio' che e' identico. Nessun derivato del token nell'atto, e
  // ogni esito incerto viene segnato: `errore` e' pronto da restituire.
  async function intentECommit(opz) {
    const { cell, targetRoot, launchId, letto, foto, conferma, owner, nodo, decisione, supervisore,
      schema, nomeAtto, etichetta, conClassificazione, base, budgetFinito, segnaIncertoDelLancio,
      riconciliaLancioAttestato } = opz;
    const atto = {
      v: 1, schema, atto: nomeAtto, esito: 'intent', cell: cell.id, sessione: cell.tmuxSession,
      launchId, recordSha256: foto.sha256, ownerInstanceId: owner, bootId: nodo.bootId,
      pidNs: String(nodo.pidNamespaceInode), autorita: 'fleet-bearer',
      attestatoreDichiarato: typeof conferma.attestatoreDichiarato === 'string'
        ? conferma.attestatoreDichiarato : null,
      decisione, supervisore, motivo: conferma.motivo,
    };
    const traccia = launchTarget.scriviAttoOperatore(targetRoot, cell.tmuxSession, launchId, atto, { ora: nowMs() });
    if (!traccia.ok) {
      // La traccia e' la barriera: senza di lei nessuna mutazione del record.
      const conflitto = traccia.codice === 'atto-conflitto' || traccia.codice === 'atto-non-qualificato';
      throw httpError(409,
        `${etichetta} archiving refused for cell ${cell.id}: act trace not publishable (${traccia.codice})`,
        {
          outcome: 'blocked', code: conflitto ? 'ATTO_CONFLITTO' : 'ATTO_SCRITTURA',
          esitoTraccia: traccia.codice,
          ...(traccia.motivo ? { motivoQuarantena: traccia.motivo } : {}),
        });
    }
    let riconciliato;
    try {
      riconciliato = await riconciliaLancioAttestato(letto, foto, decisione);
    } catch (e) {
      segnaIncertoDelLancio(launchId);
      if (!e || typeof e.status !== 'number') throw e;
      return {
        traccia,
        errore: {
          ...conClassificazione, outcome: budgetFinito() ? 'budget' : 'blocked',
          blockers: e.fleetCode ? [e.fleetCode] : base.blockers,
          ...(e.data && e.data.outcome ? { host: e.data.outcome } : {}),
        },
      };
    }
    if (riconciliato.outcome !== 'reconciled') {
      segnaIncertoDelLancio(launchId);
      return {
        traccia,
        errore: riconciliato.codice === 'BUDGET'
          ? { ...conClassificazione, outcome: 'budget', blockers: ['BUDGET'] }
          : {
            ...conClassificazione, outcome: 'blocked', code: riconciliato.codice,
            ...(riconciliato.host ? { host: riconciliato.host } : {}),
            ...(riconciliato.dettaglio ? { detail: riconciliato.dettaglio } : {}),
            ...(riconciliato.incompleto === true ? { incompleto: true } : {}),
          },
      };
    }
    return { traccia, riconciliato };
  }

  // FASE 2 — conferma: CAS sulla tupla {record, nodo, boot} con TUTTO
  // riverificato adesso, traccia durevole PRE-mutazione, poi claim esatta e
  // commit riusato. Ogni rifiuto e' senza mutazione (enum chiuso).
  async function confermaAttestazione(cell, percorso, launchId, conferma) {
    const {
      targetRoot, budgetFinito, segnaIncertoDelLancio, valuta, fotografa, osservaOmonima, riconciliaLancioAttestato,
    } = percorso;
    assicuraScrittore('reconcile');
    completaCommitPendente(cell, 'reconcile');
    const letto = launchTarget.leggi(targetRoot, cell.tmuxSession);
    const base = { ok: true, cell: cell.id, launchId, blockers: [] };
    if (letto.stato === 'assente') {
      // Nessuna pratica corrente: idempotente, e NON attribuisce il merito
      // dell'archiviazione a questo atto.
      return { ...base, outcome: 'not-needed', classification: 'none' };
    }
    if (letto.stato !== 'presente' || !letto.record) {
      return { ...base, outcome: 'blocked', classification: 'unreadable', blockers: ['RECORD_UNREADABLE'] };
    }
    const record = letto.record;
    if (record.launchId !== launchId) {
      return { ...base, outcome: 'launch-mismatch', currentLaunchId: record.launchId };
    }
    const foto = fotografa(letto);
    if (!foto) return { ...base, outcome: 'blocked', classification: 'unreadable', blockers: ['RECORD_CHANGED'] };
    // CAS 1: il record e' ancora QUELLO (byte riletti adesso).
    if (conferma.recordSha256 !== foto.sha256) return { ...base, outcome: 'blocked', code: 'RECORD_CHANGED' };
    // CAS 2-3: nodo e owner riverificati adesso. Identita' mancante o
    // malformata e' rifiuto: mai un default che faccia coincidere due ignoti.
    const nodo = identitaNodoOra();
    if (!nodo || !RE_UUID_NODO.test(String(nodo.bootId || ''))) {
      return { ...base, outcome: 'blocked', code: 'IDENTITA-NODO' };
    }
    if (conferma.bootId !== nodo.bootId) return { ...base, outcome: 'blocked', code: 'BOOT-CAMBIATO' };
    const owner = ownerNodoOra();
    if (owner === null || conferma.ownerInstanceId !== owner) {
      return { ...base, outcome: 'blocked', code: 'OWNER-DIVERSO' };
    }
    // Idoneita': SOLO v1 incompleto. Canale vivo e lancio in corso rifiutano.
    const valutazione = await valuta(letto);
    const conClassificazione = { ...base, classification: valutazione.classificazione };
    if (valutazione.classificazione === 'live') {
      return { ...conClassificazione, outcome: 'not-needed' };
    }
    if (valutazione.classificazione === 'busy') {
      return { ...conClassificazione, outcome: 'busy', blockers: ['BUSY'] };
    }
    if (valutazione.classificazione !== 'legacy-unprovable') {
      return { ...conClassificazione, outcome: 'not-eligible' };
    }
    // Omonima assente sul server corrente (fail closed sull'ignoto).
    const omonima = await osservaOmonima(record);
    if (omonima.blocchi.includes('SESSION_PRESENT')) return { ...conClassificazione, outcome: 'blocked', code: 'SESSION_PRESENT' };
    if (omonima.blocchi.includes('BUDGET') || budgetFinito()) {
      segnaIncertoDelLancio(launchId);
      return { ...conClassificazione, outcome: 'budget', blockers: ['BUDGET'] };
    }
    if (omonima.sessione !== 'absent') return { ...conClassificazione, outcome: 'blocked', code: 'SESSION_UNKNOWN' };
    // Supervisore: un v1 incompleto con panePid SENZA nascita; un PID vivo
    // che combacia col record non si ignora nemmeno senza nascita qualificata.
    let supervisore = 'nessun-pid';
    if (Number.isSafeInteger(record.panePid) && record.panePid > 0) {
      if (Number.isFinite(record.paneStarttime)) return { ...conClassificazione, outcome: 'not-eligible' };
      let id = null;
      try { id = await identitaProcSeam(record.panePid); } catch (_) { id = null; }
      const esito = id && typeof id === 'object' ? id.esito : null;
      if (esito !== 'assente') return { ...conClassificazione, outcome: 'blocked', code: 'SUPERVISOR_ALIVE' };
      supervisore = 'assente';
    }
    // Lease di controllo: solo none o expired.
    const lease = statoLeaseCella(cell);
    if (lease !== 'none' && lease !== 'expired') {
      return {
        ...conClassificazione, outcome: 'blocked',
        code: lease === 'live' || lease === 'grace' ? 'LEASE_BLOCKS' : 'LEASE_UNREADABLE',
      };
    }
    // Perimetro family + base: 'vl' mai; null richiede base canonica ASSENTE
    // (una base presente e' storia che il daemon non sa qualificare e la
    // scelta di canale non autorizza a crederle contro); 'other' dichiara da
    // se' di non essere VL.
    const statoBase = statoBaseCella(cell);
    if (record.family === 'vl') return { ...conClassificazione, outcome: 'not-eligible' };
    if (record.family !== 'other') {
      if (statoBase.stato === 'presente') {
        return { ...conClassificazione, outcome: 'blocked', code: 'HOST_BARRIER', host: 'base-presente' };
      }
      if (statoBase.stato !== 'assente') {
        return { ...conClassificazione, outcome: 'blocked', code: 'HOST_BARRIER', host: 'unresolvable' };
      }
    }
    const hostAssenteAtteso = record.family !== 'other';
    if (conferma.hostAssente !== hostAssenteAtteso) {
      return { ...conClassificazione, outcome: 'blocked', code: 'CONFERMA-NON-COERENTE' };
    }
    if (budgetFinito()) {
      segnaIncertoDelLancio(launchId);
      return { ...conClassificazione, outcome: 'budget', blockers: ['BUDGET'] };
    }
    const intento = await intentECommit({
      cell, targetRoot, launchId, letto, foto, conferma, owner, nodo,
      decisione: {
        family: record.family === undefined ? null : record.family,
        hostAssente: conferma.hostAssente,
        host: record.family === 'other' ? 'not-vl' : 'attest-assente',
      },
      supervisore, schema: 'operator-attest-legacy', nomeAtto: 'archivia-legacy',
      etichetta: 'attested', conClassificazione, base, budgetFinito, segnaIncertoDelLancio,
      riconciliaLancioAttestato,
    });
    if (intento.errore) return intento.errore;
    const { riconciliato } = intento;
    if (leaseManager && typeof leaseManager.revokeControl === 'function') {
      try { leaseManager.revokeControl(cell.id); } catch (_) {}
    }
    cache = { ...cache, at: 0 };
    return {
      ...base, outcome: 'reconciled', prova: 'operator-attest', provenDead: false,
      host: riconciliato.host, backup: true,
    };
  }

  // FASE 2 (identita' incerta) — stesso lock, stessa traccia durevole
  // pre-mutazione e stesso commit CAS del reconcile: cambiano SOLO il giudizio
  // di idoneita' e la sonda del listener, ripetuta di fresco vicino agli
  // effetti. Il lock serializza NexusCrew, non le modifiche tmux esterne: il
  // preflight di un up successivo resta l'ultima rete.
  async function confermaAttestazioneIdentitaIncerta(cell, percorso, launchId, conferma) {
    const {
      targetRoot, budgetFinito, segnaIncertoDelLancio, valuta, fotografa, inalterato,
      barrieraHostPassiva, sondaVeto, riconciliaLancioAttestato,
    } = percorso;
    assicuraScrittore('reconcile');
    // A3 — prima launchId, foto/hash, nodo/owner e idoneita', poi il journal:
    // uno di un'ALTRA pratica e' rifiuto senza effetti, e il recupero di uno
    // della STESSA pratica non si attribuisce all'atto.
    const letto = launchTarget.leggi(targetRoot, cell.tmuxSession);
    const base = { ok: true, cell: cell.id, launchId, blockers: [] };
    if (letto.stato === 'assente') {
      return { ...base, outcome: 'not-needed', classification: 'none' };
    }
    if (letto.stato !== 'presente' || !letto.record) {
      return { ...base, outcome: 'blocked', classification: 'unreadable', blockers: ['RECORD_UNREADABLE'] };
    }
    const record = letto.record;
    if (record.launchId !== launchId) {
      return { ...base, outcome: 'launch-mismatch', currentLaunchId: record.launchId };
    }
    const foto = fotografa(letto);
    if (!foto) return { ...base, outcome: 'blocked', classification: 'unreadable', blockers: ['RECORD_CHANGED'] };
    if (conferma.recordSha256 !== foto.sha256) return { ...base, outcome: 'blocked', code: 'RECORD_CHANGED' };
    const nodo = identitaNodoOra();
    if (!nodo || !RE_UUID_NODO.test(String(nodo.bootId || ''))) {
      return { ...base, outcome: 'blocked', code: 'IDENTITA-NODO' };
    }
    if (conferma.bootId !== nodo.bootId) return { ...base, outcome: 'blocked', code: 'BOOT-CAMBIATO' };
    const owner = ownerNodoOra();
    if (owner === null || conferma.ownerInstanceId !== owner) {
      return { ...base, outcome: 'blocked', code: 'OWNER-DIVERSO' };
    }
    // C1 — ogni journal pendente è un blocco per S2b, anche quello della
    // STESSA pratica: il recupero di un commit già avviato resta al percorso
    // ordinario, e l'atto attestato non se ne attribuisce il merito.
    if (journalPendente(targetRoot, cell.tmuxSession)) {
      return { ...base, outcome: 'blocked', code: 'COMMIT_PENDENTE' };
    }
    // Idoneita' riverificata ADESSO, sotto lo stesso lock del ciclo di vita.
    const valutazione = await valuta(letto);
    const conClassificazione = { ...base, classification: valutazione.classificazione };
    if (valutazione.classificazione === 'live') return { ...conClassificazione, outcome: 'not-needed' };
    if (valutazione.classificazione === 'busy') {
      return { ...conClassificazione, outcome: 'busy', blockers: ['BUSY'] };
    }
    const idoneo = classeIdentitaIncerta(letto, valutazione, record);
    if (!idoneo.ok) {
      const motivo = idoneo.motivo === 'BLOCKERS' && idoneo.blocchi && idoneo.blocchi.length
        ? idoneo.blocchi[0] : idoneo.motivo;
      return {
        ...conClassificazione, outcome: 'not-eligible', code: motivo,
        ...(idoneo.blocchi ? { blockers: idoneo.blocchi } : {}),
        ...(idoneo.server ? { server: idoneo.server } : {}),
        ...(idoneo.lease ? { lease: idoneo.lease } : {}),
      };
    }
    // A6 — idonea non basta: senza il token dell'anteprima (firma, scadenza
    // monotona, cella, launchId, hash, owner, boot) non si conferma niente.
    // Una pratica non idonea non riceve token, e si ferma sopra col motivo.
    if (!verificaAnteprima(conferma.previewToken, {
      cell: cell.id, launchId, sha256: foto.sha256, owner, bootId: nodo.bootId,
    })) {
      return { ...base, outcome: 'blocked', code: 'PREVIEW_STALE' };
    }
    const host = await provaHostIdentitaIncerta(record, barrieraHostPassiva);
    if (!host.ok) return { ...conClassificazione, outcome: 'blocked', code: host.motivo, host: host.host };
    // `hostAssente` conserva la semantica legacy: false per `other`, true
    // altrimenti. Nessuna stringa o elenco di blocchi del client autorizza
    // l'azione.
    const hostAssenteAtteso = record.family !== 'other';
    if (conferma.hostAssente !== hostAssenteAtteso) {
      return { ...conClassificazione, outcome: 'blocked', code: 'CONFERMA-NON-COERENTE' };
    }
    if (budgetFinito()) {
      segnaIncertoDelLancio(launchId);
      return { ...conClassificazione, outcome: 'budget', blockers: ['BUDGET'] };
    }
    // SONDA VETO, il piu' vicino possibile agli effetti: nome esatto e id
    // originali sul listener corrente, pid asserto su ogni connessione.
    const veto = await sondaVeto(record);
    if (veto.esito === 'presente') {
      return {
        ...conClassificazione, outcome: 'blocked', code: 'SESSION_PRESENT',
        ...(veto.oggetto ? { oggetto: veto.oggetto } : {}),
      };
    }
    if (veto.esito !== 'assente') {
      return { ...conClassificazione, outcome: 'blocked', code: 'SESSION_UNKNOWN' };
    }
    if (budgetFinito()) {
      segnaIncertoDelLancio(launchId);
      return { ...conClassificazione, outcome: 'budget', blockers: ['BUDGET'] };
    }
    // A4 — il valutatore ha letto la lease PRIMA delle attese host e tmux: si
    // rilegge adesso, prima dell'intent, con lo stesso criterio.
    const leaseOra = statoLeaseCella(cell);
    if (leaseOra !== 'none' && leaseOra !== 'expired') {
      return {
        ...conClassificazione, outcome: 'blocked',
        code: leaseOra === 'live' || leaseOra === 'grace' ? 'LEASE_BLOCKS' : 'LEASE_UNREADABLE',
      };
    }
    // La foto vale ancora dopo le letture: se il record e' cambiato non si scrive.
    if (!inalterato(foto)) return { ...conClassificazione, outcome: 'blocked', code: 'RECORD_CHANGED' };
    // Variante distinta dall'atto legacy per schema e azione; il perimetro
    // dell'asserzione (quale incertezza l'operatore sostituisce) sta in
    // `decisione`, e la prova dell'operatore e' l'hash della traccia.
    const intento = await intentECommit({
      cell, targetRoot, launchId, letto, foto, conferma, owner, nodo,
      decisione: {
        family: record.family,
        host: host.host,
        server: valutazione.proofs.server,
        sonda: veto.esito,
        lease: valutazione.proofs.lease,
      },
      supervisore: 'dead-by-identity', schema: 'operator-attest-identity-uncertain',
      nomeAtto: 'archivia-identita-incerta', etichetta: 'identity-uncertain',
      conClassificazione, base, budgetFinito, segnaIncertoDelLancio, riconciliaLancioAttestato,
    });
    if (intento.errore) return intento.errore;
    const { traccia, riconciliato } = intento;
    const provaOperatore = crypto.createHash('sha256').update(traccia.bytes).digest('hex');
    if (leaseManager && typeof leaseManager.revokeControl === 'function') {
      try { leaseManager.revokeControl(cell.id); } catch (_) {}
    }
    cache = { ...cache, at: 0 };
    return {
      ...base, outcome: 'reconciled', prova: 'operator-attest-identita-incerta',
      provenDead: false, host: riconciliato.host, backup: true,
      provaOperatore, attoTs: traccia.ts,
    };
  }

  // Il clock del cooldown e' MONOTONO, mai l'orologio di parete: un balzo
  // dell'ora (NTP, correzione manuale) non puo' accorciare la pausa minima
  // fra due lanci della stessa cella, e non puo' nemmeno allungarla. Il
  // default e' il clock monotono del processo; il seam `cfg.monotonicNow`
  // serve ai test, che cosi' non dormono mai.
  const cooldownNow = () => (typeof cfg.monotonicNow === 'function'
    ? cfg.monotonicNow()
    : Number(process.hrtime.bigint() / 1000000n));

  function reloadDefs() {
    const d = loadDefinitions(defsPath);
    if (d) cache = { ...cache, at: 0, defs: d };
    return cache.defs; // mai null: boot non-null e reload mantiene l'ultimo valido
  }

  // Lettura STRETTA del catalogo per il lease child: non e' definitions()/
  // cachedDefs(), la cui finestra di TTL conserva l'ultimo documento valido —
  // giusta per le viste di sola lettura, ma non attesta che il catalogo
  // CORRENTE sia leggibile e valido. Qui ogni chiamata rilegge defsPath col
  // loader validante: null (assente/illeggibile/non valido) e' un errore
  // tipizzato, mai un catalogo di comodo o l'ultimo buono.
  function leaseCellCatalog() {
    return leaseCellSnapshot(loadDefinitions(defsPath));
  }

  // La fotografia definitions per le VITE di sola lettura (definitions,
  // credentialStatus): una sola lettura+parse per finestra di TTL, la stessa
  // finestra di cellStatus ma con contatore proprio, per non toccare il
  // fresco di sessions. Le mutazioni dell'interfaccia restano immediate:
  // passano da commitDefs, che aggiorna la fotografia in cache.
  let defsAt = 0;
  function cachedDefs() {
    if (Date.now() - defsAt > STATUS_TTL_MS) {
      reloadDefs();
      defsAt = Date.now();
    }
    return cache.defs;
  }

  // Commit del defs mutato dal facade CRUD (builtin.js mutate()). invalida anche
  // la TTL dello status, esattamente come faceva builtin.js prima dell'estrazione.
  function commitDefs(defs) {
    cache = { ...cache, at: 0, defs };
    return defs;
  }

  async function refreshSessions() {
    const r = await tmuxExec(tmuxBin, ['list-sessions', '-F', '#{session_name}\t#{session_windows}'], { env: minimalEnv() });
    if (r.err) {
      // nessun server / nessuna sessione. L'insieme vuoto e' CONCLUSIVO solo
      // quando tmux lo dice ("no server running" / "no sessions"): ogni altro
      // errore e' una lettura non conclusiva, che non prova la chiusura di
      // nessun lancio.
      const vuoto = new Set();
      // Solo l'assenza ESPLICITA di tmux, con uscita 1 non interrotta: un
      // permesso negato, un timeout o una lettura interrotta non sono una
      // chiusura, nemmeno se il messaggio nomina «error connecting to».
      const testo = String(r.stderr || '');
      vuoto.conclusivo = r.code === 1 && !(r.err && r.err.killed === true)
        && (/no server running|no sessions/i.test(testo)
          || /error connecting to .*\(No such file or directory\)/i.test(testo));
      return vuoto;
    }
    const set = new Set();
    // Uscita 0: la lettura e' riuscita. Con stdout VUOTO l'elenco vuoto e'
    // il verdetto POSITIVO di esitoElencoVuoto (exit 0, stdout e stderr
    // esattamente vuoti) — un fatto distinto dal predicato degli errori del
    // ramo sopra, che resta l'unica via per dichiarare vuoto un ERRORE.
    set.conclusivo = String(r.stdout || '').trim() === '' ? esitoElencoVuoto(r) : true;
    for (const line of r.stdout.split('\n')) {
      const [rawName, rawWindows] = line.split('\t');
      const n = String(rawName || '').trim();
      const windows = rawWindows === undefined ? 1 : Number(rawWindows);
      if (n && Number.isFinite(windows) && windows > 0) set.add(n);
    }
    return set;
  }

  // La VISTA delle sessioni attive aggiunge a list-sessions le sessioni
  // POSSEDUTE da questa istanza. Le celle lanciate qui vivono sul server
  // condiviso, che il listing di default vede gia' da solo; l'unione coi
  // canali posseduti resta come CINTURA (una sessione appena creata ma non
  // ancora elencata, un listing rifiutato). La prova posseduta e' il canale
  // di controllo: il client e' attaccato alla sessione e uscirebbe con lei,
  // quindi un canale VIVO e' la sessione viva — nessun client nuovo per
  // «rivederla». Solo per la visibilita' (status): il gate anti-duplicato
  // del preflight resta sulla fonte list-sessions, il contratto «un up
  // successivo rilancia» non cambia.
  async function refreshSessionsVisibili() {
    const set = await refreshSessions();
    for (const [sessionePosseduta, canale] of canaliControllo) {
      if (canale && !canale.morto()) set.add(sessionePosseduta);
    }
    return set;
  }

  // La directory cella e il trasporto MCP dipendono soltanto da definizioni e
  // tmux. Tenerla separata dai cataloghi modello evita che un binario esterno
  // lento trasformi `/api/cells` in un falso guasto della flotta.
  // `includeCwd` di default NEGATO. La cwd reale e' un path assoluto della
  // macchina, e questa vista alimenta anche `GET /fleet/status`, che e' nella
  // allowlist federata con inoltro trasparente: senza questo default, la
  // directory di ogni cella uscirebbe verso ogni peer. Serve a un consumatore
  // solo — il ponte Live, che la chiede esplicitamente e in-processo — quindi
  // e' lui a doverla chiedere, non tutti gli altri a doversene ricordare.
  // Il backup vieta gia' le cwd assolute per la stessa ragione: sono specifiche
  // del dispositivo.
  // ── Osservatore diagnostico del terminale della consegna ─────────────────
  //
  // READ-ONLY e abortibile, per il lancio appena creato. Parte DOPO che `up`
  // ha risposto (la risposta non dipende mai da lui), fuori dal lock per cella,
  // in-process. Poll bounded con lo stesso compositore di cellStatus; si ferma
  // al primo terminale PERSISTITO dal proprietario, al tetto monotono ancorato
  // al lancio, o a qualunque cambio di lancio / generazione / abort. Un solo
  // evento terminale per ciclo osservato; mai ricreato da una GET o dal
  // riavvio del demone; nessun evento per poll. Il tetto consumato = nessun
  // evento (lo stato derivato resta leggibile dal record).
  const PROMPT_OBSERVER_POLL_MS = 500;
  const PROMPT_OBSERVER_DEDUP_MAX = 8;
  const osservatori = new Map();        // cellId -> controller del ciclo corrente
  // Epoca di chiusura del runtime: shutdown la avanza; un lancio che l'ha
  // catturata all'inizio non registra ne' avvia piu' osservatori dopo di lei
  // (copre anche il controller non ancora registrato e le callback gia'
  // schedulate).
  let epocaRuntime = 0;
  const terminaliEmessi = new Map();    // cellId -> chiavi (cella|lancio|generazione), bounded

  function abortaOsservatore(cellId) {
    const ctrl = osservatori.get(cellId);
    if (!ctrl) return;
    ctrl.abortato = true;
    osservatori.delete(cellId);
    if (ctrl.timer) { clearTimeout(ctrl.timer); ctrl.timer = null; }
    if (ctrl.sveglia) { const r = ctrl.sveglia; ctrl.sveglia = null; r(); }
  }

  function abortaTuttiGliOsservatori() {
    for (const cellId of [...osservatori.keys()]) abortaOsservatore(cellId);
  }

  function creaOsservatore({ cellId, sessione, ancora, tettoMs, epoca }) {
    if (epoca !== epocaRuntime) return null;   // shutdown intervenuto durante il lancio
    abortaOsservatore(cellId);            // un solo ciclo per cella
    const ctrl = {
      cellId, sessione, ancora, tettoMs, epoca, abortato: false, avviato: false,
      timer: null, sveglia: null, generazione: null,
      launchId: (lanciCorrenti.get(sessione) || {}).launchId || null,
    };
    osservatori.set(cellId, ctrl);
    return ctrl;
  }

  function attendiOsservatore(ctrl, ms) {
    if (typeof cfg.sleepImpl === 'function') return Promise.resolve(cfg.sleepImpl(ms)).catch(() => {});
    return new Promise((resolve) => {
      ctrl.sveglia = resolve;
      ctrl.timer = setTimeout(() => { ctrl.timer = null; ctrl.sveglia = null; resolve(); }, ms);
      if (ctrl.timer && typeof ctrl.timer.unref === 'function') ctrl.timer.unref();
    });
  }

  function emettiTerminalePrompt(cellId, out) {
    const d = out.delivery;
    const chiave = `${cellId}|${d.launchId}|${d.generation}`;
    let visti = terminaliEmessi.get(cellId);
    if (!visti) { visti = []; terminaliEmessi.set(cellId, visti); }
    if (visti.includes(chiave)) return false;
    visti.push(chiave);
    while (visti.length > PROMPT_OBSERVER_DEDUP_MAX) visti.shift();
    const normale = d.state === 'submitted' || (d.state === 'skipped' && d.reason === 'vl-bootstrap-generation');
    let registrato = null;
    try {
      registrato = cfg.diagnostics.record(normale ? 'notice' : 'warn', 'fleet', 'PROMPT_DELIVERY_TERMINAL',
        'Prompt delivery reached a terminal state', {
          cell: cellId, state: d.state, ...(d.reason ? { reason: d.reason } : {}),
          launchId: d.launchId, generation: d.generation,
        });
    } catch (_) { registrato = null; }
    if (!registrato && typeof cfg.log === 'function') {
      // UN solo fallback al logger gia' disponibile: testo costante, nessun
      // metadato sensibile, nessun Error grezzo. Se anche il sink manca il
      // limite resta dichiarato e il canonico non viene toccato.
      try { cfg.log('nexuscrew fleet: prompt delivery event not recorded'); } catch (_) { /* limite dichiarato */ }
    }
    return true;
  }

  function avviaOsservatore(ctrl) {
    if (!ctrl) return;
    // Distaccato: la risposta di `up` non lo attende e non dipende da lui.
    setImmediate(() => {
      if (ctrl.abortato || ctrl.avviato || ctrl.epoca !== epocaRuntime) return;
      ctrl.avviato = true;
      osservaCicloPrompt(ctrl).catch(() => {}).finally(() => {
        if (osservatori.get(ctrl.cellId) === ctrl) osservatori.delete(ctrl.cellId);
      });
    });
  }

  async function osservaCicloPrompt(ctrl) {
    const scadenza = ctrl.ancora + ctrl.tettoMs;
    const maxPoll = Math.ceil(ctrl.tettoMs / PROMPT_OBSERVER_POLL_MS) + 2;
    for (let n = 0; n < maxPoll; n += 1) {
      if (ctrl.abortato || cooldownNow() >= scadenza) return;
      let out = null;
      try {
        out = await consegnaPromptCorrente({
          cellId: ctrl.cellId, sessione: ctrl.sessione, viva: true, chiusuraAttestata: false, ipotesi: true,
        });
      } catch (_) { out = null; }
      // Il residuo si ricontrolla DOPO l'await e prima di ogni effetto: una
      // lettura che attraversa il tetto non produce un evento fuori tempo.
      if (ctrl.abortato || ctrl.epoca !== epocaRuntime || cooldownNow() >= scadenza) return;
      const registro = lanciCorrenti.get(ctrl.sessione);
      if (!registro || registro.launchId !== ctrl.launchId) return;   // lancio sostituito: ciclo invalidato
      if (out && Number.isSafeInteger(out.generation)) {
        if (ctrl.generazione === null) ctrl.generazione = out.generation;
        else if (ctrl.generazione !== out.generation) return;          // cambio di generazione: ciclo invalidato
      }
      if (out && out.terminalPersisted === true && out.delivery
        && out.delivery.generation === ctrl.generazione) {
        emettiTerminalePrompt(ctrl.cellId, out);
        return;
      }
      await attendiOsservatore(ctrl, Math.max(1, Math.min(PROMPT_OBSERVER_POLL_MS, scadenza - cooldownNow())));
    }
  }

  // ── Stato corrente della consegna del prompt ─────────────────────────────
  //
  // SOLO letture: registro dei lanci (memoria del processo, poi file), UNA
  // consultazione breve del fence del proprietario sul lease autenticato e il
  // lettore 2b legato alla generazione che il proprietario ha attestato. Nessuna
  // scrittura, nessuna riconciliazione, nessun avvio di osservatore. La
  // generazione arriva dalla fotografia del PROPRIETARIO, mai dal file del
  // prompt, dal PID, dal pane o da `@nc_delivery`.
  //
  // `ipotesi` = applicabilita' ricavata dalla definizione corrente: serve solo
  // quando la fotografia non e' ottenibile, per dire «consegna possibile ma non
  // attestabile» (unknown) invece di tacere. Non sostituisce la richiesta
  // realmente ammessa nel lancio.
  // Ritorna null (campo omesso) oppure { delivery, terminalPersisted, mcp?,
  // launchId, generation } con `delivery` gia' composta.
  async function consegnaPromptCorrente({ cellId, sessione, viva, chiusuraAttestata, ipotesi }) {
    const root = filesRootDi(cfg);
    if (!root || typeof sessione !== 'string' || !sessione) return null;
    const registro = lanciCorrenti.get(sessione) || leggiLancioCorrente(root, sessione);
    if (!registro) {
      // Nessun lancio selezionato. Cella spenta: niente da descrivere. Cella
      // viva con consegna possibile: unknown senza identificatori inventati.
      // Senza registro e senza liveness conclusiva una consegna possibile resta
      // unknown: la sola assenza di un registro non e' una chiusura.
      if (!viva && chiusuraAttestata) return null;
      return ipotesi === true ? { ...composePromptDeliveryQualified({ applicable: null }), launchId: null, generation: null } : null;
    }
    const launchId = registro.launchId;
    if (!viva) {
      // Il campo descrive una consegna CORRENTE, non la storia: omesso solo
      // con la chiusura del lancio attestata (lettura tmux conclusiva).
      if (chiusuraAttestata) return null;
      return { ...composePromptDeliveryQualified({ applicable: null, launchId }), launchId, generation: null };
    }
    let generazione = null;
    let applicabile = null;
    let mcp = null;
    if (leaseManager && typeof leaseManager.readPromptSnapshot === 'function'
      && typeof leaseManager.status === 'function' && (leaseManager.status(cellId) || {}).state === 'live') {
      let foto = null;
      try { foto = await leaseManager.readPromptSnapshot(cellId); } catch (_) { foto = null; }
      // NESSUN await da qui alla composizione: la fotografia resta
      // linearizzabile. Si ricontrollano la connessione che ha risposto e il
      // lancio selezionato dal registro.
      const ancora = lanciCorrenti.get(sessione) || leggiLancioCorrente(root, sessione);
      if (foto && foto.ok === true && foto.launchId === launchId
        && ancora && ancora.launchId === launchId
        && leaseManager.promptSnapshotBinding(cellId, foto)) {
        generazione = foto.generation;
        applicabile = foto.applicable === true;
        mcp = foto.mcp || null;
      }
    }
    if (applicabile === null) {
      // Fotografia non ottenuta, lancio selezionato nel registro: l'UNICA
      // negativa qualificata e' il fatto immutabile del processo che ha
      // lanciato (la richiesta realmente ammessa, `applicabile === false`).
      // Ne' la definizione corrente (mutabile), ne' l'assenza del record (che
      // comprende un record illeggibile o mai scritto), ne' un errore di
      // accesso provano che il lancio non prevedesse una consegna: nel dubbio
      // unknown con il solo launchId. L'esistenza del record non e' autorita'
      // sulla generazione.
      if (registro.applicabile === false) return null;
      return { ...composePromptDeliveryQualified({ applicable: null, launchId }), launchId, generation: null };
    }
    if (applicabile === false) return null;
    const letto = generazione === null ? null
      : leggiEsitoPromptCorrente(root, sessione, { launchId, generation: generazione });
    const q = composePromptDeliveryQualified({
      applicable: true, launchId, generation: generazione, letto, persistito: esitoPromptEPersistito(letto),
    });
    return { ...q, launchId, generation: generazione, mcp };
  }

  // Applicabilita' ricavata dalla definizione corrente (ipotesi, vedi sopra).
  function ipotesiConsegnaDefinizione(defs, c) {
    const eng = findEngine(defs, c.engine);
    if (!eng || eng.promptMode !== 'send-keys' || !c.prompt) return false;
    return promptDeliveryApplicable({
      client: eng.managed && typeof eng.managed.client === 'string' ? eng.managed.client : '',
      submit: eng.submit, repromptOff: eng.restartReprompt === false,
    });
  }

  async function cellStatus({ includeCwd = false } = {}) {
    if (Date.now() - cache.at > STATUS_TTL_MS) {
      reloadDefs();                          // pick-up di edit esterne/file
      const sessions = await refreshSessionsVisibili();
      cache = { at: Date.now(), defs: cache.defs, sessions };
    }
    const sessions = cache.sessions;
    const cells = cache.defs.cells.map((c) => {
      const alive = sessions.has(c.tmuxSession);
      // Effective policy per cella: override remembered per-engine, altrimenti il
      // default dell'engine gestito. Esposta SOLO come policy effettiva (mai segreti).
      const engineDef = findEngine(cache.defs, c.engine);
      const engineDefault = engineDef && engineDef.managed ? engineDef.managed.permissionPolicy : '';
      const remembered = c.permissionPolicies
        && (c.permissionPolicies[c.engine] === 'standard' || c.permissionPolicies[c.engine] === 'unsafe')
        ? c.permissionPolicies[c.engine] : null;
      const effectivePolicy = ['pi', 'shell'].includes(engineDef?.managed?.client)
        ? 'standard'
        : (remembered || engineDefault || '');
      // panelUrl per-cella vince su quello precompilato dall'engine (es.
      // desktop.local), che a sua volta e' il default. Stessa forma di
      // engineDef gia' usata sopra per la permission policy: un valore
      // presente qui e' gia' passato da validPanelUrl a monte (parseEngine/
      // parseCell), quindi si copia, non si ri-valida.
      // La spunta del desktop grafico taglia qui il pannello del container
      // quando è esplicitamente OFF: il campo non esce dallo stato, quindi il
      // tasto e la sorgente Pannello spariscono da OGNI superficie senza un
      // if nel frontend. Solo la chiave esplicita comanda: qui non si
      // interroga mai docker (percorso caldo a polling).
      const panelUrl = aiDesktop.pubblicaPanelUrlCaldo(c.panelUrl || engineDef?.panelUrl || '');
      // Le celle vl portano con se' lo stato della richiesta di sessione nuova:
      // e' l'unico posto dove l'esito di un consumo si vede senza creare una
      // NUOVA richiesta (che sarebbe un'altra mutazione). Nomi e timestamp
      // del marcatore: nessun contenuto di sessione, mai.
      const isVl = isVlNewSessionSupported(engineDef);
      // Diagnosi terminale del LANCIO CORRENTE (record su file del
      // supervisore, per cella e per lancio): sopravvive alla scomparsa del
      // pane, quindi e' leggibile anche quando la sessione tmux non c'e' piu'.
      // La lettura e' LEGATA ALL'AUTORITA' DEL LANCIO (registro del runtime:
      // memoria del processo per i lanci di questa vita, file per i
      // precedenti): il selettore su disco da solo non basta, perche' una
      // pubblicazione fallita puo' aver lasciato la selezione del lancio
      // PRECEDENTE — l'esito, in quel caso, e' l'assenza esplicita, mai la
      // diagnosi vecchia spacciata per attuale, e nemmeno dopo un riavvio.
      // Solo enum + timestamp: nessun testo libero, nessun percorso. La UI
      // non deve mostrare «attivo sano» dove c'e' una ragione terminale del
      // lancio corrente.
      const terminale = (() => {
        const root = filesRootDi(cfg);
        if (!root) return null;
        const sessione = c.tmuxSession;
        if (typeof sessione !== 'string' || !sessione) return null;
        const lancio = lanciCorrenti.get(sessione) || leggiLancioCorrente(root, sessione);
        if (!lancio) return null;
        const d = leggiDiagnosiTerminaleCorrente(root, sessione, lancio);
        return d ? { reason: d.reason, ts: d.ts } : null;
      })();
      // Stato lease per cella, letto UNA volta, in DUE forme dallo stesso
      // dato: `lease` conserva la shape storica del wire (fonte assente o
      // rotta => 'unavailable', silenzio senza state => 'none'); la forma
      // QUALIFICATA vale per ncControl, dove solo uno stato ESPPLICITO e' una
      // lettura riuscita — una risposta null, un oggetto senza state o una
      // stringa vuota non sono un none attestato, sono una fonte muta.
      const letturaLease = (() => {
        if (!leaseManager || typeof leaseManager.status !== 'function') {
          return { lease: 'unavailable', qualificato: 'unavailable' };
        }
        try {
          const esito = leaseManager.status(c.id);
          const stato = (esito || {}).state;
          const valido = typeof stato === 'string' && stato ? stato : null;
          return { lease: valido || 'none', qualificato: valido || 'unavailable' };
        } catch (_) { return { lease: 'unavailable', qualificato: 'unavailable' }; }
      })();
      const leaseStato = letturaLease.qualificato;
      // Stato onesto della supervisione NC per QUESTA cella: distinto dalla
      // readiness di NODO (`supervision`) e dal grezzo `lease`. Fonte
      // assente, rotta o non corrente => 'unverifiable': mai un none
      // ricostruito, mai una promozione a sana/ferma. active/tmux restano
      // l'osservazione della sessione.
      const ncControl = (() => {
        // L'assenza della sessione si attesta SOLO con una lettura
        // conclusiva dell'elenco tmux: un listing rifiutato (permessi,
        // timeout) non prova che la sessione non ci sia, quindi una fonte
        // muta non promuove la cella a «non attiva».
        if (!alive) return sessions.conclusivo === true ? 'inactive' : 'unverifiable';
        if (leaseStato === 'unavailable') return 'unverifiable';
        // La readiness e' una FONTE richiesta, non un fatto assunto: senza
        // una readiness che dichiari booted, la lettura non e' attuale e non
        // qualifica nessuna attestazione. La supervision di NODO resta una
        // vista propria e dice quello che deve dire per conto suo.
        if (typeof leaseManager.readiness !== 'function'
          || (leaseManager.readiness() || {}).booted !== true) {
          return 'unverifiable';
        }
        if (leaseStato === 'none') return 'none';
        if (leaseStato === 'grace') return 'reconnecting';
        if (leaseStato === 'expired') return 'expired';
        if (leaseStato === 'live') {
          const armato = typeof leaseManager.controlArmato === 'function' && leaseManager.controlArmato(c.id);
          const connesso = typeof leaseManager.controlConnesso === 'function' && leaseManager.controlConnesso(c.id);
          const legato = typeof leaseManager.controlLaunchId === 'function'
            ? leaseManager.controlLaunchId(c.id) : null;
          // Il binding e' col lancio CORRENTE di QUESTA sessione (registro in
          // memoria; record su file oltre il riavvio del demone): un id non
          // vuoto di un ALTRO lancio, o un registro assente, non attestano il
          // controllo della cella che la riga sta mostrando.
          const sessione = typeof c.tmuxSession === 'string' ? c.tmuxSession : '';
          const root = filesRootDi(cfg);
          // Il ramo persistito restituisce il RECORD ({launchId, ...}): il
          // confronto e' sul SOLO launchId — la stringa armata dal lancio —
          // mai sull'oggetto intero, che non e' mai uguale a quella stringa.
          const corrente = (lanciCorrenti.get(sessione) || {}).launchId
            || ((root && sessione ? leggiLancioCorrente(root, sessione) : null) || {}).launchId;
          return armato && connesso && legato && corrente && legato === corrente
            ? 'attested' : 'unqualified';
        }
        return 'unverifiable';
      })();
      return {
        // `cell` resta l'id: e' la chiave di indirizzamento. `label` e' il nome
        // leggibile e viaggia accanto, senza mai sostituirlo.
        cell: c.id, label: c.label || '', tmuxSession: c.tmuxSession, engine: c.engine,
        // cwd reale della cella (resolveCwd), per il ponte Live (fetta 3): la
        // thread ponte parte con la directory della cella designata. Null se
        // la definizione non risolve: il ponte lo dichiara, non lo indovina.
        // Presente SOLO su richiesta esplicita: vedi il commento su cellStatus.
        ...(includeCwd ? { cwd: resolveCwd(c.cwd, home) || null } : {}),
        model: c.model || '', models: { ...(c.models || {}) },
        permissionPolicy: effectivePolicy,
        permissionPolicies: { ...(c.permissionPolicies || {}) },
        active: alive, boot: c.boot, tmux: alive,
        // Configurazione/capacita' dichiarata del percorso di lancio: NON e'
        // un'attestazione corrente di supervisione — lo stato autorevole per
        // cella e' `ncControl` qui sotto; i nuovi consumatori non usano questi
        // booleani come prova di lease live.
        supervised: true, keepalive: true,
        // Seam lease↔designazione: il facade possiede leaseManager
        // nel ctx e qui lo esprime. `active` resta la verita' tmux (con
        // remain-on-exit la sessione sopravvive alla morte del supervisore);
        // `lease` e' la verita' di supervisione: live|grace|expired|none, o
        // 'unavailable' senza leaseManager — il fail-open dichiarato delle
        // route live-host, mai un valore che finga una verifica avvenuta.
        lease: letturaLease.lease,
        // Stato autorevole della supervisione/controllabilita' NC per cella
        // (calcolato sopra): attested | none | reconnecting | expired |
        // unqualified | unverifiable | inactive.
        ncControl,
        rc: '', key: '', degraded: false, // supervisor vivo <=> sessione tmux viva
        panelUrl,
        ...(terminale ? { terminal: terminale } : {}),
        ...(isVl ? { newSession: vlNewSessionStatus({ home, cellId: c.id }) } : {}),
      };
    });
    // Stato corrente della consegna del prompt: GET passivo, solo letture. Le
    // consultazioni sono brevi (250 ms) e concorrenti fra le celle.
    const defsCelle = cache.defs;
    const chiusuraAttestata = sessions.conclusivo !== false;
    await Promise.all(cells.map(async (cellaStato, i) => {
      const c = defsCelle.cells[i];
      try {
        const out = await consegnaPromptCorrente({
          cellId: c.id, sessione: c.tmuxSession, viva: cellaStato.active === true,
          chiusuraAttestata, ipotesi: ipotesiConsegnaDefinizione(defsCelle, c),
        });
        if (out && out.delivery) cellaStato.promptDelivery = out.delivery;
        // Osservazione MCP accessoria dello STESSO lancio e della STESSA
        // generazione attestata: separata da promptDelivery, volatile (vive nel
        // proprietario), mai storia durevole e mai una promozione del prompt.
        if (out && out.mcp && out.launchId && Number.isSafeInteger(out.generation)) {
          cellaStato.promptMcp = {
            launchId: out.launchId, generation: out.generation,
            state: out.mcp.state, failed: [...out.mcp.failed], pending: [...out.mcp.pending],
          };
        }
      } catch (_) { /* campo omesso: la lettura non e' un guasto dello stato */ }
    }));
    return {
      available: true,
      provider: 'builtin',
      bootOwner: 'builtin',
      reason: cfg.fleetProviderReason || 'fleet.json definitions',
      cells,
    };
  }

  // Readiness DI NODO: supervisione lease/control derivata dallo stato VIVO
  // del manager (boot completato + endpoint stabili effettivamente in
  // ascolto), mai da un booleano statico di configurazione. NON è lo stato
  // per cella (quello è il campo lease di ogni cella): gli stati per cella
  // possono estendere questa superficie senza cambiarne il significato. Il
  // boot companion la usa per decidere che il daemon può servire lanci con
  // lease e control.
  function supervisionReadiness() {
    if (!leaseManager) return { lease: 'absent', control: 'absent' };
    if (typeof leaseManager.readiness !== 'function') return { lease: 'starting', control: 'starting' };
    const r = leaseManager.readiness();
    const v = r.booted === true && r.listening === r.tracked ? 'ready' : 'starting';
    return { lease: v, control: v };
  }

  async function status(opts = {}) {
    const base = await cellStatus(opts);
    const needsOllama = cache.defs.engines.some((e) => e.managed?.provider === 'ollama-cloud');
    const needsPi = cache.defs.engines.some((e) => e.managed?.client === 'pi');
    // Le discovery esterne hanno budget propri. Avviarle in parallelo mantiene
    // il budget dello status sotto quello del bridge invece di sommare i timeout
    // di Ollama e Pi in sequenza.
    // Stessa logica per gli endpoint dichiarati a mano: la sonda ha un budget
    // suo (≤ 1,5 s) e va in parallelo alle discovery, non in coda. Si attende
    // SOLO cio' che non e' in cache: entro il TTL il verdetto e' gia' noto, ed
    // e' questo che tiene `nc_status` e la UI lontani dal tempestare i router.
    const endpointProbe = cfg.endpointProbe || defaultEndpointProbe;
    const customUrls = [...new Set(cache.defs.engines
      .map((e) => (e.managed && e.managed.baseUrl ? e.managed.baseUrl : null))
      .filter(Boolean))];
    const endpointVerdicts = new Map();
    const probeEndpoints = customUrls.length
      ? Promise.all(customUrls.map((u) => endpointProbe.status(u).then((v) => [u, v]).catch(() => [u, null])))
      : Promise.resolve([]);
    const [ollamaModels, piModels, probedEndpoints] = await Promise.all([
      needsOllama ? discoverOllamaModels({ ...cfg, home }) : [],
      needsPi ? discoverPiModels({ ...cfg, home }) : {},
      probeEndpoints,
    ]);
    for (const [u, v] of probedEndpoints) endpointVerdicts.set(u, v);
    const engines = cache.defs.engines.map((e) => {
      const managed = e.managed ? describeManaged(e.managed, {
        ...cfg, home, extraModels: extraModelsFrom(cache.defs), engineId: e.id,
        withVlProfiles: true,
        endpointVerdict: e.managed && e.managed.baseUrl ? endpointVerdicts.get(e.managed.baseUrl) || null : null,
      }) : null;
      return {
        id: e.id, label: e.label, rc: !!e.rc,
        ...(managed ? {
          kind: 'managed', client: managed.client, provider: managed.provider,
          model: e.managed.model || managed.defaultModel || '',
          models: managed.provider === 'ollama-cloud' ? ollamaModels
            : (managed.client === 'pi'
              ? (e.managed.provider === 'custom'
                ? [...new Set([e.managed.model, ...managed.models].filter(Boolean))]
                : (e.managed.provider === 'native'
                  ? [...new Set(Object.values(piModels).flat())]
                  : (piModels[e.managed.provider] || [])))
              : (managed.vlProfiles && managed.vlProfiles.state === 'ready'
                // vl.native: what is saved and passed is the profile ID; the
                // `<model> · <id>` text is the option's label (vlProfiles.options).
                ? managed.vlProfiles.options.map((o) => o.value)
                : (managed.vlProfiles && managed.vlProfiles.state === 'none' ? [] : managed.models))),
          ...(managed.vlProfiles ? { vlProfiles: managed.vlProfiles } : {}),
          configured: managed.configured, reason: managed.reason,
          // Provenienza della credenziale risolta: prima non arrivava affatto
          // qui, quindi `nc_status` e la vista non potevano distinguere le
          // origini nemmeno in teoria. Path, mtime e impronta del valore — il
          // valore non esce mai da `managed.js`.
          credentialSource: managed.credentialSource || 'missing',
          credentialPath: managed.credentialPath || '',
          credentialMtime: managed.credentialMtime || 0,
          credentialHash8: managed.credentialHash8 || '',
          credentialConflict: managed.credentialConflict || null,
        } : { kind: 'custom', configured: true, model: e.model?.value || '', models: [] }),
      };
    });
    return { ...base, engines, supervision: supervisionReadiness() };
  }

  function isCellSession(name) {
    return cache.defs.cells.some((c) => c.tmuxSession === String(name));
  }

  // up — mandatory order.
  // Le override {engine,boot} del contratto route sono ignorate: il builtin e'
  // definitions-driven (l'engine della cella e' quello dichiarato; boot e' uno
  // stato persistente gestito da boot()). Lancia SENZA shell.
  //
  // Il corpo vero vive in upSerializzato; up() e' il lock per cella: due
  // richieste concorrenti della stessa cella si mettono in fila (la seconda
  // parte DOPO la prima, non accanto) e la coda si svuota da se'.
  async function up(cellId /* , { engine, boot } = {} */) {
    if (readonly()) throw httpError(403, 'READONLY: up bloccato');
    if (disarmed) throw disarmedError('preflight');
    const opToken = Symbol('up');
    inFlightOps.add(opToken);
    const previous = launchLocks.get(cellId) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const chained = previous.then(() => gate);
    launchLocks.set(cellId, chained);
    const holder = {};
    try {
      await previous;
      if (disarmed) throw disarmedError('preflight');
      return await upSerializzato(cellId, holder);
    } catch (e) {
      throw annotaEsitoSessioneNuova(e, cellId);
    } finally {
      release();
      if (launchLocks.get(cellId) === chained) launchLocks.delete(cellId);
      finishInFlightOp(opToken);
      avviaOsservatore(holder.osservatore);
    }
  }

  // Il consumo del marcatore «sessione nuova» e' un FATTO che il solo
  // errore di lancio non racconta: se il fallimento arriva DOPO il consumo,
  // la richiesta e' stata consumata e l'esito vero (la sessione e' ruotata o
  // no) NON e' tracciato da nessuna parte. Il rilievo e' che per sapere questo
  // si doveva creare una NUOVA richiesta — cioe' un'altra mutazione, e una
  // rotazione in piu'. Qui l'errore dichiara l'esito incerto: si sa che il
  // consumo c'e' stato, e non si finge che la rotazione sia avvenuta. La
  // richiesta consumata non viene MAI ripetuta in automatico.
  function annotaEsitoSessioneNuova(e, cellId) {
    try {
      const st = vlNewSessionStatus({ home, cellId });
      if (!st || st.state !== 'consumed') return e;
      if (e && typeof e === 'object') {
        e.data = { ...(e.data || {}), vlNewSession: st };
        // Marker BOUNDED per i diagnostici: un enum, mai un testo libero.
        e.vlNewSessionOutcome = 'consumed-unknown';
      }
    } catch (_) {
      // Lo stato del marcatore non e' un errore: l'errore vero resta quello
      // del lancio, e non si maschera con una lettura fallita.
    }
    return e;
  }

  async function upSerializzato(cellId /* , { engine, boot } = {} */, holder = null) {
    const epocaLancio = epocaRuntime;
    const runtimeDisarmed = () => disarmed || epocaRuntime !== epocaLancio;
    if (holder) holder.epoca = epocaLancio;
    if (typeof ensureProtection === 'function') await ensureProtection();
    if (runtimeDisarmed()) throw disarmedError('preflight');
    const defs = reloadDefs();
    const cell = findCell(defs, cellId);
    if (!cell) throw httpError(400, `cella sconosciuta: ${cellId}`);
    assicuraScrittore('preflight');
    completaCommitPendente(cell, 'preflight');
    // (0) Guardie di incertezza (stato non chiuso / indeterminato): nuovo avvio bloccato
    if (esitiIncerti.has(cell.tmuxSession)) {
      throw httpError(409,
        `lancio incerto per la cella ${cell.id}: esito non determinato in questo processo, nuovo avvio bloccato`,
        null, { phase: 'preflight', code: 'STOP_UNKNOWN' });
    }
    const radiceLancio = filesRootDi(cfg);
    let targetSessionId = null;
    if (radiceLancio) {
      const precedente = launchTarget.leggi(radiceLancio, cell.tmuxSession);
      if (precedente.stato === 'indeterminato') {
        throw httpError(409,
          `lancio incerto per la cella ${cell.id}: record del lancio non leggibile, identità non dimostrabile`,
          null, { phase: 'preflight', code: 'STOP_UNKNOWN' });
      }
      if (precedente.stato === 'presente' && precedente.record) {
        // Il flag `incerto` NON e' un rifiuto a priori: dopo un riavvio del
        // nodo la guardia in-process (esitiIncerti) e' vuota e resta solo il
        // flag, che nessuno rivaluta — la cella resterebbe ingessata fino a un
        // /reconcile a mano. Il record entra nello STESSO percorso condiviso
        // (riaggancio -> valutatore unico -> barriera host -> quarantena) che
        // la riconciliazione usa per i record non incerti e che /reconcile usa
        // per tutti: nessuna copia del valutatore, nessuna cancellazione
        // diretta. Se un blocco resta, il rifiuto e' STOP_UNKNOWN con le
        // prove, mai SESSION_DUPLICATE: il record incerto resta tale fino al
        // commit verificato. La guardia in-process resta PRIMA di tutto.
        const recordIncerto = precedente.record.incerto === true;
        // RIAGGANCIO PRIMA DI OGNI ALTRO: se il canale perduto si puo' riaprire
        // provato (identita' completa del lancio VIVO nel record), il passo (1)
        // qui sotto risponde l'esito onesto «sessione gia' in esecuzione»
        // invece di chiudere la pratica di una cella che sta ancora correndo —
        // e un canale vivo riagganciato non si chiude per il flag incerto.
        await riagganciaCanale(cell, precedente);
        let canalePosseduto = canaliControllo.get(cell.tmuxSession);
        // Per un record INCERTO il canale riagganciato non basta: la presenza
        // va PROVATA positivamente, e un timeout/EOF/risposta non qualificata
        // non e' un duplicato vivo. Senza prova positiva il canale si chiude e
        // la pratica entra nel percorso condiviso qui sotto: mai un lancio
        // sopra un record irrisolto.
        if (canalePosseduto && !canalePosseduto.morto() && recordIncerto) {
          const sid = typeof precedente.record.sessionId === 'string'
            ? precedente.record.sessionId : cell.tmuxSession;
          let has = null;
          try { has = await canalePosseduto.hasSession(sid); } catch (_) { has = null; }
          const positiva = presenzaProvata(has);
          // Assenza QUALIFICATA: solo il verdetto specifico di tmux sul target.
          const assenzaQualificata = !!(has && has.assente === true);
          const canaleMorto = canalePosseduto.morto() || !!(has && has.morto === true);
          if (positiva) {
            // Presenza POSITIVA: la sessione del lancio incerto e' VIVA QUI,
            // provata sulla connessione riagganciata e verificata. Il rifiuto
            // e' immediato, lo stesso verdetto del passo (1), e NON si demanda
            // niente a una seconda lettura: fra due interrogazioni della stessa
            // presenza la sessione puo' morire, e un'assenza osservata dopo NON
            // chiude una pratica che nessuno ha riconciliato — lasciar correre
            // significherebbe lanciare sopra il record incerto e cancellarne
            // l'evidenza. Canale, entry e record restano come sono.
            throw httpError(409, 'session already running', null,
              { phase: 'preflight', code: 'SESSION_DUPLICATE' });
          }
          if (!positiva && !assenzaQualificata && !canaleMorto) {
            // Presenza IGNOTA (timeout, throw, EOF, risposta non qualificata):
            // il canale posseduto e la sua entry in canaliControllo RESTANO —
            // nessun chiudi/delete/revoke, nessuna riconciliazione, nessun
            // nuovo lancio. Un EOF non prova l'assenza, e un duplicato vivo
            // non si inventa da una lettura che non ha risposto.
            throw httpError(409,
              `uncertain launch for cell ${cell.id}: session presence on the owned channel not determinable [SESSION_UNKNOWN]`,
              {
                prove: {
                  classificazione: 'unknown', prova: null,
                  proofs: { session: 'unknown' }, blocchi: ['SESSION_UNKNOWN'], riconciliabile: false,
                },
                riconciliazione: { codice: 'SESSION_UNKNOWN' },
              },
              { phase: 'preflight', code: 'STOP_UNKNOWN' });
          }
          if (!positiva) {
            // Assenza qualificata o canale realmente morto: il canale si
            // rilascia e la pratica entra nel percorso condiviso.
            canalePosseduto.chiudi();
            canaliControllo.delete(cell.tmuxSession);
            canalePosseduto = null;
          }
        }
        if (!canalePosseduto || canalePosseduto.morto()) {
          // Canale perso con record presente: il lancio PUO' essere gia'
          // finito mentre questo processo non guardava (riavvio del demone,
          // canale morto). Prima di rifiutare si prova la chiusura della
          // pratica col PERCORSO CONDIVISO del down senza canale e
          // dell'endpoint esplicito di riconciliazione (valutatore unico,
          // barriera host, claim, commit in quarantena), sotto il lock
          // dell'up gia' tenuto e col solo launchId del record letto: e' il
          // POST /reconcile fatto in automatico, senza prove nuove e senza
          // input dal cliente. Un errore del percorso condiviso passa com'e':
          // l'up non e' il proprietario di quella pratica e non marca incerto
          // nulla.
          if (canalePosseduto) { canalePosseduto.chiudi(); canaliControllo.delete(cell.tmuxSession); }
          const budgetRiconciliazione = Number.isSafeInteger(cfg.groupStopBudgetMs)
            && cfg.groupStopBudgetMs >= 200 && cfg.groupStopBudgetMs <= 15000
            ? cfg.groupStopBudgetMs : 8000;
          const { valuta, fotografa, riconciliaLancio } = creaPercorsoRiconciliazione(cell, {
            scadenzaTotale: cooldownNow() + budgetRiconciliazione,
          });
          const foto = fotografa(precedente);
          const valutazione = await valuta(precedente);
          // Il rifiuto porta le prove con se', come fa il down senza canale:
          // classificazione e blocchi nel messaggio, valutazione nel data.
          // Per un record INCERTO il codice e' STOP_UNKNOWN (le prove dicono
          // perche' non si chiude), non SESSION_DUPLICATE: uno skip di
          // fleet-boot non si ottiene riclassificando il rifiuto.
          // SESSION_DUPLICATE only when a block PROVES the duplicate
          // (SESSION_PRESENT or SUPERVISOR_ALIVE). With blocks that say
          // "I don't know" (SERVER_UNKNOWN, SESSION_UNKNOWN, LEGACY_UNPROVABLE,
          // ...) the refusal is STOP_UNKNOWN: no duplicate proven.
          const duplicatoProvato = (valutazione.blocchi || [])
            .some((b) => b === 'SESSION_PRESENT' || b === 'SUPERVISOR_ALIVE');
          const codiceRifiuto = recordIncerto || !duplicatoProvato ? 'STOP_UNKNOWN' : 'SESSION_DUPLICATE';
          const rifiutaConProve = (extra = null) => {
            throw httpError(409,
              `${recordIncerto ? 'uncertain launch' : 'launch not closed'} for cell ${cell.id}: persistent record present without demonstrable control continuity [${valutazione.classificazione}: ${valutazione.blocchi.join(',') || 'no proof'}]`,
              extra ? { prove: valutazione, riconciliazione: extra } : { prove: valutazione },
              { phase: 'preflight', code: codiceRifiuto });
          };
          if (!valutazione.riconciliabile) rifiutaConProve();
          let riconciliato;
          try {
            riconciliato = await riconciliaLancio(precedente, valutazione, foto);
          } catch (e) {
            // Il percorso condiviso puo' LANCIARE (barriera host, claim:
            // chiudiHostPoiLease). Per un record incerto l'esito resta un
            // rifiuto con le prove e il codice d'origine bounded; per gli
            // altri record l'errore passa com'e', come sempre.
            if (!recordIncerto) throw e;
            const codice = e && typeof e.fleetCode === 'string'
              && /^[A-Z][A-Z0-9_]{0,40}$/.test(e.fleetCode) ? e.fleetCode : 'ERRORE';
            const esitoHost = e && e.data && typeof e.data.outcome === 'string'
              && /^[a-z][a-z0-9-]{0,40}$/.test(e.data.outcome) ? e.data.outcome : null;
            throw httpError(409,
              `lancio incerto per la cella ${cell.id}: riconciliazione non conclusa [${valutazione.classificazione}: ${valutazione.blocchi.join(',') || 'nessuna prova'}] (${codice})`,
              { prove: valutazione, riconciliazione: { codice, ...(esitoHost ? { outcome: esitoHost } : {}) } },
              { phase: 'preflight', code: 'STOP_UNKNOWN' });
          }
          if (riconciliato.outcome !== 'reconciled') rifiutaConProve(riconciliato);
          // Il commit ha spostato il record in quarantena: si rilegge e deve
          // risultare assente PRIMA di proseguire — un record ricomparso
          // (sostituito durante la riconciliazione) non autorizza il lancio.
          const dopoChiusura = launchTarget.leggi(radiceLancio, cell.tmuxSession);
          if (dopoChiusura.stato !== 'assente') rifiutaConProve(riconciliato);
          if (leaseManager && typeof leaseManager.revokeControl === 'function') {
            try { leaseManager.revokeControl(cell.id); } catch (_) {}
          }
          cache = { ...cache, at: 0 };
          // La pratica e' chiusa: l'up prosegue col preflight di sempre.
        }
        if (precedente.record.sessionId) {
          targetSessionId = precedente.record.sessionId;
        }
      }
    }

    // (1) Cella viva posseduta sul canale di controllo (server condiviso)
    const canalePosseduto = canaliControllo.get(cell.tmuxSession);
    if (canalePosseduto && !canalePosseduto.morto()) {
      const has = typeof canalePosseduto.hasSession === 'function' && targetSessionId
        ? await canalePosseduto.hasSession(targetSessionId)
        : (typeof canalePosseduto.hasSession === 'function'
            ? await canalePosseduto.hasSession(cell.tmuxSession)
            : { ok: true });
      if (has.ok !== false) {
        throw httpError(409, 'session already running', null,
          { phase: 'preflight', code: 'SESSION_DUPLICATE' });
      }
      canalePosseduto.chiudi();
      canaliControllo.delete(cell.tmuxSession);
    }

    // (2) Sessioni visibili sul socket di default o canali vivi
    const vive = await refreshSessionsVisibili();
    if (runtimeDisarmed()) throw disarmedError('preflight');
    if (vive.has(String(cell.tmuxSession))) {
      throw httpError(409, 'session already running', null,
        { phase: 'preflight', code: 'SESSION_DUPLICATE' });
    }
    const engine = findEngine(defs, cell.engine);
    if (!engine) throw httpError(400, `engine dangling per cella ${cellId}: ${cell.engine}`);
    // Pausa minima fra due lanci della STESSA cella vl (contratto vl): il
    // cooldown deduplica doppio click/retry e mette un passo massimo alla
    // ripetizione dei lanci. Il rifiuto è dichiarato (429), mai un'attesa
    // silenziosa dentro la route. Le celle non-vl non sono toccate; il clock
    // è il seam cfg.now, i test non dormono.
    if (isVlNewSessionSupported(engine)) {
      const cooldownMs = clampCooldown(cfg.vlLaunchCooldownMs !== undefined
        ? cfg.vlLaunchCooldownMs : VL_LAUNCH_COOLDOWN_DEFAULT_MS);
      const last = vlLastLaunchAt.get(cellId);
      if (cooldownMs > 0 && typeof last === 'number' && cooldownNow() - last < cooldownMs) {
        throw httpError(429,
          `pausa minima fra due lanci della stessa cella vl non trascorsa (${cooldownMs} ms)`,
          null, { phase: 'preflight', code: 'VL_LAUNCH_COOLDOWN' });
      }
    }
    // Generazione del LANCIO: identifica QUESTA partenza della cella. Serve a
    // OGNI famiglia di engine, non solo managed — il canale attivita' e il
    // record terminale sono del supervisore (che esiste per ogni cella), non
    // degli hook del client. Per i managed e' anche la generazione degli hook;
    // per i custom e' l'identita' con cui il supervisore pubblica AVVIO,
    // selettore del lancio e ragione terminale su file.
    const generazione = crypto.randomBytes(8).toString('hex');

    // GIORNALE PRIMA DEGLI EFFETTI. Famiglia, owner e root si risolvono e si
    // validano qui in SOLA LETTURA e il record `prepared` si impegna in modo
    // durevole PRIMA di qualunque effetto del lancio (riserva della root vl,
    // contesto host, marcatore «sessione nuova», registro, selettore, broker).
    // Se il record non e' attestato non succede niente altro: nessuna claim,
    // nessun file, nessuna chiamata. Con il record gia' sul disco, un crash in
    // un punto qualunque lascia sempre una traccia che dice a chi legge cosa
    // poteva essere stato fatto.
    const famiglia = engine.managed && engine.managed.client === 'vl' ? 'vl' : 'other';
    let vlOwnerQualificato = null;
    let vlRootPrevista = null;
    if (famiglia === 'vl') {
      // Node owner identity preflight: resolved ONCE and qualified BEFORE
      // any effect of the launch — root reservation, context, broker,
      // new-session. Shape: hex32 e disponibilita'. Il vecchio fallback
      // `local` faceva partire un lancio che la registrazione a valle
      // rifiutava DOPO aver creato sessione e ticket (VL_PEER_UNATTESTED in
      // readiness): un rifiuto che il nodo poteva dare prima dello spawn. Ora
      // e' un preflight visibile come gli altri esiti, a zero effetti, e lo
      // STESSO valore nutre root, catalogo, pin e registrazione. Nessun
      // nodeId sostitutivo: un nodo senza identita' owner qualificata non
      // lancia vl. Il controllo delle capacita' del binario resta distinto
      // (verificaCapacitaPeerStop).
      const owner = typeof identityOwnerInstanceId === 'function'
        ? identityOwnerInstanceId() : identityOwnerInstanceId;
      if (typeof owner !== 'string' || !/^[a-f0-9]{32}$/.test(owner)) {
        throw httpError(500,
          `identita' owner del nodo non qualificabile per la cella ${cell.id} (${owner == null ? 'assente' : 'forma non hex32'}): avvio rifiutato`,
          { motivo: owner == null ? 'assente' : 'forma' },
          { phase: 'preflight', code: 'NODE_IDENTITY_UNAVAILABLE' });
      }
      vlOwnerQualificato = owner;
      // Il socket di controllo della cella deve entrare in sun_path. Se non
      // entra nemmeno col nome corto della cartella, vl non aprirebbe mai
      // l'host: rifiuto visibile qui, a zero effetti, invece di un lancio
      // che muore dopo la sessione. Il nome lo sceglie vlCellBaseDir; qui
      // si dichiara solo che con nessun nome entrerebbe.
      const socketCella = vlCellSocketRefusal(home, owner, cell.id);
      if (socketCella) {
        throw httpError(500, socketCella.message,
          { bytes: socketCella.bytes, limit: socketCella.limit },
          { phase: 'preflight', code: socketCella.code });
      }
      vlRootPrevista = radiceServer(home, owner, cell.id);
      if (!vlRootPrevista) {
        throw httpError(500, `radice vl non canonica per la cella ${cell.id}`, null,
          { phase: 'preflight', code: 'LOCK_UNAVAILABLE' });
      }
      // PREFLIGHT PURO DELLA CLAIM (read-only): l'osservazione senza lock che
      // distingue una root libera da una trattenuta. Una lease viva — di un
      // altro lancio della stessa cella o di un owner/cella estranei — e' un
      // rifiuto NOTO prima dell'ammissione: si dichiara qui, a zero scritture,
      // senza preparare il record. Il write-ahead del `prepared` resta dov'e',
      // prima di ogni effetto (riserva, contesto, spawn): cio' che resta da
      // classificare e' solo la corsa fra ammissione e riserva, non il
      // rifiuto che si vede prima.
      const claimOsservata = osservaClaim({
        home, root: vlRootPrevista, ownerInstanceId: vlOwnerQualificato, cellId: cell.id,
      });
      if (claimOsservata === 'held' || claimOsservata === 'held-other') {
        throw httpError(409,
          `claim della root vl trattenuta da un altro lancio per la cella ${cell.id}: avvio rifiutato`,
          { outcome: 'collision' }, { phase: 'preflight', code: 'VL_ROOT_COLLISION' });
      }
      if (claimOsservata === 'unreadable') {
        throw httpError(500,
          `claim della root vl non leggibile per la cella ${cell.id}: avvio rifiutato`,
          null, { phase: 'preflight', code: 'CLAIM_UNCERTAIN' });
      }
      if (claimOsservata === 'unresolvable') {
        throw httpError(500,
          `claim della root vl non risolvibile per la cella ${cell.id}: avvio rifiutato`,
          null, { phase: 'preflight', code: 'LOCK_UNAVAILABLE' });
      }
    }
    const targetRoot = filesRootDi(cfg);
    if (!targetRoot) {
      throw httpError(500,
        `record del lancio non scrivibile per la cella ${cell.id} (nessuna root dei file): lancio rifiutato`,
        null, { phase: 'new-session', code: 'LAUNCH_TARGET_UNWRITABLE' });
    }
    // Il socket e' quello che tmux risolve da solo (vedi sotto, creazione):
    // pathname calcolato con la stessa fonte, qui perche' il record lo porta.
    const socketLancio = sharedTmuxSocketPath();
    const ownerRecord = famiglia === 'vl' ? vlOwnerQualificato : (() => {
      const o = typeof identityOwnerInstanceId === 'function'
        ? identityOwnerInstanceId() : identityOwnerInstanceId;
      return typeof o === 'string' && /^[a-f0-9]{32}$/.test(o) ? o : null;
    })();
    const identitaNodoLancio = identitaNodoOra();
    const bootIdLancio = typeof cfg.bootIdKernel === 'function'
      ? cfg.bootIdKernel()
      : (identitaNodoLancio
        ? identitaNodoLancio.bootId
        : (!hasNodoSeam && typeof processIdentitySeam.bootIdNodo === 'function'
          ? processIdentitySeam.bootIdNodo({ platform: platformSeam })
          : null));
    const identityLancio = launchTarget.creaIdentityV1(platformSeam);
    const preparato = launchTarget.registraPrepared(targetRoot, cell.tmuxSession, {
      launchId: generazione,
      family: famiglia,
      cellId: cell.id,
      ownerInstanceId: ownerRecord,
      tmuxSocket: socketLancio,
      bootId: bootIdLancio,
      pidNs: identitaNodoLancio ? String(identitaNodoLancio.pidNamespaceInode) : null,
      identity: identityLancio,
      daemonInc: identityDaemonBootId,
      res: famiglia === 'vl' ? { vlOwner: vlOwnerQualificato, vlRoot: vlRootPrevista } : null,
      ora: nowMs(),
    });
    if (!preparato || preparato.ok !== true) {
      // Nessun effetto e' ancora avvenuto. Se la scrittura ha lasciato un
      // record pubblicato ma non provato (errore dopo il rename), lo si toglie
      // se si riesce; altrimenti resta e blocca, e la guardia in-process lo dice.
      if (preparato && preparato.pubblicato === 'incerto'
        && launchTarget.rimuoviDelLancio(targetRoot, cell.tmuxSession, generazione) !== true) {
        esitiIncerti.add(cell.tmuxSession);
      }
      throw httpError(500,
        `record del lancio non scrivibile per la cella ${cell.id}: lancio rifiutato prima di ogni effetto`,
        null, { phase: 'new-session', code: 'LAUNCH_TARGET_UNWRITABLE' });
    }
    // Il corpo del lancio. Qualunque errore PRIMA dell'inizio della creazione
    // passa dal cleanup qualificato (claim esatta, poi record del NOSTRO
    // lancio): non c'e' piu' un percorso che esce lasciando la claim senza
    // record o il record senza una ragione.
    const giro = { abort: null, prima: () => true };
    try {
      return await lanciaDopoPrepared({
        cellId, defs, cell, engine, generazione, famiglia, vlOwnerQualificato, vlRootPrevista,
        targetRoot, socketLancio, giro, holder, epocaLancio,
      });
    } catch (e) {
      if (giro.abort && giro.prima()) {
        try { await giro.abort(); } catch (_) { /* il record, se resta, blocca un secondo lancio */ }
      }
      throw e;
    }
  }

  // Il corpo del lancio dopo `prepared`: tutto cio' che ha effetti. Il
  // contratto con upSerializzato e' `giro`: abort() chiude i preparativi
  // (claim, record del lancio) e prima() dice se la creazione non e' ancora
  // iniziata, cioe' se abortire e' lecito.
  async function lanciaDopoPrepared({
    cellId, defs, cell, engine, generazione, famiglia, vlOwnerQualificato, vlRootPrevista,
    targetRoot, socketLancio, giro, holder = null, epocaLancio = epocaRuntime,
  }) {
    const runtimeDisarmed = () => disarmed || epocaRuntime !== epocaLancio;
    // Ancora MONOTONA del lancio, acquisita prima di ogni attesa (issue del
    // payload, readiness): il tetto dell'osservatore parte da qui.
    const ancoraLancio = cooldownNow();
    let budgetPrompt = null;
    let launchEngine = engine;
    // Canale di attivita' della cella: `resolved` vive solo dentro il ramo
    // managed, e il payload del broker si costruisce FUORI. Portarlo fuori con
    // una variabile dichiarata qui evita di usare, in un ramo, un nome
    // dichiarato in un altro: un errore che in produzione fa fallire il lancio
    // di ogni cella, non una sola asserzione.
    let activityCanale = null;
    // Sessione NUOVA esplicita (contratto vl): il marcatore persistente si
    // consuma qui, atomicamente (rename), PRIMA dello spawn — e una volta
    // sola. Il payload porta la decisione gia' presa (vlNewSession): il
    // supervisore applica --new SOLO alla generazione 0, quindi un suo retry
    // non ripete la rotazione; un restart ordinario non consuma nulla perche'
    // il marcatore non c'e' piu'. Se il lancio fallisce dopo il consumo, il
    // record .consumed resta a dichiarare l'esito incerto: mai un secondo
    // --new automatico.
    let vlNewSessionApplied = false;
    let vlBootstrapDecision = null;     // vl bootstrap claim decision, per launch
    let vlBootstrapOutcome = null;      // vl delivery outcome in the up() result
    let vlClaim = null;
    let improntaRadice = null;
    // Stato della base della cella all'inizio del lancio: assente | presente | illeggibile.
    let baseAllInizio = 'illeggibile';
    // Binario PINNATO e ambiente per la sola lettura `host status` dell'abort:
    // valorizzato quando il pin del lancio esiste. Senza, una root PRESENTE non
    // si puo' giudicare e la barriera resta.
    let sondaHostPre = null;
    // Data for registering the peer host identity AT UP TIME. Declared
    // outside the preflight branch because it is needed at the END of the
    // launch, after the spawn and the prompt delivery, right before the
    // up is declared successful.
    let vlRegistrazione = null;
    // La claim e' esatta: solo il rilascio con esito `released` la scioglie. Un
    // esito diverso (incerto, rifiutato, `not-held`: che non distingue una
    // claim gia' rilasciata da una lease straniera) CONSERVA il riferimento e
    // la barriera. Mai azzerare il riferimento prima di conoscere l'esito.
    const rilasciaClaimPre = async () => {
      if (!vlClaim) return true;
      let esito = null;
      try {
        esito = await rilasciaRootClaim({
          home, root: vlClaim.root, launchId: generazione,
          ownerInstanceId: vlClaim.owner, cellId: cell.id, budgetMs: 8000,
          consumerTracker: claimTracker,
        });
      } catch (_) { esito = null; }
      if (esito && esito.ok === true && esito.outcome === 'released') {
        vlClaim = null;
        return true;
      }
      return false;
    };
    // Cleanup qualificato di un lancio la cui creazione NON e' iniziata (o il
    // cui teardown e' provato): prima la claim esatta, poi il record del
    // NOSTRO lancio. Se la claim non si scioglie il record resta, cosi' la
    // barriera ha sempre una traccia. Un solo tentativo per lancio: il
    // riferimento alla claim resta quello che e'.
    let abortTentato = false;
    // BARRIERA HOST prima di sciogliere qualunque cosa (vl). «Questo lancio
    // non ha emesso new-session» non prova che sulla root non esista un host
    // precedente o sostituto: prepared NON e' un'esenzione. Si scioglie solo
    // con la risorsa provata ASSENTE (root ancora assente, stessa impronta
    // qualificata del preflight se c'e') oppure con la root presente e il
    // binario pinnato che risponde `none`. Root cambiata, host vivo o non
    // qualificabile, probe mancante o fallito: claim e record restano. Nessun
    // host-stop e nessun kill: e' una sola lettura.
    const hostAssenteProvato = async () => {
      if (famiglia !== 'vl') return true;
      let ora = null;
      try {
        const baseCella = vlCellBaseDir(home, vlOwnerQualificato, cell.id);
        // ENOENT di oggi NON dimostra «mai preparata»: una base vista o
        // qualificata prima puo' essere stata spostata o tolta durante un
        // await, con il pin e un host dietro. Vale come assenza sicura solo
        // se la base non esisteva all'INIZIO di questo lancio e nessuna
        // impronta ne' pin sono stati acquisiti da allora: un fallimento
        // ordinario prima di ogni preparazione (engine non configurato,
        // binario assente) non deve bloccare la cella, ma una base gia'
        // osservata che scompare conserva claim e prepared.
        try {
          fs.lstatSync(baseCella);
        } catch (e) {
          if (e && e.code === 'ENOENT') {
            return baseAllInizio === 'assente' && improntaRadice === null && sondaHostPre === null;
          }
          return false;
        }
        ora = qualificaAssenzaRadice(vlRootPrevista, baseCella);
      } catch (_) { return false; }
      if (!ora || ora.esito === 'rifiutata') return false;
      if (ora.esito === 'assente') {
        return improntaRadice ? stessaImprontaRadice(improntaRadice, ora) : true;
      }
      if (!sondaHostPre) return false;
      let cap = null;
      try {
        cap = await vlHostStop.verificaCapacitaPeerStop({
          bin: sondaHostPre.bin, env: sondaHostPre.env, root: vlRootPrevista,
        });
      } catch (_) { return false; }
      return !!(cap && cap.ok === true && cap.stato && cap.stato.state === 'none');
    };
    const abortPreCreazione = async () => {
      if (abortTentato) return;
      abortTentato = true;
      if (!(await hostAssenteProvato())) {
        const log = typeof cfg.log === 'function' ? cfg.log : console.warn;
        log(`fleet abort del lancio per ${cell.id}: host/root vl non provati assenti, claim e record conservati`);
        esitiIncerti.add(cell.tmuxSession);
        return;
      }
      const claimLibera = await rilasciaClaimPre();
      if (!claimLibera) {
        esitiIncerti.add(cell.tmuxSession);
        return;
      }
      if (launchTarget.rimuoviDelLancio(targetRoot, cell.tmuxSession, generazione) !== true) {
        esitiIncerti.add(cell.tmuxSession);
      }
    };
    // La creazione e' iniziata (o il suo commit e' incerto) dal momento in cui
    // il record puo' dire `creating`: da qui la barriera non si scioglie senza
    // prova correlata di chiusura.
    let creatingIncerto = false;
    let sessioneCreata = false;
    let creazioneIniziata = false;
    let rifiutoProvato = false;
    giro.abort = abortPreCreazione;
    giro.prima = () => !creazioneIniziata && !creatingIncerto && !sessioneCreata;
    // La base della cella com'era PRIMA di ogni effetto di questo lancio: il
    // solo riferimento che dia senso a un ENOENT successivo.
    if (famiglia === 'vl') {
      try {
        fs.lstatSync(vlCellBaseDir(home, vlOwnerQualificato, cell.id));
        baseAllInizio = 'presente';
      } catch (e) {
        baseAllInizio = e && e.code === 'ENOENT' ? 'assente' : 'illeggibile';
      }
    }
    if (famiglia === 'vl') {
      if (runtimeDisarmed()) {
        if (launchTarget.rimuoviDelLancio(targetRoot, cell.tmuxSession, generazione) !== true) {
          esitiIncerti.add(cell.tmuxSession);
        }
        throw disarmedError('preflight');
      }
      const owner = vlOwnerQualificato;
      const root = vlRootPrevista;
      const esito = await riservaRootClaim({
        home, root, launchId: generazione, ownerInstanceId: owner, cellId: cell.id, budgetMs: 8000,
        consumerTracker: claimTracker,
      });
      if (!esito.ok) {
        // Una riserva INCERTA puo' aver pubblicato la claim: il riferimento si
        // conserva, il cleanup tenta il rilascio esatto e, se non basta, il
        // record resta a dire che la barriera esiste.
        if (esito.outcome === 'uncertain') vlClaim = { root, owner };
        // Una riserva RIFIUTATA in modo noto (collisione, o rifiuto secco:
        // nessuna pubblicazione nostra, nessun effetto) e' un tentativo
        // certamente non materializzato — mai posseduta la claim, mai potuto
        // creare nulla. Si classifica con la fase reale e si chiude qui,
        // rimuovendo il record del NOSTRO lancio: la barriera host non
        // c'entra, perche' nessun effetto e' mai stato possibile. Se la
        // rimozione non riesce il record resta e la guardia in-process lo
        // dice: l'incerto onesto di una scrittura fallita, non l'incerto
        // eterno di una classificazione mancata.
        if (esito.outcome !== 'uncertain') {
          abortTentato = true;
          if (launchTarget.rimuoviDelLancio(targetRoot, cell.tmuxSession, generazione) !== true) {
            esitiIncerti.add(cell.tmuxSession);
          }
        }
        if (esito.outcome === 'refused' && (esito.code === 'CLAIM_DISARMED' || esito.motivo === 'disarmed')) {
          throw disarmedError('preflight');
        }
        // I codici CHIUSI del pin sono diagnostica vera, non un guasto
        // generico del lock: si promuovono a fleetCode (status e fase
        // restano quelli del rifiuto, 500/preflight), con il componente e la
        // piattaforma nel dato. Nessun path, nessuno stack, nessun testo
        // grezzo. Il budget della riserva finito prima del lock e' un rifiuto
        // suo, non un guasto del lock: esce col suo codice. Gli altri codici
        // restano LOCK_UNAVAILABLE.
        const PIN_CODES = new Set([
          'PIN_ABSENT', 'PIN_MISMATCH', 'PIN_VERSION', 'PIN_DIR',
          'PIN_STAGE', 'PIN_REREAD', 'PIN_UNCOVERED',
        ]);
        const pinRifiutato = esito.outcome === 'refused'
          && typeof esito.code === 'string' && PIN_CODES.has(esito.code);
        const budgetRifiutato = esito.outcome === 'refused' && esito.code === 'BUDGET';
        const code = esito.outcome === 'collision' ? 'VL_ROOT_COLLISION'
          : esito.outcome === 'uncertain' ? 'CLAIM_UNCERTAIN'
            : pinRifiutato ? esito.code
              : budgetRifiutato ? 'BUDGET' : 'LOCK_UNAVAILABLE';
        // I campi del ripiego sul pin locale viaggiano SOLO nella forma chiusa:
        // l'identificatore `provision-again` e la causa del manifest nella
        // terna eleggibile. Si ricontrolla qui, dopo il confine di vl-roots:
        // niente oggetti o errori grezzi nel dato di risposta.
        const CAUSE_PIN = new Set(['PIN_ABSENT', 'PIN_MISMATCH', 'PIN_VERSION']);
        const causaManifest = esito.manifestCause;
        const dati = pinRifiutato
          ? {
            outcome: esito.outcome, pinCode: esito.code,
            platform: typeof esito.platform === 'string' ? esito.platform : null,
            component: typeof esito.component === 'string' ? esito.component : null,
            ...(esito.pinRecovery === 'provision-again' ? { pinRecovery: 'provision-again' } : {}),
            ...(causaManifest && typeof causaManifest === 'object' && !Array.isArray(causaManifest)
              && CAUSE_PIN.has(causaManifest.code) && causaManifest.component === 'flock'
              ? { manifestCause: { code: causaManifest.code, component: 'flock' } }
              : {}),
          }
          : { outcome: esito.outcome };
        const messaggio = pinRifiutato
          ? `vl root reservation not obtained: pin ${esito.component || 'not qualified'} `
            + `for ${esito.platform || 'unknown platform'} (${esito.code})`
          : `vl root reservation not obtained (${esito.outcome})`;
        throw httpError(code === 'VL_ROOT_COLLISION' ? 409 : 500,
          messaggio, dati, { phase: 'preflight', code });
      }
      vlClaim = { root, owner };
      if (runtimeDisarmed()) {
        await abortPreCreazione();
        throw disarmedError('preflight');
      }
    }
    if (engine.managed) {
      // Generazione del lancio: identifica QUESTA partenza della cella. Uno
      // stato di attivita' che ne porta un'altra appartiene a un lancio
      // precedente e viene scartato — una cella riavviata non eredita il
      // «lavora» di prima. (Dichiarata fuori dal ramo: vedi sopra.)
      const resolved = resolveManagedEngine(engine, cell, {
        ...cfg, home, extraModels: extraModelsFrom(defs),
        capabilityProfiles: defs.capabilityProfiles || null,
        activityGeneration: generazione,
        // Stable owner identity for per-cell vl directories: resolved on THIS
        // node (executor), never from a federated viewer. The SAME value
        // qualified in the preflight: root, catalog, pin and registration
        // see one single identity per launch.
        vlOwnerInstanceId: vlOwnerQualificato,
        // La generazione NON si scrive qui: viaggia negli argv degli hook e nel
        // payload del broker, e a scriverla su disco e' `cell-exec`, dentro la
        // sessione che tmux ha appena creato — quindi solo per chi vince la
        // new-session. Chi perde la corsa scriverebbe una generazione che non e'
        // quella di nessun lancio vivo.
      });
      // Il materializzatore MCP per cella e' FAIL-CLOSED: se il file per cella
      // non si scrive, la cella non parte — mai con la superficie intera dove
      // l'operatore l'ha ristretta.
      if (resolved.mcpCellRefused) {
        await abortPreCreazione();
        throw httpError(500, resolved.mcpCellRefused, null, { phase: 'preflight', code: resolved.mcpCellRefusedCode || 'MCP_CELL_FILE_UNWRITABLE' });
      }
      if (!resolved.ok) {
        await abortPreCreazione();
        const code = engine.managed.client === 'shell' ? 'SHELL_NOT_AVAILABLE' : 'ENGINE_UNCONFIGURED';
        throw httpError(400, `engine managed non configurato (${engine.id}): ${resolved.reason}`, null, { phase: 'preflight', code });
      }
      launchEngine = resolved.engine;
      if (vlClaim && engine.managed.client === 'vl') {
        const rt = (resolved.info && resolved.info.vlRuntime) || {};
        const env = launchEngine.env || {};
        // L'etichetta con cui il CLIENT nasce. `VL_MODEL` porta un SELETTORE
        // di profilo (vl.native) o un modello grezzo (varianti non native), e
        // `-p <profilo>` arriva dall'argv dell'engine. Il probe di readiness
        // deve presentare LA STESSA etichetta dell'host: VL dichiara
        // `verified` solo a etichetta identica, e il probe senza etichetta la
        // risolve dal config della cella (selected.toml/default_profile) —
        // con un `selected.toml` diverso dal modello, l'up finisce in
        // VL_PEER_UNATTESTED (misurato).
        const profiloLancio = rt.selector && typeof rt.selector.profile === 'string' && rt.selector.profile
          ? rt.selector.profile : '';
        const modelloLancio = typeof env.VL_MODEL === 'string' && env.VL_MODEL ? env.VL_MODEL : '';
        if (!rt.binary || !rt.stateDir || !env.XDG_STATE_HOME) {
          await abortPreCreazione();
          throw httpError(500, `contesto host vl non risolto per la cella ${cell.id}`, null,
            { phase: 'preflight', code: 'HOST_UNRESOLVABLE' });
        }
        const pin = pinBinario({
          source: rt.binary, home, owner: vlClaim.owner, cellId: cell.id,
          log: typeof cfg.log === 'function' ? cfg.log : () => {},
        });
        if (!pin.ok) {
          await abortPreCreazione();
          throw httpError(500, `pin del binario vl non creato (${pin.code})`, null,
            { phase: 'preflight', code: 'HOST_UNRESOLVABLE' });
        }
        const contestoBase = {
          launchId: generazione,
          vlBin: rt.binary,
          vlBinSha256: pin.sha256,
          XDG_STATE_HOME: env.XDG_STATE_HOME,
          XDG_DATA_HOME: env.XDG_DATA_HOME,
          XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
          HOME: home,
          uid: typeof process.getuid === 'function' ? process.getuid() : 0,
          serverRoot: vlClaim.root,
          ts: nowMs(),
        };
        sondaHostPre = { bin: pin.path, env: envDalRecord(contestoBase) };
        // Peer/stop capability preflight BEFORE the spawn: the
        // binario PINNATO deve dichiarare entrambe le capacità versionate
        // (host_peer_identity_v1, host_stop_expected_v1) e il support
        // dell'osservazione del peer. Sono fatti del binario, non dell'host:
        // lo status li porta anche a host assente. Senza una di queste il
        // lancio è RIFIUTATO in modo visibile, prima di qualunque effetto
        // (zero spawn, zero contesto, claim rilasciata): nessun fallback su
        // un binario che non può attestare il processo che fermerebbe.
        // NodeId e owner restano distinti dall'identità del processo host.
        // Assenza della root reale, dopo la claim. host-v1 non si crea.
        // L'impronta si ricontrolla dopo la sonda e ancora prima dello spawn.
        const baseCella = vlCellBaseDir(home, vlClaim.owner, cell.id);
        improntaRadice = qualificaAssenzaRadice(vlClaim.root, baseCella);
        if (!improntaRadice || improntaRadice.esito === 'rifiutata') {
          await abortPreCreazione();
          throw httpError(500,
            `radice host vl non qualificabile per la cella ${cell.id} (${improntaRadice && improntaRadice.code}): avvio rifiutato`,
            null, { phase: 'preflight', code: 'HOST_UNRESOLVABLE' });
        }
        // Radice reale assente: la capacità si legge su una root usa e getta.
        // serverRoot della claim resta la root reale.
        let sonda = null;
        if (improntaRadice.esito === 'assente') {
          sonda = vlHostStop.preparaSondaRadice();
          if (!sonda.ok) {
            let residuo = '';
            if (sonda.baseDev != null && sonda.baseIno != null) {
              if (!vlHostStop.pulisciSondaRadice(sonda)) residuo = sonda.base || '';
            } else if (sonda.residuo || sonda.base) {
              residuo = sonda.residuo || sonda.base;
            }
            await abortPreCreazione();
            throw httpError(500,
              `sonda di capacita' vl non preparabile per la cella ${cell.id} (${sonda.code})${residuo ? `: residuo ${residuo}` : ''}: avvio rifiutato`,
              residuo ? { residuo: true } : null, { phase: 'preflight', code: 'VL_PEER_STOP_UNSUPPORTED' });
          }
        }
        let capacita;
        let sondaPulita = true;
        try {
          capacita = await verificaCapacitaPeerStop({
            bin: pin.path, env: envDalRecord(contestoBase),
            root: sonda ? sonda.dir : vlClaim.root,
          });
        } finally {
          if (sonda) sondaPulita = vlHostStop.pulisciSondaRadice(sonda);
        }
        if (!sondaPulita) {
          await abortPreCreazione();
          throw httpError(500,
            `sonda di capacita' vl non ripulita per la cella ${cell.id}: avvio rifiutato`,
            null, { phase: 'preflight', code: 'VL_PEER_STOP_UNSUPPORTED' });
        }
        const dopoSonda = qualificaAssenzaRadice(vlClaim.root, baseCella);
        if (!stessaImprontaRadice(improntaRadice, dopoSonda)) {
          await abortPreCreazione();
          throw httpError(500,
            `radice host vl cambiata durante la sonda per la cella ${cell.id}: avvio rifiutato`,
            null, { phase: 'preflight', code: 'HOST_UNRESOLVABLE' });
        }
        improntaRadice = dopoSonda;
        if (!capacita.ok) {
          await abortPreCreazione();
          throw httpError(500,
            `binario vl senza capacita' peer/stop per la cella ${cell.id} (${capacita.motivo}): avvio rifiutato`,
            { motivo: capacita.motivo }, { phase: 'preflight', code: 'VL_PEER_STOP_UNSUPPORTED' });
        }
        // La root temporanea qualifica solo il binario. Un host vivo li' non
        // e' l'assenza della root reale e non autorizza lo spawn.
        if (sonda && capacita.stato.state !== 'none') {
          await abortPreCreazione();
          throw httpError(500,
            `sonda di capacita' vl su root temporanea non e' none per la cella ${cell.id}: avvio rifiutato`,
            { motivo: 'probe' }, { phase: 'preflight', code: 'VL_PEER_STOP_UNSUPPORTED' });
        }
        const contesto = contestoIniziale(contestoBase);
        try {
          scriviContesto(rt.stateDir, contesto);
        } catch (_) {
          await abortPreCreazione();
          throw httpError(500, `contesto host vl non scrivibile per la cella ${cell.id}`, null,
            { phase: 'preflight', code: 'HOST_UNRESOLVABLE' });
        }
        // The launch can call itself successful only with the peer host
        // identity REGISTERED in the context (verified, by
        // binario pinnato). I dati per farlo — quando sara' il momento, a
        // lancio gia' partito — si fissano qui: binario PINNATO, root della
        // claim, contesto v2 appena scritto e owner (l'instanceId del nodo,
        // che nella tuple registrata distingue il record di QUESTO lancio).
        vlRegistrazione = {
          bin: pin.path,
          root: vlClaim.root,
          stateDir: rt.stateDir,
          contesto,
          owner: vlClaim.owner,
          // Etichetta del profilo del LANCIO (vuota se il lancio non ne
          // dichiara una) e modello grezzo consegnato come VL_MODEL: servono
          // alla registrazione del peer per presentare la stessa etichetta
          // dell'host.
          profile: profiloLancio,
          vlModel: modelloLancio,
        };
      }
      // Qui si porta FUORI dal ramo il solo dato che serve al payload: dove e
      // con quale generazione il supervisore dovra' PUBBLICARLA su disco e
      // dichiarare l'uscita del client.
      if (resolved.activityDir) activityCanale = { dir: resolved.activityDir, generation: generazione };
      // A vl cell whose runtime cannot hold the per-cell prompt
      // (VL_SYSTEM_APPEND_FILE, 0.3.1+) DEGRADES by declaring it — same
      // shape as readinessDegraded: the cell starts without its own identity
      // and the operator sees it (log here + flag in the result, consumed by the UI).
      // Never in silence: a silent start without the prompt is the defect
      // this closes.
      if (launchEngine.vlPromptDegraded) {
        const log = typeof cfg.log === 'function' ? cfg.log : console.warn;
        log(`fleet vl ${cell.id}: ${launchEngine.vlPromptDegraded}`);
      }
      // L'authority e' configurata ma non e' costruibile — il child non
      // partirebbe con un'identita' verificabile, quindi non parte affatto.
      // Prima si esportava REQUIRED=0 con una riga di log: la cella si avviava
      // standalone e il degrado si scopriva solo leggendo il log.
      const refusal = identityLaunchRefusal(launchEngine);
      if (refusal) {
        await abortPreCreazione();
        throw httpError(refusal.status, refusal.message, null,
          { phase: 'preflight', code: refusal.code });
      }
    }

    // Canale attivita' per gli engine a LAUNCHER (custom): la directory e' del
    // supervisore, non degli hook del client — questi engine non ne hanno, ma
    // la dichiarazione di uscita, il selettore del lancio e la ragione
    // terminale su file valgono lo stesso. Stessa directory per sessione che
    // usano gli hook managed (filesRoot/<sessione>): il lettore e' unico.
    // L'opt-out `activityHooks: false` resta dell'operatore e vale per tutti.
    if (!activityCanale && cfg.activityHooks !== false
      && typeof cell.tmuxSession === 'string' && cell.tmuxSession) {
      const activityRoot = filesRootDi(cfg);
      if (activityRoot) activityCanale = { dir: path.join(activityRoot, cell.tmuxSession), generation: generazione };
    }

    // Canale DEDICATO del record dell'esito della consegna del prompt:
    // indipendente dagli hook del cliente. La durabilita' di
    // quell'esito e' responsabilita' del supervisore, quindi il canale esiste
    // SEMPRE — anche con `activityHooks: false` — quando il riferimento privato
    // e' qualificabile (root dei file + sessione); se non lo e', non lo si
    // inventa: nessuna directory indovinata, nessun fallback al canale
    // attivita'. Stessa directory per sessione dei record esistenti; l'identita'
    // e' il LANCIO (che qui si genera), il campo della generazione del
    // supervisore viaggia nel record, non nel canale.
    let promptOutcomeCanale = null;
    if (typeof cell.tmuxSession === 'string' && cell.tmuxSession) {
      const promptRoot = filesRootDi(cfg);
      if (promptRoot) promptOutcomeCanale = { dir: path.join(promptRoot, cell.tmuxSession), launchId: generazione };
    }

    // (2) trust del command PRIMA di lanciare
    const trust = validateCommandTrust(launchEngine.command);
    if (!trust.ok) {
      await abortPreCreazione();
      throw httpError(400, `command non trusted (${launchEngine.command}): ${trust.reason}`, null, { phase: 'preflight', code: 'COMMAND_UNTRUSTED' });
    }
    // (3) cwd reale sotto la home
    const realCwd = resolveCwd(cell.cwd, home);
    if (!realCwd) {
      await abortPreCreazione();
      throw httpError(400, `cwd non valida (deve esistere sotto la home): ${cell.cwd}`, null, { phase: 'preflight', code: 'CWD_INVALID' });
    }

    // Consumo del marcatore «sessione nuova» (managed-vl e adattatori dichiaranti):
    // il marcatore persistente si consuma qui, atomicamente (rename), DOPO tutti
    // i preflight completi (risoluzione definizione, trust, cwd, manifest capacita
    // del launcher) e PRIMA del commit dell'autorita', del ticket e dello spawn.
    // Un fallimento preflight (trust, cwd, manifest rotto/assente/hash errato, engine mutato non dichiarante)
    // rifiuta il lancio con 400 lasciando il marcatore in stato pending (zero spawn, zero ticket).
    const newSessionStatus = vlNewSessionStatus({ home, cellId: cell.id });
    if (newSessionStatus.state === 'pending') {
      const isOtherManaged = !!(launchEngine.managed && launchEngine.managed.client !== 'vl');
      if (!isOtherManaged) {
        if (!isVlNewSessionSupported(launchEngine)) {
          await abortPreCreazione();
          throw httpError(400,
            `richiesta di sessione nuova pendente ma l'engine attuale della cella ${cell.id} non supporta la sessione nuova (definizione mutata o non dichiarante)`,
            null, { phase: 'preflight', code: 'LAUNCHER_UNSUPPORTED' });
        }
        if (launchEngine.newSessionEnv === true) {
          let caps = null;
          try {
            caps = verifyLauncherCaps(launchEngine.command, { home, cellId: cell.id });
          } catch (_) {
            // Il verificatore e' fail-closed per contratto e restituisce soltanto
            // esiti chiusi; se una qualunque eccezione (open, fstat, read,
            // allocazione) gli sfuggisse comunque, il preflight la converte QUI
            // in un rifiuto chiuso e bounded: mai testo dell'eccezione, mai
            // pathname. Il chiamante non dipende dagli errori filesystem che il
            // verificatore decide di sollevare. Marcatore pending, zero ticket.
            await abortPreCreazione();
            throw httpError(400,
              'launcher non compatibile con newSessionEnv: verifica non riuscita',
              null, { phase: 'preflight', code: 'LAUNCHER_UNSUPPORTED' });
          }
          if (!caps.ok) {
            await abortPreCreazione();
            throw httpError(400,
              `launcher non compatibile con newSessionEnv: ${caps.reason}`,
              null, { phase: 'preflight', code: 'LAUNCHER_UNSUPPORTED' });
          }
          if (caps.pinnedPath) {
            launchEngine = { ...launchEngine, command: caps.pinnedPath };
          }
        }
        try {
          const consumed = consumeVlNewSession({ home, cellId: cell.id, now: nowMs() });
          if (consumed.consumed) {
            vlNewSessionApplied = true;
          }
        } catch (e) {
          await abortPreCreazione();
          throw httpError(500, `richiesta sessione nuova non consumabile in sicurezza: ${e.message}`,
            null, { phase: 'preflight', code: 'VL_NEW_SESSION_UNSAFE' });
        }
      }
    }

    // vl bootstrap claim, PER LAUNCH: EVERY launch (`up`: generation 0 of a
    // new supervisor) delivers cell.prompt exactly once, whether the VL host
    // is new or ALREADY existing. The decision is taken HERE, in the
    // preflight (claim root in hand, TUI not yet started) and travels
    // already taken in the payload, keyed by the launchId of this launch.
    // The supervisor recomputes nothing: it delivers ONLY with
    // claim valida a generation 0; i respawn (generation > 0) non riconsegnano
    // mai. L'idoneità NON dipende più da fresh-host/rotazione. Fail-closed su
    // ogni dubbio.
    if (engine.managed && engine.managed.client === 'vl' && vlClaim) {
      vlBootstrapDecision = decideVlBootstrap({
        home,
        ownerInstanceId: vlClaim.owner,
        cellId: cell.id,
        launchId: generazione,
        now: nowMs(),
      });
      if (!vlBootstrapDecision || vlBootstrapDecision.eligible !== true) {
        const log = typeof cfg.log === 'function' ? cfg.log : console.warn;
        log(`fleet vl ${cell.id}: bootstrap saltato (${vlBootstrapDecision ? vlBootstrapDecision.reason : 'claim-unavailable'})`);
      }
    }

    // (3b) AUTORITA' PRIMA, SELETTORE POI. Il REGISTRO del lancio corrente
    // (autorita' di lettura, FUORI dalla directory di sessione: due
    // locazioni indipendenti, primaria + riserva) si committa PRIMA di
    // toccare il selettore: se NESSUNA delle due locazioni accetta la
    // scrittura il lancio e' RIFIUTATO QUI — un'autorita' che non si puo'
    // lasciare in alcun posto durerebbe solo fino al riavvio di questo
    // processo, e il record rimasto su disco (quello del lancio PRECEDENTE)
    // tornerebbe autorevole — e il rifiuto avviene con lo stato visibile del
    // precedente INTATTO: il selettore non e' ancora stato spostato, la sua
    // diagnosi resta coerente e leggibile, ora e dopo un riavvio. Il canale
    // del primo commit e' quello CONSERVATIVO ('none' se il canale attivita'
    // c'e', 'off' se l'operatore l'ha escluso): se la pubblicazione del
    // selettore riesce, un secondo commit porta 'selector'; se quel secondo
    // write fallisce resta 'none', che legge la diagnosi PER IDENTITA' del
    // lancio corrente — comunque corretta, mai il record di un altro lancio.
    // Si scrive per OGNI lancio, anche a canale disattivato: e' il registro
    // del ciclo di vita, non il canale attivita' — porta identita' e stato,
    // mai contenuti, e senza di lui un riavvio non saprebbe che la selezione
    // su disco e' stantia.
    let canaleLancio = 'off';
    if (activityCanale) canaleLancio = 'none';
    if (typeof cell.tmuxSession === 'string' && cell.tmuxSession) {
      const registroRoot = filesRootDi(cfg);
      const log = typeof cfg.log === 'function' ? cfg.log : console.warn;
      if (registroRoot) {
        const esito = { primario: false, riserva: false };
        const registrato = registraLancioCorrente(registroRoot, cell.tmuxSession, {
          launchId: generazione, canale: canaleLancio, ora: nowMs(), esito,
        }) === true;
        if (!registrato) {
          // Rifiuto anche quando l'ordine delle revisioni non e'
          // stabilibile (una copia del registro illeggibile, o un suo record
          // non valido): una scrittura ammessa sopra il solo massimo
          // LEGGIBILE potrebbe restare sotto una revisione nascosta, e la
          // copia tornando leggibile rispristinerebbe un lancio superato.
          // In quel caso nessuna locazione e' stata toccata: lo stato
          // visibile del lancio precedente resta intatto, ora e dopo un
          // riavvio.
          await abortPreCreazione();
          throw httpError(500,
            `registro dei lanci non impegnabile in sicurezza per la cella ${cell.id} (non scrivibile, o ordine delle revisioni non determinabile): lancio rifiutato`,
            null, { phase: 'preflight', code: 'LAUNCH_REGISTRY_UNWRITABLE' });
        }
        if (!esito.primario) {
          log(`nexuscrew fleet: launch registry not written for cell ${cell.id} (primary location; the spare location keeps the current launch identity durable)`);
        } else if (!esito.riserva) {
          log(`nexuscrew fleet: launch registry spare not written for cell ${cell.id}`);
        }
      } else {
        log(`nexuscrew fleet: launch registry not written for cell ${cell.id} (no files root: terminal diagnosis unavailable across restarts)`);
      }
    }

    // SELETTORE del lancio corrente (`launch-current` = questo lancio) e
    // retention dei record terminali, DOPO il commit dell'autorita'. Il
    // selettore lo pubblica QUI — il proprietario del ciclo di vita, dentro
    // il lock per cella (up e' serializzato per cella) — e NON il
    // supervisore: un cell-exec ritardato di un lancio vecchio non ha in
    // mano la selezione di un lancio nuovo e non puo' spostarla, per
    // costruzione. Pubblicato PRIMA dello spawn: nella transizione la
    // diagnosi e' assente (il lancio nuovo non ha ancora una ragione), mai
    // quella del lancio precedente spacciata per attuale. Selettore non
    // pubblicabile: dichiarazione esplicita e rimozione ONESTA del vecchio,
    // con l'ESITO CONTROLLATO — se anche la rimozione fallisce, il selettore
    // rimasto su disco e' quello del lancio precedente e non verra' MAI
    // mostrato come attuale: lo stato del canale ('none', gia' registrato)
    // lo dice e il lettore non lo tocca. Il lancio non si blocca per questo.
    if (activityCanale) {
      const log = typeof cfg.log === 'function' ? cfg.log : console.warn;
      const pubblicato = pubblicaSelettoreLancio(activityCanale.dir, activityCanale.generation) === true;
      if (pubblicato) {
        canaleLancio = 'selector';
        // Upgrade del canale nel registro, da 'none' a 'selector': il
        // commit dell'autorita' c'e' gia', questo affina COME si legge. Se
        // l'upgrade fallisce (nessuna locazione accetta) resta 'none' —
        // lettura per identita', corretta lo stesso — e il fallimento e'
        // dichiarato: mai un canale preteso che su disco non c'e'.
        const registroRoot = filesRootDi(cfg);
        if (registroRoot && typeof cell.tmuxSession === 'string' && cell.tmuxSession) {
          const esitoUpgrade = {};
          const aggiornato = registraLancioCorrente(registroRoot, cell.tmuxSession, {
            launchId: generazione, canale: 'selector', ora: nowMs(), esito: esitoUpgrade,
          }) === true;
          if (!aggiornato) {
            log(`nexuscrew fleet: launch registry channel not updated for cell ${cell.id} (diagnosis stays bound to the launch identity)`);
          }
        }
      } else {
        log(`nexuscrew fleet: launch selector not published for cell ${cell.id} (terminal diagnosis unavailable)`);
        // Rimozione ONESTA del selettore del lancio precedente, ESITO
        // CONTROLLATO: riuscita = canale pulito (selettore assente);
        // fallita = su disco resta una selezione stantia, che il lettore
        // ignora per costruzione (stato 'none').
        if (rimuoviSelettoreLancio(activityCanale.dir) !== true) {
          log(`nexuscrew fleet: stale launch selector not removable for cell ${cell.id} (previous launch diagnosis not shown)`);
        }
      }
      potaTerminali(activityCanale.dir);
    }
    if (typeof cell.tmuxSession === 'string' && cell.tmuxSession) {
      lanciCorrenti.set(cell.tmuxSession, {
        launchId: generazione, canale: canaleLancio,
        // Fatto del lancio, preso dalla richiesta realmente ammessa: sopravvive
        // a una modifica successiva della definizione (non al riavvio del
        // demone: li' vale la prova del record).
        applicabile: launchEngine.promptMode === 'send-keys' && !!cell.prompt && promptDeliveryApplicable({
          client: engine.managed && typeof engine.managed.client === 'string' ? engine.managed.client : '',
          submit: launchEngine.submit, repromptOff: launchEngine.restartReprompt === false,
        }),
      });
    }

    // (4)+(5) argv diretto (no shell). Every cell goes through the private
    // broker-backed supervisor: credentials never enter tmux state/argv and a
    // client that exits after readiness is restarted with bounded backoff.
    // '-P -F #{pane_id}': tmux stampa il pane id della sessione appena creata,
    // cosi' l'iniezione del prompt bersaglia ESATTAMENTE quel pane (elimina la race
    // di riuso del nome sessione tra waitAlive e paste).
    const readyMs = cfg.launchReadyMs != null ? cfg.launchReadyMs : 500;
    const child = composeClientInvocation(launchEngine, cell);
    let ticket;
    // Punto di impegno del lancio (celle vl): da qui in poi il lancio parte,
    // quindi la pausa minima conta DA ORA. Un fallimento a valle (broker,
    // tmux, readiness) lascia il timestamp: il retry riparte al passo del
    // cooldown, non a raffica — backoff limitato, mai attese arbitrarie.
    if (isVlNewSessionSupported(engine)) {
      vlLastLaunchAt.set(cellId, cooldownNow());
    }
    try {
      let leaseInfo = null;
    // La modalità operativa dichiarata con manager ASSENTE è un errore di
    // costruzione, non il percorso legacy dei caller diretti: il lancio
    // rifiuta prima del ticket e di ogni effetto, senza degradare a un
    // payload senza supervisione.
    if (cellLeaseRequired && !leaseManager) {
      await abortPreCreazione();
      throw httpError(500,
        `lancio rifiutato per la cella ${cell.id}: modalità operativa senza lease manager, supervisione non dichiarabile`,
        null, { phase: 'launch-broker', code: 'LEASE_MANAGER_MISSING' });
    }
    if (leaseManager) {
      try { leaseInfo = await leaseManager.track(cell.id); } catch (_) { leaseInfo = null; }
    }
    // Supervisione operativa obbligatoria: se la lease non si può armare, il
    // lancio non parte — il rifiuto precede il ticket e ogni effetto, col
    // cleanup pre-creazione degli altri rifiuti. Nessun payload senza lease.
    if (cellLeaseRequired && leaseManager && !leaseInfo) {
      await abortPreCreazione();
      throw httpError(500,
        `lancio rifiutato per la cella ${cell.id}: lease non armabile nel manager, supervisione operativa obbligatoria`,
        null, { phase: 'launch-broker', code: 'LEASE_ARM_FAILED' });
    }
    const identity = identityMode === 'authority' && identityAuthority ? {
      audience: cfg.identityAudience || cfg.fleet?.identity?.audience || 'nexuscrew-lease',
      daemonBootId: identityDaemonBootId,
      connectionId: `${cell.id}-${crypto.randomBytes(8).toString('hex')}`,
      subject: {
        ownerInstanceId: identityOwnerInstanceId,
        cellId: cell.id,
        incarnationId: crypto.randomBytes(16).toString('hex'),
        launchEpoch: leaseInfo ? leaseInfo.launchEpoch : crypto.randomBytes(8).toString('hex'),
      },
    } : undefined;
    if (identity && leaseManager && typeof leaseManager.setLaunchSubject === 'function'
      && leaseManager.setLaunchSubject(cell.id, identity.subject) !== true) {
      await abortPreCreazione();
      throw httpError(500, 'identity launch subject non registrabile', null, {
        phase: 'launch-broker', code: 'IDENTITY_SUBJECT_UNAVAILABLE',
      });
    }
    // Canale di controllo: il token di questo lancio nasce qui e vive
    // SOLO nel payload (consegnato dal broker autenticato dal nonce one-shot)
    // e nel coordinatore. Il lease manager ne tiene l'HASH: i frame di
    // controllo in ingresso sono ammessi solo con la prova dell'hash.
    let controlChannel = null;
    if (leaseManager && typeof leaseManager.armControl === 'function') {
      const controlToken = crypto.randomBytes(32).toString('hex');
      const armed = leaseManager.armControl(cell.id, { launchId: generazione, token: controlToken });
      if (armed) controlChannel = { launchId: generazione, token: controlToken };
    }
    // Stessa regola per il canale di controllo: un manager che non può armare
    // il protocollo di stop del supervisore non manda in vita nessun lancio
    // operativo. Anche qui il rifiuto precede il ticket.
    if (cellLeaseRequired && leaseManager && !controlChannel) {
      await abortPreCreazione();
      throw httpError(500,
        `lancio rifiutato per la cella ${cell.id}: canale di controllo non armabile, supervisione operativa obbligatoria`,
        null, { phase: 'launch-broker', code: 'CONTROL_ARM_FAILED' });
    }
    // Budget EFFETTIVI della consegna del prompt, calcolati UNA volta e usati
    // sia dal payload sia dal tetto dell'osservatore diagnostico: una sola
    // sorgente, nessuna ricomposizione da cfg.
    budgetPrompt = launchEngine.promptMode === 'send-keys' && cell.prompt ? {
      readyMs: Math.max(0, Math.min(30000, Number(cfg.sendKeysReadyMs) || readyMs)),
      readyWaitMs: normalizzaAttesaBootstrap(cfg.bootstrapReadyWaitMs).value,
      mcpReadiness: engine.managed && engine.managed.client === 'claude'
        ? buildMcpReadinessPayload(cell, realCwd, home, cfg) : null,
    } : null;
    if (runtimeDisarmed()) {
      await abortPreCreazione();
      throw disarmedError('launch-broker');
    }
    ticket = await launchBroker.issue({
        command: child.command,
        args: child.args,
        env: {
          // Base ereditata delle celle interattive: TERM di ripiego e niente
          // NO_COLOR/FORCE_COLOR non scelti. Poi l'env dell'engine, che vince.
          ...baseEreditataCella(minimalEnv()),
          ...launchEngine.env,
          MCP_DEVICE: `${String(cell.id).toLowerCase()}-agent`,
          NEXUSCREW_MCP_SESSION: cell.tmuxSession,
        },
        ...(identity ? { identity } : {}),
        // La decisione sul canale viaggia col payload: il supervisore non la
        // ricalcola (era il punto in cui i due potevano divergere).
        ...(typeof launchEngine.identityChannel === 'boolean'
          ? { identityChannel: launchEngine.identityChannel } : {}),
        ...(leaseInfo ? { lease: { cellId: cell.id, launchEpoch: leaseInfo.launchEpoch, stablePath: leaseInfo.stablePath } } : {}),
        // Token del canale di controllo del ciclo di stop: nel payload (canale
        // del nonce one-shot), mai nel child env, mai nel lease manager in chiaro.
        ...(controlChannel ? { control: controlChannel } : {}),
        // Canale di attivita' verso il supervisore: il riavvio del client
        // avviene DENTRO lo stesso lancio, quindi la generazione non cambia e
        // l'unico modo di invalidare lo stato del client morto e' che sia
        // cell-exec a dichiararlo. Presente solo dove gli hook sono davvero
        // iniettati (`activityDir` lo dice): senza canale non c'e' niente da
        // invalidare.
        ...(activityCanale ? { activity: activityCanale } : {}),
        // Canale del record del prompt: SEMPRE presente quando il riferimento
        // privato e' qualificabile, hooks attivi o no (l'esito della
        // consegna supervisionata non dipende dagli hook del client). Il
        // supervisore lo valida alla ricezione; assente = chiamante vecchio.
        ...(promptOutcomeCanale ? { promptOutcome: promptOutcomeCanale } : {}),
        // Sessione nuova esplicita (vl): la decisione viaggia GIÀ PRESA nel
        // payload, il supervisore non la ricalcola e non rilegge mai il
        // marcatore. cell-exec applica la sessione nuova SOLO alla generazione 0
        // (tramite env per launcher-env o argv --new per managed-vl): i suoi
        // restart non ripetono la rotazione.
        ...(vlNewSessionApplied ? { vlNewSession: true } : {}),
        ...(launchEngine.newSessionEnv === true ? { newSessionTransport: 'launcher-env' } : {}),
        supervise: {
          enabled: !launchEngine.shellOneShot,
          initialReadyMs: Math.max(50, Math.min(30000, Number(readyMs) || 500)),
          restartDelayMs: Math.max(50, Math.min(60000, Number(cfg.cellRestartDelayMs) || 1000)),
          maxRestartDelayMs: Math.max(100, Math.min(300000, Number(cfg.cellMaxRestartDelayMs) || 60000)),
          resetAfterMs: Math.max(1000, Math.min(3600000, Number(cfg.cellRestartResetMs) || 30000)),
          rapidWindowMs: Math.max(1000, Math.min(3600000, Number(cfg.cellRapidWindowMs) || 60000)),
          maxRapidRestarts: Math.max(1, Math.min(100, Number(cfg.cellMaxRapidRestarts) || 8)),
          // Tetto cumulativo di restart del burst (oltre gen0): clamped agli
          // stessi bounds di validSupervise, default 12.
          maxTotalRestarts: Math.max(1, Math.min(200, Number(cfg.cellMaxTotalRestarts) || 12)),
        },
        ...(launchEngine.promptMode === 'send-keys' && cell.prompt ? {
          restartPrompt: {
            tmuxBin,
            tmuxSession: cell.tmuxSession,
            prompt: cell.prompt,
            readyMs: budgetPrompt.readyMs,
            // kimi.*, ALL claude.* and vl.* have at-most-once classified
            // delivery; custom send-keys engines keep the legacy reinject
            // without Enter (0.8.47).
            client: engine.managed && (engine.managed.client === 'kimi' || engine.managed.client === 'claude' || engine.managed.client === 'vl')
              ? engine.managed.client : '',
            // vl only: the claim decision, ALREADY TAKEN in the preflight.
            // eligible true = incarico di consegnare il bootstrap a generation 0;
            // eligible false = skip esplicito a OGNI generazione, motivo bounded,
            // pubblicato subito (nessuna attesa readiness, nessun timeout fittizio).
            ...(engine.managed && engine.managed.client === 'vl' ? {
              vlBootstrap: {
                eligible: !!(vlBootstrapDecision && vlBootstrapDecision.eligible === true),
                reason: (vlBootstrapDecision && vlBootstrapDecision.reason) || 'no-proof',
                ...(vlBootstrapDecision && vlBootstrapDecision.eligible === true && vlBootstrapDecision.claimPath ? {
                  claimPath: vlBootstrapDecision.claimPath,
                } : {}),
              },
            } : {}),
            // Opt-in submit ('enter'): il supervisore deve applicare lo STESSO contratto ai
            // restart (generazioni > 0). Decide la definizione, non il
            // supervisore: qui viaggia gia' preso.
            ...(launchEngine.submit === 'enter' ? { submit: true } : {}),
            // Policy di reinvio (restartReprompt): viaggia DENTRO il payload
            // validato e vale SOLO per le generazioni > 0. `false` = nessun
            // reinvio ai restart, e la consegna della generazione 0 passa al
            // supervisore (paste delimitato senza Enter). Assente/`true` =
            // comportamento di oggi, chiave non scritta.
            ...(launchEngine.restartReprompt === false ? { reprompt: false } : {}),
            readyWaitMs: budgetPrompt.readyWaitMs,
            // Gate readiness MCP solo per le claude.* (budget composto col
            // readyWaitMs: tetto MCP dal launch, avvio degradato visibile).
            ...(budgetPrompt.mcpReadiness ? { mcpReadiness: budgetPrompt.mcpReadiness } : {}),
          },
        } : {}),
      });
    if (runtimeDisarmed()) {
      try { await launchBroker.revoke?.(ticket.nonce); } catch (_) {}
      await abortPreCreazione();
      throw disarmedError('launch-broker');
    }
    } catch (brokerErr) {
      // Un rifiuto STRUTTURATO lanciato da questo blocco passa com'è: ha già
      // il proprio codice chiuso e il proprio cleanup pre-creazione, e il
      // catch non lo traveste da guasto del broker.
      if (brokerErr && typeof brokerErr.fleetCode === 'string' && brokerErr.fleetCode) {
        throw brokerErr;
      }
      const bmsg = String((brokerErr && brokerErr.message) || brokerErr);
      const bcode = /too large/i.test(bmsg) ? 'LAUNCH_BROKER_PAYLOAD'
        : /closed/i.test(bmsg) ? 'LAUNCH_BROKER_CLOSED'
        : /unsafe launch broker/i.test(bmsg) ? 'LAUNCH_BROKER_UNSAFE'
        : 'LAUNCH_BROKER_FAILED';
      const bpublic = bcode === 'LAUNCH_BROKER_PAYLOAD' ? 'launch broker payload rifiutato'
        : bcode === 'LAUNCH_BROKER_CLOSED' ? 'launch broker non disponibile'
        : bcode === 'LAUNCH_BROKER_UNSAFE' ? 'launch broker non sicuro'
        : 'launch broker failed';
      await abortPreCreazione();
      throw httpError(500, bpublic, null, { phase: 'launch-broker', code: bcode });
    }
    const tmuxLaunchEngine = {
      command: process.execPath,
      args: [path.join(__dirname, 'cell-exec.js'), '--socket', ticket.socketPath, '--nonce', ticket.nonce],
      env: {}, promptMode: 'managed-argv',
    };
    const tmuxChild = composeClientInvocation(tmuxLaunchEngine, cell);

    // Staged start: creates the pane with a trusted inert placeholder
    // (cell-hold.js), arms window-local remain-on-exit on the @N, then
    // respawn-pane -k to cell-exec on the exact %N. So remain-on-exit is already
    // ON when the real child can terminate: no vanished window, no
    // NEW_SESSION_FAILED masking the real exit.
    // per id puntati, definitions.js); gli step critici usano gli ID restituiti
    // da tmux ($N/@N/%N). respawn-pane -k preserva il pane ID: il %N catturato
    // qui resta valido per readiness e prompt. Nessuna shell string, nessun
    // command/env/prompt del child nell'argv tmux (solo cell-hold, poi cell-exec
    // via broker). Nessun sleep come sincronizzazione.
    const CELL_HOLD = path.join(__dirname, 'cell-hold.js');
    // Il lancio vive sul server tmux CONDIVISO, una sessione per lancio: il
    // pathname (socketLancio) e' quello che tmux risolve da solo, calcolato da
    // sharedTmuxSocketPath() prima dei preparativi e scritto nel record: stessa
    // fonte, stesso risultato, per ogni superficie senza -S (sessionExists,
    // paste, terminale PWA, `tmux ls`). Nessuna directory da creare: la dir del
    // socket appartiene a tmux. Il server e' garantito vivo e protetto da
    // ensureProtection() (inizio di upSerializzato e, di nuovo, subito prima
    // della creazione qui sotto): una new-session su un socket senza server ne
    // avvierebbe uno nudo, senza exit-empty off e senza l'alias kill-server
    // negato.
    let canaleAperto = null;
    let sessionId = '';
    let windowId = '';
    let paneId = '';

    const cleanupLaunch = async () => {
      const stableSessionId = sessionId || '';
      if (stableSessionId && canaleAperto && !canaleAperto.morto()) {
        // Solo la connessione gia' aperta da questo lancio. Un client nuovo
        // parlerebbe al pathname del socket, che un altro server puo' occupare.
        await canaleAperto.killSession(stableSessionId);
      } else {
        // Senza continuita' dimostrabile non si apre un client tmux e non si
        // risale l'id con un display-message nuovo. La sessione, se c'e', resta
        // dov'e': traccia dichiarata, nessun comando distruttivo.
        const log = typeof cfg.log === 'function' ? cfg.log : console.warn;
        log(`fleet cleanup del lancio fallito per ${cell.id}: nessun canale posseduto, nessuna sessione fermata`);
      }
      // Dopo l'inizio della creazione la lease non si scioglie MAI qui:
      // «non ho ricevuto la risposta» non e' «la sessione non esiste», e la
      // risposta persa dopo la materializzazione e' indistinguibile da un
      // rifiuto netto. Il record incerto resta come traccia durevole e la
      // barriera della root si scioglie solo con una prova correlata di
      // chiusura (down), mai da una variabile che dice solo «ho ricevuto o
      // no una risposta». Prima che la creazione INIZI il rilascio resta
      // lecito: nessuna sessione puo' essere nata.
      const trattieni = !rifiutoProvato
        && (sessioneCreata || creazioneIniziata || creatingIncerto)
        && (vlClaim || !canaleAperto);
      // Fine lancio = revoca del ticket di controllo: nessun frame del canale
      // e' piu' ammesso per questo launchId.
      if (leaseManager && typeof leaseManager.revokeControl === 'function') {
        try { leaseManager.revokeControl(cell.id); } catch (_) {}
      }
      if (canaleAperto) {
        canaleAperto.chiudi();
        canaliControllo.delete(cell.tmuxSession);
        canaleAperto = null;
      }
      try { await launchBroker.revoke?.(ticket.nonce); } catch (_) { /* best-effort */ }
      // Il lancio e' chiuso senza barriere da tenere: claim esatta, poi il
      // record del nostro lancio. Altrimenti il record resta com'e'.
      if (!trattieni) await abortPreCreazione();
    };

    // ── Rollback POSSSEDUTO di una readiness VL fallita ──────────────────────
    //
    // Il cleanup generico fermava la sola sessione posseduta: il supervisore
    // sopravviveva al SIGHUP e l'host VL (figlio di systemd) restava vivo —
    // coppia orfana, record attested bloccato in materialization-unknown.
    // Questo rollback e' un'operazione POSSSEDUTA del lancio, dentro il lock
    // della stessa up: una deadline totale e scadenze di fase; ferma il
    // supervisore col controllo attestato (frame stop correlato, reason
    // readiness-rollback), prova l'uscita e l'assenza FINALE sul canale
    // posseduto, e solo con TUTTI i fatti chiude host, claim e commit con UNA
    // sola chiamata (chiudiHostPoiLease) piu' commit verificato. Ogni altro
    // esito e' incompleto con diagnosi bounded: unknown non si promuove mai,
    // nessun orfano dichiarato assente. Le deadline viaggiano ALLE funzioni
    // con effetti (mai race-per-ignorare); fence e residuo si ricontrollano
    // prima di OGNI effetto; le promise tardive sono dati scartati dai gate.
    const rollbackReadiness = async ({ registrazione } = {}) => {
      const TOTALE = Number.isSafeInteger(cfg.readinessRollbackMs)
        && cfg.readinessRollbackMs >= 200 && cfg.readinessRollbackMs <= 60000
        ? cfg.readinessRollbackMs : READINESS_ROLLBACK_MS_DEFAULT;
      const inizio = cooldownNow();
      const scadenzaTotale = inizio + TOTALE;
      const scadenzaTempi012 = inizio + Math.floor(0.6 * TOTALE);
      const residuoFase = () => scadenzaTempi012 - cooldownNow();
      const residuoTotale = () => scadenzaTotale - cooldownNow();
      const rb = {
        incompleto: true, supervisor: 'no-control', session: 'not-killed',
        host: 'identity-unknown', claim: 'held', record: 'kept', deadlineMs: TOTALE,
      };
      const logRb = typeof cfg.log === 'function' ? cfg.log : () => {};
      const targetRoot = filesRootDi(cfg);
      const percorso = creaPercorsoRiconciliazione(cell, { scadenzaTotale });

      // TEMPO 0 — fotografia e fence del record del lancio (byte, sha256,
      // launchId, fase). `inalterato` e' ricontrollata prima di OGNI effetto
      // correlato; un record non nostro rende la fence impossibile e blocca
      // frame stop, retry, host e commit.
      let foto = null;
      let recordLancio = null;
      if (targetRoot) {
        const letto = launchTarget.leggi(targetRoot, cell.tmuxSession);
        if (letto && letto.stato === 'presente' && letto.record
          && letto.record.launchId === generazione) {
          recordLancio = letto.record;
          foto = percorso.fotografa(letto);
        } else if (letto && letto.stato === 'indeterminato') {
          rb.record = 'illeggibile';
        }
      }
      const fenceOk = () => !!foto && percorso.inalterato(foto);

      // Diagnosi REALE del record dopo il commit (mai un kept per
      // definizione): journal, quarantena e byte letti dal disco — l'unlink
      // PUO' precedere un fsync fallito e "commit non ok" non implica "record
      // al suo posto". La ripresa e' SOLO completaCommitPendente esistente.
      const diagnosizzaCommit = (commit) => {
        if (commit && commit.ok === true) {
          return commit.journalResiduo === true ? 'commit-incompleto' : 'closed';
        }
        const g = launchTarget.leggiGrezzo(targetRoot, cell.tmuxSession);
        if (g.stato === 'indeterminato') return 'illeggibile';
        let journalPendente = false;
        try {
          fs.statSync(launchTarget.percorsoJournal(targetRoot, cell.tmuxSession));
          journalPendente = true;
        } catch (_) { /* assente */ }
        if (journalPendente) return 'commit-incompleto';
        if (g.stato === 'assente') {
          try {
            fs.statSync(launchTarget.percorsoQuarantena(targetRoot, cell.tmuxSession, foto.launchId));
            return 'moved';
          } catch (_) { return 'commit-incompleto'; }
        }
        // presente: byte-identico alla foto = kept; diverso = non piu' nostro
        return g.sha256 === foto.sha256 ? 'kept' : 'moved';
      };

      // TEMPO 3bis — retry del contesto per BYTES (motivo persistenza).
      // Classifica SOLO confrontando i byte del disco con le serializzazioni
      // attese del PROPRIO lancio (pending scritto in preflight, completo
      // restituito dal probe): ENOENT e ogni altro stato osservato sono
      // osservazioni sotto fence, NON provenienze — il contesto non nostro
      // non si tocca. Fence (record e pin) riverificata prima di scrivere.
      const retryPersistenzaContesto = async (reg) => {
        if (!vlRegistrazione || !fenceOk()) return false;
        const pin = verificaPin(vlRegistrazione.bin,
          vlRegistrazione.contesto && vlRegistrazione.contesto.vlBinSha256);
        if (!pin || !pin.ok) return false;
        const stateDir = vlRegistrazione.stateDir;
        const bytes = vlHostStop.leggiBytesContesto(stateDir);
        if (!bytes || bytes.errore) return false; // assente/illeggibile: intatto
        const attesoPending = Buffer.from(JSON.stringify(vlRegistrazione.contesto), 'utf8');
        const completo = reg && reg.record ? reg.record : null;
        const attesoCompleto = completo ? Buffer.from(JSON.stringify(completo), 'utf8') : null;
        if (attesoCompleto && bytes.equals(attesoCompleto)) {
          // COMPLETO PROPRIO (rename avvenuto, un fsync dopo e' fallito):
          // NESSUNA riscrittura — durabilita' riqualificata con le primitive
          // del modulo (catena, fsync del file sul descriptor, fsync dir) e
          // rilettura per confronto PRIMA di procedere.
          const r = vlHostStop.riqualificaContesto(stateDir);
          return !!(r && !r.errore && Buffer.isBuffer(r) && r.equals(attesoCompleto));
        }
        if (bytes.equals(attesoPending)) {
          // PENDING PROPRIO: UNA scrittura completa con la disciplina piena
          // di scriviContesto (tmp wx 0600, fsync, rename, fsync dir, catena),
          // poi rilettura e confronto byte per byte.
          if (!completo || !attesoCompleto) return false;
          try { scriviContesto(stateDir, completo); } catch (_) { return false; }
          const dopo = vlHostStop.leggiBytesContesto(stateDir);
          return !!(dopo && !dopo.errore && Buffer.isBuffer(dopo) && dopo.equals(attesoCompleto));
        }
        return false; // straniero, altro launchId, corrotto: intatto
      };

      // TEMPO 1 — stop del supervisore col controllo attestato del lancio.
      // Gate a QUATTRO condizioni (armato, connesso, launchId nostro, API
      // presenti) PIU' fence e residuo di fase: senza una di queste il tempo 1
      // e' dichiarato non disponibile (supervisor:'no-control'), zero frame.
      const gateControllo = !!(leaseManager
        && typeof leaseManager.controlArmato === 'function' && leaseManager.controlArmato(cell.id)
        && typeof leaseManager.controlConnesso === 'function' && leaseManager.controlConnesso(cell.id)
        && typeof leaseManager.controlLaunchId === 'function'
        && leaseManager.controlLaunchId(cell.id) === generazione
        && typeof leaseManager.sendControl === 'function'
        && typeof leaseManager.ascoltaControl === 'function'
        && typeof leaseManager.attendiUscita === 'function');
      let esito = null;
      let fermataPartita = false;
      if (gateControllo && fenceOk() && residuoFase() > 0) {
        const prep = await attendiPreparazione({
          leaseManager, cellId: cell.id, launchId: generazione,
          monoNow: cooldownNow, deadlineAt: scadenzaTempi012,
        });
        if (prep && prep.outcome === 'prepared' && residuoFase() > 0 && fenceOk()) {
          fermataPartita = true;
          esito = await attendiFermataGruppo({
            leaseManager, cellId: cell.id, launchId: generazione,
            monoNow: cooldownNow, deadlineAt: scadenzaTempi012,
            graziaMs: Math.max(0, residuoFase() - 200),
            reason: 'readiness-rollback',
            attendiUscita: () => leaseManager.attendiUscita(cell.id, {
              launchId: generazione,
              panePid: recordLancio && recordLancio.panePid,
              starttime: recordLancio && recordLancio.paneStarttime,
              timeoutMs: Math.max(0, residuoFase() - 200),
            }),
            // Attestazione della sessione SUL canale posseduto, DOPO la prova
            // di uscita (la gemella del down). Nessun censimento /proc: i
            // fatti che servono sono gia' in classificaEsito (API reale:
            // uscito, attestato, motivoUscita — nessun campo interno letto).
            verificaSessioneAssente: () => {
              // Residuo RILETTO qui, al momento che avvia la lettura: fra il
              // gate della fase e questo punto il tempo e' passato.
              const residuo = residuoFase();
              return residuo > 0
                ? attestazioneAssenzaCanale(canaleAperto, sessionId, residuo)
                : Promise.resolve(false);
            },
          });
        }
      }
      const uscitoProven = !!(esito && esito.uscito === true);
      if (fermataPartita) {
        if (uscitoProven) {
          rb.supervisor = 'stopped';
        } else {
          rb.supervisor = 'unproven';
          if (esito && typeof esito.motivoUscita === 'string' && esito.motivoUscita) {
            rb.motivoUscita = esito.motivoUscita;
          }
        }
      }

      // TEMPO 2 — uscita e assenza FINALE sul canale posseduto. Nessun gate
      // richiede una PRE-assenza: con remain-on-exit la sessione e' presente
      // all'ingresso, viene pulita per ID sulla connessione posseduta e poi
      // attestata. Se l'assenza e' gia' attestata dal modulo NESSUN kill.
      const canalePosseduto = () => !!(sessionId && canaleAperto
        && typeof canaleAperto.morto === 'function' && !canaleAperto.morto());
      if (esito && esito.attestato === true) {
        // Caso A — uscita provata E assenza osservata dal modulo dopo la
        // prova: l'assenza qualificata finale E' questa.
        rb.session = 'absent-attested';
      } else if (uscitoProven) {
        // Caso B — uscita provata, assenza non attestata dal modulo: prima
        // lettura DIAGNOSTICA (un fatto, non un gate), poi pulizia posseduta.
        // Ogni lettura e ogni kill portano il RESIDUO della fase: a budget
        // consumato non si aprono finestre nuove e l'esito resta «non
        // attestata», mai una promozione.
        const diag = await attestazioneAssenzaCanale(canaleAperto, sessionId, residuoFase());
        if (diag === true) {
          rb.session = 'absent-attested'; // assenza conclusa: nessun kill inutile
        } else if (canalePosseduto() && (!foto || fenceOk()) && residuoFase() > 0) {
          try {
            await canaleAperto.killSession(sessionId, Math.min(residuoFase(), 5000));
          } catch (_) { /* posseduta */ }
          const finale = await attestazioneAssenzaCanale(canaleAperto, sessionId, residuoFase());
          rb.session = finale === true ? 'absent-attested' : 'killed-not-attested';
        } else {
          // canale morto, sessionId non stabile o budget consumato: unknown non
          // si promuove ad assenza e non si manda nessun segnale tardivo.
          rb.session = 'not-attested';
        }
      } else {
        // Uscita NON provata o tempo 1 non disponibile: la pulizia posseduta
        // resta lecita (comportamento di oggi) MA non conta come prova, e
        // anche qui il budget e' quello della fase.
        if (canalePosseduto() && residuoFase() > 0) {
          try {
            await canaleAperto.killSession(sessionId, Math.min(residuoFase(), 5000));
          } catch (_) { /* come cleanupLaunch */ }
          rb.session = 'killed-not-attested';
        } else {
          rb.session = 'not-killed';
        }
      }

      // Seam DI TEST dichiarato (cfg.readinessRollbackSeams): fra il tempo 2
      // e il gate del tempo 3, per iniettare avanzamenti di clock.
      if (cfg.readinessRollbackSeams
        && typeof cfg.readinessRollbackSeams.primaDelTempo3 === 'function') {
        try { cfg.readinessRollbackSeams.primaDelTempo3(); } catch (_) { /* seam */ }
      }

      // TEMPO 3 — host → claim → commit: UNA sola chiamata chiudiHostPoiLease
      // (host + rilascio esatto della claim dietro ancoraValido e budget
      // interni), POI commit, POI verifica. Parte solo con i fatti del tempo
      // 2 completi, fence vera e residuo totale oltre la riserva minima.
      let archiviato = false;
      if (uscitoProven && rb.session === 'absent-attested') {
        if (residuoTotale() < MIN_RESIDUO_CHIUSURA_MS) {
          rb.host = 'deadline'; // gate di non-partenza: NESSUN comando avviato
        } else if (!fenceOk()) {
          rb.host = 'identity-unknown'; // record cambiato in itinere
        } else {
          // Il tempo 3 al sito readiness NON parte mai senza contesto
          // DICHIARABILE (tuple live persistita di QUESTO lancio): per il
          // motivo persistenza il retry per bytes puo' renderlo dichiarabile,
          // per ogni altro motivo (identita' in primis) nessun comando host —
          // un peer non attestabile non diventa un permesso di shutdown.
          let dichiarabile = false;
          if (registrazione && registrazione.motivo === 'persistenza') {
            dichiarabile = await retryPersistenzaContesto(registrazione);
          } else if (vlRegistrazione) {
            try {
              const c = leggiContesto(vlRegistrazione.stateDir);
              dichiarabile = !!(c && !c.errore && c.launchId === generazione
                && c.version === 2 && c.hostIdentity && c.hostIdentity.state === 'live');
            } catch (_) { dichiarabile = false; }
          }
          if (!dichiarabile) {
            rb.host = 'identity-unknown';
          } else if (fenceOk() && residuoTotale() >= MIN_RESIDUO_CHIUSURA_MS) {
            try {
              const hostOutcome = await percorso.chiudiHostPoiLease(
                generazione, 'vl', () => fenceOk());
              rb.host = hostOutcome === 'host-already-stopped' ? 'already-stopped'
                : hostOutcome === 'not-vl' ? 'not-vl' : 'stopped-clean';
              rb.claim = 'released';
              const commit = launchTarget.riconciliaRecord(targetRoot, cell.tmuxSession, {
                launchId: foto.launchId, sha256: foto.sha256, fase: foto.fase,
              });
              rb.record = diagnosizzaCommit(commit);
              archiviato = !!(commit && commit.ok === true);
              rb.incompleto = !archiviato;
            } catch (e) {
              // chiudiHostPoiLease rifiuta con httpError: conversione onesta
              // senza mascherare il 500 di partenza. Il rilascio avviene SOLO
              // dopo esito pulito + fence, quindi i rifiuti host/fence/budget
              // lasciano la claim conservata; CLAIM_UNCERTAIN arriva DOPO un
              // tentativo di rilascio dal destino incerto: claim unknown,
              // mai inventata. Il data porta code e motivoIsolamento: un
              // IDENTITY_UNKNOWN (peer sostituito, isolamento ignoto) e' un
              // fatto DIVERSO da un TIMEOUT dello stop, stesso fleetCode.
              const code = e && e.fleetCode ? e.fleetCode : '';
              const d = (e && e.data) || {};
              if (code === 'CLAIM_UNCERTAIN') {
                rb.host = 'stopped-clean';
                rb.claim = 'unknown';
              } else if (code === 'STOP_UNKNOWN') {
                rb.host = 'deadline'; // budget scaduto prima del rilascio
              } else {
                rb.host = (code === 'HOST_PEER_MISMATCH' || code === 'HOST_PEER_UNKNOWN'
                  || code === 'HOST_EXPECTED_INVALID' || code === 'HOST_IDENTITY_CHANGED'
                  || code === 'HOST_UNRESOLVABLE' || code === 'IDENTITY_UNVERIFIED'
                  || d.code === 'IDENTITY_UNKNOWN' || d.motivoIsolamento)
                  ? 'identity-unknown' : 'not-stopped';
              }
              rb.incompleto = true;
            }
          }
        }
      }

      // Coda di revoca — CORRELATA, sempre eseguita come ultimo passo, dopo
      // tutte le operazioni che dipendono dai canali. Operazioni locali +
      // best-effort esistenti: nessuna attesa nuova, nessun budget consumato.
      // Il controllo si revoca SOLO se il launchId e' ancora il NOSTRO (un
      // control riarmato da un writer non conforme non si spegne) e il canale
      // esce dalla mappa SOLO se l'entry e' ancora il nostro riferimento.
      const trattieni = !rifiutoProvato
        && (sessioneCreata || creazioneIniziata || creatingIncerto)
        && (vlClaim || !canaleAperto);
      try {
        if (leaseManager && typeof leaseManager.revokeControl === 'function') {
          if (typeof leaseManager.controlLaunchId === 'function') {
            if (leaseManager.controlLaunchId(cell.id) === generazione) {
              leaseManager.revokeControl(cell.id);
            }
          } else {
            leaseManager.revokeControl(cell.id); // manager senza correlazione
          }
        }
      } catch (_) { /* best-effort */ }
      if (canaleAperto) {
        try { canaleAperto.chiudi(); } catch (_) { /* best-effort */ }
        if (canaliControllo.get(cell.tmuxSession) === canaleAperto) {
          canaliControllo.delete(cell.tmuxSession);
        }
        canaleAperto = null;
      }
      try { await launchBroker.revoke?.(ticket.nonce); } catch (_) { /* best-effort */ }
      // Mai su pratica gia' in quarantena o su lancio archiviato dal commit.
      if (!trattieni && !archiviato) {
        try { await abortPreCreazione(); } catch (_) { /* best-effort */ }
      }
      logRb(`fleet readiness rollback ${cell.id}: ${JSON.stringify(rb)}`);
      return rb;
    };

    // Creazione della sessione sul canale di controllo posseduto. Dal
    // momento in cui questa chiamata parte, l'esito non e' piu' «la sessione
    // non esiste di certo»: la risposta puo' perdersi dopo la
    // materializzazione. creazioneIniziata marca quel confine per il
    // cleanup: da qui in poi la barriera della root non si scioglie senza
    // prova correlata di chiusura.
    // Sul confine, il server condiviso torna garantito: la protezione
    // all'inizio di upSerializzato puo' essere sopravanzata da una morte del
    // server nelle attese intercorse, e una new-session su socket senza
    // server avvierebbe un server NUDO condiviso con tutte le superfici.
    // Un rifiuto qui percorre lo STESSO cleanup di una creazione rifiutata:
    // il record intent resta alle stesse condizioni, niente resta a meta'.
    if (typeof ensureProtection === 'function') {
      try {
        await ensureProtection();
      } catch (protErr) {
        await cleanupLaunch();
        throw httpError(500,
          `server tmux condiviso non proteggibile per la cella ${cell.id}: ${redactSecrets(String((protErr && protErr.message) || protErr), launchEngine, cell)}`,
          null, { phase: 'new-session', code: 'SHARED_SERVER_UNPROTECTED' });
      }
    }
    // Ultimo await prima dello spawn: la protezione puo' cambiare la root.
    if (improntaRadice) {
      const oraRadice = qualificaAssenzaRadice(vlClaim.root, vlCellBaseDir(home, vlClaim.owner, cell.id));
      if (!stessaImprontaRadice(improntaRadice, oraRadice)) {
        await cleanupLaunch();
        throw httpError(500,
          `radice host vl cambiata prima dello spawn per la cella ${cell.id}: avvio rifiutato`,
          null, { phase: 'new-session', code: 'HOST_UNRESOLVABLE' });
      }
    }
    if (runtimeDisarmed()) {
      await cleanupLaunch();
      throw disarmedError('new-session');
    }
    // `creating` si impegna e si sincronizza PRIMA della new-session. Se il
    // commit non e' attestato la new-session non si invoca: con l'errore
    // prima del rename il record e' ancora `prepared` e si puo' chiudere il
    // lancio; con l'errore DOPO il rename la fase nuova puo' essere gia'
    // visibile, non si torna indietro e la barriera resta.
    const impegnoCreating = launchTarget.avanza(targetRoot, cell.tmuxSession, {
      launchId: generazione, da: 'prepared', a: 'creating', ora: nowMs(),
    });
    if (!impegnoCreating || impegnoCreating.ok !== true) {
      if (impegnoCreating && impegnoCreating.codice === 'scrittura' && impegnoCreating.pubblicato === 'incerto') {
        creatingIncerto = true;
        esitiIncerti.add(cell.tmuxSession);
      }
      await cleanupLaunch();
      throw httpError(500,
        `record del lancio non scrivibile per la cella ${cell.id}: lancio rifiutato prima della creazione`,
        null, { phase: 'new-session', code: 'LAUNCH_TARGET_UNWRITABLE' });
    }
    creazioneIniziata = true;
    const creation = await tmuxControl.creaSessionePosseduta({
      tmuxBin,
      socket: socketLancio,
      sessionName: cell.tmuxSession,
      cwd: realCwd,
      nodeBin: process.execPath,
      cellHoldPath: CELL_HOLD,
      cellHoldArgs: [],
      env: minimalEnv(),
      prontaMs: 3000,
    });

    if (!creation || creation.ok !== true) {
      // Rifiuto PROVATO (frame %error completo, «duplicate session» per il
      // nome esatto): nessuna sessione NOSTRA e' nata e l'omonima e' estranea.
      // Prima del cleanup serve uno stato terminale DUREVOLE: se il processo
      // muore a meta' pulizia il record dice «abortito», non «creazione in
      // volo». Se quella scrittura non e' attestata, la barriera resta.
      if (creation && creation.rifiutoProvato === 'duplicate-session') {
        const chiusoDurevole = launchTarget.avanza(targetRoot, cell.tmuxSession, {
          launchId: generazione, da: 'creating', a: launchTarget.FASE_ABORTITA,
          campi: { abortReason: 'duplicate-session' }, ora: nowMs(),
        });
        if (chiusoDurevole && chiusoDurevole.ok === true) rifiutoProvato = true;
      }
      await cleanupLaunch();
      const dup = creation && creation.isDuplicate;
      const errMsg = creation && creation.err ? creation.err.message : 'creazione sessione fallita';
      const why = dup
        ? 'session already running'
        : `tmux new-session failed: ${redactSecrets(errMsg, launchEngine, cell)}`;
      throw httpError(dup ? 409 : 500, why, null,
        { phase: 'new-session', code: dup ? 'SESSION_DUPLICATE' : 'NEW_SESSION_FAILED' });
    }

    sessioneCreata = true;
    canaleAperto = creation.canale;
    canaliControllo.set(cell.tmuxSession, canaleAperto);
    sessionId = creation.createdIds.sessionId;
    windowId = creation.createdIds.windowId;
    paneId = creation.createdIds.paneId;
    const log = typeof cfg.log === 'function' ? cfg.log : console.warn;
    log(`fleet control channel held for cell ${cell.id} (${sessionId})`);
    const sulCanale = async (tipo, args, timeoutMs = 2000) => {
      if (!canaleAperto || canaleAperto.morto()) {
        return { err: new Error('canale assente'), stdout: '', stderr: '' };
      }
      const r = await canaleAperto.chiama(tipo, args, timeoutMs);
      if (!r || r.ok !== true) {
        const testo = Array.isArray(r && r.testo) ? r.testo.join('\n') : '';
        return { err: new Error(testo || 'rifiutato'), stdout: testo, stderr: testo };
      }
      const testo = Array.isArray(r.testo) ? r.testo.join('\n') : '';
      return { err: null, stdout: testo, stderr: '' };
    };
    // Possesso del lancio: gli id restituiti da new-session e il socket su
    // cui e' nato il canale. Nessun client nuovo per rileggere pathname o pid.
    let pidServer = null;
    let pidPane = null;
    {
      const log = typeof cfg.log === 'function' ? cfg.log : console.warn;
      const identita = await sulCanale('display-message', ['-p', '-t', paneId, '#{pid}\t#{pane_pid}']);
      const parti = identita.stdout.trim().split(/\s+/);
      if (/^[0-9]+$/.test(parti[0])) pidServer = Number(parti[0]);
      if (parti.length > 1 && /^[0-9]+$/.test(parti[1])) pidPane = Number(parti[1]);
      // `created`: gli id VERI di tmux e l'identita' del PLACEHOLDER (pid e
      // nascita di cell-hold), in campi distinti da quelli del supervisore.
      // Il pid del placeholder non e' mai il supervisore: sparisce col respawn.
      const registrato = launchTarget.avanza(targetRoot, cell.tmuxSession, {
        launchId: generazione, da: 'creating', a: 'created',
        campi: {
          sessionId, windowId, paneId,
          serverPid: pidServer > 0 ? pidServer : null,
          serverStarttime: pidServer > 0 ? leggiNascitaValida(pidServer) : null,
          holdPid: pidPane > 0 ? pidPane : null,
          holdStarttime: pidPane > 0 ? leggiNascitaValida(pidPane) : null,
        },
        ora: nowMs(),
      });
      if (!registrato || registrato.ok !== true) {
        await cleanupLaunch();
        throw httpError(500,
          `record del lancio non scrivibile per la cella ${cell.id}: lancio rifiutato`,
          null, { phase: 'new-session', code: 'LAUNCH_TARGET_UNWRITABLE' });
      }
      log(`fleet launch target registered for cell ${cell.id} (${sessionId})`);
    }
    // Il marcatore del supervisore e lo schermo alternativo stanno sullo
    // stesso canale. Un rifiuto del marcatore non ferma il lancio.
    {
      const log = typeof cfg.log === 'function' ? cfg.log : console.warn;
      const marcato = await sulCanale('set-option', ['-p', '-t', paneId, NC_SUPERVISOR_OPT, '1']);
      if (marcato.err) {
        log(`fleet marcatore del pane supervisore non impostato per ${cell.id}; la cella resta non identificabile`);
      }
      const alternateSteps = alternateScreenArgs(cell.tmuxSession, cfg.alternateScreen);
      if (alternateSteps) {
        for (const args of alternateSteps) {
          const configured = await sulCanale(args[0], args.slice(1));
          if (configured.err) log(`fleet alternate-screen setup failed for ${cell.id}; continuing`);
        }
      }
    }
    // Arma remain-on-exit window-local sul @N: la finestra esiste (il placeholder
    // la tiene viva), quindi niente race con un child che termini nel frattempo.
    const arm = await sulCanale('set-option', ['-w', '-t', windowId, 'remain-on-exit', 'on']);
    if (arm.err) {
      await cleanupLaunch();
      throw httpError(500,
        `tmux set-option remain-on-exit failed: ${redactSecrets(arm.stderr.trim() || arm.err.message, launchEngine, cell)}`,
        null, { phase: 'new-session', code: 'NEW_SESSION_FAILED' });
    }
    if (runtimeDisarmed()) {
      await cleanupLaunch();
      throw disarmedError('new-session');
    }
    // Sostituisci il placeholder con il vero child (cell-exec via broker) sul %N.
    const respawn = await sulCanale('respawn-pane',
      ['-k', '-c', realCwd, '-t', paneId, tmuxChild.command, ...tmuxChild.args]);
    if (respawn.err) {
      // respawn failed after issue(): the nonce must be revoked/consumed first
      // before surfacing the error, then cleanup of the panel session.
      await cleanupLaunch();
      throw httpError(500,
        `tmux respawn-pane failed: ${redactSecrets(respawn.stderr.trim() || respawn.err.message, launchEngine, cell)}`,
        null, { phase: 'new-session', code: 'NEW_SESSION_FAILED' });
    }
    // Refresh the supervisor identity after the successful respawn: the
    // panePid recorded so far is the placeholder's (cell-hold.js); with
    // respawn-pane -k the real supervisor process has just been born. When
    // the record names a placeholder supervisor, the launch may only be
    // declared up if the real identity is captured again AND committed
    // durably: a lost or incomplete reply, or a refused/failed record
    // update, is an explicit failure, never a success riding on the stale
    // pid. No new client is opened to recover the identity here: the socket
    // may have been replaced by another server.
    {
      const identitaPost = await sulCanale('display-message', ['-p', '-t', paneId, '#{pid}\t#{pane_pid}']);
      const partiPost = identitaPost.err ? [] : identitaPost.stdout.trim().split(/\s+/);
      let pidServerPost = null;
      let pidPanePost = null;
      if (/^[0-9]+$/.test(partiPost[0])) pidServerPost = Number(partiPost[0]);
      if (partiPost.length > 1 && /^[0-9]+$/.test(partiPost[1])) pidPanePost = Number(partiPost[1]);
      if (pidPanePost) {
        // La nascita del supervisore REALE, letta da /proc mentre il pid e'
        // un fatto appena osservato: e' l'identita' che permettera' di
        // provare (o confutare) la morte di QUEL processo in un down
        // successivo, anche dopo la perdita del canale. Se /proc non la
        // misura il campo resta assente: il record e' `attested` ma nessuno
        // sblocco si appoggera' al solo pid.
        const nascitaPanePost = leggiNascitaValida(pidPanePost);
        const serverPidPost = pidServerPost || pidServer;
        let registratoPost = false;
        let errorePost = null;
        try {
          const attestato = launchTarget.avanza(targetRoot, cell.tmuxSession, {
            launchId: generazione, da: 'created', a: 'attested',
            campi: {
              panePid: pidPanePost,
              ...(nascitaPanePost !== null ? { paneStarttime: nascitaPanePost } : {}),
              ...(serverPidPost > 0 ? { serverPid: serverPidPost } : {}),
            },
            ora: nowMs(),
          });
          registratoPost = !!(attestato && attestato.ok === true);
        } catch (e) {
          errorePost = e;
        }
        if (!registratoPost) {
          // Conservative record first, then stop what this launch owns; a
          // cleanup failure must not mask the launch failure itself.
          try { launchTarget.marcaIncerto(targetRoot, cell.tmuxSession); } catch (_) {}
          try { await cleanupLaunch(); } catch (_) {}
          const perchePost = errorePost
            ? `aggiornamento post-respawn non committibile (${redactSecrets(String(errorePost.message || errorePost), launchEngine, cell)})`
            : 'aggiornamento post-respawn rifiutato';
          throw httpError(500,
            `record del lancio non scrivibile per la cella ${cell.id}: ${perchePost}; lancio rifiutato`,
            null, { phase: 'new-session', code: 'LAUNCH_TARGET_UNWRITABLE' });
        }
        pidPane = pidPanePost;
      } else {
        // Il PID del supervisore REALE non e' stato letto dopo il respawn: il
        // lancio non puo' essere dichiarato up, e un supervisore del quale non
        // si e' neppure letto il PID non diventa `attested`. Il pid del
        // placeholder (se noto) e' un'altra cosa e non lo sostituisce. Il
        // cleanup passa dal solo canale posseduto gia' aperto; il record
        // resta incerto e, se la sessione non si ferma, la barriera resta.
        try { launchTarget.marcaIncerto(targetRoot, cell.tmuxSession); } catch (_) {}
        try { await cleanupLaunch(); } catch (_) {}
        const perchePost = identitaPost.err
          ? `identita' non leggibile (${redactSecrets(identitaPost.err.message, launchEngine, cell)})`
          : 'risposta senza il pane_pid del supervisore';
        throw httpError(500,
          `identita' del supervisore non confermata dopo il respawn per la cella ${cell.id}: ${perchePost}`,
          null, { phase: 'new-session', code: 'POST_RESPAWN_IDENTITY_UNKNOWN' });
      }
    }

    // `tmux new-session -d` can return 0 even when the launched CLI exits a
    // moment later (missing login, bad model, incompatible provider).  Without
    // this readiness gate the PWA reported success and then showed nothing.
    // Always verify liveness, including cells without a system prompt.

    const readiness = paneId.startsWith('%')
      ? await waitStablePane(tmuxBin, paneId, { env: minimalEnv(), readyMs, socket: socketLancio })
      : { alive: await waitAlive(tmuxBin, cell.tmuxSession, { env: minimalEnv(), readyMs, socket: socketLancio }), status: null, target: null };
    if (!readiness.alive) {
      let diagnostic = '';
      if (readiness.target) {
        const captured = await tmuxExec(tmuxBin,
          ['-S', socketLancio, 'capture-pane', '-p', '-S', '-80', '-t', readiness.target], { env: minimalEnv(), timeoutMs: 2000 });
        if (!captured.err) diagnostic = sanitizeEarlyDiagnostic(captured.stdout, launchEngine, cell, home);
      }
      // remain-on-exit era soltanto diagnostico: nessun pane morto deve restare
      // nella Fleet o nella lista tmux dopo aver raccolto l'errore.
      await cleanupLaunch();
      cache = { ...cache, at: 0 };
      // Un command Shell completato rapidamente con exit 0 e' un one-shot
      // riuscito. Qualunque altro exit immediato e' invece osservabile come
      // errore strutturato: prima il runtime restituiva un falso successo e
      // scartava proprio l'exit 127/diagnostica che servivano all'operatore.
      if (launchEngine.shellOneShot && readiness.status === 0) {
        return {
          ok: true, cell: cellId, session: cell.tmuxSession, prompt: null,
          oneShot: true, active: false, completed: true, exitCode: 0,
        };
      }
      const client = path.basename(launchEngine.clientBinary || launchEngine.command || 'client');
      const status = Number.isInteger(readiness.status) ? ` (exit ${readiness.status})` : '';
      if (launchEngine.shellOneShot) {
        throw httpError(500,
          `comando Shell terminato subito${status}: ${diagnostic || 'verifica command, PATH e configurazione della shell'}`,
          null, { phase: 'readiness', code: 'SHELL_COMMAND_FAILED' });
      }
      // Cause-preserving: distinguish a cell-client spawn failure (the
      // captured pane carries the stable 'cell spawn failed:' marker produced by
      // cell-exec.js) from a generic early exit. Both stay on the readiness
      // surface; the spawn branch keeps CELL_SPAWN_FAILED sanitized downstream.
      const isSpawn = /cell spawn failed:/.test(diagnostic);
      throw httpError(500, `client ${client} terminato subito${status}: ${diagnostic || 'verifica login, provider, modello e argomenti dell\'engine'}`, null,
        isSpawn ? { phase: 'spawn-client', code: 'SPAWN_CLIENT_FAILED' } : { phase: 'readiness', code: 'CLIENT_EARLY_EXIT' });
    }
    if (readiness.target) {
      await tmuxExec(tmuxBin,
        ['-S', socketLancio, 'set-option', '-w', '-t', readiness.target, 'remain-on-exit', 'off'], { env: minimalEnv(), timeoutMs: 2000 });
    }

    // vl content-readiness (VL 0.4 idle faces). NEVER fail-closed: if
    // entro il timeout nessuna faccia idle compare DEGRADA e procede come se
    // pronta (una cella che parte oggi deve partire anche domani), lasciando
    // traccia nel risultato. vlPaneReadiness e' il punto di innesto sostituibile
    // quando la readiness si misurera' sul socket (adapter), non sul pane. Solo
    // vl: gli altri client non hanno content-readiness da pane.
    // NO TWO FULL WAITS IN SERIES: when classified delivery is active (vl
    // with prompt) the supervisor report covers readiness — here we wait
    // only on the path without delivery.
    let readinessDegraded = false;
    const vlDeliveryActive = !!(engine.managed && engine.managed.client === 'vl'
      && launchEngine.promptMode === 'send-keys' && cell.prompt);
    if (engine.managed && engine.managed.client === 'vl' && readiness.target && !vlDeliveryActive) {
      const vlReady = await vlPaneReadiness(tmuxBin, readiness.target, { env: minimalEnv(), socket: socketLancio });
      if (vlReady.degraded) readinessDegraded = true;
    }

    // Il command Shell e' partito ed e' ancora vivo dopo la finestra di
    // readiness: la cella deve risultare attiva (per CLI interattive come agy),
    // poi tornera' inattiva quando il processo terminera' naturalmente.
    if (launchEngine.shellOneShot) {
      cache = { ...cache, at: 0 };
      return {
        ok: true, cell: cellId, session: cell.tmuxSession, prompt: null,
        oneShot: true, active: true, completed: false,
      };
    }

    // (6) prompt: two distinct paths (0.8.47, single-owner).
    //  - managed kimi.native / claude.kimi-code: la consegna e' posseduta SOLO
    //    dal supervisore (cell-exec) per TUTTE le generazioni; qui si legge
    //    l'esito bounded (@nc_delivery sul pane) con attesa bounded. Mai paste/
    //    Enter dal runtime: niente doppia delivery se gen0 muore durante
    //    l'attesa e gen1 parte sotto il supervisore.
    //  - engine custom con opt-in `submit: 'enter'`: STESSO proprietario del
    //    bootstrap classificato (il supervisore, per tutte le generazioni):
    //    qui si legge solo l'esito bounded, mai un paste dal runtime.
    //  - engine custom con policy `restartReprompt: false`: stesso predicato —
    //    la gen0 e' paste-only del supervisore e le gen>0 non ricevono nulla;
    //    il runtime NON digita (zero injectPrompt), legge solo l'esito bounded.
    //  - engine custom promptMode 'send-keys' senza opt-in: injectPrompt legacy
    //    (bracketed paste SENZA Enter, contratto invariato), target %N esatto.
    let prompt = null;
    let actionRequired = null;
    let mcpDegraded = null;
    let consegnaSupervisionata = null;
    if (launchEngine.promptMode === 'send-keys' && cell.prompt) {
      const managedClient = engine.managed && typeof engine.managed.client === 'string' ? engine.managed.client : '';
      const managedProvider = engine.managed && typeof engine.managed.provider === 'string' ? engine.managed.provider : '';
      const classified = managedClient === 'kimi' || managedClient === 'claude' || managedClient === 'vl';
      // Anche l'opt-in `submit: 'enter'` e' consegnato dal SUPERVISORE per
      // tutte le generazioni, la 0 compresa. Qui si legge solo l'esito bounded
      // dal pane: niente paste e niente Enter dal runtime, quindi niente
      // secondo proprietario e niente delivery vecchia che sopravvive a un
      // restart sullo stesso %N. La policy `restartReprompt: false` entra
      // nello STESSO predicato: anche per lei il runtime non digita nulla.
      const submitOptIn = launchEngine.submit === 'enter';
      const repromptOff = launchEngine.restartReprompt === false;
      if (classified || submitOptIn || repromptOff) {
        // Consegna POSSEDUTA dal supervisore: il runtime non digita e non
        // aspetta piu' il report volatile dentro il lock. Dopo le attestazioni
        // sincrone (readiness, registrazione del peer VL) si fa UNA lettura
        // del canonico (vedi sotto, `consegnaSupervisionata`).
        // Tetto monotono dell'osservatore: i budget EFFETTIVI del payload
        // (stessa composizione del pending 2b: ritardo di readiness + finestra
        // di bootstrap + MCP solo se il gate ha server attesi, con il suo
        // fallback 20000, + 2000 di tolleranza), ancorato al punto del lancio
        // PRIMA delle attese. Nessun cap arbitrario.
        const mr = budgetPrompt && budgetPrompt.mcpReadiness;
        const mcpPrevisto = mr && Array.isArray(mr.expectedServers) && mr.expectedServers.length > 0
          ? Math.max(0, Number(mr.budgetMs) || 20000) : 0;
        consegnaSupervisionata = {
          classified, managedClient, managedProvider,
          ancora: ancoraLancio,
          tettoMs: (budgetPrompt ? budgetPrompt.readyMs : 400) + (budgetPrompt ? budgetPrompt.readyWaitMs : 15000)
            + mcpPrevisto + 2000,
        };
      } else {
        const target = paneId.startsWith('%') ? paneId : `=${cell.tmuxSession}`;
        prompt = await injectPrompt(tmuxBin, cell.tmuxSession, cell.prompt, {
          env: minimalEnv(),
          readyMs: cfg.sendKeysReadyMs != null ? cfg.sendKeysReadyMs : readyMs,
          target,
          engine: launchEngine, cell, // to redact the reason if the paste-buffer fails
          socket: socketLancio,
        });
      }
    }
    // Registration of the peer host identity, AT UP TIME and BEFORE the
    // launch is declared successful. The PINNED binary
    // interroga l'host della root (anche uno preesistente): la sua
    // `peer_identity` dev'essere `verified` e la tuple viene PERSISTITA nel
    // contesto di QUESTO launchId. Senza verified il lancio e' FALLITO e
    // visibile: nessun «isolato» dedotto da declared_pid, la sessione appena
    // creata viene fermata (quel che il lancio possiede) e la claim della
    // root resta dov'e' — un host non attestabile non si aggira con un
    // secondo tentativo che lo raggiungerebbe di nuovo; lo sblocco e' la
    // procedura esplicita dell'operatore.
    if (vlRegistrazione) {
      // L'etichetta del LANCIO: quella risolta dal selettore (vl.native) o
      // quella dell'argv (`-p <profilo>`). Le due fonti sono la stessa cosa
      // vista da due punti: il selettore la risolve per il client, l'argv la
      // porta al binario. Il probe la presenta a sua volta, cosi' l'hello
      // dell'Observer non viene rifiutato per un'etichetta diversa.
      const etichettaLancio = vlRegistrazione.profile || profiloDaArgv(launchEngine.args);
      const registrazione = await registraIdentitaPeer({
        bin: vlRegistrazione.bin,
        env: envDalRecord(vlRegistrazione.contesto, { vlModel: vlRegistrazione.vlModel }),
        root: vlRegistrazione.root,
        stateDir: vlRegistrazione.stateDir,
        record: vlRegistrazione.contesto,
        profile: etichettaLancio,
        instanceId: /^[a-f0-9]{32}$/.test(vlRegistrazione.owner) ? vlRegistrazione.owner : null,
        ...(typeof cfg.log === 'function' ? { log: cfg.log } : {}),
      });
      if (!registrazione.ok) {
        // Il rollback POSSSEDUTO sostituisce il cleanup generico SU QUESTO
        // SITO (gli altri cammini di cleanupLaunch restano byte-identici).
        // Il 500 VL_PEER_UNATTESTED resta la risposta: il rollback bounded
        // viaggia nel body come diagnosi dei residui, MAI come nuovo status.
        let rollback = null;
        try {
          rollback = await rollbackReadiness({ registrazione });
        } catch (_) {
          rollback = null; // un guasto del rollback non maschera il rifiuto
        }
        cache = { ...cache, at: 0 };
        // Il corpo porta la diagnosi bounded: quale etichetta ha presentato il
        // probe, da quale fonte viene, e lo stato del peer (schema e stato,
        // mai la tuple). Senza, un `motivo:'identita'` non distingue un
        // mismatch di etichetta da una tupla illeggibile.
        throw httpError(500,
          `identita' del peer host vl non attestabile per la cella ${cell.id} (${registrazione.motivo}): avvio rifiutato`,
          {
            motivo: registrazione.motivo,
            profile: etichettaLancio || null,
            profileSource: etichettaLancio ? 'explicit' : 'config',
            ...(registrazione.stage ? { stage: registrazione.stage } : {}),
            ...(registrazione.peer ? { peer: registrazione.peer } : {}),
            ...(rollback ? { rollback } : {}),
          },
          { phase: 'readiness', code: 'VL_PEER_UNATTESTED' });
      }
    }
    if (consegnaSupervisionata) {
      // UNA lettura del canonico, DOPO le attestazioni sincrone e senza attesa
      // del report: terminale gia' scritto -> tupla; pending valido -> pending;
      // altrimenti unknown. Stesso compositore di cellStatus.
      let out = null;
      try {
        out = await consegnaPromptCorrente({
          cellId, sessione: cell.tmuxSession, viva: true, chiusuraAttestata: false, ipotesi: true,
        });
      } catch (_) { out = null; }
      const delivery = out && out.delivery ? out.delivery : { state: 'unknown' };
      prompt = delivery;
      const trasporto = out && out.terminalPersisted === true ? consegnaDaCanonico(delivery) : null;
      if (consegnaSupervisionata.managedClient === 'vl' && trasporto) {
        vlBootstrapOutcome = vlBootstrapOutcomeFor(trasporto);
        if (readiness.target && trasporto.state === 'skipped-vl-bootstrap' && !readinessDegraded) {
          const vlReady = await vlPaneReadiness(tmuxBin, readiness.target, { env: minimalEnv(), socket: socketLancio });
          if (vlReady.degraded) readinessDegraded = true;
        }
      }
      actionRequired = consegnaSupervisionata.classified && trasporto
        ? actionRequiredFor(consegnaSupervisionata.managedClient, consegnaSupervisionata.managedProvider, trasporto)
        : null;
      // Osservazione MCP accessoria, solo se il proprietario la conosce per la
      // STESSA tupla gia' alla risposta; mai attesa, mai ricavata dal pane.
      if (out && out.mcp && out.mcp.state === 'degraded') {
        mcpDegraded = { failed: [...out.mcp.failed], pending: [...out.mcp.pending] };
      }
      // Osservatore diagnostico: registrato qui (token del ciclo), AVVIATO da
      // up()/restart() dopo la risposta e fuori dalla sezione serializzata.
      if (holder && cfg.diagnostics && typeof cfg.diagnostics.record === 'function') {
        holder.osservatore = creaOsservatore({
          cellId, sessione: cell.tmuxSession, ancora: consegnaSupervisionata.ancora,
          tettoMs: consegnaSupervisionata.tettoMs, epoca: holder.epoca,
        });
      }
    }
    cache = { ...cache, at: 0 };              // invalida: prossimo status rilegge tmux
    vlClaim = null;
    return {
      ok: true, cell: cellId, session: cell.tmuxSession, prompt,
      ...(actionRequired ? { actionRequired } : {}),
      ...(readinessDegraded ? { readinessDegraded: true } : {}),
      ...(mcpDegraded ? { readinessDegraded: true, mcpDegraded } : {}),
      // Per-cell prompt not delivered to a vl cell (old runtime or
      // unwritable file). Strict boolean like readinessDegraded: the
      // payload may come from a federated node and the text is local i18n.
      ...(launchEngine.vlPromptDegraded ? { vlPromptDegraded: true } : {}),
      // Bounded outcome of the initial vl prompt delivery of THIS launch
      // (closed-enum states, local i18n text in the UI).
      ...(vlBootstrapOutcome ? { vlBootstrap: vlBootstrapOutcome } : {}),
      // Sessione nuova esplicita applicata a QUESTO lancio (generazione 0).
      ...(vlNewSessionApplied ? { vlNewSession: true } : {}),
    };
  }

  // PERCORSO DI RICONCILIAZIONE CONDIVISO. Un solo valutatore e un
  // solo percorso di chiusura, riusati dal down senza canale, dal recupero
  // nella stessa down e dagli endpoint espliciti (launch-state/reconcile):
  // cosi' il giudizio non diverge fra le porte d'ingresso. La factory incapsula
  // le chiusure che prima vivevano dentro downSerializzato — budget, fasi
  // host, valutatore, barriera passiva, fotografia/inalterazione del record e
  // commit — parametrizzate SOLO su cella, deadline e «lancio in corso?».
  function creaPercorsoRiconciliazione(cell, { scadenzaTotale: scadenzaIniziale, scadenzaViva = null, lancioInCorso = () => false } = {}) {
    const targetRoot = filesRootDi(cfg);
    // `scadenzaViva` (optional) is a function returning the CURRENT deadline of
    // the down: the stop can move it once, by the exit window of group-stop.js.
    // Without it the deadline is the fixed number, as for every other caller.
    const scadenza = () => (typeof scadenzaViva === 'function' ? scadenzaViva() : scadenzaIniziale);
    const budgetFinito = () => cooldownNow() >= scadenza();
    const timeoutResiduo = () => {
      const resta = scadenza() - cooldownNow();
      return Number.isFinite(resta) && resta > 0 ? resta : 0;
    };
    // Ripiego solo per contesti storici (senza launchProfile nel contesto del lancio).
    const profiloHostDown = () => {
      try {
        const defs = cachedDefs();
        const eng = defs && cell && cell.engine ? findEngine(defs, cell.engine) : null;
        if (!eng) return null;
        const mp = eng.managed && typeof eng.managed.vlProfile === 'string' ? eng.managed.vlProfile : null;
        return mp ? profiloDaArgv(['-p', mp]) : profiloDaArgv(eng.args);
      } catch (_) { return null; }
    };
    const faseHostDown = async (launchId, famiglia) => {
      const owner = typeof identityOwnerInstanceId === 'function'
        ? identityOwnerInstanceId() : (identityOwnerInstanceId || 'local');
      let base = null;
      try { base = vlCellBaseDir(home, owner, cell.id); } catch (_) { base = null; }
      const lettoCtx = base ? vlHostStop.leggiContestoConFoto(base) : null;
      const ctx = lettoCtx ? lettoCtx.record : null;
      const ctxFoto = lettoCtx ? lettoCtx.foto : null;
      const dalLancio = !!(ctx && !ctx.errore && ctx.launchId === launchId);
      if (!dalLancio) {
        // La famiglia e' quella REGISTRATA AL LANCIO: un errore di lettura
        // del contesto non trasforma mai il lancio in not-vl, e l'engine
        // aggiornato della definizione non e' prova del lancio vecchio.
        if (famiglia === 'other') {
          // not-vl autorizza la chiusura. Scaduta la deadline della stessa
          // down, quel via libera non vale piu': il record non si toglie dopo.
          if (budgetFinito()) return { outcome: 'host-unresolvable' };
          return { outcome: 'not-vl' };
        }
        return { outcome: 'host-unresolvable' };
      }
      if (ctx.version !== 2 || !ctx.hostIdentity) return { outcome: 'host-unresolvable' };
      const pinDir = dirPin(home, owner, cell.id, ctx.vlBinSha256);
      const pin = verificaPin(pinDir ? path.join(pinDir, 'vl') : '', ctx.vlBinSha256);
      if (!pin.ok) return { outcome: 'host-identity-changed' };
      // Isolation is computed by the RUNTIME. A status probe on
      // stato sul binario pinnato; se un host c'e', si osserva nel KERNEL il
      // peer dichiarato e si confronta con la tuple registrata nel contesto
      // v2 al primo sguardo del lancio (identita' mutata, pid riusato o
      // namespace diverso restano «ignoto»). Il giudizio ternario viaggia a
      // fermaHost dentro lo STESSO budget monotono, con la riserva del probe
      // finale gia' contata. I seams servono solo ai test del runtime: la
      // produzione legge /proc.
      const seamsHost = cfg.vlIsolationSeams || {};
      const residuoHost = Math.max(0, scadenza() - cooldownNow());
      // Contesti storici senza launchProfile: il profilo di ripiego deriva dalla definizione corrente.
      const profiloDown = ctx.launchProfile !== undefined ? null : profiloHostDown();
      const quali = await qualificaIsolamentoHost({
        stateDir: base,
        record: ctx,
        recordFoto: ctxFoto,
        bin: pin.path,
        instanceId: /^[a-f0-9]{32}$/.test(owner) ? owner : null,
        home,
        ownerInstanceId: owner,
        cellId: cell.id,
        ...(profiloDown ? { profile: profiloDown } : {}),
        consumerTracker: claimTracker,
        budgetMs: residuoHost,
        monoNow: cooldownNow,
        ...(typeof seamsHost.osservaPeer === 'function' ? { osservaPeer: seamsHost.osservaPeer } : {}),
        ...(typeof seamsHost.osservaKernel === 'function' ? { osservaKernel: seamsHost.osservaKernel } : {}),
        ...(typeof seamsHost.provaAssenzaPid === 'function' ? { provaAssenzaPid: seamsHost.provaAssenzaPid } : {}),
        ...(typeof seamsHost.identitaNodo === 'function' ? { identitaNodo: seamsHost.identitaNodo } : {}),
        ...(typeof seamsHost.identitaCoordinatore === 'function' ? { identitaCoordinatore: seamsHost.identitaCoordinatore } : {}),
        ...(typeof seamsHost.verificaClaim === 'function' ? { verificaClaim: seamsHost.verificaClaim } : {}),
        ...(typeof seamsHost.osservaLock === 'function' ? { osservaLock: seamsHost.osservaLock } : {}),
        ...(typeof seamsHost.reattestCommitImpl === 'function' ? { reattestCommitImpl: seamsHost.reattestCommitImpl } : {}),
        ...(typeof cfg.log === 'function' ? { log: cfg.log } : {}),
      });
      const esito = await fermaHost({
        record: quali.record, bin: pin.path, budgetMs: quali.residuoMs, monoNow: cooldownNow,
        deadlineAt: scadenza(),
        isolamento: quali.isolamento, probeIniziale: quali.probe,
        ...(profiloDown ? { profile: profiloDown } : {}),
        requireInternalStop: quali.reattested === true || vlHostStop.haProvenienzaRiattestazione(quali.record),
      });
      if (esito.outcome === 'host-stop-failed'
        && (esito.code === 'IDENTITY_UNKNOWN' || esito.code === 'HOST_IN_GROUP')) {
        esito.motivoIsolamento = quali.motivo;
        if (quali.reattestRefused) esito.reattestRefused = quali.reattestRefused;
      }
      return esito;
    };
    const chiudiHostPoiLeaseDettaglio = async (launchId, famiglia, ancoraValido = null, primaEsito = null) => {
      const hostEsito = await faseHostDown(launchId, famiglia);
      const pulito = hostEsito.outcome === 'not-vl'
        || hostEsito.outcome === 'host-stopped-clean'
        || hostEsito.outcome === 'host-already-stopped';
      if (!pulito) {
        // I rifiuti protetti dello stop expected hanno un CODICE LORO, bounded
        // (parola della lista chiusa di vl): cosi' l'operatore vede peer_mismatch
        // e peer_unknown nell'esito API, come gli altri esiti del ciclo peer/stop.
        const code = hostEsito.outcome === 'host-identity-changed' ? 'HOST_IDENTITY_CHANGED'
          : hostEsito.outcome === 'host-unresolvable' ? 'HOST_UNRESOLVABLE'
            : ESITI_STOP_ATTESTATI[hostEsito.reason] || 'HOST_STOP_FAILED';
        // `code` e `motivoIsolamento` viaggiano nel data come già fa il sito
        // della down (stessa coppia di campi, bounded): senza di loro il
        // chiamante non distingue un TIMEOUT da un IDENTITY_UNKNOWN — lo
        // stesso esito API, due fatti diversi (classificati dal rollback).
        const hostDetail = {
          ...(costruisciHostDetail(hostEsito, primaEsito) || {}),
          ...(hostEsito.motivoIsolamento ? { motivoIsolamento: hostEsito.motivoIsolamento } : {}),
          ...(hostEsito.reattestRefused ? { reattestRefused: hostEsito.reattestRefused } : {}),
        };
        throw httpError(500, `host vl non fermo (${hostEsito.outcome})`,
          {
            outcome: hostEsito.outcome,
            ...(hostEsito.reason ? { reason: hostEsito.reason } : {}),
            ...(hostEsito.code ? { code: hostEsito.code } : {}),
            ...(hostEsito.motivoIsolamento ? { motivoIsolamento: hostEsito.motivoIsolamento } : {}),
            ...(hostEsito.reattestRefused ? { reattestRefused: hostEsito.reattestRefused } : {}),
            hostDetail,
          },
          { phase: 'teardown', code });
      }
      // Il record puo' essere cambiato durante l'host-stop: la claim si rilascia
      // solo se la fotografia delle prove vale ancora.
      if (ancoraValido && !ancoraValido()) {
        throw httpError(409,
          `down rifiutato per la cella ${cell.id}: il record del lancio e' cambiato durante lo stop dell'host (claim intatta)`,
          null, { phase: 'teardown', code: 'IDENTITY_UNVERIFIED' });
      }
      await rilasciaRadiceDown(launchId, famiglia);
      return {
        outcome: hostEsito.outcome,
        detail: costruisciHostDetail(hostEsito, primaEsito),
      };
    };
    const chiudiHostPoiLease = async (launchId, famiglia, ancoraValido = null) => (
      (await chiudiHostPoiLeaseDettaglio(launchId, famiglia, ancoraValido)).outcome
    );
    const rilasciaRadiceDown = async (launchId, famiglia) => {
      if (budgetFinito()) {
        throw httpError(500,
          `down incompleto per la cella ${cell.id}: budget scaduto prima del rilascio della root`,
          null, { phase: 'teardown', code: 'STOP_UNKNOWN' });
      }
      const owner = typeof identityOwnerInstanceId === 'function'
        ? identityOwnerInstanceId() : (identityOwnerInstanceId || 'local');
      let dalRecord = null;
      let dalLancio = false;
      try {
        const ctx = leggiContesto(vlCellBaseDir(home, owner, cell.id));
        if (ctx && !ctx.errore && ctx.launchId === launchId) {
          dalRecord = ctx.serverRoot;
          dalLancio = true;
        }
      } catch (_) { dalRecord = null; }
      if (!dalLancio && famiglia !== 'vl') return;
      const root = dalRecord || radiceServer(home, owner, cell.id);
      if (!root || typeof launchId !== 'string') return;
      const residuoRelease = Math.max(0, scadenza() - cooldownNow());
      const esito = await rilasciaRootClaim({
        home, root, launchId, ownerInstanceId: owner, cellId: cell.id, budgetMs: residuoRelease,
        consumerTracker: claimTracker,
      });
      if (esito && esito.outcome === 'refused' && (esito.code === 'CLAIM_DISARMED' || esito.motivo === 'disarmed')) {
        esitiIncerti.add(cell.tmuxSession);
        throw disarmedError('preflight');
      }
      if (esito.outcome !== 'released' && esito.outcome !== 'not-held') {
        throw httpError(500, `lease della root vl non rilasciata (${esito.outcome})`,
          { outcome: esito.outcome }, { phase: 'teardown', code: 'CLAIM_UNCERTAIN' });
      }
    };
    // L'esito della persistenza si VERIFICA: se il marker non arriva su disco,
    // l'incertezza non evapora — la guardia in-process la tiene bloccante.
    // Barriera DUREVOLE del down incerto, a due fonti indipendenti
    // (barrieraDownIncerto): la marcatura del record e, se quella non arriva
    // su disco, la revoca del legame del controllo. La revoca si condiziona al
    // lancio del record: un controllo armato per un ALTRO lancio non si tocca.
    // Se non arriva nemmeno questa, il down resta coperto solo dalla guardia
    // in-process e lo si scrive nel log.
    const revocaLegameDurevole = (launchId) => {
      if (!leaseManager || typeof leaseManager.revokeControl !== 'function') return false;
      try {
        const armato = typeof leaseManager.controlLaunchId === 'function' ? leaseManager.controlLaunchId(cell.id) : null;
        if (armato && armato !== launchId) return false;
        return leaseManager.revokeControl(cell.id) === true;
      } catch (_) { return false; }
    };
    const esitoBarriera = (esito) => {
      if (!esito.marcato) esitiIncerti.add(cell.tmuxSession);
      if (!esito.marcato && !esito.revocato && typeof cfg.log === 'function') {
        try {
          cfg.log(`nexuscrew fleet: down incerto di ${cell.id} senza barriera durevole (record e legame del controllo non scritti)`);
        } catch (_) { /* il log non cambia l'esito */ }
      }
      return esito.marcato;
    };
    const segnaIncerto = () => {
      if (!targetRoot) {
        esitiIncerti.add(cell.tmuxSession);
        return false;
      }
      let lancioCorrente = null;
      try {
        const corrente = launchTarget.leggi(targetRoot, cell.tmuxSession);
        lancioCorrente = corrente && corrente.stato === 'presente' && corrente.record ? corrente.record.launchId : null;
      } catch (_) { lancioCorrente = null; }
      if (typeof lancioCorrente !== 'string' || !lancioCorrente) {
        esitiIncerti.add(cell.tmuxSession);
        return false;
      }
      return esitoBarriera(barrieraDownIncerto({
        marcaIncerto: launchTarget.marcaIncerto, root: targetRoot, sessione: cell.tmuxSession,
        revokeControl: () => revocaLegameDurevole(lancioCorrente),
      }));
    };

    // Marcatura CONDIZIONATA al lancio: `marcaIncerto` scrive per nome di
    // sessione, quindi se il record e' stato sostituito durante un'attesa
    // segnerebbe il lancio NUOVO. Vale anche sui percorsi eccezionali: un
    // fallimento tardivo non deve scrivere sul lancio che non e' il nostro.
    const segnaIncertoDelLancio = (launchId) => {
      if (!targetRoot) {
        esitiIncerti.add(cell.tmuxSession);
        return false;
      }
      if (typeof launchId !== 'string' || !launchId) return false;
      const corrente = launchTarget.leggi(targetRoot, cell.tmuxSession);
      if (!corrente || corrente.stato !== 'presente'
        || !corrente.record || corrente.record.launchId !== launchId) {
        return false;
      }
      return esitoBarriera(barrieraDownIncerto({
        marcaIncerto: launchTarget.marcaIncerto, root: targetRoot, sessione: cell.tmuxSession,
        revokeControl: () => revocaLegameDurevole(launchId),
      }));
    };
    // Chiusura pulita del lancio: il record va via e la guardia in-process si
    // scioglie con lui. Un fallimento della rimozione durevole non dichiara il
    // lancio chiuso e mantiene l'incertezza.
    // La rimozione e' CONDIZIONATA al lancio: se il record e' stato sostituito
    // durante un'attesa, `rimuovi` per nome cancellerebbe il lancio NUOVO.
    const chiudiLancioPulito = (launchId) => {
      const rimosso = targetRoot
        ? launchTarget.rimuoviDelLancio(targetRoot, cell.tmuxSession, launchId) === true
        : false;
      if (!rimosso) {
        esitiIncerti.add(cell.tmuxSession);
        throw httpError(500,
          `down incompleto per la cella ${cell.id}: rimozione durevole del record fallita`,
          null, { phase: 'teardown', code: 'RECORD_REMOVE_FAILED' });
      }
      esitiIncerti.delete(cell.tmuxSession);
    };
    // VALUTATORE UNICO del lancio (lib/fleet/launch-reconcile.js): il giudizio
    // sulle prove di morte e' di una sola funzione, in sola lettura, riusata dal
    // down senza canale, dal recupero nella stessa down e dall'endpoint
    // esplicito. Un clock monotono e una sola deadline. Lo STESSO contesto
    // serve anche all'osservazione isolata dell'omonima (via attest).
    const contestoValutazione = {
      nomeSessione: cell.tmuxSession,
      tmuxBin,
      tmuxExec,
      minimalEnv,
      esitoAssenzaSessione,
      socketCorrente: sharedTmuxSocketPath(),
      platform: platformSeam,
      identitaProc: identitaProcSeam,
      sondaSocket: sondaSeam,
      identitaNodo: identitaNodoOra,
      ownerNodo: () => {
        const o = typeof identityOwnerInstanceId === 'function' ? identityOwnerInstanceId() : identityOwnerInstanceId;
        return typeof o === 'string' && /^[a-f0-9]{32}$/.test(o) ? o : null;
      },
      leaseStatus: () => (leaseManager && typeof leaseManager.status === 'function'
        ? leaseManager.status(cell.id) : { state: 'none' }),
      canaleVivo: () => { const c = canaliControllo.get(cell.tmuxSession); return !!(c && !c.morto()); },
      lancioInCorso,
      monoNow: cooldownNow,
      get scadenza() { return scadenza(); },
    };
    const valuta = (lettoCorrente) => valutaLancio(contestoValutazione, lettoCorrente);
    // Osservazione ISOLATA della sessione omonima, stesso contesto e stessa
    // deadline del valutatore (sola lettura).
    const osservaOmonima = (record) => osservaSessione(contestoValutazione, record);
    // Sonda VETO della conferma per identità incerta: stesso contesto, stessa
    // deadline, sola lettura, sul listener CORRENTE (presenza = veto).
    const sondaVeto = (record) => sondaVetoIdentitaIncerta(contestoValutazione, record);
    // BARRIERA HOST PASSIVA, per le prove che non portano l'identita' del
    // supervisore (prepared, aborted, boot): «questo lancio non ha emesso
    // new-session» non prova che sulla root non ci sia un host precedente o
    // sostituto. Si procede solo con la root provata ASSENTE, oppure con la
    // root presente, il contesto di QUESTO lancio, il pin qualificato e il
    // binario pinnato che risponde `none`. Nessun host-stop, nessun client o
    // host avviato: e' una lettura. Il resto (host vivo, contesto assente,
    // straniero o illeggibile, pin mancante) blocca.
    const barrieraHostPassiva = async (record, { crea = true } = {}) => {
      if (record.family === 'other') return { ok: true, host: 'not-vl' };
      const owner = typeof identityOwnerInstanceId === 'function'
        ? identityOwnerInstanceId() : (identityOwnerInstanceId || 'local');
      let base = null;
      let rootAttesa = null;
      try {
        base = vlCellBaseDir(home, owner, cell.id);
        rootAttesa = radiceServer(home, owner, cell.id);
      } catch (_) { return { ok: false, host: 'unresolvable' }; }
      if (!base || !rootAttesa) return { ok: false, host: 'unresolvable' };
      // La root del record e' quella canonica del nodo e della cella: mai un
      // path arbitrario scritto nel record.
      if (record.version === 2 && !(record.res && record.res.vlRoot === rootAttesa && record.res.vlOwner === owner)) {
        return { ok: false, host: 'root-non-canonica' };
      }
      // FASE PREPARED, prova della fase. `creating` si impegna e si sincronizza
      // PRIMA della new-session (write-ahead): un record ancora in fase
      // prepared e' certamente precedente a qualunque possibile creazione di
      // host o client. La chiusura usa questa prova e i soli effetti
      // preparatori del tentativo (l'eventuale claim esatta, il record stesso
      // verso la quarantena): non esige l'host-context del lancio — per un
      // tentativo mai materializzato quel file, se c'e', e' del lancio VECCHIO
      // e il nuovo launchId non vi comparira' mai — e non ferma ne' adotta
      // l'host precedente: una root presente non e' un effetto di questo
      // tentativo e non si tocca. Oltre `prepared` (creating, created) la
      // barriera resta quella di sempre.
      if (record.version === 2 && record.phase === 'prepared') {
        return { ok: true, host: 'never-materialized' };
      }
      try {
        fs.lstatSync(base);
      } catch (e) {
        // Base della cella scomparsa: NON prova che l'host sia assente (una
        // base qualificata puo' essere stata spostata con l'host ancora vivo).
        // Barriera, claim e record restano. Il positivo e' la root assente
        // dentro una base presente e qualificata (sotto).
        return e && e.code === 'ENOENT' ? { ok: false, host: 'base-mancante' } : { ok: false, host: 'unresolvable' };
      }
      let q = null;
      try { q = crea ? qualificaAssenzaRadice(rootAttesa, base) : qualificaRadiceInLettura(rootAttesa, base); } catch (_) { q = null; }
      if (!q || q.esito === 'rifiutata') return { ok: false, host: 'unresolvable' };
      if (budgetFinito()) return { ok: false, host: 'budget' };
      let ctxHost = null;
      try { ctxHost = leggiContesto(base); } catch (_) { ctxHost = null; }
      // Il contesto di QUESTO lancio dentro la base e' la traccia durevole che
      // la base e' ancora quella del lancio: una base spostata e sostituita da
      // una directory nuova non lo porta, e la root «assente» li' non prova
      // niente sull'host della base originale.
      if (!ctxHost || ctxHost.errore || ctxHost.launchId !== record.launchId
        || ctxHost.version !== 2 || typeof ctxHost.vlBinSha256 !== 'string') {
        return { ok: false, host: 'context-missing' };
      }
      if (q.esito === 'assente') return { ok: true, host: 'root-absent' };
      const pinDir = dirPin(home, owner, cell.id, ctxHost.vlBinSha256);
      const pin = verificaPin(pinDir ? path.join(pinDir, 'vl') : '', ctxHost.vlBinSha256);
      if (!pin.ok) return { ok: false, host: 'pin-missing' };
      let cap = null;
      try {
        cap = await vlHostStop.verificaCapacitaPeerStop({
          bin: pin.path, env: envDalRecord(ctxHost), root: rootAttesa, budgetMs: timeoutResiduo(),
        });
      } catch (_) { cap = null; }
      if (budgetFinito()) return { ok: false, host: 'budget' };
      if (cap && cap.ok === true && cap.stato && cap.stato.state === 'none') return { ok: true, host: 'none' };
      return { ok: false, host: 'host-not-none' };
    };
    // RICONCILIAZIONE: ordine prove -> barriera host -> rilascio esatto della
    // claim -> commit del record in quarantena. Con la prova TERNARIA del
    // supervisore la barriera e' quella di sempre (chiudiHostPoiLease: l'host si
    // ferma con la PROPRIA identita' attestata); con le altre prove e' la
    // lettura passiva. Il commit confronta byte, launchId e fase prima delle
    // azioni e di nuovo al commit (single writer per filesRoot: vedi
    // launch-writer-lock.js), poi sposta il record in launch-targets/reconciled/.
    // Fotografia coerente del record PRIMA delle prove: byte, sha256, launchId
    // e fase. Ogni azione correlata (host, claim, commit) la ricontrolla.
    const fotografa = (lettoCorrente) => {
      const g = launchTarget.leggiGrezzo(targetRoot, cell.tmuxSession);
      if (g.stato !== 'presente') return null;
      let dato;
      try { dato = JSON.parse(g.bytes.toString('utf8')); } catch (_) { return null; }
      const rec = lettoCorrente && lettoCorrente.record;
      if (!dato || !rec || dato.launchId !== rec.launchId || (dato.phase || null) !== (rec.phase || null)) return null;
      return { sha256: g.sha256, launchId: dato.launchId, fase: dato.phase || null };
    };
    const inalterato = (foto) => {
      const g = launchTarget.leggiGrezzo(targetRoot, cell.tmuxSession);
      return !!foto && g.stato === 'presente' && g.sha256 === foto.sha256;
    };
    const riconciliaLancio = async (lettoCorrente, valutazione, foto, primaEsito = null) => {
      if (!foto) return { outcome: 'blocked', codice: 'RECORD_CAMBIATO' };
      const record = lettoCorrente.record;
      if (budgetFinito() || valutazione.blocchi.includes('BUDGET')) return { outcome: 'blocked', codice: 'BUDGET' };
      if (!inalterato(foto)) return { outcome: 'blocked', codice: 'RECORD_CAMBIATO' };
      let hostOutcome;
      let hostDetail = null;
      if (valutazione.prova === 'ternary') {
        const hostChiusura = await chiudiHostPoiLeaseDettaglio(
          record.launchId, record.family === 'other' ? 'other' : 'vl', () => inalterato(foto), primaEsito);
        hostOutcome = hostChiusura.outcome;
        hostDetail = hostChiusura.detail;
      } else {
        const barriera = await barrieraHostPassiva(record);
        if (!barriera.ok) return { outcome: 'blocked', codice: 'HOST_BARRIER', host: barriera.host };
        hostOutcome = barriera.host;
        if (primaEsito) hostDetail = costruisciHostDetail(primaEsito);
        // La claim si rilascia SOLO se il record e' ancora quello provato.
        if (!inalterato(foto)) return { outcome: 'blocked', codice: 'RECORD_CAMBIATO' };
        if (record.family !== 'other') {
          try {
            await rilasciaRadiceDown(record.launchId, 'vl');
          } catch (e) {
            // Per un prepared mai materializzato la lease di UN ALTRO lancio
            // non e' un effetto del tentativo e non ne blocca la chiusura: il
            // mismatch e' certo (lease presente, launchId diverso) e la lease
            // resta al suo proprietario. Ogni altro esito del rilascio resta
            // un blocco, come per ogni fase.
            const leaseAltruiCerta = record.version === 2 && record.phase === 'prepared'
              && e && e.data && e.data.outcome === 'mismatch';
            if (!leaseAltruiCerta) throw e;
          }
        }
      }
      if (budgetFinito()) return { outcome: 'blocked', codice: 'BUDGET' };
      const commit = launchTarget.riconciliaRecord(targetRoot, cell.tmuxSession, {
        launchId: record.launchId, sha256: foto.sha256, fase: foto.fase,
      });
      if (!commit.ok) {
        return {
          outcome: 'blocked', codice: 'COMMIT', dettaglio: commit.codice,
          ...(commit.motivo ? { motivoQuarantena: commit.motivo } : {}),
          incompleto: commit.incompleto === true,
        };
      }
      // I marker in memoria si tolgono SOLO dopo il commit attestato.
      esitiIncerti.delete(cell.tmuxSession);
      return {
        outcome: 'reconciled', host: hostOutcome, prova: valutazione.prova,
        ...(hostDetail ? { hostDetail } : {}),
      };
    };
    // RICONCILIAZIONE ATTESTATA (portatore del token fleet su un record v1 NON
    // provabile): NON passa dalla barriera host passiva e non esegue MAI
    // comandi host — la decisione sull'host e' REGISTRATA DALL'ATTO (family
    // 'other' -> not-vl; family assente con base canonica assente ->
    // attest-assente, L'ASSERZIONE DELL'ATTESTATORE, non una prova del
    // daemon). Claim esatta per launchId dietro `inalterato` e commit RIUSATO
    // byte-identico del ramo passivo: nessuna primitiva di commit nuova.
    const riconciliaLancioAttestato = async (lettoCorrente, foto, decisione) => {
      if (!foto) return { outcome: 'blocked', codice: 'RECORD_CHANGED' };
      const record = lettoCorrente.record;
      if (budgetFinito()) return { outcome: 'blocked', codice: 'BUDGET' };
      if (!inalterato(foto)) return { outcome: 'blocked', codice: 'RECORD_CHANGED' };
      const hostOutcome = decisione.host === 'not-vl' ? 'not-vl'
        : (decisione.host === 'root-absent' || decisione.host === 'none') ? decisione.host
          : 'attest-assente';
      if (record.family !== 'other') {
        // La claim si rilascia SOLO se il record e' ancora quello fotografato;
        // una lease di un ALTRO lancio e' un blocco, non un effetto da ignorare.
        if (!inalterato(foto)) return { outcome: 'blocked', codice: 'RECORD_CHANGED' };
        await rilasciaRadiceDown(record.launchId, 'vl');
      }
      if (budgetFinito()) return { outcome: 'blocked', codice: 'BUDGET' };
      const commit = launchTarget.riconciliaRecord(targetRoot, cell.tmuxSession, {
        launchId: record.launchId, sha256: foto.sha256, fase: foto.fase,
      });
      if (!commit.ok) {
        return {
          outcome: 'blocked', codice: 'COMMIT', dettaglio: commit.codice,
          ...(commit.motivo ? { motivoQuarantena: commit.motivo } : {}),
          incompleto: commit.incompleto === true,
        };
      }
      esitiIncerti.delete(cell.tmuxSession);
      return { outcome: 'reconciled', host: hostOutcome, prova: 'operator-attest' };
    };
    return {
      targetRoot, budgetFinito, timeoutResiduo, faseHostDown, chiudiHostPoiLease, chiudiHostPoiLeaseDettaglio, rilasciaRadiceDown,
      segnaIncerto, segnaIncertoDelLancio, chiudiLancioPulito, valuta, barrieraHostPassiva, fotografa, inalterato, riconciliaLancio,
      osservaOmonima, sondaVeto, riconciliaLancioAttestato,
    };
  }

  // Un record v2 parla del nodo di adesso: stessa piattaforma e stessa
  // identita' del nodo (bootId, namespace dei processi, owner quando
  // dichiarati). La legge il riaggancio del canale, qui sotto; la prova di
  // riarmo e' piu' severa (creaProveRiarmo: identita' dichiarata e coincidente).
  // Mai throw: false = il record non e' di questo nodo.
  function recordParlaDelNodo(record) {
    if (!record || record.version !== 2) return false;
    if (record.identity && record.identity.platform !== platformSeam) return false;
    const nodo = identitaNodoOra();
    if (record.bootId && (!nodo || record.bootId !== nodo.bootId)) return false;
    if (record.pidNs && (!nodo || record.pidNs !== String(nodo.pidNamespaceInode))) return false;
    const owner = typeof identityOwnerInstanceId === 'function'
      ? identityOwnerInstanceId() : identityOwnerInstanceId;
    return !(record.ownerInstanceId && record.ownerInstanceId !== owner);
  }

  // L'incarnazione registrata e' VIVA, con la stessa nascita letta dal lettore
  // di identita' (lo stesso del riaggancio). Mai throw: false = non provata.
  function incarnazioneViva(pid, attesa) {
    return incarnazioneVivaCon(identitaProcSeam, pid, attesa);
  }

  // Prova del lancio e marcatura del record per il riarmo del controllo dopo
  // il riavvio del demone (cell-lease-server). La prova era gia' registrata
  // dal bootstrap, PRIMA degli endpoint: qui la si registra di nuovo con le
  // definizioni vive, e con lei la marcatura (barriera di una revoca che non
  // arriva sul disco).
  const proveRiarmo = creaProveRiarmo({
    cfg, defsDi: () => cache.defs, platform: platformSeam, processIdentity: processIdentitySeam,
    identitaProc: identitaProcSeam, identitaNodo: identitaNodoOra,
    ownerDi: () => (typeof identityOwnerInstanceId === 'function' ? identityOwnerInstanceId() : identityOwnerInstanceId),
  });
  if (leaseManager && typeof leaseManager.registraProvaLancio === 'function') {
    leaseManager.registraProvaLancio(proveRiarmo.provaLancio);
  }
  if (leaseManager && typeof leaseManager.registraMarcaturaIncerto === 'function') {
    leaseManager.registraMarcaturaIncerto(proveRiarmo.marcaIncerto);
  }

  // RIAGGANCIO PROVATO DEL CANALE DI CONTROLLO. Dopo un riavvio di questo
  // processo il canale aperto alla creazione non esiste piu', ma il record del
  // lancio porta l'identita' completa del server e del supervisore (pid e
  // nascita) e la sessione puo' essere ancora viva. Qui si riapre una
  // connessione di controllo SOLO se tutte le prove del record coincidono con
  // cio' che il nodo vede adesso: stesso socket, stessa identita' del nodo
  // (bootId, namespace e owner), stesse incarnazioni vive di server e
  // supervisore, e — SULLA STESSA CONNESSIONE appena aperta — un display-message
  // che restituisce esattamente pid/sessione/pane/supervisore registrati, con
  // l'identita' del server ricontrollata DOPO. Verifica e comando viaggiano su
  // una sola connessione, la regola gia' accettata dal valutatore: un server
  // sostituito sullo stesso pathname avrebbe pid o nascita diversi, e la
  // sostituzione a connessione aperta produce EOF. Una sola discrepanza chiude
  // il canale appena aperto e lascia il rifiuto di oggi. Mai throw: null = non
  // riagganciato, il chiamante prosegue come se nulla fosse stato tentato.
  async function riagganciaCanale(cell, letto) {
    const esistente = canaliControllo.get(cell.tmuxSession);
    if (esistente && !esistente.morto()) return esistente;
    if (esistente) { esistente.chiudi(); canaliControllo.delete(cell.tmuxSession); }
    if (!letto || letto.stato !== 'presente' || !letto.record) return null;
    const record = letto.record;
    const pidValido = (n) => Number.isSafeInteger(record[n]) && record[n] > 1;
    // Si agisce solo su un record con l'identita' completa: v2 attested
    // qualificato con nascita di server e supervisore, oppure un v1 completo.
    if (record.version === 2) {
      if (record.phase !== 'attested' || record.qualificato !== true) return null;
      if (!pidValido('serverPid') || !Number.isFinite(record.serverStarttime)) return null;
      if (!pidValido('panePid') || !Number.isFinite(record.paneStarttime)) return null;
    } else if (record.version === 1) {
      if (!pidValido('serverPid') || !pidValido('panePid')) return null;
      if (!Number.isFinite(record.paneStarttime)) return null;
    } else {
      return null;
    }
    if (typeof record.sessionId !== 'string' || !/^\$[0-9]+$/.test(record.sessionId)) return null;
    if (typeof record.paneId !== 'string' || !/^%[0-9]+$/.test(record.paneId)) return null;
    // (1) il record parla del nodo di adesso: stesso socket e stessa identita'
    // del nodo (bootId, namespace dei processi, owner quando dichiarati).
    const socketCorrente = sharedTmuxSocketPath();
    if (record.tmuxSocket !== socketCorrente) return null;
    if (record.version === 2 && !recordParlaDelNodo(record)) return null;
    // (2) le incarnazioni registrate vivono ancora, con la stessa nascita letta
    // da /proc (v1: del solo supervisore; del server il record non ha nascita,
    // resta il pid da confermare sulla connessione).
    if (record.version === 2 && !incarnazioneViva(record.serverPid, record.serverStarttime)) return null;
    if (!incarnazioneViva(record.panePid, record.paneStarttime)) return null;
    // (3) la nuova connessione di controllo verso il server del lancio.
    const canale = await tmuxControl.apri({
      tmuxBin, socket: socketCorrente, sessionId: record.sessionId, env: minimalEnv(),
    });
    if (!canale) return null;
    const scarta = () => {
      try { canale.chiudi(); } catch (_) { /* best-effort */ }
    };
    try {
      // (4) SULLA STESSA CONNESSIONE: i quattro valori del lancio, esattamente.
      const fmt = await canale.formato(record.sessionId,
        '#{pid} #{session_id} #{pane_id} #{pane_pid}');
      if (!fmt || fmt.ok !== true || fmt.morto) { scarta(); return null; }
      const atteso = `${record.serverPid} ${record.sessionId} ${record.paneId} ${record.panePid}`;
      if (fmt.testo.trim() !== atteso) { scarta(); return null; }
      // (5) il server e' ancora la stessa incarnazione DOPO la lettura.
      if (canale.morto()) { scarta(); return null; }
      if (record.version === 2 && !incarnazioneViva(record.serverPid, record.serverStarttime)) {
        scarta();
        return null;
      }
    } catch (_) {
      scarta();
      return null;
    }
    // (6) la connessione riaperta diventa il canale posseduto del lancio.
    canaliControllo.set(cell.tmuxSession, canale);
    const log = typeof cfg.log === 'function' ? cfg.log : console.warn;
    log(`fleet control channel re-adopted for cell ${cell.id} (${record.sessionId})`);
    return canale;
  }

  // Diagnosi, in SOLA LETTURA, di una sessione omonima a record assente
  // (lib/fleet/namesake.js): id $N, pid del server tmux e quarantena. Nessun
  // effetto: due client tmux in lettura, nessuna scrittura. `presenzaLetta` e'
  // l'esito di has-session che il chiamante ha gia' letto; senza, lo legge qui
  // con lo stesso comando del down.
  async function diagnosiOmonima(cell, targetRoot, presenzaLetta = null) {
    const presenza = presenzaLetta || await tmuxExec(tmuxBin,
      ['has-session', '-t', `=${cell.tmuxSession}`], { env: minimalEnv(), timeoutMs: 2000 });
    return namesake.diagnostica({
      presenza: esitoAssenzaSessione(presenza) ? 'assente' : (!presenza.err ? 'presente' : 'non-dichiarata'),
      tmuxExec, tmuxBin, env: minimalEnv(), sessione: cell.tmuxSession, targetRoot,
      nascitaProc: leggiNascitaValida,
    });
  }

  // Il corpo vero del down. Vive qui, DENTRO la serializzazione del ciclo di
  // vita: down() e' il lock per cella, downSerializzato() e' l'operazione. Un
  // down che girasse fuori dalla fila di up vedrebbe «nessuna sessione» mentre
  // un lancio e' ancora in attesa (broker, tmux), risponderebbe ok, e la
  // sessione nascerebbe un istante dopo: la cella resterebbe viva dopo uno stop
  // che ha dichiarato successo. restart() usa questa variante interna, non
  // down(): il lock e' gia' tenuto dal chiamante (niente doppia acquisizione).
  async function downSerializzato(cellId /* , opts */) {
    if (readonly()) throw httpError(403, 'READONLY: down bloccato');
    abortaOsservatore(cellId);
    if (typeof ensureProtection === 'function') await ensureProtection();
    const defs = reloadDefs();
    const cell = findCell(defs, cellId);
    if (!cell) throw httpError(400, `cella sconosciuta: ${cellId}`);
    const engine = findEngine(defs, cell.engine) || {};
    const budgetTotale = Number.isSafeInteger(cfg.groupStopBudgetMs)
      && cfg.groupStopBudgetMs >= 200 && cfg.groupStopBudgetMs <= 15000
      ? cfg.groupStopBudgetMs : 8000;
    // `let`: the only writer is the exit window of the stop (estendiDeadline
    // below), at most once and by at most FINESTRA_USCITA_OLTRE_MAX_MS.
    let scadenzaTotale = cooldownNow() + budgetTotale;
    // Una sola deadline, quella di questo down: vale dentro le tre prove e
    // prima di barriera e commit (un riscontro arrivato dopo non chiude il
    // lancio). Il percorso di riconciliazione e' quello CONDIVISO: valutatore,
    // barriere, fotografia e commit vivono in creaPercorsoRiconciliazione,
    // riusati dagli endpoint espliciti (launch-state/reconcile).
    const {
      targetRoot, budgetFinito, timeoutResiduo, faseHostDown, chiudiHostPoiLeaseDettaglio, rilasciaRadiceDown,
      segnaIncerto, segnaIncertoDelLancio, chiudiLancioPulito, valuta, barrieraHostPassiva, fotografa, inalterato, riconciliaLancio,
    } = creaPercorsoRiconciliazione(cell, { scadenzaTotale, scadenzaViva: () => scadenzaTotale });
    // Il teardown usa SOLO gli id del lancio posseduto ($sessione dal record
    // scritto alla creazione), MAI il nome della sessione: il nome e' un
    // indirizzo riutilizzabile e fermare «chi lo occupa ora» significherebbe
    // toccare una sessione che questo NC non ha lanciato. Senza record non
    // si agisce: l'esito e' onesto, non un bluff di successo.
    assicuraScrittore('teardown');
    completaCommitPendente(cell, 'teardown');
    const letto = launchTarget.leggi(targetRoot, cell.tmuxSession);
    // Un canale di controllo orfano (record rimosso fuori banda, cella mai
    // registrata da questo lancio) non autorizza nulla: si chiude e basta.
    // Chiudere la PROPRIA connessione non e' un teardown, non tocca il server.
    const chiudiCanaleOrfano = () => {
      const c = canaliControllo.get(cell.tmuxSession);
      if (c) { c.chiudi(); canaliControllo.delete(cell.tmuxSession); }
    };
    if (letto.stato === 'indeterminato') {
      chiudiCanaleOrfano();
      throw httpError(409,
        `down rifiutato per la cella ${cell.id}: record del lancio non leggibile, identità non dimostrabile (nessuna azione eseguita)`,
        null, { phase: 'teardown', code: 'IDENTITY_UNVERIFIED' });
    }
    if (letto.stato === 'assente') {
      chiudiCanaleOrfano();
      // Diagnosi in SOLA LETTURA per nome (nessun effetto): distingue «cella
      // gia' ferma» (idempotente) da «sessione omonima NON posseduta» (rifiuto
      // esplicito: NC non puo' dimostrare che sia la sua).
      const omonima = await tmuxExec(tmuxBin,
        ['has-session', '-t', `=${cell.tmuxSession}`], { env: minimalEnv(), timeoutMs: 2000 });
      if (!esitoAssenzaSessione(omonima)) {
        if (!omonima.err) {
          // Le prove dell'omonima entrano in data e la frase dice la via
          // d'uscita (lib/fleet/namesake.js); stato, codice, fase e la frase
          // di prima restano. Una diagnosi non riuscita lascia il 409 com'era.
          let diagnosi = null;
          try { diagnosi = await diagnosiOmonima(cell, targetRoot, omonima); } catch (_) { diagnosi = null; }
          throw httpError(409,
            `down rifiutato per la cella ${cell.id}: sessione omonima presente ma senza record del lancio di questo NC (nessuna azione eseguita)${namesake.codaMessaggio(diagnosi)}`,
            diagnosi, { phase: 'teardown', code: 'IDENTITY_UNVERIFIED' });
        }
        // La lettura non dichiara niente (timeout, errore di esecuzione, stderr
        // inatteso): l'assenza non e' provata e il «gia' fermo» non si dichiara.
        throw httpError(409,
          `down rifiutato per la cella ${cell.id}: esito del has-session non dichiarabile, assenza della sessione non provata (nessuna azione eseguita)`,
          null, { phase: 'teardown', code: 'IDENTITY_UNVERIFIED' });
      }
      cache = { ...cache, at: 0 };
      // Lancio risolto fuori banda (record assente): la guardia in-process
      // dell'incertezza si scioglie con lui — questo e' il recovery durevole
      // quando il marker non era arrivato su disco.
      esitiIncerti.delete(cell.tmuxSession);
      return { ok: true, cell: cellId, session: cell.tmuxSession, killed: false, outcome: 'alreadyAbsent' };
    }
    const target = letto.record;
    // Famiglia del LANCIO, letta dal record scritto alla creazione: e' un
    // fatto registrato, non una ricostruzione dall'engine aggiornato (che
    // puo' essere cambiato dopo il lancio) ne' dal contesto host (che puo'
    // essere corrotto o illeggibile proprio quando la barriera serve).
    // Record senza famiglia (pre-campo): ignoto, e l'ignoto resta soggetto
    // alla barriera — mai esente per default.
    const famigliaLancio = target.family === 'other' ? 'other' : 'vl';
    // Continuita' con il server della creazione: la
    // verifica e il comando di teardown viaggiano sulla STESSA connessione
    // di controllo aperta al lancio e posseduta da questo processo. Senza
    // canale (NC riavviato, apertura non riuscita) o con canale morto non
    // esiste continuita' dimostrabile: NESSUNA azione, nessun client tmux
    // nuovo per «riprovare» — un client nuovo si riconnetterebbe al pathname
    // del socket, che un sostituto puo' occupare.
    // Prima del rifiuto di sempre si prova il RIAGGANCIO provato del canale di
    // controllo: se il record dimostra l'identita' completa del lancio VIVO
    // (server e supervisore per pid e nascita, verifica e comando sulla stessa
    // connessione), il canale riaperto torna posseduto e il teardown prosegue
    // come se non fosse mai stato perso. Se non ci sono tutte le prove, resta
    // il percorso e il rifiuto di oggi.
    await riagganciaCanale(cell, letto);
    const canale = canaliControllo.get(cell.tmuxSession) || null;
    if (!canale || canale.morto()) {
      if (canale) { canale.chiudi(); canaliControllo.delete(cell.tmuxSession); }
      // Canale perso con record presente: il lancio PUO' essere gia' finito
      // mentre questo processo non guardava (riavvio di NC, canale morto).
      // Il rifiuto resta la regola; la chiusura del record e' concessa SOLO
      // alla congiunzione delle tre prove di morte — tutte in lettura: qui
      // non si uccide NESSUN supervisore ne' sessione, si chiude una pratica
      // su evidenza. La chiusura passa poi dalla barriera host->root di
      // chiudiHostPoiLease: per famiglia vl l'eventuale host si ferma con la
      // PROPRIA identita' attestata, mai con un kill di ripiego. Senza
      // anche una sola prova: 409 di oggi, nessuna azione, nessuno
      // sblocco cieco.
      const foto = fotografa(letto);
      const valutazione = await valuta(letto);
      if (!valutazione.riconciliabile) {
        // Budget: una chiusura tardiva non vale e l'incertezza si segna; ogni
        // altra mancanza di prova e' il 409 di sempre, nessuna azione.
        if (valutazione.blocchi.includes('BUDGET') && valutazione.blocchi.length === 1) {
          segnaIncertoDelLancio(target.launchId);
          throw httpError(409,
            `down rifiutato per la cella ${cell.id}: budget scaduto prima della chiusura del lancio (nessuna azione eseguita)`,
            { prove: valutazione },
            { phase: 'teardown', code: 'IDENTITY_UNVERIFIED' });
        }
        throw httpError(409,
          `down rifiutato per la cella ${cell.id}: nessuna connessione di controllo posseduta dal lancio (identità non dimostrabile, nessuna azione eseguita) [${valutazione.classificazione}: ${valutazione.blocchi.join(',') || 'nessuna prova'}]`,
          { prove: valutazione },
          { phase: 'teardown', code: 'IDENTITY_UNVERIFIED' });
      }
      if (budgetFinito()) {
        segnaIncertoDelLancio(target.launchId);
        throw httpError(409,
          `down rifiutato per la cella ${cell.id}: budget scaduto prima della barriera host (nessuna azione eseguita)`,
          null, { phase: 'teardown', code: 'IDENTITY_UNVERIFIED' });
      }
      // Barriera host -> claim -> record in quarantena (riconciliaLancio): la
      // morte del supervisore e una lease non live non provano che un host
      // SEPARATO sia fermo. Host ignoto, tuple mutata, pin/probe non
      // attestabile o claim non rilasciata conservano record e guardia
      // incerta — mai una chiusura con l'host ancora da giudicare.
      let riconciliato;
      try {
        riconciliato = await riconciliaLancio(letto, valutazione, foto);
      } catch (e) {
        segnaIncertoDelLancio(target.launchId);
        throw e;
      }
      if (riconciliato.outcome !== 'reconciled') {
        segnaIncertoDelLancio(target.launchId);
        const diagnosi = testoMotivoQuarantena(riconciliato.motivoQuarantena);
        throw httpError(409,
          `down refused for cell ${cell.id}: reconciliation not completed (${riconciliato.codice}${riconciliato.dettaglio ? `/${riconciliato.dettaglio}` : ''})${diagnosi ? `; ${diagnosi}` : ''}; no record closure`,
          { prove: valutazione, riconciliazione: riconciliato },
          { phase: 'teardown', code: 'IDENTITY_UNVERIFIED' });
      }
      if (leaseManager && typeof leaseManager.revokeControl === 'function') {
        try { leaseManager.revokeControl(cell.id); } catch (_) {}
      }
      cache = { ...cache, at: 0 };
      return {
        ok: true, cell: cellId, session: cell.tmuxSession, killed: false,
        outcome: valutazione.classificazione === 'never-materialized' ? 'resolved-unlaunched' : 'resolved-dead',
        host: riconciliato.host,
        ...(riconciliato.hostDetail ? { hostDetail: riconciliato.hostDetail } : {}),
      };
    }
    const liberaCanale = () => {
      canale.chiudi();
      canaliControllo.delete(cell.tmuxSession);
    };
    // FENCE DEL LANCIO: l'identita' congelata all'ingresso deve valere fino al
    // commit, e va RICONTROLLATA dopo ogni await. La morte di un server vecchio
    // non autorizza a chiudere un lancio nuovo; sul rifiuto non si marca nulla,
    // perche' il record in quel momento appartiene al lancio nuovo.
    const verificaFenceLancio = () => {
      const corrente = targetRoot ? launchTarget.leggi(targetRoot, cell.tmuxSession) : null;
      if (!corrente || corrente.stato !== 'presente'
        || !corrente.record || corrente.record.launchId !== target.launchId) {
        liberaCanale();
        throw httpError(409,
          `down rifiutato per la cella ${cell.id}: l'identita' del lancio e' cambiata durante l'attesa (nessuna azione eseguita)`,
          null, { phase: 'teardown', code: 'IDENTITY_UNVERIFIED' });
      }
    };
    // Recupero NELLA STESSA down: dopo l'uscita PROVATA del supervisore, se
    // il canale non da' il verdetto sulla sessione, il lancio si chiude qui —
    // stessa chiamata, stesso lock della cella, stesso launchId e stesso
    // record — con la congiunzione delle TRE prove in lettura (le stesse del
    // down senza canale), poi barriera host attestata, rilascio della root,
    // rimozione durevole del record e revoke/cleanup. Una sola deadline,
    // quella originaria del down: nessun timer nuovo. Nessun client o canale
    // nuovo per comandi distruttivi e nessun kill tmux aggiuntivo: l'eventuale
    // host-stop usa la propria identita' attestata, il lease non si revoca
    // prima per «diventare» non live. Esito DISTINTO: attested-recovery; il
    // resolved-dead resta del down successivo (canale assente all'ingresso).
    // Se una prova manca, il budget scade o la barriera fallisce: null o
    // throw, e il chiamante resta sull'esito non pulito di oggi.
    let hostPrimaEsito = null;
    const recuperoNellaStessaDown = async () => {
      if (budgetFinito()) return null;
      const foto = fotografa(letto);
      const valutazione = await valuta(letto);
      if (!valutazione.riconciliabile || budgetFinito()) return null;
      let riconciliato;
      try {
        riconciliato = await riconciliaLancio(letto, valutazione, foto, hostPrimaEsito);
      } catch (e) {
        segnaIncertoDelLancio(target.launchId);
        throw e;
      }
      if (riconciliato.outcome !== 'reconciled') {
        segnaIncertoDelLancio(target.launchId);
        return null;
      }
      liberaCanale();
      if (leaseManager && typeof leaseManager.revokeControl === 'function') {
        try { leaseManager.revokeControl(cell.id); } catch (_) {}
      }
      cache = { ...cache, at: 0 };
      return {
        host: riconciliato.host,
        ...(riconciliato.hostDetail ? { hostDetail: riconciliato.hostDetail } : {}),
      };
    };
    const valutaGruppo = async () => {
      if (!(leaseManager && typeof leaseManager.controlArmato === 'function' && leaseManager.controlArmato(cell.id))) {
        return null;
      }
      const idCanale = typeof leaseManager.controlLaunchId === 'function'
        ? leaseManager.controlLaunchId(cell.id) : null;
      if (idCanale && idCanale !== target.launchId) {
        return { outcome: 'identity-lost', conti: null };
      }
      const ora = cooldownNow();
      if (ora >= scadenzaTotale) {
        return { outcome: 'stop-unknown', conti: null };
      }
      const residuo = scadenzaTotale - ora;
      const grazia = Math.min(2000, Math.max(200, residuo - 500));
      // Identita' del gruppo del supervisore CATTURATA PRIMA dello stop:
      // dopo l'uscita del supervisore il PID del pane e' sparito e /proc/<pid>
      // non esiste piu'. Conservare il gruppo prima di inviare i segnali di stop
      // permette all'osservatore post-uscita di quantificare i residui reali.
      const pidSupervisore = target && Number.isInteger(target.panePid) && target.panePid > 0
        ? target.panePid : null;
      const pgrpSupervisore = pidSupervisore
        ? (leggiProcessiSeam ? leggiPgrpDaProcessi(leggiProcessiSeam, pidSupervisore) : leggiPgrp(pidSupervisore))
        : null;
      const starttimeSupervisore = pidSupervisore ? leggiNascitaValida(pidSupervisore) : null;
      const pollMsUscita = platformSeam === 'darwin' ? 100 : 20;
      // Identita' del CAPOGRUPPO, catturata separatamente e prima dei segnali:
      // `starttimeSupervisore` e' la nascita del panePid, che non e'
      // necessariamente il processo il cui pid coincide col numero di gruppo.
      // Confrontare quella con /proc/<pgrp>/stat senza aver provato che siano
      // lo stesso processo sarebbe proprio la confusione da evitare. Se la
      // nascita del capo non e' leggibile ora, la sonda non partira' dopo.
      let identitaCapogruppo = null;
      if (pgrpSupervisore) {
        try { identitaCapogruppo = identitaProcSeam(pgrpSupervisore); } catch (_) {
          identitaCapogruppo = null;
        }
      }
      return attendiFermataGruppo({
        leaseManager,
        cellId: cell.id,
        launchId: target.launchId,
        monoNow: cooldownNow,
        deadlineAt: scadenzaTotale,
        graziaMs: grazia,
        // Exit window: group-stop.js asks to move the deadline of THIS down when
        // the group is proven empty and only the exit proof is missing. It can
        // only move it later, and never by more than its own cap.
        estendiDeadline: (nuova) => {
          if (Number.isFinite(nuova) && nuova > scadenzaTotale
            && nuova <= scadenzaTotale + FINESTRA_USCITA_OLTRE_MAX_MS) scadenzaTotale = nuova;
        },
        attendiUscita: async (finestra) => {
          // With the exit window granted, the lease socket close is awaited as
          // long as the window (the option is absent otherwise: 100 ms as ever).
          const attesaChiusura = finestra && Number.isSafeInteger(finestra.finestraUscitaMs) && finestra.finestraUscitaMs > 0
            ? { attesaChiusuraMs: finestra.finestraUscitaMs } : {};
          // Prova REALE e correlata al lancio, distinta da EOF: solo l'attesa
          // del supervisore esposta dal leaseManager e' una prova. API
          // mancante => { provato: false }: nessuna prova, esito ignoto.
          // Il valore restituito non viene promosso: false o assenza resta { provato: false }.
          if (leaseManager && typeof leaseManager.attendiUscita === 'function') {
            const res = await leaseManager.attendiUscita(cell.id, {
              launchId: target.launchId,
              panePid: target.panePid,
              starttime: starttimeSupervisore,
              pollMs: pollMsUscita,
              // Il residuo della deadline della down, con un margine perche' la
              // prova possa dire il suo motivo prima del taglio esterno.
              timeoutMs: Math.max(500, scadenzaTotale - cooldownNow() - 100),
              ...attesaChiusura,
            });
            if (res === true) return { provato: true };
            if (res && typeof res === 'object' && res.provato === true) return { provato: true };
            return { provato: false, motivo: motivoUscitaBounded(res && res.motivo) };
          }
          if (leaseManager && typeof leaseManager.osservaUscita === 'function') {
            const res = await leaseManager.osservaUscita(cell.id, {
              launchId: target.launchId,
              panePid: target.panePid,
              starttime: starttimeSupervisore,
              pollMs: pollMsUscita,
              timeoutMs: Math.max(500, scadenzaTotale - cooldownNow() - 100),
              ...attesaChiusura,
            });
            if (res === true) return { provato: true };
            if (res && typeof res === 'object' && res.provato === true) return { provato: true };
            return { provato: false, motivo: motivoUscitaBounded(res && res.motivo) };
          }
          return { provato: false };
        },
        osserva: (limite) => {
          if (typeof leaseManager.osservaGruppo === 'function') {
            const mock = leaseManager.osservaGruppo(cell.id);
            if (mock) return mock;
          }
          // Gruppo del supervisore acquisito PRIMA dello stop. Dopo l'uscita
          // provata il demone non e' piu' membro del gruppo: sonda a segnale
          // zero (ESRCH = percorso rapido), poi breve retry e censimento
          // cooperativo a tempo nel residuo della stessa deadline, perche' un
          // processo uscito e non raccolto tiene il PGID senza essere un
          // residuo. Nessun ripiego sul pgrp riletto DOPO la morte.
          // Elenco COMPLETO dei membri del lancio noti con IDENTITA' (pid +
          // nascita): senza, il censimento non puo' dire niente su chi e' uscito
          // dal gruppo e nessuna promozione a gruppo chiuso e' una prova. Un
          // membro noto senza nascita leggibile rende l'elenco NON disponibile
          // (null), mai «completo» per difetto.
          let membriNoti = [];
          if (pidSupervisore) {
            if (Number.isFinite(starttimeSupervisore)) {
              membriNoti.push({ pid: pidSupervisore, nascita: starttimeSupervisore });
            } else membriNoti = null;
          }
          if (membriNoti && pgrpSupervisore && pgrpSupervisore !== pidSupervisore
            && identitaCapogruppo && Number.isFinite(identitaCapogruppo.nascita)) {
            membriNoti.push({ pid: pgrpSupervisore, nascita: identitaCapogruppo.nascita });
          }
          return osservaGruppoDopoUscita({
            pgrp: pgrpSupervisore,
            identita: identitaCapogruppo,
            deadlineAt: limite,
            monoNow: cooldownNow,
            noti: membriNoti,
            // Darwin: gruppo del demone, capogruppo e censimento dalla tabella
            // di ps, con l'identita' del capo dalla lettura Darwin del runtime.
            ...(leggiProcessiSeam ? { leggiProcessi: leggiProcessiSeam, leggiIdentita: identitaProcSeam } : {}),
          });
        },
        // Attestazione della sessione SUL canale posseduto, dopo la prova di
        // uscita: solo il verdetto specifico di has-session sul target (su
        // questa connessione, nessun client nuovo) attesta l'assenza. La
        // morte del client NON attesta: EOF/timeout/sostituzione sono
        // indistinguibili dalla fine della sessione. Vedi classificaEsito e
        // attestazioneAssenzaCanale.
        verificaSessioneAssente: () => {
          // Stesso contratto del rollback: il residuo della deadline della down,
          // riletto qui, con lo stesso margine delle prove di uscita accanto.
          const residuo = scadenzaTotale - cooldownNow() - 100;
          return residuo > 0
            ? attestazioneAssenzaCanale(canale, target.sessionId, Math.min(residuo, 5000))
            : Promise.resolve(false);
        },
      });
    };
    // Gia' assente PER ID, osservato SUL canale posseduto: il record viene
    // meno insieme alla sessione.
    const vivePerId = await canale.hasSession(target.sessionId);
    if (vivePerId.morto) {
      // La connessione e' morta DURANTE la verifica: il client -C attached
      // esce anche con la fine della sessione, ma la sua morte da sola non
      // PROVA niente (EOF, timeout e sostituzione del server sono indistingui-
      // bili e nessuna correlazione temporale li separa). Prima del rifiuto si
      // giudica il gruppo: si chiude SOLO con attestazione VERA — uscita del
      // supervisore provata E assenza della sessione attestata dal verdetto
      // specifico di has-session sul canale posseduto (verificaSessioneAssente
      // non considera la morte del client una prova). Senza attestazione, se
      // l'uscita del supervisore e' provata, il recupero a tre prove chiude
      // NELLA STESSA down (attested-recovery); se anche quelle mancano, il
      // rifiuto resta quello di oggi: nessun comando inviato, nessun esito
      // dichiarabile, zero kill (un sostituto puo' gia' occupare il pathname)
      // e il recupero resta al down successivo.
      const attestazione = await valutaGruppo();
      const chiusoDaAttestazione = !!(attestazione
        && attestazione.attestato === true && esitoGruppoPulito(attestazione.outcome));
      if (!chiusoDaAttestazione) {
        // Uscita del supervisore PROVATA e canale morto senza verdetto: il
        // recupero a tre prove chiude QUI, nella stessa down (attested-
        // recovery), senza nuovi teardown. Se le prove non si completano la
        // guardia incerta si MARCA: il lancio resta aperto fino al down
        // successivo, nessuno sblocco cieco.
        if (attestazione && attestazione.uscito === true) {
          const recupero = await recuperoNellaStessaDown();
          if (recupero) {
            return {
              ok: true, cell: cellId, session: cell.tmuxSession, killed: false,
              outcome: 'attested-recovery', host: recupero.host,
              ...(recupero.hostDetail ? { hostDetail: recupero.hostDetail } : {}),
            };
          }
          segnaIncertoDelLancio(target.launchId);
        }
        liberaCanale();
        throw httpError(500,
          `down non dichiarabile per la cella ${cell.id}: connessione di controllo persa durante la verifica (nessun comando inviato)`,
          null, { phase: 'teardown', code: 'STOP_UNKNOWN' });
      }
      let hostChiusura;
      try {
        hostChiusura = await chiudiHostPoiLeaseDettaglio(target.launchId, famigliaLancio);
      } catch (e) {
        // Percorso eccezionale: prima la fence, poi la marcatura del NOSTRO lancio.
        verificaFenceLancio();
        segnaIncertoDelLancio(target.launchId);
        throw e;
      }
      verificaFenceLancio();
      liberaCanale();
      chiudiLancioPulito(target.launchId);
      if (leaseManager && typeof leaseManager.revokeControl === 'function') {
        try { leaseManager.revokeControl(cell.id); } catch (_) {}
      }
      cache = { ...cache, at: 0 };
      return {
        ok: true, cell: cellId, session: cell.tmuxSession, killed: false,
        outcome: 'attested-exit', host: hostChiusura.outcome,
        ...(hostChiusura.detail ? { hostDetail: hostChiusura.detail } : {}),
      };
    }
    if (!vivePerId.ok) {
      // Un %error generico (o un argomento rifiutato) NON e' un verdetto
      // sull'esistenza della sessione: e' un comando fallito. Solo il verdetto
      // specifico di tmux sul target — «can't find session», marcato
      // `assente` dal canale — prova l'assenza e autorizza la chiusura per
      // gia'-assente qui sotto. Senza verdetto: rifiuto, nessuna azione,
      // canale e record restano al loro posto.
      if (vivePerId.assente !== true) {
        throw httpError(409,
          `down rifiutato per la cella ${cell.id}: esito del has-session sul canale posseduto non dichiarabile, assenza della sessione non provata (nessuna azione eseguita)`,
          null, { phase: 'teardown', code: 'IDENTITY_UNVERIFIED' });
      }
      if (target.incerto) {
        const diNuovo = await valutaGruppo();
        if (diNuovo && !esitoGruppoPulito(diNuovo.outcome)) {
          const codice = codiceEsito(diNuovo.outcome);
          throw httpError(codice === 'IDENTITY_LOST' ? 409 : 500,
            `down incompleto per la cella ${cell.id}: stop del gruppo ${diNuovo.outcome}; l'assenza della sessione non chiude il lancio`,
            { outcome: diNuovo.outcome, conti: diNuovo.conti || null },
            { phase: 'teardown', code: codice });
        }
        const hostChiusura = await chiudiHostPoiLeaseDettaglio(target.launchId, famigliaLancio);
        verificaFenceLancio();
        liberaCanale();
        chiudiLancioPulito(target.launchId);
        if (leaseManager && typeof leaseManager.revokeControl === 'function') {
          try { leaseManager.revokeControl(cell.id); } catch (_) {}
        }
        cache = { ...cache, at: 0 };
        return {
          ok: true, cell: cellId, session: cell.tmuxSession, killed: false,
          outcome: diNuovo ? diNuovo.outcome : 'killed', host: hostChiusura.outcome,
          ...(hostChiusura.detail ? { hostDetail: hostChiusura.detail } : {}),
        };
      }
      // La barriera host viene PRIMA di togliere record e canale: se l'host
      // non si chiude pulito, il lancio resta com'e' — canale in mano, record
      // al posto, incertezza marcata — invece di dichiarare l'assenza con
      // l'host ancora da giudicare.
      let hostChiusuraAssente;
      try {
        hostChiusuraAssente = await chiudiHostPoiLeaseDettaglio(target.launchId, famigliaLancio);
      } catch (e) {
        // Percorso eccezionale: prima la fence, poi la marcatura del NOSTRO lancio.
        verificaFenceLancio();
        segnaIncertoDelLancio(target.launchId);
        throw e;
      }
      verificaFenceLancio();
      liberaCanale();
      chiudiLancioPulito(target.launchId);
      if (leaseManager && typeof leaseManager.revokeControl === 'function') {
        try { leaseManager.revokeControl(cell.id); } catch (_) {}
      }
      cache = { ...cache, at: 0 };
      return {
        ok: true, cell: cellId, session: cell.tmuxSession, killed: false,
        outcome: 'alreadyAbsent', host: hostChiusuraAssente.outcome,
        ...(hostChiusuraAssente.detail ? { hostDetail: hostChiusuraAssente.detail } : {}),
      };
    }
    // Host del lancio: prima la preparazione senza segnali, poi il probe.
    // Senza isolamento dimostrato, o senza uno stato none esplicito, non si
    // autorizza il gruppo e non si chiude la sessione. La barriera vale per
    // OGNI lancio di famiglia vl REGISTRATO: il contesto assente, corrotto,
    // illeggibile, di un altro lancio o non qualificato rifiuta QUI, prima di
    // stop del gruppo, teardown e shutdown — l'esito host non si scopre dopo
    // gli effetti. Claim e identità restano: il record non si tocca.
    if (famigliaLancio === 'vl') {
      const ownerHost = typeof identityOwnerInstanceId === 'function'
        ? identityOwnerInstanceId() : (identityOwnerInstanceId || 'local');
      let ctxHost = null;
      try { ctxHost = leggiContesto(vlCellBaseDir(home, ownerHost, cell.id)); } catch (_) { ctxHost = null; }
      const diQuesto = !!(ctxHost && ctxHost.launchId === target.launchId);
      if (!diQuesto) {
        // Un contesto illeggibile NON e' l'assenza della barriera: e' la
        // barriera non dimostrabile. Un errore di lettura non diventa mai
        // not-vl.
        segnaIncertoDelLancio(target.launchId);
        throw httpError(409,
          `down rifiutato per la cella ${cell.id}: contesto host del lancio assente, corrotto o non correlato (nessuna azione eseguita)`,
          { outcome: 'host-unresolvable' },
          { phase: 'teardown', code: 'HOST_UNRESOLVABLE' });
      }
      {
        if (ctxHost.errore || ctxHost.version !== 2) {
          segnaIncertoDelLancio(target.launchId);
          throw httpError(500,
            `host vl non isolato (host-unresolvable)`,
            { outcome: 'host-unresolvable' },
            { phase: 'teardown', code: 'HOST_UNRESOLVABLE' });
        }
        if (leaseManager && typeof leaseManager.controlArmato === 'function' && leaseManager.controlArmato(cell.id)) {
          const ora = cooldownNow();
          if (ora >= scadenzaTotale) {
            segnaIncertoDelLancio(target.launchId);
            throw httpError(500,
              `down incompleto per la cella ${cell.id}: preparazione senza segnali non conclusa entro il budget`,
              { outcome: 'stop-unknown' },
              { phase: 'teardown', code: 'STOP_UNKNOWN' });
          }
          const prep = await attendiPreparazione({
            leaseManager,
            cellId: cell.id,
            launchId: target.launchId,
            monoNow: cooldownNow,
            deadlineAt: scadenzaTotale,
          });
          if (!prep || prep.outcome !== 'prepared') {
            segnaIncertoDelLancio(target.launchId);
            throw httpError(500,
              `down incompleto per la cella ${cell.id}: preparazione senza segnali non conclusa`,
              { outcome: prep && prep.outcome },
              { phase: 'teardown', code: 'STOP_UNKNOWN' });
          }
        }
        const prima = await faseHostDown(target.launchId, famigliaLancio);
        // A CLEAN host stop (`host-stopped-clean`) is as safe an outcome as
        // `not-vl` and `host-already-stopped` — the launch proceeds to the
        // barriers and the durable close, without marking itself uncertain
        // (contract already used by chiudiHostPoiLease).
        if (prima.outcome !== 'not-vl' && prima.outcome !== 'host-already-stopped'
          && prima.outcome !== 'host-stopped-clean') {
          segnaIncertoDelLancio(target.launchId);
          // I rifiuti protetti dello stop expected (peer_mismatch, peer_unknown,
          // expected_invalid) hanno un CODICE LORO e la loro parola bounded nel
          // data: l'operatore vede quale dei tre e' stato, come gli altri esiti.
          const code = prima.code === 'HOST_IN_GROUP' ? 'HOST_IN_GROUP'
            : prima.outcome === 'host-identity-changed' ? 'HOST_IDENTITY_CHANGED'
            : prima.outcome === 'host-unresolvable' ? 'HOST_UNRESOLVABLE'
            : ESITI_STOP_ATTESTATI[prima.reason] || 'HOST_STOP_FAILED';
          const hostDetail = {
            ...(costruisciHostDetail(prima) || {}),
            ...(prima.motivoIsolamento ? { motivoIsolamento: prima.motivoIsolamento } : {}),
            ...(prima.reattestRefused ? { reattestRefused: prima.reattestRefused } : {}),
          };
          throw httpError(code === 'HOST_IN_GROUP' ? 409 : 500,
            `host vl non isolato (${prima.outcome}${prima.reason ? `, ${prima.reason}` : ''}${prima.motivoIsolamento ? `, isolamento ${prima.motivoIsolamento}` : ''})`,
            { outcome: prima.outcome, ...(prima.reason ? { reason: prima.reason } : {}),
              ...(prima.motivoIsolamento ? { motivoIsolamento: prima.motivoIsolamento } : {}),
              ...(prima.reattestRefused ? { reattestRefused: prima.reattestRefused } : {}),
              hostDetail },
            { phase: 'teardown', code });
        }
        hostPrimaEsito = prima;
      }
    }
    // Il gruppo si giudica PRIMA del teardown. Uno stop non dimostrato non
    // cancella il record e non ferma la sessione: un down successivo non
    // puo' trattare l'assenza come chiusura.
    const esitoGruppo = await valutaGruppo();
    // Il gruppo e' chiuso ma il kernel tiene ancora il PGID per un figlio
    // uscito e non raccolto: si dichiara cosi', con il conteggio, e il teardown
    // che chiude il pane e' cio' che lo rilascia. Una riga, nessun segreto.
    if (esitoGruppo && esitoGruppo.outcome === 'killed-zombie-held') {
      const log = typeof cfg.log === 'function' ? cfg.log : console.warn;
      log(`fleet down ${cell.id}: gruppo chiuso con zombi non raccolti `
        + `(zombie=${(esitoGruppo.conti && esitoGruppo.conti.zombie) || 0}, outcome=killed-zombie-held)`);
    }
    if (esitoGruppo && !esitoGruppoPulito(esitoGruppo.outcome)) {
      // Uscita del supervisore PROVATA e canale morto senza verdetto sulla
      // sessione (il censimento non dichiara): il recupero a tre prove puo'
      // chiudere qui, nella stessa down, senza nuovi teardown ne' kill. Con
      // il canale VIVO il verdetto resta possibile e il rifiuto e' quello di
      // oggi: il recupero e' solo per il canale che non risponde piu'.
      if (esitoGruppo.uscito === true && canale.morto()) {
        const recupero = await recuperoNellaStessaDown();
        if (recupero) {
          return {
            ok: true, cell: cellId, session: cell.tmuxSession, killed: false,
            outcome: 'attested-recovery', host: recupero.host,
            ...(recupero.hostDetail ? { hostDetail: recupero.hostDetail } : {}),
          };
        }
      }
      segnaIncertoDelLancio(target.launchId);
      const codice = codiceEsito(esitoGruppo.outcome);
      throw httpError(codice === 'IDENTITY_LOST' ? 409 : 500,
        `down incompleto per la cella ${cell.id}: stop del gruppo ${esitoGruppo.outcome}; nessuna sessione fermata`,
        {
          outcome: esitoGruppo.outcome,
          conti: esitoGruppo.conti || null,
          uscito: esitoGruppo.uscito === true,
          motivoUscita: esitoGruppo.motivoUscita || null,
          dopo: esitoGruppo.dopo || null,
          dopoMotivo: esitoGruppo.dopoMotivo || null,
          canaleMorto: canale && typeof canale.morto === 'function' ? canale.morto() === true : false,
        },
        { phase: 'teardown', code: codice });
    }
    if (cooldownNow() >= scadenzaTotale) {
      segnaIncertoDelLancio(target.launchId);
      liberaCanale();
      throw httpError(500,
        `down incompleto per la cella ${cell.id}: budget scaduto prima del teardown finale`,
        null, { phase: 'teardown', code: 'STOP_UNKNOWN' });
    }
    const r = await canale.killSession(target.sessionId);
    if (r.morto) {
      // Comando inviato senza risposta: resta ambiguo — A MENO CHE il gruppo
      // sia gia' pulito DA ATTESTAZIONE (uscita del supervisore provata e
      // assenza della sessione attestata dal VERDETTO specifico di
      // has-session nel valutaGruppo di questo down). Il censimento pulito da
      // solo NON basta, e la morte del canale non e' una prova: senza il
      // verdetto sulla sessione la risposta persa resta non dichiarabile.
      const daAttestazionePerVerdetto = !!(esitoGruppo
        && esitoGruppo.attestato === true && esitoGruppoPulito(esitoGruppo.outcome));
      // Il comando di teardown e' partito e la risposta non e' arrivata: il
      // canale posseduto e' morto e non puo' piu' dire se la sessione esiste.
      // Una connessione NUOVA, di sola lettura, puo' attestare l'assenza SOLO
      // sulla stessa incarnazione del server (pid+nascita congelati al lancio),
      // con l'id esatto della sessione: nessun kill, nessun invio, nessuna
      // creazione, nessuna risoluzione per nome. Se non attesta, resta il
      // rifiuto di sempre.
      let attestatoDaNuovaConnessione = false;
      let motivoAttestazione = null;
      if (!daAttestazionePerVerdetto && esitoGruppo && esitoGruppo.uscito === true) {
        try {
          const nuova = await attestaSeam({
            tmuxBin,
            socket: target.tmuxSocket,
            sessionId: target.sessionId,
            serverPid: target.serverPid,
            serverStarttime: target.serverStarttime,
            deadlineAt: scadenzaTotale,
            monoNow: cooldownNow,
            leggiStarttimeProc: starttimeSeam,
            leggiIdentitaProc: identitaProcSeam,
          });
          attestatoDaNuovaConnessione = !!(nuova && nuova.attestato === true);
          motivoAttestazione = nuova && typeof nuova.motivo === 'string' ? nuova.motivo : null;
        } catch (_) {
          attestatoDaNuovaConnessione = false;
          motivoAttestazione = 'errore';
        }
      }
      const daAttestazione = daAttestazionePerVerdetto || attestatoDaNuovaConnessione;
      if (daAttestazione) {
        // FENCE: la morte di un server VECCHIO non autorizza a chiudere un
        // lancio NUOVO. Prima di toccare record e lease, l'identita' del lancio
        // deve essere ancora quella congelata all'ingresso di questa down.
        verificaFenceLancio();
      }
      if (!daAttestazione) {
        // Comando di teardown gia' inviato, risposta persa e uscita del
        // supervisore PROVATA: il recupero a tre prove chiude nella stessa
        // down (attested-recovery, killed resta true perche' il kill era
        // gia' partito). Nessun comando nuovo, nessun replay.
        if (esitoGruppo && esitoGruppo.uscito === true) {
          const recupero = await recuperoNellaStessaDown();
          if (recupero) {
            return {
              ok: true, cell: cellId, session: cell.tmuxSession, killed: true,
              outcome: 'attested-recovery', host: recupero.host,
              ...(recupero.hostDetail ? { hostDetail: recupero.hostDetail } : {}),
            };
          }
        }
        // Comando inviato senza risposta: NON si dichiara ne' successo ne'
        // fallimento. Record trattenuto, zero azioni ulteriori.
        // Con l'uscita del supervisore PROVATA la lease di controllo di QUESTO
        // lancio si rilascia PRIMA del rifiuto: il canale e' morto e la grace
        // che il demone arma bloccherebbe il prossimo up (LEASE_BLOCKS). Una
        // lease di un altro lancio non si tocca.
        if (esitoGruppo && esitoGruppo.uscito === true) {
          rilasciaLeaseDelLancio(leaseManager, cell.id, target.launchId);
        }
        segnaIncertoDelLancio(target.launchId);
        liberaCanale();
        // Il rifiuto deve dire PERCHE': esito del giudizio del gruppo, conti e
        // motivo dell'attestazione di sola lettura. Solo enumerazioni e numeri:
        // nessun errore grezzo, nessun segreto, nessun percorso.
        {
          const log = typeof cfg.log === 'function' ? cfg.log : console.warn;
          log(`fleet down ${cell.id}: risposta del teardown persa `
            + `(outcome=${esitoGruppo ? esitoGruppo.outcome : 'nessuno'}, `
            + `conti=${JSON.stringify((esitoGruppo && esitoGruppo.conti) || null)}, `
            + `attestazione=${motivoAttestazione || 'non-tentata'})`);
        }
        throw httpError(500,
          `down non dichiarabile per la cella ${cell.id}: connessione di controllo persa dopo il comando di teardown`,
          {
            outcome: esitoGruppo ? esitoGruppo.outcome : null,
            conti: (esitoGruppo && esitoGruppo.conti) || null,
            attestazione: motivoAttestazione,
          },
          { phase: 'teardown', code: 'STOP_UNKNOWN' });
      }
      let hostChiusura;
      try {
        hostChiusura = await chiudiHostPoiLeaseDettaglio(target.launchId, famigliaLancio, null, hostPrimaEsito);
      } catch (e) {
        // Percorso eccezionale: prima la fence, poi la marcatura del NOSTRO lancio.
        verificaFenceLancio();
        segnaIncertoDelLancio(target.launchId);
        throw e;
      }
      verificaFenceLancio();
      liberaCanale();
      chiudiLancioPulito(target.launchId);
      if (leaseManager && typeof leaseManager.revokeControl === 'function') {
        try { leaseManager.revokeControl(cell.id); } catch (_) {}
      }
      cache = { ...cache, at: 0 };
      return {
        ok: true, cell: cellId, session: cell.tmuxSession, killed: true,
        outcome: 'attested-exit', host: hostChiusura.outcome,
        ...(hostChiusura.detail ? { hostDetail: hostChiusura.detail } : {}),
      };
    }
    if (!r.ok) {
      segnaIncertoDelLancio(target.launchId);
      liberaCanale();
      throw httpError(500,
        `tmux kill-session failed: ${redactSecrets((r.testo || '').trim() || 'teardown rifiutato dal server', engine, cell)}`,
        null, { phase: 'teardown', code: 'KILL_SESSION_FAILED' });
    }
    // killed:true SOLO dopo verifica: rc0 da solo non prova che la sessione
    // sia finita davvero (e un teardown da dichiarare riuscito deve esserlo).
    const dopo = await canale.hasSession(target.sessionId);
    if (dopo.morto) {
      // Il client di controllo e' ATTACCATO alla sessione di questo lancio:
      // un kill-session ACCETTATO (risposta ricevuta sul canale vivo)
      // chiude quella sessione, e il client attached esce con lei. La morte
      // del canale DOPO il comando accettato e' quindi la conferma osservata
      // sul canale posseduto — il client esce solo se la sessione (o il
      // server che la contiene) finisce — non un esito ambiguo: nessun
      // client nuovo viene aperto per «rivedere» sul pathname del socket.
      // Restano ambigui, e restano STOP_UNKNOWN, i casi in cui la risposta
      // del comando non e' mai arrivata.
      // La barriera host resta PRIMA di togliere record e canale anche qui:
      // il kill accertato chiude la sessione, non il giudizio sull'host.
      let hostChiusura;
      try {
        hostChiusura = await chiudiHostPoiLeaseDettaglio(target.launchId, famigliaLancio, null, hostPrimaEsito);
      } catch (e) {
        // Percorso eccezionale: prima la fence, poi la marcatura del NOSTRO lancio.
        verificaFenceLancio();
        segnaIncertoDelLancio(target.launchId);
        throw e;
      }
      verificaFenceLancio();
      liberaCanale();
      chiudiLancioPulito(target.launchId);
      if (leaseManager && typeof leaseManager.revokeControl === 'function') {
        try { leaseManager.revokeControl(cell.id); } catch (_) {}
      }
      cache = { ...cache, at: 0 };
      return {
        ok: true, cell: cellId, session: cell.tmuxSession, killed: true,
        outcome: esitoGruppo ? esitoGruppo.outcome : 'killed',
        host: hostChiusura.outcome,
        ...(hostChiusura.detail ? { hostDetail: hostChiusura.detail } : {}),
        ...(esitoGruppo && esitoGruppo.conti ? { conti: esitoGruppo.conti } : {}),
      };
    }
    if (dopo.ok) {
      segnaIncertoDelLancio(target.launchId);
      liberaCanale();
      throw httpError(500,
        `down incompleto per la cella ${cell.id}: kill-session accettato ma la sessione risulta ancora presente`,
        null, { phase: 'teardown', code: 'STOP_INCOMPLETE' });
    }
    let hostChiusura;
    try {
      hostChiusura = await chiudiHostPoiLeaseDettaglio(target.launchId, famigliaLancio, null, hostPrimaEsito);
    } catch (e) {
      // Percorso eccezionale: prima la fence, poi la marcatura del NOSTRO lancio.
      verificaFenceLancio();
      segnaIncertoDelLancio(target.launchId);
      throw e;
    }
    verificaFenceLancio();
    liberaCanale();
    chiudiLancioPulito(target.launchId);
    if (leaseManager && typeof leaseManager.revokeControl === 'function') {
      try { leaseManager.revokeControl(cell.id); } catch (_) {}
    }
    cache = { ...cache, at: 0 };
    return {
      ok: true, cell: cellId, session: cell.tmuxSession, killed: true,
      outcome: esitoGruppo ? esitoGruppo.outcome : 'killed',
      host: hostChiusura.outcome,
      ...(hostChiusura.detail ? { hostDetail: hostChiusura.detail } : {}),
      ...(esitoGruppo && esitoGruppo.conti ? { conti: esitoGruppo.conti } : {}),
    };
  }

  // down — stesso lock per cella di up(): due richieste concorrenti della
  // stessa cella (up vs down, down vs down) si mettono in fila, mai affianco.
  async function down(cellId /* , opts */) {
    if (disarmed) throw disarmedError('preflight');
    const opToken = Symbol('down');
    inFlightOps.add(opToken);
    const previous = launchLocks.get(cellId) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const chained = previous.then(() => gate);
    launchLocks.set(cellId, chained);
    try {
      await previous;
      if (disarmed) throw disarmedError('preflight');
      return await downSerializzato(cellId);
    } finally {
      release();
      if (launchLocks.get(cellId) === chained) launchLocks.delete(cellId);
      finishInFlightOp(opToken);
    }
  }

  // restart = down (idempotente: cella non viva NON e' errore) seguito da up
  // (rilancia secondo la definizione corrente), come UNA transizione: le
  // varianti interne, non i wrapper col lock, cosi' nessun'altra richiesta
  // della stessa cella si infila fra la fermata e il rilancio. Un down che NON
  // si conclude propaga l'errore PRIMA di chiamare upSerializzato: mai un
  // nuovo client sopra uno stop incompleto.
  async function restart(cellId) {
    if (readonly()) throw httpError(403, 'READONLY: restart bloccato');
    if (disarmed) throw disarmedError('preflight');
    const opToken = Symbol('restart');
    inFlightOps.add(opToken);
    // La catena del ciclo di vita (per radice dei file + cella) si acquisisce UNA
    // volta per l'intera transizione down+up, rilasciata nel finally: nessuna
    // altra richiesta si infila fra la fermata e il rilancio, e nessun up/down
    // concorrente oltrepassa la guardia mentre il restart e' in corso.
    const previous = launchLocks.get(cellId) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const chained = previous.then(() => gate);
    launchLocks.set(cellId, chained);
    const holder = {};
    try {
      await previous;
      if (disarmed) throw disarmedError('preflight');
      await downSerializzato(cellId);
      if (disarmed) throw disarmedError('preflight');
      // Stessa annotazione di up(): un fallimento DOPO il consumo del marcatore
      // «sessione nuova» resta visibile anche quando il lancio arriva da restart.
      try {
        return await upSerializzato(cellId, holder);
      } catch (e) {
        throw annotaEsitoSessioneNuova(e, cellId);
      }
    } finally {
      release();
      if (launchLocks.get(cellId) === chained) launchLocks.delete(cellId);
      finishInFlightOp(opToken);
      avviaOsservatore(holder.osservatore);
    }
  }

  // --- Stato del lancio, letto senza mutare (GET /api/fleet/launch-state)
  //
  // OSSERVAZIONE, non riconciliazione: il lock del ciclo di vita si GUARDA
  // (occupato = «inFlight», classificazione busy), non si attende e non si
  // acquisisce. Nessuna scrittura, nessun mkdir, nessun file di lock; l'unico
  // figlio e' il client tmux in SOLA LETTURA della diagnosi dell'omonima, e
  // solo a record assente con la catena libera (lib/fleet/namesake.js). Le
  // prove sono quelle del VALUTATORE UNICO con una deadline propria
  // (bounded), piu' le due sonde read-only di vl-roots — la qualifica della
  // root in lettura e l'osservazione della claim senza preparare la directory.
  // Lo snapshot e' DIAGNOSTICO: il POST ricalcola tutto sotto lock, non ci si
  // fida MAI di questa lettura. La risposta porta solo enum chiusi e id
  // bounded: nessun path, nessun nome di quarantena, nessun testo di record.
  async function launchState(cellId) {
    const defs = reloadDefs();
    const cell = findCell(defs, cellId);
    if (!cell) throw httpError(400, `cella sconosciuta: ${cellId}`);
    const inFlight = !!launchLocks.get(cell.id);
    const budgetTotale = Number.isSafeInteger(cfg.groupStopBudgetMs)
      && cfg.groupStopBudgetMs >= 200 && cfg.groupStopBudgetMs <= 15000
      ? cfg.groupStopBudgetMs : 8000;
    const scadenzaTotale = cooldownNow() + budgetTotale;
    const { targetRoot, valuta } = creaPercorsoRiconciliazione(cell, {
      scadenzaTotale,
      lancioInCorso: () => inFlight,
    });
    const letto = launchTarget.leggi(targetRoot, cell.tmuxSession);
    const valutazione = await valuta(letto);
    const record = letto.stato === 'presente' ? letto.record : null;
    // Sonde host/claim OSSERVATIVE: valgono per la diagnosi (una claim
    // straniera non e' una claim assente — la distinzione che un referto
    // diagnostico non puo' appiattire), non per il verdetto del valutatore:
    // quelle barriere si attraversano solo nel POST, sotto lock. Per un
    // lancio di famiglia 'other' la root vl non esiste e la domanda non si
    // pone; senza record (o record v1 senza famiglia) la sonda resta: e' la
    // diagnosi read-only delle claim orfane, ammessa dal design.
    const famiglia = record
      ? (record.family === 'other' ? 'other' : record.family === 'vl' ? 'vl' : null) : null;
    let root = 'n/a';
    let claim = 'n/a';
    if (famiglia !== 'other') {
      const owner = typeof identityOwnerInstanceId === 'function'
        ? identityOwnerInstanceId() : (identityOwnerInstanceId || 'local');
      let base = null;
      let rootAttesa = null;
      try {
        base = vlCellBaseDir(home, owner, cell.id);
        rootAttesa = radiceServer(home, owner, cell.id);
      } catch (_) { base = null; rootAttesa = null; }
      if (!base || !rootAttesa) { root = 'unresolvable'; claim = 'unresolvable'; }
      else {
        let q = null;
        try { q = qualificaRadiceInLettura(rootAttesa, base); } catch (_) { q = null; }
        root = !q || q.esito === 'rifiutata' ? 'unresolvable'
          : q.esito === 'assente' ? 'absent' : 'present';
        claim = osservaClaim({ home, root: rootAttesa, ownerInstanceId: owner, cellId: cell.id });
      }
    }
    // Binding del canale di controllo del manager per QUESTA cella: la prova
    // che lo skip qualificato del boot deve leggere — control armato,
    // connesso e legato allo stesso lancio del record. Derivato dal manager
    // VIVO, mai sintetico; senza manager il blocco dichiara l'assenza.
    const controlArmatoDi = !!(leaseManager && typeof leaseManager.controlArmato === 'function'
      && leaseManager.controlArmato(cell.id));
    const controlConnessoDi = !!(leaseManager && typeof leaseManager.controlConnesso === 'function'
      && leaseManager.controlConnesso(cell.id));
    const controlLaunchIdDi = leaseManager && typeof leaseManager.controlLaunchId === 'function'
      ? leaseManager.controlLaunchId(cell.id) : null;
    // Diagnosi read-only dell'omonima, solo a record assente e catena libera:
    // con un lancio in corso la sessione con quel nome puo' essere quella che
    // sta nascendo. Non riuscita, la risposta resta quella di prima.
    let omonima = null;
    if (letto.stato === 'assente' && !inFlight) {
      try { omonima = await diagnosiOmonima(cell, targetRoot); } catch (_) { omonima = null; }
    }
    return {
      ok: true,
      cell: cell.id,
      inFlight,
      classification: valutazione.classificazione,
      launchId: record ? record.launchId : null,
      phase: record ? record.phase : null,
      control: { armed: controlArmatoDi, connected: controlConnessoDi, launchId: controlLaunchIdDi },
      family: famiglia,
      proof: valutazione.prova,
      proofs: {
        ...valutazione.proofs,
        root,
        claim,
      },
      reconcilable: valutazione.riconciliabile,
      blockers: valutazione.blocchi,
      ...(omonima ? { namesake: omonima } : {}),
    };
  }

  // --- Riconciliazione esplicita (POST /api/fleet/reconcile) ----------------
  //
  // La mutazione gemella del GET: le prove si RICALCOLANO qui, sotto il lock
  // del ciclo di vita della cella — la lettura di prima non vale niente. Il
  // lock e' la stessa catena di up/down/restart, ma l'attesa e' LIMITATA dal
  // budget: una catena occupata oltre il budget risponde busy con zero azioni,
  // non aspetta all'infinito. Il corpo e' il PERCORSO CONDIVISO di sempre
  // (valutatore unico, barriera host, rilascio della claim, commit in
  // quarantena): cosi' l'esito esplicito non puo' divergere dal down.
  // `launchId` e' obbligatorio e deve coincidere col record corrente: il POST
  // conferma una pratica precisa, non «chiudi quello che c'e'». L'API non
  // accetta path, PID, family, bootId o prove dal client.
  async function reconcile(cellId, launchIdRichiesto, attestRichiesto) {
    if (readonly()) throw httpError(403, 'READONLY: reconcile bloccato');
    if (disarmed) throw disarmedError('preflight');
    const id = String(cellId || '');
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(id) || id === '.' || id === '..') {
      throw httpError(400, 'id cell non valido');
    }
    const launchId = String(launchIdRichiesto || '');
    if (!/^[0-9a-f]{16}$/.test(launchId)) throw httpError(400, 'launchId non valido');
    // Forma dell'attestazione: la rotta valida gia' qui il runtime riverifica
    // (stessa funzione pura), perche' il runtime e' chiamato anche fuori HTTP.
    let attest = null;
    if (attestRichiesto !== undefined && attestRichiesto !== null) {
      const va = validaAttestazione({ attest: attestRichiesto });
      if (!va.ok || !va.attest || JSON.stringify(va.attest) !== JSON.stringify(attestRichiesto)) {
        throw httpError(400, `invalid attest: ${va.ok ? 'non-canonical shape' : va.motivo}`);
      }
      attest = va.attest;
    }
    const defs = reloadDefs();
    const cell = findCell(defs, id);
    if (!cell) throw httpError(400, `cella sconosciuta: ${id}`);
    // Gate di nodo della via attestata: spenta per default, accesa per nodo
    // dopo la verifica operativa. Visibile (200 not-enabled), mai un 500.
    // Il flag DEDICATO alla sola S2b, invece, è acceso per default: copre
    // l'azione `archivia-identita-incerta` e lascia `archivia-legacy` al suo.
    // L'anteprima è condivisa dalle due vie: si spegne solo quando entrambe
    // sono spente. Le conferme hanno ciascuna il proprio gate.
    if (attest) {
      const viaS2b = attest.azione === 'archivia-identita-incerta';
      const anteprima = attest.azione === 'anteprima';
      const legacySpento = cfg.reconcileLegacyAttest !== true;
      const s2bSpento = cfg.reconcileServerUncertainAttest === false;
      if ((!anteprima && !viaS2b && legacySpento) || (viaS2b && s2bSpento)
          || (anteprima && legacySpento && s2bSpento)) {
        return { ok: true, cell: cell.id, launchId, outcome: 'not-enabled' };
      }
    }
    const opToken = Symbol('reconcile');
    inFlightOps.add(opToken);
    const budgetAttesa = Number.isSafeInteger(cfg.groupStopBudgetMs)
      && cfg.groupStopBudgetMs >= 200 && cfg.groupStopBudgetMs <= 15000
      ? cfg.groupStopBudgetMs : 8000;
    const previous = launchLocks.get(cellId) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const chained = previous.then(() => gate);
    launchLocks.set(cellId, chained);
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      release();
    };
    let timer = null;
    const scadenza = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), budgetAttesa);
    });
    let libera;
    try {
      try {
        libera = await Promise.race([
          previous.then(() => 'libera', () => 'libera'),
          scadenza,
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (disarmed) {
        if (libera !== 'libera') {
          releaseOnce();
          const smaltisci = () => {
            if (launchLocks.get(cellId) === chained) launchLocks.delete(cellId);
          };
          chained.then(smaltisci, smaltisci);
        }
        throw disarmedError('preflight');
      }
      if (libera !== 'libera') {
        // Solo l'ATTESA del richiedente viene abbandonata: il predecessore e'
        // ancora pendente e `launchLocks` e' l'unica barriera visibile a
        // up/down/restart e alla GET. Cancellare la voce qui scoprirebbe il
        // ciclo di vita in corso — un down chiuderebbe il record di un lancio
        // ancora da concludere, un up entrerebbe accanto al proprietario. Il
        // gate si rilascia (i successori gia' accodati su questo nodo non
        // devono aspettare anche il POST abbandonato), la mappa NON si tocca:
        // il nodo si toglie da solo quando DRENA — predecessore concluso e
        // gate gia' aperto — se nessun successore l'ha nel frattempo
        // sostituito in coda. FIFO conservata per i terzi accodati prima e
        // dopo il timeout.
        releaseOnce();
        const smaltisci = () => {
          if (launchLocks.get(cellId) === chained) launchLocks.delete(cellId);
        };
        chained.then(smaltisci, smaltisci);
        return { ok: true, cell: cell.id, launchId, outcome: 'busy' };
      }
      return await reconcileSerializzato(cell, launchId, attest);
    } finally {
      releaseOnce();
      if (libera === 'libera' && launchLocks.get(cellId) === chained) launchLocks.delete(cellId);
      finishInFlightOp(opToken);
    }
  }

  async function reconcileSerializzato(cell, launchId, attest) {
    const budgetTotale = Number.isSafeInteger(cfg.groupStopBudgetMs)
      && cfg.groupStopBudgetMs >= 200 && cfg.groupStopBudgetMs <= 15000
      ? cfg.groupStopBudgetMs : 8000;
    const scadenzaTotale = cooldownNow() + budgetTotale;
    const percorso = creaPercorsoRiconciliazione(cell, { scadenzaTotale });
    // Via attestata: UN record per richiesta, sotto lo STESSO lock del ciclo
    // di vita. L'anteprima e' in SOLA LETTURA (niente writer lock, niente
    // completamento meccanico: il journal pendente si riferisce e basta); la
    // conferma prende writer e completa i pendenti come il reconcile di sempre.
    if (attest && attest.azione === 'anteprima') {
      return await anteprimaAttestazione(cell, percorso, launchId);
    }
    if (attest && attest.azione === 'archivia-legacy') {
      return await confermaAttestazione(cell, percorso, launchId, attest.conferma);
    }
    if (attest && attest.azione === 'archivia-identita-incerta') {
      return await confermaAttestazioneIdentitaIncerta(cell, percorso, launchId, attest.conferma);
    }
    const {
      targetRoot, budgetFinito, segnaIncerto, segnaIncertoDelLancio, valuta, fotografa, riconciliaLancio,
    } = percorso;
    // La riconciliazione SCRIVE (quarantena del record): stessa esclusione del
    // writer e stesso completamento dei commit pendenti del teardown. Un
    // commit rimasto a meta' si completa PRIMA, e se e' bloccato la risposta
    // e' il 409 di sempre: un rifiuto d'infrastruttura, non un esito valutato.
    assicuraScrittore('reconcile');
    completaCommitPendente(cell, 'reconcile');
    const letto = launchTarget.leggi(targetRoot, cell.tmuxSession);
    // Esiti in enum chiuso, 200: il cliente legge l'esito, non un errore.
    if (letto.stato === 'assente') {
      // Nessuna pratica aperta da riconciliare: onesto, e senza toccare le
      // guardie in-process che il down gestisce col suo percorso.
      return { ok: true, cell: cell.id, launchId, outcome: 'not-needed', classification: 'none' };
    }
    if (letto.stato !== 'presente' || !letto.record) {
      return {
        ok: true, cell: cell.id, launchId, outcome: 'blocked',
        classification: 'unreadable', blockers: ['RECORD_UNREADABLE'],
      };
    }
    const record = letto.record;
    if (record.launchId !== launchId) {
      // Il launchId chiuso deve essere quello del record corrente: il POST
      // conferma una pratica precisa, non l'ultima arrivata.
      return {
        ok: true, cell: cell.id, launchId, outcome: 'launch-mismatch',
        currentLaunchId: record.launchId,
      };
    }
    const foto = fotografa(letto);
    if (!foto) {
      return {
        ok: true, cell: cell.id, launchId, outcome: 'blocked',
        classification: 'unreadable', blockers: ['RECORD_CHANGED'],
      };
    }
    const valutazione = await valuta(letto);
    const base = {
      ok: true, cell: cell.id, launchId,
      classification: valutazione.classificazione,
      proof: valutazione.prova,
      blockers: valutazione.blocchi,
    };
    // Canale posseduto vivo: il lancio e' vivo e posseduto — niente da
    // riconciliare, nessuna mutazione.
    if (valutazione.classificazione === 'live') return { ...base, outcome: 'not-needed' };
    if (!valutazione.riconciliabile) {
      // Il budget scaduto da solo e' un esito SUO: si dichiara e l'incertezza
      // si segna, come fa il down; ogni altra mancanza di prova e' blocked.
      if (valutazione.blocchi.length === 1 && valutazione.blocchi[0] === 'BUDGET') {
        segnaIncertoDelLancio(launchId);
        return { ...base, outcome: 'budget' };
      }
      return { ...base, outcome: 'blocked' };
    }
    if (budgetFinito()) {
      segnaIncertoDelLancio(launchId);
      return { ...base, outcome: 'budget', blockers: [...new Set([...valutazione.blocchi, 'BUDGET'])] };
    }
    let riconciliato;
    try {
      riconciliato = await riconciliaLancio(letto, valutazione, foto);
    } catch (e) {
      segnaIncertoDelLancio(launchId);
      // Un errore ATTESO del percorso condiviso (host non fermo, claim non
      // rilasciata) e' un esito blocked/budget con codice bounded; un errore
      // che non e' di quel dominio non si traveste da esito: passa, e la
      // superficie HTTP lo dichiara per quello che e'.
      if (!e || typeof e.status !== 'number') throw e;
      return {
        ...base,
        outcome: budgetFinito() ? 'budget' : 'blocked',
        blockers: e.fleetCode ? [e.fleetCode] : base.blockers,
        ...(e.data && e.data.outcome ? { host: e.data.outcome } : {}),
      };
    }
    if (riconciliato.outcome !== 'reconciled') {
      segnaIncertoDelLancio(launchId);
      if (riconciliato.codice === 'BUDGET') {
        return { ...base, outcome: 'budget', blockers: [...new Set([...valutazione.blocchi, 'BUDGET'])] };
      }
      return {
        ...base, outcome: 'blocked', code: riconciliato.codice,
        ...(riconciliato.host ? { host: riconciliato.host } : {}),
        ...(riconciliato.dettaglio ? { detail: riconciliato.dettaglio } : {}),
      };
    }
    if (leaseManager && typeof leaseManager.revokeControl === 'function') {
      try { leaseManager.revokeControl(cell.id); } catch (_) {}
    }
    cache = { ...cache, at: 0 };
    // Il record e' in quarantena: l'indicatore e' backup, MAI il nome del
    // file (nessun path nell'API).
    return { ...base, outcome: 'reconciled', host: riconciliato.host, backup: true };
  }

  function disarm() {
    if (disarmed) return;
    disarmed = true;
    epocaRuntime += 1;
    abortaTuttiGliOsservatori();
    claimTracker.disarm();
  }

  function isDisarmed() {
    return disarmed;
  }

  function waitIdle(deadlineMono) {
    const hasDeadline = typeof deadlineMono === 'number' && Number.isFinite(deadlineMono);
    if (inFlightOps.size === 0) {
      const expiredAtEntry = hasDeadline && nowMono() >= deadlineMono;
      if (expiredAtEntry) opsDrainExpired = true;
      return Promise.resolve({
        idle: true,
        timedOut: false,
        budgetExhausted: opsDrainExpired,
        activeOpsRemaining: 0,
      });
    }
    const remMs = hasDeadline ? Math.max(0, deadlineMono - nowMono()) : Infinity;
    if (hasDeadline && remMs <= 0) {
      opsDrainExpired = true;
      return Promise.resolve({
        idle: false,
        timedOut: false,
        budgetExhausted: true,
        activeOpsRemaining: inFlightOps.size,
      });
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (timedOut) => {
        if (settled) return;
        settled = true;
        inFlightWaiters.delete(onWake);
        if (timer !== null) {
          clearTimer(timer);
          timer = null;
        }
        const expired = Boolean(timedOut) || (hasDeadline && nowMono() >= deadlineMono);
        if (expired) opsDrainExpired = true;
        resolve({
          idle: inFlightOps.size === 0,
          timedOut: expired,
          budgetExhausted: opsDrainExpired || expired,
          activeOpsRemaining: inFlightOps.size,
        });
      };
      const onWake = () => finish(false);
      inFlightWaiters.add(onWake);
      if (hasDeadline) {
        timer = setTimer(() => finish(true), remMs);
      }
    });
  }

  function shutdownState() {
    return {
      disarmed,
      shutdownRequested,
      inFlightOps: inFlightOps.size,
      opsDrainExpired,
      writerLockHeld: Boolean(scrittoreToken),
      writerLockReleaseAttempted,
      writerLockReleased,
      writerLockReleaseFailed,
      writerLockReleaseOutcome,
      claims: claimTracker.snapshot(),
      canCleanupOwnedResources: !opsDrainExpired && claimTracker.canCleanupOwnedResources(),
    };
  }

  // Chiusura del runtime: disarma l'istanza, chiude le connessioni di controllo
  // possedute e rilascia il writer lock appena le operazioni in volo sono zero
  // (sincrono quando inFlightOps.size === 0, differito alla fine dell'ultima op
  // altrimenti).
  function shutdown() {
    shutdownRequested = true;
    disarm();
    for (const canale of canaliControllo.values()) {
      try { canale.chiudi(); } catch (_) { /* best-effort */ }
    }
    canaliControllo.clear();
    releaseWriterLockIfSettled();
  }

  // Opzioni di runtime modificabili a caldo, limitate a QUESTA chiave: il
  // setter valida e scrive nella copia di cfg che il payload legge alla
  // prossima up. Cio' che e' gia' partito non cambia: il payload letto al
  // lancio resta quello.
  const OPZIONI_RUNTIME = new Set(['bootstrapReadyWaitMs']);
  function getRuntimeOption(chiave) {
    if (!OPZIONI_RUNTIME.has(chiave)) return null;
    return normalizzaAttesaBootstrap(cfg.bootstrapReadyWaitMs).value;
  }
  function setRuntimeOption(chiave, valore) {
    if (disarmed) return { applied: null, reason: 'disarmed' };
    if (!OPZIONI_RUNTIME.has(chiave)) return { applied: null, reason: 'unknown-key' };
    const esito = validaAttesaBootstrap(valore);
    if (!esito.ok) return { applied: null, reason: esito.motivo };
    cfg.bootstrapReadyWaitMs = esito.value;
    return { applied: esito.value };
  }

  return {
    status, cellStatus, up, down, restart, isCellSession, launchState, reconcile,
    reloadDefs, cachedDefs, findCell, findEngine, refreshSessions, commitDefs,
    leaseCellCatalog,
    getRuntimeOption, setRuntimeOption,
    disarm, isDisarmed, waitIdle, claimTracker, shutdownState,
    shutdown, censusToken,
  };
}

module.exports = { createBuiltinRuntime, creaProveRiarmo, barrieraDownIncerto, findCell, findEngine, identityLaunchRefusal, attestazioneAssenzaCanale, presenzaProvata, esitoAssenzaSessione, esitoElencoVuoto, STATUS_TTL_MS, buildMcpReadinessPayload, cellMcpExpectedServers, leaseCellSnapshot };

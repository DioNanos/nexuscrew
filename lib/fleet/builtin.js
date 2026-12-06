'use strict';
// Fleet built-in. FACADE: espone available/status/up/down/engine/boot e
// isCellSession leggendo le definizioni da ~/.nexuscrew/fleet.json tramite
// lib/fleet/definitions.js, insieme a define*/edit*/remove* +
// schema + capabilities.
//
// La responsabilita' runtime/launch (status/up/down/restart + launch/readiness
// helpers) e' stata estratta in modo behavior-preserving in:
//   - lib/fleet/launch.js   toolkit stateless (argv/env/readiness/redaction)
//   - lib/fleet/runtime.js  createBuiltinRuntime: cache + status/up/down/restart
// Qui resta il bootstrap del cfg, l'istanziazione del runtime e il CRUD
// (define/edit/remove, engine/boot, import, restore, schema, definitions,
// credentials) che collabora con gli accessor del runtime. Il facade re-esporta
// i simboli di launch.js per i test che li importano da builtin.js.
//
// Agnostico: non conosce "claude"/"glm"/"codex" — lancia solo command+args
// dichiarati.
//
// Security model — unchanged, see launch.js/runtime.js:
//  - up esegue validateCommandTrust(command) e resolveCwd(cwd) PRIMA di lanciare;
//    una cella/engine mancante o non trusted -> httpError(400), NON lancia nulla.
//  - command/args/env NON passano per una shell: execFile + argv diretto.
//  - env: il builtin lancia con un env MINIMALE controllato dal service; engine.env
//    raggiunge il client solo tramite un broker AF_UNIX privato e monouso.
//  - READONLY (cfg.readonlyDefault===true | NEXUSCREW_READONLY=1) blocks every
//    fleet mutation and every up: only status/schema/capabilities pass.
//  - promptMode 'send-keys' injects via bracketed paste; when the command already
//    exited (dead session) it does not type.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  loadDefinitions, atomicWrite, CAPS, MAX_CELLS, validTmuxName, validateCommandTrust, defaultDefinitionsPath,
  aggiornaDefinizioni,
  cellIdFromTmuxSession,
  resolveCwd, normalizeCwdRel, deriveCwdRel,
  effectiveCapabilities,
  isVlNewSessionSupported,
} = require('./definitions.js');
const {
  publicCatalog, describeManaged, describeCatalogCredential, defaultShellEngine, defaultAgyEngine, defaultQwenEngine, defaultKimiEngine, defaultGrokEngine, defaultVlEngine,
  CATALOG, CLIENT_LABELS, CLIENT_ORDER, engineClient, ordinaEngine, isStandardClient,
  credential: resolveProfileCredential, extraModelsFrom, knownMcpServerNames, profileFor,
  normalizeManagedSpec, codexSurfaceNames,
  engineModelDiscoveryPlan, modelListingCredential, ollamaCloudCatalogModels, declaredModelsFor, ALIBABA_PI_MODELS,
} = require('./managed.js');
const { probeModel, probeCustomEndpoint } = require('./model-probe.js');
const { createModelDiscovery, DISCOVERY_PROPOSAL_CAP } = require('./model-discovery.js');
const { sharedProbe: defaultEndpointProbe } = require('./endpoint-probe.js');
const { validEnvKey } = require('./env-key.js');
const { isReservedLiveName } = require('../live-host/reserved.js');
const { setCredential, removeCredential } = require('./credentials.js');
const { createLaunchBroker } = require('./launch-broker.js');
const { createLeaseManager } = require('./cell-lease-server.js');
const { createIdentityAuthority } = require('./identity-authority.js');
const { MINIMAL_ENV_KEYS, termuxRuntimePaths } = require('../runtime/env.js');
const { requireSharedTmuxProtection } = require('../tmux/shared-server.js');
const { requestVlNewSession, vlNewSessionStatus, vlLegacyInventory } = require('./vl-session.js');
const { MAX_CLAIM_DRAIN_MS } = require('./vl-roots.js');

// Toolkit stateless + runtime estratti (behavior-preserving). I simboli di
// launch.js sono re-esportati in module.exports per i test che li importano
// da builtin.js; httpError e' usato anche dal CRUD del facade.
const { createBuiltinRuntime, creaProveRiarmo } = require('./runtime.js');
const vlNodeCensus = require('./vl-node-census.js');
const {
  composeLaunchArgv, composeClientInvocation, alternateScreenArgs, minimalEnv, promptCharsOk,
  redactSecrets, sanitizeEarlyDiagnostic, waitStablePane, httpError, migrateLegacyTmuxSessions,
} = require('./launch.js');

// Copia deep delle definizioni per il draft di mutazione (round-trip sicuro su disco).
function draftFrom(defs) {
  return {
    schemaVersion: defs.schemaVersion,
    // I modelli dichiarati vanno RIPORTATI nella bozza: ogni mutazione
    // ricostruisce il file da qui, e un campo non copiato sparisce senza che
    // nessuno lo chieda. Trovato da un test — dichiaravo un modello, salvavo
    // un engine che lo usava, e il salvataggio falliva perche' la
    // dichiarazione non c'era piu'.
    ...(Array.isArray(defs.models) && defs.models.length
      ? { models: defs.models.map((m) => ({ ...m })) }
      : {}),
    // Gli capabilityProfiles dichiarati vanno RIPORTATI come i models: la
    // bozza e' la base di ogni scrittura, e una chiave non copiata o sparisce
    // (nessun riferimento) o rende il file non scrivibile (una cella che
    // riferisce un profilo non piu' dichiarato). Copia profonda: per ogni
    // profilo, per ogni chiave array, array copiato.
    ...(defs.capabilityProfiles && Object.keys(defs.capabilityProfiles).length
      ? {
          capabilityProfiles: Object.fromEntries(Object.entries(defs.capabilityProfiles).map(([nome, profilo]) => [
            nome,
            {
              ...profilo,
              ...(Array.isArray(profilo.mcp) ? { mcp: [...profilo.mcp] } : {}),
              ...(Array.isArray(profilo.skills) ? { skills: [...profilo.skills] } : {}),
              ...(Array.isArray(profilo.ondemand) ? { ondemand: [...profilo.ondemand] } : {}),
            },
          ])),
        }
      : {}),
    engines: defs.engines.map((e) => ({
      ...e,
      ...(e.managed ? { managed: { ...e.managed } } : {}),
      ...(e.args ? { args: [...e.args] } : {}),
      ...(e.env ? { env: { ...e.env } } : {}),
      ...(e.model ? { model: { ...e.model } } : {}),
    })),
    cells: defs.cells.map((c) => ({
      ...c,
      ...(c.models ? { models: { ...c.models } } : {}),
      ...(c.permissionPolicies ? { permissionPolicies: { ...c.permissionPolicies } } : {}),
      ...(c.commands ? { commands: { ...c.commands } } : {}),
    })),
  };
}

const RESERVED_ENV_KEYS = new Set(['MCP_DEVICE', 'NEXUSCREW_VL_NEW']);

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isStringArray = (v) => Array.isArray(v) && v.every((key) => typeof key === 'string');

// Validatore comune delle richieste di modifica. edit-engine, edit-cell ed
// edit-model leggono la patch qui, ed edit-engine anche envChanges, una volta
// sola e prima di qualunque scrittura. Ogni rifiuto è un 400 con un codice.
// readPatch: la patch dev'essere un oggetto, non un array. Assente o null non
// ha nulla da applicare; con `allowEmpty` la patch assente o vuota passa e decide
// chi chiama se c'è altro da applicare (edit-engine: le voci di envChanges).
function readPatch(patch, what, { allowEmpty = false } = {}) {
  const absent = patch === undefined || patch === null;
  if (absent && allowEmpty) return [];
  if (absent) {
    throw httpError(400, `niente da applicare: patch assente; ${what} applica una patch non vuota (un oggetto con i campi da cambiare)`, { code: 'nothing-to-apply' });
  }
  if (!isPlainObject(patch)) {
    throw httpError(400, 'patch non valida: deve essere un oggetto con i campi da cambiare', { code: 'patch-invalid' });
  }
  const keys = Object.keys(patch);
  if (!keys.length && !allowEmpty) {
    throw httpError(400, `niente da applicare: patch vuota; ${what} applica una patch non vuota (un oggetto con i campi da cambiare)`, { code: 'nothing-to-apply' });
  }
  return keys;
}

// readEnvChanges: assente o null vale come nessuna modifica dell'ambiente e
// dà null; altrimenti un oggetto con `set` assente oppure un oggetto i cui
// valori sono stringhe, e `remove` assente oppure un array di stringhe.
function readEnvChanges(envChanges) {
  const env = envChanges == null ? null : envChanges;
  if (env === null) return null;
  const invalid = (why) => httpError(400, `envChanges non valido: ${why}`, { code: 'env-invalid' });
  if (!isPlainObject(env)
    || !(env.set === undefined || isPlainObject(env.set))
    || !(env.remove === undefined || isStringArray(env.remove))) {
    throw invalid('deve essere un oggetto con set (un oggetto) e remove (un array di stringhe)');
  }
  if (env.set !== undefined && !Object.values(env.set).every((value) => typeof value === 'string')) {
    throw invalid('i valori di set devono essere stringhe');
  }
  return env;
}

// `extra` è il terzo argomento di httpError: la rotta di edit-engine lo
// riceve con il suo codice, gli altri chiamanti come prima.
function rejectReservedEnvKey(source, context, extra) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return;
  for (const key of Object.keys(source)) {
    if (RESERVED_ENV_KEYS.has(key)) {
      throw httpError(400, `${context}: ${key} è riservato e non può essere impostato dall'engine`, extra);
    }
  }
}

function warnEngineCap(log, engineId, count) {
  const emit = typeof log === 'function' ? log : console.warn;
  emit(`WARN fleet backfill: engine ${engineId} non aggiunto: ${count} engine dichiarati, cap ${CAPS.MAX_ENGINES} raggiunto; riduci gli engine prima di riprovare`);
}

// Upgrade locale, idempotente e non distruttivo: installazioni gia' esistenti
// ricevono l'engine standard Shell senza riscrivere celle o sostituire un id
// scelto dall'utente. Se lo store e' pieno o la scrittura non e' possibile, il
// bootstrap resta utilizzabile con le definizioni precedenti.
function backfillShellEngine(defsPath, defs, log) {
  if (!defs) return defs;
  const emit = typeof log === 'function' ? log : console.warn;
  // Le condizioni si valutano su cio' che si legge DENTRO il lock, non
  // sullo stato che avevamo in mano: e' la differenza fra decidere sul
  // presente e decidere su una fotografia.
  const esito = aggiornaDefinizioni(defsPath, (dentro) => {
    if (dentro.engines.some((engine) => engine.managed?.client === 'shell')) return null;
    if (dentro.engines.some((engine) => engine.id === 'shell.local')) return null;
    if (dentro.engines.length >= CAPS.MAX_ENGINES) {
      warnEngineCap(emit, 'shell.local', dentro.engines.length);
      return null;
    }
    const draft = draftFrom(dentro);
    draft.engines.push(defaultShellEngine());
    return draft;
  }, { log: emit });
  return esito || defs;
}

// Platform-aware backfill of the primary agy engine (idempotent, non-destructive).
// esistenti su Linux/macOS non-Termux ricevono agy.native in modo idempotente e
// non distruttivo. Su altre piattaforme (Termux/Windows) e' un no-op: agy non e'
// un client primario supportato li' e l'utente puo comunque usarlo via shell.local
// con command per-cella. Idempotente (gia' presente -> skip), NON sovrascrive un
// id 'agy.native' gia' scelto dall'utente per altro (collisione -> skip, store
// invariato), rispetta il cap MAX_ENGINES. Non tocca CELLE: una cella esistente
// con id agy.native non cambia engine silenziosamente (il passaggio a agy.native
// avviene solo nel field gate esplicito del coordinator).
function backfillAgyEngine(defsPath, defs, cfg = {}) {
  if (!defs) return defs;
  const emit = typeof cfg.log === 'function' ? cfg.log : console.warn;
  const platform = cfg.platform || process.platform;
  const termux = platform === 'android'
    || termuxRuntimePaths(cfg.env || process.env, { platform, home: cfg.home }) !== null;
  if (termux || (platform !== 'linux' && platform !== 'darwin')) return defs;
  // Il gate di piattaforma non dipende dallo store e resta fuori dal lock:
  // non si tiene un lock per rispondere a una domanda sul sistema.
  const esito = aggiornaDefinizioni(defsPath, (dentro) => {
    if (dentro.engines.some((engine) => engine.managed?.client === 'agy')) return null;
    if (dentro.engines.some((engine) => engine.id === 'agy.native')) return null;
    if (dentro.engines.length >= CAPS.MAX_ENGINES) {
      warnEngineCap(emit, 'agy.native', dentro.engines.length);
      return null;
    }
    const draft = draftFrom(dentro);
    draft.engines.push(defaultAgyEngine());
    return draft;
  }, { log: emit });
  return esito || defs;
}

// Platform-aware backfill dell'engine qwen.native: come agy/grok, le
// installazioni esistenti su Linux/macOS non-Termux ricevono qwen.native in
// modo idempotente e non distruttivo (gia' presente o client qwen qualsiasi ->
// skip; collisione dell'id -> store invariato; cap MAX_ENGINES rispettato;
// mai una cella toccata). Su altre piattaforme e' un no-op.
function backfillQwenEngine(defsPath, defs, cfg = {}) {
  if (!defs) return defs;
  const emit = typeof cfg.log === 'function' ? cfg.log : console.warn;
  const platform = cfg.platform || process.platform;
  const termux = platform === 'android'
    || termuxRuntimePaths(cfg.env || process.env, { platform, home: cfg.home }) !== null;
  if (termux || (platform !== 'linux' && platform !== 'darwin')) return defs;
  const esito = aggiornaDefinizioni(defsPath, (dentro) => {
    if (dentro.engines.some((engine) => engine.managed?.client === 'qwen')) return null;
    if (dentro.engines.some((engine) => engine.id === 'qwen.native')) return null;
    if (dentro.engines.length >= CAPS.MAX_ENGINES) {
      warnEngineCap(emit, 'qwen.native', dentro.engines.length);
      return null;
    }
    const draft = draftFrom(dentro);
    draft.engines.push(defaultQwenEngine());
    return draft;
  }, { log: emit });
  return esito || defs;
}

// Engine desktop.local: NON managed (nessun client/provider AI, solo command+args
// come un engine custom). Entra nel container desktop via `docker exec` e
// precompila panelUrl al pannello web KasmVNC del container. `-u abc` non e' un
// dettaglio: senza, si entra come root e Chromium nel container rifiuta di
// partire ("Running as root without --no-sandbox is not supported") — un
// errore che nomina il soggetto sbagliato. panelUrl e' comodita' sopra il
// meccanismo condiviso (validPanelUrl in definitions.js): l'engine non ha una
// sua strada per imporre l'URL, dichiara solo il valore, e resta sovrascrivibile
// per-cella come qualunque altro panelUrl (vedi parseCell).
// Risolve un eseguibile del PATH nel suo path assoluto REALE. Il realpath non
// e' pignoleria: `validateCommandTrust` usa `lstat` e rifiuta i symlink — e in
// molte installazioni il primo hit nel PATH e' proprio un symlink. Senza questo
// passaggio l'engine sarebbe rifiutato dalla stessa trust boundary del
// progetto, con un messaggio che parla di path assoluti mentre il problema e'
// un link.
function risolviEseguibile(nome) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    let reale;
    try { reale = fs.realpathSync(path.join(dir, nome)); } catch (_) { continue; }
    // La decisione la prende la STESSA funzione che deciderà al salvataggio.
    // Riscriverne una copia qui significava poter divergere, ed era divergente:
    // un `docker` 0777 passava il controllo locale (file + eseguibile) e veniva
    // poi rifiutato come world-writable — cioè il default proposto non superava
    // la validazione che lo attendeva.
    if (!validateCommandTrust(reale).ok) continue;
    // In più, una condizione che la validazione NON esprime: un binario
    // ineccepibile dentro una directory scrivibile da chiunque è sostituibile
    // da chiunque. Il salvataggio lo accetterebbe; noi non lo PROPONIAMO —
    // scegliere il default è nostro, e su una scelta nostra si può essere più
    // prudenti del minimo richiesto.
    if (dirScrivibileDaTutti(reale)) continue;
    return reale;
  }
  return null;
}

// Guarda la directory che CONTIENE l'eseguibile, non l'eseguibile: è lì che si
// decide chi può sostituirlo. Sticky bit escluso (come /tmp: lì il rename
// altrui è già impedito dal kernel).
function dirScrivibileDaTutti(file) {
  // Tutta la CATENA, non il solo genitore: con `/a` scrivibile da chiunque,
  // `/a/b/docker` resta sostituibile rinominando `b` — il binario e la sua
  // directory immediata possono essere ineccepibili e il percorso no; questo caso
  // si verifica con un controllo fermo al solo genitore.
  //
  // Lo sticky bit interrompe la risalita per quel livello: li' il kernel
  // impedisce gia' di rinominare o rimuovere roba altrui (e' il caso di /tmp).
  let dir = path.dirname(file);
  for (;;) {
    let st;
    try { st = fs.statSync(dir); } catch (_) { return true; } // non ispezionabile: scarta
    if ((st.mode & 0o002) && !(st.mode & 0o1000)) return true;
    const su = path.dirname(dir);
    if (su === dir) return false; // radice raggiunta: catena pulita
    dir = su;
  }
}

// Il command DEVE essere un path assoluto: `validateCommandTrust` e' la trust
// boundary degli engine, e un nome relativo si risolverebbe via PATH — cioe'
// via qualcosa che l'ambiente puo' cambiare sotto di noi. Dichiarare 'docker'
// rendeva questo engine built-in NON avviabile: veniva offerto nell'elenco e
// rifiutato al salvataggio con «command deve essere un path assoluto», un
// errore che descrive la forma del valore invece di dire che il comando non
// era stato risolto.
//
// Se docker non e' installato si ricade sul path convenzionale: l'engine resta
// visibile e il rifiuto diventa «non accessibile (ENOENT)», che nomina la
// causa vera — docker manca — invece di sembrare un difetto di
// configurazione.
function defaultDesktopEngine() {
  return {
    id: 'desktop.local',
    label: 'Desktop',
    command: risolviEseguibile('docker') || '/usr/bin/docker',
    args: ['exec', '-it', '-u', 'abc', 'ai-desktop', 'bash'],
    promptMode: 'send-keys',
    panelUrl: 'https://127.0.0.1:6901',
  };
}

// Backfill dell'engine desktop.local: come backfillKimiEngine, idempotente
// (gia' presente -> skip) e non distruttivo su collisione id (un 'desktop.local'
// gia' scelto dall'utente per altro non viene sovrascritto). Nessun platform
// gate: il container e' un servizio esterno raggiunto via docker, non un
// binario per-platform come agy/grok.
//
// DELIBERATAMENTE NON agganciata al bootstrap (a differenza di shell/agy/kimi/
// grok/vl, vedi piu' sotto): NON e' una dimenticanza, e' una scelta
// progettuale deliberata. Un backfill universale presuppone un container con un
// nome preciso — `ai-desktop` — che quasi nessuna installazione avra'. E
// desktop.local non e' managed: non ha un describeManaged che lo segnali come
// "non configurato" quando il container manca, quindi resterebbe nella lista
// engine silenziosamente rotto — esattamente la classe di difetto (un gate
// verde/una feature presente che non significa cio' che sembra) inseguita piu'
// volte in questa stessa giornata di lavoro.
// Scartata anche l'opzione apparentemente furba di un gate su un container-probe
// all'avvio: il probe e' una decisione presa UNA volta, mentre il container puo'
// nascere e morire dopo — un engine che appare/scompare a seconda di quando hai
// riavviato e' peggio di uno assente, e richiederebbe interrogare Docker a ogni
// bootstrap: una dipendenza nuova sul percorso di avvio per una comodita'.
// Resta MANUALE: chi ha il container se lo aggiunge nella propria procedura
// — e' il posto dove qualcuno sa gia' che il container esiste.
function backfillDesktopEngine(defsPath, defs, log) {
  if (!defs) return defs;
  const emit = typeof log === 'function' ? log : console.warn;
  if (defs.engines.some((engine) => engine.id === 'desktop.local')) {
    return riparaDesktopEngine(defsPath, defs, log);
  }
  const esito = aggiornaDefinizioni(defsPath, (dentro) => {
    if (dentro.engines.some((engine) => engine.id === 'desktop.local')) return null;
    if (dentro.engines.length >= CAPS.MAX_ENGINES) {
      warnEngineCap(emit, 'desktop.local', dentro.engines.length);
      return null;
    }
    const draft = draftFrom(dentro);
    draft.engines.push(defaultDesktopEngine());
    return draft;
  }, { log: emit });
  return esito || defs;
}

// A DIFFERENZA del backfill qui sopra, questa e' agganciata al bootstrap, e
// non contraddice la scelta progettuale sopra: non AGGIUNGE l'engine a chi non
// ce l'ha e non presuppone alcun container: tocca soltanto un `desktop.local`
// gia' presente, il cui comando e' rotto per costruzione. Senza quell'aggancio
// la funzione non aveva chiamanti — scritta, testata e mai eseguita, con un
// test verde perche' la invocava direttamente.
//
// Le installazioni che hanno gia' ricevuto il backfill portano in
// configurazione un `command` RELATIVO, che la trust boundary rifiuta: per
// loro l'aggiornamento del default non cambia nulla, perche' il backfill salta
// cio' che esiste gia'. Senza questa riparazione il difetto resterebbe
// esattamente dove e' stato visto — su una macchina gia' configurata.
//
// Prudente per costruzione: interviene SOLO se il comando non e' assoluto e si
// chiama ancora `docker`. Un path assoluto — o un comando che l'utente ha
// cambiato in altro — non viene toccato: quella e' una scelta, non un residuo.
function riparaDesktopEngine(defsPath, defs, log = () => {}) {
  if (!defs || !Array.isArray(defs.engines)) return defs;
  if (!eDaRiparare(defs)) return defs;          // scarto rapido, senza lock
  const risolto = risolviEseguibile('docker');
  if (!risolto) return defs;                    // niente docker fidato: invariato

  // La condizione si rivaluta DENTRO il lock, sullo stato appena riletto: fra
  // il nostro scarto rapido e la scrittura qualcuno puo' aver gia' corretto
  // quella voce, o averla cambiata in altro. Rinunciare costa un altro avvio;
  // sovrascrivere costa un dato.
  const esito = aggiornaDefinizioni(defsPath, (dentro) => {
    if (!eDaRiparare(dentro)) return null;
    const draft = draftFrom(dentro);
    const voce = draft.engines.find((engine) => engine.id === 'desktop.local');
    if (!voce) return null;
    voce.command = risolto;
    return draft;
  }, {
    log: (m) => log(m),
  });
  if (!esito) {
    log('desktop.local: riparazione del comando non persistita (definizioni non leggibili)');
    return defs;
  }
  if (esito.engines.find((e) => e.id === 'desktop.local')?.command === 'docker') {
    // Il lock c'era ma la scrittura non ha attecchito: dirlo, invece di
    // lasciare l'avvio convinto di aver fatto il suo lavoro.
    log('desktop.local: riparazione del comando non persistita');
  }
  return esito;
}

// La condizione di riparabilità, in un posto solo perché va valutata due volte:
// sullo stato in mano e su quello riletto un istante prima di scrivere.
//
// `docker` NUDO, non un basename qualsiasi: `vendor/docker` è un percorso
// relativo che qualcuno ha scritto apposta per il proprio binario, e
// sostituirlo con il Docker di sistema è distruggere una scelta, non riparare
// un residuo. Il residuo che stiamo correggendo è esattamente la stringa che il
// nostro engine dichiarava.
function eDaRiparare(defs) {
  if (!defs || !Array.isArray(defs.engines)) return false;
  const voce = defs.engines.find((engine) => engine.id === 'desktop.local');
  if (!voce) return false;
  return voce.command === 'docker';
}

// Backfill dell'engine Kimi Code CLI nativo: installazioni esistenti ricevono
// kimi.native in modo idempotente e non distruttivo. Nessun platform gate: il
// CLI gira ovunque giri Node e su Termux il resolver applica gia' il workaround
// shebang. Idempotente (gia' presente -> skip), NON sovrascrive un id
// 'kimi.native' gia' scelto dall'utente per altro (collisione -> skip, store
// invariato), rispetta il cap MAX_ENGINES. Non tocca CELLE.
function backfillKimiEngine(defsPath, defs, log) {
  if (!defs) return defs;
  const emit = typeof log === 'function' ? log : console.warn;
  // Le condizioni si valutano su cio' che si legge DENTRO il lock, non
  // sullo stato che avevamo in mano: e' la differenza fra decidere sul
  // presente e decidere su una fotografia.
  const esito = aggiornaDefinizioni(defsPath, (dentro) => {
    if (dentro.engines.some((engine) => engine.managed?.client === 'kimi')) return null;
    if (dentro.engines.some((engine) => engine.id === 'kimi.native')) return null;
    if (dentro.engines.length >= CAPS.MAX_ENGINES) {
      warnEngineCap(emit, 'kimi.native', dentro.engines.length);
      return null;
    }
    const draft = draftFrom(dentro);
    draft.engines.push(defaultKimiEngine());
    return draft;
  }, { log: emit });
  return esito || defs;
}

// Backfill platform-aware dell'engine Grok Build (grok.native): come Agy,
// installazioni esistenti su Linux/macOS non-Termux ricevono grok.native in
// modo idempotente e non distruttivo. Su altre piattaforme (Termux/Windows) e'
// un no-op: grok-build non e' un client primario supportato li'. Idempotente
// (gia' presente -> skip), NON sovrascrive un id 'grok.native' gia' scelto
// dall'utente per altro (collisione -> skip, store invariato), rispetta il cap
// MAX_ENGINES. Non tocca CELLE.
function backfillGrokEngine(defsPath, defs, cfg = {}) {
  if (!defs) return defs;
  const emit = typeof cfg.log === 'function' ? cfg.log : console.warn;
  const platform = cfg.platform || process.platform;
  const termux = platform === 'android'
    || termuxRuntimePaths(cfg.env || process.env, { platform, home: cfg.home }) !== null;
  if (termux || (platform !== 'linux' && platform !== 'darwin')) return defs;
  // Il gate di piattaforma non dipende dallo store e resta fuori dal lock:
  // non si tiene un lock per rispondere a una domanda sul sistema.
  const esito = aggiornaDefinizioni(defsPath, (dentro) => {
    if (dentro.engines.some((engine) => engine.managed?.client === 'grok')) return null;
    if (dentro.engines.some((engine) => engine.id === 'grok.native')) return null;
    if (dentro.engines.length >= CAPS.MAX_ENGINES) {
      warnEngineCap(emit, 'grok.native', dentro.engines.length);
      return null;
    }
    const draft = draftFrom(dentro);
    draft.engines.push(defaultGrokEngine());
    return draft;
  }, { log: emit });
  return esito || defs;
}

// Backfill dell'engine VL/Vivling (vl.native): come Kimi, NESSUN platform gate
// (il runtime e' musl-friendly ovunque giri Node). Il backfill aggiunge SOLO la
// variante locale — il catalogo offre anche le remote (vl.anthropic, vl.custom),
// ma un seed che richiede una chiave o un endpoint farebbe fallire la cella al
// primo avvio: nessuna voce nuova diventa default. Idempotente (gia' presente
// QUALUNQUE variante vl -> skip), NON sovrascrive un id 'vl.native' gia' scelto
// dall'utente per altro (collisione -> skip, store invariato), rispetta il cap
// MAX_ENGINES. Non tocca CELLE.
function backfillVlEngine(defsPath, defs, log) {
  if (!defs) return defs;
  const emit = typeof log === 'function' ? log : console.warn;
  // Le condizioni si valutano su cio' che si legge DENTRO il lock, non
  // sullo stato che avevamo in mano: e' la differenza fra decidere sul
  // presente e decidere su una fotografia.
  const esito = aggiornaDefinizioni(defsPath, (dentro) => {
    if (dentro.engines.some((engine) => engine.managed?.client === 'vl')) return null;
    if (dentro.engines.some((engine) => engine.id === 'vl.native')) return null;
    if (dentro.engines.length >= CAPS.MAX_ENGINES) {
      warnEngineCap(emit, 'vl.native', dentro.engines.length);
      return null;
    }
    const draft = draftFrom(dentro);
    draft.engines.push(defaultVlEngine());
    return draft;
  }, { log: emit });
  return esito || defs;
}

// Applica engine + modello + policy come un'unica transizione. Ogni engine ricorda
// il proprio ultimo modello E l'ultima policy; passando a un altro engine né
// l'uno né l'altra attraversano il confine. La policy e' PER-CELL PER-ENGINE:
// mai si tocca engine.managed.permissionPolicy (globale su tutte le celle che
// usano quell'engine). Valori ammessi solo 'standard' | 'unsafe'.
function applyCellTransition(target, engineId, { model, hasModel, policy, hasPolicy } = {}) {
  const rememberedModels = { ...(target.models || {}) };
  const rememberedPolicies = { ...(target.permissionPolicies || {}) };
  target.engine = engineId;
  if (hasModel) {
    if (typeof model === 'string' && model) rememberedModels[engineId] = model;
    else delete rememberedModels[engineId];
  }
  if (hasPolicy) {
    if (policy === 'standard' || policy === 'unsafe') rememberedPolicies[engineId] = policy;
    else delete rememberedPolicies[engineId];
  }
  if (Object.keys(rememberedModels).length) target.models = rememberedModels; else delete target.models;
  if (Object.keys(rememberedPolicies).length) target.permissionPolicies = rememberedPolicies; else delete target.permissionPolicies;
  const selected = hasModel
    ? (typeof model === 'string' ? model : '')
    : (rememberedModels[engineId] || '');
  if (selected) target.model = selected; else delete target.model;
}

// ---------------------------------------------------------------------------
// Portable cwd: resolveCellCwd reconciles the absolute cwd and cwdRel before every write.
// cwdRel (home-relative) in una COPPIA COERENTE prima di ogni scrittura:
//   - solo cwd (assoluta valida) -> deriva cwdRel
//   - solo cwdRel (valida)        -> calcola la cwd assoluta target
//   - entrambi                     -> devono risolvere allo STESSO realpath
// La risoluzione finale passa SEMPRE da resolveCwd (INVARIATO: realpath su
// entrambi i lati, confinamento sotto home, directory deve esistere, symlink
// escape rifiutato). Nessuna creazione directory, nessun fallback a home o al
// cwd del servizio, nessun rimappaggio automatico di path di altri device.
// Restituisce { ok:true, cwd, cwdRel } oppure { ok:false, fail:{ reason, ... } }.
// ---------------------------------------------------------------------------
function resolveCellCwd(cell, home) {
  if (!cell || typeof cell !== 'object' || Array.isArray(cell)) return { ok: false, fail: { reason: 'invalid-cell' } };
  const hasCwd = typeof cell.cwd === 'string' && cell.cwd.length > 0;
  const hasRel = typeof cell.cwdRel === 'string'; // '' == home, forma valida
  if (!hasCwd && !hasRel) return { ok: false, fail: { reason: 'missing' } };
  let relNorm = null;
  if (hasRel) {
    relNorm = normalizeCwdRel(cell.cwdRel);
    if (relNorm === null) return { ok: false, fail: { reason: 'invalid-rel', cwdRel: cell.cwdRel } };
  }
  // out.unverifiable distingue "non esiste / fuori home / non directory"
  // (legittimo rifiuto) da "esiste ma non ho potuto verificarlo" (EACCES/ELOOP su
  // realpath): stesso verdetto (ok:false, fail-closed di sicurezza), messaggio
  // diverso. Vedi resolveCwd e unportableCwdError. Il discriminante e' CHI ha
  // fallito, non che ci sia stata un'eccezione.
  const homeOut = {};
  const realHome = resolveCwd(home, home, homeOut);
  if (!realHome) return { ok: false, fail: { reason: 'home-unavailable', ...(homeOut.unverifiable ? { unverifiable: homeOut.unverifiable } : {}) } };
  const cwdOut = {};
  const realCwd = hasCwd ? resolveCwd(cell.cwd, home, cwdOut) : null;
  const relOut = {};
  const realFromRel = hasRel ? resolveCwd(path.join(realHome, relNorm), home, relOut) : null;
  if (hasCwd && hasRel) {
    if (!realCwd) return { ok: false, fail: { reason: 'invalid-cwd', cwd: cell.cwd, ...(cwdOut.unverifiable ? { unverifiable: cwdOut.unverifiable } : {}) } };
    if (!realFromRel) return { ok: false, fail: { reason: 'invalid-rel', cwdRel: cell.cwdRel, ...(relOut.unverifiable ? { unverifiable: relOut.unverifiable } : {}) } };
    if (realCwd !== realFromRel) return { ok: false, fail: { reason: 'mismatch', cwd: cell.cwd, cwdRel: cell.cwdRel } };
    return { ok: true, cwd: realCwd, cwdRel: relNorm };
  }
  if (hasCwd) {
    if (!realCwd) return { ok: false, fail: { reason: 'invalid-cwd', cwd: cell.cwd, ...(cwdOut.unverifiable ? { unverifiable: cwdOut.unverifiable } : {}) } };
    const rel = deriveCwdRel(realCwd, realHome);
    if (rel === null) return { ok: false, fail: { reason: 'not-under-home', cwd: cell.cwd } };
    return { ok: true, cwd: realCwd, cwdRel: rel };
  }
  // solo cwdRel
  if (!realFromRel) return { ok: false, fail: { reason: 'invalid-rel', cwdRel: cell.cwdRel, ...(relOut.unverifiable ? { unverifiable: relOut.unverifiable } : {}) } };
  return { ok: true, cwd: realFromRel, cwdRel: relNorm };
}

// suggestion (hint azionabile, MAI applicato in automatico): il basename della
// cwd fornita combacia con una directory esistente sotto la home locale ->
// suggerisce quel rel. Altrimenti resta assente. Bounded (singolo segmento).
function suggestCwdRel(failedCwd, home) {
  try {
    const base = path.basename(String(failedCwd || ''));
    if (!base || normalizeCwdRel(base) === null) return undefined;
    const realHome = resolveCwd(home, home);
    if (!realHome) return undefined;
    if (!resolveCwd(path.join(realHome, base), home)) return undefined;
    return base;
  } catch (_) { return undefined; }
}

// Costruisce l'errore strutturato fail-closed (code 'unportable-cwd'): per ogni
// cella rifiutata riporta id, eventuale cwd fornita e suggestion bounded.
// Nessun segreto: cwd e' operazionale (gia' esposta dal messaggio di launch in
// runtime.js); hint testuale fisso. Nessun log su buffer diagnostici.
function unportableCwdError(failures, home) {
  const cells = failures.map(({ id, fail }) => {
    const entry = { id };
    const cwd = typeof fail.cwd === 'string' ? fail.cwd : undefined;
    if (cwd !== undefined) entry.cwd = cwd;
    // "non ho potuto verificare" (EACCES/ELOOP...) vs "non esiste/fuori home":
    // stesso verdetto (rifiuto, fail-closed di sicurezza), ma la causa e' diversa
    // e l'operatore deve saperlo: potrebbe bastare un permesso, non un path
    // sbagliato. Il discriminante e' CHI ha fallito, non che ci sia stata
    // un'eccezione.
    if (fail.unverifiable) entry.unverifiable = fail.unverifiable;
    const suggestion = suggestCwdRel(cwd, home);
    if (suggestion) entry.suggestion = suggestion;
    return entry;
  });
  const unverifiable = failures.filter((f) => f.fail.unverifiable);
  const code = 'unportable-cwd';
  if (unverifiable.length) {
    const codes = [...new Set(unverifiable.map((f) => f.fail.unverifiable))].join(', ');
    return httpError(400, `cwd non verificabile (esiste ma illeggibile: ${codes}), per: ${unverifiable.map((f) => f.id).join(', ')}: il percorso potrebbe esserci ma non si e' potuto verificare (permessi/symlink)`, {
      code,
      cells,
      hint: 'non e\' necessariamente un path sbagliato: il percorso potrebbe esistere sotto la home ma i permessi della directory non hanno permesso di verificarlo',
    });
  }
  return httpError(400, `cwd non portabile (deve esistere sotto la home) per: ${failures.map((f) => f.id).join(', ')}`, {
    code,
    cells,
    hint: 'il percorso appartiene a un altro dispositivo o non esiste sotto la home di questo device: scegli una cartella sotto la home',
  });
}

// Prevalida TUTTE le celle prima di mutate/atomicWrite: risolve cwd/cwdRel in
// coppia coerente per ciascuna; al primo blocco lancia l'errore strutturato e
// NESSUNA scrittura parziale avviene. Restituisce l'array di celle risolte
// (con cwd realpath + cwdRel canonico), nell'ordine originale.
function resolveCellsOrFail(cells, home) {
  const failures = [];
  const resolved = [];
  for (const cell of cells) {
    const r = resolveCellCwd(cell, home);
    if (!r.ok) { failures.push({ id: cell.id || '?', fail: r.fail }); continue; }
    const { cwd, cwdRel } = r;
    const next = { ...cell };
    next.cwd = cwd;
    next.cwdRel = cwdRel;
    resolved.push(next);
  }
  if (failures.length) throw unportableCwdError(failures, home);
  return resolved;
}

// ---------------------------------------------------------------------------
// createBuiltinFleet(cfg) — unica implementazione Fleet di NexusCrew.
// cfg: { fleetDefsPath?, tmuxBin?, home?, builtinEnabled?, readonlyDefault?,
//        sendKeysReadyMs?, fleetProviderReason?, launchBroker?, launchReadyMs? }
// ---------------------------------------------------------------------------
async function createBuiltinFleet(cfg = {}) {
  const off = {
    available: false, provider: 'builtin',
    isCellSession: () => false, capabilities: () => [],
    disarm: () => false,
    isDisarmed: () => true,
    // Close sempre sicura su qualunque Fleet restituita, anche unavailable:
    // il caller non deve distinguere `off` dalla Fleet reale.
    close: async () => ({
      ok: true,
      status: 'completed',
      quiescent: true,
      disarmed: true,
      disarmedBeforeWait: true,
      elapsedMs: 0,
      budgetMs: 0,
      timedOut: false,
      budgetExhausted: false,
      activeOpsRemaining: 0,
      activeRuntimeOpsRemaining: 0,
      activeMutationsRemaining: 0,
      writerLockHeld: false,
      writerLockReleased: false,
      brokerClosed: true,
      leaseClosed: true,
      claims: {
        idle: true,
        timedOut: false,
        drainExpired: false,
        activeCount: 0,
        attestedActive: 0,
        unattestedCount: 0,
        code: null,
      },
      codes: [],
    }),
  };
  const blocked = (reason, code) => ({ ...off, reason, ...(code ? { migrationCode: code } : {}) });
  if (cfg.builtinEnabled === false) return off;

  const home = cfg.home || os.homedir();
  const defsPath = defaultDefinitionsPath(cfg);
  const tmuxBin = cfg.tmuxBin || process.env.TMUX_BIN || 'tmux';
  const readonly = () => (cfg.readonlyDefault === true || process.env.NEXUSCREW_READONLY === '1');
  // Lease opt-in: attivo solo quando cfg.cellLeaseEnabled === true. server.js lo
  // passa true in start(); i test che chiamano createServer() direttamente non
  // passano il flag, quindi la suite esistente non vede endpoint lease aperti da up().
  const cellLeaseEnabled = cfg.cellLeaseEnabled === true;

  // --- Invariante: TUTTI i gate availability AVVENGONO PRIMA di creare
  // leaseManager/launchBroker e di leaseManager.boot(). leaseManager non esiste finche'
  // la Fleet non e' confermata disponibile, quindi NESSUN endpoint lease resta vivo su
  // un early return (off/blocked) finche' ogni gate resta sopra questa boundary.
  // Questo e' un fatto contingente della struttura corrente, NON una
  // garanzia anti-refactor. Un gate aggiunto DOPO la creazione del manager passerebbe
  // inosservato senza un controllo statico/mutation-sensitive: il commento non impedisce
  // un `return off` futuro oltre la boundary. La promessa vera e' limitata: oggi nessun
  // early return segue la creazione del manager, e la creazione avviene dopo tutti i
  // gate noti. Manternerla richiede che ogni nuovo gate resti qui sopra.

  // Bootstrap: a valid fleet.json? Garbage -> unavailable (fail-closed).
  // ENOENT (missing) o parse invalido -> off (unavailable legittimo, fail-closed);
  // EACCES/ELOOP sul lstat (file presente ma non verificabile) -> off CON reason,
  // perche' "non ho potuto guardare" e' un problema diverso da "non c'e'" o "e'
  // garbage". Verdetto (available:false) invariato; il discriminante e' CHI ha
  // fallito, non che ci sia stata un'eccezione.
  const bootStat = {};
  let boot = loadDefinitions(defsPath, bootStat);
  if (!boot) {
    if (bootStat.parseReason) {
      const emit = typeof cfg.log === 'function' ? cfg.log : console.warn;
      emit(`WARN fleet definitions: ${bootStat.parseReason}`);
      return { ...off, reason: bootStat.parseReason };
    }
    return bootStat.lstatBlocked
      ? { ...off, reason: `fleet.json non verificabile (${bootStat.lstatBlocked}): fail-closed, non "assente" né "invalido"` }
      : off;
  }

  if (!readonly()) {
    // Lo snapshot della BASE si prende QUI, alla lettura
    // che ha prodotto `boot` — non con una rilettura dopo la migrazione. Il
    // vecchio `primaDelloScrivere` era una rilettura: una scrittura arrivata
    // DURANTE migrateLegacyTmuxSessions (una catena di chiamate tmux: finestra
    // larga) era già dentro la rilettura, il confronto passava e `boot`,
    // costruito sullo stato pre-migrazione, cancellava il lavoro altrui. Con
    // lo snapshot alla fonte, il confronto dentro il lock copre la finestra
    // INTERA da questa lettura alla presa. `boot` e il futuro `dentro` sono
    // entrambi normalizzati da loadDefinitions: il confronto resta coerente.
    const baseAllaLettura = JSON.stringify(boot);
    // La migrazione precede QUALUNQUE backfill/scrittura: loadDefinitions normalizza
    // i nomi legacy solo in memoria. Se il rename e' ambiguo o fallisce, fleet.json
    // resta byte-invariato e la Fleet non puo creare una seconda sessione safe.
    let migration;
    try {
      migration = await migrateLegacyTmuxSessions(tmuxBin, boot, { readonly: false });
    } catch (error) {
      const code = /^[A-Z0-9_]+$/.test(String(error?.code || ''))
        ? String(error.code) : 'TMUX_MIGRATION_FAILED';
      const detail = String(error?.message || 'migrazione tmux fallita')
        .replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 320);
      return blocked(`${detail} [${code}]`, code);
    }
    if (migration.needsPersistence) {
      // `boot` e' gia' stato mutato in memoria dalla migrazione: qui non si puo'
      // ricostruire il draft dallo stato riletto, si puo' solo verificare che
      // nessun altro abbia scritto nel frattempo — per TUTTA la finestra, da
      // `baseAllaLettura` in poi (vedi il commento alla snapshot). Se qualcuno
      // l'ha fatto si RINUNCIA: la migrazione e' idempotente e si riapplica al
      // prossimo avvio, mentre sovrascrivere cancellerebbe il lavoro altrui.
      let persistito = null;
      try {
        // `propaga` anche qui: senza, una rinuncia del lock tornava come stato
        // valido e l'avvio proseguiva dichiarando implicitamente una migrazione
        // che non era stata scritta.
        persistito = aggiornaDefinizioni(defsPath, (dentro) => (
          JSON.stringify(dentro) === baseAllaLettura ? boot : null
        ), { propaga: true, log: cfg.log });
      } catch (_) { persistito = null; }
      if (!persistito) {
        return blocked('migrazione tmux completata ma fleet.json non e persistibile [TMUX_MIGRATION_PERSIST_FAILED]',
          'TMUX_MIGRATION_PERSIST_FAILED');
      }
      boot = persistito;
    }
    // L'ordine delle aggiunte segue CLIENT_ORDER (agy, grok, shell...) e poi i
    // client fuori lista in ordine stabile (kimi, vl): un fleet.json backfillato
    // nasce gia' nell'ordine che il payload mostra. Ogni backfill resta
    // idempotente e indipendente: il riordino non cambia cosa viene aggiunto.
    boot = backfillQwenEngine(defsPath, boot, cfg);
    boot = backfillAgyEngine(defsPath, boot, cfg);
    boot = backfillGrokEngine(defsPath, boot, cfg);
    boot = backfillShellEngine(defsPath, boot, cfg.log);
    boot = backfillKimiEngine(defsPath, boot, cfg.log);
    boot = backfillVlEngine(defsPath, boot, cfg.log);
    // Ripara (non aggiunge) un desktop.local gia' presente col comando relativo.
    // Il logger va PASSATO: senza, il messaggio di fallimento si ferma a un
    // callback che nessuno fornisce — cioe' il silenzio che si voleva togliere.
    boot = riparaDesktopEngine(defsPath, boot, cfg.log);
  }

  // Adopt or create the shared server before exposing a mutable Fleet. Reapply
  // before every lifecycle mutation so an accidental config reload cannot
  // silently leave NexusCrew operations unguarded.
  const ensureProtection = typeof cfg.ensureTmuxProtection === 'function'
    ? cfg.ensureTmuxProtection
    : () => requireSharedTmuxProtection(tmuxBin, {
      enabled: cfg.protectSharedTmuxServer !== false,
      home,
    });
  await ensureProtection();

  // --- Tutti i gate availability passati. Ora (e solo ora) creiamo identity,
  // leaseManager e launchBroker. L'authority resta server-side: nessuna
  // credenziale o chiave HMAC attraversa il payload consegnato alla cella.
  const identityMode = cfg.fleetIdentityMode || cfg.fleet?.identity?.mode || 'legacy';
  // Identical credentials => the authority is NOT constructed (consistent with
  // identity-authority, which would reject at runtime anyway), and the reason
  // goes to the log.
  const identityCredentialsDistinct = (typeof cfg.identityDaemonCredential === 'string'
      && typeof cfg.identityLauncherCredential === 'string')
    ? Buffer.from(cfg.identityDaemonCredential).compare(Buffer.from(cfg.identityLauncherCredential)) !== 0
    : !!(cfg.identityDaemonCredential && cfg.identityLauncherCredential);
  if (identityMode === 'authority' && !identityCredentialsDistinct && cfg.log) {
    cfg.log('fleet identity: authority mode requested but daemon and launcher credentials '
      + 'are identical or missing; identity enforcement stays off (REQUIRED=0)');
  }
  const identityOwnerInstanceId = typeof cfg.identityOwnerInstanceId === 'function'
    ? cfg.identityOwnerInstanceId()
    : (cfg.identityOwnerInstanceId || null);
  const identityAuthority = cfg.identityAuthority || (
    identityCredentialsDistinct
      && cfg.identityDaemonCredential && cfg.identityLauncherCredential
      ? createIdentityAuthority({
        dir: cfg.identityAuthorityDir || path.join(home, '.nexuscrew', 'identity-authority'),
        daemonCredential: cfg.identityDaemonCredential,
        launcherCredential: cfg.identityLauncherCredential,
        subjectResolver: cfg.identitySubjectResolver,
        log: cfg.log,
      })
      : null
  );
  const leaseManager = cfg.leaseManager || (cellLeaseEnabled ? createLeaseManager({ ...cfg, home, identityAuthority }) : null);
  if (leaseManager && typeof leaseManager.registraProvaLancio === 'function') {
    // La prova del lancio si registra PRIMA che il boot del lease manager
    // esponga gli endpoint: una riconnessione del supervisore arrivata con
    // l'endpoint aperto trova gia' la prova, e nessun riarmo viene differito.
    // Il runtime la registra di nuovo, con le definizioni vive.
    leaseManager.registraProvaLancio(creaProveRiarmo({
      cfg,
      defsDi: () => boot,
      ownerDi: () => (typeof identityOwnerInstanceId === 'function'
        ? identityOwnerInstanceId() : identityOwnerInstanceId),
    }).provaLancio);
  }
  const launchBroker = cfg.launchBroker || createLaunchBroker({
    ...cfg, home,
    identityMode,
    identityAuthority,
    identityDaemonCredential: cfg.identityDaemonCredential,
    identityLauncherCredential: cfg.identityLauncherCredential,
    // The one-shot broker connection stays OPEN after the payload and becomes
    // the supervisor lease channel.
    ...(leaseManager ? {
      onLease: (socket, lease) => {
        // attachInitial restituisce false se la
        // persistenza del bind fallisce: ora il
        // broker chiama onLease PRIMA di scrivere il payload. Il ritorno
        // ESPLICITO false (o la socket distrutta qui) comunica al broker di NON
        // consegnare il payload: il supervisore riceve la chiusura prima del
        // frame e non spawna MAI un child con una lease che il server non ha
        // committato; e non resta un lease-client connesso a un manager vuoto
        // (state=none) — l'orfano di prima nasceva cosi'.
        const ok = lease && lease.cellId
          ? leaseManager.attachInitial(lease.cellId, socket, { generation: 0 })
          : false;
        if (!ok) {
          try { socket.destroy(); } catch (_) {}
        }
        return ok;
      },
    } : {}),
  });
  if (leaseManager) {
    try { await leaseManager.boot(); } catch {
      // logged dal manager; un fallimento di singolo endpoint non blocca il boot.
    }
  }

  // Runtime estratto (lib/fleet/runtime.js): possiede cache + definizioni e
  // espone status/up/down/restart/isCellSession + gli accessor allo store
  // (reloadDefs/findCell/findEngine/refreshSessions/commitDefs) che il CRUD
  // qui sotto riusa. status/up/down/restart sono INVARIATI.
  const rt = createBuiltinRuntime({
    cfg, home, defsPath, tmuxBin, readonly, launchBroker, leaseManager, boot, ensureProtection,
    // Il daemon con il lease manager attivo lancia SEMPRE in modalità
    // operativa: lease e control obbligatori, rifiuto prima del ticket.
    cellLeaseRequired: cellLeaseEnabled === true,
    identityAuthority, identityMode, identityOwnerInstanceId,
    // Il runtime riceve SOLO la funzione: lo store resta del server.
    ...(cfg && cfg.diagnostics && typeof cfg.diagnostics.record === 'function'
      ? { diagnosticaAttesa: (codice) => cfg.diagnostics.record('warn', 'fleet', codice, 'bootstrap wait value not usable, default in use') }
      : {}),
  });
  const {
    status, cellStatus, up, down, restart, isCellSession, launchState, reconcile,
    reloadDefs, cachedDefs, findCell, findEngine, refreshSessions, commitDefs,
    leaseCellCatalog,
    getRuntimeOption, setRuntimeOption,
  } = rt;

  const nowMono = typeof cfg.nowMono === 'function' ? cfg.nowMono : () => performance.now();
  const setTimer = typeof cfg.setTimer === 'function' ? cfg.setTimer : setTimeout;
  const clearTimer = typeof cfg.clearTimer === 'function' ? cfg.clearTimer : clearTimeout;
  let fleetDisarmed = false;
  let closePromise = null;
  const inFlightMutations = new Set();
  const inFlightMutWaiters = new Set();

  function disarmError() {
    return httpError(503, 'the fleet service is stopping, try again after restart', null, {
      phase: 'preflight',
      code: 'RUNTIME_DISARMED',
    });
  }

  function disarm() {
    const first = !fleetDisarmed;
    fleetDisarmed = true;
    try { rt.disarm(); } catch (_) { /* best-effort */ }
    return first;
  }

  function isDisarmed() {
    return fleetDisarmed || (typeof rt.isDisarmed === 'function' && rt.isDisarmed());
  }

  function assertArmed() {
    if (isDisarmed()) throw disarmError();
  }

  async function runTrackedMutation(fn) {
    assertArmed();
    const mutToken = Symbol('fleet-mutation');
    inFlightMutations.add(mutToken);
    try {
      assertArmed();
      return await fn();
    } finally {
      inFlightMutations.delete(mutToken);
      if (inFlightMutations.size === 0) {
        for (const wake of [...inFlightMutWaiters]) wake();
      }
    }
  }

  // Scrive il draft mutato; atomicWrite valida PRIMA (fail-closed). Su input
  // invalido: backup predecessore + throw -> httpError(400) (mai garbage).
  async function mutate(defs, mutator) {
    // Questo e' l'ALTRO scrittore: le mutazioni che arrivano dall'interfaccia.
    // Un lock che valesse solo per l'avvio proteggerebbe il bootstrap da se'
    // stesso e non da qui, cioe' da chi scrive davvero mentre il sistema gira.
    //
    // Il mutator lavora sullo stato riletto DENTRO il lock, non su quello che
    // il chiamante aveva in mano: e' anche piu' corretto, perche' applica la
    // modifica al presente invece che a una fotografia.
    assertArmed();
    let parsed;
    return await runTrackedMutation(async () => {
      try {
        parsed = aggiornaDefinizioni(defsPath, (dentro) => {
          assertArmed();
          const draft = draftFrom(dentro);
          mutator(draft);
          return draft;
        }, { propaga: true });
      } catch (e) {
        if (e && e.fleetCode === 'RUNTIME_DISARMED') throw e;
        if (e && e.status) throw e;
        // Due fallimenti diversi, due risposte diverse: un input invalido e' 400
        // e non cambiera' riprovando; un lock occupato e' 409 e riprovando puo'
        // riuscire. Confonderli manda chi legge a correggere il dato sbagliato.
        if (e && e.code === 'FLEET_LOCK_BUSY') throw httpError(409, 'definizioni fleet occupate: riprova');
        throw httpError(400, `definizioni non valide: ${e.message}`);
      }
      if (!parsed) throw httpError(409, 'definizioni fleet non leggibili: riprova');
      commitDefs(parsed);
      return parsed;
    });
  }

  async function setEngine(cellId, engId, opts = {}) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: engine bloccato');
    const defs = reloadDefs();
    if (!findCell(defs, cellId)) throw httpError(400, `cella sconosciuta: ${cellId}`);
    const selectedEngine = findEngine(defs, engId);
    if (!selectedEngine) throw httpError(400, `engine non valido: ${engId}`);
    const hasModel = typeof opts.model === 'string';
    const hasPolicy = Object.prototype.hasOwnProperty.call(opts, 'permissionPolicy') && typeof opts.permissionPolicy === 'string';
    if (hasPolicy && opts.permissionPolicy !== 'standard' && opts.permissionPolicy !== 'unsafe') {
      throw httpError(400, 'permissionPolicy non valida (standard|unsafe)');
    }
    if (hasPolicy && ['pi', 'shell'].includes(selectedEngine.managed?.client) && opts.permissionPolicy !== 'standard') {
      throw httpError(400, `${selectedEngine.managed.client === 'shell' ? 'Shell' : 'Pi'} supporta solo permissionPolicy standard`);
    }
    await mutate(defs, (d) => applyCellTransition(findCell(d, cellId), engId, {
      model: opts.model, hasModel,
      policy: hasPolicy ? opts.permissionPolicy : null, hasPolicy,
    }));
    const saved = reloadDefs(); const target = findCell(saved, cellId);
    return { ok: true, engine: engId, model: target.model || '' };
  }

  async function setBoot(cellId, enabled) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: boot bloccato');
    const defs = reloadDefs();
    if (!findCell(defs, cellId)) throw httpError(400, `cella sconosciuta: ${cellId}`);
    await mutate(defs, (d) => { findCell(d, cellId).boot = !!enabled; });
    return { ok: true };
  }

  // --- define / edit / remove (engine e cell) ---
  // atomicWrite valida PRIMA di scrivere (fail-closed); input invalido -> backup
  // predecessore + throw -> httpError(400). MAI garbage su disco.
  async function defineEngine(def) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: define-engine bloccato');
    if (!def || typeof def !== 'object' || Array.isArray(def)) throw httpError(400, 'definizione engine mancante');
    if (def.id != null && findEngine(reloadDefs(), def.id)) throw httpError(400, `engine esiste già: ${def.id}`);
    rejectReservedEnvKey(def.env, 'engine env');
    await mutate(reloadDefs(), (d) => { d.engines.push(def); });
    return { ok: true, id: def.id };
  }
  // --- modelli dichiarati ---------------------------------------------------
  // Vivono in fleet.json accanto agli engine: stesso file, stesso backup,
  // stessa esportazione. La validazione e' quella del parser (schema chiuso):
  // qui si aggiunge e si toglie, non si reinterpreta.
  async function defineModel(def) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: define-model bloccato');
    if (!def || typeof def !== 'object' || Array.isArray(def)) throw httpError(400, 'definizione modello mancante');
    const id = String(def.id || '').trim();
    const engine = String(def.engine || '').trim();
    if (!id || !engine) throw httpError(400, 'id e engine sono obbligatori');
    const defs = reloadDefs();
    const esistente = (defs.models || []).some((m) => m.id === id && m.engine === engine);
    if (esistente) throw httpError(400, `modello gia' dichiarato: ${id} su ${engine}`);
    // La scrittura passa da `mutate`, che rilegge e RIVALIDA l'intero file: un
    // campo fuori schema non entra, e non serve duplicare qui le regole.
    await mutate(defs, (d) => { d.models = [...(d.models || []), def]; });
    return { ok: true, id, engine };
  }

  async function removeModel(id, engine) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: remove-model bloccato');
    const wantedId = String(id || '').trim();
    const wantedEngine = String(engine || '').trim();
    if (!wantedId || !wantedEngine) throw httpError(400, 'id e engine sono obbligatori');
    const defs = reloadDefs();
    if (!(defs.models || []).some((m) => m.id === wantedId && m.engine === wantedEngine)) {
      throw httpError(404, `modello non dichiarato: ${wantedId} su ${wantedEngine}`);
    }
    // Se un engine sta USANDO questo modello, toglierlo lo renderebbe invalido
    // al prossimo avvio — e il messaggio arriverebbe a chi non sa cosa e'
    // cambiato. Meglio rifiutare adesso, dicendo chi lo usa. Un engine risolve
    // il modello dalla dichiarazione fatta sul SUO id o sul suo profilo
    // (declaredFor cerca in [engineId, profileId]): il ritiro di
    // {wantedId, wantedEngine} lo rompe solo se wantedEngine e' una di quelle
    // chiavi — un altro engine con la propria dichiarazione non c'entra.
    const usato = (defs.engines || [])
      .filter((e) => {
        if (!e.managed || e.managed.model !== wantedId) return false;
        if (e.id === wantedEngine) return true;
        const profile = profileFor(e.managed.client, e.managed.provider, e.managed.credentialProfile || '');
        return !!(profile && profile.id === wantedEngine);
      })
      .map((e) => e.id);
    // E una CELLA puo' sovrascrivere il modello del proprio engine: l'engine non
    // lo usa, la cella si'. Guardare solo gli engine lasciava passare la
    // rimozione e lasciava una cella che punta a un modello che non c'e' piu':
    // il danno si manifestava al primo avvio, davanti a chi non sa cosa e'
    // cambiato. Le chiavi sono le STESSE due della risoluzione — l'id
    // dell'engine e quello del suo profilo — piu' l'override singolo `cell.model`,
    // che vale per l'engine della cella.
    // Il profilo che conta e' quello dell'engine DICHIARANTE: la seconda chiave
    // con cui una cella riferisce un engine e' l'id del suo profilo, non quello
    // di un altro.
    const wantedDef = findEngine(defs, wantedEngine);
    const wantedProfile = wantedDef && wantedDef.managed
      ? profileFor(wantedDef.managed.client, wantedDef.managed.provider, wantedDef.managed.credentialProfile || '')
      : null;
    const wantedProfileId = wantedProfile && wantedProfile.id;
    const celleUsano = (defs.cells || [])
      .filter((c) => {
        const perEngine = c.models || {};
        if (perEngine[wantedEngine] === wantedId) return true;
        if (wantedProfileId && perEngine[wantedProfileId] === wantedId) return true;
        // `cell.model` vale per l'engine DELLA cella: e' un uso del modello
        // chiesto solo se quella cella gira proprio sull'engine dichiarante.
        if (c.model === wantedId) {
          if (c.engine === wantedEngine) return true;
          const cellEngine = findEngine(defs, c.engine);
          const cellProfile = cellEngine && cellEngine.managed
            ? profileFor(cellEngine.managed.client, cellEngine.managed.provider, cellEngine.managed.credentialProfile || '')
            : null;
          return !!(cellProfile && cellProfile.id === wantedEngine);
        }
        return false;
      })
      .map((c) => c.id);
    if (usato.length || celleUsano.length) {
      const parti = [];
      if (usato.length) parti.push(`modello in uso: ${usato.join(', ')}`);
      if (celleUsano.length) parti.push(`celle: ${celleUsano.join(', ')}`);
      throw httpError(409, parti.join('; '));
    }
    await mutate(defs, (d) => {
      d.models = (d.models || []).filter((m) => !(m.id === wantedId && m.engine === wantedEngine));
      if (!d.models.length) delete d.models;
    });
    return { ok: true, id: wantedId, engine: wantedEngine };
  }

  // I campi non-identita' che `parseModel` ammette per una dichiarazione:
  // id ed engine SONO l'identita' (il chiaro per cui esiste edit-model e' non
  // doverla ritoccare), tutto il resto e' patchabile con la stessa validazione.
  // `effortLevels` e' fra questi: i livelli dichiarati sono parte della
  // dichiarazione del modello, e dichiararli una volta sola non basta — il
  // cliente vl accetta solo i livelli dichiarati, quindi cambiarli e' una
  // correzione legittima della dichiarazione, non un campo exotic.
  const EDIT_MODEL_FIELDS = new Set([
    'label', 'contextWindow', 'maxTokens', 'tools', 'vision', 'reasoning',
    'effortLevels', 'defaultEffortLevel', 'autoCompactTokenLimit',
  ]);
  // Stessa forma del parser (definitions.js, `parseModel`): i livelli sono
  // token corti in minuscolo, e finiscono in un valore d'ambiente, non in argv.
  const EFFORT_LEVELS_MAX = 8;
  const EFFORT_LEVEL_RE = /^[a-z0-9][a-z0-9-]{0,15}$/;

  async function editModel(id, engine, patch) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: edit-model bloccato');
    const wantedId = String(id || '').trim();
    const wantedEngine = String(engine || '').trim();
    if (!wantedId || !wantedEngine) throw httpError(400, 'id e engine sono obbligatori');
    const keys = readPatch(patch, 'edit-model');
    for (const key of keys) {
      if (!EDIT_MODEL_FIELDS.has(key)) throw httpError(400, `campo non ammesso per edit-model: ${key}`);
    }
    if (patch.label !== undefined) {
      if (typeof patch.label !== 'string' || !patch.label.trim() || patch.label.trim().length > 64) {
        throw httpError(400, 'label non valida: stringa non vuota, massimo 64 caratteri');
      }
    }
    for (const key of ['contextWindow', 'maxTokens']) {
      // Stessa scala del parser: un valore che il dialogo accetta e il file
      // rifiuta farebbe fallire l'intero salvataggio, non il solo campo.
      if (patch[key] !== undefined && (!Number.isSafeInteger(patch[key]) || patch[key] < 1024 || patch[key] > 100000000)) {
        throw httpError(400, `${key} non valido: intero fra 1024 e 100000000`);
      }
    }
    // `tools` e `vision` sono booleani tipizzati come `reasoning`: `false` e'
    // una risposta, quindi non si rifiuta e non si scambia per assenza.
    for (const key of ['tools', 'vision', 'reasoning']) {
      if (patch[key] !== undefined && typeof patch[key] !== 'boolean') {
        throw httpError(400, `${key} non valido: booleano`);
      }
    }
    // `effortLevels`: la dichiarazione dei livelli accettati per questo
    // modello. `null` = togli la dichiarazione (i livelli tornano a non essere
    // richiesti); un array = i livelli nuovi. La validazione e' IDENTICA a
    // quella del parser: un valore che il file rifiuta non entra, e un
    // livello inventato non viene battezzato "low".
    if (patch.effortLevels !== undefined && patch.effortLevels !== null) {
      const levels = patch.effortLevels;
      if (!Array.isArray(levels) || levels.length < 1 || levels.length > EFFORT_LEVELS_MAX) {
        throw httpError(400, `effortLevels non valido: array da 1 a ${EFFORT_LEVELS_MAX} livelli`);
      }
      const visti = new Set();
      for (const level of levels) {
        if (typeof level !== 'string' || !EFFORT_LEVEL_RE.test(level) || visti.has(level)) {
          throw httpError(400, `effortLevels non valido: livello non conforme o duplicato: ${JSON.stringify(level)}`);
        }
        visti.add(level);
      }
    }
    if (patch.defaultEffortLevel !== undefined && patch.defaultEffortLevel !== null) {
      if (typeof patch.defaultEffortLevel !== 'string' || !EFFORT_LEVEL_RE.test(patch.defaultEffortLevel)) {
        throw httpError(400, `defaultEffortLevel non valido: ${JSON.stringify(patch.defaultEffortLevel)}`);
      }
    }
    if (patch.autoCompactTokenLimit !== undefined && patch.autoCompactTokenLimit !== null) {
      if (!Number.isSafeInteger(patch.autoCompactTokenLimit)
        || patch.autoCompactTokenLimit < 1 || patch.autoCompactTokenLimit > 100000000) {
        throw httpError(400, 'autoCompactTokenLimit non valido: intero positivo fra 1 e 100000000');
      }
    }
    const defs = reloadDefs();
    if (!(defs.models || []).some((m) => m.id === wantedId && m.engine === wantedEngine)) {
      throw httpError(404, `modello non dichiarato: ${wantedId} su ${wantedEngine}`);
    }
    // La scrittura passa da `mutate`, che rilegge e RIVALIDA l'intero file: la
    // validazione completa resta quella del parser (contextWindow >= 1024 fino
    // al cap, label entro il limite) e un valore fuori schema non entra. Gli
    // engine che risolvono questo modello NON vengono toccati: la dichiarazione
    // e' la stessa riga del file, l'engine non ha nulla da ricaricare.
    await mutate(defs, (d) => {
      const target = d.models.find((m) => m.id === wantedId && m.engine === wantedEngine);
      for (const [key, value] of Object.entries(patch)) {
        // `null` su effortLevels/defaultEffortLevel/autoCompactTokenLimit toglie la dichiarazione.
        if ((key === 'effortLevels' || key === 'defaultEffortLevel' || key === 'autoCompactTokenLimit') && value === null) {
          delete target[key]; continue;
        }
        target[key] = value;
      }
    });
    return { ok: true, id: wantedId, engine: wantedEngine, edited: keys };
  }

  async function editEngine(id, patch, envChanges) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: edit-engine bloccato');
    if (!id) throw httpError(400, 'id engine mancante');
    // La richiesta passa dal validatore comune. Qui la patch può restare vuota
    // quando envChanges porta le voci da applicare: la modifica del solo
    // ambiente è legittima, e il «niente da applicare» si decide dopo aver
    // letto envChanges. Ogni rifiuto ha un codice.
    const keys = readPatch(patch, 'edit-engine', { allowEmpty: true });
    const env = readEnvChanges(envChanges);
    if (!keys.length) {
      const sets = env && env.set ? Object.keys(env.set).length : 0;
      const removes = env && env.remove ? env.remove.length : 0;
      if (sets + removes === 0) {
        throw httpError(400, patch
          ? 'niente da applicare: patch vuota e envChanges senza voci'
          : 'niente da applicare: patch assente o vuota; edit-engine applica una patch non vuota (un oggetto con i campi da cambiare) oppure envChanges', { code: 'nothing-to-apply' });
      }
    }
    const defs = reloadDefs();
    if (!findEngine(defs, id)) throw httpError(400, `engine inesistente: ${id}`);
    if (patch && (Object.prototype.hasOwnProperty.call(patch, 'id') || Object.prototype.hasOwnProperty.call(patch, 'env'))) {
      throw httpError(400, 'id ed env non sono modificabili tramite patch generica', { code: 'patch-invalid' });
    }
    if (env) {
      rejectReservedEnvKey(env.set, 'envChanges.set', { code: 'env-invalid' });
    }
    await mutate(defs, (d) => {
      const target = findEngine(d, id);
      for (const [key, value] of Object.entries(patch || {})) {
        if (value === null) delete target[key]; else target[key] = value;
      }
      if (env) {
        const next = { ...(target.env || {}) };
        for (const key of env.remove || []) delete next[key];
        for (const [key, value] of Object.entries(env.set || {})) next[key] = value;
        target.env = next;
      }
    });
    const sessions = await refreshSessions();
    return { ok: true, activeCells: defs.cells.filter((c) => c.engine === id && sessions.has(c.tmuxSession)).map((c) => c.id) };
  }
  async function removeEngine(id) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: remove-engine bloccato');
    const defs = reloadDefs();
    if (!findEngine(defs, id)) throw httpError(400, `engine inesistente: ${id}`);
    const used = defs.cells.filter((c) => c.engine === id);
    if (used.length) throw httpError(400, `engine in uso da ${used.length} cella/e: rimuovi prima la cella`);
    await mutate(defs, (d) => {
      d.engines = d.engines.filter((e) => e.id !== id);
      for (const cell of d.cells) {
        if (cell.models && Object.prototype.hasOwnProperty.call(cell.models, id)) {
          delete cell.models[id];
          if (!Object.keys(cell.models).length) delete cell.models;
        }
        if (cell.permissionPolicies && Object.prototype.hasOwnProperty.call(cell.permissionPolicies, id)) {
          delete cell.permissionPolicies[id];
          if (!Object.keys(cell.permissionPolicies).length) delete cell.permissionPolicies;
        }
        if (cell.commands && Object.prototype.hasOwnProperty.call(cell.commands, id)) {
          delete cell.commands[id];
          if (!Object.keys(cell.commands).length) delete cell.commands;
        }
      }
    });
    return { ok: true };
  }

  async function defineCell(def) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: define-cell bloccato');
    if (!def || typeof def !== 'object' || Array.isArray(def)) throw httpError(400, 'definizione cell mancante');
    if (isReservedLiveName(def.id)) throw httpError(400, 'id riservato: Live indica la Live, non una cella');
    if (def.id != null && findCell(reloadDefs(), def.id)) throw httpError(400, `cell esiste già: ${def.id}`);
    // cwd portabile fail-closed: risolve cwd/cwdRel in coppia coerente PRIMA di
    // scrivere (nessuna scrittura parziale su input non portabile).
    const [cellDef] = resolveCellsOrFail([def], home);
    await mutate(reloadDefs(), (d) => { d.cells.push(cellDef); });
    return { ok: true, id: def.id };
  }
  async function editCell(id, patch) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: edit-cell bloccato');
    if (!id) throw httpError(400, 'id cell mancante');
    readPatch(patch, 'edit-cell');
    // `engine` e `model` sono gli unici campi che edit-cell interpreta per
    // tipo, e li vuole stringhe: prima un valore di altro tipo veniva letto in
    // silenzio come «non cambiare» (engine) o come «cancella» (model).
    // `model: null` vuol dire «cancella» e resta ammesso.
    if (patch.engine !== undefined && typeof patch.engine !== 'string') {
      throw httpError(400, 'edit-cell: engine non valido: deve essere una stringa', { code: 'patch-invalid' });
    }
    if (patch.model !== undefined && patch.model !== null && typeof patch.model !== 'string') {
      throw httpError(400, 'edit-cell: model non valido: deve essere una stringa oppure null', { code: 'patch-invalid' });
    }
    const defs = reloadDefs();
    const current = findCell(defs, id);
    if (!current) throw httpError(400, `cell inesistente: ${id}`);
    if (patch && (Object.prototype.hasOwnProperty.call(patch, 'id') || Object.prototype.hasOwnProperty.call(patch, 'tmuxSession'))) {
      throw httpError(400, 'id e tmuxSession sono immutabili');
    }
    const nextEngine = findEngine(defs, typeof patch?.engine === 'string' ? patch.engine : current.engine);
    if (Object.prototype.hasOwnProperty.call(patch || {}, 'permissionPolicy')
      && patch.permissionPolicy === 'unsafe' && ['pi', 'shell'].includes(nextEngine?.managed?.client)) {
      throw httpError(400, `${nextEngine.managed.client === 'shell' ? 'Shell' : 'Pi'} supporta solo permissionPolicy standard`);
    }
    // cwd portabile fail-closed: se la patch tocca cwd/cwdRel, riconcilia in
    // coppia coerente PRIMA di mutate. cwd/cwdRel non sono chiudibili (null):
    // cwd e' obbligatoria, cwdRel e' canonica derivata. Prevalida => nessuna
    // scrittura parziale.
    const hasCwdPatch = !!(patch && Object.prototype.hasOwnProperty.call(patch, 'cwd'));
    const hasRelPatch = !!(patch && Object.prototype.hasOwnProperty.call(patch, 'cwdRel'));
    let resolvedCwd = null;
    if (hasCwdPatch || hasRelPatch) {
      const candidate = { id };
      if (hasCwdPatch) {
        if (typeof patch.cwd !== 'string' || !patch.cwd) {
          throw unportableCwdError([{ id, fail: { reason: 'invalid-cwd', cwd: patch.cwd } }], home);
        }
        candidate.cwd = patch.cwd;
      }
      if (hasRelPatch) {
        if (typeof patch.cwdRel !== 'string') {
          throw unportableCwdError([{ id, fail: { reason: 'invalid-rel', cwdRel: patch.cwdRel } }], home);
        }
        candidate.cwdRel = patch.cwdRel;
      }
      // Se arriva una sola coordinata, quella e' la nuova sorgente autoritativa:
      // l'altra va ricalcolata, non confrontata col valore persistito precedente.
      // Solo quando la patch porta entrambe si verifica esplicitamente la
      // coerenza della coppia. Questo rende possibile cambiare directory e la
      // futura repair UI senza indebolire il controllo mismatch.
      const [resolved] = resolveCellsOrFail([candidate], home);
      resolvedCwd = { cwd: resolved.cwd, cwdRel: resolved.cwdRel };
    }
    await mutate(defs, (d) => {
      const target = findCell(d, id);
      const hasEngine = typeof patch?.engine === 'string';
      const hasModel = Object.prototype.hasOwnProperty.call(patch || {}, 'model');
      const hasPolicy = Object.prototype.hasOwnProperty.call(patch || {}, 'permissionPolicy');
      if (hasPolicy && patch.permissionPolicy !== 'standard' && patch.permissionPolicy !== 'unsafe' && patch.permissionPolicy !== null) {
        throw httpError(400, 'permissionPolicy non valida (standard|unsafe)');
      }
      for (const [key, value] of Object.entries(patch || {})) {
        if (key === 'engine' || key === 'model' || key === 'permissionPolicy' || key === 'cwd' || key === 'cwdRel') continue;
        if (value === null) delete target[key]; else target[key] = value;
      }
      if (resolvedCwd) { target.cwd = resolvedCwd.cwd; target.cwdRel = resolvedCwd.cwdRel; }
      if (hasEngine || hasModel || hasPolicy) applyCellTransition(target, hasEngine ? patch.engine : target.engine, {
        model: patch?.model, hasModel,
        policy: hasPolicy ? patch.permissionPolicy : null,
        hasPolicy,
      });
    });
    const sessions = await refreshSessions();
    return { ok: true, active: sessions.has(findCell(defs, id).tmuxSession) };
  }

  // Ripristino selettivo atomico da backup PWA. Il body contiene SOLO campi
  // cella allowlisted (mai engine.env/provider secrets). Tutte le celle vengono
  // validate insieme da atomicWrite: un errore lascia il file precedente intatto.
  async function restoreCells(cells) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: restore-cells bloccato');
    if (!Array.isArray(cells) || cells.length < 1 || cells.length > MAX_CELLS) {
      throw httpError(400, `cells deve contenere 1..${MAX_CELLS} definizioni`);
    }
    // `label` e' parte della definizione quanto `prompt`: senza di essa qui, un
    // backup che la contiene verrebbe rifiutato in restore e il round-trip si
    // spezzerebbe proprio sulle celle a cui e' stato dato un nome.
    const allowed = new Set(['id', 'cwd', 'cwdRel', 'engine', 'boot', 'model', 'models', 'permissionPolicies', 'commands', 'prompt', 'label']);
    const seen = new Set();
    for (const cell of cells) {
      if (!cell || typeof cell !== 'object' || Array.isArray(cell)) throw httpError(400, 'definizione cell non valida');
      for (const key of Object.keys(cell)) if (!allowed.has(key)) throw httpError(400, `campo backup non ammesso: ${key}`);
      if (typeof cell.id !== 'string' || seen.has(cell.id)) throw httpError(400, `id cell duplicato o mancante: ${cell.id || '?'}`);
      seen.add(cell.id);
    }
    const defs = reloadDefs();
    const availableEngines = new Set(defs.engines.map((engine) => engine.id));
    const referencedEngines = new Set();
    for (const cell of cells) {
      referencedEngines.add(cell.engine);
      for (const id of Object.keys(cell.models || {})) referencedEngines.add(id);
      for (const id of Object.keys(cell.permissionPolicies || {})) referencedEngines.add(id);
      for (const id of Object.keys(cell.commands || {})) referencedEngines.add(id);
    }
    const missingEngines = [...referencedEngines].filter((id) => !availableEngines.has(id)).sort();
    if (missingEngines.length) {
      throw httpError(400, `engine mancanti sul target: ${missingEngines.join(', ')}`, {
        code: 'missing-engines', missingEngines,
        hint: 'definisci prima gli engine mancanti oppure mappa le celle su engine disponibili',
      });
    }
    const replaced = cells.filter((cell) => !!findCell(defs, cell.id)).map((cell) => cell.id);
    const created = cells.filter((cell) => !findCell(defs, cell.id)).map((cell) => cell.id);
    // cwd portabile fail-closed: prevalida TUTTE le celle (cwd assoluta legacy
    // oppure cwdRel portatile v3) prima di mutate. Al primo rifiuto nessuna
    // scrittura parziale. v1/v2 portano cwd assoluta e vengono rifiutate in modo
    // strutturato se non valide sul target (path di un altro device / inesistenti).
    const resolvedCells = resolveCellsOrFail(cells, home);
    await mutate(defs, (draft) => {
      for (const cell of resolvedCells) {
        const index = draft.cells.findIndex((current) => current.id === cell.id);
        const next = { ...cell };
        if (index >= 0) {
          // tmuxSession e' identita' runtime immutabile: il backup non la porta.
          next.tmuxSession = draft.cells[index].tmuxSession;
          draft.cells[index] = next;
        } else draft.cells.push(next);
      }
    });
    const sessions = await refreshSessions();
    const saved = reloadDefs();
    return {
      ok: true, count: cells.length, created, replaced,
      needsRestart: cells.map((cell) => findCell(saved, cell.id))
        .filter((cell) => cell && sessions.has(cell.tmuxSession)).map((cell) => cell.id),
    };
  }

  // Ripristino engine separato e atomico. Il formato portatile non accetta mai
  // `env` values: per un engine custom nuovo parte da env vuoto; in overwrite
  // conserva gli eventuali valori write-only già configurati sul target.
  async function restoreEngines(engines, opts = {}) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: restore-engines bloccato');
    // I modelli dichiarati arrivano INSIEME agli engine e vanno scritti PRIMA,
    // nella stessa mutazione: un engine che usa un modello dichiarato viene
    // rifiutato se la dichiarazione non c'e' ancora — fail-closed corretto, ma
    // che al ripristino si legge come «il backup era rotto».
    const models = Array.isArray(opts.models) ? opts.models : [];
    // Il tetto dei modelli accettati e' lo stesso della validazione del
    // fleet.json (CAPS.MAX_MODELS): un hardcode separato qui era gia'
    // divergente (64 contro 128) e rifiutava backup validi.
    if (models.length > CAPS.MAX_MODELS) throw httpError(400, `troppi modelli nel backup (max ${CAPS.MAX_MODELS})`);
    for (const m of models) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) throw httpError(400, 'definizione modello non valida');
      if (typeof m.id !== 'string' || !m.id.trim() || typeof m.engine !== 'string' || !m.engine.trim()) {
        throw httpError(400, 'modello senza id o engine');
      }
    }
    if (!Array.isArray(engines) || engines.length < 1 || engines.length > CAPS.MAX_ENGINES) {
      throw httpError(400, `engines deve contenere 1..${CAPS.MAX_ENGINES} definizioni`);
    }
    const allowed = new Set(['id', 'label', 'rc', 'managed', 'command', 'args', 'envKeys', 'model', 'promptMode', 'promptFlag', 'submit', 'restartReprompt', 'newSessionEnv']);
    const seen = new Set();
    for (const engine of engines) {
      if (!engine || typeof engine !== 'object' || Array.isArray(engine)) throw httpError(400, 'definizione engine non valida');
      for (const key of Object.keys(engine)) if (!allowed.has(key)) throw httpError(400, `campo engine backup non ammesso: ${key}`);
      if (typeof engine.id !== 'string' || seen.has(engine.id)) throw httpError(400, `id engine duplicato o mancante: ${engine.id || '?'}`);
      if (engine.managed && engine.envKeys !== undefined) throw httpError(400, `envKeys non ammesso per engine managed: ${engine.id}`);
      if (!engine.managed && (!Array.isArray(engine.envKeys)
        || engine.envKeys.length > 32
        || engine.envKeys.some((key) => typeof key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key))
        || new Set(engine.envKeys).size !== engine.envKeys.length)) {
        throw httpError(400, `envKeys non valido per engine: ${engine.id}`);
      }
      if (!engine.managed && Array.isArray(engine.envKeys) && engine.envKeys.some((key) => RESERVED_ENV_KEYS.has(key))) {
        throw httpError(400, `envKeys riservato per engine: ${engine.id}: ${engine.envKeys.filter((key) => RESERVED_ENV_KEYS.has(key)).join(', ')}`);
      }
      if (!engine.managed && Array.isArray(engine.args) && engine.args.some((arg) => {
        const text = String(arg || '');
        return /(?:bearer\s+|authorization\s*[:=]|(?:api[_-]?key|secret|token)\s*[:=])/i.test(text)
          || /^-{1,2}(?:api[-_]?key|access[-_]?key|auth(?:orization)?[-_]?token|token|secret|password|credential)(?:$|=)/i.test(text)
          || /\b(?:sk|fw|fpk|hf|zai)[-_][A-Za-z0-9._-]{8,}\b/i.test(text)
          || /https?:\/\/[^\s/@:]+:[^\s/@]+@/i.test(text);
      })) {
        throw httpError(400, `argomento potenzialmente segreto non ammesso per engine: ${engine.id}`);
      }
      seen.add(engine.id);
    }
    const defs = reloadDefs();
    const conflicts = engines.filter((engine) => !!findEngine(defs, engine.id)).map((engine) => engine.id);
    if (conflicts.length && opts.overwrite !== true) {
      throw httpError(409, `engine già esistenti: ${conflicts.join(', ')}`, { code: 'engine-conflicts', conflicts });
    }
    const sessions = await refreshSessions();
    const affected = defs.cells.filter((cell) => conflicts.includes(cell.engine) && sessions.has(cell.tmuxSession)).map((cell) => cell.id);
    await mutate(defs, (draft) => {
      for (const portable of models) {
        const esiste = (draft.models || []).some((m) => m.id === portable.id && m.engine === portable.engine);
        if (!esiste) draft.models = [...(draft.models || []), portable];
      }
      for (const portable of engines) {
        const index = draft.engines.findIndex((current) => current.id === portable.id);
        const current = index >= 0 ? draft.engines[index] : null;
        const next = { ...portable };
        if (!next.managed) {
          const keys = next.envKeys;
          delete next.envKeys;
          next.env = Object.fromEntries(keys.map((key) => [key,
            current && !current.managed && Object.prototype.hasOwnProperty.call(current.env || {}, key)
              ? current.env[key] : '',
          ]));
        }
        if (index >= 0) draft.engines[index] = next; else draft.engines.push(next);
      }
    });
    return {
      ok: true, count: engines.length,
      created: engines.filter((engine) => !conflicts.includes(engine.id)).map((engine) => engine.id),
      replaced: conflicts, needsRestart: affected,
    };
  }
  async function removeCell(id, opts = {}) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: remove-cell bloccato');
    let defs = reloadDefs();
    const cell = findCell(defs, id);
    if (!cell) throw httpError(400, `cell inesistente: ${id}`);
    const sessions = await refreshSessions();
    if (sessions.has(cell.tmuxSession)) {
      if (opts.stop !== true) throw httpError(409, 'cell attiva: conferma stop e rimozione');
      await down(id);
      defs = reloadDefs();
    }
    await mutate(defs, (d) => { d.cells = d.cells.filter((c) => c.id !== id); });
    return { ok: true };
  }

  // importCell: riconcilia una sessione tmux esistente (es. cella Fleet legacy
  // rimasta orfana su installazione pulita, tipo "jarvis") in una cella GESTITA
  // di fleet.json. Design §reconciliation:
  //  - idempotente: se una cella gestita possiede gia' questa tmuxSession -> no-op.
  //  - NESSUNA invenzione di engine/provider/model: l'engine DEV'essere gia'
  //    dichiarato in fleet.json (l'operatore lo sceglie). model/policy restano i
  //    default dell'engine scelto (modificabili dopo dal pannello di lancio).
  //  - tmuxSession non canonica (es. "jarvis") è ammessa e round-trip; una
  //    sessione legacy canonica cloud-X viene adottata come cella X.
  //  - cwd obbligatoria (default = home); la validazione strict (parseCell, sotto
  //    home, no cloud-* alias incoerenti) avviene in atomicWrite -> errore chiaro.
  // Dopo l'import la sessione sparisce da "unmanaged" e compare una sola volta in
  // Fleet con gear+power. Elimina/terminate resta solo nelle Impostazioni.
  const CELL_ID_RE = /^[A-Za-z0-9._-]{1,32}$/;
  function deriveCellId(session, cells) {
    const raw = String(session || '');
    // Sessione canonica fleet (v2 per id puntati, o cloud-<id> senza punto):
    // il reverse ricostruisce il cellId umano esatto (round-trip verificato).
    const reversed = cellIdFromTmuxSession(raw);
    if (reversed) {
      const used = new Set(cells.map((c) => c.id));
      if (!used.has(reversed)) return reversed;
      return reversed; // id gia' in uso -> il caller produrra' un 409 esplicito
    }
    // fallback: nome non canonico (override custom, "jarvis", ...): sanitizza
    let base = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'cell';
    const used = new Set(cells.map((c) => c.id));
    if (!used.has(base)) return base;
    for (let i = 2; i < 100; i += 1) {
      const candidate = `${base.slice(0, Math.max(1, 32 - String(i).length - 1))}-${i}`;
      if (!used.has(candidate)) return candidate;
    }
    return base;
  }
  async function importCell(b = {}) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: import bloccato');
    const tmuxSession = typeof b.tmuxSession === 'string' ? b.tmuxSession.trim() : '';
    if (!tmuxSession || !validTmuxName(tmuxSession)) throw httpError(400, 'tmuxSession non valida');
    const defs = reloadDefs();
    const existing = defs.cells.find((c) => c.tmuxSession === tmuxSession);
    if (existing) return { ok: true, id: existing.id, tmuxSession, idempotent: true };
    const sessions = await refreshSessions();
    if (!sessions.has(tmuxSession)) {
      throw httpError(404, `sessione tmux non trovata: ${tmuxSession}`);
    }
    const engineId = typeof b.engine === 'string' ? b.engine.trim() : '';
    if (!engineId || !findEngine(defs, engineId)) {
      throw httpError(400, `engine non dichiarato: "${engineId || '(manca)'}" — crea prima l'engine in Impostazioni`);
    }
    let id = typeof b.id === 'string' && b.id.trim() ? b.id.trim() : deriveCellId(tmuxSession, defs.cells);
    if (!CELL_ID_RE.test(id)) throw httpError(400, 'id non valido (A-Za-z0-9._- max 32)');
    if (isReservedLiveName(id)) throw httpError(400, 'id riservato: Live indica la Live, non una cella');
    if (defs.cells.some((c) => c.id === id)) throw httpError(409, `id cella già usato: ${id}`);
    const cwd = typeof b.cwd === 'string' && b.cwd.trim() ? b.cwd.trim() : home;
    const cellDef = { id, cwd, engine: engineId, boot: b.boot === true, tmuxSession };
    // Import is a write boundary just like define/edit/restore. Resolve and
    // confine the cwd before mutate so a foreign or missing path is never
    // persisted as a cell that can only fail later at up().
    const [resolvedCell] = resolveCellsOrFail([cellDef], home);
    try {
      await mutate(defs, (d) => { d.cells.push(resolvedCell); });
    } catch (e) {
      if (e && e.fleetCode === 'RUNTIME_DISARMED') throw e;
      throw httpError(400, `import non valido: ${e.message}`);
    }
    return { ok: true, id, tmuxSession, imported: true };
  }

  function vlProfilesDefaultListing() {
    try {
      const info = describeManaged({ client: 'vl', provider: 'native', permissionPolicy: 'standard' }, { ...cfg, home, withVlProfiles: true });
      return info && info.vlProfiles ? info.vlProfiles : { state: 'unavailable', reason: 'elenco dei profili non disponibile su questo nodo', options: [] };
    } catch (_) {
      return { state: 'unavailable', reason: 'elenco dei profili non disponibile su questo nodo', options: [] };
    }
  }

  // Vista editabile ma secret-safe: gli env values restano write-only.
  function definitions() {
    // La fotografia della finestra di TTL (runtime.cachedDefs): una lettura+parse
    // per finestra condivisa con status, non una per chiamata. Le mutazioni
    // dell'interfaccia restano immediate via commitDefs.
    const defs = cachedDefs();
    const { map: credentialMap } = credentialRequirements(defs);
    const managedCatalog = publicCatalog().map((profile) => {
      if (typeof profile.credentialEnv !== 'string') return profile;
      const status = describeCatalogCredential(
        profile.client, profile.provider, profile.credentialProfile, { ...cfg, home },
      );
      const usedBy = credentialMap.get(profile.credentialEnv)?.engines || [];
      return {
        ...profile,
        authConfigured: status?.authConfigured === true,
        credentialSource: status?.credentialSource || 'missing',
        credentialUsedBy: [...usedBy].sort(),
      };
    });
    // realHome una volta per le vista cwdRel/needsRepair (derivate, NON persistite).
    const realHome = resolveCwd(home, home);
    return {
      schemaVersion: defs.schemaVersion,
      // UNICO punto di ordinamento del payload: API, UI e tool MCP leggono
      // tutti da qui. ordinaEngine riordina in lettura: il fleet.json resta
      // com'e', mai riscritto.
      engines: ordinaEngine(defs.engines).map((e) => {
        const out = { ...e, envKeys: Object.keys(e.env || {}).sort() };
        delete out.env;
        // `standard`: calcolato dal client (CLIENT_ORDER), mai persistito nel
        // fleet.json. La UI ci divide i selettori in due gruppi senza
        // duplicare la lista dei client standard.
        out.standard = isStandardClient(engineClient(e));
        // Le etichette escono in minuscolo: vale per le label generate dai
        // client e anche per quelle scritte a mano nel fleet.json, che nel
        // file restano esattamente come le ha scritte l'operatore.
        if (typeof out.label === 'string' && out.label) out.label = out.label.toLowerCase();
        if (e.managed) out.managedInfo = describeManaged(e.managed, {
          ...cfg, home, extraModels: extraModelsFrom(defs), engineId: e.id,
          endpointProbe: cfg.endpointProbe || defaultEndpointProbe,
          withVlProfiles: true,
        });
        return out;
      }),
      cells: defs.cells.map((c) => {
        const out = {
          ...c,
          ...(c.models ? { models: { ...c.models } } : {}),
          ...(c.permissionPolicies ? { permissionPolicies: { ...c.permissionPolicies } } : {}),
          ...(c.commands ? { commands: { ...c.commands } } : {}),
        };
        // Superficie dichiarata (solo vista): una cella LEGACY (niente
        // capabilities, niente profilo) e' la cella di sempre — esce con
        // `legacy: true` e nessun campo capabilities; una cella dichiarata
        // esce con la fusione profilo+override (sostitutivo per chiave) e con
        // le chiavi che il materializzatore NON copre per il suo engine
        // segnate come `unsupported` (motivo leggibile, MAI un errore). Il
        // materializzatore per engine arriva per fasi: qui la dichiarazione
        // onesta di cosa viene davvero materializzato.
        const eff = effectiveCapabilities(c, defs);
        out.legacy = eff.legacy;
        if (!eff.legacy) {
          const client = (defs.engines.find((e) => e.id === c.engine) || {}).managed?.client || null;
          const materializzaMcp = client === 'claude' || client === 'codex' || client === 'codex-vl';
          const materializzaOndemand = client === 'codex' || client === 'codex-vl';
          const nonMaterializzate = {
            mcp: `nessun materializzatore MCP per questo engine in questa fase (client: ${client || 'sconosciuto'})`,
            skills: 'le skill non sono ancora materializzate per cella (fase successiva)',
            ondemand: 'la materializzazione on-demand arriva in una fase successiva',
          };
          const unsupported = Object.keys(eff.declared)
            .filter((key) => !(key === 'mcp' && materializzaMcp) && !(key === 'ondemand' && materializzaOndemand))
            .map((key) => ({ key, reason: nonMaterializzate[key] }));
          // Per codex/codex-vl un nome ondemand che NON e' nella config utente
          // del nodo viene ignorato dal profilo (TOML non scrive tabelle per
          // server sconosciuti): la vista lo dice al punto, invece di farlo
          // scoprire all'operatore quando la capability non risponde.
          if ((client === 'codex' || client === 'codex-vl') && eff.declared.ondemand?.length) {
            try {
              const toml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
              const noti = new Set(codexSurfaceNames(toml).servers);
              for (const nome of eff.declared.ondemand.filter((n) => !noti.has(n))) {
                unsupported.push({ key: 'ondemand', name: nome, reason: `il server on-demand "${nome}" non e' dichiarato nella config utente del nodo: ignorato dal profilo` });
              }
            } catch (_) { /* config utente non leggibile: nessuna nota, non e' un errore di vista */ }
          }
          out.capabilities = { declared: eff.declared, ...(unsupported.length ? { unsupported } : {}) };
        }
        // cwdRel portatile derivato (solo vista): per celle valide (cwd reale
        // sotto home) espone il rel canonico; per celle persistite ma non
        // valide/fuori home espone needsRepair:true. NESSUNA mutazione di
        // fleet.json (la vista non scrive). cwdRel persistito e' sempre
        // ricalcolato dal realpath (autoritativo) cosi' export e UI sono coerenti.
        const realCwd = resolveCwd(c.cwd, home);
        if (realCwd && realHome) {
          const rel = deriveCwdRel(realCwd, realHome);
          if (rel !== null) out.cwdRel = rel; else out.needsRepair = true;
        } else {
          out.needsRepair = true;
        }
        // Suggerimento azionabile ma mai applicato: se il basename della cwd
        // foreign esiste gia' sotto la home target, la UI puo' offrirlo come
        // cwdRel esplicita senza mostrare o reinviare il path sorgente.
        if (out.needsRepair) {
          const suggestion = suggestCwdRel(c.cwd, home);
          if (suggestion) out.cwdSuggestion = suggestion;
        }
        return out;
      }),
      // I modelli dichiarati devono uscire dalla VISTA, non solo stare nel file:
      // la finestra li legge da qui, e senza questa riga l'elenco era sempre
      // vuoto — si poteva dichiarare un modello e non vederlo mai, ne' ritirarlo.
      // I test CRUD non se ne accorgevano perche' leggevano fleet.json diretto.
      ...(Array.isArray(defs.models) && defs.models.length ? { models: defs.models } : {}),
      // I capabilityProfiles dichiarati escono dalla VISTA come dal file: la
      // finestra li legge da qui per vederli e ritirarli, e la API li conferma
      // senza rileggere fleet.json.
      ...(defs.capabilityProfiles && Object.keys(defs.capabilityProfiles).length
        ? { capabilityProfiles: defs.capabilityProfiles }
        : {}),
      managedCatalog,
      // Profili del nodo per un engine `vl.native` NUOVO (senza binario, catalogo
      // o profilo fisso dichiarati): e' l'unico caso in cui l'elenco non puo'
      // venire da un engine gia' salvato. E' dello stesso nodo che serve le
      // definizioni, col suo binario (executor-local), e viaggia sulla stessa
      // via federata di `definitions`. Un form che dichiara binario, catalogo o
      // profilo fisso NON lo riusa: appartiene a un altro binario o catalogo.
      vlProfilesDefault: vlProfilesDefaultListing(),
      // I NOMI dei server MCP disponibili, per la finestra che sceglie quali
      // strumenti dare a una cella. Solo nomi: le definizioni non escono di qui,
      // e non devono — alcune portano credenziali nel proprio `env`.
      mcpServers: [...knownMcpServerNames(home)].sort(),
      managedConfig: {
        providerSecretsPath: cfg.providerSecretsPath || path.join(home, '.nexuscrew', 'providers.env'),
        providerShellPath: cfg.providerShellPath || path.join(home, '.config', 'ai-shell', 'providers.zsh'),
        providerKeysPath: cfg.providerKeysPath || path.join(home, '.config', 'keys', 'ai.env'),
        providerSecurePath: cfg.providerSecurePath || path.join(home, '.config', 'secure', '.env'),
        localCredentialStore: true,
      },
    };
  }

  function credentialRequirements(existingDefs) {
    const defs = existingDefs || cachedDefs(); const map = new Map();
    // extraModels si calcola UNA volta per la fotografia: rileggerlo per ogni
    // engine moltiplicava le letture del file per il numero di motori.
    const extraModels = extraModelsFrom(defs);
    for (const engine of defs.engines) {
      if (!engine.managed) continue;
      const info = describeManaged(engine.managed, { ...cfg, home, extraModels });
      const envKey = info.auth;
      if (!validEnvKey(envKey) || envKey === 'login' || envKey === 'none') continue;
      const current = map.get(envKey) || {
        envKey, configured: false, source: 'missing', engines: [], activeCells: [],
      };
      current.configured ||= info.authConfigured === true;
      if (info.credentialSource && info.credentialSource !== 'missing') current.source = info.credentialSource;
      current.engines.push(engine.id);
      map.set(envKey, current);
    }
    return { defs, map };
  }

  async function credentialStatus() {
    const { defs, map } = credentialRequirements();
    const sessions = await refreshSessions();
    for (const entry of map.values()) {
      entry.engines.sort();
      entry.activeCells = defs.cells
        .filter((cell) => entry.engines.includes(cell.engine) && sessions.has(cell.tmuxSession))
        .map((cell) => cell.id).sort();
    }
    return { credentials: [...map.values()].sort((a, b) => a.envKey.localeCompare(b.envKey)) };
  }

  async function setLocalCredential(envKey, value) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: credential write blocked');
    const { map } = credentialRequirements();
    if (!map.has(envKey)) throw httpError(400, 'credential key is not required by a configured engine');
    return await runTrackedMutation(async () => {
      try { setCredential({ ...cfg, home }, envKey, value, home); }
      catch (error) { throw httpError(400, error.message); }
      return credentialStatus();
    });
  }

  async function removeLocalCredential(envKey) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: credential removal blocked');
    const { map } = credentialRequirements();
    if (!map.has(envKey)) throw httpError(400, 'credential key is not required by a configured engine');
    return await runTrackedMutation(async () => {
      try { removeCredential({ ...cfg, home }, envKey, home); }
      catch (error) { throw httpError(400, error.message); }
      return credentialStatus();
    });
  }

  // schema() — field descriptor for the schema-driven UI editor.
  function schema() {
    return {
      schemaVersion: 1,
      caps: CAPS,
      engine: {
        kind: { type: 'enum', values: ['managed', 'custom'], default: 'managed' },
        id: { type: 'string', required: true, pattern: '^[a-z0-9._-]{1,32}$', max: 32 },
        label: { type: 'string', required: false, max: CAPS.MAX_LABEL_LEN, default: '<id>' },
        rc: { type: 'boolean', required: false, default: false },
        managed: {
          type: 'object', requiredFor: 'managed',
          // Enum allineato a CLIENT_ORDER (standard prima, nell'ordine voluto)
          // e poi i client noti fuori lista, in ordine stabile.
          client: { type: 'enum', values: [...CLIENT_ORDER, ...Object.keys(CLIENT_LABELS).filter((c) => !CLIENT_ORDER.includes(c))] },
          provider: { type: 'catalog', source: 'managedCatalog' },
          credentialProfile: { type: 'string', required: false, max: 32 },
          model: { type: 'string', required: false, max: CAPS.MAX_MODEL_VAL_LEN },
          permissionPolicy: { type: 'enum', values: ['standard', 'unsafe'], default: 'standard' },
          displayName: { type: 'string', requiredFor: 'provider=custom', max: CAPS.MAX_LABEL_LEN },
          protocol: { type: 'catalog', source: 'managedCatalog.protocol' },
          baseUrl: { type: 'string', requiredFor: 'provider=custom', max: CAPS.MAX_COMMAND_LEN },
          envKey: { type: 'string', requiredFor: 'provider=custom', pattern: '^[A-Za-z_][A-Za-z0-9_]{0,63}$' },
          providerId: { type: 'string', requiredFor: 'provider=custom', pattern: '^[a-z][a-z0-9_-]{0,31}$' },
          // Campi vl (client vl): percorsi assoluti sul nodo esecutore, profilo
          // del catalogo dichiarato, livello effort dichiarato per il modello.
          // La validazione semantica (esistenza, eseguibile, profilo nel
          // catalogo, effort nei livelli dichiarati) vive in normalizeManagedSpec
          // e ai gate di lancio: lo schema dice la FORMA, non la verita' del nodo.
          vlBinary: { type: 'string', required: false, absolute: true, max: 4096 },
          vlConfigFile: { type: 'string', required: false, absolute: true, max: 4096 },
          vlProfile: { type: 'string', required: false, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' },
          effort: { type: 'string', required: false, pattern: '^[a-z0-9][a-z0-9-]{0,15}$' },
        },
        command: { type: 'string', requiredFor: 'custom', max: CAPS.MAX_COMMAND_LEN, absolute: true },
        args: { type: 'array', of: 'string', required: false, max: CAPS.MAX_ARGS, itemMax: CAPS.MAX_ARG_LEN },
        env: {
          type: 'object', required: false, maxKeys: CAPS.MAX_ENV_KEYS,
          keyPattern: '^[A-Za-z_][A-Za-z0-9_]*$', keyMax: CAPS.MAX_ENV_KEY_LEN,
          valueMax: CAPS.MAX_ENV_VAL_LEN,
          denylist: ['PATH', 'SHELL', 'HOME', 'NODE_OPTIONS', 'LD_*', 'DYLD_*', 'NPM_CONFIG_*'],
        },
        model: {
          type: 'object', required: false,
          fields: {
            flag: { type: 'string', required: true, singleArgv: true, max: CAPS.MAX_MODEL_FLAG_LEN },
            value: { type: 'string', required: false, default: '', max: CAPS.MAX_MODEL_VAL_LEN },
          },
        },
        promptMode: { type: 'enum', required: true, values: ['flag', 'send-keys'] },
        promptFlag: { type: 'string', requiredIf: 'promptMode=flag', singleArgv: true, max: CAPS.MAX_PROMPTFLAG_LEN },
        // Opt-in submit (solo custom send-keys): 'enter' = un solo Enter dopo
        // il bracketed paste. Assente = paste senza Invio (storico). Il campo
        // con promptMode 'flag' o valori fuori enum e' rifiutato dal parser
        // (definitions.js parseEngine), non normalizzato in silenzio.
        submit: { type: 'enum', required: false, values: ['enter'] },
        // Policy di reinvio (solo custom send-keys, mai con submit): false =
        // nessun reinvio del prompt ai restart e consegna gen0 al supervisore
        // (paste senza Enter). Assente = comportamento storico. Tipi non
        // booleani rifiutati dal parser, non normalizzati in silenzio.
        restartReprompt: { type: 'boolean', required: false },
        // Capacita newSessionEnv (solo engine custom con command): opt-in
        // per il passaggio di NEXUSCREW_VL_NEW=1 via ambiente a gen0.
        newSessionEnv: { type: 'boolean', required: false },
      },
      // Modello dichiarato: estende il catalogo interno per UN profilo. Vive
      // nello schema perche' `define-model` e' federato — un client che
      // amministra un nodo remoto ricava di qui la forma da compilare, invece
      // di indovinarla e scoprire il vincolo da un rifiuto.
      model: {
        id: { type: 'string', required: true, max: CAPS.MAX_MODEL_VAL_LEN, noControlChars: true },
        engine: { type: 'catalog', required: true, source: 'managedCatalog', max: 64 },
        label: { type: 'string', required: false, max: 64 },
        // Fuori da questa scala e' quasi sempre un errore di battitura, e
        // arriverebbe al client come comportamento inspiegabile.
        contextWindow: { type: 'integer', required: false, min: 1024, max: 100000000 },
        maxTokens: { type: 'integer', required: false, min: 1024, max: 100000000 },
        tools: { type: 'boolean', required: false },
        vision: { type: 'boolean', required: false },
        reasoning: { type: 'boolean', required: false },
      },
      cell: {
        id: { type: 'string', required: true, pattern: '^[A-Za-z0-9._-]{1,32}$', max: 32 },
        cwd: { type: 'string', required: true, max: CAPS.MAX_CWD_LEN, underHome: true },
        cwdRel: { type: 'string', required: false, max: CAPS.MAX_CWD_LEN, portable: true, default: '' },
        engine: { type: 'string', required: true, ref: 'engine.id' },
        boot: { type: 'boolean', required: false, default: false },
        model: { type: 'string', required: false, max: CAPS.MAX_MODEL_VAL_LEN },
        models: { type: 'object', required: false, keyRef: 'engine.id', valueMax: CAPS.MAX_MODEL_VAL_LEN },
        permissionPolicies: { type: 'object', required: false, keyRef: 'engine.id', valueEnum: ['standard', 'unsafe'] },
        commands: { type: 'object', required: false, keyRef: 'engine.id', valueMax: CAPS.MAX_CELL_COMMAND_LEN, managedClient: 'shell' },
        prompt: { type: 'string', required: false, max: CAPS.MAX_PROMPT_LEN },
        // Quali strumenti MCP ha la cella, per NOME. Assente = tutti (come
        // sempre); `[]` = nessuno. Solo nomi: le definizioni restano dove sono.
        mcp: { type: 'array', of: 'string', required: false, max: 64, itemPattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
        // Nome leggibile, distinto dall'id: quest'ultimo resta la chiave di
        // indirizzamento e l'unica origine della sessione tmux.
        label: { type: 'string', required: false, max: CAPS.MAX_LABEL_LEN },
        // Superficie operativa dichiarata della cella. Assenti entrambi = cella
        // legacy (comportamento di sempre). Il profilo alimenta le chiavi che
        // la cella non copre; l'override della cella sostituisce PER CHIAVE.
        capabilities: {
          type: 'object', required: false,
          mcp: { type: 'array', of: 'string', required: false, max: 64, itemPattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
          skills: { type: 'array', of: 'string', required: false, max: 64, itemPattern: '^[a-z0-9][a-z0-9._-]{0,63}$' },
          ondemand: { type: 'array', of: 'string', required: false, max: 64, itemPattern: '^[a-z0-9][a-z0-9._-]{0,63}$' },
        },
        capabilityProfile: { type: 'string', required: false, ref: 'capabilityProfiles.id', max: 32 },
      },
      // Profili di ruolo condivisi del documento (top-level, accanto a
      // engines/cells): stessa forma del set di cella, referenziabili per nome.
      capabilityProfiles: {
        type: 'object', required: false, maxKeys: 32,
        keyPattern: '^[A-Za-z0-9._-]{1,32}$',
        valueShape: {
          mcp: { type: 'array', of: 'string', required: false, max: 64, itemPattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
          skills: { type: 'array', of: 'string', required: false, max: 64, itemPattern: '^[a-z0-9][a-z0-9._-]{0,63}$' },
          ondemand: { type: 'array', of: 'string', required: false, max: 64, itemPattern: '^[a-z0-9][a-z0-9._-]{0,63}$' },
        },
      },
    };
  }

  function capabilities() {
    return ['status', 'up', 'down', 'restart', 'engine', 'boot', 'define', 'edit', 'remove', 'import', 'restore', 'schema', 'definitions', 'credentials', 'model-test', 'model-discovery', 'edit-model'];
  }

  // Un engine del documento con un `baseUrl` dichiarato a mano: indirizzo e
  // credenziale risolti per la prova, e niente altro. Il valore della chiave NON
  // entra nel ritorno di testModel ne' in un log.
  function customEndpointFor(engineId) {
    const defsNow = (typeof reloadDefs === 'function' ? reloadDefs() : defs) || defs;
    const eng = findEngine(defsNow, engineId);
    if (!eng || !eng.managed || !eng.managed.baseUrl) return null;
    const spec = normalizeManagedSpec(eng.managed, {
      extraModels: extraModelsFrom(defsNow), engineId: eng.id,
    });
    if (!spec) return null;
    const prof = profileFor(spec.client, spec.provider, spec.credentialProfile || '');
    let credential = '';
    try {
      credential = (resolveProfileCredential(prof, {
        client: prof.client, provider: prof.provider,
        ...(spec.credentialProfile ? { credentialProfile: spec.credentialProfile } : {}),
      }, cfg, home) || {}).value || '';
    } catch (_) { credential = ''; }
    return { endpoint: spec.baseUrl || '', credential };
  }

  // «questo modello funziona con questa credenziale?», chiesto all'API invece
  // che scoperto quando la cella non parte. Vive qui e non nelle route perche'
  // la credenziale si risolve dove gia' si risolve per l'avvio: la chiave non
  // attraversa il router e non compare in nessuna risposta.
  async function testModel(engineId, model, opts = {}) {
    const id = String(engineId || '');
    const profile = CATALOG.find((p) => p.id === id);
    const wanted = typeof model === 'string' ? model.trim() : '';
    if (!wanted || wanted.length > 128 || /[\x00-\x1f\x7f]/.test(wanted)) {
      const e = new Error('modello non valido'); e.status = 400; throw e;
    }
    if (!profile) {
      // Un engine DICHIARATO con un endpoint proprio non sta nel catalogo
      // pubblico: rispondere 404 significava «non provabile» proprio dove la
      // prova serve di piu' — un router interno che nessuno sorveglia. Si prova
      // sul suo indirizzo, con le credenziali gia' risolte per quell'engine.
      const custom = customEndpointFor(id);
      if (!custom) {
        const e = new Error(`profilo sconosciuto "${engineId}"`); e.status = 404; throw e;
      }
      const out = await probeCustomEndpoint({
        endpoint: custom.endpoint, credential: custom.credential, model: wanted,
        fetchImpl: opts.fetchImpl,
      });
      return { engine: id, model: wanted, ...out };
    }
    const spec = {
      client: profile.client,
      provider: profile.provider,
      ...(profile.credentialProfile ? { credentialProfile: profile.credentialProfile } : {}),
    };
    let value = '';
    try { value = (resolveProfileCredential(profile, spec, cfg, home) || {}).value || ''; } catch (_) { value = ''; }
    const out = await probeModel({
      profile, credential: value, model: wanted, fetchImpl: opts.fetchImpl,
    });
    // Si riporta anche COSA si e' provato, perche' un esito senza il suo
    // soggetto e' inservibile in una schermata con piu' modelli.
    return { engine: profile.id, model: wanted, ...out };
  }

  // Model discovery for the engine editor: the «you can use these» list with
  // per-field provenance (user > api > public catalog > backup). The engine's
  // endpoint and credential are resolved on the SAME road the launcher and
  // testModel use, live in memory only, and never enter the response: the
  // return shape is curated field by field below and the discovery module's
  // errors are fixed strings by construction (no key, no URL, ever).
  const engineModelDiscovery = createModelDiscovery();
  function backupModelsFor(profile) {
    if (!profile) return [];
    // ollama-cloud carries real measured descriptors: context window and
    // capabilities from the wired catalog, not bare ids.
    if (profile.provider === 'ollama-cloud') {
      return ollamaCloudCatalogModels().map((m) => ({
        id: m.id,
        ...(Number.isFinite(m.contextWindow) ? { contextWindow: m.contextWindow } : {}),
        ...(Array.isArray(m.input) && m.input.includes('image') ? { vision: true } : {}),
        ...(m.reasoning === true ? { reasoning: true } : {}),
      }));
    }
    return (Array.isArray(profile.models) ? profile.models : [])
      .filter((id) => typeof id === 'string' && id).map((id) => ({ id }));
  }
  // Internal-catalog PROPOSALS for the missing-data dialog (lot 3b): what the
  // wired database knows about a model id, for fields the discovery layers
  // could NOT fill. These are PROPOSALS only — they never join the merge, so
  // precedence and discovery stay untouched; the dialog shows them pre-filled
  // and whatever the operator confirms becomes a user value in fleet.json.
  // Lookup mirrors the wired ollama rule: exact key first, then the base name
  // without the ':tag' suffix ('deepseek-v4-flash:0731' -> 'deepseek-v4-flash').
  function internalModelIndex(profile) {
    const index = new Map();
    const add = (id, values) => {
      if (!id || !values) return;
      const known = index.get(id) || {};
      for (const field of ['contextWindow', 'maxTokens']) {
        if (values[field] !== undefined) known[field] = values[field];
      }
      if (Object.keys(known).length) index.set(id, known);
    };
    if (profile?.provider === 'ollama-cloud') {
      for (const m of ollamaCloudCatalogModels()) add(m.id, { contextWindow: m.contextWindow });
    }
    if (profile?.provider === 'alibaba-token-plan') {
      // ALIBABA_PI_MODELS carries the full descriptors (context, output) of
      // the wired database; the profile's own `models` list is bare ids.
      for (const m of ALIBABA_PI_MODELS) add(m.id, { contextWindow: m.contextWindow, maxTokens: m.maxTokens });
    }
    return index;
  }
  function internalValueFor(index, id) {
    if (!index.size || typeof id !== 'string') return null;
    if (index.has(id)) return index.get(id);
    const base = id.replace(/:[^:/]+$/, '');
    return base !== id && index.has(base) ? index.get(base) : null;
  }
  // Curated authentication diagnosis of the LISTING attempt. The route sees
  // only this block: the credential state, the env NAME (already public in
  // the editor), whether an attempt happened, whether it carried the
  // credential, and a fixed cause. Never the key value, its provenance, the
  // endpoint, or any transport exception text. Config (state) and transport
  // (attempt) stay separate: a present key is not a sent key, and a cached
  // answer is neither. A fresh cache makes no claim at all about the key
  // (attempted=false, no cause), and a SUCCESS never claims the endpoint does
  // not need a key — it only says the listing came back without one.
  function modelListingAuthDiagnosis(plan, result) {
    const credentialState = plan && ['none', 'configured', 'missing', 'unavailable'].includes(plan.credentialState)
      ? plan.credentialState : 'none';
    const envKey = typeof plan?.envKey === 'string' && plan.envKey ? plan.envKey : '';
    const attempt = result && result.attempt && typeof result.attempt === 'object' ? result.attempt : null;
    const attempted = !!attempt;
    const credentialSent = !!(attempt && attempt.credentialSent === true);
    let cause = '';
    if (attempt) {
      if (result.status === 'api') {
        // Success: the only outcome worth a line is the anonymous one, stated
        // as a fact about THIS listing, never about the endpoint in general.
        if (!credentialSent) cause = 'anonymous-success';
      } else if (attempt.category === 'network' || attempt.category === 'timeout') {
        cause = 'endpoint-unreachable';
      } else if (attempt.category === 'invalid-response') {
        cause = 'invalid-response';
      } else if (attempt.category === 'http') {
        const status = Number.isSafeInteger(attempt.status) ? attempt.status : 0;
        if (status === 403) cause = 'access-denied'; // with OR without the key: permissions or policy
        else if (status === 401) {
          if (credentialSent) cause = 'key-rejected';
          else if (credentialState === 'unavailable') cause = 'credential-unavailable';
          else cause = 'missing-key';
        } else cause = 'provider-error';
      }
    }
    return {
      credentialState,
      ...(envKey ? { envKey } : {}),
      attempted,
      credentialSent,
      ...(cause ? { cause } : {}),
    };
  }
  // Backup proposals for fields no layer could fill: the missing-data dialog
  // offers what the internal catalog knows, and the operator's confirmation
  // is what turns a proposal into a user value.
  function withBackupDefaults(records, profile) {
    const internalIndex = internalModelIndex(profile);
    return (Array.isArray(records) ? records : []).map((m) => {
      const backupValues = {};
      for (const field of ['contextWindow', 'maxTokens']) {
        if (m[field] === undefined) {
          const known = internalValueFor(internalIndex, m.id);
          if (known && known[field] !== undefined) backupValues[field] = known[field];
        }
      }
      return Object.keys(backupValues).length ? { ...m, backupValues } : m;
    });
  }

  async function discoverEngineModels(engineId, opts = {}) {
    const id = String(engineId || '');
    if (!id || id.length > 64 || !/^[A-Za-z0-9._-]+$/.test(id)) {
      const e = new Error('engine non valido'); e.status = 400; throw e;
    }
    const defs = reloadDefs();
    const declared = findEngine(defs, id);
    let profile = null;
    let spec = null;
    if (declared && declared.managed) {
      spec = normalizeManagedSpec(declared.managed, { extraModels: extraModelsFrom(defs), engineId: declared.id });
      profile = spec ? profileFor(spec.client, spec.provider, spec.credentialProfile || '') : null;
    }
    if (!profile) {
      // Not declared (or not resolvable): the catalog profile alone still
      // knows client, provider, endpoint and credential key.
      profile = CATALOG.find((p) => p.id === id) || null;
      spec = profile ? { client: profile.client, provider: profile.provider, ...(profile.credentialProfile ? { credentialProfile: profile.credentialProfile } : {}) } : null;
    }
    if (!profile) { const e = new Error(`engine sconosciuto: ${id}`); e.status = 404; throw e; }
    // User layer: models declared in fleet.json for this engine (or its
    // profile) — the values the operator chose, always on top and never
    // rewritten by discovery. Built BEFORE the plan: an engine without a
    // listing still has ids worth enriching.
    const extraModels = extraModelsFrom(defs);
    const userModels = [];
    const seenUser = new Set();
    for (const key of (id !== profile.id ? [id, profile.id] : [id])) {
      for (const m of declaredModelsFor(extraModels, key)) {
        if (seenUser.has(m.id)) continue;
        seenUser.add(m.id);
        userModels.push({
          id: m.id,
          ...(Number.isFinite(m.contextWindow) ? { contextWindow: m.contextWindow } : {}),
          ...(Number.isFinite(m.maxTokens) ? { maxTokens: m.maxTokens } : {}),
          // definitions.js parses the three flags as typed booleans: `false`
          // is an explicit operator answer, not an absence. Keep it exactly
          // like that, or a provider's `true` would override the user layer
          // here (the merge itself already handles booleans correctly).
          ...(typeof m.tools === 'boolean' ? { tools: m.tools } : {}),
          ...(typeof m.vision === 'boolean' ? { vision: m.vision } : {}),
          ...(typeof m.reasoning === 'boolean' ? { reasoning: m.reasoning } : {}),
        });
      }
    }
    const backupModels = backupModelsFor(profile);
    const wanted = [...new Set([...userModels, ...backupModels].map((m) => m.id))].slice(0, 32);
    // The plan is the HTTP listing, when the profile has one. When it does
    // not, the same composition still runs with the API layer explicitly
    // unavailable: known ids are enriched from the public snapshot, with no
    // invented collector, request or auth attempt.
    const plan = engineModelDiscoveryPlan(profile, spec, cfg, home, id);
    // The active model is configuration the operator already chose. It counts
    // as a known id only when it is the ONLY one: with a declared model or a
    // profile backup the proposal already has its ids, and adding it would
    // duplicate a row or change the order.
    const activeModel = spec && typeof spec.model === 'string' ? spec.model.trim() : '';
    const knownIds = !userModels.length && !backupModels.length && activeModel ? [activeModel] : [];
    const result = await engineModelDiscovery.discoverEngine({
      ...(plan || {}),
      engine: id,
      home,
      userModels, backupModels,
      knownIds,
      ...(wanted.length ? { detailIds: wanted } : {}),
      publicCatalog: {
        provider: profile.provider,
        ...(plan && plan.baseUrl ? { baseUrl: plan.baseUrl } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      },
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.refresh === true ? { noCache: true } : {}),
      ...(plan ? {} : { apiAvailable: false }),
    });
    // Curated response: `plan` (baseUrl, apiKey) stays out; apiModels is
    // already merged (with provenance) into `models`. `backupValues` rides
    // along only for fields NO layer could fill.
    const models = withBackupDefaults(result.models, profile);
    if (!plan) {
      const cred = modelListingCredential(profile, spec, cfg, home);
      return {
        engine: id,
        supported: false,
        source: 'unsupported',
        status: result.status,
        stale: false,
        error: '',
        auth: {
          credentialState: cred.credentialState,
          ...(cred.envKey ? { envKey: cred.envKey } : {}),
          attempted: false,
          credentialSent: false,
        },
        ...(result.publicCatalog ? { publicCatalog: result.publicCatalog } : {}),
        models,
        cap: DISCOVERY_PROPOSAL_CAP,
      };
    }
    return {
      engine: id,
      supported: true,
      source: result.source,
      status: result.status,
      stale: result.stale === true,
      error: result.error || '',
      auth: modelListingAuthDiagnosis(plan, result),
      ...(result.fetchedAt ? { fetchedAt: result.fetchedAt } : {}),
      ...(result.publicCatalog ? { publicCatalog: result.publicCatalog } : {}),
      models,
      cap: DISCOVERY_PROPOSAL_CAP,
    };
  }

  function waitMutationsIdle(deadlineMono) {
    const hasDeadline = typeof deadlineMono === 'number' && Number.isFinite(deadlineMono);
    if (inFlightMutations.size === 0) {
      return Promise.resolve({
        idle: true,
        timedOut: false,
        budgetExhausted: hasDeadline && nowMono() >= deadlineMono,
        remaining: 0,
      });
    }
    const remMs = hasDeadline ? Math.max(0, deadlineMono - nowMono()) : Infinity;
    if (hasDeadline && remMs <= 0) {
      return Promise.resolve({
        idle: false, timedOut: false, budgetExhausted: true, remaining: inFlightMutations.size,
      });
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (timedOut) => {
        if (settled) return;
        settled = true;
        inFlightMutWaiters.delete(onWake);
        if (timer !== null) {
          clearTimer(timer);
          timer = null;
        }
        const expired = Boolean(timedOut) || (hasDeadline && nowMono() >= deadlineMono);
        resolve({
          idle: inFlightMutations.size === 0,
          timedOut: expired,
          budgetExhausted: expired,
          remaining: inFlightMutations.size,
        });
      };
      const onWake = () => finish(false);
      inFlightMutWaiters.add(onWake);
      if (hasDeadline) {
        timer = setTimer(() => finish(true), remMs);
      }
    });
  }

  function raceWithDeadline(promise, deadlineMono) {
    const p = Promise.resolve().then(() => promise);
    p.catch(() => {});
    const hasDeadline = typeof deadlineMono === 'number' && Number.isFinite(deadlineMono);
    if (!hasDeadline) {
      return p.then(
        () => ({ done: true, resolved: true, timedOut: false, budgetExhausted: false }),
        () => ({ done: false, resolved: false, timedOut: false, budgetExhausted: false }),
      );
    }
    const remMs = Math.max(0, deadlineMono - nowMono());
    if (remMs <= 0) {
      return Promise.resolve({ done: false, resolved: false, timedOut: false, budgetExhausted: true });
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = (outcome) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimer(timer);
          timer = null;
        }
        resolve(outcome);
      };
      p.then(
        () => {
          const expired = nowMono() >= deadlineMono;
          done({ done: !expired, resolved: true, timedOut: expired, budgetExhausted: expired });
        },
        () => {
          const expired = nowMono() >= deadlineMono;
          done({ done: false, resolved: false, timedOut: expired, budgetExhausted: expired });
        },
      );
      timer = setTimer(() => done({ done: false, resolved: false, timedOut: true, budgetExhausted: true }), remMs);
    });
  }

  function close(opts = {}) {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      const start = nowMono();
      const rawBudgetMs = Number.isFinite(opts.budgetMs) && opts.budgetMs >= 0
        ? opts.budgetMs
        : 1500;
      const deadlineMono = typeof opts.deadlineMono === 'number' && Number.isFinite(opts.deadlineMono)
        ? opts.deadlineMono
        : (start + rawBudgetMs);
      const budgetMs = Math.max(0, Math.round(deadlineMono - start));

      // Disarma il runtime e le mutazioni in modo sincrono PRIMA di ogni attesa.
      disarm();
      const disarmedBeforeWait = isDisarmed();

      // Attende la quiescenza delle operazioni in volo e delle mutazioni entro la
      // sola deadline condivisa del caller.
      const [rtWait, mutWait] = await Promise.all([
        rt.waitIdle(deadlineMono),
        waitMutationsIdle(deadlineMono),
      ]);

      // Avvia la chiusura di broker (sotto la stessa deadline condivisa) e lease.
      let brokerClosed = false;
      let brokerWait = { done: true, resolved: true, timedOut: false, budgetExhausted: false };
      try {
        brokerWait = await raceWithDeadline(launchBroker.close(), deadlineMono);
        brokerClosed = brokerWait.resolved === true || brokerWait.done === true;
      } catch (_) {
        brokerClosed = false;
      }
      let leaseClosed = true;
      let leaseWait = { done: true, resolved: true, timedOut: false, budgetExhausted: false };
      if (leaseManager) {
        try {
          const isAttestedLeaseSummary = (summary) => Boolean(
            summary
            && typeof summary === 'object'
            && summary.closed === true
            && summary.quiescent === true
            && Number.isSafeInteger(summary.pendingOpens) && summary.pendingOpens === 0
            && Number.isSafeInteger(summary.unresolvedOpens) && summary.unresolvedOpens === 0
            && Number.isSafeInteger(summary.closeFailures) && summary.closeFailures === 0
            && Number.isSafeInteger(summary.pendingServers) && summary.pendingServers === 0
            && Number.isSafeInteger(summary.pendingSockets) && summary.pendingSockets === 0
          );
          const leaseSummary = leaseManager.close();
          if (isAttestedLeaseSummary(leaseSummary)) {
            leaseClosed = true;
          } else if (
            leaseSummary
            && typeof leaseSummary === 'object'
            && leaseSummary.closed === true
            && leaseSummary.quiescent === false
            && typeof leaseManager.whenClosed === 'function'
          ) {
            let settledSummary;
            let hasSettledValue = false;
            const whenClosedRaw = leaseManager.whenClosed();
            if (!whenClosedRaw || typeof whenClosedRaw.then !== 'function') {
              leaseClosed = false;
            } else {
              const capturedCloseP = whenClosedRaw.then((val) => {
                settledSummary = val;
                hasSettledValue = true;
                return val;
              });
              capturedCloseP.catch(() => {});
              leaseWait = await raceWithDeadline(capturedCloseP, deadlineMono);
              const expiredAfterRace = Number.isFinite(deadlineMono) && nowMono() >= deadlineMono;
              const waitOk = Boolean(
                leaseWait
                && leaseWait.done === true
                && leaseWait.resolved === true
                && !leaseWait.timedOut
                && !leaseWait.budgetExhausted
                && !expiredAfterRace
                && hasSettledValue
              );
              leaseClosed = waitOk && isAttestedLeaseSummary(settledSummary);
            }
          } else {
            leaseClosed = false;
          }
        } catch (_) {
          leaseClosed = false;
        }
      }

      // Chiude i canali di controllo del runtime e rilascia il writer lock SOLO
      // se non restano operazioni in volo (altrimenti il rilascio resta differito).
      try { rt.shutdown(); } catch (_) { /* best-effort */ }

      // Attende UNA sola volta i consumatori di claim attestati sotto la stessa
      // deadline condivisa (con tetto per-fase MAX_CLAIM_DRAIN_MS).
      const claimWait = rt.claimTracker && typeof rt.claimTracker.waitIdle === 'function'
        ? await rt.claimTracker.waitIdle(deadlineMono, MAX_CLAIM_DRAIN_MS)
        : {
          idle: true, timedOut: false, drainExpired: false,
          activeCount: 0, attestedActive: 0, unattestedCount: 0, code: null,
        };

      const finalNow = nowMono();
      const finalDeadlineExpired = Number.isFinite(deadlineMono) && finalNow >= deadlineMono;
      const timedOut = Boolean(rtWait.timedOut || mutWait.timedOut || brokerWait.timedOut || leaseWait.timedOut || claimWait.timedOut);
      const budgetExhausted = Boolean(
        rtWait.budgetExhausted
        || mutWait.budgetExhausted
        || brokerWait.budgetExhausted
        || leaseWait.budgetExhausted
        || claimWait.code === 'CLAIM_BUDGET_EXHAUSTED'
        || finalDeadlineExpired
      );
      if ((timedOut || budgetExhausted) && rt.claimTracker && typeof rt.claimTracker.markDrainExpired === 'function') {
        rt.claimTracker.markDrainExpired();
      }

      const rState = typeof rt.shutdownState === 'function'
        ? rt.shutdownState()
        : { inFlightOps: 0, writerLockHeld: false, writerLockReleased: false, claims: claimWait };

      const elapsedMs = Math.max(0, Math.round(finalNow - start));
      const activeRuntimeOpsRemaining = rState.inFlightOps;
      const activeMutationsRemaining = inFlightMutations.size;
      const activeOpsRemaining = activeRuntimeOpsRemaining + activeMutationsRemaining;
      const writerLockHeld = Boolean(rState.writerLockHeld);
      const writerLockReleaseAttempted = Boolean(rState.writerLockReleaseAttempted);
      const writerLockReleased = Boolean(rState.writerLockReleased);
      const writerLockReleaseFailed = Boolean(rState.writerLockReleaseFailed);
      const writerLockReleaseOutcome = typeof rState.writerLockReleaseOutcome === 'string'
        ? rState.writerLockReleaseOutcome : null;

      const codes = [];
      if (rtWait.timedOut || rtWait.budgetExhausted || activeRuntimeOpsRemaining > 0) codes.push('OPS_DRAIN_TIMEOUT');
      if (mutWait.timedOut || mutWait.budgetExhausted || activeMutationsRemaining > 0) codes.push('MUTATIONS_DRAIN_TIMEOUT');
      if (!brokerClosed || brokerWait.timedOut || brokerWait.budgetExhausted) codes.push('BROKER_CLOSE_TIMEOUT');
      if (!leaseClosed) codes.push('LEASE_CLOSE_ERROR');
      if (writerLockHeld) codes.push('WRITER_LOCK_HELD');
      if (writerLockReleaseFailed) codes.push('WRITER_LOCK_RELEASE_FAILED');
      if (claimWait.code) codes.push(claimWait.code);
      if (finalDeadlineExpired && codes.length === 0) codes.push('SHUTDOWN_BUDGET_EXHAUSTED');

      const claims = {
        ...(rState.claims && typeof rState.claims === 'object' ? rState.claims : {}),
        idle: claimWait.idle,
        timedOut: claimWait.timedOut,
        activeCount: claimWait.activeCount,
        attestedActive: claimWait.attestedActive,
        unattestedCount: claimWait.unattestedCount,
        code: claimWait.code,
      };

      const quiescent = activeOpsRemaining === 0
        && !writerLockHeld
        && !writerLockReleaseFailed
        && brokerClosed
        && leaseClosed
        && !timedOut
        && !budgetExhausted
        && !finalDeadlineExpired
        && claims.idle === true
        && claims.timedOut !== true
        && claims.drainExpired !== true;

      const outcome = {
        ok: true,
        status: quiescent ? 'completed' : 'completed_with_residues',
        quiescent,
        disarmed: isDisarmed(),
        disarmedBeforeWait,
        elapsedMs,
        budgetMs,
        timedOut,
        budgetExhausted,
        activeOpsRemaining,
        activeRuntimeOpsRemaining,
        activeMutationsRemaining,
        writerLockHeld,
        writerLockReleaseAttempted,
        writerLockReleased,
        writerLockReleaseFailed,
        writerLockReleaseOutcome,
        brokerClosed,
        leaseClosed,
        canCleanupOwnedResources: quiescent && claims.drainExpired !== true,
        claims,
        codes,
      };
      // Census retirement of this Fleet's producer: the only retirement
      // point, inside the close block that owns the token, before the
      // outcome is delivered. The census itself re-reads the live
      // runtime/tracker state and demands a strictly green raw outcome; a
      // failed retirement leaves the producer censused, which keeps the
      // process-wide proof conservative (a live or unknown producer means
      // zero cleanup).
      if (rt && rt.censusToken !== null && rt.censusToken !== undefined) {
        vlNodeCensus.retireProducer(rt.censusToken, outcome);
      }
      return outcome;
    })();
    return closePromise;
  }

  // --- Sessione nuova esplicita (contratto vl) ------------------------------
  // Azione SEPARATA dal ciclo di lancio: crea la richiesta persistente che il
  // prossimo up() della cella consumera' UNA volta (rename atomico, poi --new
  // alla sola generazione 0). Mai un flag dell'engine, mai un avvio implicito:
  // l'operatore chiede, il ciclo di lancio applica e consuma. Autorizzata sul
  // nodo owner perche' il marcatore e lo spawn sono dello stesso nodo.
  async function vlNewSession(cellId) {
    assertArmed();
    if (readonly()) throw httpError(403, 'READONLY: vl-new-session bloccato');
    const id = String(cellId || '');
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(id) || id === '.' || id === '..') {
      throw httpError(400, 'id cell non valido');
    }
    const defs = reloadDefs();
    const cell = findCell(defs, id);
    if (!cell) throw httpError(400, `cella sconosciuta: ${id}`);
    const engine = findEngine(defs, cell.engine);
    if (!isVlNewSessionSupported(engine)) {
      throw httpError(400, `la cella ${id} non usa un engine vl: la sessione nuova esplicita esiste solo per vl`);
    }
    return await runTrackedMutation(async () => {
      try {
        const requested = requestVlNewSession({ home, cellId: id, now: Date.now() });
        // Lo stato COMPLETO dopo la richiesta: se sotto c'e' un consumo precedente
        // non verificato, l'operatore lo vede qui (esito incerto riferito, mai
        // ripetuto in automatico).
        return { ok: true, cell: id, ...requested, status: vlNewSessionStatus({ home, cellId: id }) };
      } catch (e) {
        throw httpError(500, `richiesta sessione nuova non registrabile: ${e.message}`);
      }
    });
  }

  // Vista READ-ONLY dello stato della richiesta di sessione nuova, per una
  // cella sola. Il contratto e' una domanda su UNA cella: chi non puo'
  // agire su quella cella non ne legge lo stato (il percorso di scope lo
  // dichiara come bersaglio, quindi la risposta non porta niente di altre
  // celle). Niente mutazioni: e' una lettura, e non e' una richiesta nuova.
  function vlNewSessionStateView(cellId) {
    const id = String(cellId || '');
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(id) || id === '.' || id === '..') {
      throw httpError(400, 'id cell non valido');
    }
    const defs = reloadDefs();
    const cell = findCell(defs, id);
    if (!cell) throw httpError(400, `cella sconosciuta: ${id}`);
    const engine = findEngine(defs, cell.engine);
    if (!isVlNewSessionSupported(engine)) {
      throw httpError(400, `la cella ${id} non usa un engine vl: lo stato della sessione nuova esiste solo per vl`);
    }
    // 'pending' = il prossimo lancio ruota; 'consumed' = un lancio ha
    // consumato la richiesta e l'esito non e' tracciato; 'none' = mai
    // richiesto. Nomi e timestamp: nessun contenuto di sessione.
    return { cell: id, ...vlNewSessionStatus({ home, cellId: id }) };
  }

  // Inventario read-only delle cartelle di stato vl LEGACY (pre-contratto):
  // elenca quello che esiste, non sposta e non cancella nulla. La migrazione,
  // se mai ci sara', e' una procedura esplicita separata con backup e scelta
  // dell'operatore.
  function vlLegacyInventoryView() {
    return vlLegacyInventory(home);
  }

  return {
    available: true,
    provider: 'builtin',
    status, cellStatus, up, down, restart, engine: setEngine, boot: setBoot, isCellSession,
    defineEngine, editEngine, removeEngine,
    defineCell, editCell, removeCell, importCell, restoreCells, restoreEngines,
    schema, definitions, capabilities,
    // Lettura stretta del catalogo per le route /api/lease: attesta che il
    // catalogo corrente sia leggibile e valido, al contrario della vista
    // cached di definitions(). Proiezione minima: id + sessione effettiva.
    leaseCellCatalog,
    credentialStatus, setLocalCredential, removeLocalCredential, testModel, discoverEngineModels,
    defineModel, editModel, removeModel, close, disarm, isDisarmed,
    shutdownState: rt.shutdownState,
    claimTracker: rt.claimTracker,
    vlNewSession, vlNewSessionState: vlNewSessionStateView, vlLegacyInventory: vlLegacyInventoryView,
    // Superficie esplicita del lancio interrotto. GET osserva (il
    // bersaglio cella e' dichiarato nello scope-guard, letto dalla QUERY),
    // il reconcile muta e vive sotto lo stesso READONLY delle mutazioni.
    launchState, reconcile,
    // Opzioni di runtime a caldo (superficie ristretta, vedi runtime.js).
    getRuntimeOption, setRuntimeOption,
    // Fetta 2b: il lease Live esposto alle route /api/lease, che il bridge
    // MCP delle celle consuma per register/refresh/recovery. Assente se il
    // lease e' disattivato: le route rispondono 501, non 500.
    ...(leaseManager ? { lease: leaseManager } : {}),
    ...(identityAuthority ? { identityAuthority } : {}),
  };
}

module.exports = {
  createBuiltinFleet,
  backfillShellEngine,
  backfillAgyEngine,
  backfillQwenEngine,
  backfillKimiEngine,
  backfillGrokEngine,
  backfillVlEngine,
  // Esportate ma NON chiamate qui sopra (§bootstrap, righe ~354-358): scelta
  // deliberata, non una dimenticanza — vedi il commento su backfillDesktopEngine.
  backfillDesktopEngine,
  riparaDesktopEngine,
  defaultDesktopEngine,
  resolveCellCwd,
  composeLaunchArgv,
  composeClientInvocation,
  alternateScreenArgs,
  minimalEnv,
  promptCharsOk,
  redactSecrets,
  sanitizeEarlyDiagnostic,
  waitStablePane,
  MINIMAL_ENV_KEYS,
};

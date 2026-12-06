'use strict';
// lib/settings/routes.js — Settings API for the wizard/settings UI.
//
// Contratto duro:
//   - read-only: GET /api/settings (roles, firstRun, port, platform, service,
//     version).
//   - mutators (CLOSED LIST), all behind requireToken (mounted under the
//     already-authenticated /api router) + route-level READONLY gate
//     (lib/fleet/routes.js pattern, explicit 403):
//       POST   /config             scrittura config.json ATOMICA (whitelist chiavi)
//       POST   /token/rotate       reuses rotateToken(); token NEVER in the response
//       POST   /nodes              nodes add (riusa lib/nodes/commands.js)
//       DELETE /nodes/:name        nodes remove
//       PATCH  /nodes/:name/share publish/revoke the local node on its hub
//       POST   /node-role          retired compatibility endpoint (410)
//       POST   /service/regenerate rigenera unit service (NO restart automatico)
//   - NON gate READONLY (lifecycle di PROCESSO, non mutazione di config — decisione
// Documentata in lib/nodes/commands.js: READONLY blocca le mutazioni di
//     config, non up/down/restart dei tunnel):
//       POST /nodes/:name/test     non-mutante (POST per coerenza azione)
//       POST /nodes/:name/up|down|restart
//
// Invarianti:
//   - token MAI in risposta: ogni payload passa da deepScrubTokens() (cintura oltre
//     alla redazione a monte via redactStore); rotateToken() ritorna il nuovo token
//     ma il valore viene SCARTATO, mai serializzato.
//   - failure esplicite: {error:'causa precisa'} con status coerente (400 input,
//     403 readonly, 404 nodo, 409 conflitto, 500 con messaggio). Niente stack trace.
//   - validazione input strict fail-closed: schema chiuso per ogni body, garbage
//     -> 400 con causa, mai guess.
// NIENTE reimplementazione della logica: i mutanti nodes incapsulano le
//     funzioni CLI di lib/nodes/commands.js (log catturato per estrarre l'esito);
//     config.json scritto col pattern atomico
//     tmp+rename di lib/nodes/store.js.
//
// Nota lifecycle: i tunnel avviati da /nodes/:name/up sono spawn DETACHED+unref
// con pidfile (lib/nodes/tunnel.js): non restano figli dell'handler HTTP; il
// Commento "mai spawn dalla superficie web" e' superato per da questo
// explicit contract ("restart tunnel processes" is an allowed mutation).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');

const nodesStore = require('../nodes/store.js');
const { readConfigForWrite } = require('../config.js');
const { valida: validaAttesaBootstrap } = require('../fleet/bootstrap-wait.js');
const nodeAliases = require('../nodes/aliases.js');
const { setConsent: setAudioConsent, isConsent: isAudioConsent } = require('../audio/consent.js');
const { describeCapability } = require('../audio/capability.js');
const audioAdapters = require('../audio/adapters.js');
const audioGroups = require('../audio/groups.js');
const nodesCmds = require('../nodes/commands.js');
const nodesTunnel = require('../nodes/tunnel.js');
const peering = require('../nodes/peering.js');
const {
  waitForHealthyPeer, preflightHubReverse, notifyHubShare, reconcilePeerShare, SHARE_NOT_READY_CODE,
} = require('../proxy/federation.js');
const { rotateToken } = require('../auth/token.js');
const { generateService, installService, installPath: svcInstallPath } = require('../cli/service.js');
const { resolveBootPaths } = require('../cli/stable-alias.js');
const { detectPlatform, nodeBin, repoRoot, uid } = require('../cli/platform.js');
const { isServiceRunning, readRoles, bootState } = require('../cli/commands.js');
const { configJsonPath } = require('../config.js');
const VERSION = require('../../package.json').version;
const { scrubError } = require('../update/core.js');

// Sottomoduli estratti da questo file (modularizzazione behavior-preserving):
// il transaction handler di /nodes/pair e la superficie pubblica di peering.
const { createPairHandler } = require('./pairing-coordinator.js');
const { publicPeeringRoutes } = require('./public-peering-routes.js');
const aiDesktop = require('../fleet/ai-desktop.js');

// Whitelist chiavi scrivibili di config.json via API (lista chiusa dal task).
const CONFIG_KEYS = new Set(['roles', 'port', 'wizardDone', 'autoUpdate', 'alternateScreen', 'aiDesktop', 'deviceName', 'bootstrapReadyWaitMs']);
const CONFIG_KEYS_LIST = 'roles, port, wizardDone, autoUpdate, alternateScreen, aiDesktop, deviceName, bootstrapReadyWaitMs';
const ROLE_KEYS = new Set(['client', 'node']);
const ADD_KEYS = new Set(['name', 'ssh', 'sshPort', 'remotePort', 'localPort', 'keyPath', 'label']);
const EDIT_KEYS = new Set([
  'label', 'ssh', 'sshPort', 'autostart', 'visibility', 'selected', 'cellVisibility', 'cells',
  // Federated access: `accessRole` applies a preset, the granular keys refine an
  // explicitly set vector, and `accessRevision` makes the write a compare-and-set.
  // A `role` key is NOT here: a declared role is refused instead of being stored.
  'accessRole', 'accessRevision', 'eventsAccess', 'nodeEventsAccess', 'askReplyAccess', 'filesReadAccess', 'peerOperatorAccess',
]);
const LOCAL_AUDIO_TEST_TEXT = 'NexusCrew audio test.';

// Nome del dispositivo: il valore salvato in config vince; altrimenti l'hostname
// VALE SOLO se significativo. Se l'hostname e' vuoto o 'localhost' (Termux/
// Android) non esiste piu' un fallback silenzioso «NexusCrew»: la GET espone
// deviceNameNeeded e la UI chiede il nome all'utente (con un suggerimento
// modello quando e' leggibile senza privilegi).
function hostnameSignificativo(hostname) {
  const h = String(hostname || '').trim();
  if (!h || /^localhost$/i.test(h)) return '';
  return h;
}

function defaultDeviceName(hostname = os.hostname()) {
  return hostnameSignificativo(hostname).slice(0, nodesStore.LABEL_MAX);
}

// deviceName effettivo: config salvata (già validata in scrittura) o hostname.
function savedDeviceName(configPath, hostname) {
  let saved = '';
  try {
    const { cfg } = readConfigFile(configPath);
    if (cfg && typeof cfg.deviceName === 'string' && nodesStore.validLabel(cfg.deviceName)) {
      saved = nodesStore.sanitizeLabel(cfg.deviceName, '');
    }
  } catch (_) { /* config illeggibile: come assente */ }
  return saved || defaultDeviceName(hostname);
}

// Suggerimento modello (Android/Termux): getprop legge senza privilegi. Solo
// quando serve davvero il nome; via seam nei test.
function defaultDeviceModel(platform) {
  if (platform !== 'android') return null;
  try {
    const r = require('node:child_process').spawnSync('getprop', ['ro.product.model'], { encoding: 'utf8', timeout: 2000 });
    const m = r.status === 0 ? String(r.stdout || '').trim() : '';
    return m && nodesStore.validLabel(m) ? m.slice(0, nodesStore.LABEL_MAX) : null;
  } catch (_) { return null; }
}

// Belt: recursive removal of every `token` key from ANY response
// di risposta (la vista redatta espone hasToken, mai il valore). Difesa in
// profondita' oltre a redactStore: anche un bug a monte non fa uscire il segreto.
function deepScrubTokens(v) {
  if (Array.isArray(v)) return v.map(deepScrubTokens);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (k === 'token') continue;
      out[k] = deepScrubTokens(val);
    }
    return out;
  }
  return v;
}

// Cattura il log delle funzioni CLI riusate: serve per estrarre la causa d'errore
// precisa e la riga authorized_keys (che NON e' un segreto: pubkey con restrict).
function capture() {
  const lines = [];
  return { lines, log: (s) => lines.push(String(s)) };
}

function lastLine(cap, fallback) {
  return cap.lines.length ? cap.lines[cap.lines.length - 1] : fallback;
}

function authorizedKeysLine(cap) {
  return cap.lines.find((l) => l.startsWith('restrict,')) || null;
}

// Scrittura ATOMICA di config.json: tmp stessa dir (suffisso random: due write
// concorrenti nello stesso processo non collidono) -> chmod 0600 -> rename.
// Stesso pattern hardening di lib/nodes/store.js (no-symlink incluso).
function atomicWriteConfig(p, obj) {
  try {
    if (fs.lstatSync(p).isSymbolicLink()) {
      throw new Error('refuse to write: config.json target e\' un symlink');
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const dir = path.dirname(p);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(p)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, p);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* cleanup best-effort */ }
    throw e;
  }
}

// config.json corrente come oggetto ({} se assente/illeggibile) + flag esistenza.
function readConfigFile(p) {
  try {
    const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
    return { exists: true, cfg: (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {} };
  } catch (_) { return { exists: false, cfg: {} }; }
}

function settingsRoutes(deps = {}) {
  const cfg = deps.cfg || {};
  const seams = cfg.settingsSeams || {};
  const localHostname = typeof seams.hostname === 'function' ? seams.hostname : os.hostname;
  // tokenStore/closeSessions iniettati da server.js per la semantica di invalidazione
  // live. Assenti nei test unitari puri su routes -> la rotazione
  // scrive solo il file (come prima), senza reload in-memory.
  const tokenStore = deps.tokenStore || null;
  const closeSessions = deps.closeSessions || null;
  const updater = deps.updater || null;
  const home = cfg.home || os.homedir();
  const configDir = cfg.configDir || path.join(home, '.nexuscrew');
  // configJsonPath() rispetta NEXUSCREW_CONFIG_FILE (stessa risoluzione di
  // loadConfig): settings API e server DEVONO leggere/scrivere lo STESSO file —
  // il fallback home-based divergeva dalla config del server nelle istanze
  // isolate via env (previene che smoke test scrivano la config reale).
  const configPath = cfg.configPath || configJsonPath();
  const nodesPath = deps.nodesPath || cfg.nodesPath || nodesStore.defaultNodesPath(home);
  const aliasesPath = deps.aliasesPath || cfg.aliasesPath || nodeAliases.defaultAliasesPath(home);
  const tokenPath = cfg.tokenPath || path.join(configDir, 'token');
  const invitesPath = cfg.invitesPath || peering.defaultInvitesPath(home);
  const pendingPath = cfg.pendingPairingsPath || peering.defaultPendingPath(home);
  const platform = seams.platform || detectPlatform();
  const runtimePort = typeof deps.runtimePort === 'function' ? deps.runtimePort : () => cfg.port;
  // Il server passa qui l'adapter e la coda REALI. Il fallback serve solo ai
  // test unitari di Settings costruiti senza il server: non deve creare una
  // seconda coda che dichiara un test riuscito ma non parla sul nodo vero.
  const audioService = deps.audio && typeof deps.audio === 'object' ? deps.audio : null;
  const reverseSlots = deps.reverseSlots && typeof deps.reverseSlots === 'object' ? deps.reverseSlots : null;

  const r = express.Router();
  r.use(express.json({ limit: '8kb' }));

  const send = (res, status, payload) => res.status(status).json(deepScrubTokens(payload));

  // Gate READONLY route-level (pattern lib/fleet/routes.js): PRIMA di qualunque
  // dispatch verso le funzioni CLI. Vale per i soli mutanti di config/token/service.
  const readonly = () => (cfg.readonlyDefault === true || process.env.NEXUSCREW_READONLY === '1');

  // Il fleet nasce dopo il server (promise). Il settings non lo possiede: gli
  // chiede solo le due opzioni ristrette, e se non ci sono risponde «non
  // applicato» invece di inventare un'applicazione.
  const fleetP = deps.fleetP || null;
  const opzioniRuntime = async (fn) => {
    if (!fleetP) return null;
    try {
      const fleet = await fleetP;
      if (!fleet || typeof fleet !== 'object') return null;
      // await DENTRO il try: un setter asincrono che rigetta deve finire nel
      // ramo «non applicato», non diventare un errore del salvataggio.
      return await fn(fleet);
    } catch (_) { return null; }
  };
  const leggiOpzioneRuntime = (chiave) => opzioniRuntime((fleet) => (
    typeof fleet.getRuntimeOption === 'function' ? fleet.getRuntimeOption(chiave) : null));
  const applicaOpzioneRuntime = (chiave, valore) => opzioniRuntime((fleet) => (
    typeof fleet.setRuntimeOption === 'function' ? fleet.setRuntimeOption(chiave, valore) : null));

  // Le scritture di config si serializzano: due POST concorrenti non devono
  // applicare in ritardo il valore precedente lasciando disco e runtime
  // divergenti senza dirlo. La coda copre lettura-per-scrivere -> persistenza ->
  // applicazione, nell'ordine.
  let codaAttesa = Promise.resolve();
  const inCodaAttesa = (fn) => {
    const p = codaAttesa.then(fn, fn);
    codaAttesa = p.then(() => {}, () => {});
    return p;
  };
  const mutGate = (_req, res, next) => {
    if (readonly()) return send(res, 403, { error: 'READONLY: mutazione settings bloccata' });
    next();
  };

  // Opzioni comuni passate alle funzioni CLI riusate (path espliciti + seam test).
  const cliOpts = (cap) => ({
    home, configDir, configPath, nodesPath, log: cap.log,
    keygen: seams.keygen, execFileImpl: seams.execFileImpl,
    spawnImpl: seams.spawnImpl, sshBin: seams.sshBin, logFd: seams.logFd,
    httpProbe: seams.httpProbe, federationProbe: seams.federationProbe,
    fetchImpl: seams.fetchImpl, sshVersion: seams.sshVersion,
    spawnSyncImpl: seams.spawnSyncImpl,
    localAppPort: runtimePort(),
  });

  const validName = (name) => typeof name === 'string' && nodesStore.NODE_NAME_RE.test(name);
  const applyNodeEdit = (res, name, patch, extra = {}) => {
    const cap = capture();
    const out = nodesCmds.nodesEdit({ ...cliOpts(cap), ref: name, patch, ...extra });
    if (out.code === 0) return send(res, 200, {
      saved: true, name: out.name, node: out.node, restarted: out.restarted === true,
    });
    const message = lastLine(cap, 'nodes edit fallito');
    if (out.reason === 'readonly') return send(res, 403, { error: message });
    if (out.reason === 'unknown-node') return send(res, 404, { error: message });
    if (out.reason === 'store invalido') {
      return send(res, out.status || 503, { error: message, ...(out.errorCode ? { code: out.errorCode } : {}) });
    }
    if (out.reason === 'revision-conflict') {
      return send(res, 409, { error: message, revision: out.revision });
    }
    const status = out.reason === 'write-or-restart-failed' ? 502 : 400;
    return send(res, status, { error: message });
  };

  // --- GET / — vista read-only per wizard/settings UI -----------------------
  r.get('/', async (_req, res) => {
    try {
      const { exists, cfg: fileCfg } = readConfigFile(configPath);
      // firstRun: config.json assente O wizardDone non esplicitamente true
      // (il wizard persiste wizardDone:true via POST /config a fine setup).
      const firstRun = !exists || fileCfg.wizardDone !== true;
      const svcPath = seams.serviceInstallPath || svcInstallPath(platform, home);
      const service = {
        installed: fs.existsSync(svcPath),
        active: isServiceRunning({ platform, execImpl: seams.execImpl, uid: seams.uid, home }),
        boot: bootState({ platform, execImpl: seams.execImpl, uid: seams.uid, home }).enabled,
      };
      const updateStatus = updater && typeof updater.status === 'function' ? updater.status() : null;
      const localStore = nodesStore.loadStore(nodesPath);
      const localNodeId = localStore && nodesStore.NODE_ID_RE.test(localStore.nodeId)
        ? localStore.nodeId : null;
      const deviceName = savedDeviceName(configPath, localHostname());
      const deviceNameNeeded = !deviceName;
      const out = {
        roles: readRoles(configPath),
        firstRun,
        port: cfg.port,
        platform,
        service,
        version: VERSION,
        autoUpdate: updateStatus ? updateStatus.enabled : fileCfg.autoUpdate === true,
        // Valore effettivo: l'env mantiene la precedenza sul file e il runtime
        // Fleet legge lo stesso oggetto cfg alla prossima creazione di cella.
        alternateScreen: cfg.alternateScreen === true,
        // Nome dispositivo: salvato in config (chiave deviceName) o hostname
        // significativo. Se manca del tutto, deviceNameNeeded dice alla UI di
        // CHIEDERLO: nessun fallback generico silenzioso.
        deviceName,
        deviceNameNeeded,
        // Suggerimento per il campo della domanda (modello del telefono su
        // Android): solo quando il nome serve, mai altrimenti.
        deviceNameSuggestion: deviceNameNeeded
          ? (typeof seams.deviceModel === 'function' ? seams.deviceModel(platform) : defaultDeviceModel(platform))
          : null,
        nodeId: localNodeId,
        localName: localNodeId
          ? nodesStore.deriveNodeHandle(deviceName, localHostname(), localNodeId)
          : null,
      };
      if (updateStatus) out.update = updateStatus;
      // Attesa di prontezza: «salvato» e «applicato» sono due cose distinte.
      // L'effettivo lo dice il runtime; il salvato e' il valore VALIDO del file
      // (null se assente o invalido, mai corretto a 15000 per finta).
      const salvatoAttesa = validaAttesaBootstrap(fileCfg.bootstrapReadyWaitMs);
      const salvataAttesa = salvatoAttesa.ok ? salvatoAttesa.value : null;
      const effettivaAttesa = await leggiOpzioneRuntime('bootstrapReadyWaitMs');
      out.bootstrapReadyWaitMs = Number.isSafeInteger(effettivaAttesa) ? effettivaAttesa : null;
      out.savedBootstrapReadyWaitMs = salvataAttesa;
      const applicata = Number.isSafeInteger(effettivaAttesa)
        && (salvataAttesa === null || effettivaAttesa === salvataAttesa);
      out.applyState = applicata ? 'applied' : 'restart-required';
      out.restartRequired = out.applyState !== 'applied';
      send(res, 200, out);
    } catch (e) { send(res, e.status || 500, { error: String(e.message || e), ...(e.code ? { code: e.code } : {}) }); }
  });

  // --- POST /config — scrittura atomica, subset whitelisted ------------------
  r.post('/config', mutGate, async (req, res) => {
    try {
      const b = req.body;
      if (!b || typeof b !== 'object' || Array.isArray(b)) {
        return send(res, 400, { error: 'body deve essere un oggetto JSON' });
      }
      for (const k of Object.keys(b)) {
        if (!CONFIG_KEYS.has(k)) return send(res, 400, { error: `chiave non ammessa: "${k}" (whitelist: ${CONFIG_KEYS_LIST})` });
      }
      if (Object.keys(b).length === 0) {
        return send(res, 400, { error: `nessuna chiave da scrivere (whitelist: ${CONFIG_KEYS_LIST})` });
      }
      if (b.deviceName !== undefined && !nodesStore.validLabel(b.deviceName)) {
        return send(res, 400, { error: 'deviceName non valida (stringa 1-64 char visibili, no sola spaziatura)' });
      }
      if (b.roles !== undefined) {
        if (!b.roles || typeof b.roles !== 'object' || Array.isArray(b.roles)) {
          return send(res, 400, { error: 'roles deve essere un oggetto {client?, node?}' });
        }
        for (const k of Object.keys(b.roles)) {
          if (!ROLE_KEYS.has(k)) return send(res, 400, { error: `roles: chiave non ammessa "${k}" (solo client, node)` });
          if (typeof b.roles[k] !== 'boolean') return send(res, 400, { error: `roles.${k} deve essere boolean` });
        }
      }
      if (b.port !== undefined && !nodesStore.isPort(b.port)) {
        return send(res, 400, { error: 'port deve essere un intero 1..65535' });
      }
      if (b.port !== undefined && b.port !== runtimePort()) {
        const peers = nodesStore.loadStore(nodesPath);
        if (nodesStore.hasPairedPeers(peers)) {
          return send(res, 409, {
            error: 'porta non modificata: esistono nodi già collegati',
            code: 'paired-port-change-refused',
            hint: 'libera la porta corrente oppure rimuovi e ricollega intenzionalmente i peer',
          });
        }
      }
      if (b.wizardDone !== undefined && typeof b.wizardDone !== 'boolean') {
        return send(res, 400, { error: 'wizardDone deve essere boolean' });
      }
      if (b.autoUpdate !== undefined && typeof b.autoUpdate !== 'boolean') {
        return send(res, 400, { error: 'autoUpdate deve essere boolean' });
      }
      if (b.alternateScreen !== undefined && typeof b.alternateScreen !== 'boolean') {
        return send(res, 400, { error: 'alternateScreen deve essere boolean' });
      }
      if (b.aiDesktop !== undefined && typeof b.aiDesktop !== 'boolean') {
        return send(res, 400, { error: 'aiDesktop deve essere boolean' });
      }
      if (b.bootstrapReadyWaitMs !== undefined) {
        const esitoAttesa = validaAttesaBootstrap(b.bootstrapReadyWaitMs);
        if (!esitoAttesa.ok) {
          return send(res, 400, {
            error: 'bootstrapReadyWaitMs non valido: intero in millisecondi fra 1000 e 120000',
            code: 'bootstrap-wait-invalid',
            reason: esitoAttesa.motivo,
          });
        }
      }

      const esito = await inCodaAttesa(async () => {
      // merge sul config esistente (preserva le chiavi non gestite qui).
      // Se il file ESISTE ma non si legge, NON si parte da un oggetto vuoto: si
      // risponderebbe 200 avendo appena cancellato le chiavi dell'operatore.
      const letta = readConfigForWrite(configPath);
      if (!letta.ok) {
        return send(res, 409, { error: 'config-unreadable', reason: letta.motivo, path: letta.path });
      }
      const current = letta.cfg;
      const next = { ...current };
      if (b.roles !== undefined) {
        const prev = (current.roles && typeof current.roles === 'object') ? current.roles : {};
        next.roles = { client: !!prev.client, node: !!prev.node, ...b.roles };
      }
      if (b.port !== undefined) next.port = b.port;
      if (b.deviceName !== undefined) next.deviceName = nodesStore.sanitizeLabel(b.deviceName, b.deviceName);
      if (b.wizardDone !== undefined) next.wizardDone = b.wizardDone;
      if (b.autoUpdate !== undefined) next.autoUpdate = b.autoUpdate;
      if (b.alternateScreen !== undefined) next.alternateScreen = b.alternateScreen;
      if (b.aiDesktop !== undefined) next.aiDesktop = b.aiDesktop;
      if (b.bootstrapReadyWaitMs !== undefined) next.bootstrapReadyWaitMs = b.bootstrapReadyWaitMs;
      atomicWriteConfig(configPath, next);
      if (b.autoUpdate !== undefined && updater && typeof updater.setEnabled === 'function') {
        updater.setEnabled(b.autoUpdate);
      }
      // Vale dalla prossima fleet up, mai retroattivamente; rispetta l'env che
      // conserva la precedenza sul file per tutta la vita del processo.
      if (b.alternateScreen !== undefined && process.env.NEXUSCREW_ALTERNATE_SCREEN === undefined) {
        cfg.alternateScreen = b.alternateScreen;
      }

      // Salvataggio e applicazione sono due cose: il setter del runtime vale
      // dalla prossima up e non tocca cio' che e' gia' partito. Se manca o
      // fallisce, il file resta salvato e la risposta dice «restart-required»,
      // mai «applicato» per deduzione dal 200.
      let appliedAttesa = null;
      let applyStateAttesa = null;
      if (b.bootstrapReadyWaitMs !== undefined) {
        const applicata = await applicaOpzioneRuntime('bootstrapReadyWaitMs', b.bootstrapReadyWaitMs);
        appliedAttesa = applicata && Number.isSafeInteger(applicata.applied) ? applicata.applied : null;
        applyStateAttesa = appliedAttesa === b.bootstrapReadyWaitMs ? 'applied' : 'restart-required';
      }
      const out = {
        saved: true,
        config: {
          roles: next.roles, port: next.port, wizardDone: next.wizardDone,
          autoUpdate: next.autoUpdate === true, alternateScreen: next.alternateScreen === true,
          ...(next.bootstrapReadyWaitMs !== undefined
            ? { bootstrapReadyWaitMs: next.bootstrapReadyWaitMs } : {}),
        },
        ...(b.bootstrapReadyWaitMs !== undefined
          ? {
              applied: { bootstrapReadyWaitMs: appliedAttesa },
              applyState: applyStateAttesa,
              restartRequired: applyStateAttesa !== 'applied',
            }
          : {}),
      };
      // Il server legge la porta SOLO allo startup: il cambio vale al prossimo
      // restart (contratto dichiarato nella risposta, la UI avvisa).
      if (b.port !== undefined && b.port !== cfg.port) {
        out.note = 'la porta cambia al prossimo restart del service';
      }
      return { status: 200, body: out };
      });
      return send(res, esito.status, esito.body);
    } catch (e) { send(res, 500, { error: String(e.message || e) }); }
  });

  // --- AIDesktop: la spunta che governa il container e il tasto --------------
  // GET: la chiave esplicita comanda; se l'utente non l'ha mai toccata, il
  // default si deriva dal container (in esecuzione → true). docker viene
  // interrogato SOLO qui, su chiamata esplicita — mai nel percorso caldo del
  // fleetStatus. Il binario passa dal seam per i test (finto binario).
  r.get('/ai-desktop', async (req, res) => {
    const { cfg: cfgNow } = readConfigFile(configPath);
    const esplicita = aiDesktop.chiaveEsplicita(cfgNow);
    const stato = await aiDesktop.containerRunning({ dockerBin: seams.aiDesktopDockerBin });
    const desired = esplicita !== null ? esplicita : stato.running;
    return send(res, 200, {
      desired, running: stato.running, exists: stato.exists, explicit: esplicita !== null,
      ...(stato.error ? { error: stato.error } : {}),
    });
  });

  // POST {enabled}: salva la chiave ED esegue start o stop, restituendo
  // l'esito VERO del comando — nessun successo ottimistico. Se docker
  // risponde male la risposta è 500 con la causa: la chiave resta salvata
  // (la spunta dice COSA si vuole, l'esito dice SE il mondo ci è arrivato)
  // e il badge della UI mostra il disallineamento invece di fingere.
  r.post('/ai-desktop', mutGate, async (req, res) => {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b) || typeof b.enabled !== 'boolean') {
      return send(res, 400, { error: 'body deve essere {enabled: boolean}' });
    }
    const letta = readConfigForWrite(configPath);
    if (!letta.ok) {
      return send(res, 409, { error: 'config-unreadable', reason: letta.motivo, path: letta.path });
    }
    try {
      atomicWriteConfig(configPath, { ...letta.cfg, aiDesktop: b.enabled });
    } catch (e) {
      return send(res, 500, { error: `config non salvata: ${e.message}` });
    }
    const dockerOpts = { dockerBin: seams.aiDesktopDockerBin };
    const esito = b.enabled
      ? await aiDesktop.avvia(dockerOpts)
      : await aiDesktop.ferma(dockerOpts);
    if (!esito.ok) {
      return send(res, 500, {
        error: esito.error || 'comando docker fallito',
        desired: b.enabled,
        running: esito.running ?? null,
        timeout: !!esito.timeout,
      });
    }
    return send(res, 200, { ok: true, desired: b.enabled, running: esito.running });
  });

  // Auto-update npm: check e apply sono autenticati, READONLY-gated e non
  // accettano mai package/versione dal browser. Il manager usa esclusivamente
  // @mmmbuto/nexuscrew@latest, confronta semver e installa la versione esatta.
  r.post('/update/check', mutGate, async (_req, res) => {
    if (!updater) return send(res, 501, { error: 'auto-update non disponibile' });
    try { send(res, 200, await updater.check()); }
    catch (e) { send(res, e.status || 500, { error: scrubError(e), ...(e.code ? { code: e.code } : {}) }); }
  });
  r.post('/update/apply', mutGate, async (_req, res) => {
    if (!updater) return send(res, 501, { error: 'auto-update non disponibile' });
    try { send(res, 202, await updater.apply()); }
    catch (e) { send(res, e.status || 500, { error: scrubError(e), ...(e.code ? { code: e.code } : {}) }); }
  });

  // --- POST /token/rotate — atomico + reload live + chiusura WS; token MAI in risposta
  // Contract: "atomic write of the token file + closing of the active local
  // WS/API sessions + proxy credential reload". From review: before, this route
  // only wrote the file, and the server kept the OLD token in memory -> it stayed
  // accepted until a manual restart. Now: (1) atomic write, (2) live reload
  // dell'holder in memoria (requireToken/verify vedono il nuovo), (3) chiusura delle
  // sessioni WS long-lived (autenticate solo all'upgrade). Il nuovo token NON trapela
  // mai: rotateToken() lo ritorna ma il valore viene SCARTATO, e reload() non lo espone.
  r.post('/token/rotate', mutGate, (_req, res) => {
    try {
      rotateToken(tokenPath);
      if (tokenStore && typeof tokenStore.reload === 'function') tokenStore.reload();
      if (typeof closeSessions === 'function') closeSessions();
      send(res, 200, {
        rotated: true,
        note: 'token ruotato: sessioni attive chiuse, vecchio token invalidato (401) — recupera il nuovo con `nexuscrew show token`',
      });
    } catch (e) { send(res, 500, { error: String(e.message || e) }); }
  });

  // One-time PWA pairing capability. It is not the UI bearer token and is
  // persisted hashed, 0600, for ten minutes only. Il `label` nel payload e'
  // l'etichetta umana con cui il peer vedra' questo dispositivo: default sensato
  // (mai 'localhost' crudo), sovrascrivibile dal form.
  // v2: il creatore puo' includere l'Host/alias SSH raggiungibile (+ slug + porta
  // SSH opzionale) cosicché il ricevente incolla/scansiona UN solo link e precompila
  // tutto. NIENTE segreti: solo routing. L'invite one-time resta l'unica credenziale.
  r.post('/peering/invite', mutGate, (req, res) => {
    try {
      const b = req.body || {};
      const label = nodesStore.sanitizeLabel(b.label, savedDeviceName(configPath, localHostname()));
      const st = nodesStore.loadStoreStrict(nodesPath);
      const extra = {};
      if (typeof b.ssh === 'string' && b.ssh.trim()) {
        const ssh = nodesStore.parseSshTarget(b.ssh.trim());
        if (!ssh) return send(res, 400, { error: 'ssh non valido (atteso user@host o alias)' });
        extra.ssh = ssh.value;
      }
      if (b.sshPort !== undefined && b.sshPort !== null && b.sshPort !== '') {
        if (!nodesStore.isPort(Number(b.sshPort))) return send(res, 400, { error: 'sshPort non valida (1..65535)' });
        extra.sshPort = Number(b.sshPort);
      }
      if (extra.sshPort && !extra.ssh) return send(res, 400, { error: 'sshPort richiede un target SSH' });
      if (!extra.ssh) return send(res, 400, { error: 'indica l’Host SSH pubblico/alias con cui gli altri dispositivi raggiungono questo hub' });
      let remotePort = runtimePort();
      if (b.remotePort !== undefined && b.remotePort !== null && b.remotePort !== '') {
        if (!nodesStore.isPort(Number(b.remotePort))) return send(res, 400, { error: 'remotePort non valida (1..65535)' });
        remotePort = Number(b.remotePort);
      }
      if (typeof b.name === 'string' && b.name.trim()) {
        if (!nodesStore.NODE_NAME_RE.test(b.name.trim())) return send(res, 400, { error: 'name non valido (a-z 0-9 -, max 32)' });
        extra.name = b.name.trim();
      }
      if (extra.ssh && !extra.name) extra.name = nodesStore.toSlug(label);
      // A VL node pairs over `ep`: its link is emitted only when the caller
      // says where this hub answers /vl-node/v3 (an HTTPS origin).
      const publicBaseUrl = typeof b.publicBaseUrl === 'string' && b.publicBaseUrl.trim()
        ? b.publicBaseUrl.trim() : undefined;
      send(res, 200, peering.createInvite({
        invitesPath, instanceId: st.nodeId, port: remotePort, linkPort: runtimePort(), label, ...extra,
        ...(publicBaseUrl === undefined ? {} : { publicBaseUrl }),
      }));
    } catch (e) { send(res, e.status || 500, { error: String(e.message || e), ...(e.code ? { code: e.code } : {}) }); }
  });

  // --- POST /nodes/pair — hydra join in stadi espliciti ---------------------
  // Transaction handler estratto in lib/settings/pairing-coordinator.js
  // (createPairHandler): probe di readiness bounded, consumo one-time dell'invite,
  // rollback locale/remoto esattamente una volta, health federato autenticato
  // prima di paired:true. Qui resta solo la registrazione dietro mutGate;
  // token/credenziali MAI nel payload (redazione nel handler estratto).
  r.post('/nodes/pair', mutGate, createPairHandler({
    send, validName, defaultDeviceName: () => savedDeviceName(configPath, localHostname()),
    localHostname, nodesPath, configPath, home, seams, runtimePort,
  }));

  // --- POST /nodes — nodes add (riusa nodesCmds.nodesAdd) --------------------
  r.post('/nodes', mutGate, (req, res) => {
    try {
      const b = req.body;
      if (!b || typeof b !== 'object' || Array.isArray(b)) {
        return send(res, 400, { error: 'body deve essere un oggetto JSON' });
      }
      for (const k of Object.keys(b)) {
        if (!ADD_KEYS.has(k)) return send(res, 400, { error: `chiave non ammessa: "${k}" (schema: name, ssh, sshPort?, remotePort?, localPort?, keyPath?)` });
      }
      if (!validName(b.name)) return send(res, 400, { error: 'name non valido (^[a-z0-9-]{1,32}$)' });
      if (!nodesStore.parseSsh(b.ssh)) return send(res, 400, { error: 'ssh non valido (atteso user@host strict)' });
      if (b.sshPort !== undefined && !nodesStore.isPort(b.sshPort)) {
        return send(res, 400, { error: 'sshPort deve essere un intero 1..65535' });
      }
      if (b.remotePort !== undefined && !nodesStore.isPort(b.remotePort)) {
        return send(res, 400, { error: 'remotePort deve essere un intero 1..65535' });
      }
      if (b.localPort !== undefined && !nodesStore.isPort(b.localPort)) {
        return send(res, 400, { error: 'localPort deve essere un intero 1..65535' });
      }
      if (b.keyPath !== undefined && !nodesStore.isAbsPath(b.keyPath)) {
        return send(res, 400, { error: 'keyPath deve essere un path assoluto' });
      }
      if (b.label !== undefined && !nodesStore.validLabel(b.label)) {
        return send(res, 400, { error: 'label non valida (max 64 char, niente a capo)' });
      }

      const cap = capture();
      const out = nodesCmds.nodesAdd({
        ...cliOpts(cap),
        name: b.name, ssh: b.ssh, sshPort: b.sshPort,
        remotePort: b.remotePort, localPort: b.localPort, key: b.keyPath,
      });
      if (out.code === 0) {
        // label (display) opzionale: la persistiamo dopo l'add come rename che NON
        // tocca il name (route stabile). Best-effort: una label malformata qui e'
        // impossibile (validata sopra), ma non facciamo mai fallire l'add per lei.
        if (b.label !== undefined) {
          try {
            let st = nodesStore.loadStoreStrict(nodesPath);
            st = nodesStore.updateNode(st, out.name, { label: nodesStore.sanitizeLabel(b.label, out.name) });
            nodesStore.atomicWriteStore(nodesPath, st);
          } catch (_) { /* best-effort: il nodo e' gia' creato */ }
        }
        return send(res, 200, {
          added: true,
          name: out.name,
          sshPort: out.sshPort,
          remotePort: out.remotePort,
          localPort: out.localPort,
          // La riga authorized_keys NON e' un segreto: pubkey con restrict/permitopen.
          authorizedKeys: authorizedKeysLine(cap),
        });
      }
      const msg = lastLine(cap, 'nodes add fallito');
      if (out.reason === 'readonly') return send(res, 403, { error: msg });
      if (out.reason === 'add rifiutato') {
        // duplicato/self-reference = conflitto (409); schema rifiutato = 400.
        const status = /duplicato|self-reference/.test(msg) ? 409 : 400;
        return send(res, status, { error: msg });
      }
      // Store mancante/invalido e' indisponibilita operativa, mai un invito a
      // ricrearlo implicitamente. Gli altri errori restano 500.
      if (out.reason === 'store invalido') {
        return send(res, out.status || 503, { error: msg, ...(out.errorCode ? { code: out.errorCode } : {}) });
      }
      return send(res, 500, { error: msg });
    } catch (e) { send(res, 500, { error: String(e.message || e) }); }
  });

  // --- DELETE /nodes/:name — nodes remove ------------------------------------
  r.delete('/nodes/:name', mutGate, (req, res) => {
    try {
      const name = String(req.params.name || '');
      if (!validName(name)) return send(res, 400, { error: 'name non valido (^[a-z0-9-]{1,32}$)' });
      const cap = capture();
      const out = nodesCmds.nodesRemove({ ...cliOpts(cap), name });
      if (out.code === 0) return send(res, 200, { removed: true, name, stopped: !!out.stopped });
      const msg = lastLine(cap, 'nodes remove fallito');
      if (out.reason === 'readonly') return send(res, 403, { error: msg });
      const status = /sconosciuto|nessun nodes\.json/.test(msg) ? 404 : 500;
      send(res, status, { error: msg });
    } catch (e) { send(res, 500, { error: String(e.message || e) }); }
  });

  // General direct-peer edit endpoint used by both the PWA and headless CLI.
  // Stable identity fields (name/nodeId/ports/capabilities) are not writable;
  // nodesEdit applies the direction-aware allowlist and tunnel rollback.
  r.patch('/nodes/:name', mutGate, (req, res) => {
    const name = String(req.params.name || '');
    const body = req.body;
    if (!validName(name)) return send(res, 400, { error: 'name non valido (^[a-z0-9-]{1,32}$)' });
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return send(res, 400, { error: 'body deve essere un oggetto JSON' });
    }
    const invalid = Object.keys(body).find((key) => !EDIT_KEYS.has(key));
    if (invalid) return send(res, 400, { error: `campo non modificabile: "${invalid}"` });
    if (Object.hasOwn(body, 'accessRevision') && !Number.isInteger(body.accessRevision)) {
      return send(res, 400, { error: 'accessRevision vuole un intero' });
    }
    const { accessRevision, ...patch } = body;
    return applyNodeEdit(res, name, patch, { expectedRevision: accessRevision });
  });

  // --- POST /nodes/:name/test — non-mutante (POST per coerenza azione) -------
  // NON gated READONLY: e' una probe diagnostica, coerente col `nodes test` CLI.
  r.post('/nodes/:name/test', async (req, res) => {
    try {
      const name = String(req.params.name || '');
      if (!validName(name)) return send(res, 400, { error: 'name non valido (^[a-z0-9-]{1,32}$)' });
      const cap = capture();
      const out = await nodesCmds.nodesTest({ ...cliOpts(cap), name });
      if (out.result === 'unknown-node') return send(res, 404, { error: `nodo sconosciuto "${name}"` });
      // result distingue: ok | tunnel-down | health-ko | token-missing | token-ko
      send(res, 200, {
        ok: out.result === 'ok', result: out.result, detail: lastLine(cap, ''),
        ...(out.diagnostic ? { diagnostic: out.diagnostic } : {}),
      });
    } catch (e) { send(res, 500, { error: String(e.message || e) }); }
  });

  // --- POST /nodes/:name/up|down|restart — lifecycle tunnel ------------------
  // READONLY gate (tunnel process restart is among the mutators of the
  // closed list and NEXUSCREW_READONLY blocks ALL of them). Before, these
  // Endpoints were explicitly NOT gated (" decision") — but that contradicted
  // the hard contract: up/down/restart mutate processes and must be blocked
  // in READONLY. /nodes/:name/test stays NOT gated (diagnostic probe).
  function lifecycleHandler(action) {
    return (req, res) => {
      try {
        const name = String(req.params.name || '');
        if (!validName(name)) return send(res, 400, { error: 'name non valido (^[a-z0-9-]{1,32}$)' });
        const cap = capture();
        const fn = action === 'up' ? nodesCmds.nodesUp
          : action === 'down' ? nodesCmds.nodesDown
            : nodesCmds.nodesRestart;
        const out = fn({ ...cliOpts(cap), name, persistAutostart: action === 'up' || action === 'down' });
        if (out.code !== 0) {
          const msg = lastLine(cap, `nodes ${action} fallito`);
          const status = /sconosciuto/.test(msg) ? 404 : 500;
          return send(res, status, { error: msg, ...(out.diagnostic ? { diagnostic: out.diagnostic } : {}) });
        }
        if (action === 'up') return send(res, 200, { name, started: out.started, pid: out.pid, diagnostic: out.diagnostic });
        if (action === 'down') return send(res, 200, { name, stopped: out.stopped });
        return send(res, 200, { name, restarted: true, pid: out.pid, diagnostic: out.diagnostic });
      } catch (e) { send(res, 500, { error: String(e.message || e) }); }
    };
  }
  r.post('/nodes/:name/up', mutGate, lifecycleHandler('up'));
  r.post('/nodes/:name/down', mutGate, lifecycleHandler('down'));
  r.post('/nodes/:name/restart', mutGate, lifecycleHandler('restart'));

  // Share is the only publication control exposed to the user. The normal
  // paired connection is -L only; enabling Share restarts the same supervised
  // SSH session with its negotiated -R and asks the hub to advertise it only
  // after the reverse channel passes an authenticated health probe.
  r.patch('/nodes/:name/share', mutGate, async (req, res) => {
    const name = String(req.params.name || '');
    const body = req.body || {};
    if (!validName(name)) return send(res, 400, { error: 'name non valido (^[a-z0-9-]{1,32}$)' });
    if (Object.keys(body).some((k) => k !== 'shared') || typeof body.shared !== 'boolean') {
      return send(res, 400, { error: 'body non valido: atteso {shared:boolean}' });
    }
    let st = nodesStore.loadStore(nodesPath);
    let node = st && nodesStore.getNode(st, name);
    if (!node) return send(res, 404, { error: `nodo sconosciuto "${name}"` });
    if (node.direction !== 'outbound') return send(res, 409, { error: 'Share si attiva sul dispositivo che possiede la connessione SSH' });
    if (!node.token || !node.nodeId) return send(res, 409, { error: 'nodo non associato: ripeti il pairing' });
    // A host-only peer (publish-remote) is published ONE WAY to our own admin
    // nodes; Share would publish THIS node on it. Refuse before any SSH restart
    // or reverse negotiation is attempted (turning Share off stays possible).
    if (node.publishRemote === true && body.shared) {
      return send(res, 409, { error: 'publish-remote attivo su questo peer: Share resta spento (spegni prima publish-remote)', reason: 'publish-remote-active' });
    }
    if (body.shared && !nodesStore.isPort(node.reversePort)) {
      return send(res, 409, { error: 'canale share non negoziato: ripeti il pairing' });
    }
    const wasShared = node.shared === true;
    let persistedDesired = wasShared;
    let shareOnAttempted = false;
    // Traccia se il rollback ha davvero spento il canale reverse. Resta true
    // finche' non si tenta una chiusura che non riesce a dimostrarsi.
    let reverseChannelClosed = true;
    // `close` restituisce false quando non riesce a DIMOSTRARE la proprieta'
    // del supervisor: il canale resta in quarantena, vivo. Una chiusura che
    // LANCIA non e' una chiusura riuscita: stesso esito, altrimenti l'unico
    // caso in cui non sappiamo nulla sarebbe anche l'unico che tace.
    const closeReverseChannel = async () => {
      if (!node.reversePool || typeof reverseSlots?.close !== 'function') return;
      try {
        reverseChannelClosed = (await reverseSlots.close(name)) !== false;
      } catch (_) {
        reverseChannelClosed = false;
      }
    };
    const fetchImpl = seams.fetchImpl || fetch;
    const notifyHubOnce = (shared) => notifyHubShare({ node, shared, fetchImpl, timeoutMs: 5000 });
    // Share ON stabilisce il reverse channel un istante prima di annunciarlo:
    // subito dopo un pairing il bind sul hub non e' ancora pronto e l'hub
    // risponde con un codice tipizzato ritentabile. Senza questo ritentativo
    // limitato l'attesa diventava un fallimento definitivo, con rollback
    // dell'intera transazione e Share che "non funziona" finche' l'operatore
    // non riprova a mano. Qualunque altro errore resta definitivo.
    const NOTIFY_RETRY_DELAYS_MS = [1000, 2000, 3000];
    const notifyDelay = typeof seams.pairDelay === 'function'
      ? seams.pairDelay
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const notifyHub = async (shared) => {
      if (!shared) return notifyHubOnce(false);
      let last;
      for (let attempt = 0; attempt <= NOTIFY_RETRY_DELAYS_MS.length; attempt += 1) {
        try { return await notifyHubOnce(true); } catch (e) {
          last = e;
          if (!e || e.code !== SHARE_NOT_READY_CODE) throw e;
          if (attempt < NOTIFY_RETRY_DELAYS_MS.length) await notifyDelay(NOTIFY_RETRY_DELAYS_MS[attempt]);
        }
      }
      throw last;
    };
    const ensureLocal = async ({ restart = false } = {}) => {
      const stopForward = seams.stopTunnelImpl || nodesTunnel.stopTunnel;
      const startForward = seams.startForwardImpl || nodesTunnel.startForward;
      if (restart) stopForward({ home, name });
      const started = startForward({
        home, node, localAppPort: runtimePort(),
        spawnImpl: seams.spawnImpl, spawnSyncImpl: seams.spawnSyncImpl,
        sshBin: seams.sshBin, logFd: seams.logFd,
      });
      // startForward is spec-aware: an exact live argv is idempotent, while a
      // stale pre-upgrade supervisor whose -L/-R no longer matches nodes.json
      // is replaced. This is the recovery path for store=false + stale -R.
      if (!started.started && started.reason !== 'already running') {
        throw new Error(started.reason || 'avvio SSH fallito');
      }
      const ready = await waitForHealthyPeer({
        port: node.localPort, token: node.token, expectedInstanceId: node.nodeId,
        fetchImpl, attempts: 8, delayMs: 200,
        ...(typeof seams.pairDelay === 'function' ? { delay: seams.pairDelay } : {}),
      });
      if (!ready || ready.status !== 'healthy') {
        const diagnosis = (seams.readTunnelDiagnostic || nodesTunnel.readTunnelDiagnostic)(home, name, node.remotePort);
        const failure = new Error((diagnosis && diagnosis.detail) || (ready && ready.detail) || 'hub non raggiungibile dopo il riavvio SSH');
        if (diagnosis && typeof diagnosis.hint === 'string') failure.hint = diagnosis.hint;
        throw failure;
      }
      if (node.shared === true && node.reversePool && typeof reverseSlots?.ensure === 'function') {
        await reverseSlots.ensure(node);
        if (typeof reverseSlots.verify === 'function' && node.reversePool.verification !== 'verified') {
          await reverseSlots.verify(node);
        }
      }
      return started;
    };
    const applyLocal = async (shared) => {
      st = nodesStore.loadStoreStrict(nodesPath);
      st = nodesStore.updateNode(st, name, { shared });
      nodesStore.atomicWriteStore(nodesPath, st);
      persistedDesired = shared;
      node = nodesStore.getNode(st, name);
      // Lo stato persistito direbbe "privato" mentre il reverse pool e' ancora
      // su: l'esito della chiusura va riportato a chi chiama, non ignorato.
      if (!shared) await closeReverseChannel();
      await ensureLocal({ restart: true });
    };
    const revokeHub = () => reconcilePeerShare({
      node, shared: false, fetchImpl,
      healthAttempts: 6, delayMs: 200, notifyAttempts: 3, timeoutMs: 5000,
      ...(typeof seams.pairDelay === 'function' ? { delay: seams.pairDelay } : {}),
    });
    const reconcileOff = async ({ restart = false, unchanged = false } = {}) => {
      try {
        // The authenticated hub endpoint is reached through the existing -L.
        // Revoke before any spec-aware replacement can tear that transport down.
        await revokeHub();
      } catch (revokeErr) {
        return send(res, 502, {
          error: 'Share disattivato localmente; hub non riconciliato',
          shared: false, revoked: false, reconcilePending: true,
          detail: scrubError(revokeErr),
        });
      }
      // Stessa regola del rollback: una chiusura non dimostrabile lascia il
      // canale in quarantena, vivo. Qui finisce in una risposta di SUCCESSO,
      // quindi tacerlo e' peggio: dichiarerebbe revocato cio' che e' sospeso.
      await closeReverseChannel();
      try {
        // A changed ON->OFF spec is restarted explicitly; same-state OFF uses
        // the idempotent spec-aware path, which only replaces a stale -R.
        await ensureLocal({ restart });
      } catch (restartErr) {
        return send(res, 502, {
          error: 'Share revocato sul hub; riavvio locale non riconciliato',
          shared: false, revoked: true, localReconcilePending: true,
          detail: scrubError(restartErr),
        });
      }
      return send(res, 200, {
        name, shared: false, revoked: true,
        ...(reverseChannelClosed ? {} : { reversePoolPending: true }),
        ...(unchanged ? { unchanged: true, reconciled: true } : {}),
      });
    };

    try {
      if (node.shared === body.shared) {
        // Persisted intent is not proof of the detached process mode. A stale
        // supervisor can survive an npm upgrade and keep retrying -R even when
        // the store/UI says private. Same-state OFF revokes first, then enters
        // the spec-aware start path without rewriting nodes.json.
        if (body.shared) {
          // A same-state Share ON may target a supervisor stuck in "degraded"
          // (reverse channel retrying on a fixed cadence after the initial
          // budget). Accelerate ONLY a degraded supervisor that readTunnelState
          // confirms we own (owned live pidfile + sidecar): force a local
          // restart so the -R is retried immediately instead of waiting for the
          // steady retry. A healthy tunnel stays idempotent, and we never revoke
          // on the hub nor change the persisted shared intent in this branch.
          const liveState = nodesTunnel.readTunnelState(home, name);
          if (liveState && liveState.phase === 'degraded') {
            // Reuse the normal restart transaction: it fails closed on a local
            // spawn error and waits for the authenticated -L health probe before
            // publishing Share again.  A process restart alone is never proof
            // that the reverse channel is ready.
            await ensureLocal({ restart: true });
            await notifyHub(true);
            return send(res, 200, { name, shared: true, unchanged: true, accelerated: true });
          }
          await ensureLocal();
          await notifyHub(true);
          return send(res, 200, { name, shared: true, unchanged: true, reconciled: true });
        }
        return reconcileOff({ unchanged: true });
      }
      if (body.shared) {
        // Il -L privato e' ancora vivo: chiedi al nuovo hub, con il token del
        // peer, se la SOLA porta reverse assegnata e' gia' occupata. Un 404 o
        // un guasto preflight mantiene compatibilita' con hub precedenti; un
        // conflitto certo evita restart/rollback inutili del tunnel privato.
        const reverse = await preflightHubReverse({ node, fetchImpl, timeoutMs: 1500 });
        if (reverse.supported && reverse.available === false) {
          const conflict = new Error('la porta reverse assegnata a questo peer è già occupata sul nodo hub');
          conflict.status = 409;
          conflict.code = 'reverse-port-conflict';
          conflict.hint = 'riconnetti o riassocia il peer proprietario del listener; non terminare tunnel sconosciuti sul hub';
          throw conflict;
        }
        shareOnAttempted = true;
        await applyLocal(true);
        await notifyHub(true);
        return send(res, 200, { name, shared: true });
      }
      // OFF is fail-safe and crash-durable: persist desired
      // false -> authenticated revoke on the still-live -L channel -> local restart
      // without -R. NEVER restart-before-revoke: the -L is the very channel of
      // the revocation, and a crash before the ACK can never republish by intent.
      // stale (il file dice gia' false; il boot riparte -L only + reconcile).
      // 1) persist desired false (snapshot dei soli campi gia' validati).
      st = nodesStore.loadStoreStrict(nodesPath);
      st = nodesStore.updateNode(st, name, { shared: false });
      nodesStore.atomicWriteStore(nodesPath, st);
      persistedDesired = false;
      node = nodesStore.getNode(st, name);
      // 2-3) revoke sul -L vivo, poi restart locale senza -R.
      return reconcileOff({ restart: true });
    } catch (e) {
      // Share-on is transactional: a failed hub acknowledgement returns to the
      // safe private -L-only state. Never include remote response bodies/tokens.
      if (body.shared && !wasShared && shareOnAttempted) {
        // Il rollback resta best-effort — non si puo' fallire due volte — ma il
        // suo esito NON si perde: se il canale reverse non e' stato spento in
        // modo dimostrabile, chi chiama deve saperlo invece di leggere solo
        // "Share non attivato" e credere che tutto sia tornato privato.
        try { await applyLocal(false); } catch (_) { reverseChannelClosed = false; }
      }
      const offPersisted = body.shared === false && persistedDesired === false;
      const redact = (value) => String(value || '').replace(/Bearer\s+\S+/gi, 'Bearer ***');
      const status = e && e.status === 409 ? 409 : 502;
      return send(res, status, {
        error: body.shared ? (e && e.code === 'reverse-port-conflict'
          ? 'Share non attivato: porta reverse già occupata sul nodo hub'
          : 'Share non attivato')
          : offPersisted ? 'Share disattivato localmente; hub non riconciliato' : 'Share non disattivato',
        ...(offPersisted ? { shared: false, reconcilePending: true } : {}),
        // Segnale esplicito quando lo store dice privato ma il canale reverse
        // non risulta spento in modo dimostrabile: e' una quarantena, non una
        // chiusura, e va diagnosticata invece che dedotta.
        ...(reverseChannelClosed ? {} : { reversePoolPending: true }),
        ...(e && typeof e.code === 'string' ? { code: e.code } : {}),
        detail: redact(e && e.message || e),
        ...(e && typeof e.hint === 'string' ? { hint: redact(e.hint) } : {}),
      });
    }
  });

  r.patch('/nodes/:name/visibility', mutGate, (req, res) => {
    const name = String(req.params.name || '');
    const visibility = req.body && req.body.visibility;
    const selected = (req.body && req.body.selected) || [];
    if (!validName(name) || !['network', 'relay-only', 'selected'].includes(visibility)) {
      return send(res, 400, { error: 'visibility non valida' });
    }
    return applyNodeEdit(res, name, { visibility, selected: visibility === 'selected' ? selected : [] });
  });
  // Rinomina la label umana di un nodo SENZA toccare il name (route/URL stabili).
  r.patch('/nodes/:name/label', mutGate, (req, res) => {
    const name = String(req.params.name || '');
    const label = req.body && req.body.label;
    if (!validName(name)) return send(res, 400, { error: 'name non valido (^[a-z0-9-]{1,32}$)' });
    if (!nodesStore.validLabel(label)) return send(res, 400, { error: 'label non valida (max 64 char, niente a capo)' });
    return applyNodeEdit(res, name, { label });
  });
  // Consenso audio: proprieta' del nodo LOCALE, cioe' della macchina che
  // suonerebbe, non di un record peer. Vive in un file dedicato e si muta solo
  // da qui: `/audio/consent` non compare nella whitelist federation, quindi
  // nessun peer puo' concedersi da remoto il permesso di far parlare un
  // computer altrui. E' il terzo asse, separato da `shared` (pubblicazione) e da
  // `visibility` (routing): nessuno dei due autorizza un suono fisico.
  const audioCfg = {
    home,
    tokenPath: cfg && cfg.tokenPath,
    audioConsentPath: cfg && cfg.audioConsentPath,
    audioGroupsPath: cfg && cfg.audioGroupsPath,
  };
  const localAudioAdapter = () => {
    if (audioService) return audioService.adapter || null;
    return audioAdapters.createAdapter(audioAdapters.detectAdapter({}));
  };
  const localAudioQueue = () => (audioService ? audioService.queue || null : null);
  const localAudioCapability = () => {
    const consent = isAudioConsent(audioCfg, home) === true;
    return describeCapability({ adapter: localAudioAdapter(), consent });
  };
  const emptyBody = (body) => body === undefined
    || (body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0);
  r.get('/audio', (_req, res) => {
    try {
      // Capability redatta: id logico dell'adapter e limiti dichiarati, mai il
      // path del binario e mai l'elenco delle voci di sistema.
      return send(res, 200, localAudioCapability());
    } catch (_) {
      return send(res, 500, { error: 'stato audio non leggibile' });
    }
  });
  r.patch('/audio/consent', mutGate, (req, res) => {
    const consent = req.body && req.body.consent;
    if (typeof consent !== 'boolean') {
      return send(res, 400, { error: 'body non valido: atteso {consent:boolean}' });
    }
    try {
      setAudioConsent(audioCfg, consent, home);
      return send(res, 200, localAudioCapability());
    } catch (_) {
      return send(res, 500, { error: 'scrittura consenso audio non riuscita' });
    }
  });
  // Prova esplicita dal pannello Settings. Non e' `nc_speak`: non accetta testo,
  // target, cella o origine dal browser e non e' inoltrabile via federazione.
  // Usa solo una frase fissa, il consenso del nodo e la sua coda reale; un 200
  // descrive l'esito onesto dell'azione, NON prova che qualcuno abbia sentito.
  r.post('/audio/test', mutGate, (req, res) => {
    if (!emptyBody(req.body)) return send(res, 400, { error: 'body non valido: nessun campo ammesso' });
    try {
      const capability = localAudioCapability();
      if (capability.consent !== true) return send(res, 200, { status: 'refused', reason: 'consent' });
      const queue = localAudioQueue();
      if (capability.installed !== true || !queue || typeof queue.enqueue !== 'function') {
        return send(res, 200, { status: 'refused', reason: 'no-adapter' });
      }
      const result = queue.enqueue({
        utteranceId: `settings-${crypto.randomUUID()}`,
        text: LOCAL_AUDIO_TEST_TEXT,
        urgency: 'normal',
      });
      return send(res, 200, {
        status: result && result.status === 'accepted' ? 'accepted' : 'refused',
        ...(result && result.reason ? { reason: String(result.reason).slice(0, 64) } : {}),
      });
    } catch (_) {
      return send(res, 500, { error: 'prova audio locale non riuscita' });
    }
  });
  // Stop locale sovrano: resta disponibile anche in READONLY. Non richiede rete,
  // origin MCP o receipt, perche' zittire il dispositivo non deve dipendere da
  // chi l'aveva fatto parlare. Ferma tutti i test/enunciati ancora in coda.
  r.post('/audio/stop', (req, res) => {
    if (!emptyBody(req.body)) return send(res, 400, { error: 'body non valido: nessun campo ammesso' });
    try {
      const queue = localAudioQueue();
      const stopped = !!(queue && typeof queue.stopAll === 'function' && queue.stopAll());
      return send(res, 200, { status: 'accepted', stopped });
    } catch (_) {
      return send(res, 500, { error: 'stop audio locale non riuscito' });
    }
  });
  // Gruppi dell'ORIGINE: configurazione locale, separata dal consenso di ogni
  // endpoint. Non e' nella whitelist federation e una lista non puo' far
  // parlare un nodo senza il suo consenso/liveness al momento della consegna.
  r.get('/audio/groups', (_req, res) => {
    try { return send(res, 200, { groups: audioGroups.listGroups(audioCfg, home) }); }
    catch (_) { return send(res, 500, { error: 'gruppi audio non leggibili' }); }
  });
  r.put('/audio/groups/:name', mutGate, (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => !['targets', 'mode'].includes(key))) {
      return send(res, 400, { error: 'body non valido: attesi targets e mode' });
    }
    try { return send(res, 200, { group: audioGroups.saveGroup(audioCfg, String(req.params.name || ''), body, home) }); }
    // : il catch nudo raccontava QUALUNQUE errore come «gruppo non
    // valido» (400): un EACCES/ENOSPC sulla scrittura di audio-groups.json
    // finiva letto come colpa del nome. La validazione arriva dal modulo con
    // status 400 + code chiuso; tutto il resto — scrittura fallita compresa —
    // è 500 con la causa vera (scrubError ripulisce i path). Stessa formula
    // delle route settings sopra.
    catch (e) { return send(res, e.status || 500, { error: scrubError(e), ...(e.code ? { code: e.code } : {}) }); }
  });
  r.delete('/audio/groups/:name', mutGate, (req, res) => {
    try {
      const removed = audioGroups.removeGroup(audioCfg, String(req.params.name || ''), home);
      return removed ? send(res, 200, { removed: true }) : send(res, 404, { error: 'gruppo audio non trovato' });
    } catch (e) {
      // : come PUT sopra — vedi il commento lì.
      return send(res, e.status || 500, { error: scrubError(e), ...(e.code ? { code: e.code } : {}) });
    }
  });

  // Viewer-local aliases for routed nodes. These routes are local-only and do
  // not mutate the peer identity, route, label, or federated topology.
  r.get('/node-aliases', (_req, res) => {
    try { send(res, 200, nodeAliases.loadStore(aliasesPath)); }
    catch (e) { send(res, 500, { error: String(e.message || e) }); }
  });

  r.patch('/node-aliases/:instanceId', mutGate, (req, res) => {
    try {
      const instanceId = String(req.params.instanceId || '');
      const raw = req.body && req.body.alias;
      let store = nodeAliases.loadStore(aliasesPath);
      store = typeof raw === 'string' && raw.trim() === ''
        ? nodeAliases.deleteAlias(store, instanceId)
        : nodeAliases.setAlias(store, instanceId, raw);
      store = nodeAliases.atomicWriteStore(aliasesPath, store);
      send(res, 200, { saved: true, instanceId, alias: store.aliasesByInstanceId[instanceId] || null });
    } catch (e) { send(res, 400, { error: String(e.message || e) }); }
  });

  r.delete('/node-aliases/:instanceId', mutGate, (req, res) => {
    try {
      const instanceId = String(req.params.instanceId || '');
      let store = nodeAliases.loadStore(aliasesPath);
      store = nodeAliases.deleteAlias(store, instanceId);
      nodeAliases.atomicWriteStore(aliasesPath, store);
      send(res, 200, { saved: true, instanceId, alias: null });
    } catch (e) { send(res, 400, { error: String(e.message || e) }); }
  });

  // Legacy compatibility endpoint: the old node-role/rendezvous flow opened a
  // second SSH process and is intentionally retired. Existing data is kept for
  // migration, but all new publication goes through pairing + Share on the
  // already-connected hub.
  r.post('/node-role', mutGate, (_req, res) => send(res, 410, {
    error: 'node-role/rendezvous ritirato: collega un hub e usa “Condividi questo nodo”',
  }));

  // --- POST /service/regenerate — rigenera l'unit service --------------------
  // Riusa generateService/installService (lib/cli/service.js: escaping per-platform,
  // no-symlink, tmp+rename atomico). activate:false registra il piano di attivazione
  // SENZA eseguirlo: il contratto vieta il restart automatico dall'API
  // (la UI avvisa di riavviare a mano).
  r.post('/service/regenerate', mutGate, (_req, res) => {
    try {
      if (!bootState({ platform, execImpl: seams.execImpl, uid: seams.uid, home }).enabled) {
        return send(res, 409, { error: 'boot non abilitato: usa `nexuscrew boot`' });
      }
      const { cfg: fileCfg } = readConfigFile(configPath);
      const port = nodesStore.isPort(fileCfg.port) ? fileCfg.port : cfg.port;
      const ctx = {
        repoRoot: repoRoot(),
        nodeBin: nodeBin(),
        port, home,
        uid: seams.uid || uid(),
        installPath: seams.serviceInstallPath,
      };
      // 1-bis: come in init — il path del boot si risolve alla
      // scrittura e cio' che non ha alias stabile torna DICHIARATO. Le
      // warnings sono DATI nella risposta, non testo composto qui.
      const svcBoot = resolveBootPaths({
        nodeBin: ctx.nodeBin,
        entryPath: path.join(ctx.repoRoot, 'bin', 'nexuscrew.js'),
      });
      ctx.nodeBin = svcBoot.nodeBin;
      ctx.entryPath = svcBoot.entryPath;
      const content = generateService(platform, ctx);
      const out = installService(platform, content, ctx, { activate: false });
      send(res, 200, {
        regenerated: true,
        target: out.target,
        note: 'unit rigenerata; nessun restart automatico — riavvia il service per applicarla',
        skippedActivation: out.skippedActivation,
        warnings: svcBoot.warnings,
      });
    } catch (e) { send(res, 500, { error: String(e.message || e) }); }
  });

  // Error handler del router: body JSON malformato (express.json) -> 400 con causa;
  // qualunque altro errore -> status coerente. MAI stack trace in risposta.
  // eslint-disable-next-line no-unused-vars
  r.use((err, _req, res, _next) => {
    if (err && err.type === 'entity.parse.failed') {
      return send(res, 400, { error: 'body JSON non valido' });
    }
    if (err && err.type === 'entity.too.large') {
      return send(res, 400, { error: 'body troppo grande (limite 8kb)' });
    }
    send(res, (err && err.status) || 500, { error: String((err && err.message) || err) });
  });

  return r;
}

module.exports = { settingsRoutes, publicPeeringRoutes, deepScrubTokens };

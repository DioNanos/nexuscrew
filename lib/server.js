'use strict';
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const express = require('express');
const { WebSocketServer } = require('ws');
const { defaults, loadConfig, assertLoopback, configJsonPath } = require('./config.js');
const { attachedClients, setSessionVisibility, listFleetPanes, sessionsFromPanes } = require('./tmux/list.js');
const { createTmuxReadWindow } = require('./tmux-reads.js');
const { statiSupervisore: statiSupervisoreDi, senzaSupervisore } = require('./tmux/supervisor-pane.js');
const { runAction, pasteToSession, submitToSession } = require('./tmux/actions.js');
const { createSession, killSession, isProtectedSession } = require('./tmux/lifecycle.js');
const { createPreviewSampler } = require('./tmux/preview.js');
const { requireSharedTmuxProtection } = require('./tmux/shared-server.js');
const { openAttach } = require('./pty/attach.js');
const { bindWs, createPtyGraceStore } = require('./ws/bridge.js');
const { loadOrCreateToken, verify } = require('./auth/token.js');
const { requireToken, bearerFrom } = require('./auth/middleware.js');
const { filesRoutes } = require('./files/routes.js');
const { createOutboxWatcher } = require('./files/watcher.js');
const { leggiTelemetria } = require('./files/telemetry.js');
const { leggiAttivita, leggiGenerazione } = require('./files/activity.js');
const PKG = require('../package.json');
const VERSION = PKG.version;
const { transcribe } = require('./voice/transcribe.js');
const { selectProvider } = require('./fleet/provider.js');
const vlNodeCleanupHook = require('./cli/vl-node-cleanup-hook.js');
const { createDefaultWrite } = require('./fleet/lease-log.js');
const { fleetRoutes } = require('./fleet/routes.js');
const { leaseRoutes } = require('./fleet/lease-routes.js');
const { cellsRoutes, publicCells } = require('./cells/routes.js');
const { liveHostRoutes } = require('./live-host/routes.js');
const { createLiveHostStore, liveHostPath } = require('./live-host/store.js');
const { createLiveBridge } = require('./live-host/bridge.js');
const { createLiveThreadRegistry, liveThreadsPath } = require('./live-host/registry.js');
const { createLiveAttestation } = require('./live-host/attest.js');
const { buildLiveEntry } = require('./live-host/entry.js');
const { createLiveHostFederation } = require('./live-host/federation.js');
const { fsRoutes } = require('./fs/routes.js');
const nodesStore = require('./nodes/store.js');
const accessPresets = require('./nodes/access-presets.js');
const nodesTunnel = require('./nodes/tunnel.js');
const nodesHealth = require('./nodes/health.js');
const { recordPeerTransition } = require('./nodes/peer-transitions.js');
const nodesInventory = require('./nodes/inventory.js');
const { createReverseSlotListeners } = require('./nodes/reverse-slot-listeners.js');
const reverseRotation = require('./nodes/reverse-rotation.js');
const topologyCache = require('./nodes/topology-cache.js');
const { createNodeProxy, handleNodeUpgrade } = require('./proxy/node-proxy.js');
const { createPanelProxy, handlePanelUpgrade } = require('./proxy/panel-proxy.js');
const { createPanelAuth } = require('./proxy/panel-auth.js');
const federation = require('./proxy/federation.js');
const { audioRoutes } = require('./audio/routes.js');
const { isConsent: isAudioConsent } = require('./audio/consent.js');
const { createOriginResolver } = require('./audio/origin.js');
const { createAudioAcl } = require('./audio/acl.js');
const { createDispatcher } = require('./audio/dispatch.js');
const { createCellScopeGuard } = require('./cells/scope-guard.js');
const { createCellScope } = require('./cells/scope.js');
const { cellIdFromTmuxSession } = require('./fleet/definitions.js');
const { createOwnerAskScope } = require('./notify/owner-ask-scope.js');
const askCell = require('./notify/ask-cell.js');
// Budget a tre finestre, riusato dalle notifiche federate: e' gia' scritto per
// limitare il danno di un nodo che mente sulla propria cella (il tetto per
// target si calcola sul NODO, che la catena visited verifica).
const { createSpeakRateLimiter } = require('./audio/rate-limit.js');
const { createSpeakQueue } = require('./audio/queue.js');
const { createReceiptStore } = require('./audio/receipt.js');
const audioAdapters = require('./audio/adapters.js');
const audioGroups = require('./audio/groups.js');
const { bridgeSecretPath, loadOrCreateBridgeSecret, createNonceCache } = require('./audio/bridge-auth.js');
const { createHopSecret, verifyHop, HOP_HEADER } = require('./proxy/hop-proof.js');
const { parseVisitedChain } = require('./audio/origin.js');
const { settingsRoutes, publicPeeringRoutes } = require('./settings/routes.js');
const decksStore = require('./decks/store.js');
const { decksRoutes } = require('./decks/routes.js');
const prefsStore = require('./prefs/store.js');
const messages = require('./cli/messages.js');
const { prefsRoutes } = require('./prefs/routes.js');
const { createEventsHub } = require('./notify/events.js');
const { createPushService } = require('./notify/push.js');
const { createPushRelay, createPushDedup } = require('./notify/push-relay.js');
const { createAsksStore } = require('./notify/asks.js');
const { createNotifier } = require('./notify/notifier.js');
const { createAskAlertRegistry } = require('./notify/ask-alert-registry.js');
const { canonicalAskAlert } = require('./notify/ask-alert-identity.js');
const { createEventFeed } = require('./notify/event-feed.js');
const { createEventFeedHistory } = require('./notify/event-feed-history.js');
const { buildEnvelope } = require('./notify/event-feed-producers.js');
const { createEventFeedRoutes } = require('./notify/event-feed-routes.js');
const eventFeedAcl = require('./notify/event-feed-acl.js');
const { createEventFeedClient } = require('./notify/event-feed-client.js');
const { createAskReceipts } = require('./notify/ask-receipts.js');
const { createAskAnswerService } = require('./notify/ask-answer-service.js');
const { createEventFeedAsksRoutes } = require('./notify/event-feed-asks-routes.js');
const { createEventFeedNoticesRoutes } = require('./notify/event-feed-notices-routes.js');
const { createNoticeDismissals } = require('./notify/notice-dismissals.js');
const { createAskRelay } = require('./notify/ask-relay.js');
const { createNoticeRelay } = require('./notify/notice-relay.js');
const { createNoticeDismissalQueue, createNoticeDismissalDrainer } = require('./notify/notice-dismissal-queue.js');
const { createImportedDismissalDrainer } = require('./notify/imported-dismissals.js');
const { createAskSlotVerifier } = require('./nodes/ask-slot-verifier.js');
const { readFederationEventsEnabled } = require('./config.js');

function sanitizeReplyLabel(raw) {
  return String(raw === undefined || raw === null ? 'human' : raw)
    .replace(/[\x00-\x1f\x7f\]]/g, '').slice(0, 32) || 'human';
}
const { notifyRoutes, createClosureFanout } = require('./notify/routes.js');
const { createClosureRetryQueue } = require('./notify/closure-retry.js');
const { createNpmUpdater } = require('./update/manager.js');
const { createDiagnostics } = require('./diagnostics/store.js');
const { createDropCounter } = require('./ws/drop-counter.js');
const { diagnosticsRoutes } = require('./diagnostics/routes.js');
const vlNodeStore = require('./vl-nodes/store.js');
const { createBroker: createVlNodeBroker } = require('./vl-nodes/broker.js');
const { publicRoutes: vlNodePublicRoutes, apiRoutes: vlNodeApiRoutes } = require('./vl-nodes/routes.js');
const { vlNodeV3Routes } = require('./vl-nodes/v3-routes.js');

// has-session senza -S: la politica unica del socket vuole il default
// configurato, quindi il client non vede mai un TMUX ereditato.
const { tmuxClientEnv } = require('./runtime/env.js');
function sessionExists(tmuxBin, name) {
  if (typeof name !== 'string' || !/^[\w.@%:+-]{1,128}$/.test(name)) return false;
  try { execFileSync(tmuxBin, ['has-session', '-t', `=${name}`], { stdio: 'ignore', env: tmuxClientEnv() }); return true; }
  catch (_) { return false; }
}

function uiBuildVersion(distDir) {
  try {
    const x = JSON.parse(require('node:fs').readFileSync(path.join(distDir, 'version.json'), 'utf8'));
    return typeof x.version === 'string' ? x.version : null;
  } catch (_) { return null; }
}

// I defaults del bridge ws vengono dalla config del server. E' una funzione a
// se' perche' il cablaggio sia verificabile senza montare una sessione tmux.
function wsBridgeDefaults(cfg = {}) {
  const terminal = cfg.terminal && typeof cfg.terminal === 'object' ? cfg.terminal : {};
  return {
    readonlyDefault: cfg.readonlyDefault,
    tmuxBin: cfg.tmuxBin,
    outputRingBytes: terminal.outputRingBytes || undefined,
    captureLines: terminal.captureLines || undefined,
  };
}

const DISARM_HOOKS = new WeakMap();

const ALLOWED_SHUTDOWN_REASONS = new Set([
  'programmatic',
  'signal',
  'sigterm',
  'sigint',
  'server-close',
  'startup-error',
  'exit',
  'boot-abort',
  'after-direct-close',
  'test-drain',
  'forced-test',
  'rejected-fleet',
  'same-deadline',
  'first',
]);

const ALLOWED_FLEET_STATUSES = new Set([
  'completed',
  'completed_with_residues',
  'pending_timeout',
  'init_error',
  'skipped',
  'close_unavailable',
  'close_error',
  'close_timeout',
  'unknown',
]);

const ALLOWED_CLOSURE_CODES = new Set([
  'CONNECTIONS_FORCED',
  'SERVER_CLOSE_TIMEOUT',
  'WSS_CLOSE_ERROR',
  'LISTENER_CLOSE_ERROR',
  'FLEET_PENDING_TIMEOUT',
  'FLEET_INIT_ERROR',
  'FLEET_UNRESOLVED',
  'FLEET_CLOSE_UNAVAILABLE',
  'FLEET_CLOSE_ERROR',
  'FLEET_CLOSE_TIMEOUT',
  'AFTER_DRAIN_HOOK_ERROR',
  'AFTER_DRAIN_HOOK_TIMEOUT',
  'SHUTDOWN_BUDGET_EXHAUSTED',
  'LOCAL_SERVICE_CLOSE_ERROR',
  'DISARM_ERROR',
  'LOCAL_SERVICE_TIMEOUT',
  'FLEET_UNKNOWN_CODE',
  'FLEET_UNKNOWN_STATUS',
  'OPS_DRAIN_TIMEOUT',
  'MUTATIONS_DRAIN_TIMEOUT',
  'BROKER_CLOSE_TIMEOUT',
  'LEASE_CLOSE_ERROR',
  'WRITER_LOCK_HELD',
  'WRITER_LOCK_RELEASE_FAILED',
  'CLAIM_DRAIN_TIMEOUT',
  'CLAIM_BUDGET_EXHAUSTED',
  'CLAIM_ACTIVE',
  'CONSUMER_UNATTESTED',
  'CLAIM_DISARMED',
  'RUNTIME_DISARMED',
  'UPDATE_HANDOFF',
  'UPDATE_IN_PROGRESS',
]);

function normalizeShutdownReason(raw) {
  return typeof raw === 'string' && ALLOWED_SHUTDOWN_REASONS.has(raw) ? raw : 'unknown';
}

function normalizeFleetCodes(rawCodes) {
  if (rawCodes === undefined || rawCodes === null) return { codes: [], unknownCount: 0 };
  if (!Array.isArray(rawCodes)) return { codes: ['FLEET_UNKNOWN_CODE'], unknownCount: 1 };
  const out = [];
  let unknownCount = 0;
  for (const raw of rawCodes) {
    if (typeof raw === 'string' && ALLOWED_CLOSURE_CODES.has(raw)) {
      out.push(raw);
    } else {
      unknownCount += 1;
      out.push('FLEET_UNKNOWN_CODE');
    }
  }
  return { codes: out, unknownCount };
}

function normalizeFleetStatus(rawStatus, fleetQuiescent) {
  if (rawStatus === undefined || rawStatus === null) {
    return { status: fleetQuiescent ? 'completed' : 'completed_with_residues', unknownStatus: false };
  }
  if (typeof rawStatus === 'string' && ALLOWED_FLEET_STATUSES.has(rawStatus)) {
    return { status: rawStatus, unknownStatus: false };
  }
  return { status: 'unknown', unknownStatus: true };
}

// Private frozen copy of the fleet's raw close outcome for the owned
// cleanup attest: ONLY the typed fields the proof needs, captured once at
// resolution time. A missing or wrongly typed value stays null — never a
// backfilled default — and the caller's object is never frozen or mutated
// to be sanitized. Later mutations of the fleet's own record cannot change
// what qualifies as the original attestation.
function captureFleetRawForAttest(fRes) {
  const bool = (v) => (typeof v === 'boolean' ? v : null);
  const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
  const srcClaims = (fRes.claims && typeof fRes.claims === 'object' && !Array.isArray(fRes.claims))
    ? fRes.claims
    : null;
  return Object.freeze({
    disarmed: bool(fRes.disarmed),
    disarmedBeforeWait: bool(fRes.disarmedBeforeWait),
    quiescent: bool(fRes.quiescent),
    timedOut: bool(fRes.timedOut),
    budgetExhausted: bool(fRes.budgetExhausted),
    activeOpsRemaining: count(fRes.activeOpsRemaining),
    canCleanupOwnedResources: bool(fRes.canCleanupOwnedResources),
    codes: Array.isArray(fRes.codes) ? Object.freeze(fRes.codes.slice()) : null,
    claims: Object.freeze({
      idle: bool(srcClaims && srcClaims.idle),
      timedOut: bool(srcClaims && srcClaims.timedOut),
      activeCount: count(srcClaims && srcClaims.activeCount),
      attestedActive: count(srcClaims && srcClaims.attestedActive),
      unattestedCount: count(srcClaims && srcClaims.unattestedCount),
      drainExpired: bool(srcClaims && srcClaims.drainExpired),
    }),
  });
}

function registerServerDisarmHook(server, fn) {
  const registrar = server && DISARM_HOOKS.get(server);
  if (typeof registrar === 'function') return registrar(fn);
  return null;
}

function createServer(opts = {}) {
  const nowMono = typeof opts.nowMono === 'function' ? opts.nowMono : () => performance.now();
  const setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : setTimeout;
  const clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : clearTimeout;
  const shutdownBudgetDefaultMs = Number.isSafeInteger(opts.shutdownBudgetMs) && opts.shutdownBudgetMs >= 0
    ? opts.shutdownBudgetMs : 1500;
  let admissionClosed = false;
  let disarmedAtMono = null;
  const stoppedLocalSteps = new Set();
  const everFailedLocalSteps = new Set();
  let localCloseErrors = 0;
  let disarmErrors = 0;
  const pendingLocalCloseOps = [];
  let localCloseOpsAwaited = false;
  let stoppedEventRecorded = false;
  let serverClosedEventSeen = false;
  let closePromise = null;
  let activeDeadlineMono = null;
  let lastShutdownOutcome = null;
  const closeStartListeners = new Set();
  const disarmHooks = new Set();

  function onCloseStart(fn) {
    if (typeof fn !== 'function') return () => {};
    if (closePromise) {
      try { fn(activeDeadlineMono); } catch (_) {}
      return () => {};
    }
    closeStartListeners.add(fn);
    return () => { closeStartListeners.delete(fn); };
  }
  const askReverseVerifier = createAskSlotVerifier();
  const cfg = loadConfig(opts);
  // Diagnostica del lease: sink ESPLICITO per il solo sottosistema lease, cablato
  // qui (percorso del servizio) e consumato dal provider/manager. Non e' il
  // cfg.log globale e non vive nel config JSON: la funzione resta in memoria.
  // Default: una riga redatta sul canale standard, con il trasporto protetto
  // anche dal guasto asincrono (modulo lease-log).
  if (typeof opts.leaseLog === 'function') cfg.leaseLog = opts.leaseLog;
  else cfg.leaseLog = createDefaultWrite();
  if (opts.leaseDetail === true) cfg.leaseDetail = true;
  // UNA istanza per server: trattiene le attach federate quando il client cade,
  // cosi' chi torna con la stessa identita' riprende dal buffer. I parametri
  // vengono dalla config del server, non da valori cablati.
  const hubAttaches = federation.createHubAttachStore({
    graceMs: cfg.terminal && cfg.terminal.hubGraceMs,
    ringBytes: cfg.terminal && cfg.terminal.outputRingBytes,
    maxAttaches: 8,
  });
  assertLoopback(cfg.bind);
  // Token holder LIVE: requireToken/verify leggono tokenStore.get()
  // ad ogni richiesta, cosi' una rotazione via Settings API invalida il VECCHIO token
  // (401) e attiva il NUOVO (200) SENZA restart. Prima il token era catturato una volta
  // allo startup e restava valido fino al restart manuale.
  const tokenHolder = { value: loadOrCreateToken(cfg.tokenPath) };
  const tokenStore = {
    get: () => tokenHolder.value,
    reload: () => { tokenHolder.value = loadOrCreateToken(cfg.tokenPath); return tokenHolder.value; },
  };
  const proxySockets = new Set();
  // wss viene creato piu' sotto; closeSessions lo raggiunge a request-time (mai durante
  // createServer) to close active WS sessions on token rotation.
  let wss = null;
  const ptyGrace = createPtyGraceStore({
    graceMs: cfg.ptyGraceMs,
    maxSessions: cfg.ptyGraceMaxSessions,
    maxMemoryBytes: cfg.ptyGraceMaxMemoryBytes,
  });
  const closeSessions = () => {
    if (wss) {
      for (const ws of wss.clients) { try { ws.close(4001, 'token rotated'); } catch (_) { /* best-effort */ } }
    }
    for (const socket of proxySockets) { try { socket.destroy(); } catch (_) {} }
    proxySockets.clear();
  };
  const watcher = createOutboxWatcher({ root: cfg.filesRoot });
  // server e' creato piu' sotto (http.createServer); lo dichiariamo qui perche' le
  // closure localPort/localCredential dei router federation lo riferiscono lazy, al
  // request time. localPort DEVE leggere la porta effettiva (server.address().port)
  // e non cfg.port: in test (listen(0) su porta random) o dopo fallback EADDRINUSE,
  // cfg.port non coincide con la porta reale e il proxy federation locale puntava
  // alla porta sbagliata (bug reale: 401/"unauthorized" dal servizio su cfg.port).
  let server = null;
  const previews = createPreviewSampler(cfg.tmuxBin);
  // Seam di test per l'esistenza di una sessione: senza, un test sullo scope
  // dell'attach non discrimina, perche' ogni sessione risulta assente e il
  // rifiuto arriverebbe comunque — un verde che non prova nulla.
  const sessionExistsImpl = cfg.sessionExistsSeam || ((name) => sessionExists(cfg.tmuxBin, name));
  // MCP bridge (notify/ask/push): lo stato vive accanto al token (dirname del
  // tokenPath = ~/.nexuscrew di default) cosi' le istanze isolate via opts/env
  // nei test NON scrivono mai nella home reale. Tutto lazy: vapid.json/asks.json
  // nascono al primo uso, non allo startup.
  const notifyDir = cfg.notifyDir || path.dirname(cfg.tokenPath);
  // READONLY come floor anche dentro il push service: niente generazione
  // VAPID ne' cleanup subscription quando il server e' readonly.
  const bridgeReadonly = () => (cfg.readonlyDefault === true || process.env.NEXUSCREW_READONLY === '1');
  const eventsHub = createEventsHub();
  const pushSvc = createPushService({
    dir: notifyDir, webpushImpl: cfg.webpushImpl,
    readonly: bridgeReadonly, maxSubs: cfg.pushMaxSubs, lookupImpl: cfg.pushLookupImpl,
  });
  // OS alerts for IMPORTED notifications: the same push service (endpoint/DNS/
  // SSRF checks, 404/410 cleanup, READONLY floor) with its OWN queue, its own
  // alert budget and a durable (owner, eventId) registry — an event already
  // alerted never rings twice, across a replay or a restart. It is fed only by
  // the import hub below, so a local emission never takes this path.
  const askAlertRegistry = createAskAlertRegistry({ filePath: path.join(notifyDir, 'ask-alerts.json') });
  const pushRelay = createPushRelay({
    alertRegistry: askAlertRegistry,
    pushDedup: createPushDedup({ filePath: path.join(notifyDir, 'push-relay-dedup.json') }),
    send: (payload) => pushSvc.sendToAll(payload),
    log: opts.log || console.log,
  });
  const asksStore = createAsksStore({ dir: notifyDir });
  const ownerAskScope = createOwnerAskScope(cfg);
  // --- Event feed (owner side) -------------------------------------------------
  // The notifier stays the single emission point; the feed is a SIDE EFFECT of
  // a local emission, never a separate path. Federated ingress and feed import
  // call deliverOnly(): local delivery that does NOT re-enter the publisher —
  // an imported event can never be re-exported, so A→B→A dies by construction.
  const notifierBase = createNotifier({ hub: eventsHub, push: pushSvc, alertRegistry: askAlertRegistry });
  const feedHistory = createEventFeedHistory({
    filePath: path.join(notifyDir, 'event-feed-history.json'),
  });
  // Notices the OWNER cleared: ids and timestamps only, expiring with the
  // history they filter. This is what makes a cleanup true on every device —
  // the owner's snapshot stops carrying the entry, so a reload cannot revive it.
  const noticeDismissals = createNoticeDismissals({
    filePath: path.join(notifyDir, 'notice-dismissals.json'),
  });
  // Kill switch: strict boolean, read FRESH on every use so flipping it in
  // config.json acts on live streams without a restart.
  const eventsEnabled = () => readFederationEventsEnabled({ configJsonPath: cfg.configPath, federationEventsEnabled: cfg.federationEventsEnabled });
  const eventFeed = createEventFeed({
    log: opts.log || console.log,
    // A heartbeat is also a revoke checkpoint: grants re-read without events.
    validatePeer: (peerNodeId) => {
      if (eventsEnabled() !== true) return false;
      const st = nodesStore.loadStore(nodesPath);
      const grants = st ? eventFeedAcl.peerGrants(st, peerNodeId) : null;
      return !!(grants && grants.configured && grants.eventsAccess === true);
    },
  });
  // Durable receipts + the ONE answer cycle shared by the local route and the
  // federated ask surface. The closure event flows through the notifier
  // wrapper so the feed gets a qualified ask-closed envelope.
  const askReceipts = createAskReceipts({ filePath: path.join(notifyDir, 'ask-receipts.json') });
  // Recapito della chiusura di un ask verso i peer che ne hanno un alias.
  // Assegnato piu' sotto, quando esistono dispatcher e topologia; l'hook lo
  // legge a runtime, quindi la dichiarazione in avanti basta.
  let closureFanout = null;
  // Recapito recuperabile della chiusura (lato owner): la voce si crea dove
  // esiste il fan-out, ma la coda serve prima, sulla lettura degli ask.
  let closureRetry = null;
  const askAnswerService = createAskAnswerService({
    asks: asksStore,
    submit: opts.askSubmit || (async (session, text) => {
      let cell;
      try {
        const fleet = await fleetP;
        const statusFn = fleet && (typeof fleet.cellStatus === 'function' ? fleet.cellStatus : fleet.status);
        const status = fleet && fleet.available === true && typeof statusFn === 'function' ? await statusFn.call(fleet) : null;
        if (!status || status.available !== true || !Array.isArray(status.cells)) {
          return { outcome: 'failed-pre-paste', submitted: false, reason: 'fleet-unavailable' };
        }
        cell = publicCells(status, apiNodeId()).find(entry => entry.tmuxSession === session);
      } catch (_) { return { outcome: 'failed-pre-paste', submitted: false, reason: 'fleet-unavailable' }; }
      if (!cell) {
        if (!sessionExistsImpl(session)) return { outcome: 'failed-pre-paste', submitted: false, reason: 'session-unavailable' };
        // Manual tmux sessions keep the existing paste-only answer contract.
        const pasted = await pasteToSession(cfg.tmuxBin, session, text);
        return { outcome: pasted ? 'pasted-not-submitted' : 'delivery-unknown', submitted: false };
      }
      if (!cell.active || !cell.engine) return { outcome: 'failed-pre-paste', submitted: false, reason: 'cell-unavailable' };
      // Same submission as cell messages; operator draft in the composer may be submitted.
      return submitToSession(cfg.tmuxBin, session, text, { engine: cell.engine });
    }),
    receipts: askReceipts,
    // La chiusura esce da QUI: e' il punto in cui OGNI transizione autorevole
    // passa — risposta e scarto, rotta locale e rotta federata. Emetterla dalle
    // due route locali lasciava fuori proprio il caso normale, la risposta che
    // arriva da un altro nodo. Il fan-out e' lo stesso dell'andata e NON parte
    // per un ask importato: la chiusura di quello la decide il suo owner.
    onClosure: (kind, info) => {
      try {
        const ask = asksStore.get(info.askId);
        const ownerAskTs = ask && (ask.originNode ? ask.ownerAskTs : ask.ts);
        notifier.emitRaw({ type: kind, id: info.askId,
          ...(Number.isSafeInteger(ownerAskTs) && ownerAskTs > 0 ? { ownerAskTs } : {}) });
      } catch (_) {}
      try {
        const ask = asksStore.get(info.askId);
        if (ask && !ask.originNode && closureFanout) {
          return closureFanout.dispatch({
            askId: info.askId, ownerAskTs: ask.ts,
            outcome: kind === 'ask-dismissed' ? 'dismissed' : 'answered',
            session: (ask && ask.session) || info.cellSession,
          });
        }
      } catch (_) {}
      return null;
    },
    labelPrefix: sanitizeReplyLabel(cfg && cfg.replyLabel),
  });
  const feedSignatures = new Map(); // peerNodeId -> grant signature last seen
  const apiOwnerId = () => (nodesStore.loadStore(nodesPath) || {}).nodeId || null;

  function publishEnvelopeToPeers(envelope) {
    if (eventsEnabled() !== true) {
      eventFeed.invalidateAll('events-disabled');
      return;
    }
    const store = nodesStore.loadStore(nodesPath);
    if (!store) return;
    for (const node of store.nodes) {
      if (!node || node.direction !== 'inbound' || !node.nodeId) continue;
      const grants = eventFeedAcl.peerGrants(store, node.nodeId);
      const usable = grants && grants.configured && grants.eventsAccess === true;
      if (!usable) {
        // Lost the grants: the view dies BEFORE anything else is served.
        if (eventFeed.status(node.nodeId)) {
          eventFeed.invalidatePeer(node.nodeId, 'revoked');
          eventFeed.disablePeer(node.nodeId);
          feedSignatures.delete(node.nodeId);
        }
        continue;
      }
      const seen = feedSignatures.get(node.nodeId);
      if (seen !== undefined && seen !== grants.signature) {
        eventFeed.invalidatePeer(node.nodeId, 'grants-changed');
      }
      feedSignatures.set(node.nodeId, grants.signature);
      if (!eventFeedAcl.allowsEnvelope(grants, envelope)) continue;
      // Per-peer projection BEFORE the ring: a node frame may carry cell
      // lists, and a hidden cell never reaches the peer's view in any form
      // (no names, no counts) — node events do not bypass cell visibility.
      let projected = envelope;
      if (envelope.scope === 'node' && Array.isArray(envelope.frame && envelope.frame.cells)) {
        projected = {
          ...envelope,
          frame: { ...envelope.frame, cells: eventFeedAcl.projectCells(grants, envelope.frame.cells) },
        };
      }
      try {
        if (!eventFeed.status(node.nodeId)) eventFeed.enablePeer(node.nodeId);
        eventFeed.publish(node.nodeId, projected);
      } catch (_) { /* one peer's budget never blocks the others */ }
    }
  }

  // Local emission → envelope + durable history + per-peer publication.
  function recordAndPublish({ producer, cellId, payload }) {
    const ownerId = apiOwnerId();
    if (!ownerId) return null;
    let envelope;
    try {
      envelope = buildEnvelope({ type: producer, payload, ownerId, cellId, now: Date.now });
    } catch (e) {
      try { diagnostics.record('warn', 'notify', 'EVENT_FEED_PRODUCER_REFUSED', String(e.message || e), { producer }); } catch (_) {}
      return null;
    }
    try { feedHistory.record(envelope); } catch (_) { /* history degrades, notify still lives */ }
    publishEnvelopeToPeers(envelope);
    return envelope;
  }

  function cellIdForFrame(frame) {
    try { return cellIdFromTmuxSession(frame && frame.session); } catch (_) { return null; }
  }

  const notifier = {
    // Local emission: UI + push + feed. `federated: true` is an INTERNAL flag
    // of the caller, never a body field — a remote notify cannot ask to be
    // treated as local.
    async emit(frame, opts = {}) {
      const result = await notifierBase.emit(frame);
      if (opts.federated !== true) {
        const cellId = cellIdForFrame(frame);
        recordAndPublish({
          producer: cellId ? 'notify' : 'notify-node',
          cellId,
          payload: { ...frame, ts: Date.now() },
        });
      }
      return result;
    },
    // Raw UI frames: ask cards and their closures carry the ask id into the
    // feed so both sides see the same object.
    emitRaw(frame) {
      const out = notifierBase.emitRaw(frame);
      try {
        if (frame && frame.type === 'ask' && frame.ask) {
          const ask = frame.ask;
          const cellId = ownerAskScope.cellForSession(ask.session);
          if (cellId) {
            recordAndPublish({
              producer: 'ask', cellId,
              payload: { askId: ask.id, revision: ask.revision || 0, question: ask.question, options: ask.options, session: ask.session, askTs: ask.ts, ts: Date.now() },
            });
          }
        } else if (frame && (frame.type === 'ask-answered' || frame.type === 'ask-dismissed')) {
          const all = asksStore.list({ open: false }).concat(asksStore.list({ open: true }));
          const ask = all.find((a) => a && a.id === frame.id);
          const cellId = ask ? ownerAskScope.cellForSession(ask.session) : null;
          if (cellId) {
            recordAndPublish({
              producer: 'ask-closed', cellId,
              payload: { askId: frame.id, askTs: ask.ts, revision: (ask && ask.revision) || 0, outcome: frame.type === 'ask-dismissed' ? 'dismissed' : 'answered', ts: Date.now() },
            });
          }
        }
      } catch (_) { /* the local raw frame must not fail because of the feed */ }
      return out;
    },
    // Delivery-only: federated ingress and feed import land here. NO history,
    // NO publisher — an imported event is never re-exported.
    async deliverOnly(frame) { return notifierBase.emit(frame); },
    deliverOnlyRaw(frame) {
      if (frame.type === 'ask' && frame.ask && frame.ask.ownerId) {
        eventFeedClient.rememberLiveAsk(frame.ask.ownerId, frame.ask);
      }
      // An authenticated owner closure must reach the SAME exported view the
      // live ask entered, even when the store alias was already closed or
      // absent: a fresh page rebuilds its cards from that view. scope:'local'
      // is a local dismissal, not the owner speaking — it keeps its own path.
      if ((frame.type === 'ask-answered' || frame.type === 'ask-dismissed')
        && frame.ownerId && frame.ownerAskId && frame.scope !== 'local') {
        eventFeedClient.applyOwnerClosure(frame.ownerId, frame.ownerAskId, {
          ownerAskTs: Number.isSafeInteger(frame.ownerAskTs) && frame.ownerAskTs > 0 ? frame.ownerAskTs : undefined,
          outcome: frame.type === 'ask-answered' ? 'answered' : 'dismissed',
        });
      }
      return notifierBase.emitRaw(frame);
    },
    publishState: (producer, payload) => recordAndPublish({ producer, cellId: null, payload }),
  };
  const diagnostics = opts.diagnostics || createDiagnostics();
  // Contatore cadute WS (rolling 10 min): alimenta i meta dei log di bridge.
  const wsDropCounter = createDropCounter();
  const updater = opts.updateManager || createNpmUpdater({
    currentVersion: VERSION,
    home: cfg.home || os.homedir(),
    enabled: cfg.autoUpdate === true,
    readonly: bridgeReadonly(),
    diagnostics,
    nowMono,
    setTimer,
    clearTimer,
    ...(cfg.updateSeams || {}),
  });
  const attachedWs = new Map(); // ws -> session (per il push dei frame files)
  const ensureTmuxProtection = () => requireSharedTmuxProtection(cfg.tmuxBin, {
    enabled: cfg.protectSharedTmuxServer !== false,
    home: cfg.home || os.homedir(),
  });
  // selectProvider sceglie UNA volta (startup) builtin|disabled e ritorna
  // {mode,reason,fleet}; routes consumano il .fleet,
  // quindi fleetP resta una Promise<Fleet> (createServer non diventa async).
  // L'owner identity e' la stessa fonte autorevole del node store usata dalle
  // route API: nessuna cella puo dichiararla dal body.
  const nodesPath = cfg.nodesPath || nodesStore.defaultNodesPath(cfg.home || os.homedir());
  const identityOwnerInstanceId = () => (nodesStore.loadStore(nodesPath) || {}).nodeId || null;
  // Private conservation of the provider's own classification: a provider
  // that RESOLVED and was positively classified disabled/off is the only
  // origin that can ever attest the Fleet's absence. An injected fleetP
  // keeps no provenance and never earns that attestation. The public
  // projection to .fleet below is unchanged.
  let fleetAbsenceProvenance = null;
  const fleetP = opts.fleetP || selectProvider({ ...cfg, ensureTmuxProtection, identityOwnerInstanceId, diagnostics }).then((p) => {
    if (p && p.mode === 'disabled') fleetAbsenceProvenance = 'disabled';
    return p.fleet;
  });
  let resolvedFleet = null;
  let fleetSettled = false;
  let fleetCloseDeadlineMono = null;
  let lateFleetNeedsClose = false;
  let fleetCloseForwarded = false;
  let fleetDisarmCalled = false;
  function disarmFleetOnce(fleetObj) {
    if (fleetDisarmCalled || !fleetObj || typeof fleetObj !== 'object' || typeof fleetObj.disarm !== 'function') {
      return;
    }
    fleetDisarmCalled = true;
    try { fleetObj.disarm(); } catch (_) { disarmErrors += 1; }
  }
  function forwardFleetCloseOnce(fleetObj, dlMono, { late = false } = {}) {
    if (fleetCloseForwarded || !fleetObj || typeof fleetObj !== 'object' || typeof fleetObj.close !== 'function') {
      return null;
    }
    fleetCloseForwarded = true;
    disarmFleetOnce(fleetObj);
    const closeP = Promise.resolve().then(() => fleetObj.close({ deadlineMono: dlMono }));
    if (late) {
      closeP.then(
        (res) => {
          const isOk = Boolean(res && res.quiescent === true && res.timedOut !== true);
          try {
            diagnostics.record(
              isOk ? 'info' : 'warn',
              'server',
              isOk ? 'FLEET_LATE_CLOSE_OK' : 'FLEET_LATE_CLOSE_INCOMPLETE',
              isOk ? 'Late fleet close completed quiescently' : 'Late fleet close completed non-quiescently',
              { quiescent: isOk, timedOut: Boolean(res && res.timedOut === true) },
            );
          } catch (_) {}
        },
        () => {
          try {
            diagnostics.record(
              'warn',
              'server',
              'FLEET_LATE_CLOSE_ERROR',
              'Late fleet close failed',
              { quiescent: false, timedOut: false },
            );
          } catch (_) {}
        },
      );
    } else {
      closeP.catch(() => {});
    }
    return closeP;
  }
  const fleetTrackP = Promise.resolve(fleetP).then(
    (fleet) => {
      fleetSettled = true;
      resolvedFleet = fleet === undefined ? null : fleet;
      if (lateFleetNeedsClose && resolvedFleet && resolvedFleet.available !== false) {
        forwardFleetCloseOnce(resolvedFleet, fleetCloseDeadlineMono, { late: true });
      } else if (admissionClosed && resolvedFleet) {
        disarmFleetOnce(resolvedFleet);
      }
      return resolvedFleet;
    },
    () => {
      fleetSettled = true;
      return { __fleetRejected: true };
    },
  );

  // Multi-node: nodes.json e' la fonte dati. Il proxy risolve <name>
  // -> {localPort, token} leggendo lo store ad ogni richiesta (fresh: rotazione
  // token / add-remove nodi visibili senza restart). token MAI redatto qui: e'
  // il valore che il proxy inietta upstream, non esce mai verso il browser.
  const vlNodesPath = cfg.vlNodesPath || vlNodeStore.defaultPath(cfg.home || os.homedir());
  const vlNodeBroker = opts.vlNodeBroker || createVlNodeBroker();
  const vlOwnerId = () => (nodesStore.loadStore(nodesPath) || {}).nodeId || null;
  // fetch usata dai probe di salute federati (iniettabile nei test); default globale.
  const healthFetch = cfg.fetchImpl || fetch;
  const topologyCachePath = cfg.topologyCachePath || topologyCache.defaultPath(cfg.home || os.homedir());
  const decksPath = cfg.decksPath || decksStore.defaultDecksPath(cfg.home || os.homedir());
  const prefsPath = cfg.prefsPath || prefsStore.defaultPrefsPath(cfg.home || os.homedir());
  const proxyReadonly = () => (cfg.readonlyDefault === true || process.env.NEXUSCREW_READONLY === '1');
  const audioHome = cfg.home || os.homedir();
  // Stato audio ancorato alla directory del token (come notifyDir): server,
  // Settings e bridge MCP devono guardare gli stessi file anche quando un test
  // isola l'istanza fuori dalla home reale.
  const audioCfg = {
    home: audioHome,
    tokenPath: cfg.tokenPath,
    audioConsentPath: cfg.audioConsentPath,
    audioGroupsPath: cfg.audioGroupsPath,
    audioBridgeSecretPath: cfg.audioBridgeSecretPath || path.join(notifyDir, 'audio-bridge.key'),
  };
  // Segreto per-processo della prova di hop federata: vive solo in memoria, non
  // e' su disco e nessuna API lo espone. Serve a distinguere l'ultimo hop di una
  // route federata da un POST diretto di chi possiede il token della UI.
  const hopSecret = createHopSecret();
  const audioNonceCache = createNonceCache();
  let reverseSlotListeners = null;
  let reversePortCloseErrors = 0;
  async function closeReversePortChecked(localPort) {
    if (!reverseSlotListeners || typeof reverseSlotListeners.closePort !== 'function') return false;
    try {
      return await reverseSlotListeners.closePort(localPort);
    } catch (_) {
      reversePortCloseErrors += 1;
      return false;
    }
  }
  const rotatableReverse = new Map(); // node -> Map("port:generation", tracked listener/supervisor)
  const reverseWatchers = new Map();
  const reverseGraceTimers = new Set();
  const reverseRotationInFlight = new Set();
  const pendingLocalOps = new Set();
  let localAsyncOpErrors = 0;
  function trackLocalAsyncOp(promise) {
    const p = Promise.resolve(promise);
    p.catch(() => {});
    const settledOp = p.then(
      () => {
        pendingLocalOps.delete(settledOp);
        return { ok: true };
      },
      () => {
        localAsyncOpErrors += 1;
        pendingLocalOps.delete(settledOp);
        return { ok: false };
      },
    );
    pendingLocalOps.add(settledOp);
    return p;
  }
  function resolveNode(name) {
    const st = nodesStore.loadStore(nodesPath);
    if (!st) return null;
    const node = nodesStore.getNode(st, name);
    if (!node) return null;
    return { localPort: node.localPort, token: node.token || null, hostOnly: node.publishRemote === true };
  }

  const runtimePort = () => (server && server.address() ? server.address().port : cfg.port);
  let tunnelsStarted = false;
  function reverseKey(remotePort, generation) { return `${remotePort}:${generation}`; }
  function nodeReverseEntries(name) { return rotatableReverse.get(name) || new Map(); }
  async function startRotatableReverse(node, { slot = node?.reversePool?.activeSlot, generation = null } = {}) {
    if (admissionClosed || !reverseSlotListeners || node.shared !== true || !node.reversePool || !node.acceptToken || !node.nodeId) return null;
    const active = node.reversePool.slots[slot];
    const expectedGeneration = generation === null ? active?.generation : generation;
    if (!active || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1) throw new Error('reverse pool slot non valida');
    const entries = nodeReverseEntries(node.name);
    const key = reverseKey(active.port, expectedGeneration);
    const existing = entries.get(key);
    if (existing) return existing;
    // Il listener prova la PROPRIA identita' a chi compone la sfida, e l'altro
    // capo la costruisce con l'id di QUESTA installazione (probeReverseOwner usa
    // `peer.nodeId`, cioe' noi visti da lui). `node.nodeId` e' invece l'id del
    // nodo REMOTO — lo store lo impone, rifiutando come self-reference una voce
    // il cui nodeId eguagli il proprio. Registrarlo faceva firmare due tuple
    // diverse ai due capi: la prova non tornava mai e Share si spegneva con un
    // errore definitivo, non ritentabile.
    const localInstanceId = (nodesStore.loadStore(nodesPath) || {}).nodeId || null;
    // Fail-closed: senza identita' locale il listener nascerebbe con una prova
    // che nessuno puo' validare. Meglio non aprirlo che aprirlo indimostrabile.
    if (!localInstanceId || admissionClosed) return null;
    const listener = await reverseSlotListeners.open({
      nodeName: node.name, remotePort: active.port, generation: expectedGeneration,
      instanceId: localInstanceId, secret: node.acceptToken,
    });
    if (admissionClosed) {
      await closeReversePortChecked(listener.localPort);
      return null;
    }
    let launched = nodesTunnel.startReverseForward({
      home: cfg.home || os.homedir(), node, remotePort: active.port, generation: expectedGeneration,
      targetPort: listener.localPort, spawnImpl: cfg.tunnelSpawnImpl, spawnSyncImpl: cfg.tunnelSpawnSyncImpl,
      sshBin: cfg.sshBin, logFd: cfg.tunnelLogFd,
    });
    if (!launched.started && launched.reason === 'already running') {
      const stopped = nodesTunnel.stopTunnel({ home: cfg.home || os.homedir(), name: nodesTunnel.reverseTunnelName(node.name, active.port, expectedGeneration) });
      if (!stopped.stopped) {
        await closeReversePortChecked(listener.localPort);
        throw new Error(stopped.reason || 'supervisor reverse preesistente non attribuibile');
      }
      if (admissionClosed) {
        await closeReversePortChecked(listener.localPort);
        return null;
      }
      launched = nodesTunnel.startReverseForward({
        home: cfg.home || os.homedir(), node, remotePort: active.port, generation: expectedGeneration,
        targetPort: listener.localPort, spawnImpl: cfg.tunnelSpawnImpl, spawnSyncImpl: cfg.tunnelSpawnSyncImpl,
        sshBin: cfg.sshBin, logFd: cfg.tunnelLogFd,
      });
    }
    if (!launched.started && launched.reason !== 'already running') {
      await closeReversePortChecked(listener.localPort);
      throw new Error(launched.reason || 'reverse slot supervisor non avviato');
    }
    if (admissionClosed) {
      nodesTunnel.stopTunnel({ home: cfg.home || os.homedir(), name: nodesTunnel.reverseTunnelName(node.name, active.port, expectedGeneration) });
      await closeReversePortChecked(listener.localPort);
      return null;
    }
    const tracked = { ...listener, remotePort: active.port, generation: expectedGeneration };
    entries.set(key, tracked);
    rotatableReverse.set(node.name, entries);
    if (!admissionClosed && slot === node.reversePool.activeSlot && node.reversePool.verification === 'verified') {
      ensureReverseWatcher(node.name);
    }
    return tracked;
  }
  async function stopRotatableReverse(name, { remotePort = null, generation = null } = {}) {
    const entries = rotatableReverse.get(name);
    if (!entries) {
      if (!Number.isInteger(remotePort) || !Number.isSafeInteger(generation)) return false;
      const result = nodesTunnel.stopTunnel({ home: cfg.home || os.homedir(), name: nodesTunnel.reverseTunnelName(name, remotePort, generation) });
      return result.stopped || ['no pidfile', 'stale (pid dead)'].includes(result.reason);
    }
    const selected = [...entries.values()].filter((entry) => (remotePort === null || entry.remotePort === remotePort)
      && (generation === null || entry.generation === generation));
    // Il valore di ritorno significa "TUTTE le entry selezionate sono spente in
    // modo dimostrabile". Durante la grace di una rotazione ne coesistono due:
    // dichiarare successo perche' UNA e' stata chiusa lascerebbe l'altra viva
    // mentre chi chiama registra il canale come privato.
    const outcomes = [];
    for (const existing of selected) {
      const result = nodesTunnel.stopTunnel({ home: cfg.home || os.homedir(), name: nodesTunnel.reverseTunnelName(name, existing.remotePort, existing.generation) });
      outcomes.push(result);
      // If we cannot prove ownership we neither signal nor close the listener:
      // the channel is quarantined for diagnostics rather than broken by us.
      if (!reverseRotation.stopWasDemonstrated(result)) continue;
      entries.delete(reverseKey(existing.remotePort, existing.generation));
      await closeReversePortChecked(existing.localPort);
    }
    if (!entries.size) rotatableReverse.delete(name);
    if (remotePort === null && generation === null) {
      const watcher = reverseWatchers.get(name);
      if (watcher) clearInterval(watcher);
      reverseWatchers.delete(name);
    }
    // La decisione vive in `summarizeStops` (funzione pura, testabile senza
    // processi): successo solo se qualcosa e' stato spento E niente e' rimasto
    // in quarantena. Il caso "nessuna entry" resta false come prima: non si
    // puo' dimostrare nulla.
    return reverseRotation.summarizeStops(outcomes).allClosed;
  }
  async function verifyRotatablePool(node) {
    if (admissionClosed) return { verified: false, code: 'disarmed' };
    const pool = node?.reversePool;
    if (!pool || !node.shared || !node.token || !node.nodeId) return { verified: false, code: 'reverse-pool-not-ready' };
    // Fermarsi al primo slot che non si prova nasconde quali altri fossero
    // sani: l'esito e' identico (servono tutti per 'verified'), ma la diagnosi
    // no. Chi guarda deve poter distinguere "un solo slot non risponde" da
    // "non risponde nessuno", perche' sono due guasti diversi.
    const proven = [];
    for (let slot = 0; slot < pool.slots.length; slot += 1) {
      if (admissionClosed) break;
      const candidate = pool.slots[slot];
      let temporary = false;
      try {
        await startRotatableReverse(node, { slot, generation: candidate.generation });
        if (admissionClosed) break;
        temporary = slot !== pool.activeSlot;
        await federation.verifyHubPoolSlot({ node, slot, generation: candidate.generation, fetchImpl: healthFetch });
        proven.push({ slot, proven: true });
      } catch (error) {
        proven.push({ slot, proven: false, code: error && error.code });
      } finally {
        if (temporary) await stopRotatableReverse(node.name, { remotePort: candidate.port, generation: candidate.generation });
      }
    }
    if (admissionClosed) return { verified: false, code: 'disarmed' };
    const current = nodesStore.loadStoreStrict(nodesPath);
    const fresh = nodesStore.getNode(current, node.name);
    if (!fresh?.reversePool) return { verified: false, code: 'reverse-pool-missing' };
    const outcome = reverseRotation.summarizePoolVerification(proven, fresh.reversePool.slots.length);
    const { verifiedSlots, verification, failures } = outcome;
    const updatedPool = { ...fresh.reversePool, verifiedSlots, verification };
    nodesStore.atomicWriteStore(nodesPath, nodesStore.setNodeReversePool(current, fresh.name, updatedPool));
    diagnostics.record(verification === 'verified' ? 'info' : 'warn', 'reverse-pool',
      verification === 'verified' ? 'REVERSE_POOL_VERIFIED' : 'REVERSE_POOL_UNVERIFIABLE',
      verification === 'verified' ? 'Reverse pool verified' : 'Reverse pool could not be fully verified',
      { node: fresh.name, verifiedSlots: verifiedSlots.length, slots: fresh.reversePool.slots.length,
        ...(failures.length ? { failedSlots: failures } : {}) });
    // Un pool non verificato non e' solo un'etichetta: la rotazione automatica
    // RIFIUTA di partire senza tutti gli slot provati (scelta deliberata, vedi
    // rotateRotatableReverse) e il watcher non viene nemmeno armato. Detto
    // altrimenti: l'autoriparazione del canale reverse resta SPENTA, e finora
    // nessuno lo diceva. Va dichiarato, non dedotto da un aggettivo.
    if (verification !== 'verified') {
      diagnostics.record('warn', 'reverse-pool', 'REVERSE_POOL_ROTATION_INACTIVE',
        'Automatic reverse rotation is not active: the pool is not fully verified',
        { node: fresh.name, verifiedSlots: verifiedSlots.length, slots: fresh.reversePool.slots.length });
    }
    if (verification === 'verified') ensureReverseWatcher(fresh.name);
    return { verified: verification === 'verified', verification, verifiedSlots, ...(failures.length ? { failures } : {}) };
  }
  async function settleRotatableGrace(name, generation) {
    if (admissionClosed) return;
    const current = nodesStore.loadStoreStrict(nodesPath);
    const node = nodesStore.getNode(current, name);
    const pool = node?.reversePool;
    if (!pool || pool.rotation?.phase !== 'switched' || pool.activeGeneration !== generation) return;
    const old = pool.slots[pool.rotation.oldSlot];
    const stopped = await stopRotatableReverse(name, { remotePort: old.port, generation: pool.rotation.oldGeneration });
    if (!stopped) {
      diagnostics.record('warn', 'reverse-pool', 'REVERSE_POOL_OLD_QUARANTINED', 'Old reverse slot was not attributable for shutdown', { node: name, slot: pool.rotation.oldSlot });
      return;
    }
    if (admissionClosed) return;
    try {
      await federation.settleHubPoolSlot({ node, generation, fetchImpl: healthFetch });
      if (admissionClosed) return;
      const freshStore = nodesStore.loadStoreStrict(nodesPath);
      const fresh = nodesStore.getNode(freshStore, name);
      const settled = fresh?.reversePool && reverseRotation.settleGrace(fresh.reversePool, { now: Date.now() + 1 });
      if (settled) nodesStore.atomicWriteStore(nodesPath, nodesStore.setNodeReversePool(freshStore, name, settled));
    } catch (_) {
      diagnostics.record('warn', 'reverse-pool', 'REVERSE_POOL_GRACE_PENDING', 'Reverse pool grace settlement pending', { node: name });
    }
  }
  async function reconcileRotatablePool(node) {
    if (admissionClosed || !node?.reversePool || node.shared !== true) return node;
    try {
      const result = await federation.getHubPoolStatus({ node, fetchImpl: healthFetch });
      if (admissionClosed) return node;
      const remote = nodesStore.parseReversePool(result && result.pool);
      if (!remote || remote.base !== node.reversePool.base) throw new Error('stato pool remoto non valido');
      const current = nodesStore.loadStoreStrict(nodesPath);
      const fresh = nodesStore.getNode(current, node.name);
      if (!fresh?.reversePool) return node;
      if (JSON.stringify(fresh.reversePool) === JSON.stringify(remote)) return fresh;
      const updated = nodesStore.setNodeReversePool(current, fresh.name, remote);
      nodesStore.atomicWriteStore(nodesPath, updated);
      diagnostics.record('info', 'reverse-pool', 'REVERSE_POOL_RECONCILED', 'Reverse pool reconciled from hub generation', {
        node: fresh.name, slot: remote.activeSlot, generation: remote.activeGeneration,
      });
      return nodesStore.getNode(updated, fresh.name);
    } catch (_) {
      // The saved local generation remains authoritative while the private
      // path is down. This is a retryable reconciliation, never a reason to
      // stop a healthy existing slot or invent a new one.
      return node;
    }
  }
  async function rotateRotatableReverse(name) {
    if (admissionClosed || reverseRotationInFlight.has(name)) return { status: admissionClosed ? 'disarmed' : 'already-running' };
    reverseRotationInFlight.add(name);
    try {
      const now = Date.now();
      let current = nodesStore.loadStoreStrict(nodesPath);
      let node = nodesStore.getNode(current, name);
      const pool = node?.reversePool;
      if (!node || node.shared !== true || !pool || pool.verification !== 'verified'
        || !Array.isArray(pool.verifiedSlots) || pool.verifiedSlots.length !== pool.slots.length) {
        return { status: 'skipped', reason: 'pool-not-verified' };
      }
      if (Number.isSafeInteger(pool.lastAutoRotationAt) && now - pool.lastAutoRotationAt < 10 * 60 * 1000) {
        return { status: 'skipped', reason: 'rate-limited' };
      }
      const slot = reverseRotation.nextReadySlot(pool);
      if (!Number.isInteger(slot)) {
        diagnostics.record('error', 'reverse-pool', 'REVERSE_POOL_EXHAUSTED', 'No verified reverse slot remains', { node: name });
        return { status: 'skipped', reason: 'pool-exhausted' };
      }
      const lease = await federation.reserveHubPoolSlot({ node, slot, fetchImpl: healthFetch });
      if (admissionClosed) {
        if (lease && lease.leaseId) {
          await federation.abortHubPoolSlot({ node, leaseId: lease.leaseId, fetchImpl: healthFetch }).catch(() => {});
        }
        return { status: 'disarmed' };
      }
      if (lease.slot !== slot || !Number.isSafeInteger(lease.generation) || typeof lease.leaseId !== 'string') {
        throw new Error('hub reverse lease non valida');
      }
      const prepared = reverseRotation.prepareRotation(pool, {
        slot, now, leaseId: lease.leaseId,
        leaseMs: Math.max(1, Math.min(60_000, Number(lease.expiresAt) - now)),
      });
      if (!prepared || prepared.rotation.generation !== lease.generation) throw new Error('lease reverse non coerente con il pool locale');
      prepared.lastAutoRotationAt = now;
      current = nodesStore.updateNode(current, name, { reversePool: prepared });
      nodesStore.atomicWriteStore(nodesPath, current);
      node = nodesStore.getNode(current, name);
      const candidate = node.reversePool.slots[slot];
      try {
        await startRotatableReverse(node, { slot, generation: candidate.generation });
        if (admissionClosed) throw new Error('server disarmed during reverse rotation');
        const committedRemote = await federation.commitHubPoolSlot({ node, leaseId: lease.leaseId, fetchImpl: healthFetch });
        if (admissionClosed) {
          await stopRotatableReverse(name, { remotePort: candidate.port, generation: candidate.generation });
          return { status: 'disarmed' };
        }
        const committed = reverseRotation.commitRotation(node.reversePool, { leaseId: lease.leaseId, now, graceMs: Math.max(0, Number(committedRemote.graceUntil) - now) });
        if (!committed || committed.activeGeneration !== committedRemote.generation) throw new Error('commit reverse non coerente');
        committed.lastAutoRotationAt = now;
        const afterStore = nodesStore.loadStoreStrict(nodesPath);
        nodesStore.atomicWriteStore(nodesPath, nodesStore.setNodeReversePool(afterStore, name, committed));
        if (!admissionClosed) {
          const delay = Math.max(0, committed.rotation.graceUntil - Date.now()) + 50;
          const timer = setTimeout(() => {
            reverseGraceTimers.delete(timer);
            if (admissionClosed) return;
            trackLocalAsyncOp(settleRotatableGrace(name, committed.activeGeneration));
          }, delay);
          timer.unref?.();
          reverseGraceTimers.add(timer);
        }
        diagnostics.record('warn', 'reverse-pool', 'REVERSE_POOL_SWITCHED', 'Reverse pool switched after verified conflict', { node: name, slot, generation: committed.activeGeneration });
        return { status: 'switched', slot, generation: committed.activeGeneration };
      } catch (error) {
        await federation.abortHubPoolSlot({ node, leaseId: lease.leaseId, fetchImpl: healthFetch }).catch(() => {});
        await stopRotatableReverse(name, { remotePort: candidate.port, generation: candidate.generation });
        const failedStore = nodesStore.loadStoreStrict(nodesPath);
        const failedNode = nodesStore.getNode(failedStore, name);
        const quarantined = failedNode?.reversePool && reverseRotation.quarantineSlot(failedNode.reversePool, { slot });
        if (quarantined) {
          quarantined.verification = 'invalidated'; quarantined.verifiedSlots = []; quarantined.lastAutoRotationAt = now;
          nodesStore.atomicWriteStore(nodesPath, nodesStore.setNodeReversePool(failedStore, name, quarantined));
        }
        diagnostics.record('error', 'reverse-pool', 'REVERSE_POOL_CANDIDATE_FAILED', 'Reverse candidate failed; pool invalidated', { node: name, slot });
        throw error;
      }
    } finally { reverseRotationInFlight.delete(name); }
  }
  function ensureReverseWatcher(name) {
    if (admissionClosed || reverseWatchers.has(name)) return;
    const timer = setInterval(() => {
      if (admissionClosed || reverseRotationInFlight.has(name)) return;
      const current = nodesStore.loadStore(nodesPath);
      const node = current && nodesStore.getNode(current, name);
      const pool = node?.reversePool;
      if (!node || node.shared !== true || !pool || pool.verification !== 'verified') return;
      const active = pool.slots[pool.activeSlot];
      const state = nodesTunnel.readTunnelState(cfg.home || os.homedir(), nodesTunnel.reverseTunnelName(name, active.port, pool.activeGeneration));
      if (state.phase === 'degraded') {
        trackLocalAsyncOp(rotateRotatableReverse(name).catch(() => {}));
      }
    }, 5000);
    timer.unref?.();
    reverseWatchers.set(name, timer);
  }
  function startManagedTunnels() {
    if (admissionClosed || tunnelsStarted) return;
    tunnelsStarted = true;
    const st = nodesStore.loadStore(nodesPath);
    const configured = ((st && st.nodes) || [])
      .filter((node) => node.direction !== 'inbound')
      .map((node) => node.name);
    const reconcile = cfg.reconcileTunnelSupervisorsImpl || nodesTunnel.reconcileTunnelSupervisors;
    const recovered = reconcile({ home: cfg.home || os.homedir(), configuredNames: configured });
    for (const failure of recovered.failed || []) {
      process.stderr.write(`[nexuscrew] orphan tunnel cleanup failed for ${failure.name}: ${failure.reason}\n`);
      diagnostics.record('warn', 'tunnel', 'TUNNEL_CLEANUP_FAILED', 'Tunnel cleanup failed', {
        node: failure.name, state: 'cleanup-failed',
      });
    }
    // Exactly one connection per configured hub. Legacy `roles.node` /
    // rendezvous data is migration-only and never starts a second hidden SSH
    // process. Publishing this device is the optional -R on its outbound link.
    for (const node of (st && st.nodes) || []) {
      if (admissionClosed) break;
      if (node.direction !== 'inbound' && node.autostart === true) {
        const tr = nodesTunnel.startForward({
          home: cfg.home || os.homedir(), node, localAppPort: runtimePort(),
          spawnImpl: cfg.tunnelSpawnImpl, spawnSyncImpl: cfg.tunnelSpawnSyncImpl,
          sshBin: cfg.sshBin, logFd: cfg.tunnelLogFd,
        });
        if (!tr.started && tr.reason !== 'already running') {
          process.stderr.write(`[nexuscrew] peer ${node.name} autostart failed: ${tr.reason || 'unknown'}\n`);
          diagnostics.record('warn', 'tunnel', 'TUNNEL_AUTOSTART_FAILED', 'Tunnel autostart failed', {
            node: node.name, state: 'failed', transport: node.transport || 'auto',
          });
        } else {
          diagnostics.record('info', 'tunnel', 'TUNNEL_READY', 'Tunnel is ready', {
            node: node.name, state: tr.reason === 'already running' ? 'existing' : 'started', transport: node.transport || 'auto',
          });
          if (admissionClosed || !(node.token && node.acceptToken && node.nodeId)) continue;
          // `shared` in nodes.json e' lo stato desiderato. Una riconciliazione
          // asincrona chiude la finestra di crash tra write locale e ACK hub
          // senza ritardare il listen del server.
          const reconcileShare = cfg.reconcilePeerShareImpl || federation.reconcilePeerShare;
          if (node.shared === true) {
            trackLocalAsyncOp(Promise.resolve(node.reversePool ? reconcileRotatablePool(node) : node).then((effectiveNode) => {
              if (admissionClosed) return null;
              if (effectiveNode?.reversePool?.rotation?.phase === 'switched') {
                const delay = Math.max(0, effectiveNode.reversePool.rotation.graceUntil - Date.now()) + 50;
                const timer = setTimeout(() => {
                  reverseGraceTimers.delete(timer);
                  if (admissionClosed) return;
                  trackLocalAsyncOp(settleRotatableGrace(effectiveNode.name, effectiveNode.reversePool.activeGeneration));
                }, delay);
                timer.unref?.();
                reverseGraceTimers.add(timer);
              }
              return effectiveNode?.reversePool ? startRotatableReverse(effectiveNode) : null;
            }).then(() => {
              if (admissionClosed) return null;
              return reconcileShare({
                node, shared: true, fetchImpl: healthFetch,
                healthAttempts: 3, notifyAttempts: 3, delayMs: 200,
              });
            }).catch((e) => {
              process.stderr.write(`[nexuscrew] peer ${node.name} Share reconcile pending: ${String(e && e.message || e).replace(/Bearer\s+\S+/gi, 'Bearer ***')}\n`);
            }));
          } else {
            const runRevoke = cfg.runShareRevokeBootImpl || federation.runShareRevokeBoot;
            trackLocalAsyncOp(Promise.resolve(runRevoke({
              node, nodesPath, fetchImpl: healthFetch, diagnostics,
              reconcileImpl: reconcileShare,
              healthAttempts: 3, notifyAttempts: 3, delayMs: 200,
              ...(Array.isArray(cfg.shareRevokeBackoff) ? { backoff: cfg.shareRevokeBackoff } : {}),
              ...(typeof cfg.shareRevokeDelay === 'function' ? { delay: cfg.shareRevokeDelay } : {}),
            })).catch(() => {
              // The production runner contains failures and records the stable
              // transitions itself. This protects only an injected/custom runner.
              diagnostics.record('error', 'share', 'SHARE_REVOKE_EXHAUSTED',
                'Share OFF reconciliation exhausted', { node: node.name, state: 'exhausted' });
            }));
          }
        }
      }
    }
  }

  const app = express();
  app.use((_req, res, next) => {
    if (!admissionClosed) return next();
    return res.status(503).json({ error: 'shutting down', code: 'SERVER_DISARMED' });
  });
  // CSP frame-ancestors: la
  // pagina dell'app non deve poter essere incorporata in un iframe altrui —
  // clickjacking sul control plane. Ortogonale alla porta pannello: quello
  // difende CHI E' NEL FRAME, questo difende l'app dall'ESSERE il frame.
  app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    next();
  });
  reverseSlotListeners = createReverseSlotListeners({
    app, diagnostics, createServerImpl: cfg.reverseSlotCreateServerImpl,
    // `routeUpgrade` e' hoisted: qui si cattura solo il riferimento, la
    // chiamata avviene quando arriva un upgrade, a server avviato.
    attachUpgrade: (slotServer) => slotServer.on('upgrade', routeUpgrade),
  });
  const distDir = path.join(__dirname, '..', 'frontend', 'dist');
  // no-store on everything (HTML+assets+API): this is a local, token-adjacent tool.
  app.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  // Il panelServer nasce piu' avanti nella stessa funzione: il pairing legge
  // la sua porta VIVA tramite questo ref, risolto a ogni join (pattern dello
  // stesso tipo dell'hoisting di routeUpgrade qui sopra).
  const panelListenerRef = { server: null };
  app.use('/pair', publicPeeringRoutes({
    cfg, nodesPath,
    panelPort: () => {
      const srv = panelListenerRef.server;
      if (!srv || !srv.listening) return null;
      const addr = srv.address();
      return addr && Number.isInteger(addr.port) && addr.port > 0 ? addr.port : null;
    },
  }));
  // VL micro-device nodes use a separate, scoped credential surface.  These
  // routes never accept the NexusCrew UI bearer and expose only pair, poll and
  // self-unpair.  Operator management remains behind /api + federation ACL.
  app.use('/vl-node/v1', vlNodePublicRoutes({
    storePath: vlNodesPath,
    broker: vlNodeBroker,
    ownerId: vlOwnerId,
    cellSubmit: opts.cellSubmit || ((session, text, meta) => submitToSession(cfg.tmuxBin, session, text, {
      engine: meta && meta.engine,
    })),
    fleetP,
    readonly: proxyReadonly,
  }));
  // A VL node enrolled as vl-node-v3 (the link with `ep`) carries its accept
  // token in the body, on its own routes beside the ones of v1.
  app.use('/vl-node/v3', vlNodeV3Routes({
    cfg, storePath: vlNodesPath, broker: vlNodeBroker, ownerId: vlOwnerId,
  }));
  // This route is deliberately outside the bearer-authenticated federation
  // router.  It emits a MAC only on a listener owned by the expected slot and
  // never accepts/sends a bearer to a suspicious loopback listener.
  app.post('/reverse-slot-proof', express.json({ limit: '2kb' }), (req, res) => {
    if (!reverseSlotListeners.respond(req, res)) res.status(404).json({ error: 'reverse slot non disponibile' });
  });

  // Pannello per-cella: inoltra il traffico verso il `panelUrl` di UNA cella
  // LOCALE. La destinazione non arriva mai dal chiamante — si risolve dallo stato
  // della cella — e il token di NexusCrew non prosegue verso il pannello, che e'
  // un servizio terzo e non un nodo. Local-only come /api/live-host: il pass-through
  // /node/<name>/ NON deve portarci un peer qualsiasi (vedi LOCAL_ONLY_PREFIXES in
  // proxy/node-proxy.js). L'attraversamento verso i nodi del proprietario passera'
  // dalla via allowlistata della federazione, dietro il gate di proprieta'.
  async function resolveCellPanel(cellId) {
    const fleet = await fleetP;
    if (!fleet || fleet.available !== true) return null;          // fleet non interrogabile
    const statusFn = typeof fleet.status === 'function' ? fleet.status : fleet.cellStatus;
    if (typeof statusFn !== 'function') return null;
    const st = await statusFn.call(fleet);
    const cells = Array.isArray(st && st.cells) ? st.cells : [];
    // La chiave e' `cell`, non `id`: e' cio' che cellStatus PRODUCE
    // (fleet/runtime.js scrive `cell: c.id`, dove `id` e' il nome interno della
    // definizione). Cercare `c.id` qui non trovava MAI nulla, quindi ogni cella
    // con un pannello configurato rispondeva «pannello non disponibile» — e la
    // UI mostrava una causa col nome sbagliato. Tutti gli altri consumatori di
    // cellStatus usano gia' `c.cell` (cells/routes.js, live-host/bridge.js,
    // live-host/routes.js): questo era l'unico fuori posto.
    const cell = cells.find((c) => c && c.cell === cellId);
    if (!cell) return undefined;                                   // cella sconosciuta
    return typeof cell.panelUrl === 'string' ? cell.panelUrl.trim() : '';
  }
  // Tutte le altre /api dietro Bearer: sul loopback il gate vero è il tunnel,
  // ma il token chiude anche altri processi locali della stessa macchina.
  const api = express.Router();
  // L'INGRESSO al pannello sta PRIMA del requireToken generale: un <iframe> e'
  // una navigazione del browser e non porta header, quindi l'autenticazione
  // qui e' dedicata — Bearer per la PWA, ticket monouso + cookie di visione
  // per l'iframe (proxy/panel-auth.js). Il cookie vale
  // SOLO sul path della cella che lo ha emesso: non e' e non diventa
  // un'autenticazione dell'origine.
  const panelAuth = createPanelAuth({
    verifyToken: (t) => verify(tokenHolder.value, t),
    resolveCellPanel,
    // Senza questo segreto il pannello non saprebbe distinguere la PWA
    // dall'ultimo hop di una route federata — che entra qui col Bearer che il
    // proxy si e' iniettato da se'. E' lo stesso segreto per-processo che
    // firma gli hop di sotto: due valori diversi renderebbero ogni federata
    // 'sospetta', cioe' chiuderebbero il pannello remoto invece di proteggerlo.
    hopSecret: () => hopSecret,
    log: (entry) => diagnostics.record('panel-auth', 'info', entry.outcome, {
      cell: entry.cell, reason: entry.reason, state: entry.outcome,
    }),
  });
  api.use('/panel', panelAuth.panelAuthMiddleware, createPanelProxy({
    resolveCellPanel,
    log: (entry) => diagnostics.record('panel-proxy', 'info', entry.outcome, {
      cell: entry.cell, reason: entry.reason, state: entry.outcome,
    }),
  }));
  // Porta pannello dedicata: un iframe
  // same-origin senza sandbox legge il localStorage del padre — il JS di un
  // pannello ostile puo' prendersi il token e agire come l'operatore. La
  // porta fa parte dell'origin: spostando SOLO il consumo (ticket in query,
  // cookie di visione) su una porta sua, il browser vede un'origin diversa e
  // non c'e' piu' nulla da rubare. Nessuna API di controllo qui, nessun
  // Bearer verificato: l'emissione del ticket resta sopra, dietro
  // requireToken — e' l'unica operazione che richiede provare CHI chiede.
  const panelApp = express();
  panelApp.use((_req, res, next) => {
    if (!admissionClosed) return next();
    return res.status(503).json({ error: 'shutting down', code: 'SERVER_DISARMED' });
  });
  panelApp.use('/panel', panelAuth.consumeMiddleware, createPanelProxy({
    resolveCellPanel,
    log: (entry) => diagnostics.record('panel-proxy', 'info', entry.outcome, {
      cell: entry.cell, reason: entry.reason, state: entry.outcome,
    }),
  }));
  // Qualunque altra cosa (niente /api, niente SPA): 404 secco. Questa porta
  // non ha nient'altro da offrire, e non deve mai imparare a offrirlo per
  // errore — un catch-all che rispondesse con l'app sarebbe esattamente il
  // difetto che questa porta esiste per chiudere.
  panelApp.use((_req, res) => res.status(404).json({ error: 'not found' }));
  const panelServer = http.createServer(panelApp);
  const createPanelV6ServerImpl = typeof cfg.createPanelV6ServerImpl === 'function'
    ? cfg.createPanelV6ServerImpl
    : http.createServer;
  const panelServerV6 = createPanelV6ServerImpl(panelApp);
  panelListenerRef.server = panelServer;
  function routePanelUpgrade(req, socket, head) {
    if (admissionClosed) { try { socket.destroy(); } catch (_e) {} return; }
    let pathname;
    try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; }
    catch (_) { try { socket.destroy(); } catch (_e) {} return; }
    if (!pathname.startsWith('/panel/')) { try { socket.destroy(); } catch (_) {} return; }
    handlePanelUpgrade({
      req, socket, head, resolveCellPanel,
      verifyToken: (t) => verify(tokenHolder.value, t),
      authorize: panelAuth.authorizeUpgrade,
      log: (entry) => diagnostics.record('panel-proxy', 'info', entry.outcome, {
        cell: entry.cell, reason: entry.reason, state: entry.outcome,
      }),
    });
  }
  panelServer.on('upgrade', routePanelUpgrade);
  panelServerV6.on('upgrade', routePanelUpgrade);
  panelServer.on('close', () => { try { panelServerV6.close(); } catch (_) {} });
  // L'ingresso ai pannelli REMOTI ha la stessa malattia dell'iframe locale: la
  // via federata /api/route/<nodi>/_/panel/... sta per finire sotto requireToken
  // e una navigazione del browser non porta header. QUI il ticket non si può
  // validare — è del nodo che lo ha emesso — quindi per le panel-resource
  // federate il requireToken NON si applica: decide il nodo proprietario (gate
  // panelAccess + panelAuth col ticket/cookie, e l'ultimo hop lo riconosce
  // dalla prova di hop: di là il Bearer non apre più il pannello, altrimenti
  // il contenuto uscirebbe per ogni peer con panelAccess senza che nessuno
  // abbia mai preso un ticket). Resta della PWA autenticata l'EMISSIONE: il POST
  // .../panel/<cella>/ticket transita di sotto, col Bearer, come ogni altra /api.
  const panelFederatoRouter = federation.localRouter({
    nodesPath, slotVerifier: askReverseVerifier, localPort: () => (server && server.address() ? server.address().port : cfg.port), localCredential: () => tokenHolder.value, readonly: proxyReadonly,
    hopSecret: () => hopSecret,
  });
  api.use('/route', (req, res, next) => {
    const i = req.url.indexOf('/_/');
    if (i === -1) return next();
    const resource = req.url.slice(i + 2);
    if (!/^\/panel\/[A-Za-z0-9._-]{1,32}(?:\/.*)?$/.test(resource)) return next();
    if (req.method === 'POST' && /^\/panel\/[A-Za-z0-9._-]{1,32}\/ticket\/?$/.test(resource)) return next();
    // The unauthenticated door exists only for a browser frame, which carries no
    // header and arrives on this machine's own listener. It never opens for: a
    // request with ANY Authorization (the local token goes through requireToken like
    // every other /api call; a peer's token is not the owner's); a request that came
    // in on a peer-bound reverse listener; a route that names a host-only peer at
    // any hop. Those fall through to requireToken, whatever the first hop is.
    const onPeerListener = reverseSlotListeners && reverseSlotListeners.isSlotPort(req.socket && req.socket.localPort);
    if (bearerFrom(req) || onPeerListener
      || federation.touchesHostOnly(nodesPath, { route: federation.routeNamesOf(req.url) })) return next();
    panelFederatoRouter(req, res, next);
  });
  api.use(requireToken(tokenStore));
  // Origine per lo scope celle: stessa prova di hop usata da audio e notify.
  // requireCell:false perche' qui interessa QUALE NODO parla, non quale cella
  // dichiari — la cella e' solo attestata e non deve decidere un permesso.
  const cellScopeOrigin = createOriginResolver({
    localNodeId: () => (nodesStore.loadStore(nodesPath) || {}).nodeId || null,
    hopSecret: () => hopSecret,
  });
  const cellScoper = createCellScope({
    nodesPath,
    cellForSession: (session) => cellIdFromTmuxSession(session),
  });
  // Variante SINCRONA per l'upgrade WebSocket: verifica la prova di hop e la
  // catena senza passare dal resolver async. Un upgrade non federato — o con
  // una prova che non regge — resta senza restrizioni, esattamente come una
  // richiesta locale: la prova la costruisce il proxy, un peer non puo' ne'
  // toglierla ne' falsificarla.
  const wsCellScope = (req) => {
    try {
      const headers = (req && req.headers) || {};
      const proof = headers[HOP_HEADER];
      if (!proof) return cellScoper.resolve({ trust: 'local-bridge' });
      const self = (nodesStore.loadStore(nodesPath) || {}).nodeId || null;
      const visited = parseVisitedChain(headers['x-nexuscrew-visited'], self);
      if (!visited) return cellScoper.resolve({ trust: 'federated', visited: [] });
      const ok = verifyHop(hopSecret, {
        method: req.method || 'GET', path: '/ws', visited,
      }, proof);
      if (!ok) return cellScoper.resolve({ trust: 'federated', visited: [] });
      return cellScoper.resolve({ trust: 'federated', visited });
    } catch (_) {
      // Fail-closed: se non si riesce a stabilire l'origine, nessuna sessione.
      return cellScoper.resolve({ trust: 'federated', visited: [] });
    }
  };
  // Scope celle: un punto solo decide cosa un peer federato vede e puo'
  // toccare. Sta qui, prima di ogni route, perche' i canali da cui una cella
  // trapela sono molti e crescono: filtrarli uno per uno significa dimenticarne
  // uno, e un permesso che vale su quasi tutti i canali non e' un permesso.
  // Le richieste locali non lo attraversano: il proprietario della macchina non
  // si limita da solo.
  api.use(createCellScopeGuard({
    nodesPath,
    cellForSession: (session) => cellIdFromTmuxSession(session),
    resolveOrigin: (req) => cellScopeOrigin.resolve(req, { requireCell: false }),
  }));
  // UNO spawn per giro. La list-panes -a del fleet snapshot porta
  // sessioni E supervisori insieme (lib/tmux/list.js), e lo snapshot TMUX
  // viene coalescato entro la finestra (2 s): letture vicine di finestre o
  // client diversi condividono lo stesso giro, chi arriva mentre il giro e'
  // in volo aspetta quello. Oltre la finestra si rilegge. L'ENRICHMENT
  // (outbox, preview, telemetria, attivita) resta fuori dalla cache: sono
  // file che cambiano senza toccare tmux, e restano freschi a ogni lettura.
  const tmuxReads = createTmuxReadWindow(async () => {
    const panesRaw = await listFleetPanes(cfg.tmuxBin);
    const sessions = sessionsFromPanes(panesRaw);
    // La stessa lettura dice chi ha ancora il suo supervisore: campi 0-3
    // delle stesse righe (parsePanes), nessuna seconda chiamata.
    const statiSupervisore = sessions.length ? statiSupervisoreDi(panesRaw) : new Map();
    return { sessions, statiSupervisore };
  }, cfg.sessionsCacheMs);
  api.get('/sessions', async (_req, res) => {
    try {
      const { sessions, statiSupervisore } = await tmuxReads.read();
      const sum = watcher.getSummary();
      const enriched = await Promise.all(sessions.map(async (s) => {
        const sample = await previews.getState(s.name);
        // Pi keeps a static "π - ..." terminal title, so only that client uses
        // the capture fallback. This prevents a quoted "• Working (...)" line
        // inside another agent's transcript from becoming a false positive.
        const piTitle = /^(?:π|pi)(?:\s+-|$)/iu.test(s.paneTitle);
        const statoDelSupervisore = statiSupervisore.get(s.name) || 'assente';
        const working = s.working === true || (piTitle && sample?.working === true);
        return {
          ...s,
          working,
          status: working ? (s.status || sample?.status || '') : '',
          outbox: sum[s.name] || { count: 0, latest: 0 },
          preview: sample?.preview ?? null,
          // Contesto libero e tier usati, dove la cella li pubblica (celle
          // Claude via statusline). Null per tutte le altre — assenza
          // legittima, non un trattino: la riga resta com'era.
          telemetry: leggiTelemetria(cfg.filesRoot, s.name),
          // Stato del turno pubblicato dagli hook della cella: lavora /
          // ferma / attesa. `null` NON e' «ferma»: e' «non verificato» —
          // nessun evento entro la finestra, oppure una cella che non ha questo
          // canale (codex-vl, pi, shell). La UI non deve dedurre «ferma» da un
          // silenzio: e' esattamente l'errore che il titolo del pane fa oggi.
          //
          // E SI LEGGE SOLO SE IL SUPERVISORE DELLA CELLA ESISTE ANCORA. Con
          // `remain-on-exit` (runtime.js) la sessione sopravvive al suo
          // processo: un supervisore ucciso (SIGKILL, OOM) lascia la sessione
          // «attiva», e lo `Stop` con `exit:1` scritto prima resterebbe «ferma»
          // per sempre — mentre non c'e' nessun client a cui quello stato si
          // riferisca. La verita' e' il pane che esegue cell-exec, marcato al
          // lancio: `#{pane_dead}` della sessione riguarda il pane ATTIVO, e con
          // una seconda finestra viva selezionata direbbe «vivo» a supervisore
          // morto (misurato). La decisione completa sta in
          // `lib/tmux/supervisor-pane.js`: qui si passa lo stato del pane e — per
          // il solo caso «nessun marcatore» — il segno `exit:1` del file, che
          // distingue un lancio nuovo con marcatura fallita (non si legge: il
          // suo `Stop` non scadrebbe) da un lancio VECCHIO (si legge, e il
          // lettore fa scadere tutto a 5 minuti). E' quello che evita di
          // mostrare «non verificato» su ogni cella viva di ogni nodo appena
          // aggiornato.
          attivita: statoDelSupervisore === 'vivo'
            ? leggiAttivita(cfg.filesRoot, s.name)
            : (senzaSupervisore(statoDelSupervisore, leggiGenerazione(path.join(cfg.filesRoot, s.name)).uscitaGarantita)
              ? null
              : leggiAttivita(cfg.filesRoot, s.name)),
        };
      }));
      res.json({ sessions: enriched });
    } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });
  api.post('/sessions', express.json({ limit: '4kb' }), async (req, res) => {
    if (proxyReadonly()) return res.status(403).json({ error: 'READONLY: creazione sessione bloccata' });
    try {
      const { name, cwd, preset } = req.body || {};
      await createSession(cfg.tmuxBin, { name, cwd, preset },
        {
          home: os.homedir(), presets: cfg.sessionPresets, ensureProtection: ensureTmuxProtection,
          alternateScreen: cfg.alternateScreen, log: cfg.log,
        });
      res.status(201).json({ created: true, name });
    } catch (e) { res.status(e.status || 500).json({ error: String(e.message || e) }); }
  });
  api.delete('/sessions/:name', async (req, res) => {
    if (proxyReadonly()) return res.status(403).json({ error: 'READONLY: eliminazione sessione bloccata' });
    const name = String(req.params.name || '');
    try {
      const fleet = await fleetP;
      if (isProtectedSession(name, fleet.isCellSession)) {
        return res.status(409).json({ error: 'sessione di cella: usa fleet down' });
      }
      const killed = await killSession(cfg.tmuxBin, name, { ensureProtection: ensureTmuxProtection });
      if (!killed) return res.status(404).json({ error: 'sessione inesistente' });
      res.json({ killed: true });
    } catch (e) { res.status(e.status || 500).json({ error: String(e.message || e) }); }
  });
  api.patch('/sessions/:name/visibility', express.json({ limit: '1kb' }), async (req, res) => {
    if (proxyReadonly()) return res.status(403).json({ error: 'READONLY: classificazione sessione bloccata' });
    const name = String(req.params.name || '');
    try {
      const fleet = await fleetP;
      if (isProtectedSession(name, fleet.isCellSession)) {
        return res.status(409).json({ error: 'sessione di cella: la visibilità tecnica vale solo per sessioni tmux non gestite' });
      }
      res.json(await setSessionVisibility(cfg.tmuxBin, name, req.body?.technical === true));
    } catch (e) { res.status(e.status || 500).json({ error: String(e.message || e) }); }
  });
  // Mappa nome-nodo -> porta pannello inoltrata sul NOSTRO loopback (coppia
  // panel negoziata nel pairing). E' la fonte con cui il frontend mette il
  // frame di una cella REMOTA su un'origin diversa: la lettura e' questa, non
  // /api/nodes, perche' qui non c'e' nessun probe di health federato — la
  // mappa costa quanto la lettura dello store. Un nodo assente dalla mappa e
  // un peer accoppiato prima di questa negoziazione: via storica.
  const nodePanelPorts = () => {
    const st = nodesStore.loadStore(nodesPath);
    const out = {};
    if (st) for (const n of st.nodes) {
      if (n.panelLocalPort !== undefined) out[n.name] = n.panelLocalPort;
    }
    return out;
  };
  // A host-only peer is named only to the readers it is published to; a federated
  // reader is identified by the verified hop proof, never by the bare header.
  const hostOnlyNodesFor = (req) => {
    const st = nodesStore.loadStore(nodesPath);
    const vis = federation.hostOnlyVisibility(nodesPath, req, () => hopSecret);
    if (!st || vis.unreadable) return [];
    return st.nodes.filter((n) => n.publishRemote === true && !vis.hiddenNames.has(n.name)).map((n) => n.name);
  };
  const nodePanelPortsFor = (req) => {
    const out = nodePanelPorts();
    const vis = federation.hostOnlyVisibility(nodesPath, req, () => hopSecret);
    for (const name of vis.hiddenNames) delete out[name];
    if (vis.unreadable) return {};
    return out;
  };
  api.get('/config', (req, res) => res.json({
    readonlyDefault: cfg.readonlyDefault, version: VERSION, uiVersion: uiBuildVersion(distDir),
    bind: cfg.bind, port: cfg.port, panelPort: cfg.panelPort,
    protectSharedTmuxServer: cfg.protectSharedTmuxServer !== false,
    instanceId: (nodesStore.loadStore(nodesPath) || {}).nodeId || null,
    nodePanelPorts: nodePanelPortsFor(req),
    hostOnlyNodes: hostOnlyNodesFor(req),
    presets: ['shell', 'claude', 'codex-vl', 'pi', ...Object.keys(cfg.sessionPresets || {})],
    // i parametri del terminale sono configurabili dal server e leggibili
    // dal client (che ne ha comunque i default iniettabili).
    terminal: cfg.terminal || null,
  }));
  const apiNodeId = () => (nodesStore.loadStore(nodesPath) || {}).nodeId || null;
  const identityMode = cfg.fleetIdentityMode || cfg.fleet?.identity?.mode || 'legacy';
  api.use('/files', filesRoutes({
    cfg,
    sessionExists: (name) => sessionExists(cfg.tmuxBin, name),
    paste: (session, text) => pasteToSession(cfg.tmuxBin, session, text),
    notifier,
    readonly: proxyReadonly,
    fleetP,
    instanceId: apiNodeId,
    identityMode,
  }));
  // MCP bridge: /notify, /push/*, /asks — behind the same Bearer
  // of the /api router; READONLY gate on the mutators inside notifyRoutes.
  // Identita' e instradamento condivisi con l'audio: stessa fonte (node store),
  // stesso segreto di hop, stessa inventory. Due modelli di provenienza
  // divergenti sarebbero un bug latente.
  const federatedNodeId = () => (nodesStore.loadStore(nodesPath) || {}).nodeId || null;
  const federatedPeers = async () => {
    const st = nodesStore.loadStore(nodesPath);
    if (!st) return [];
    const topology = await federation.collectLocalTopology({ nodesPath, cachePath: topologyCachePath, fetchImpl: healthFetch });
    return nodesInventory.buildInventory({
      direct: nodesStore.redactStore(st).nodes,
      topology: topology && Array.isArray(topology.nodes) ? topology.nodes : [],
    });
  };
  // UN SOLO dispatcher per le domande e per le chiusure: sono la stessa strada
  // percorsa in due momenti, e il recapito della chiusura deve usare lo stesso
  // instradamento dell'andata, non una copia con la sua topologia.
  const askDispatcher = createDispatcher({
    localNodeId: federatedNodeId,
    peers: federatedPeers,
    localPort: () => (server && server.address() ? server.address().port : cfg.port),
    localToken: () => tokenHolder.value,
    // 'no-delivery' (-): esito legittimo del target — richiesta accettata
    // ma nessun canale raggiunto (0 UI, 0 push). Senza questa voce forward()
    // lo degraderebbe a 'unknown/unreadable-endpoint-result', nascondendo
    // proprio il silenzio che l'esito esiste per rivelare.
    statuses: new Set(['delivered', 'no-delivery', 'refused', 'unreachable', 'unknown']),
  });
  const askPeerTargets = async () => {
    const list = await federatedPeers();
    const current = nodesStore.loadStoreStrict(nodesPath);
    return (Array.isArray(list) ? list : []).map(peer => ({ ...peer,
      firstHop: current && current.nodes.find(node => node.name === peer.route?.[0]),
    }));
  };
  // Riconciliazione del RICEVENTE: per ogni alias ancora aperto si chiede
  // all'owner quali domande sono ancora aperte. Se l'alias non c'e' piu' la'
  // (l'owner ha risposto o scartato mentre questo nodo era spento), l'alias si
  // chiude qui. E' la via minima al recapito recuperabile: niente coda
  // persistente con backoff, un confronto con la fonte autorevole. Sotto il
  // tetto dello snapshot non si conclude nulla, perche' un'assenza potrebbe
  // essere un taglio della lista e non una chiusura.
  const SNAPSHOT_FULL = 100;
  // Retry programmati della riconciliazione: uno per owner, senza duplicati.
  const reconcileRetryArmed = new Set();
  const reconcileRetryTimers = new Set();
  async function reconcileImportedAsks() {
    if (admissionClosed) return;
    const store = nodesStore.loadStore(nodesPath);
    if (!store) return;
    const open = asksStore.list({ open: true }).filter((a) => a.originNode && a.ownerId && a.ownerAskId);
    if (!open.length) return;
    const byOwner = new Map();
    for (const a of open) {
      if (!byOwner.has(a.ownerId)) byOwner.set(a.ownerId, []);
      byOwner.get(a.ownerId).push(a);
    }
    // Porta unica; SOLO 'ok' è autorevole: uno skip, un pending, una finestra
    // chiusa, un errore o un timeout non chiudono MAI un alias aperto. Su
    // skipped/pending UN tentativo programmato alla scadenza della finestra,
    // per owner, senza duplicati: senza, una GET caduta in finestra lascerebbe
    // la card aperta fino alla prossima lettura dell'operatore.
    for (const [ownerId, aliases] of byOwner) {
      if (admissionClosed) return;
      let door = null;
      try {
        door = eventFeedClient && typeof eventFeedClient.ownerSnapshotAsks === 'function'
          ? await eventFeedClient.ownerSnapshotAsks(ownerId) : null;
      } catch (_) { door = null; }
      if (admissionClosed) return;
      if (!door || door.status !== 'ok') {
        if (!admissionClosed && door && (door.status === 'skipped' || door.status === 'pending') && !reconcileRetryArmed.has(ownerId)) {
          reconcileRetryArmed.add(ownerId);
          const delay = Math.max(250, (door.retryAt || (Date.now() + 1000)) - Date.now());
          const t = setTimer(() => {
            reconcileRetryTimers.delete(t);
            reconcileRetryArmed.delete(ownerId);
            if (admissionClosed) return;
            void reconcileImportedAsks();
          }, delay);
          reconcileRetryTimers.add(t);
          if (t && typeof t.unref === 'function') t.unref();
        }
        continue;
      }
      // 'ok' dalla porta implica asks Array: lo richiede il validatore unico.
      // Se NON lo è, il contratto è rotto — è un bug, non una chiusura: si
      // logga e non si tocca NESSUN alias. Prima il .map() lanciava e la
      // route sopprimeva l'eccezione in silenzio.
      if (!Array.isArray(door.asks)) {
        (opts.log || console.log)(`reconcile-imported-asks: snapshot 'ok' senza asks array per l'owner ${String(ownerId).slice(0, 8)}…: contratto rotto, nessuna chiusura`);
        continue;
      }
      const live = new Set(door.asks.map((x) => String(x.id)));
      if (live.size >= SNAPSHOT_FULL) continue;
      for (const alias of aliases) {
        if (live.has(String(alias.ownerAskId))) continue;
        try {
          const closed = asksStore.closeImported({ ownerId, ownerAskId: alias.ownerAskId, outcome: 'dismissed' });
          if (closed.changed && closed.ask) {
            try { notifier.deliverOnlyRaw({ type: 'ask-dismissed', id: closed.ask.id, ownerId, ownerAskId: closed.ask.ownerAskId,
              ...(Number.isSafeInteger(closed.ask.ownerAskTs) && closed.ask.ownerAskTs > 0 ? { ownerAskTs: closed.ask.ownerAskTs } : {}) }); } catch (_) {}
          }
        } catch (_) { /* un alias non chiudibile non ferma gli altri */ }
      }
    }
  }
  // Assegnato ORA che dispatcher e topologia esistono (l'hook lo legge a runtime).
  closureRetry = createClosureRetryQueue({
    log: opts.log || console.log,
    // Il tentativo nasce DALLA coda: non si riaccoda (sarebbe autoalimentata).
    // `targets` e' l'insieme dei pendenti della voce: il ritentativo va SOLO
    // verso quelli. Senza, ogni ritentativo rimanderebbe la chiusura anche a chi
    // l'ha gia' ricevuta — rumore, non danno, ma nemmeno una coda che sa cosa
    // le manca.
    run: ({ askId, ownerAskTs, outcome, session, targets }) => (closureFanout
      ? closureFanout.dispatch({ askId, ownerAskTs, outcome, session, retryOnFailure: false, targets })
      : Promise.resolve([])),
  });
  closureFanout = createClosureFanout({
    dispatcher: askDispatcher,
    peerTargets: askPeerTargets,
    localNodeId: federatedNodeId,
    log: opts.log || console.log,
    retry: closureRetry,
  });

  api.use(notifyRoutes({
    cfg,
    notifier,
    push: pushSvc,
    asks: asksStore,
    paste: cfg.pasteSeam || ((session, text) => pasteToSession(cfg.tmuxBin, session, text)),
    // Stesso seam dell'attach: i test non devono parlare con tmux vero.
    sessionExists: cfg.sessionExistsSeam || ((name) => sessionExists(cfg.tmuxBin, name)),
    fleetP,
    instanceId: apiNodeId,
    identityMode,
    localNodeId: federatedNodeId,
    // requireCell resta true: una notifica federata porta sempre una cella
    // attestata, che serve ad attribuirla e a calcolarne il budget.
    originResolver: createOriginResolver({
      localNodeId: federatedNodeId,
      hopSecret: () => hopSecret,
    }),
    acl: createAudioAcl({ nodesPath }),
    dispatcher: askDispatcher,
    closureFanout,
    peerTargets: askPeerTargets,
    reconcileImported: reconcileImportedAsks,
    closureRetry,
    federatedRate: createSpeakRateLimiter(),
    answerService: askAnswerService,
    receipts: askReceipts,
    log: opts.log || console.log,
  }));
  // Event feed: the closed SSE/JSON surface, mounted inside the
  // authenticated API. Its own gate demands a proven federated origin and an
  // exact two-hop chain — there is no local fallback.
  api.use('/event-feed/asks', createEventFeedAsksRoutes({
    nodesPath,
    localNodeId: federatedNodeId,
    originResolver: createOriginResolver({
      localNodeId: federatedNodeId,
      hopSecret: () => hopSecret,
    }),
    eventsEnabled,
    asks: asksStore,
    answerService: askAnswerService,
    receipts: askReceipts,
    cellForSession: ownerAskScope.cellForSession,
    readonly: proxyReadonly,
  }));
  // Owner-side notice dismissals: the same action gate and the same chain as
  // the ask write-back, with its own rate instance. Mounted beside the asks,
  // before the feed router, because it is a write-back path of the feed.
  api.use('/event-feed/notices', createEventFeedNoticesRoutes({
    nodesPath,
    localNodeId: federatedNodeId,
    originResolver: createOriginResolver({
      localNodeId: federatedNodeId,
      hopSecret: () => hopSecret,
    }),
    eventsEnabled,
    history: feedHistory,
    dismissals: noticeDismissals,
    // The closure inherits scope and cell of the original notice, so it is
    // delivered to exactly the peers that could see it. It enters the history
    // too: a peer that missed the live frame recovers it from the snapshot,
    // where toRemoteNotice drops it by type.
    closeNotice: ({ scope, cellId, eventId }) => {
      recordAndPublish({
        producer: scope === 'node' ? 'notify-closed-node' : 'notify-closed',
        cellId: scope === 'node' ? null : cellId,
        payload: { eventId, ts: Date.now() },
      });
    },
    readonly: proxyReadonly,
    log: opts.log || console.log,
  }));
  api.use('/event-feed', createEventFeedRoutes({
    nodesPath,
    localNodeId: federatedNodeId,
    originResolver: createOriginResolver({
      localNodeId: federatedNodeId,
      hopSecret: () => hopSecret,
    }),
    eventFeed,
    history: feedHistory,
    noticeDismissals,
    asksStore,
    fleetP,
    cellForSession: ownerAskScope.cellForSession,
    askScopeResolver: ownerAskScope.snapshotResolver,
    eventsEnabled,
    // Il produttore dello snapshot logga la lettura fallita degli asks: senza
    // questo wiring la riga finiva nel noop di default delle routes.
    log: opts.log || console.log,
  }));
  // Client-side subscriber: for every outbound peer the
  // operator flagged eventsReceive, pull the owner's feed (snapshot first),
  // re-emit imported events LOCALLY with owner attribution. Imports never
  // touch the notifier wrapper, so a client never re-exports what it imports.
  // Ask relay (federated asks, client side): the PWA posts here, the relay
  // resolves the owner from the authorized store and forwards with the peer's
  // own pair token. Uncertain outcomes are parked, never retried silently.
  const askRelay = createAskRelay({
    availabilityBinding: dismissalBinding,
    nodesPath, slotVerifier: askReverseVerifier,
    loadStore: () => nodesStore.loadStore(nodesPath),
    peers: federatedPeers,
    localPort: () => (server && server.address() ? server.address().port : cfg.port),
    localToken: () => tokenHolder.value,
    log: opts.log || console.log,
  });
  // Il body va parsato QUI: il router `api` non monta un parser globale, ogni
  // rotta porta il suo (`express.json`) — vedi /sessions, /notify, /asks.
  // Senza, `req.body` e' undefined, il relay legge un body vuoto e risponde
  // Notice dismissals, client half: the relay that carries a dismissal to the
  // owner, the durable queue of the intents that could not be delivered yet, and
  // the drainer that retries them. Same channel as the ask answers (one
  // implementation of the chain), same binding as the imported dismissals: a
  // refusal stays blocked until the pairing to that owner changes.
  const noticeRelay = createNoticeRelay({
    nodesPath, slotVerifier: askReverseVerifier,
    loadStore: () => nodesStore.loadStore(nodesPath),
    peers: federatedPeers,
    localPort: () => (server && server.address() ? server.address().port : cfg.port),
    localToken: () => tokenHolder.value,
    log: opts.log || console.log,
  });
  const noticeDismissalQueue = createNoticeDismissalQueue({
    filePath: path.join(notifyDir, 'notice-dismissal-queue.json'),
  });
  // Durability signal for the operator's answer: the queue honours the intent
  // in memory when the disk refuses the write (that policy stands), but a
  // record that will not survive a restart is NOT the normal durable success,
  // so queued answers declare it instead of looking healthy. Empty = healthy.
  const queueDurability = () => {
    try {
      const st = noticeDismissalQueue.status();
      return st && st.degraded ? { durable: false, degraded: st.degraded } : {};
    } catch (_) { return {}; }
  };
  // One durable record per cleared notice. A refused write keeps the in-memory
  // truth (the intent was honoured here anyway) and only loses durability; a
  // refused enqueue means the intent was NOT recorded, so nothing is left behind.
  function enqueueNoticeDismissals(ownerId, eventIds, syncState) {
    const added = [];
    for (const eventId of eventIds) {
      const queued = noticeDismissalQueue.enqueue({ ownerId, eventId });
      if (!queued.ok) {
        for (const done of added) noticeDismissalQueue.confirm(ownerId, done);
        return false;
      }
      added.push(eventId);
    }
    if (syncState === 'blocked') {
      for (const eventId of eventIds) noticeDismissalQueue.update(ownerId, eventId, { syncState: 'blocked', lastReason: 'unsupported' });
    }
    return true;
  }
  const noticeDismissalDrainer = createNoticeDismissalDrainer({
    queue: noticeDismissalQueue, relay: noticeRelay,
    readonly: proxyReadonly, bindingForOwner: dismissalBinding,
    // Same seam as the feed client's poll: a test (or an installation with its
    // own rhythm) can shorten the retry interval without touching the policy.
    ...(Number.isInteger(cfg.noticeDismissalDrainMs) && cfg.noticeDismissalDrainMs > 0
      ? { intervalMs: cfg.noticeDismissalDrainMs } : {}),
    log: opts.log || console.log,
  });

  // 400 «ownerId, askId e text richiesti» a OGNI richiesta: la risposta
  // federata non ha mai potuto attraversare, e nessun test copriva questa
  // rotta. Difetto preesistente, trovato scrivendo il test del ritorno federato.
  function dismissalBinding(ownerId) {
      const st = nodesStore.loadStore(nodesPath);
      if (!st) return null;
      const direct = st.nodes.filter(node => node.nodeId === ownerId);
      const cached = topologyCache.loadCache(topologyCachePath);
      const route = cached && cached.nodes.find(node => node.instanceId === ownerId)?.route;
      const relevant = direct.length ? direct : st.nodes.filter(node => route && route.includes(node.name));
      return require('node:crypto').createHash('sha256').update(JSON.stringify(relevant.map(node => ({ nodeId: node.nodeId, direction: node.direction,
        shared: node.shared, pairingRevision: node.pairingRevision || 0, localPort: node.localPort, reversePool: node.reversePool,
        configured: accessPresets.grantsOf(node).configured, grants: accessPresets.grantsOf(node).grants }))) + JSON.stringify(route || [])).digest('hex');
  }
  function dismissalPeer(ownerId) {
    const st = nodesStore.loadStore(nodesPath);
    if (!st) return null;
    const direct = st.nodes.filter(node => node.nodeId === ownerId);
    if (direct.length) return direct.length === 1 ? direct[0] : null;
    // A cached route identifies the first hop, never authorizes it or proves
    // an outage. The current local grants and channel are checked separately.
    const cached = topologyCache.loadCache(topologyCachePath);
    const routes = cached && cached.nodes.filter(node => node.instanceId === ownerId);
    if (!routes || routes.length !== 1) return null;
    const first = st.nodes.filter(node => node.name === routes[0].route[0]);
    return first.length === 1 ? first[0] : null;
  }
  function localDismissalEligibility(ownerId, askId) {
    const peer = dismissalPeer(ownerId);
    const storedAlias = asksStore.findImported(ownerId, askId);
    const previous = asksStore.getImportedDismissal(ownerId, askId);
    const view = eventFeedClient.state().views.find(item => item.ownerId === ownerId);
    const feedAsk = view && view.asks.find(item => (item.ownerAskId || item.id) === askId);
    const tsOf = item => { const ts = item && (Object.hasOwn(item, 'ownerAskTs') ? item.ownerAskTs : item.originNode ? null : item.ts); return Number.isSafeInteger(ts) && ts > 0 ? ts : null; };
    let ask = storedAlias || feedAsk, ambiguous = false;
    if (storedAlias && feedAsk) {
      const aliasTs = tsOf(storedAlias), feedTs = tsOf(feedAsk);
      const sameContent = asksStore.askFingerprint(storedAlias) === asksStore.askFingerprint(feedAsk);
      if (aliasTs !== null && feedTs !== null && aliasTs !== feedTs) {
        ask = feedTs > aliasTs ? feedAsk : storedAlias;
        // An older visible feed cannot be acknowledged through a newer closed
        // alias. Its current generation needs an authoritative refresh.
        if (ask === storedAlias && (storedAlias.dismissed || storedAlias.answered)) ambiguous = true;
      }
      else if (!sameContent) ambiguous = true;
      else ask = feedTs !== null && aliasTs === null ? feedAsk : storedAlias;
    }
    // Guards and alias mutation belong only to the selected generation.
    const alias = storedAlias && ask && asksStore.sameImportedGeneration(storedAlias, ask) ? storedAlias : null;
    const grants = peer && accessPresets.grantsOf(peer);
    // The cell comes from what the OWNER resolved (feed or attested origin) and,
    // only for canonical names, from the session; see lib/notify/ask-cell.js. A
    // body field is never consulted: the dismissal request carries no cell.
    // The selected ask keeps its OWN cell. The other source (alias <-> feed card)
    // lends its cell only when it is bound to the same generation by an explicit,
    // equal owner timestamp and the same content: a generation that is unknown
    // on either side is not "the same" for a cell (sameImportedGeneration stays
    // permissive about it, because guards and alias mutation want that). If both
    // sources are authenticated and disagree there is no cell at all.
    const boundToSelected = item => item === ask || (tsOf(item) !== null && tsOf(item) === tsOf(ask)
      && asksStore.askFingerprint(item) === asksStore.askFingerprint(ask));
    const sameAsk = ask && [storedAlias, feedAsk].filter(item => item && boundToSelected(item));
    const cellId = ask ? askCell.resolveAskCellFrom(sameAsk).cellId : previous && previous.cellId;
    const grantsAllowFeed = !!(grants && grants.configured && grants.grants.eventsAccess === true);
    const visible = !!((ask || previous) && cellId && grantsAllowFeed
      && eventFeedAcl.visibilityAllows(grants.grants, cellId));
    // The ask is known and this node may read the owner's feed, but no
    // authenticated source tells which cell it belongs to (a card persisted by an
    // older release, an owner that does not publish the cell): said, not guessed.
    const cellUnresolved = !!(ask && !cellId && grantsAllowFeed);
    const blocked = !!((ask && ask.answered) || (alias && (asksStore.isAnswering(alias.id) || askReceipts.isBlocked(alias.id)))
      || askRelay.state().some(attempt => attempt.ownerId === ownerId && attempt.askId === askId && ['sent', 'uncertain'].includes(attempt.state)));
    const slot = peer && peer.reversePool && peer.reversePool.slots && peer.reversePool.slots[peer.reversePool.activeSlot];
    const unavailable = !!(peer && peer.direction === 'inbound' && (!peer.shared || !slot || !Number.isInteger(slot.port)))
      || askRelay.channelState(ownerId).unavailable;
    return { peer, alias, previous, ask, grants, cellId, visible, cellUnresolved, blocked: blocked || ambiguous, unavailable, ambiguous };
  }
  api.post('/asks-relay', express.json({ limit: '8kb' }), async (req, res) => {
    try {
      const b = req.body || {};
      if (b.action === 'dismiss-local') {
        if (proxyReadonly()) return res.status(403).json({ error: 'READONLY: mutation blocked' });
        if (req.headers[HOP_HEADER]) return res.status(403).json({ error: 'local operator required' });
        if (!b || Array.isArray(b) || Object.keys(b).some(key => !['action', 'ownerId', 'askId'].includes(key))
          || !/^[a-f0-9]{32}$/.test(b.ownerId) || !/^[a-f0-9]{8}$/.test(b.askId) || b.ownerId === federatedNodeId()) {
          return res.status(400).json({ error: 'invalid local dismissal body' });
        }
        try { if (!asksStore.health().readable) return res.status(503).json({ error: 'dismissal store unavailable' }); }
        catch (_) { return res.status(503).json({ error: 'dismissal store unavailable' }); }
        const { peer, alias, previous, ask, grants, cellId, visible, cellUnresolved, unavailable, ambiguous } = localDismissalEligibility(b.ownerId, b.askId);
        if (!visible) {
          if (cellUnresolved) {
            return res.status(409).json({ error: 'the cell of this ask is not known from an authenticated owner source; refresh the owner view', reason: 'cell-unresolved' });
          }
          return res.status(404).json({ error: 'unknown or invisible ask' });
        }
        if (ambiguous) return res.status(409).json({ error: 'ask generation is ambiguous; refresh the owner view', reason: 'generation-ambiguous' });
        if (ask && ask.answered) return res.status(409).json({ error: 'ask already answered', reason: 'answered' });
        if ((alias && (asksStore.isAnswering(alias.id) || askReceipts.isBlocked(alias.id)))
          || askRelay.state().some(attempt => attempt.ownerId === b.ownerId && attempt.askId === b.askId && ['sent', 'uncertain'].includes(attempt.state))) {
          return res.status(409).json({ error: 'answer requires reconciliation', reason: 'delivery-unknown-block' });
        }
        if (!ask && previous) return res.json({ dismissed: true, scope: 'local', ownerSync: previous.syncState === 'blocked' ? 'blocked' : 'pending' });
        // Removing a card from THIS node's view is a local intent: it needs the
        // ask to be visible and quiet, not a permission from the owner. It is
        // persisted durably here (removing is not answering). Only the offline
        // path (owner channel unavailable AND the local reply grant present)
        // queues a sync for when the owner returns; a reachable owner is never
        // queued, whatever this node's own grants say — the owner's denial is
        // what governs the remote closure.
        const out = asksStore.dismissImported({ ownerId: b.ownerId, ownerAskId: b.askId, ask, cellId, retryBinding: dismissalBinding(b.ownerId),
          syncState: unavailable && grants.grants.askReplyAccess === true ? 'pending' : 'blocked' });
        if (!out.ok) return res.status(out.reason === 'dismissal-cap' ? 429 : 503).json({ error: 'local dismissal refused', reason: out.reason });
        notifier.deliverOnlyRaw({ type: 'ask-dismissed', id: alias ? alias.id : b.askId, ownerId: b.ownerId, ownerAskId: b.askId, scope: 'local',
          // UI-only context also distinguishes changed content before the first snapshot.
          askGeneration: { question: ask.question, options: ask.options || [], session: ask.session },
          ownerAskTs: out.record.ownerAskTs, ownerSync: out.record.syncState === 'blocked' ? 'blocked' : 'pending' });
        return res.json({ dismissed: true, scope: 'local', ownerSync: out.record.syncState === 'blocked' ? 'blocked' : 'pending' });
      }
      if (b.action === 'dismiss') {
        const out = await askRelay.relayDismiss({ ownerId: b.ownerId, askId: b.askId });
        // Dismiss CONFERMATO dall'owner (2xx): la view del feed lo dimentica
        // subito — drop + tombstone — che lo stream sia vivo o no. Senza
        // questo, una view stale o gated (resync-exhausted) ripresenta la
        // card a ogni feed-state: la card che l'operatore vede tornare dopo lo scarto.
        if (out.ok && typeof eventFeedClient.dismissConfirmed === 'function') {
          eventFeedClient.dismissConfirmed(b.ownerId, b.askId);
        }
        return res.status(out.ok ? 200 : out.code || 500).json(out.ok ? { dismissed: true } : { error: out.error || 'unknown', reason: out.reason });
      }
      if (b.action === 'verify') {
        const out = await askRelay.verifyStatus({ ownerId: b.ownerId, askId: b.askId, requestId: b.requestId });
        return res.status(out.ok ? 200 : out.code || 500).json(out.ok ? { state: out.state, ownerId: out.ownerId, askId: out.askId, actor: out.actor, receipt: out.receipt } : { error: out.error || 'unknown', reason: out.reason });
      }
      const out = await askRelay.relayAnswer({ ownerId: b.ownerId, askId: b.askId, text: b.text, rid: b.requestId });
      return res.status(out.ok ? 200 : out.code || 500).json({
        ...(out.ok ? { status: out.status, ownerId: out.ownerId, askId: out.askId, actor: out.actor, receipt: out.receipt } : {}),
        requestId: out.requestId || b.requestId,
        ...(out.uncertain ? { uncertain: true, reason: out.reason, originalRequestId: out.originalRequestId } : {}),
        ...(!out.ok && !out.uncertain ? { error: out.error, reason: out.reason } : {}),
      });
    } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });
  // Riconciliazione dopo refresh: gli esiti incerti noti al relay (solo
  // contatori/ID, mai testo) per ricostruire lo stato «verifica» senza reinvii.
  api.get('/asks-relay/capability', async (req, res) => {
    const ownerId = typeof req.query.ownerId === 'string' ? req.query.ownerId : '';
    const askId = typeof req.query.askId === 'string' ? req.query.askId : '';
    if (!/^[a-f0-9]{32}$/.test(ownerId) || !/^[a-f0-9]{8}$/.test(askId)) return res.status(400).json({ error: 'ownerId e askId richiesti' });
    try {
      const remote = await askRelay.replyCapability({ ownerId, askId });
      if (req.query.dismissals !== '1') return res.json(remote);
      const local = localDismissalEligibility(ownerId, askId);
      const mutable = !proxyReadonly() && !req.headers[HOP_HEADER];
      let readable = false;
      try { readable = asksStore.health().readable; } catch (_) {}
      res.json({ ...remote, canDismissRemote: mutable && remote.canReply === true,
        canDismissLocal: mutable && readable && local.visible && !local.blocked });
    }
    catch (_) { res.json({ ownerId, askId, canReply: false, status: 'unreachable' }); }
  });
  api.get('/asks-relay/state', (_req, res) => {
    try { res.json({ attempts: askRelay.state() }); }
    catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });
  // Operator surface for the notice dismissals. LOCAL and authenticated, never in
  // the federation allowlist: the remote surface is the owner's (the routes under
  // /event-feed/notices). The intent is honoured HERE first — the card leaves this
  // node's view — and the owner's copy is either delivered or queued, with the
  // answer saying which.
  api.post('/notices-relay', express.json({ limit: '8kb' }), async (req, res) => {
    try {
      const b = req.body || {};
      if (proxyReadonly()) return res.status(403).json({ error: 'READONLY: mutation blocked' });
      if (req.headers[HOP_HEADER]) return res.status(403).json({ error: 'local operator required' });
      if (!b || Array.isArray(b) || typeof b.action !== 'string') return res.status(400).json({ error: 'invalid notices body' });
      if (b.action === 'dismiss') {
        if (Object.keys(b).some((key) => !['action', 'ownerId', 'eventId'].includes(key))
          || !/^[a-f0-9]{32}$/.test(String(b.ownerId || ''))
          || !/^[0-9a-f-]{36}$/.test(String(b.eventId || ''))
          || b.ownerId === federatedNodeId()) {
          return res.status(400).json({ error: 'invalid local dismissal body' });
        }
        const out = await noticeRelay.relayNoticeDismiss({ ownerId: b.ownerId, eventId: b.eventId });
        if (out.ok) {
          if (typeof eventFeedClient.dismissNoticeConfirmed === 'function') eventFeedClient.dismissNoticeConfirmed(b.ownerId, b.eventId);
          return res.json({ dismissed: true, ...(out.idempotent ? { idempotent: true } : {}), ...(out.gone ? { gone: true } : {}) });
        }
        // The owner is not reachable NOW (or has no such surface at all): the
        // local intent stands, and the queue carries the rest. A reachable owner
        // that REFUSES is never queued — its answer is the decision.
        if (out.transient === true || out.reason === 'unsupported') {
          const queued = noticeDismissalQueue.enqueue({ ownerId: b.ownerId, eventId: b.eventId });
          if (!queued.ok) return res.status(503).json({ error: 'dismissal queue unavailable', reason: queued.reason });
          if (out.reason === 'unsupported') noticeDismissalQueue.update(b.ownerId, b.eventId, { syncState: 'blocked', lastReason: 'unsupported' });
          if (typeof eventFeedClient.dismissNoticeConfirmed === 'function') eventFeedClient.dismissNoticeConfirmed(b.ownerId, b.eventId);
          res.json({ dismissed: true, scope: 'local', ownerSync: out.reason === 'unsupported' ? 'blocked' : 'pending', ...queueDurability() });
          noticeDismissalDrainer.nudge();
          return;
        }
        return res.status(out.code || 500).json({ error: out.error || 'unknown', reason: out.reason });
      }
      if (b.action === 'dismiss-all') {
        if (Object.keys(b).some((key) => !['action', 'owners'].includes(key))
          || !Array.isArray(b.owners) || b.owners.length === 0 || b.owners.length > 100
          || b.owners.some((owner) => !/^[a-f0-9]{32}$/.test(String(owner || '')) || owner === federatedNodeId())) {
          return res.status(400).json({ error: 'invalid dismiss-all body' });
        }
        const results = {};
        for (const ownerId of [...new Set(b.owners)]) {
          // What this node is SHOWING for that owner: the whole visible set is
          // what the operator asked to clear, and it is the set whose local
          // intent has to outlive a reload or a restart of this node.
          const view = (eventFeedClient.state().views || []).find((v) => v.ownerId === ownerId);
          const affected = ((view && view.notifications) || [])
            .map((n) => n && n.eventId).filter((eventId) => typeof eventId === 'string' && eventId !== '');
          const out = await noticeRelay.relayNoticeDismissAll({ ownerId });
          if (out.ok) {
            // The owner took it: its own store stops serving these notices, so
            // the view forgets them here as well, exactly like the single route.
            for (const eventId of affected) eventFeedClient.dismissNoticeConfirmed(ownerId, eventId);
            results[ownerId] = { ok: true, dismissed: out.dismissed || 0 };
            continue;
          }
          // The owner is not reachable NOW (`pending`) or has no notices surface
          // at all (`blocked`): the local intent stands, durably — one queue
          // record per cleared notice is what keeps them out of the view on the
          // next snapshot — and the owner's copy is carried later, or never.
          const localSync = out.reason === 'unsupported' ? 'blocked' : (out.transient === true ? 'pending' : null);
          if (localSync === null) { results[ownerId] = { failed: out.reason || 'refused' }; continue; }
          if (!enqueueNoticeDismissals(ownerId, affected, localSync)) {
            results[ownerId] = { failed: 'queue-unavailable' };
            continue;
          }
          for (const eventId of affected) eventFeedClient.dismissNoticeConfirmed(ownerId, eventId);
          // Queued answers depend on the durable write: a queue that cannot
          // persist says so per owner, instead of looking like the healthy
          // pending/blocked that survives a restart.
          results[ownerId] = localSync === 'blocked'
            ? { blocked: 'unsupported', ...queueDurability() }
            : { pending: affected.length, ...queueDurability() };
          if (localSync === 'pending') noticeDismissalDrainer.nudge();
        }
        return res.json({ results });
      }
      return res.status(400).json({ error: 'azione non riconosciuta' });
    } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });
  api.get('/notices-relay/capability', (req, res) => {
    const ownerId = typeof req.query.ownerId === 'string' ? req.query.ownerId : '';
    if (!/^[a-f0-9]{32}$/.test(ownerId)) return res.status(400).json({ error: 'ownerId richiesto' });
    let canDismiss = false;
    try {
      const st = nodesStore.loadStore(nodesPath);
      const peer = st && (st.nodes || []).find((node) => node && node.nodeId === ownerId);
      const slot = peer && peer.reversePool && Array.isArray(peer.reversePool.slots)
        ? peer.reversePool.slots[peer.reversePool.activeSlot] : null;
      canDismiss = !proxyReadonly() && !req.headers[HOP_HEADER] && !!peer && (
        (peer.direction === 'outbound' && !!peer.token && !!peer.localPort)
        || (peer.direction === 'inbound' && peer.shared === true && peer.askReplyAccess === true
          && peer.eventsAccess === true && peer.cellVisibility !== 'none'
          && !!slot && Number.isInteger(slot.port)));
    } catch (_) { canDismiss = false; }
    res.json({ ownerId, canDismiss });
  });
  // The client re-emits imported events into the local hub (deliverOnly: the
  // notifier is bypassed on purpose). The alert relay hangs off that same call,
  // so ONLY an imported notify can ring this device, and never through the
  // owner-side publisher. READONLY keeps the relay off: its registry is a
  // durable write.
  const importHub = {
    broadcast: (event) => {
      const alert = event && event.type === 'notify' && canonicalAskAlert(event);
      const claim = alert && !bridgeReadonly() ? askAlertRegistry.claim(event, 'ui') : { allowed: true };
      if (claim.allowed) {
        const count = eventsHub.broadcast(event);
        if (alert && !bridgeReadonly()) askAlertRegistry.complete(event, 'ui', count);
      }
      if (!bridgeReadonly()) pushRelay.considerImported(event);
    },
  };
  try { nodesStore.migrateAdminReception({ filePath: nodesPath, readonly: bridgeReadonly() }); }
  catch (error) {
    if (error?.code !== 'NODES_STORE_MISSING') {
      (opts.log || console.log)(`Admin reception migration skipped: ${error?.code || 'NODES_STORE_UNAVAILABLE'}`);
    }
  }
  const eventFeedClient = createEventFeedClient({
    onViewChanged: ownerId => eventsHub.broadcast({ type: 'feed-state-changed', ownerId }),
    onAuthoritativeAsks: (ownerId, asks) => {
      if (!bridgeReadonly()) for (const ask of asks) askAlertRegistry.adopt(ownerId, ask, ask.ownerAskTs === undefined ? ask.ts : ask.ownerAskTs);
    },
    isAskDismissed: (ownerId, ask) => asksStore.isImportedDismissed(ownerId, ask),
    // A notice this node cleared locally but could not hand to the owner (queued
    // as pending, or blocked for good) must not return to the view: the record in
    // the queue is the node's intent, and it is what survives a restart. The
    // read is the same one the operator's answer is built from.
    isNoticeDismissed: (ownerId, eventId) => {
      try { return noticeDismissalQueue.get(ownerId, eventId) !== null; } catch (_) { return false; }
    },
    onAskClosed: (ownerId, ownerAskId, outcome, ownerAskTs) => asksStore.closeImported({ ownerId, ownerAskId, outcome, ownerAskTs }),
    loadStore: () => nodesStore.loadStore(nodesPath),
    token: () => tokenHolder.value,
    eventsHub: importHub,
    // Gradini del cooldown post-resync-exhausted: default nel client,
    // overridabile da config per test e installazioni particolari.
    resyncCooldownStepsMs: cfg.eventFeedClientResyncCooldownStepsMs,
    // Finestra minima fra snapshot (invariante anti-storm): stessa via.
    minSnapshotIntervalMs: cfg.eventFeedClientMinSnapshotIntervalMs,
    log: opts.log || console.log,
    pollMs: cfg.eventFeedClientPollMs,
  });
  eventFeedClient.start();
  const importedDismissalDrainer = createImportedDismissalDrainer({
    store: asksStore, relay: askRelay, readonly: proxyReadonly, log: opts.log || console.log,
    bindingForOwner: dismissalBinding,
  });

  // Local aggregated read for the UI: connected views only, with the cursor
  // watermark so the first fetch cannot race the live stream. Local
  // authenticated route, NOT in the federation allowlist.
  api.get('/feed-state', (_req, res) => {
    try { res.json(eventFeedClient.state()); }
    catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });

  // Local, authenticated observability for the feed (doctor / nodes show feed
  // it). Deliberately NOT in the federation allowlist: diagnostics stay local.
  api.get('/diagnostics/events', (_req, res) => {
    try {
      // Read-only alert-relay counters for the peers the operator is looking
      // at: numbers and reasons only — never an endpoint, a subscription or a
      // key, and nothing here opens a connection anywhere.
      const relayStatus = pushRelay.status();
      const pushRelaySection = {
        global: { ...relayStatus.counters, queued: relayStatus.queued, active: relayStatus.active },
        byOwner: relayStatus.byOwner,
      };
      const store = nodesStore.loadStore(nodesPath);
      const peers = [];
      if (store) {
        for (const node of store.nodes) {
          if (!node || node.direction !== 'inbound' || !node.nodeId) continue;
          const grants = eventFeedAcl.peerGrants(store, node.nodeId);
          peers.push({
            name: node.name,
            nodeId: node.nodeId,
            accessLabel: grants ? grants.label : 'unknown',
            grants: grants ? {
              eventsAccess: grants.eventsAccess,
              nodeEventsAccess: grants.nodeEventsAccess,
              cellVisibility: grants.cellVisibility,
              cells: grants.cells,
              configured: grants.configured,
            } : null,
            accessRevision: nodesStore.accessRevisionOf(store),
            feed: eventFeed.status(node.nodeId),
          });
        }
      }
      res.json({ enabled: eventsEnabled(), peers, pushRelay: pushRelaySection });
    } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });
  api.use('/fleet', fleetRoutes(fleetP, {
    ...cfg, diagnostics,
    // Fleet state changes are events too: the owner resolves the cell and
    // publishes the normalized delta; grants are applied per peer on publish.
    onFleetStateChange: (delta) => {
      try {
        notifier.publishState('fleet-state', {
          cells: [{ cell: delta && delta.cell, active: delta && delta.active === true }],
          ts: Date.now(),
        });
      } catch (_) { /* observability must never break the action */ }
    },
  }));
  // Fetta 2b: superficie child del lease Live via canale nativo del
  // bridge (HTTP loopback + Bearer). La cella e' derivata dalla sessione; il
  // proof firmato dal verifier per-installazione autorizza refresh/recovery.
  api.use('/lease', leaseRoutes({
    fleetP, readonly: proxyReadonly,
    identityMode,
    // Fonte autorevole del node id: node store vivo, gia condiviso con files,
    // notify e cells. Non e' un dato dichiarato dal chiamante né da cfg.
    instanceId: apiNodeId,
  }));
  // Audio Share. L'identita' del nodo NON e' un campo di cfg: si legge dal node
  // store, la stessa fonte usata da /api/cells e /api/peers. Lo stato Fleet e'
  // asincrono e va atteso: leggerlo come se fosse sincrono lascerebbe la
  // risoluzione dell'origine sempre vuota e la feature morta senza che un test
  // sul router se ne accorga.
  const audioNodeId = () => (nodesStore.loadStore(nodesPath) || {}).nodeId || null;
  // Seam di test per l'adapter: permette di esercitare il percorso completo
  // (route -> gate -> coda -> receipt) sul server REALE senza emettere suono.
  // In produzione resta il probe locale.
  const audioAdapter = cfg.audioAdapterSeam
    || audioAdapters.createAdapter(audioAdapters.detectAdapter({ env: cfg.env || process.env }));
  const audioReceipts = createReceiptStore();
  const audioQueue = createSpeakQueue({
    adapter: audioAdapter,
    // La coda e' l'unica a sapere com'e' finito davvero un enunciato: e' lei ad
    // aggiornare il receipt da `accepted` a spoken/refused/unknown.
    onStatus: (utteranceId, status, reason) => { try { audioReceipts.update(utteranceId, status, reason); } catch (_) {} },
  });
  api.use('/audio', audioRoutes({
    readonly: proxyReadonly,
    localNodeId: audioNodeId,
    fleetP,
    identityMode,
    receiptStore: audioReceipts,
    adapter: audioAdapter,
    queue: audioQueue,
    acl: createAudioAcl({ nodesPath }),
    consent: () => { try { return isAudioConsent(audioCfg, audioHome); } catch (_) { return false; } },
    originResolver: createOriginResolver({
      localNodeId: audioNodeId,
      // Celle Fleet ATTIVE in questo momento, attese davvero.
      activeCells: async () => {
        const fleet = await fleetP;
        if (!fleet || fleet.available !== true || typeof fleet.status !== 'function') return [];
        const st = await fleet.status();
        return Array.isArray(st && st.cells) ? st.cells.map((c) => ({
          cell: c && c.cell, tmuxSession: c && c.tmuxSession,
          active: c && c.active === true && c.tmux !== false,
        })) : [];
      },
      bridgeSecret: () => { try { return loadOrCreateBridgeSecret(bridgeSecretPath(audioCfg, audioHome)); } catch (_) { return null; } },
      hopSecret: () => hopSecret,
      nonceCache: audioNonceCache,
    }),
    dispatcher: createDispatcher({
      localNodeId: audioNodeId,
      peers: async () => {
        const st = nodesStore.loadStore(nodesPath);
        if (!st) return [];
        const topology = await federation.collectLocalTopology({ nodesPath, cachePath: topologyCachePath, fetchImpl: healthFetch });
        return nodesInventory.buildInventory({
          direct: nodesStore.redactStore(st).nodes,
          topology: topology && Array.isArray(topology.nodes) ? topology.nodes : [],
        });
      },
      localPort: () => (server && server.address() ? server.address().port : cfg.port),
      localToken: () => tokenHolder.value,
      // A federated request that terminates here is never re-sent to a host-only
      // peer (checked on the target and route actually resolved, store read now).
      federatedGuard: ({ target, route }) => federation.touchesHostOnly(nodesPath, { target, route }),
    }),
    getGroup: (name) => audioGroups.getGroup(audioCfg, name, audioHome),
  }));
  // One store and one bridge serve the cell directory (the Live entry and the
  // verified label), the live-host routes and the federation forwarder. The
  // registry of Live threads is persisted next to the designation so a restart
  // does not make a living Live look absent.
  const liveHostStore = createLiveHostStore({ filePath: liveHostPath(cfg) });
  const liveRegistry = createLiveThreadRegistry({ filePath: liveThreadsPath(cfg) });
  const liveBridge = createLiveBridge({
    cfg,
    fleetP,
    tokenGet: () => tokenHolder.value,
    filesRoot: cfg.filesRoot,
    log: opts.log || console.log,
    registry: liveRegistry,
  });
  // Startup reconciliation never blocks the server and never throws: it only
  // drops entries the daemon definitely reports as gone.
  Promise.resolve().then(() => liveBridge.reconcile()).catch(() => {});
  api.use('/cells', cellsRoutes({
    fleetP,
    diagnostics,
    instanceId: apiNodeId,
    identityMode,
    submit: opts.cellSubmit || ((session, text, meta) => submitToSession(cfg.tmuxBin, session, text, {
      engine: meta && meta.engine,
    })),
    readonly: proxyReadonly,
    liveEntry: ({ instanceId: id, now: clock }) => buildLiveEntry({
      store: liveHostStore, bridge: liveBridge, fleetP, instanceId: id, now: clock,
    }),
    liveAttest: createLiveAttestation({ registry: liveRegistry, bridge: liveBridge }),
  }));
  // Live host cell: one hostCell per node with CAS. The store
  // lives next to the token (same isolated dir in tests); the proxy refuses
  // /api/live-host via /node (local-only), but the /api/route path routes it
  // behind a per-peer permission denied by default (liveHostAccess).
  // Fetta 3: il ponte risolve il puntamento all'avvio di una Live (POST /bridge
  // nello stesso gruppo, stessa auth, stesso local-only). Isolabile da cfg
  // Spento non crea connessioni e la Live resta standard.
  // One store instance serves both sides of a remote designation: the routes
  // (owner side) and the forwarder that records the pointer to a peer (client
  // side). Two instances over the same file would work, one is honest.
  api.use('/live-host', liveHostRoutes({
    fleetP,
    store: liveHostStore,
    readonly: proxyReadonly,
    bridge: liveBridge,
    // Client side: read the owner's state and forward the bridge resolution to
    // the node the designation points at. Owner side: accept a forwarded
    // resolution behind the same per-peer gate and the same rate limiting as
    // the other federated routes.
    federation: createLiveHostFederation({
      localNodeId: federatedNodeId,
      peers: federatedPeers,
      localPort: () => (server && server.address() ? server.address().port : cfg.port),
      localToken: () => tokenHolder.value,
      // Never designate, query or bridge to a host-only peer, whatever the route.
      ownerGuard: ({ target, route }) => federation.touchesHostOnly(nodesPath, { target, route }),
    }),
    // A designation that already points at a host-only peer is not shown to a
    // federated reader outside its audience (it would name the peer).
    ownerHiddenFor: (req, ownerId) => {
      const vis = federation.hostOnlyVisibility(nodesPath, req, () => hopSecret);
      return vis.unreadable || vis.hiddenIds.has(ownerId);
    },
    originResolver: createOriginResolver({ localNodeId: federatedNodeId, hopSecret: () => hopSecret }),
    federatedRate: createSpeakRateLimiter(),
  }));
  // Pannello per-cella: montato con il suo ingresso dedicato (ticket+cookie)
  // PRIMA del requireToken generale — vedi il blocco sopra, dove nascono
  // `panelAuth` e `resolveCellPanel`.
  api.use('/vl-nodes', vlNodeApiRoutes({
    storePath: vlNodesPath, broker: vlNodeBroker, ownerId: vlOwnerId, readonly: proxyReadonly,
  }));
  // A deck keeps references to nodes (tiles, floating windows): those that point at a host-only peer are not
  // served to a federated reader outside its audience, in any answer (the 409 carries the current deck too).
  api.use('/decks', (req, res, next) => {
    const vis = federation.hostOnlyVisibility(nodesPath, req, () => hopSecret);
    if (!vis.hiddenNames.size && !vis.hiddenIds.size && !vis.unreadable) return next();
    // A reader served a filtered deck must not be able to save it back and erase what it was not shown:
    // changing a deck that carries references it cannot see is refused (and says nothing about them).
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      const first = String(req.url || '').split('?')[0].split('/').filter(Boolean)[0];
      let target = null; try { target = first ? decodeURIComponent(first) : null; } catch (_) { target = ''; }
      if (vis.unreadable) return res.status(503).json({ error: 'non disponibile' });
      let hiddenContent = false;
      try {
        // creating a deck (no name in the path) overwrites nothing: only the deck being changed is looked at
        const st = target === null ? null : decksStore.loadStore(decksPath);
        const touched = (st ? st.decks : []).filter((d) => d.name === target);
        hiddenContent = touched.some((d) => JSON.stringify(federation.redactHostOnlyReferences(d, vis)) !== JSON.stringify(d));
      } catch (_) { return res.status(503).json({ error: 'non disponibile' }); }
      if (hiddenContent) return res.status(403).json({ error: 'deck non modificabile da questo nodo', reason: 'deck-has-hidden-content' });
    }
    const json = res.json.bind(res);
    res.json = (body) => json(vis.unreadable ? { error: 'non disponibile' } : federation.redactHostOnlyReferences(body, vis));
    return next();
  });
  api.use('/decks', decksRoutes({ cfg, decksPath }));
  api.use('/prefs', prefsRoutes({ cfg, prefsPath }));
  api.use('/fs', fsRoutes({ home: os.homedir() }));  // folder-picker del dialog new session
  // /nodes (read-only, per la settings UI): stesso formato di `nodes list --json`
  // (token SEMPRE redatti via redactStore) + health federato per-nodo. Il campo
  // `tunnel` resta per retro-compatibilita' col frontend (derivato dal health).
  //   health = { transport, auth, reachability, status, detail, managed, at }
  // inbound: non probeable -> health unknown (NON "up" fittizio). outbound: probe
  // reale /federation/health (cache TTL) -> distingue tcp down / 401 / 200.
  api.get('/nodes', async (_req, res) => {
    try {
      const st = nodesStore.loadStore(nodesPath);
      if (!st) return res.json({ nodeId: null, nodes: [] });
      const view = nodesStore.redactStore(st);
      const healths = await nodesHealth.nodesHealth({
        nodes: st.nodes, home: cfg.home || os.homedir(), fetchImpl: healthFetch, now: Date.now(),
        failureThreshold: cfg.nodeHealthFailureThreshold,
      });
      const nodes = view.nodes.map((n, i) => {
        const h = healths[i] || null;
        // La sonda gia' avviene per servire questa risposta: qui si registra
        // SOLO se il risultato e' diverso dall'ultimo noto per questo peer
        // (lib/nodes/peer-transitions.js) — nessun probe in piu', nessun
        // record se il peer resta invariato.
        recordPeerTransition(n.name, h, diagnostics);
        // Federated access read view: derived label,
        // configured marker and the effective grant vector. `view.nodes[i]`
        // is the redacted twin of `st.nodes[i]` (same order, redaction keeps
        // tokens out), while grants are decisions, not secrets, so they are
        // derived from the raw record and never contain a credential.
        return { ...n, tunnel: nodesHealth.tunnelFromHealth(h), health: h, ...accessPresets.accessView(st.nodes[i]) };
      });
      // Store-root revision of the peer access policy: the CAS value the UI
      // must send back with every preset write (stale revision -> 409).
      importedDismissalDrainer.nudge();
      noticeDismissalDrainer.nudge();
      res.json({ nodeId: view.nodeId, nodes, accessRevision: nodesStore.accessRevisionOf(st) });
    } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });
  // Canonical management inventory: direct hubs/clients plus routed peers.  The
  // latter are deliberately inspect-only because they have no local nodes.json
  // record to mutate.  UI and CLI consume the same action matrix.
  api.get('/peers', async (_req, res) => {
    try {
      const st = nodesStore.loadStore(nodesPath);
      if (!st) return res.json({ nodeId: null, peers: [] });
      // Same access read view as /api/nodes: the settings UI consumes this
      // endpoint, so direct peers carry the derived label, the configured
      // marker and the effective grants here too (the inventory spreads the
      // record as-is). No duplication: one helper, two endpoints.
      const direct = nodesStore.redactStore(st).nodes.map(
        (n, i) => ({ ...n, ...accessPresets.accessView(st.nodes[i]) }),
      );
      const healths = await nodesHealth.nodesHealth({
        nodes: st.nodes, home: cfg.home || os.homedir(), fetchImpl: healthFetch, now: Date.now(),
        failureThreshold: cfg.nodeHealthFailureThreshold,
      });
      const extras = new Map(direct.map((node, index) => {
        const health = healths[index] || null;
        // Stessa registrazione di /nodes: la Map di stato di
        // peer-transitions.js e' condivisa per nome peer, quindi una
        // transizione gia' vista da /nodes non produce un secondo record qui.
        recordPeerTransition(node.name, health, diagnostics);
        return [node.name, { health, tunnel: nodesHealth.tunnelFromHealth(health) }];
      }));
      const topology = await federation.collectLocalTopology({
        nodesPath, cachePath: topologyCachePath, fetchImpl: healthFetch,
      });
      const peers = nodesInventory.buildInventory({
        direct,
        topology: topology && Array.isArray(topology.nodes) ? topology.nodes : [],
        extras,
      });
      res.json({ nodeId: st.nodeId, peers, accessRevision: nodesStore.accessRevisionOf(st) });
    } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });
  // Settings API: read-only GET + a closed list of mutators for the
  // wizard/settings UI. Behind the same requireToken of the /api router; the
  // route-level READONLY gate and token redaction live inside settingsRoutes.
  api.use('/settings', settingsRoutes({
    cfg, nodesPath, tokenStore, closeSessions, updater, runtimePort,
    // Il fleet nasce dopo: il settings riceve la promise e chiede solo le due
    // opzioni ristrette (get/set). Nessuna copia di cfg in piu'.
    fleetP,
    // Stesso adapter/coda dell'API Audio: Settings puo' fare solo la prova
    // locale a frase fissa e lo stop sovrano, mai una seconda sintesi parallela.
    audio: { adapter: audioAdapter, queue: audioQueue },
    reverseSlots: { ensure: startRotatableReverse, close: stopRotatableReverse, verify: verifyRotatablePool },
  }));
  // Records that name a host-only peer are served only to the readers it is
  // published to. The WHOLE record is inspected (name or id anywhere in it).
  api.use('/diagnostics', (req, res, next) => {
    const vis = federation.hostOnlyVisibility(nodesPath, req, () => hopSecret);
    if (!vis.hiddenNames.size && !vis.hiddenIds.size && !vis.unreadable) return next();
    const esc = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const names = [...vis.hiddenNames].map((n) => new RegExp(`(^|[^A-Za-z0-9_-])${esc(n)}([^A-Za-z0-9_-]|$)`));
    const ids = [...vis.hiddenIds];
    const mentions = (rec) => { const t = JSON.stringify(rec); return ids.some((id) => t.includes(id)) || names.some((re) => re.test(t)); };
    const json = res.json.bind(res);
    res.json = (body) => {
      if (vis.unreadable) return json({ error: 'non disponibile' });
      if (body && Array.isArray(body.records)) return json({ ...body, records: body.records.filter((r) => !mentions(r)) });
      return json(body);
    };
    return next();
  });
  api.use('/diagnostics', diagnosticsRoutes({ diagnostics, readonly: proxyReadonly }));
  api.get('/topology', async (req, res) => {
    try {
      // What was hidden when the request began stays hidden: a publication that ends during the wait does not
      // hand its leaf to a reader that was not allowed to see it when it asked.
      const visBefore = federation.hostOnlyVisibility(nodesPath, req, () => hopSecret);
      const topo = await federation.collectLocalTopology({ nodesPath, cachePath: topologyCachePath });
      // Decided AFTER the fan-out wait and on the final result, cache and stale
      // entries included: the policy is read again now, not before the await.
      const vis = federation.hostOnlyVisibility(nodesPath, req, () => hopSecret);
      if (vis.unreadable || visBefore.unreadable) return res.json({ instanceId: topo && topo.instanceId, nodes: [] });
      const merged = { hiddenNames: new Set([...visBefore.hiddenNames, ...vis.hiddenNames]), hiddenIds: new Set([...visBefore.hiddenIds, ...vis.hiddenIds]) };
      res.json({ ...topo, nodes: federation.hideHostOnlyEntries(topo && topo.nodes, merged) });
    }
    catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });
  api.use('/route', federation.localRouter({
    nodesPath, slotVerifier: askReverseVerifier, localPort: () => (server && server.address() ? server.address().port : cfg.port), localCredential: () => tokenHolder.value, readonly: proxyReadonly,
    hopSecret: () => hopSecret,
    // A designation forwarded from here to a peer is recorded by the answer
    // the peer gives, not by a local guess: see liveHostLedgerCapture.
    liveHostLedger: {
      recordRemote: (entry) => liveHostStore.setRemoteDesignation(entry),
      clearRemote: (ownerId) => liveHostStore.clearForOwner(ownerId),
    },
  }));
  // Server version as JSON, behind the same requireToken as every other
  // /api route: without this route GET /api/version fell into the SPA
  // catch-all, answering the PWA page to an API caller.
  api.get('/version', (_req, res) => res.json({ name: PKG.name, version: VERSION }));
  api.get('/voice/status', (_req, res) => res.json({ serverSttConfigured: !!cfg.voiceUrl }));
  api.post('/voice/transcribe',
    express.raw({ type: () => true, limit: '25mb' }),
    async (req, res) => {
      try {
        const out = await transcribe(cfg, req.body, { language: String(req.query.language || 'it') });
        res.json({ text: out.text || '' });
      } catch (e) { res.status(e.status || 502).json({ error: e.message }); }
    });
  // SSE UI events (notify/ask, MCP bridge): EventSource cannot set
  // headers -> the token is accepted in query too, ONLY because the bind is
  // loopback-only (same pattern as the /node proxy WS upgrade). Mounted
  // BEFORE the /api router (which is Bearer-only) and always on the live token.
  app.get('/api/events', (req, res) => {
    const given = bearerFrom(req) || String(req.query.token || '');
    if (!verify(tokenHolder.value, given)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    eventsHub.handle(req, res);
  });

  app.use('/api', api);
  app.use('/federation', federation.peerRouter({
    nodesPath, slotVerifier: askReverseVerifier, localPort: () => (server && server.address() ? server.address().port : cfg.port), localCredential: () => tokenHolder.value, readonly: proxyReadonly, version: VERSION,
    fetchImpl: healthFetch, hopSecret: () => hopSecret,
    roles: () => require('./cli/commands.js').readRoles(cfg.configPath || configJsonPath()),
    diagnostics,
  }));

  // Single-origin reverse proxy for /node/<name>/… . Local auth FIRST
  // before resolving <name>: requireToken(token) in front of the router, no proxy
  // route mounted before the auth middleware. Mounted BEFORE the static/catch-all.
  app.use('/node', requireToken(tokenStore), createNodeProxy({ resolveNode, readonly: proxyReadonly }));

  app.use(express.static(distDir));
  // Multi-window deck: /deck/<name> serves the SAME SPA (same origin,
  // same token via fragment). <name> is a strict client-side key, never used
  // to build paths: validation ^[a-z0-9-]{1,32}$, invalid name -> hard 404
  // (no traversal, no silent SPA fallback on dirty names).
  const DECK_NAME_RE = /^[a-z0-9-]{1,32}$/;
  const DECK_OWNER_RE = /^[a-f0-9]{16,64}$/;
  // Cattura TUTTO cio' che sta sotto /deck/ (anche slash/segmenti extra o encoded)
  // e valida il remainder: qualunque cosa non sia un nome deck strict → 404,
  // senza mai cadere nel catch-all SPA con un nome sporco.
  app.get(/^\/deck\/(.*)$/, (req, res) => {
    // parita' col client: deckFromPath accetta UN trailing slash (/deck/main/),
    // il server deve fare lo stesso; piu' di uno resta 404 (regex strict).
    const value = req.params[0].replace(/\/$/, '');
    const parts = value.split('/');
    const valid = (parts.length === 1 && DECK_NAME_RE.test(parts[0]))
      || (parts.length === 2 && DECK_OWNER_RE.test(parts[0]) && DECK_NAME_RE.test(parts[1]));
    if (!valid) {
      return res.status(404).type('text/plain').send('invalid deck name');
    }
    return res.sendFile(path.join(distDir, 'index.html'));
  });
  app.get('*', (_req, res) => res.sendFile(path.join(distDir, 'index.html')));

  server = http.createServer(app);
  // Close the watcher when the HTTP server closes. Registered HERE (inside
  // createServer) — not in start() — so every createServer consumer is covered,
  // not only the start() path. watcher.close() is idempotent.
  server.on('listening', () => {
    if (admissionClosed) return;
    diagnostics.record('info', 'server', 'SERVER_STARTED', 'NexusCrew server started', {
      port: runtimePort(), platform: cfg.platform || process.platform,
    });
    updater.start(); startManagedTunnels(); importedDismissalDrainer.start(); noticeDismissalDrainer.start();
  });
  let heartbeat = null;
  function runLocalStopStep(name, fn) {
    if (stoppedLocalSteps.has(name)) return;
    try {
      const res = fn();
      stoppedLocalSteps.add(name);
      if (res && typeof res.then === 'function') {
        const tracked = Promise.resolve(res).then(
          () => ({ ok: true }),
          () => ({ ok: false }),
        );
        tracked.catch(() => {});
        pendingLocalCloseOps.push(tracked);
      }
    } catch (_) {
      everFailedLocalSteps.add(name);
      localCloseErrors += 1;
    }
  }

  function stopLocalServicesSync() {
    runLocalStopStep('watcher', () => watcher && typeof watcher.close === 'function' && watcher.close());
    runLocalStopStep('previews', () => previews && typeof previews.close === 'function' && previews.close());
    runLocalStopStep('eventsHub', () => eventsHub && typeof eventsHub.closeAll === 'function' && eventsHub.closeAll());
    runLocalStopStep('updater', () => updater && typeof updater.close === 'function' && updater.close());
    runLocalStopStep('ptyGrace', () => ptyGrace && typeof ptyGrace.close === 'function' && ptyGrace.close());
    if (closureRetry) {
      runLocalStopStep('closureRetry', () => typeof closureRetry.stop === 'function' && closureRetry.stop());
    }
    runLocalStopStep('importedDismissalDrainer', () => importedDismissalDrainer && typeof importedDismissalDrainer.stop === 'function' && importedDismissalDrainer.stop());
    runLocalStopStep('noticeDismissalDrainer', () => noticeDismissalDrainer && typeof noticeDismissalDrainer.stop === 'function' && noticeDismissalDrainer.stop());
    runLocalStopStep('eventFeedClient', () => eventFeedClient && typeof eventFeedClient.stop === 'function' && eventFeedClient.stop());
    runLocalStopStep('reverseWatchers', () => {
      for (const timer of reverseWatchers.values()) clearInterval(timer);
      reverseWatchers.clear();
      for (const timer of reverseGraceTimers) clearTimeout(timer);
      reverseGraceTimers.clear();
      rotatableReverse.clear();
    });
    runLocalStopStep('heartbeat', () => {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
    });
    runLocalStopStep('reconcileRetryTimers', () => {
      for (const timer of reconcileRetryTimers) clearTimer(timer);
      reconcileRetryTimers.clear();
      reconcileRetryArmed.clear();
    });
    runLocalStopStep('vlNodeBroker', () => vlNodeBroker && typeof vlNodeBroker.flushPendingWaiters === 'function' && vlNodeBroker.flushPendingWaiters());
  }

  function disarm() {
    const first = !admissionClosed;
    if (first) {
      admissionClosed = true;
      disarmedAtMono = nowMono();
    }
    if (updater && typeof updater.disarm === 'function') {
      try { updater.disarm(); } catch (_) { disarmErrors += 1; }
    }
    if (resolvedFleet) {
      disarmFleetOnce(resolvedFleet);
    }
    for (const fn of disarmHooks) {
      try { fn(); } catch (_) { disarmErrors += 1; }
    }
    return first;
  }

  DISARM_HOOKS.set(server, (fn) => {
    if (typeof fn !== 'function') return () => {};
    if (admissionClosed) {
      try { fn(); } catch (_) { disarmErrors += 1; }
      return () => {};
    }
    disarmHooks.add(fn);
    return () => disarmHooks.delete(fn);
  });

  function raceWithDeadline(promise, deadlineMono) {
    const tracked = Promise.resolve().then(() => promise);
    tracked.catch(() => {});
    const isExpired = () => Number.isFinite(deadlineMono) && nowMono() >= deadlineMono;
    const rem = Number.isFinite(deadlineMono) ? Math.max(0, deadlineMono - nowMono()) : 0;
    if (rem <= 0) {
      return Promise.race([
        tracked.then(
          (value) => ({ timedOut: isExpired(), value, rejected: false }),
          (err) => ({ timedOut: isExpired(), rejected: true, err }),
        ),
        Promise.resolve({ timedOut: true }),
      ]);
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimer(timer);
          timer = null;
        }
        resolve(res);
      };
      timer = setTimer(() => {
        timer = null;
        finish({ timedOut: true });
      }, rem);
      tracked.then(
        (value) => finish({ timedOut: isExpired(), value, rejected: false }),
        (err) => finish({ timedOut: isExpired(), rejected: true, err }),
      );
    });
  }

  function beginCloseHttpServer(srv) {
    if (!srv || typeof srv.close !== 'function' || !srv.listening || (srv === server && serverClosedEventSeen)) {
      return { started: false, settled: true, donePromise: Promise.resolve({ error: false }) };
    }
    const entry = { started: true, settled: false, donePromise: null };
    entry.donePromise = new Promise((resolve) => {
      let finished = false;
      const done = (error) => {
        if (finished) return;
        finished = true;
        entry.settled = true;
        resolve({ error: Boolean(error) });
      };
      try {
        srv.close((err) => {
          const isRealError = Boolean(err && err.code !== 'ERR_SERVER_NOT_RUNNING');
          done(isRealError);
        });
        if (typeof srv.closeIdleConnections === 'function') {
          try { srv.closeIdleConnections(); } catch (_) {}
        }
      } catch (err) {
        const isRealError = Boolean(err && err.code !== 'ERR_SERVER_NOT_RUNNING');
        done(isRealError);
      }
    });
    return entry;
  }

  function beginCloseWss() {
    if (!wss || typeof wss.close !== 'function') {
      return { started: false, settled: true, donePromise: Promise.resolve({ error: false }) };
    }
    const entry = { started: true, settled: false, donePromise: null };
    for (const client of wss.clients) {
      try { client.close(1001, 'shutting down'); } catch (_) {}
    }
    entry.donePromise = new Promise((resolve) => {
      let finished = false;
      const done = (error) => {
        if (finished) return;
        finished = true;
        entry.settled = true;
        resolve({ error: Boolean(error) });
      };
      try {
        wss.close((err) => {
          done(Boolean(err));
        });
      } catch (_) {
        done(true);
      }
    });
    return entry;
  }

  function beginCloseReverseListeners() {
    if (!reverseSlotListeners || typeof reverseSlotListeners.closeAll !== 'function') {
      return { started: false, settled: true, donePromise: Promise.resolve({ error: false, errorCount: 0 }) };
    }
    const entry = { started: true, settled: false, donePromise: null };
    entry.donePromise = Promise.resolve()
      .then(() => reverseSlotListeners.closeAll())
      .then(
        (res) => {
          entry.settled = true;
          return {
            error: Boolean(res && res.hadError),
            errorCount: Number(res && res.errorCount) || 0,
          };
        },
        () => {
          entry.settled = true;
          return { error: true, errorCount: 1 };
        },
      );
    return entry;
  }

  let wssCloseHandle = null;
  let panelCloseHandle = null;
  let panelV6CloseHandle = null;
  let mainCloseHandle = null;
  let reverseCloseHandle = null;

  function getWssCloseOnce() {
    if (!wssCloseHandle) wssCloseHandle = beginCloseWss();
    return wssCloseHandle;
  }

  function getPanelCloseOnce() {
    if (!panelCloseHandle) panelCloseHandle = beginCloseHttpServer(panelServer);
    return panelCloseHandle;
  }

  function getPanelV6CloseOnce() {
    if (!panelV6CloseHandle) panelV6CloseHandle = beginCloseHttpServer(panelServerV6);
    return panelV6CloseHandle;
  }

  function getMainCloseOnce() {
    if (!mainCloseHandle) mainCloseHandle = beginCloseHttpServer(server);
    return mainCloseHandle;
  }

  function getReverseCloseOnce() {
    if (!reverseCloseHandle) reverseCloseHandle = beginCloseReverseListeners();
    return reverseCloseHandle;
  }

  function closeOrdered({ reason = 'programmatic', deadlineMono, afterDrainHook } = {}) {
    if (closePromise) return closePromise;
    // FIRST call only: capture the owned cleanup hook eventually registered
    // for this shutdownController before any close step begins. A binding
    // that arrives later can never promote this close retroactively, and
    // the close-start notification never tries to add a hook to a promise
    // that already started. Without a binding the legacy afterDrainHook
    // parameter keeps its preexisting behavior.
    const ownedBinding = vlNodeCleanupHook.readOwnedHook(shutdownController);
    const ownedHook = ownedBinding ? ownedBinding.hook : null;
    // A different explicit hook parameter can never supplant an owned hook:
    // the collision itself is a conservative failure with zero cleanup.
    const hookCollision = Boolean(ownedHook && typeof afterDrainHook === 'function' && afterDrainHook !== ownedHook);
    const normalizedReason = normalizeShutdownReason(reason);
    const startMono = nowMono();
    const effectiveDeadline = Number.isFinite(deadlineMono)
      ? deadlineMono
      : startMono + shutdownBudgetDefaultMs;
    activeDeadlineMono = effectiveDeadline;
    fleetCloseDeadlineMono = effectiveDeadline;
    closePromise = (async () => {
      const budgetMs = Math.max(0, Math.round(effectiveDeadline - startMono));
      const codes = [];

      // 1. Disarmo sincrono immediato di ammissioni HTTP/WS/retry e fleet risolta.
      disarm();

      // 2. Arresto sincrono e idempotente di timer e servizi locali.
      stopLocalServicesSync();

      // 3. Chiusura listener posseduti entro il residuo di deadlineMono.
      let closeErrors = everFailedLocalSteps.size + (everFailedLocalSteps.size === 0 && localCloseErrors > 0 ? localCloseErrors : 0);
      if (localCloseErrors > 0) codes.push('LOCAL_SERVICE_CLOSE_ERROR');
      let forcedConnections = 0;
      let networkTimedOut = false;
      let localTimedOut = false;

      const wssClose = getWssCloseOnce();
      const panelClose = getPanelCloseOnce();
      const panelV6Close = getPanelV6CloseOnce();
      const mainClose = getMainCloseOnce();
      const reverseClose = getReverseCloseOnce();

      const allNetworkDone = Promise.all([
        wssClose.donePromise,
        panelClose.donePromise,
        panelV6Close.donePromise,
        mainClose.donePromise,
        reverseClose.donePromise,
      ]);

      let networkSettled = false;
      let networkOutcomes = null;
      const trackedNetworkDone = allNetworkDone.then((outcomes) => {
        networkSettled = true;
        networkOutcomes = outcomes;
        return outcomes;
      });

      // Consenti una finestra di dreno breve prima di terminare connessioni residue.
      await new Promise((r) => setImmediate(r));
      if (!networkSettled) {
        const remBeforeGrace = Math.max(0, effectiveDeadline - nowMono());
        const graceMs = remBeforeGrace > 0
          ? Math.min(Math.max(50, Math.floor(remBeforeGrace * 0.4)), 400, remBeforeGrace)
          : 0;
        if (graceMs > 0) {
          await raceWithDeadline(trackedNetworkDone, nowMono() + graceMs);
        }
        if (!networkSettled) {
          if (wss) {
            for (const client of wss.clients) {
              forcedConnections += 1;
              try { client.terminate(); } catch (_) {}
            }
          }
          for (const sock of proxySockets) {
            forcedConnections += 1;
            try { sock.destroy(); } catch (_) {}
          }
          proxySockets.clear();
          if (mainClose.started && !mainClose.settled && typeof server.closeAllConnections === 'function') {
            forcedConnections += 1;
            try { server.closeAllConnections(); } catch (_) {}
          }
          if (panelClose.started && !panelClose.settled && typeof panelServer.closeAllConnections === 'function') {
            forcedConnections += 1;
            try { panelServer.closeAllConnections(); } catch (_) {}
          }
          if (panelV6Close.started && !panelV6Close.settled && typeof panelServerV6.closeAllConnections === 'function') {
            forcedConnections += 1;
            try { panelServerV6.closeAllConnections(); } catch (_) {}
          }
          if (reverseClose.started && !reverseClose.settled
            && reverseSlotListeners && typeof reverseSlotListeners.forceCloseAllConnections === 'function') {
            try {
              forcedConnections += reverseSlotListeners.forceCloseAllConnections();
            } catch (_) {}
          }
          if (forcedConnections > 0) codes.push('CONNECTIONS_FORCED');
          const netWait = await raceWithDeadline(trackedNetworkDone, effectiveDeadline);
          if (netWait.timedOut) {
            networkTimedOut = true;
            codes.push('SERVER_CLOSE_TIMEOUT');
          }
        }
      }

      let reverseNetworkErrorsCounted = 0;
      if (networkOutcomes) {
        if (networkOutcomes[0] && networkOutcomes[0].error) {
          closeErrors += 1;
          codes.push('WSS_CLOSE_ERROR');
        }
        for (let i = 1; i < networkOutcomes.length; i += 1) {
          if (networkOutcomes[i] && networkOutcomes[i].error) {
            const cnt = Number(networkOutcomes[i].errorCount) || 1;
            closeErrors += cnt;
            if (i === 4) reverseNetworkErrorsCounted += cnt;
            codes.push('LISTENER_CLOSE_ERROR');
          }
        }
      }

      if (pendingLocalCloseOps.length > 0 && !localCloseOpsAwaited) {
        localCloseOpsAwaited = true;
        const localOpsSnapshot = [...pendingLocalCloseOps];
        const localWait = await raceWithDeadline(Promise.all(localOpsSnapshot), effectiveDeadline);
        if (localWait.timedOut) {
          localTimedOut = true;
          codes.push('LOCAL_SERVICE_TIMEOUT');
        } else if (Array.isArray(localWait.value)) {
          const asyncErrs = localWait.value.filter((r) => r && !r.ok).length;
          if (asyncErrs > 0) {
            closeErrors += asyncErrs;
            codes.push('LOCAL_SERVICE_CLOSE_ERROR');
          }
        }
      }

      while (pendingLocalOps.size > 0 && !localTimedOut) {
        if (Number.isFinite(effectiveDeadline) && nowMono() >= effectiveDeadline) {
          localTimedOut = true;
          codes.push('LOCAL_SERVICE_TIMEOUT');
          break;
        }
        const localAsyncWait = await raceWithDeadline(Promise.all([...pendingLocalOps]), effectiveDeadline);
        if (localAsyncWait.timedOut) {
          localTimedOut = true;
          codes.push('LOCAL_SERVICE_TIMEOUT');
          break;
        }
      }
      if (localAsyncOpErrors > 0) {
        closeErrors += localAsyncOpErrors;
        codes.push('LOCAL_SERVICE_CLOSE_ERROR');
      }

      if (reversePortCloseErrors > 0) {
        closeErrors += reversePortCloseErrors;
        codes.push('LISTENER_CLOSE_ERROR');
      }
      if (reverseSlotListeners && typeof reverseSlotListeners.getAckState === 'function') {
        let revAck = reverseSlotListeners.getAckState();
        if (revAck.inFlightOpens > 0 || revAck.inFlightCloses > 0 || revAck.openListeners > 0) {
          const lateRevWait = await raceWithDeadline(reverseSlotListeners.closeAll(), effectiveDeadline);
          if (lateRevWait.timedOut) {
            networkTimedOut = true;
            codes.push('SERVER_CLOSE_TIMEOUT');
          }
          revAck = reverseSlotListeners.getAckState();
        }
        if (revAck.persistentCloseErrors > reverseNetworkErrorsCounted) {
          closeErrors += (revAck.persistentCloseErrors - reverseNetworkErrorsCounted);
          reverseNetworkErrorsCounted = revAck.persistentCloseErrors;
          codes.push('LISTENER_CLOSE_ERROR');
        }
        if (revAck.inFlightOpens > 0 || revAck.inFlightCloses > 0 || revAck.openListeners > 0) {
          networkTimedOut = true;
          codes.push('SERVER_CLOSE_TIMEOUT');
        }
      }

      let updaterQuiescent = true;
      let updaterTimedOut = false;
      let updaterOps = 0;
      // Original typed reading for the private attest: whether the updater's
      // own drain outcome declared a handoff in progress.
      let updaterHandoff = false;
      if (updater && typeof updater.drain === 'function') {
        const upWait = await raceWithDeadline(
          Promise.resolve().then(() => updater.drain({ deadlineMono: effectiveDeadline })),
          effectiveDeadline,
        );
        if (upWait.timedOut) {
          updaterQuiescent = false;
          updaterTimedOut = true;
          updaterOps = 1;
          codes.push('UPDATE_IN_PROGRESS', 'LOCAL_SERVICE_TIMEOUT');
        } else if (upWait.rejected) {
          updaterQuiescent = false;
          closeErrors += 1;
          codes.push('LOCAL_SERVICE_CLOSE_ERROR', 'UPDATE_IN_PROGRESS');
        } else if (!upWait.value || typeof upWait.value !== 'object') {
          updaterQuiescent = false;
          closeErrors += 1;
          codes.push('LOCAL_SERVICE_CLOSE_ERROR', 'UPDATE_IN_PROGRESS');
        } else {
          const uRes = upWait.value;
          const rawCodes = Array.isArray(uRes.codes) ? uRes.codes : [];
          // The flag photographs BOTH closure codes that declare an update
          // still in flight: the handoff marker and the in-progress marker.
          updaterHandoff = rawCodes.includes('UPDATE_HANDOFF') || rawCodes.includes('UPDATE_IN_PROGRESS');
          for (const c of rawCodes) {
            if (typeof c === 'string' && ALLOWED_CLOSURE_CODES.has(c)) {
              codes.push(c);
            } else {
              codes.push('UPDATE_IN_PROGRESS');
            }
          }
          if (uRes.timedOut === true) {
            updaterTimedOut = true;
            codes.push('LOCAL_SERVICE_TIMEOUT');
          }
          updaterOps = Number.isSafeInteger(uRes.activeOpsRemaining) && uRes.activeOpsRemaining >= 0
            ? uRes.activeOpsRemaining : 0;
          if (uRes.quiescent !== true || updaterOps > 0 || updaterTimedOut) {
            updaterQuiescent = false;
          }
        }
      }

      // 4. Bounded wait for fleetP on the same deadlineMono.
      let fleetPendingTimedOut = false;
      let fleetInitRejected = false;
      let fleetUnknown = false;
      let fleetCloseError = false;
      let fleetCloseMissing = false;
      let fleetCloseTimedOut = false;
      let fleetQuiescent = false;
      let fleetResTimedOut = false;
      let activeOps = 0;
      let activeClaims = 0;
      let fleetSummary = null;
      // Private conservation of the Fleet raw close outcome for the owned
      // cleanup attest: present=true only for an actual raw close result,
      // present=false only from the positively classified disabled/off
      // provenance, null for everything unknown. The public fleetSummary
      // projection above stays exactly as it was.
      let fleetRawAttest = { present: null };

      let fleetCandidate = null;
      if (fleetSettled) {
        fleetCandidate = await fleetTrackP;
      } else {
        const waitFleet = await raceWithDeadline(fleetTrackP, effectiveDeadline);
        if (waitFleet.timedOut) {
          fleetPendingTimedOut = true;
          lateFleetNeedsClose = true;
          const lateCandidate = fleetSettled
            ? resolvedFleet
            : (waitFleet.value && !waitFleet.value.__fleetRejected ? waitFleet.value : null);
          if (lateCandidate && !lateCandidate.__fleetRejected && lateCandidate.available !== false) {
            forwardFleetCloseOnce(lateCandidate, effectiveDeadline, { late: true });
          }
          codes.push('FLEET_PENDING_TIMEOUT');
          fleetSummary = {
            available: false, skipped: false, status: 'pending_timeout',
            quiescent: false, timedOut: true, activeOpsRemaining: 0, activeClaims: 0,
            codes: ['FLEET_PENDING_TIMEOUT'],
          };
        } else {
          fleetCandidate = waitFleet.value;
        }
      }

      if (!fleetPendingTimedOut) {
        if (fleetCandidate && fleetCandidate.__fleetRejected) {
          fleetInitRejected = true;
          codes.push('FLEET_INIT_ERROR');
          fleetSummary = {
            available: false, skipped: false, status: 'init_error',
            quiescent: false, timedOut: false, activeOpsRemaining: 0, activeClaims: 0,
            codes: ['FLEET_INIT_ERROR'],
          };
        } else if (fleetCandidate && typeof fleetCandidate === 'object' && !Array.isArray(fleetCandidate) && fleetCandidate.available === false) {
          fleetQuiescent = true;
          // An unavailable fleet object alone proves nothing: only the
          // provider's own resolved disabled/off classification may attest
          // the absence, never a bare available:false property.
          if (fleetAbsenceProvenance === 'disabled') {
            fleetRawAttest = { present: false, provenance: 'disabled' };
          }
          fleetSummary = {
            available: false, skipped: true, status: 'skipped',
            quiescent: true, timedOut: false, activeOpsRemaining: 0, activeClaims: 0,
            codes: [],
          };
        } else if (!fleetCandidate || typeof fleetCandidate !== 'object' || Array.isArray(fleetCandidate)) {
          fleetUnknown = true;
          codes.push('FLEET_UNRESOLVED');
          fleetSummary = {
            available: false, skipped: false, status: 'unknown',
            quiescent: false, timedOut: false, activeOpsRemaining: 0, activeClaims: 0,
            codes: ['FLEET_UNRESOLVED'],
          };
        } else if (typeof fleetCandidate.close !== 'function') {
          fleetCloseMissing = true;
          codes.push('FLEET_CLOSE_UNAVAILABLE');
          fleetSummary = {
            available: true, skipped: false, status: 'close_unavailable',
            quiescent: false, timedOut: false, activeOpsRemaining: 0, activeClaims: 0,
            codes: ['FLEET_CLOSE_UNAVAILABLE'],
          };
        } else {
          const fleetCloseP = forwardFleetCloseOnce(fleetCandidate, effectiveDeadline);
          const fleetWait = await raceWithDeadline(fleetCloseP, effectiveDeadline);
          if (fleetWait.timedOut) {
            fleetCloseTimedOut = true;
            fleetResTimedOut = true;
            codes.push('FLEET_CLOSE_TIMEOUT');
            fleetSummary = {
              available: true, skipped: false, status: 'close_timeout',
              quiescent: false, timedOut: true, activeOpsRemaining: 0, activeClaims: 0,
              codes: ['FLEET_CLOSE_TIMEOUT'],
            };
          } else if (fleetWait.rejected) {
            fleetCloseError = true;
            codes.push('FLEET_CLOSE_ERROR');
            fleetSummary = {
              available: true, skipped: false, status: 'close_error',
              quiescent: false, timedOut: false, activeOpsRemaining: 0, activeClaims: 0,
              codes: ['FLEET_CLOSE_ERROR'],
            };
          } else {
            const fRes = fleetWait.value;
            if (fRes && typeof fRes === 'object' && !Array.isArray(fRes)) {
              fleetRawAttest = { present: true, raw: captureFleetRawForAttest(fRes) };
            }
            const { codes: fCodes, unknownCount: fUnknownCodes } = normalizeFleetCodes(fRes && fRes.codes);
            for (const c of fCodes) codes.push(c);
            activeOps = Number.isSafeInteger(fRes && fRes.activeOpsRemaining)
              ? Math.max(0, fRes.activeOpsRemaining) : 0;
            activeClaims = Number.isSafeInteger(fRes && fRes.claims && fRes.claims.activeCount)
              ? Math.max(0, fRes.claims.activeCount) : 0;
            fleetResTimedOut = Boolean(fRes && fRes.timedOut === true);
            const rawFleetQuiescent = Boolean(fRes && fRes.quiescent === true) && !fleetResTimedOut;
            const { status: fStatus, unknownStatus: fUnknownStatus } = normalizeFleetStatus(fRes && fRes.status, rawFleetQuiescent);
            if (fUnknownStatus) fCodes.push('FLEET_UNKNOWN_STATUS');
            if (fUnknownStatus) codes.push('FLEET_UNKNOWN_STATUS');
            fleetQuiescent = rawFleetQuiescent && fUnknownCodes === 0 && !fUnknownStatus;
            fleetSummary = {
              available: true,
              skipped: false,
              status: fStatus,
              quiescent: fleetQuiescent,
              timedOut: fleetResTimedOut,
              activeOpsRemaining: activeOps,
              activeClaims,
              codes: [...new Set(fCodes)],
            };
          }
        }
      }

      const preHookNow = nowMono();
      const preHookDeadlineExpired = Number.isFinite(effectiveDeadline) && preHookNow >= effectiveDeadline;
      const preHookTimedOut = networkTimedOut || localTimedOut || updaterTimedOut || fleetPendingTimedOut || fleetResTimedOut || preHookDeadlineExpired;
      if (preHookDeadlineExpired) {
        codes.push('SHUTDOWN_BUDGET_EXHAUSTED');
      }
      if (disarmErrors > 0) {
        codes.push('DISARM_ERROR');
      }
      const totalCloseErrors = closeErrors + disarmErrors;
      activeOps += updaterOps;
      const updaterNonQuiescentResidue = (!updaterQuiescent && updaterOps === 0 && !updaterTimedOut) ? 1 : 0;
      const fleetResidue = (!fleetQuiescent || fleetPendingTimedOut || fleetInitRejected || fleetUnknown || fleetCloseError || fleetCloseMissing || fleetCloseTimedOut || preHookDeadlineExpired) ? 1 : 0;

      // 5. Bounded optional post-drain hook on the same deadlineMono.
      let hookError = false;
      let hookTimedOut = false;
      // Cleanup interpretation (owned binding only): the validated summary,
      // or null for legacy / malformed / not available. Incomplete, refused
      // and malformed all worsen the result conservatively; a valid done
      // only conserves the pre-hook judgements.
      let cleanupSummary = null;
      let cleanupMalformed = false;
      const preHookUniqueCodes = [...new Set(codes)];
      const preHookQuiescent = !preHookTimedOut && totalCloseErrors === 0 && forcedConnections === 0
        && updaterQuiescent
        && !fleetPendingTimedOut && !fleetInitRejected && !fleetUnknown && !fleetCloseError && !fleetCloseMissing && !fleetCloseTimedOut
        && fleetQuiescent;
      const preHookCounts = {
        activeOps,
        activeClaims,
        forcedConnections,
        residues: activeOps + activeClaims + forcedConnections + totalCloseErrors + updaterNonQuiescentResidue + fleetResidue,
      };
      // Private attest for the owned cleanup hook ONLY: the original typed
      // values of this server, frozen. The finalization of the server is a
      // LIVE verification function closed over its current state, read by
      // the adapter at its actual entry — not a boolean photographed here.
      // The legacy programmatic hook never receives it and gains no
      // capability.
      const attest = ownedHook ? Object.freeze({
        localAdmissionClosed: admissionClosed === true,
        localDisarmErrors: disarmErrors,
        fleetRaw: Object.freeze(fleetRawAttest),
        updaterQuiescent,
        updaterHandoff,
        nowMono,
        serverFinalized: () => Boolean(lastShutdownOutcome),
      }) : null;
      if (hookCollision) {
        cleanupMalformed = true;
        codes.push('CLEANUP_MALFORMED');
      } else {
        const effectiveHook = ownedHook || (typeof afterDrainHook === 'function' ? afterDrainHook : null);
        if (effectiveHook) {
          const hookCtx = ownedHook
            ? {
              reason: normalizedReason,
              deadlineMono: effectiveDeadline,
              quiescent: preHookQuiescent,
              timedOut: preHookTimedOut,
              codes: preHookUniqueCodes,
              counts: preHookCounts,
              fleet: fleetSummary,
              attest,
            }
            : {
              reason: normalizedReason,
              deadlineMono: effectiveDeadline,
              quiescent: preHookQuiescent,
              timedOut: preHookTimedOut,
              codes: preHookUniqueCodes,
              counts: preHookCounts,
              fleet: fleetSummary,
            };
          const hookWait = await raceWithDeadline(
            Promise.resolve().then(() => effectiveHook(hookCtx)),
            effectiveDeadline,
          );
          if (hookWait.timedOut) {
            hookTimedOut = true;
            codes.push('AFTER_DRAIN_HOOK_TIMEOUT');
            if (ownedHook) {
              codes.push('CLEANUP_INCOMPLETE');
            }
          } else if (hookWait.rejected) {
            hookError = true;
            codes.push('AFTER_DRAIN_HOOK_ERROR');
            if (ownedHook) {
              codes.push('CLEANUP_INCOMPLETE');
            }
          } else if (ownedHook) {
            const verdict = vlNodeCleanupHook.validateCleanupOutcome(hookWait.value);
            if (verdict.valid) {
              cleanupSummary = verdict.cleanup;
              if (verdict.cleanup.outcome === 'incomplete') codes.push('CLEANUP_INCOMPLETE');
              else if (verdict.cleanup.outcome === 'refused') codes.push('CLEANUP_REFUSED');
            } else {
              cleanupMalformed = true;
              codes.push('CLEANUP_MALFORMED');
            }
          }
        } else if (ownedHook) {
          cleanupMalformed = true;
          codes.push('CLEANUP_MALFORMED');
        }
      }
      const cleanupFailed = Boolean(ownedHook) && !(cleanupSummary !== null && cleanupSummary.outcome === 'done');

      const finalNow = nowMono();
      const finalDeadlineExpired = Number.isFinite(effectiveDeadline) && finalNow >= effectiveDeadline;
      if (finalDeadlineExpired) {
        codes.push('SHUTDOWN_BUDGET_EXHAUSTED');
      }
      const timedOut = preHookTimedOut || hookTimedOut || finalDeadlineExpired;
      const elapsedMs = Math.max(0, Math.round(finalNow - startMono));
      const uniqueCodes = [...new Set(codes)];
      const quiescent = preHookQuiescent && !hookError && !hookTimedOut && !finalDeadlineExpired && !cleanupFailed;
      const ok = totalCloseErrors === 0 && !networkTimedOut && !localTimedOut && !updaterTimedOut && !fleetPendingTimedOut
        && !fleetInitRejected && !fleetUnknown && !fleetCloseError && !fleetCloseMissing && !fleetCloseTimedOut
        && !hookError && !hookTimedOut
        && !cleanupFailed;
      const residues = activeOps + activeClaims + forcedConnections + totalCloseErrors
        + (localTimedOut || updaterTimedOut ? 1 : 0)
        + updaterNonQuiescentResidue
        + (fleetResidue && activeOps === 0 && activeClaims === 0 ? 1 : 0)
        + (hookError || hookTimedOut ? 1 : 0)
        // One single logical residue of the failed expected cleanup, never
        // the number of its files.
        + (cleanupFailed ? 1 : 0);
      const counts = {
        activeOps,
        activeClaims,
        forcedConnections,
        residues: quiescent ? 0 : Math.max(1, residues),
      };

      const outcome = {
        ok,
        quiescent,
        timedOut,
        elapsedMs,
        counts,
        codes: uniqueCodes,
        fleet: fleetSummary,
        cleanup: cleanupSummary,
      };
      lastShutdownOutcome = outcome;

      // 6. Diagnostica bounded protetta da try/catch.
      // The cleanup summary of the record carries ONLY the validated
      // outcome: for malformed, collided, timed-out or absent cleanups no
      // raw value and no counter is deduced from an invalid input.
      const cleanupDiagMeta = ownedHook
        ? (cleanupSummary
          ? {
            cleanupOutcome: cleanupSummary.outcome,
            cleanupReason: cleanupSummary.reason,
            cleanupCandidates: cleanupSummary.counts.candidates,
            cleanupRemoved: cleanupSummary.counts.removed,
            cleanupAlreadyAbsent: cleanupSummary.counts.alreadyAbsent,
            cleanupSkipped: cleanupSummary.counts.skipped,
            cleanupResidues: cleanupSummary.counts.residues,
            cleanupDurabilityUnattested: cleanupSummary.counts.durabilityUnattested,
          }
          : { cleanupOutcome: cleanupMalformed ? 'malformed' : 'incomplete' })
        : {};
      try {
        diagnostics.record(
          quiescent && ok ? 'info' : 'warn',
          'server',
          'SERVER_SHUTDOWN_ORDERED',
          quiescent ? 'Ordered server shutdown completed' : 'Ordered server shutdown completed with residues',
          {
            reason: normalizedReason,
            elapsedMs,
            budgetMs,
            timedOut,
            quiescent,
            skipped: Boolean(fleetSummary && fleetSummary.skipped === true),
            residues: counts.residues,
            activeOps: counts.activeOps,
            activeClaims: counts.activeClaims,
            ...cleanupDiagMeta,
          },
        );
      } catch (_) {
        // Non mascherare né bloccare l'esito locale se diagnostics.record fallisce.
      }

      return outcome;
    })();
    for (const listener of [...closeStartListeners]) {
      try {
        listener(effectiveDeadline);
      } catch (_) {
        // Close observers must not abort server drain.
      }
    }
    closeStartListeners.clear();
    return closePromise;
  }

  const shutdownController = {
    disarm,
    isDisarmed: () => admissionClosed,
    closeOrdered,
    trackLocalOp: trackLocalAsyncOp,
    onCloseStart,
    state: () => ({
      disarmed: admissionClosed,
      closing: Boolean(closePromise && !lastShutdownOutcome),
      closed: Boolean(lastShutdownOutcome),
      disarmedAtMono,
      deadlineMono: activeDeadlineMono,
      outcome: lastShutdownOutcome,
    }),
  };

  server.on('close', () => {
    serverClosedEventSeen = true;
    stopLocalServicesSync();
    if (!stoppedEventRecorded) {
      stoppedEventRecorded = true;
      try {
        diagnostics.record('info', 'server', 'SERVER_STOPPED', 'NexusCrew server stopped', { reason: 'close' });
      } catch (_) {}
    }
    getPanelCloseOnce();
    getPanelV6CloseOnce();
    getReverseCloseOnce();
    if (!closePromise) {
      void closeOrdered({ reason: 'server-close' }).catch(() => {});
    }
  });
  // noServer: gestiamo l'upgrade a mano per instradare /ws (locale) e /node/*
  // (proxy). Il WS locale resta identico; il proxy WS applica gli STESSI check
  // dell'HTTP (auth locale -> name strict -> inject token) prima del piping.
  wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  // Browser/mobile/tunnel possono lasciare TCP half-open senza un close event.
  // Il ping applicativo fa emergere il guasto; terminate genera un close 1006
  // lato browser, che il client riconnette senza richiedere refresh pagina.
  heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        // Marca il motivo PRIMA del terminate: il close event (1006) nel bridge
        // lo classifichera' come heartbeat-timeout invece di «drop TCP generico».
        try { client.__ncCloseReason = 'heartbeat-timeout'; } catch (_) {}
        try { client.terminate(); } catch (_) {}
        continue;
      }
      client.isAlive = false;
      try { client.ping(); } catch (_) { try { client.terminate(); } catch (_e) {} }
    }
  }, opts.wsHeartbeatMs || 30000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();
  // Routing dell'upgrade WS. Dichiarata come funzione (hoisted nello scope di
  // createServer) perche' i listener per-slot nascono PRIMA di questo punto e
  // devono ricevere lo STESSO routing: un listener che serve `app` senza
  // handler di upgrade fa cadere l'upgrade su Express, che non ha una rotta
  // HTTP `/ws` e risponde con la SPA (200) invece di 101 -> terminale nero su
  // ogni peer raggiunto via reverse pool.
  function routeUpgrade(req, socket, head) {
    if (admissionClosed) {
      try { socket.destroy(); } catch (_) {}
      return;
    }
    let pathname;
    try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; }
    catch (_) { try { socket.destroy(); } catch (_e) {} return; }
    if (pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      return;
    }
    if (pathname.startsWith('/api/route/')) {
      let u; try { u = new URL(req.url, 'http://127.0.0.1'); } catch (_) { return socket.destroy(); }
      const given = bearerFrom(req) || u.searchParams.get('token') || '';
      // Le WebSocket di un pannello REMOTO partono dalla pagina nel frame e
      // portano solo il cookie di visione: il token qui non c'è e non deve
      // esserci. L'HUB non può validarle (il cookie è del nodo che lo ha
      // emesso): transita e decide il proprietario, gate panelAccess compreso
      // — stessa forma del bypass HTTP sulle panel-resource federate.
      const panelFederato = /^\/api\/route\/[^?#]*\/_\/panel\/[A-Za-z0-9._-]{1,32}(?:\/.*)?$/.test(pathname)
        && /(?:^|;\s*)npanel=/.test(String(req.headers.cookie || ''))
        && !bearerFrom(req) && !u.searchParams.get('token')
        && !(reverseSlotListeners && reverseSlotListeners.isSlotPort(req.socket && req.socket.localPort))
        && !federation.touchesHostOnly(nodesPath, { route: federation.routeNamesOf(pathname.slice('/api/route'.length)) });
      if (!panelFederato && !verify(tokenHolder.value, given)) return socket.destroy();
      federation.forwardUpgrade({ req, socket, head, nodesPath, localPort: runtimePort, localCredential: () => tokenHolder.value, ingress: null, readonly: proxyReadonly, activeSockets: proxySockets, hopSecret: () => hopSecret, hubAttaches });
      return;
    }
    if (pathname.startsWith('/federation/route/')) {
      const ingress = federation.peerFromToken(nodesPath, bearerFrom(req));
      if (!ingress) return socket.destroy();
      federation.forwardUpgrade({ req, socket, head, nodesPath, localPort: runtimePort, localCredential: () => tokenHolder.value, ingress, readonly: proxyReadonly, activeSockets: proxySockets, hopSecret: () => hopSecret, hubAttaches });
      return;
    }
    if (pathname.startsWith('/api/panel/')) {
      handlePanelUpgrade({
        req, socket, head, resolveCellPanel,
        verifyToken: (t) => verify(tokenHolder.value, t),
        // Il cookie di visione apre le WS del pannello (la pagina nel frame
        // non puo' mettere header); Bearer e ?token= restano validi come prima.
        authorize: panelAuth.authorizeUpgrade,
        log: (entry) => diagnostics.record('panel-proxy', 'info', entry.outcome, {
          cell: entry.cell, reason: entry.reason, state: entry.outcome,
        }),
      });
      return;
    }
    if (pathname === '/node' || pathname.startsWith('/node/')) {
      handleNodeUpgrade({
        req, socket, head, resolveNode,
        verifyToken: (t) => verify(tokenHolder.value, t),
        readonly: proxyReadonly,
        activeSockets: proxySockets,
      });
      return;
    }
    try { socket.destroy(); } catch (_) {}
  }
  server.on('upgrade', routeUpgrade);
  wss.on('connection', (ws, req) => {
    if (admissionClosed) {
      try { ws.close(1001, 'shutting down'); } catch (_) {}
      return;
    }
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    // Preauth via header (attach remoto): quando l'upgrade arriva dal proxy
    // /node/<name> di un hub, il proxy ha gia' iniettato `Authorization: Bearer
    // of THIS node> while the attach frame carries the token
    // del hub. Un Bearer valido sull'upgrade vale come auth: e' lo STESSO
    // verify dello stesso token locale, solo su un canale diverso. I browser
    // non possono settare header sui WS -> il flusso locale resta identico
    // (token nel frame attach, mai in URL).
    const preauth = req ? verify(tokenHolder.value, bearerFrom(req)) : false;
    // Scope celle sull'ATTACH. Calcolato in modo sincrono di proposito: rendere
    // async questo handler rischierebbe di perdere i frame che arrivano prima
    // di bindWs. `/ws` attacca per NOME DI SESSIONE e senza questo gate ogni
    // filtro sugli elenchi sarebbe decorativo — basterebbe indovinare
    // `cloud-X`.
    const wsScope = wsCellScope(req);
    bindWs(ws, {
      openAttach,
      verifyToken: (t) => preauth || verify(tokenHolder.value, t),
      // Una sessione fuori scope viene trattata come inesistente: il client
      // riceve 4404, lo stesso codice di una sessione che non c'e'. Dire "esiste
      // ma non puoi" rivelerebbe proprio cio' che lo scope nasconde.
      isValidSession: (name) => sessionExistsImpl(name) && wsScope.allowsSession(name),
      runAction: (sess, action) => runAction(cfg.tmuxBin, sess, action),
      countClients: (sess) => attachedClients(cfg.tmuxBin, sess),
      defaults: wsBridgeDefaults(cfg),
      ptyGrace,
      onAttach: (sess) => attachedWs.set(ws, sess),
      diagnostics,
      dropCounter: wsDropCounter,
    });
    ws.on('close', () => attachedWs.delete(ws));
  });

  watcher.on('change', (session, files) => {
    for (const [client, sess] of attachedWs) {
      if (sess === session && client.readyState === 1) {
        try { client.send(JSON.stringify({ type: 'files', session, files })); } catch (_) {}
      }
    }
  });

  return {
    app, server, wss, cfg, token: tokenHolder.value, tokenStore, watcher, fleetP, updater, diagnostics,
    panelApp, panelServer, panelServerV6, reverseSlotListeners,
    shutdownController, closeOrdered,
    // Test/observability seam: publish a normalized state event through the
    // same per-peer projection the local producers use.
    notify: { publishState: notifier.publishState },
  };
}

function start(opts = {}) {
  const { server, cfg, panelServer, panelServerV6, shutdownController, closeOrdered } = createServer({ ...opts, cellLeaseEnabled: true });
  const log = opts.log || console.log;
  const nowMono = typeof opts.nowMono === 'function' ? opts.nowMono : () => performance.now();
  const setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : setTimeout;
  const clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : clearTimeout;
  const requestedPort = cfg.port;
  const nodesPath = opts.nodesPath || nodesStore.defaultNodesPath(cfg.home || os.homedir());
  const pairedPeers = nodesStore.hasPairedPeers(nodesStore.loadStore(nodesPath));
  const listenError = (error) => {
    if (typeof opts.onListenError === 'function') return opts.onListenError(error);
    throw error;
  };
  let listenRetryTimer = null;
  const cancelListenRetry = () => {
    if (listenRetryTimer !== null) {
      clearTimer(listenRetryTimer);
      listenRetryTimer = null;
    }
  };
  const registerDisarm = DISARM_HOOKS.get(server);
  if (typeof registerDisarm === 'function') {
    registerDisarm(cancelListenRetry);
  }
  // Porta pannello: scelta libera con lo STESSO
  // meccanismo di fallback della principale, ma piu' leggero — nessun peer
  // dipende ancora da un valore stabile persistito (a differenza di cfg.port,
  // che i tunnel pairati referenziano), quindi niente scrittura su
  // config.json: il frontend la scopre da /api/config a ogni avvio. Un
  // fallimento qui non deve MAI abbattere il control plane: e' un log, non
  // un throw — il pannello resta un'estensione, non un requisito di avvio.
  const startPanelV6 = () => {
    if (shutdownController.isDisarmed()) return;
    panelServerV6.once('error', (error) => {
      log(`panel: IPv6 loopback listener not available (${(error && error.code) || error}); IPv4 still serves the panel.`);
    });
    panelServerV6.listen(cfg.panelPort, '::1');
  };
  // Il ripiego del pannello si scrive nel log UNA volta per coppia richiesta/scelta: un nodo che si riavvia spesso
  // (aggiornamenti, servizio) non deve riempire il log con la stessa riga a ogni avvio e nascondere il resto.
  const panelNotePath = () => path.join(opts.configDir || path.join(cfg.home || os.homedir(), '.nexuscrew'), 'panel-port.note');
  const notePanelFallback = (requested, selected) => {
    const line = `${requested}>${selected}`;
    try { if (fs.readFileSync(panelNotePath(), 'utf8').trim() === line) return; } catch (_) { /* nessuna nota */ }
    log(`panel port ${requested} busy; selected ${selected}`);
    try { fs.mkdirSync(path.dirname(panelNotePath()), { recursive: true }); fs.writeFileSync(panelNotePath(), `${line}\n`); } catch (_) { /* best effort */ }
  };
  const startPanelServer = () => {
    if (shutdownController.isDisarmed()) return;
    // Il pannello non puo' condividere la porta del control plane: se la scelta cade li' (default 41821 con
    // port=41821, o un ripiego), si parte dalla successiva.
    const mainPort = cfg.port;
    const requestedPanelPort = cfg.panelPort;
    const skipMain = (p) => (p === mainPort ? (p >= 65535 ? 41821 : p + 1) : p);
    const tryPanelFallback = (candidate, remaining) => {
      if (shutdownController.isDisarmed()) return;
      panelServer.once('error', (error) => {
        if (shutdownController.isDisarmed()) return;
        if (error && error.code === 'EADDRINUSE' && remaining > 1) {
          tryPanelFallback(skipMain(candidate >= 65535 ? 41821 : candidate + 1), remaining - 1);
          return;
        }
        log(`panel: preferred port ${requestedPanelPort} busy and no fallback available (${(error && error.code) || error}); panel disabled this run.`);
      });
      panelServer.listen(candidate, cfg.bind, () => {
        if (shutdownController.isDisarmed()) { try { panelServer.close(); } catch (_) {} return; }
        cfg.panelPort = panelServer.address().port;
        notePanelFallback(requestedPanelPort, cfg.panelPort);
        startPanelV6();
      });
    };
    if (requestedPanelPort !== 0 && requestedPanelPort === mainPort) {
      tryPanelFallback(skipMain(requestedPanelPort >= 65535 ? 41821 : requestedPanelPort + 1), 200);
      return;
    }
    panelServer.once('error', (error) => {
      if (shutdownController.isDisarmed()) return;
      if (error && error.code === 'EADDRINUSE') { tryPanelFallback(skipMain(requestedPanelPort >= 65535 ? 41821 : requestedPanelPort + 1), 200); return; }
      log(`panel: failed to start (${(error && error.code) || error}); panel disabled this run.`);
    });
    panelServer.listen(requestedPanelPort, cfg.bind, () => {
      if (shutdownController.isDisarmed()) { try { panelServer.close(); } catch (_) {} return; }
      cfg.panelPort = panelServer.address().port;
      startPanelV6();
    });
  };
  const onListening = () => {
    if (shutdownController.isDisarmed()) {
      try { server.close(); } catch (_) {}
      return;
    }
    cfg.port = server.address().port;
    // Il token NON si stampa allo startup: finirebbe nei log del servizio
    // (journalctl/logfile). L'apertura autenticata passa da `nexuscrew show`.
    log(`nexuscrew on http://${cfg.bind}:${cfg.port}  (open with \`nexuscrew show\`)`);
    log('localhost-only — reach it via a user-controlled SSH or VPN channel.');
    startPanelServer();
  };
  // il ripiego automatico della porta principale NON si fa piu'. Un nodo che si sposta di porta cambia
  // origin: la PWA gia' installata resta sull'origin vecchia e quella nuova parte senza token, pin ne' ordine.
  // Se la porta e' occupata: (1) se e' il PROPRIO processo orfano (pidfile vivo) lo si aspetta, con un limite,
  // e si riprende la STESSA porta; (2) altrimenti errore chiaro. Una porta diversa la sceglie l'utente (--port).
  const ownPortWaitMs = opts.ownPortWaitMs === undefined ? 15000 : opts.ownPortWaitMs;
  const ownPortRetryMs = opts.ownPortRetryMs === undefined ? 500 : opts.ownPortRetryMs;
  const isOwnRuntime = typeof opts.isOwnRuntimeImpl === 'function' ? opts.isOwnRuntimeImpl : () => {
    try {
      const pidf = require('./cli/pidfile.js');
      const meta = pidf.readPidfile(pidf.defaultPidfilePath(cfg.home || os.homedir()));
      return !!meta && meta.pid !== process.pid && pidf.isAlive(meta) && (meta.port === undefined || Number(meta.port) === Number(requestedPort));
    } catch (_) { return false; }
  };
  const busyError = (cause) => {
    const e = new Error(messages.portMessage('busy-other', { port: requestedPort }, { lang: opts.lang }));
    e.code = 'EADDRINUSE'; e.cause = cause; return e;
  };
  const listenAfterOwn = (cause) => {
    const deadline = nowMono() + ownPortWaitMs;
    const attempt = () => {
      if (shutdownController.isDisarmed()) { cancelListenRetry(); return; }
      if (!isOwnRuntime()) { listenError(busyError(cause)); return; }
      if (nowMono() >= deadline) { listenError(busyError(cause)); return; }
      listenRetryTimer = setTimer(() => {
        listenRetryTimer = null;
        if (shutdownController.isDisarmed()) return;
        server.once('error', (error) => {
          if (shutdownController.isDisarmed()) return;
          if (error && error.code === 'EADDRINUSE') attempt(); else listenError(error);
        });
        server.listen(requestedPort, cfg.bind, onListening);
      }, ownPortRetryMs);
    };
    attempt();
  };
  const legacyFallback = (candidate, remaining) => {
    // Solo su richiesta esplicita (autoPort: true): gira su un'altra porta, senza scrivere config.json.
    if (shutdownController.isDisarmed()) return;
    server.once('error', (error) => {
      if (shutdownController.isDisarmed()) return;
      if (error && error.code === 'EADDRINUSE' && remaining > 1) { legacyFallback(candidate >= 65535 ? 41820 : candidate + 1, remaining - 1); return; }
      listenError(error);
    });
    server.listen(candidate, cfg.bind, () => {
      if (shutdownController.isDisarmed()) { try { server.close(); } catch (_) {} return; }
      log(`preferred port ${requestedPort} busy; running on ${server.address().port} for this run only`);
      onListening();
    });
  };
  server.once('error', (error) => {
    if (shutdownController.isDisarmed()) return;
    if (error && error.code === 'EADDRINUSE' && requestedPort !== 0) {
      if (pairedPeers) {
        const refused = new Error(messages.portMessage('busy-paired', { port: requestedPort }, { lang: opts.lang }));
        refused.code = 'EADDRINUSE_PAIRED';
        refused.cause = error;
        listenError(refused);
        return;
      }
      if (opts.autoPort === true) { legacyFallback(requestedPort >= 65535 ? 41820 : requestedPort + 1, 200); return; }
      listenAfterOwn(error);
      return;
    }
    listenError(error);
  });
  server.listen(requestedPort, cfg.bind, onListening);
  server.panelServer = panelServer;
  server.cfg = cfg;
  server.shutdownController = shutdownController;
  server.closeOrdered = closeOrdered;
  return server;
}

module.exports = { createServer, start, wsBridgeDefaults };

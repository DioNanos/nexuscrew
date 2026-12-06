'use strict';

const crypto = require('node:crypto');
const { NODE_ID_RE } = require('./store.js');
const { processOutbox, createRateLimiter } = require('./outbox.js');

const SESSION_RE = /^[a-f0-9]{32}$/;
const PROTOCOL = 'vl-node/1';
const PROTOCOL_V3 = 'vl-node-v3';
const MAX_WAIT_MS = 30_000;
const ONLINE_GRACE_MS = 45_000;
// How long the command of a vl-node-v3 poll stays open. It is the clock that
// says whether a node is online (ONLINE_GRACE_MS): a command does not stay open
// past the moment its node stops being online. The broker decides it when the
// node polls again: there is no timer, because the only moment it matters is
// the next poll.
const COMMAND_TTL_MS = ONLINE_GRACE_MS;
const COMMAND_EXPIRED = 'command-expired';

function boundedString(value, max = 128) {
  return typeof value === 'string' ? value.normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, max) : '';
}

function boundedInteger(value, min, max, fallback = 0) {
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

const MAX_ACK_RESULT_BYTES = 16_384;

function sanitizeAck(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !/^[a-f0-9]{32}$/.test(raw.id)) return null;
  if (!['ok', 'error', 'rejected'].includes(raw.status)) return null;
  let result = null;
  if (raw.result && typeof raw.result === 'object' && !Array.isArray(raw.result)) {
    try {
      const serialized = JSON.stringify(raw.result);
      if (typeof serialized === 'string') {
        const bytes = Buffer.byteLength(serialized, 'utf8');
        result = bytes > MAX_ACK_RESULT_BYTES
          ? { truncated: true, bytes }
          : JSON.parse(serialized);
      }
    } catch (_) {
      result = { truncated: true, bytes: 0 };
    }
  }
  return { id: raw.id, status: raw.status, ...(result ? { result } : {}) };
}

function sanitizeHealth(raw) {
  const health = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    state: ['starting', 'running', 'stopped', 'degraded', 'error'].includes(health.state)
      ? health.state : 'degraded',
    uptimeSec: boundedInteger(health.uptimeSec, 0, Number.MAX_SAFE_INTEGER),
    rssBytes: boundedInteger(health.rssBytes, 0, 1 << 30),
    processCount: boundedInteger(health.processCount, 1, 16, 1),
    brokerReachable: health.brokerReachable === true,
    childPid: boundedInteger(health.childPid, 1, 1 << 30, 0) || null,
    batteryPercent: boundedInteger(health.batteryPercent, 0, 100, -1),
    detail: boundedString(health.detail, 256),
  };
}

// --- eventi di sessione ---------------------------------------------------
// I kind ammessi sono una WHITELIST, non una blacklist: un kind sconosciuto
// cade fuori da solo. `tool_args` e `tool_result` non sono nell'elenco per una
// ragione precisa — contengono file, output di comandi e potenziali segreti, e
// viaggeranno solo su richiesta esplicita. Non troncarli: escluderli.
const EVENT_KINDS = new Set([
  'text', 'thinking', 'tool_start', 'tool_end', 'usage',
  'turn_end', 'done', 'error', 'gap', 'truncate', 'writer_epoch',
]);
// Questi non si perdono mai: senza di loro la UI mostra un turno che non
// finisce, indistinguibile da un nodo bloccato.
const TERMINAL_KINDS = new Set(['turn_end', 'done', 'error']);
// 16 KiB e non 64: il poll e' montato con express.json({ limit: '20kb' }) e
// oltre quel tetto la route risponde 413, cioe' il device si scollega.
const MAX_EVENTS_BYTES = 16_384;
const MAX_EVENT_TEXT = 4_096;
// Il ring vive in memoria e si perde al restart: la copia durevole e' il
// journal sul device. L'hub non accumula la conversazione nel tempo, e non la
// scrive su disco: la visibilita' e' viva, non e' un archivio.
const RING_MAX_EVENTS = 512;
const RING_MAX_BYTES = 262_144;

function sanitizeEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Number.isSafeInteger(raw.seq) || raw.seq < 0) return null;
  const kind = typeof raw.kind === 'string' ? raw.kind : '';
  if (!EVENT_KINDS.has(kind)) return null;
  const event = { seq: raw.seq, kind };
  const at = boundedInteger(raw.at, 0, Number.MAX_SAFE_INTEGER);
  if (at) event.at = at;
  const text = boundedString(raw.text, MAX_EVENT_TEXT);
  if (text) event.text = text;
  const name = boundedString(raw.name, 128);
  if (name) event.name = name;
  if (raw.isError === true) event.isError = true;
  const count = boundedInteger(raw.count, 0, Number.MAX_SAFE_INTEGER);
  if (count) event.count = count;
  return event;
}

function sanitizeEvents(raw) {
  if (!Array.isArray(raw)) return { events: [], dropped: 0 };
  const clean = [];
  for (const item of raw.slice(0, RING_MAX_EVENTS * 2)) {
    const event = sanitizeEvent(item);
    if (event) clean.push(event);
  }
  clean.sort((a, b) => a.seq - b.seq);

  // I terminali sono messi da parte PRIMA di spendere il budget, cosi' un
  // overflow di testo non puo' mangiarseli.
  const terminals = clean.filter((e) => TERMINAL_KINDS.has(e.kind));
  const rest = clean.filter((e) => !TERMINAL_KINDS.has(e.kind));
  const reserve = JSON.stringify(terminals).length + 64;
  const budget = MAX_EVENTS_BYTES - reserve;

  const kept = [];
  let used = 2;
  let dropped = 0;
  let firstDroppedSeq = 0;
  for (const event of rest) {
    const size = JSON.stringify(event).length + 1;
    if (used + size <= budget) {
      kept.push(event);
      used += size;
    } else {
      dropped += 1;
      if (!firstDroppedSeq) firstDroppedSeq = event.seq;
    }
  }

  const events = kept.concat(terminals);
  // Lo scarto e' SEMPRE dichiarato: un buco silenzioso in UI si legge come
  // "non e' successo niente", che e' peggio del buco.
  if (dropped > 0) events.push({ seq: firstDroppedSeq, kind: 'gap', count: dropped });
  events.sort((a, b) => a.seq - b.seq);
  return { events, dropped };
}

// La sessione VL dichiarata dal nodo (sidebar: «<device> · <n> sessioni»). Solo
// attach + label del profilo, mai contenuto: qualunque campo extra viene
// potato, non troncato — stessa disciplina della whitelist eventi. Assente o
// invalida -> null: un binario piu' vecchio non dichiara sessioni che non ha
// e non sparisce dalla lista.
function sanitizeSession(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.attached !== true && raw.attached !== false) return null;
  const profile = boundedString(raw.profile, 64);
  if (!profile) return null;
  return { attached: raw.attached, profile };
}

// `protocol` is the one the caller declared for the poll, v1 unless said. A
// heartbeat is read only in the protocol it was expected in: the route of v1
// passes nothing, so it refuses everything that is not vl-node/1, as before.
function sanitizeHeartbeat(raw, protocol = PROTOCOL) {
  if (!raw || raw.protocol !== protocol || !SESSION_RE.test(String(raw.sessionId || ''))
    || !Number.isSafeInteger(raw.seq) || raw.seq < 0) return null;
  const capabilities = Array.isArray(raw.capabilities)
    ? [...new Set(raw.capabilities.filter((item) => /^[a-z][a-z0-9_]{0,31}$/.test(String(item))))].slice(0, 32)
    : [];
  return {
    protocol,
    sessionId: raw.sessionId,
    seq: raw.seq,
    version: boundedString(raw.version, 64),
    capabilities,
    health: sanitizeHealth(raw.health),
    ack: sanitizeAck(raw.ack),
    session: sanitizeSession(raw.session),
  };
}

function createBroker(options = {}) {
  const now = options.now || Date.now;
  const setTimer = options.setTimeout || setTimeout;
  const clearTimer = options.clearTimeout || clearTimeout;
  const randomBytes = options.randomBytes || crypto.randomBytes;
  const optionsStorePath = options.storePath;
  const optionsOwnerId = options.ownerId;
  const optionsCellSubmit = options.cellSubmit || options.submit;
  const optionsFleetP = options.fleetStatus || options.fleetP;
  const optionsReadonly = options.readonly;
  const rateLimiter = options.rateLimiter || createRateLimiter();
  const states = new Map();

  function ensure(node) {
    let state = states.get(node.nodeId);
    if (!state) {
      state = {
        nodeId: node.nodeId,
        label: node.label,
        pairedAt: node.pairedAt,
        lastSeen: null,
        heartbeat: null,
        generation: 0,
        waiter: null,
        inflight: null,
        lastAck: null,
        events: [],
        eventsCursor: 0,
        eventsBytes: 0,
        outboxCursor: null,
      };
      states.set(node.nodeId, state);
    }
    state.label = node.label;
    state.pairedAt = node.pairedAt;
    return state;
  }

  function finishWaiter(state, value) {
    const waiter = state.waiter;
    if (!waiter) return false;
    state.waiter = null;
    clearTimer(waiter.timer);
    waiter.cleanup?.();
    waiter.resolve(value);
    return true;
  }

  // At-least-once: il device rimanda dall'ultimo cursore confermato, quindi
  // rivedere un seq gia' accettato e' normale, non un errore. Il dedup e' qui.
  function ingestEvents(state, raw) {
    const incoming = sanitizeEvents(raw);
    if (!incoming.events.length) return;
    for (const event of incoming.events) {
      if (event.seq <= state.eventsCursor) continue;
      state.events.push(event);
      state.eventsBytes += JSON.stringify(event).length;
      state.eventsCursor = event.seq;
    }
    while (state.events.length > RING_MAX_EVENTS || state.eventsBytes > RING_MAX_BYTES) {
      const evicted = state.events.shift();
      if (!evicted) break;
      state.eventsBytes -= JSON.stringify(evicted).length;
    }
  }

  function events(nodeId, { after = 0 } = {}) {
    const state = states.get(nodeId);
    if (!state) return { events: [], cursor: 0 };
    const from = Number.isSafeInteger(after) && after > 0 ? after : 0;
    return {
      events: from ? state.events.filter((e) => e.seq > from) : state.events.slice(),
      cursor: state.eventsCursor,
    };
  }

  // The command of a vl-node-v3 poll is open until its expiry: at the clock of
  // its expiresAt, and after, it is expired. A command without an expiry, which
  // is every command of a vl-node/1 node, never is.
  function expired(inflight) {
    return typeof inflight.expiresAt === 'number' && now() >= inflight.expiresAt;
  }

  function observe(node, raw, options = {}) {
    // Only the two protocols the broker knows. Anything else reads as v1,
    // which refuses every heartbeat that is not vl-node/1.
    const protocol = options.protocol === PROTOCOL_V3 ? PROTOCOL_V3 : PROTOCOL;
    const heartbeat = sanitizeHeartbeat(raw, protocol);
    if (!heartbeat) return { ok: false, code: 'invalid-heartbeat' };
    // Reaching this authenticated endpoint is itself the end-to-end proof.
    // Do not preserve a stale false value from the instant before send().
    heartbeat.health.brokerReachable = true;
    const state = ensure(node);
    // The first contact of a node of vl-node-v3 in this broker (a start, or
    // a forget and an enrollment again) takes the generation kept on its
    // enrollment, which is never lower than the one its node has seen
    // (enrollments.js): nothing of it is kept in memory between two starts.
    const firstContact = state.heartbeat === null;
    if (protocol === PROTOCOL_V3 && firstContact
      && Number.isSafeInteger(node.generation) && node.generation > state.generation) {
      state.generation = node.generation;
    }
    const sameSession = Boolean(state.heartbeat
      && state.heartbeat.sessionId === heartbeat.sessionId);
    if (sameSession
      && heartbeat.seq <= state.heartbeat.seq) return { ok: false, code: 'stale-sequence' };
    if (!sameSession) {
      if (firstContact) {
        // The first session of a state starts at one, as it always has.
        state.generation = Math.max(state.generation, 1);
      } else if (protocol === PROTOCOL_V3 && options.bumpGeneration) {
        // vl-node-v3: the generation is written on the enrollment before the
        // node sees it. One that cannot be written is not answered.
        const persisted = options.bumpGeneration(state.nodeId);
        if (!persisted || !persisted.ok) return { ok: false, code: 'enrollment-gone' };
        state.generation = Math.max(state.generation + 1, persisted.generation);
      } else {
        state.generation += 1;
      }
      finishWaiter(state, {
        type: 'superseded', generation: state.generation, sessionId: heartbeat.sessionId,
      });
      if (state.inflight) {
        state.lastAck = {
          id: state.inflight.id,
          status: 'error',
          result: { code: 'stale-session', detail: 'device session changed before ack' },
          at: now(),
        };
        state.inflight = null;
      }
    }
    state.lastSeen = now();
    state.heartbeat = heartbeat;
    ingestEvents(state, raw && raw.events);
    let acknowledged = false;
    let taken = false;
    let commandKeptOpen = false;
    if (heartbeat.ack && state.inflight && heartbeat.ack.id === state.inflight.id) {
      // 1. The ack of the command in flight closes it with that ack, at any age.
      state.lastAck = { ...heartbeat.ack, at: state.lastSeen };
      state.inflight = null;
      acknowledged = true;
      taken = true;
    } else if (protocol === PROTOCOL_V3) {
      // The cases of the vl-node-v3 poll, told apart by what arrived. The
      // device of v3 keeps its ack until it is confirmed, and takes no command
      // while it holds one.
      if (heartbeat.ack && !state.inflight) {
        // 2. No command in flight: nothing is kept, and the ack is confirmed.
        acknowledged = true;
      } else if (state.inflight && !heartbeat.ack) {
        // 5. The device is back without the command it was given: closed
        // now, its delivery unknown.
        state.lastAck = {
          id: state.inflight.id,
          status: 'error',
          result: {
            code: 'delivery-unknown',
            detail: 'device repolled without acknowledging the dispatched command',
          },
          at: state.lastSeen,
        };
        state.inflight = null;
      } else if (state.inflight && expired(state.inflight)) {
        // 4. The ack is of another command and this one is past its expiry:
        // the broker closes it, not the ack. Then as in 2.
        state.lastAck = {
          id: state.inflight.id,
          status: 'error',
          result: { code: COMMAND_EXPIRED, detail: 'the command expired before the device acknowledged it' },
          at: state.lastSeen,
        };
        state.inflight = null;
        acknowledged = true;
      } else if (state.inflight) {
        // 3. The ack is of another command and this one is still open:
        // nothing is closed, and the poll is answered idle (in poll).
        commandKeptOpen = true;
      }
    } else if (state.inflight && sameSession) {
      // vl-node/1, as it has been: the poll of the same session that does not
      // confirm the command closes it.
      state.lastAck = {
        id: state.inflight.id,
        status: 'error',
        result: {
          code: 'delivery-unknown',
          detail: 'device repolled without acknowledging the dispatched command',
        },
        at: state.lastSeen,
      };
      state.inflight = null;
    }
    // An ack that was not taken by its command is over with the request that
    // carried it: late, a repeat, or meant for someone else. The heartbeat
    // kept for the node does not keep it — it was the one place such an ack
    // could stay. The ack that was taken stays, as the answer to its command.
    if (!taken) state.heartbeat.ack = null;
    return { ok: true, state, acknowledged, commandKeptOpen };
  }

  async function poll(node, rawHeartbeat, options = {}) {
    const { waitMs = MAX_WAIT_MS, signal = null } = options;
    const observed = observe(node, rawHeartbeat, { protocol: options.protocol });
    if (!observed.ok) return { type: 'error', code: observed.code };
    const state = observed.state;
    finishWaiter(state, {
      type: 'superseded', generation: state.generation, sessionId: state.heartbeat.sessionId,
    });
    // Identity of THIS poll. Processing the outbox waits for the
    // directory della flotta, e nel frattempo un altro poll (seq piu'
    // recente, sessione nuova, o forget + ri-pair) puo' superarlo. Dopo
    // l'await l'identita' si ricontrolla: un poll superato non deve
    // installare un waiter sopra quello piu' recente, e risponde subito.
    const heartbeatAtEntry = state.heartbeat;
    const generationAtEntry = state.generation;

    // Ingest outbox if present
    if (rawHeartbeat && Array.isArray(rawHeartbeat.outbox) && rawHeartbeat.outbox.length > 0) {
      const outboxResult = await processOutbox({
        outbox: rawHeartbeat.outbox,
        node,
        storePath: options.storePath || optionsStorePath,
        ownerId: options.ownerId || optionsOwnerId,
        fleetStatus: options.fleetStatus || options.fleetP || optionsFleetP,
        submit: options.cellSubmit || options.submit || optionsCellSubmit,
        now,
        rateLimiter,
        readonly: options.readonly || optionsReadonly,
      });
      if (outboxResult.cursor) {
        state.outboxCursor = outboxResult.cursor;
      }
      // The session, the generation or the sequence changed while
      // questo poll attendeva la directory (oppure il nodo e' stato
      // dimenticato): il poll e' superato. Non tocca il waiter corrente —
      // che appartiene al poll piu' recente — e risponde subito. Un evento
      // di forget durante l'attesa risponde revoked: il nodo non e' piu'
      // in questa tabella.
      if (states.get(state.nodeId) !== state
        || state.heartbeat !== heartbeatAtEntry
        || state.generation !== generationAtEntry) {
        return {
          type: states.get(state.nodeId) === state ? 'superseded' : 'revoked',
          generation: state.generation,
          eventsCursor: state.eventsCursor,
          outboxCursor: state.outboxCursor,
        };
      }
    }

    if (observed.acknowledged) {
      return {
        type: 'acknowledged',
        generation: state.generation,
        eventsCursor: state.eventsCursor,
        outboxCursor: state.outboxCursor,
      };
    }
    // Case 3 of vl-node-v3: the device came back with the ack of another
    // command while this one is still open. It is answered idle at once and
    // waits for nothing: a device that holds an ack takes no command.
    if (observed.commandKeptOpen) {
      return {
        type: 'idle',
        generation: state.generation,
        eventsCursor: state.eventsCursor,
        outboxCursor: state.outboxCursor,
      };
    }
    // Il cursore viaggia su OGNI risposta, anche su un poll scaduto a vuoto:
    // e' cosi' che il device sa quando puo' liberare il proprio buffer.
    return armWaiter(state, waitMs, signal).then((value) => ({
      ...value,
      eventsCursor: state.eventsCursor,
      outboxCursor: state.outboxCursor,
    }));
  }

  // The wait of a poll: one waiter per node, and the newer poll takes the
  // place of the older one (superseded); a command ends it at once, and the
  // timer ends it idle. The poll of v1 and the one of vl-node-v3 (`waitFor`)
  // wait the same way.
  function armWaiter(state, waitMs = MAX_WAIT_MS, signal = null) {
    const boundedWait = Math.max(1, Math.min(MAX_WAIT_MS, Number(waitMs) || MAX_WAIT_MS));
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null, cleanup: null };
      waiter.timer = setTimer(() => {
        if (state.waiter === waiter) state.waiter = null;
        waiter.cleanup?.();
        resolve({ type: 'idle', generation: state.generation });
      }, boundedWait);
      // Nessun unref: il timer e' REF perche' la promise del poll si risolva
      // sempre (test e shutdown); il flush alla chiusura evita attese residue.
      if (signal) {
        const onAbort = () => {
          if (state.waiter === waiter) state.waiter = null;
          clearTimer(waiter.timer);
          resolve({ type: 'aborted', generation: state.generation });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      state.waiter = waiter;
    });
  }

  // The wait of a vl-node-v3 poll (v3-routes.js): the node has just been
  // observed, and nothing is in flight that the poll has to answer first.
  // It ends as the poll of v1 does, and `revoked` when the node was
  // forgotten while it waited, which is its unpair.
  function waitFor(nodeId, options = {}) {
    const state = states.get(nodeId);
    if (!state) return Promise.resolve({ type: 'revoked', generation: 0 });
    return armWaiter(state, options.waitMs, options.signal);
  }

  // The owner asked a node of vl-node-v3 to unpair. The request dominates: a
  // command in flight closes with an unknown delivery and that as the cause,
  // and a poll that is waiting ends at once, so that the node reads the
  // request on this poll and not at the end of its wait.
  function unpairRequested(nodeId) {
    const state = states.get(nodeId);
    if (!state || !state.heartbeat || state.heartbeat.protocol !== PROTOCOL_V3) return false;
    if (state.inflight) {
      state.lastAck = {
        id: state.inflight.id,
        status: 'error',
        result: {
          code: 'unpair-requested',
          detail: 'the owner asked the node to unpair before the device acknowledged the command',
        },
        at: now(),
      };
      state.inflight = null;
    }
    finishWaiter(state, { type: 'idle', generation: state.generation });
    return true;
  }

  // The session a node is on, with its generation, for the route of
  // vl-node-v3: a poll that waited has to tell whether it is still the
  // current one.
  function sessionOf(nodeId) {
    const state = states.get(nodeId);
    return state && state.heartbeat
      ? { sessionId: state.heartbeat.sessionId, generation: state.generation, protocol: state.heartbeat.protocol }
      : null;
  }

  function dispatch(nodeId, command, protocol = null) {
    if (!NODE_ID_RE.test(String(nodeId || ''))) return { ok: false, code: 'invalid-node-id' };
    const state = states.get(nodeId);
    if (!state || !state.waiter || !state.heartbeat || now() - state.lastSeen > ONLINE_GRACE_MS) {
      return { ok: false, code: 'node-offline' };
    }
    // A caller that says which protocol it is talking to is answered only by
    // a node of that protocol: the owner of a node enrolled as vl-node-v3
    // never reaches a node of v1 that carries the same id, nor the other way.
    if (protocol && state.heartbeat.protocol !== protocol) {
      return { ok: false, code: 'protocol-mismatch' };
    }
    if (state.inflight) return { ok: false, code: 'command-in-flight' };
    const id = randomBytes(16).toString('hex');
    const envelope = { id, issuedAt: now(), generation: state.generation, ...command };
    // The command of a node that polls as vl-node-v3 carries its expiry. The
    // envelope the device receives is not touched: only the record kept here.
    const expiresAt = state.heartbeat.protocol === PROTOCOL_V3 ? envelope.issuedAt + COMMAND_TTL_MS : null;
    state.inflight = {
      id,
      kind: command.kind,
      status: 'submitted',
      submittedAt: envelope.issuedAt,
      ...(expiresAt === null ? {} : { expiresAt }),
    };
    if (!finishWaiter(state, { type: 'command', command: envelope })) {
      state.inflight = null;
      return { ok: false, code: 'node-offline' };
    }
    return { ok: true, id, status: 'submitted', generation: state.generation };
  }

  // Chiusura/shutdown: i waiter pendenti si risolvono SUBITO (idle) cosi' il
  // processo puo' terminare senza aspettare i boundedWait residui.
  function flushPendingWaiters() {
    let flushed = 0;
    for (const state of states.values()) {
      if (state.waiter) { finishWaiter(state, { type: 'idle', generation: state.generation }); flushed += 1; }
    }
    return flushed;
  }


  // A caller that says which protocol it is talking to forgets a state of
  // that protocol only. With one id on both stores of a hub, written by
  // hand (the routes refuse to make it), the DELETE and the unpair of v1
  // leave the poll of a vl-node-v3 node alone, and the unpair of vl-node-v3
  // leaves the poll of v1 alone. A state that has not said which protocol
  // it is has nothing to protect.
  function forget(nodeId, protocol = null) {
    const state = states.get(nodeId);
    if (state && (!protocol || !state.heartbeat || state.heartbeat.protocol === protocol)) {
      finishWaiter(state, { type: 'revoked' });
      return states.delete(nodeId);
    }
    return false;
  }

  function list(nodes) {
    const at = now();
    return nodes.map((node) => {
      const state = states.get(node.nodeId);
      const online = Boolean(state && (state.waiter || state.inflight)
        && state.lastSeen !== null && at - state.lastSeen <= ONLINE_GRACE_MS);
      return {
        ...node,
        online,
        lastSeen: state?.lastSeen ?? null,
        generation: state?.generation ?? 0,
        version: state?.heartbeat?.version || '',
        capabilities: state?.heartbeat?.capabilities || [],
        health: state?.heartbeat?.health || null,
        session: state?.heartbeat?.session ?? null,
        inflight: state?.inflight || null,
        lastAck: state?.lastAck || null,
      };
    });
  }

  return {
    poll, dispatch, forget, list, observe, events, flushPendingWaiters,
    waitFor, unpairRequested, sessionOf, _states: states,
  };
}

module.exports = {
  SESSION_RE,
  PROTOCOL,
  PROTOCOL_V3,
  MAX_WAIT_MS,
  ONLINE_GRACE_MS,
  COMMAND_TTL_MS,
  sanitizeHeartbeat,
  sanitizeHealth,
  sanitizeAck,
  sanitizeSession,
  sanitizeEvents,
  EVENT_KINDS,
  TERMINAL_KINDS,
  MAX_ACK_RESULT_BYTES,
  MAX_EVENTS_BYTES,
  RING_MAX_EVENTS,
  RING_MAX_BYTES,
  createBroker,
};

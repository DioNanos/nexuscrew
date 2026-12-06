// Prompt input and delivery helpers
// (conteggio byte UTF-8, tetto del body JSON, traduzione codici d'errore e
// correlazione per ID dell'esito con il contratto legacy `inflight`/`lastAck`).
import { VL_PROMPT_MAX, vlCommandStatus } from './vl-node-detail.js';

export { VL_PROMPT_MAX };

// Stesso tetto del parser JSON sulla route `POST /:nodeId/commands`
// (`lib/vl-nodes/routes.js:202`, `express.json({ limit: '8kb' })`).
export const VL_COMMAND_BODY_MAX = 8 * 1024;

// Scadenza di osservazione dell'ACK: allineata a `ONLINE_GRACE_MS` del broker
// (`lib/vl-nodes/broker.js:10`, 45 s = un intero poll da 30 s + 15 s di grazia).
// Se entro questa finestra dal 202 non arriva un ACK per l'ID sottomesso
// (anche se il nodo va offline), l'esito diventa ignoto senza retry automatico.
export const VL_PROMPT_ACK_TIMEOUT_MS = 45_000;

const UTF8 = new TextEncoder();

export function utf8ByteLength(value) {
  if (typeof value !== 'string' || !value) return 0;
  return UTF8.encode(value).length;
}

// Misura i byte UTF-8 del body JSON effettivo spedito da `sendVlNodeCommand`:
// un testo entro 4096 byte con molti caratteri escaped (es. 4096 virgolette)
// puo' superare gli 8 KiB della busta JSON e ricevere 413 dal server.
export function promptBodyByteLength(text) {
  if (typeof text !== 'string') return 0;
  return UTF8.encode(JSON.stringify({ kind: 'prompt', args: { text } })).length;
}

// ACK sintetici emessi dal broker (`lib/vl-nodes/broker.js:244-272`) quando non
// puo' provare se il comando sia stato consegnato o eseguito: vanno resi come
// «esito ignoto», non come rifiuto del nodo.
const UNKNOWN_ACK_CODES = Object.assign(Object.create(null), {
  'delivery-unknown': true,
  'stale-session': true,
});

const KNOWN_REJECTION_KEYS = Object.assign(Object.create(null), {
  'no-session': 'vl-composer-rej-no-session',
  'session-not-attached': 'vl-composer-rej-no-session',
  'session-unavailable': 'vl-composer-rej-no-session',
  'session-profile-unresolved': 'vl-composer-rej-profile',
  'profile-unresolved': 'vl-composer-rej-profile',
  'unknown-profile': 'vl-composer-rej-profile',
  'invalid-profile': 'vl-composer-rej-profile',
  'prompt-too-large': 'vl-composer-over-limit',
  'payload-too-large': 'vl-composer-over-limit',
  busy: 'vl-composer-busy',
  'command-in-flight': 'vl-composer-busy',
});

function resultCodes(result) {
  if (!result || typeof result !== 'object') return [];
  const out = [];
  for (const raw of [result.code, result.reason, result.error]) {
    if (typeof raw === 'string' && raw.trim()) out.push(raw.trim());
  }
  return out;
}

function isUnknownAckResult(result) {
  for (const code of resultCodes(result)) {
    if (Object.hasOwn(UNKNOWN_ACK_CODES, code)) return true;
  }
  return false;
}

function rejectionKeyFromResult(result) {
  for (const code of resultCodes(result)) {
    if (Object.hasOwn(KNOWN_REJECTION_KEYS, code)) return KNOWN_REJECTION_KEYS[code];
  }
  return 'vl-composer-status-rejected';
}

export function isTerminalDelivery(delivery) {
  return Boolean(delivery && typeof delivery === 'object' && delivery.terminal === true);
}

// Traduce un errore HTTP/trasporto in una chiave i18n chiusa: mai testo
// grezzo del server, mai codici inglesi concatenati.
export function vlPromptErrorKey(err) {
  const status = err?.status;
  const code = String(err?.data?.error || err?.message || '').trim();
  if (status === 409 && code === 'command-in-flight') return 'vl-composer-busy';
  if (status === 409 && code === 'node-offline') return 'vl-composer-err-offline';
  if (status === 413 || code === 'body too large') return 'vl-composer-err-too-large';
  if (status === 400) return 'vl-composer-err-invalid';
  if (status === 401) return 'vl-composer-err-unauthorized';
  if (status === 403) return 'vl-composer-err-forbidden';
  if (status === 404) return 'vl-composer-err-not-found';
  if (!Number.isFinite(status) || status >= 500) return 'vl-composer-status-unknown';
  return 'vl-composer-err-generic';
}

// Correla un invio pendente (`pending`) con `inflight` e `lastAck` del nodo.
// Un esito terminale definitivo (`terminal: true`, es. accepted, rejected,
// ACK sintetico correlato o scadenza) resta congelato in `pending.terminal`.
// Un «ignoto» dedotto solo da un ID estraneo in inflight/lastAck resta
// provvisorio (`terminal: false`) fino alla scadenza, così un ACK valido per
// questo ID arrivato dopo un riordino GET/POST puo' ancora chiudere l'invio.
export function vlPromptDeliveryState({
  pending,
  inflight = null,
  lastAck = null,
  now = Date.now(),
  ackTimeoutMs = VL_PROMPT_ACK_TIMEOUT_MS,
}) {
  if (!pending) return null;
  if (pending.terminal) return pending.terminal;
  if (pending.unknown || !pending.id) {
    return { kind: 'unknown', key: 'vl-composer-status-unknown', terminal: true };
  }
  if (lastAck && lastAck.id === pending.id) {
    if (lastAck.status === 'ok') {
      return { kind: 'accepted', key: 'vl-composer-status-accepted', terminal: true };
    }
    if (isUnknownAckResult(lastAck.result)) {
      return { kind: 'unknown', key: 'vl-composer-status-unknown', terminal: true };
    }
    return { kind: 'rejected', key: rejectionKeyFromResult(lastAck.result), terminal: true };
  }
  if (
    Number.isFinite(pending.submittedAt)
    && Number.isFinite(ackTimeoutMs)
    && ackTimeoutMs > 0
    && now - pending.submittedAt >= ackTimeoutMs
  ) {
    return { kind: 'unknown', key: 'vl-composer-status-unknown', terminal: true };
  }
  // Ignora un `inflight` gia' presente nella baseline pre-submit: puo' restare
  // nella fotografia della UI fino al poll successivo anche se sul broker si e'
  // gia' chiuso prima del nostro 202.
  const staleBaselineInflight = Boolean(
    inflight && typeof inflight === 'object'
    && inflight.id && pending.baselineInflightId
    && inflight.id === pending.baselineInflightId
  );
  const currentInflight = staleBaselineInflight ? null : inflight;

  if (currentInflight && typeof currentInflight === 'object') {
    if (currentInflight.id && currentInflight.id !== pending.id) {
      return { kind: 'unknown', key: 'vl-composer-status-unknown', terminal: false };
    }
    return { kind: 'inflight', key: 'vl-composer-status-inflight', terminal: false };
  }
  const isBaselineAck = Boolean(
    lastAck && lastAck.id && (
      lastAck.id === pending.baselineAckId
      || (pending.baselineInflightId && lastAck.id === pending.baselineInflightId)
    )
  );
  if (lastAck && lastAck.id && !isBaselineAck) {
    return { kind: 'unknown', key: 'vl-composer-status-unknown', terminal: false };
  }
  const status = vlCommandStatus({ inflight: currentInflight, lastAck }, pending);
  if (!status) return { kind: 'unknown', key: 'vl-composer-status-unknown', terminal: false };
  if (status.phase === 'inflight') return { kind: 'inflight', key: 'vl-composer-status-inflight', terminal: false };
  if (status.phase === 'submitted') return { kind: 'submitted', key: 'vl-composer-status-submitted', terminal: false };
  if (status.phase === 'done') {
    if (status.status === 'ok') return { kind: 'accepted', key: 'vl-composer-status-accepted', terminal: true };
    if (isUnknownAckResult(status.result)) return { kind: 'unknown', key: 'vl-composer-status-unknown', terminal: true };
    return { kind: 'rejected', key: rejectionKeyFromResult(status.result), terminal: true };
  }
  return { kind: 'unknown', key: 'vl-composer-status-unknown', terminal: false };
}

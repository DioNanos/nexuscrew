'use strict';

const express = require('express');
const { bearerFrom } = require('../auth/middleware.js');
const store = require('./store.js');
const enrollments = require('./enrollments.js');
const { PROTOCOL, MAX_WAIT_MS, PROTOCOL_V3 } = require('./broker.js');

const OWNER_ID_RE = /^[a-f0-9]{16,64}$/;
const SIMPLE_COMMANDS = new Set([
  'status', 'health', 'start', 'stop', 'restart', 'version', 'capabilities', 'unpair',
]);
const MAX_CANDIDATE_BYTES = 2_621_440;
/// Stesso tetto dichiarato dal device (`MAX_PROMPT_TEXT` in protocol.rs): due
/// numeri diversi qui e la' vorrebbero dire consegnare comandi che il nodo
/// rifiuta.
const MAX_PROMPT_TEXT = 4 * 1024;
// What a node enrolled as vl-node-v3 can be told to do, with no arguments
// (VL poll.rs, `CommandKind`). Anything else is refused before the broker:
// the node would answer it with a rejected ack, and a command refused is
// better than a command queued to be refused.
const V3_COMMANDS = Object.freeze(['status', 'health', 'version']);
const V3_COMMANDS_SET = new Set(V3_COMMANDS);

function commandOf(body) {
  if (!body || typeof body.kind !== 'string') return null;
  if (SIMPLE_COMMANDS.has(body.kind)) {
    if (body.args !== undefined && (typeof body.args !== 'object' || body.args === null
      || Array.isArray(body.args) || Object.keys(body.args).length > 0)) return null;
    return { kind: body.kind, args: {} };
  }
  // L'unico verbo che porta testo dell'utente fino alla sessione del device.
  // Il tetto e' lo stesso che il nodo dichiara (4 KiB): rifiutare QUI cio' che
  // il device rifiuterebbe comunque evita un comando in volo destinato a
  // fallire, e un `submitted` che l'operatore leggerebbe come «e' partito».
  if (body.kind === 'prompt') {
    const args = body.args;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
    if (Object.keys(args).join(',') !== 'text') return null;
    if (typeof args.text !== 'string') return null;
    if (args.text.length < 1 || Buffer.byteLength(args.text, 'utf8') > MAX_PROMPT_TEXT) return null;
    return { kind: 'prompt', args: { text: args.text } };
  }
  if (body.kind === 'logs') {
    const limit = body.args && body.args.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return null;
    return { kind: 'logs', args: { limit } };
  }
  if (body.kind === 'update_candidate') {
    const args = body.args;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
    const keys = Object.keys(args).sort();
    if (keys.join(',') !== 'sha256,size,url,version') return null;
    if (typeof args.url !== 'string' || args.url.length > 2048) return null;
    let parsed;
    try { parsed = new URL(args.url); } catch (_) { return null; }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    if (!/^[a-f0-9]{64}$/.test(String(args.sha256 || ''))) return null;
    if (!Number.isSafeInteger(args.size) || args.size < 1 || args.size > MAX_CANDIDATE_BYTES) return null;
    if (typeof args.version !== 'string' || !/^[A-Za-z0-9._+-]{1,64}$/.test(args.version)) return null;
    return {
      kind: body.kind,
      args: { url: parsed.toString(), sha256: args.sha256, size: args.size, version: args.version },
    };
  }
  return null;
}

function nodeToken(req) {
  const token = bearerFrom(req);
  return store.TOKEN_RE.test(String(token || '')) ? token : null;
}

function jsonBodyError(error, _req, res, _next) {
  if (error && (error.type === 'entity.too.large' || error.status === 413)) {
    return res.status(413).json({ error: 'body too large' });
  }
  if (error instanceof SyntaxError) return res.status(400).json({ error: 'invalid JSON' });
  return res.status(400).json({ error: String(error?.message || error) });
}

// What is written about a poll that failed: which node, a reason from a
// closed list, and the class of the failure when it is a known one. Never the
// text of the exception: that can quote the store, its path or the request.
// After the store answers, a failure is just internal: the broker may have
// accepted the ack already, and calling that a rejection would be a guess.
function pollFailureReason(phase) {
  return phase === 'store' ? 'store-unavailable' : 'internal';
}

function pollFailureClass(error) {
  const name = error && error.constructor && error.constructor.name;
  if (name === 'Error' || name === 'TypeError' || name === 'SyntaxError') return name;
  return 'other';
}

function pollFailureLine(nodeId, phase, error) {
  const who = store.NODE_ID_RE.test(String(nodeId || '')) ? nodeId : 'unknown';
  return (
    `[nexuscrew] vl-nodes poll failed node=${who}` +
    ` reason=${pollFailureReason(phase)} error=${pollFailureClass(error)}`
  );
}

function publicRoutes({ storePath, broker, ownerId, cellSubmit, fleetP, readonly = () => false, logError }) {
  const r = express.Router();
  const body = express.json({ limit: '24kb' });
  const writeError = logError || ((line) => {
    try { process.stderr.write(`${line}\n`); } catch (_) {}
  });
  // The enrollments of vl-node-v3 live beside the nodes of v1.
  const enrollmentsPath = enrollments.pathBeside(storePath);

  // One node id, one protocol on a hub: the broker keeps one state per id,
  // whichever protocol polls. An id enrolled as vl-node-v3 is not paired as
  // vl-node/1, as a node of v1 is not enrolled as vl-node-v3 (v3-routes.js).
  // The pair asks the store of the enrollments whether the id is taken
  // there. A store that is not there holds no enrollment, and the pair goes
  // on as it always did; one that is there and cannot be read is a 503, as
  // the join of vl-node-v3 answers for the store of v1: an id that cannot be
  // told is not paired, and nothing is written.
  function v3EnrollmentOf(nodeId) {
    let records;
    try {
      records = enrollments.listEnrollments(enrollmentsPath);
    } catch (error) {
      const who = store.NODE_ID_RE.test(String(nodeId || '')) ? nodeId : 'unknown';
      const name = error && error.constructor && error.constructor.name;
      writeError(`[nexuscrew] vl-nodes pair failed node=${who} error=${typeof name === 'string' ? name : 'other'}`);
      return { down: true };
    }
    return { taken: records.some((record) => record.nodeId === nodeId) };
  }

  r.post('/pair', body, (req, res) => {
    const localOwner = ownerId();
    if (!OWNER_ID_RE.test(String(localOwner || ''))) return res.status(503).json({ error: 'owner identity unavailable' });
    if (!req.body || req.body.protocol !== PROTOCOL) return res.status(400).json({ error: 'unsupported protocol' });
    const invite = req.get('x-vl-invite');
    const v3 = v3EnrollmentOf(req.body.nodeId);
    if (v3.down) return res.status(503).json({ error: 'enrollment store unavailable' });
    // The id of a node enrolled as vl-node-v3 is taken, like the id of a node of v1.
    const paired = v3.taken
      ? { ok: false, code: 'node-exists' }
      : store.pairNode(storePath, {
        invite,
        nodeId: req.body.nodeId,
        label: req.body.label,
      });
    if (!paired.ok) {
      const status = paired.code === 'node-exists' ? 409
        : paired.code === 'invite-expired-or-used' ? 410 : 400;
      return res.status(status).json({ error: paired.code });
    }
    return res.status(201).json({
      protocol: PROTOCOL,
      ownerId: localOwner,
      nodeId: paired.node.nodeId,
      label: paired.node.label,
      token: paired.token,
      pollMaxMs: MAX_WAIT_MS,
    });
  });

  r.post('/poll', body, async (req, res) => {
    // For the catch, when the poll fails: the node it belongs to (once
    // validated) and how far the request had got.
    let token = null;
    let nodeId = null;
    let phase = 'store';
    try {
      token = nodeToken(req);
      const node = token && store.authenticate(storePath, token);
      if (!node || req.body?.nodeId !== node.nodeId) return res.status(401).json({ error: 'unauthorized-node' });
      nodeId = node.nodeId;
      phase = 'after-store';
      const abort = new AbortController();
      req.once('aborted', () => abort.abort());
      const result = await broker.poll(node, req.body, {
        waitMs: Number(req.get('x-vl-wait-ms')) || MAX_WAIT_MS,
        signal: abort.signal,
        storePath,
        ownerId,
        cellSubmit,
        fleetP,
        readonly,
      });
      if (res.headersSent || res.destroyed) return undefined;
      // Il cursore degli eventi viaggia in un HEADER, non nel corpo: la risposta
      // a un poll scaduto e' un 204 senza corpo, e senza header il device non
      // saprebbe mai fin dove sono stati accettati i suoi eventi — continuerebbe
      // a rimandarli. L'header sta su OGNI risposta, anche su quelle vuote.
      if (Number.isSafeInteger(result?.eventsCursor)) {
        res.set('x-vl-events-cursor', String(result.eventsCursor));
      }
      if (result?.outboxCursor) {
        res.set('x-vl-outbox-cursor', String(result.outboxCursor));
      }
      if (result?.type === 'command') return res.json({ protocol: PROTOCOL, command: result.command });
      if (result?.type === 'idle' || result?.type === 'aborted' || result?.type === 'acknowledged') {
        return res.status(204).end();
      }
      if (result?.type === 'superseded') return res.status(409).json({ error: 'stale-session', generation: result.generation });
      if (result?.type === 'revoked') return res.status(401).json({ error: 'unpaired' });
      return res.status(400).json({ error: result?.code || 'invalid-heartbeat' });
    } catch (error) {
      if (res.headersSent || res.destroyed) return undefined;
      // The answer says nothing, on purpose; the reason goes to the log.
      writeError(pollFailureLine(nodeId, phase, error));
      return res.status(500).json({ error: 'poll-failed' });
    }
  });

  r.post('/unpair', body, (req, res) => {
    const token = nodeToken(req);
    const node = token && store.authenticate(storePath, token);
    if (!node || req.body?.nodeId !== node.nodeId || req.body?.protocol !== PROTOCOL) {
      return res.status(401).json({ error: 'unauthorized-node' });
    }
    store.removeNode(storePath, node.nodeId);
    // Said with its protocol: the state of a vl-node-v3 node with the same id is not this node's.
    broker.forget(node.nodeId, PROTOCOL);
    return res.status(204).end();
  });

  r.use(jsonBodyError);

  return r;
}

function apiRoutes({ storePath, broker, ownerId, readonly = () => false }) {
  const r = express.Router();
  // The enrollments of vl-node-v3 live beside the nodes of v1. Their store is
  // read only for a node id that is not one of v1 and, in the list, after
  // them: a node of v1 is answered as it has always been, whatever the other
  // file says.
  const enrollmentsPath = enrollments.pathBeside(storePath);

  // The enrollment of the owner of this hub with this node id, or null when
  // the answer has been sent: the one v1 gives for a node that is not paired,
  // or 503 for a store that cannot be read.
  function v3Node(req, res) {
    let entry;
    try {
      entry = enrollments.listEnrollments(enrollmentsPath)
        .find((record) => record.nodeId === req.params.nodeId) || null;
    } catch (_) {
      res.status(503).json({ error: 'enrollment store unavailable' });
      return null;
    }
    if (!entry || entry.ownerInstanceId !== ownerId()) {
      res.status(404).json({ error: 'node not paired' });
      return null;
    }
    return entry;
  }

  // The command of the owner to a node enrolled as vl-node-v3: one of the
  // three the node declares, with no arguments. It reaches the node on a
  // poll in wait only, like the commands of v1: nothing is queued.
  function commandV3(req, res, entry) {
    const body = req.body || {};
    const noArgs = body.args === undefined || (body.args && typeof body.args === 'object'
      && !Array.isArray(body.args) && Object.keys(body.args).length === 0);
    if (typeof body.kind !== 'string' || !V3_COMMANDS_SET.has(body.kind) || !noArgs) {
      return res.status(400).json({
        error: 'unsupported command for a vl-node-v3 node', commands: V3_COMMANDS,
      });
    }
    // A request to unpair takes the place of any command.
    if (entry.unpairRequested) return res.status(409).json({ error: 'unpair-pending' });
    const result = broker.dispatch(entry.nodeId, { kind: body.kind, args: {} }, PROTOCOL_V3);
    if (!result.ok) {
      return res.status(result.code === 'invalid-node-id' ? 400 : 409).json({ error: result.code });
    }
    return res.status(202).json({
      id: result.id,
      status: result.status,
      protocol: PROTOCOL_V3,
      note: 'submitted confirms delivery to a poll in wait only; completion requires the node ack',
    });
  }

  // The request of the owner to unpair a node enrolled as vl-node-v3. It is
  // written on the enrollment and the node confirms it: the answer says that
  // it is pending, never that it is done. A poll in wait reads it at once.
  function requestUnpairV3(req, res, entry) {
    try {
      if (!enrollments.requestUnpair(enrollmentsPath, entry.enrollmentId)) {
        return res.status(404).json({ error: 'node not paired' });
      }
      const askedAt = enrollments.loadEnrollments(enrollmentsPath).enrollments
        .find((record) => record.enrollmentId === entry.enrollmentId);
      if (typeof broker.unpairRequested === 'function') broker.unpairRequested(entry.nodeId);
      return res.status(202).json({
        nodeId: entry.nodeId,
        protocol: PROTOCOL_V3,
        unpairRequested: true,
        pending: true,
        unpairRequestedAt: askedAt ? askedAt.unpairRequestedAt : null,
        note: 'pending: the enrollment stays until the node confirms the unpair',
      });
    } catch (_) {
      return res.status(503).json({ error: 'enrollment store unavailable' });
    }
  }

  r.get('/', (_req, res) => {
    const localOwner = ownerId();
    if (!OWNER_ID_RE.test(String(localOwner || ''))) return res.status(503).json({ error: 'owner identity unavailable' });
    const nodes = broker.list(store.listNodes(storePath)).map((node) => ({
      ...node,
      id: `${localOwner}:VL-${node.nodeId}`,
      instanceId: localOwner,
      cell: `VL-${node.nodeId.slice(0, 8)}`,
      canReceive: false,
      canManage: node.online === true,
      protocol: PROTOCOL,
    }));
    // The enrollments of vl-node-v3 come after the nodes of v1, each with
    // what the broker knows of it and with its protocol said.
    let enrolledList;
    try {
      enrolledList = enrollments.listEnrollments(enrollmentsPath, localOwner);
    } catch (_) {
      // The nodes of v1 are still an answer. What cannot be read is said.
      return res.json({
        instanceId: localOwner, protocol: PROTOCOL, nodes, enrollmentsUnavailable: true,
      });
    }
    const known = broker.list(enrolledList.map((entry) => ({
      nodeId: entry.nodeId, label: entry.name, pairedAt: entry.pairedAt,
    })));
    for (const [index, entry] of enrolledList.entries()) {
      nodes.push({
        ...known[index],
        id: `${localOwner}:VL-${entry.nodeId}`,
        instanceId: localOwner,
        cell: `VL-${entry.nodeId.slice(0, 8)}`,
        canReceive: false,
        canManage: known[index].online === true,
        protocol: PROTOCOL_V3,
        enrollmentId: entry.enrollmentId,
        capabilities: entry.capabilities,
        generation: Math.max(known[index].generation, entry.generation),
        unpairRequested: entry.unpairRequested,
      });
    }
    return res.json({ instanceId: localOwner, protocol: PROTOCOL, nodes });
  });

  // Lettura pura del ring in memoria: nessun gate READONLY, perche' non muta
  // nulla. `after` e' il cursore della UI, cosi' non riscarica tutto a ogni
  // giro. Cio' che non c'e' piu' nel ring non si recupera da qui: la copia
  // durevole e' il journal sul device.
  r.get('/:nodeId/events', (req, res) => {
    if (!store.NODE_ID_RE.test(String(req.params.nodeId || ''))
      || !store.listNodes(storePath).some((node) => node.nodeId === req.params.nodeId)) {
      return res.status(404).json({ error: 'node not paired' });
    }
    const rawAfter = req.query.after === undefined ? 0 : Number(req.query.after);
    const after = Number.isSafeInteger(rawAfter) && rawAfter > 0 ? rawAfter : 0;
    const out = broker.events(req.params.nodeId, { after });
    return res.json({ protocol: PROTOCOL, nodeId: req.params.nodeId, ...out });
  });

  r.post('/invite', express.json({ limit: '4kb' }), (req, res) => {
    if (readonly()) return res.status(403).json({ error: 'READONLY: invite blocked' });
    const localOwner = ownerId();
    if (!OWNER_ID_RE.test(String(localOwner || ''))) return res.status(503).json({ error: 'owner identity unavailable' });
    const ttlSeconds = req.body?.ttlSeconds === undefined ? undefined : Number(req.body.ttlSeconds);
    if (ttlSeconds !== undefined && (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 3600)) {
      return res.status(400).json({ error: 'ttlSeconds must be 30..3600' });
    }
    const invite = store.createInvite(storePath, {
      label: req.body?.label,
      ...(ttlSeconds === undefined ? {} : { ttlMs: ttlSeconds * 1000 }),
    });
    return res.status(201).json({ protocol: PROTOCOL, ownerId: localOwner, ...invite });
  });

  r.post('/:nodeId/commands', express.json({ limit: '8kb' }), (req, res) => {
    if (readonly()) return res.status(403).json({ error: 'READONLY: command blocked' });
    if (!store.NODE_ID_RE.test(String(req.params.nodeId || ''))
      || !store.listNodes(storePath).some((node) => node.nodeId === req.params.nodeId)) {
      // Not a node of v1: one enrolled as vl-node-v3, or nobody.
      const entry = v3Node(req, res);
      return entry ? commandV3(req, res, entry) : undefined;
    }
    const command = commandOf(req.body);
    if (!command) return res.status(400).json({ error: 'invalid bounded command' });
    // Said with its protocol: the command is answered by a poll of v1 only.
    const result = broker.dispatch(req.params.nodeId, command, PROTOCOL);
    if (!result.ok) {
      const status = result.code === 'node-offline' || result.code === 'command-in-flight' ? 409 : 400;
      return res.status(status).json({ error: result.code });
    }
    return res.status(202).json({
      id: result.id,
      status: result.status,
      note: 'submitted confirms delivery to a live poll only; completion requires the node ack',
    });
  });

  r.get('/:nodeId/acl', (req, res) => {
    if (!store.NODE_ID_RE.test(String(req.params.nodeId || ''))
      || !store.listNodes(storePath).some((node) => node.nodeId === req.params.nodeId)) {
      return res.status(404).json({ error: 'node not paired' });
    }
    const acl = store.getNodeAcl(storePath, req.params.nodeId);
    return res.json({ protocol: PROTOCOL, nodeId: req.params.nodeId, acl });
  });

  r.put('/:nodeId/acl', express.json({ limit: '8kb' }), (req, res) => {
    if (readonly()) return res.status(403).json({ error: 'READONLY: acl blocked' });
    if (!store.NODE_ID_RE.test(String(req.params.nodeId || ''))
      || !store.listNodes(storePath).some((node) => node.nodeId === req.params.nodeId)) {
      return res.status(404).json({ error: 'node not paired' });
    }
    const body = req.body;
    if (!body || typeof body !== 'object' || !Array.isArray(body.allowCells)) {
      return res.status(400).json({ error: 'invalid ACL payload: allowCells array required' });
    }
    const ok = store.setNodeAcl(storePath, req.params.nodeId, { allowCells: body.allowCells });
    if (!ok) return res.status(400).json({ error: 'failed to set ACL' });
    const acl = store.getNodeAcl(storePath, req.params.nodeId);
    return res.json({ protocol: PROTOCOL, nodeId: req.params.nodeId, acl });
  });

  r.delete('/:nodeId', (req, res) => {
    if (readonly()) return res.status(403).json({ error: 'READONLY: revoke blocked' });
    if (!store.removeNode(storePath, req.params.nodeId)) {
      // Not a node of v1: for one enrolled as vl-node-v3 the DELETE is a
      // request the node has to confirm (v3-routes.js, /unpair), not a revoke.
      const entry = v3Node(req, res);
      return entry ? requestUnpairV3(req, res, entry) : undefined;
    }
    // Said with its protocol: an enrollment of vl-node-v3 with the same id stays.
    broker.forget(req.params.nodeId, PROTOCOL);
    return res.status(204).end();
  });

  r.use(jsonBodyError);

  return r;
}

module.exports = {
  OWNER_ID_RE,
  SIMPLE_COMMANDS,
  V3_COMMANDS,
  MAX_CANDIDATE_BYTES,
  commandOf,
  publicRoutes,
  apiRoutes,
};

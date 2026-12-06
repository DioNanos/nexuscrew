'use strict';

// The public routes for a VL node enrolled as vl-node-v3 handle
// identity, join, resume, poll and unpair. They are mounted at
// /vl-node/v3 beside the routes of v1 and, like them, outside the
// bearer-authenticated router: the node carries no NexusCrew token. What it
// carries is in the body: the proof of an invite first, then the invite
// itself, then the accept token of its enrollment.
//
// THE CODES are the ones the client tells apart (VL enroll.rs,
// `classify_status`). On the identity 400 and 404 are final: the invite
// serves on no other origin. On the join 400 and 410 are final (the node
// asks for a new link); a 409 is read by its body, and only
// `authenticated resume required` sends the node to the resume. On the
// resume, on the poll and on the unpair 401 and 404 are final, and 400 stays
// uncertain. Everything else is uncertain: the node keeps what it has and
// comes back. The poll has no 409: a session that was taken over is answered
// 200 `stale-session`, which is the only signal of it the client takes.
//
// THE PROTOCOL is fixed by the enrollment, never by a session: a node is
// vl-node-v3 because it is in vl-enrollments.json, and it is always observed
// as such. The broker keeps one state per node id, whichever protocol polls,
// so an id belongs to one protocol on a hub. The routes of v3 write nothing
// in vl-nodes.json; the join reads it once, to refuse an id that is a node
// of v1, and the pair of v1 refuses an id enrolled here (routes.js). The
// refusal of the join is a 400, which the client reads as final and answers
// by asking for a new link: a 409 would be retried without end.
//
// A STORE THAT CANNOT BE READ answers 503, never 404: on the client a 404
// deletes the binding, and a file to repair must not cost a pairing. It
// holds for the enrollments, for the nodes of v1 and for the invites, which
// are read the strict way here (`readInvitesStrict`): the reader of the
// pairing of the peers answers no rows on any failure, which on these routes
// would be a 404 and a 410. The answer says nothing of the file; one line
// goes to the log.

const os = require('node:os');
const express = require('express');
const nodesStore = require('../nodes/store.js');
const nodesPeering = require('../nodes/peering.js');
const enrollment = require('./enrollment.js');
const enrollments = require('./enrollments.js');
const store = require('./store.js');
const { PROTOCOL_V3, SESSION_RE, MAX_ACK_RESULT_BYTES } = require('./broker.js');

const PROTOCOL = PROTOCOL_V3;
// The reader of the two archives of invites on these routes (nodes/peering.js).
const readInvites = nodesPeering.readInvitesStrict;
// Fixed by the wire contract of the client (VL enroll.rs, lines 36-40).
const TRANSPORT = 'outbound-constrained';
const KIND = 'vl';
// 8 KiB is what identity, join, resume and unpair need.
const BODY_LIMIT = '8kb';
// The poll is the one route that carries more: a batch of events, up to 16
// KiB serialized (VL egress.rs, MAX_BATCH_BYTES), an ack whose result the
// broker keeps up to MAX_ACK_RESULT_BYTES, and the rest of the request. The
// limit of the other routes would cut the first real batch in two.
const MAX_BATCH_BYTES = 16 * 1024;
const POLL_BODY_LIMIT_BYTES = MAX_BATCH_BYTES + MAX_ACK_RESULT_BYTES + 8 * 1024;
const POLL_BODY_LIMIT = `${POLL_BODY_LIMIT_BYTES / 1024}kb`;
// How long a poll waits for a command. The client sends no wait of its own
// (VL poll.rs, `poll_once`) and gives one request 10 seconds in all (VL
// enroll.rs, lines 70-71): 4 seconds leave the rest to a slow link, and a
// node at rest polls again after 5 (VL driver.rs, POLL_IDLE).
const POLL_WAIT_MS = 4_000;
const CAPABILITY_ID_RE = /^[a-f0-9]{64}$/;
// The window of the proof (nodes/peering.js, CHALLENGE_RE): the client sends
// 24 random bytes in base64url, 32 characters.
const CHALLENGE_RE = /^[A-Za-z0-9_-]{16,128}$/;
// The owner is the id of this NexusCrew node, which for the client is exactly
// 32 lowercase hex (VL pairing.rs and enroll.rs, `is_lower_hex`).
const OWNER_ID_RE = /^[a-f0-9]{32}$/;
const ENROLLMENT_ID_RE = /^[a-f0-9]{64}$/;
const IDENTITY_KEYS = ['capabilityId', 'challenge', 'expectedInstanceId'];
// The join of the client, key by key (VL enroll.rs, `JoinRequest`).
const JOIN_KEYS = [
  'invite', 'instanceId', 'acceptToken', 'name', 'kind', 'protocol', 'transport', 'capabilities',
];
// The resume of the client (VL enroll.rs, `ResumeRequest`).
const RESUME_KEYS = ['instanceId', 'acceptToken'];
// The poll of the client (VL poll.rs, `PollRequest`). `events` is there
// always: an array, empty when the node has nothing to send.
const POLL_KEYS = [
  'protocol', 'instanceId', 'acceptToken', 'sessionId', 'seq', 'version', 'capabilities', 'health', 'ack',
  'events',
];
// The ack the poll carries (VL poll.rs, `PendingAck`): null when none is pending.
const ACK_KEYS = ['id', 'status', 'result'];
const ACK_STATUSES = new Set(['ok', 'error', 'rejected']);
// The unpair of the client (VL poll.rs, `UnpairRequest`): the node confirms
// a request of the owner.
const UNPAIR_KEYS = ['instanceId', 'acceptToken', 'enrollmentId', 'ack'];
// The clock of the broker, as the client reads it (VL http.rs, SERVER_TIME_HEADER).
const SERVER_TIME_HEADER = 'x-vl-server-time';

function isHex(value, re) {
  return typeof value === 'string' && re.test(value);
}

// Exactly these keys. One more is refused: the client writes every request
// from a fixed struct. One less is a field the route would read as absent.
function hasExactKeys(body, keys) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const present = Object.keys(body);
  return present.length === keys.length
    && keys.every((key) => Object.prototype.hasOwnProperty.call(body, key));
}

function answer(res, status, code) {
  return res.status(status).json({ error: code });
}

// The failures of the body parser, opaque: the limit, a body that is not
// JSON, anything else. Never the text of the error: it can quote the body.
function bodyError(error, _req, res, _next) {
  if (error && (error.type === 'entity.too.large' || error.status === 413)) {
    return res.status(413).json({ error: 'body too large' });
  }
  if (error instanceof SyntaxError) return res.status(400).json({ error: 'invalid JSON' });
  return res.status(400).json({ error: 'invalid request' });
}

// The join of the client, or null (VL enroll.rs, `JoinRequest`). The kind,
// the protocol, the transport and the three capabilities are what the node
// declares; the name is the rule of the nodes of v1 (enrollment.js, NAME_RE),
// which is the one the client reads the link with.
function parseJoin(raw) {
  if (!hasExactKeys(raw, JOIN_KEYS)) return null;
  if (raw.kind !== KIND || raw.protocol !== PROTOCOL || raw.transport !== TRANSPORT) return null;
  if (!nodesStore.validToken(raw.invite)) return null;
  if (!isHex(raw.instanceId, store.NODE_ID_RE) || !isHex(raw.acceptToken, store.TOKEN_RE)) return null;
  if (!enrollment.validName(raw.name) || !enrollment.validCapabilities(raw.capabilities)) return null;
  return {
    invite: raw.invite,
    instanceId: raw.instanceId,
    acceptToken: raw.acceptToken,
    name: raw.name,
    capabilities: [...raw.capabilities],
  };
}

// The poll of the client, or null. What is refused is what would be read
// wrongly: the keys, the credential, the session and the sequence, the
// capabilities and the ack, which move the command in flight. The version and
// the health are bounded by the broker (broker.js, `sanitizeHeartbeat`), and
// so is every event: the node of tomorrow may say more there without being
// refused for it.
function parsePoll(raw) {
  if (!hasExactKeys(raw, POLL_KEYS) || raw.protocol !== PROTOCOL) return null;
  if (!isHex(raw.instanceId, store.NODE_ID_RE) || !isHex(raw.acceptToken, store.TOKEN_RE)
    || !isHex(raw.sessionId, SESSION_RE)) return null;
  if (!Number.isSafeInteger(raw.seq) || raw.seq < 0) return null;
  if (typeof raw.version !== 'string') return null;
  if (!enrollment.validCapabilities(raw.capabilities)) return null;
  if (!raw.health || typeof raw.health !== 'object' || Array.isArray(raw.health)) return null;
  if (raw.ack !== null) {
    const ack = raw.ack;
    if (!hasExactKeys(ack, ACK_KEYS) || !isHex(ack.id, SESSION_RE)
      || typeof ack.status !== 'string' || !ACK_STATUSES.has(ack.status)) return null;
  }
  if (!Array.isArray(raw.events)) return null;
  return raw;
}

function vlNodeV3Routes(deps = {}) {
  const cfg = deps.cfg || {};
  const home = cfg.home || os.homedir();
  const broker = deps.broker;
  const storePath = deps.storePath;
  // The enrollments live beside the nodes of v1 (enrollments.js, `pathBeside`).
  const enrollmentsPath = deps.enrollmentsPath || enrollments.pathBeside(storePath);
  // The invite is the one of the pairing between NexusCrew nodes: single
  // use, ten minutes, and the same for a VL node when the link carries `ep`.
  const invitesPath = deps.invitesPath || cfg.invitesPath || nodesPeering.defaultInvitesPath(home);
  const pendingPath = deps.pendingPairingsPath
    || cfg.pendingPairingsPath || nodesPeering.defaultPendingPath(home);
  const pollWaitMs = deps.pollWaitMs || POLL_WAIT_MS;
  const ownerId = deps.ownerId || (() => null);
  const logError = deps.logError || ((line) => {
    try { process.stderr.write(`${line}\n`); } catch (_) {}
  });
  const body = express.json({ limit: BODY_LIMIT });
  const pollBody = express.json({ limit: POLL_BODY_LIMIT });
  const r = express.Router();

  // One line for a failure: which route, which node when it has the shape of
  // one, the class of the error. Never its text: that can quote the store,
  // its path or the request.
  function failureLine(route, nodeId, error) {
    const who = isHex(nodeId, store.NODE_ID_RE) ? nodeId : 'unknown';
    const name = error && error.constructor && error.constructor.name;
    return `[nexuscrew] vl-node/v3 ${route} failed node=${who} error=${typeof name === 'string' ? name : 'other'}`;
  }

  // The id of this NexusCrew node, when it has the shape the client reads.
  function localOwner() {
    const owner = ownerId();
    return isHex(owner, OWNER_ID_RE) ? owner : null;
  }

  // The enrollment of a node that presents its accept token (enrollments.js,
  // `authenticate`). A node that is not enrolled and a token that does not
  // match are two facts for the log and for whoever reads the answer, and one
  // for the node: both are final. `down` says the store could not be read.
  function authenticate(route, nodeId, acceptToken) {
    try {
      const record = enrollments.authenticate(enrollmentsPath, { nodeId, acceptToken });
      const known = !record
        && enrollments.listEnrollments(enrollmentsPath).some((entry) => entry.nodeId === nodeId);
      return { record, known };
    } catch (error) {
      logError(failureLine(route, nodeId, error));
      return { down: true };
    }
  }

  // The enrollment of the owner of this hub, or null when the credential did
  // not authenticate for it.
  function enrolledOf(route, nodeId, acceptToken, owner) {
    const found = authenticate(route, nodeId, acceptToken);
    const record = found.record && found.record.ownerInstanceId === owner ? found.record : null;
    return { found, record };
  }

  // The refusal of a credential that did not authenticate.
  function refuse(found) {
    return found.known ? [401, 'unauthorized'] : [404, 'enrollment not found'];
  }

  // POST /identity: the proof of holding the invite. The invite is not sent
  // and nothing is consumed (nodes/peering.js, `capabilityIdentity`).
  r.post('/identity', body, (req, res) => {
    const b = req.body;
    if (!hasExactKeys(b, IDENTITY_KEYS)
      || !isHex(b.capabilityId, CAPABILITY_ID_RE)
      || !isHex(b.challenge, CHALLENGE_RE)
      || !isHex(b.expectedInstanceId, OWNER_ID_RE)) {
      return answer(res, 400, 'invalid identity proof request');
    }
    let proof;
    try {
      proof = nodesPeering.capabilityIdentity({
        invitesPath, pendingPath, capabilityId: b.capabilityId, challenge: b.challenge, read: readInvites,
      });
    } catch (error) {
      logError(failureLine('identity', null, error));
      return answer(res, 503, 'invite store unavailable');
    }
    if (!proof) return answer(res, 404, 'capability not found');
    const owner = localOwner();
    if (!owner) return answer(res, 503, 'owner identity unavailable');
    // The client makes every 404 of the identity final: the invite of this
    // link serves on the origin of its owner and nowhere else.
    if (owner !== b.expectedInstanceId) return answer(res, 404, 'owner identity mismatch');
    return res.json({ ok: true, instanceId: owner, proof });
  });

  // POST /join: the enrollment of a node that holds an invite. The invite is
  // consumed by the join that succeeds (the decision of the v3 plan): checked
  // first, so that a join which cannot succeed burns nothing.
  r.post('/join', body, (req, res) => {
    const parsed = parseJoin(req.body);
    if (!parsed) return answer(res, 400, 'invalid constrained join request');
    const owner = localOwner();
    if (!owner) return answer(res, 503, 'owner identity unavailable');
    if (parsed.instanceId === owner) return answer(res, 400, 'invalid constrained join request');
    let current;
    try {
      current = enrollments.loadEnrollments(enrollmentsPath).enrollments;
    } catch (error) {
      logError(failureLine('join', parsed.instanceId, error));
      return answer(res, 503, 'enrollment store unavailable');
    }
    // A node that is already enrolled never enrolls twice (enrollments.js,
    // `enroll`). With the same credential it is sent to the resume, which
    // answers with what it has; with another credential it is a conflict. In
    // both cases the invite is left as it is.
    const existing = current.find((record) => record.nodeId === parsed.instanceId);
    if (existing) {
      const same = existing.ownerInstanceId === owner
        && store.timingSafeHex(existing.tokenHash, enrollment.acceptTokenHashOf(parsed.acceptToken));
      return answer(res, 409, same ? 'authenticated resume required' : 'enrollment conflict');
    }
    if (current.length >= enrollments.MAX_ENROLLMENTS) {
      return answer(res, 503, 'enrollment store full');
    }
    let live;
    try {
      live = nodesPeering.hasInvite({ invitesPath, invite: parsed.invite, read: readInvites });
    } catch (error) {
      logError(failureLine('join', parsed.instanceId, error));
      return answer(res, 503, 'invite store unavailable');
    }
    if (!live) {
      return answer(res, 410, 'invite consumed or unavailable');
    }
    // One id, one protocol (the head of this file): an id that is a node of
    // v1 on this hub is not enrolled. The answer comes before anything is
    // spent, and only to the holder of a live invite. 400 is final on the
    // client, which then asks for a new link; the owner removes the node of
    // v1 first and makes one.
    let ofV1;
    try {
      ofV1 = store.listNodes(storePath).some((node) => node.nodeId === parsed.instanceId);
    } catch (error) {
      logError(failureLine('join', parsed.instanceId, error));
      return answer(res, 503, 'node store unavailable');
    }
    if (ofV1) return answer(res, 400, 'node id already paired as vl-node/1');
    // From here the invite is spent: a failure after it costs a new link,
    // which is the residual decision 2 accepted. A failure of the archive of
    // the invites is before that: nothing was written, the invite is as it
    // was and the node keeps its link.
    let spent;
    try {
      spent = nodesPeering.consumeInvite({ invitesPath, invite: parsed.invite, read: readInvites });
    } catch (error) {
      logError(failureLine('join', parsed.instanceId, error));
      return answer(res, 503, 'invite store unavailable');
    }
    if (!spent) return answer(res, 410, 'invite consumed or unavailable');
    let out;
    try {
      out = enrollments.enroll(enrollmentsPath, {
        ownerInstanceId: owner,
        nodeId: parsed.instanceId,
        name: parsed.name,
        capabilities: parsed.capabilities,
        acceptToken: parsed.acceptToken,
      });
    } catch (error) {
      logError(failureLine('join', parsed.instanceId, error));
      return answer(res, 500, 'enrollment error');
    }
    // The invite is spent. What can still refuse is a node enrolled in the
    // meantime by another join, or a store that filled: the node is told
    // which, and anything else is a failure.
    if (!out.ok) {
      if (out.code === 'node-exists') return answer(res, 409, 'enrollment conflict');
      if (out.code === 'store-full') return answer(res, 503, 'enrollment store full');
      logError(failureLine('join', parsed.instanceId, new Error(`enroll refused: ${out.code}`)));
      return answer(res, 500, 'enrollment error');
    }
    return res.status(201).json({
      paired: true,
      ownerInstanceId: owner,
      nodeId: parsed.instanceId,
      kind: KIND,
      protocol: PROTOCOL,
      transport: TRANSPORT,
      capabilities: out.enrollment.capabilities,
    });
  });

  // POST /resume: the node that comes back with its accept token. It says
  // whether the owner asked it to unpair, which the node reads before it
  // polls.
  r.post('/resume', body, (req, res) => {
    const b = req.body;
    if (!hasExactKeys(b, RESUME_KEYS)
      || !isHex(b.instanceId, store.NODE_ID_RE) || !isHex(b.acceptToken, store.TOKEN_RE)) {
      return answer(res, 400, 'invalid constrained resume request');
    }
    const owner = localOwner();
    if (!owner) return answer(res, 503, 'owner identity unavailable');
    const { found, record } = enrolledOf('resume', b.instanceId, b.acceptToken, owner);
    if (found.down) return answer(res, 503, 'enrollment store unavailable');
    if (!record) {
      const [status, code] = refuse(found);
      return answer(res, status, code);
    }
    return res.json({
      paired: true,
      ownerInstanceId: owner,
      nodeId: record.nodeId,
      kind: KIND,
      protocol: PROTOCOL,
      transport: TRANSPORT,
      capabilities: record.capabilities,
      unpairRequested: record.unpairRequested,
    });
  });

  // POST /poll: the node at work. Always a 200 with four keys, whatever
  // happened. The command in flight is decided by the broker, on the five
  // cases of vl-node-v3 (broker.js, `observe`): the ack of the command closes
  // it, an ack with nothing in flight is confirmed and keeps nothing, an ack
  // of another command leaves the one in flight open (the poll is idle at
  // once), past its expiry the broker closes it, and a node back without the
  // command closes it with an unknown delivery.
  r.post('/poll', pollBody, async (req, res) => {
    // The clock of the broker, on every answer of the poll: the node measures
    // the skew of its own clock against it.
    res.set(SERVER_TIME_HEADER, String(Date.now()));
    const b = parsePoll(req.body);
    if (!b) return answer(res, 400, 'invalid poll request');
    try {
      const owner = localOwner();
      if (!owner) return answer(res, 503, 'owner identity unavailable');
      const first = enrolledOf('poll', b.instanceId, b.acceptToken, owner);
      if (first.found.down) return answer(res, 503, 'enrollment store unavailable');
      if (!first.record) {
        const [status, code] = refuse(first.found);
        return answer(res, status, code);
      }
      const record = first.record;
      const credential = { nodeId: record.nodeId, acceptToken: b.acceptToken };
      // Observed as vl-node-v3, because that is what the enrollment is. When
      // the session changes the generation moves, and it is written on the
      // enrollment before the node sees it.
      const observed = broker.observe(
        { nodeId: record.nodeId, label: record.name, pairedAt: record.pairedAt, generation: record.generation },
        b,
        {
          protocol: PROTOCOL,
          bumpGeneration: () => enrollments.bumpGeneration(enrollmentsPath, record.enrollmentId),
        },
      );
      if (!observed.ok) {
        const gone = observed.code === 'enrollment-gone';
        return answer(res, gone ? 404 : 400, gone ? 'enrollment not found' : 'invalid poll request');
      }
      const atOnce = (type, unpairRequested) => ({
        type, generation: observed.state.generation, unpairRequested, command: null,
      });
      if (observed.acknowledged) return res.json(atOnce('acknowledged', record.unpairRequested));
      // A request to unpair is read now, and nothing is delivered under it.
      if (record.unpairRequested) return res.json(atOnce('idle', true));
      // The ack in the node's hand is of another command and the one in flight
      // is still open: a node that holds an ack takes no command.
      if (observed.commandKeptOpen) return res.json(atOnce('idle', false));

      const abort = new AbortController();
      // A client that goes away while its poll waits releases the wait at
      // once: a command sent right after is not delivered to a poll that is
      // not there, and stays for the next one. On Node 26 `aborted` does not
      // reach a request whose body was read; the answer is what sees the
      // client go.
      const onClose = () => abort.abort();
      res.once('close', onClose);
      const outcome = await broker.waitFor(record.nodeId, { waitMs: pollWaitMs, signal: abort.signal });
      res.off('close', onClose);
      if (res.headersSent || res.destroyed || outcome.type === 'aborted') return undefined;
      // The enrollment can change while the poll waits (the unpair of the
      // node, a request of the owner): it is read again before anything is
      // answered.
      const again = enrolledOf('poll', record.nodeId, b.acceptToken, owner);
      if (again.found.down) return answer(res, 503, 'enrollment store unavailable');
      if (outcome.type === 'revoked') return answer(res, 404, 'enrollment not found');
      if (!again.record) {
        const [status, code] = refuse(again.found);
        return answer(res, status, code);
      }
      if (again.record.enrollmentId !== record.enrollmentId) return answer(res, 401, 'unauthorized');
      // Still the session of this poll? One that was taken over while the
      // poll waited is stale, whatever ended the wait.
      const current = broker.sessionOf(record.nodeId);
      if (!current || current.sessionId !== b.sessionId) {
        return res.json({
          type: 'stale-session',
          generation: current ? current.generation : again.record.generation,
          unpairRequested: false,
          command: null,
        });
      }
      if (again.record.unpairRequested) {
        // The owner asked the node to unpair while this poll waited: the
        // request takes the place of whatever was dispatched in the meantime.
        broker.unpairRequested(record.nodeId);
        return res.json({ type: 'idle', generation: current.generation, unpairRequested: true, command: null });
      }
      if (outcome.type === 'command') {
        const { id, generation, kind, args } = outcome.command;
        return res.json({
          type: 'command',
          generation,
          unpairRequested: false,
          command: { id, generation, actorOwnerInstanceId: again.record.ownerInstanceId, kind, args },
        });
      }
      return res.json({ type: 'idle', generation: current.generation, unpairRequested: false, command: null });
    } catch (error) {
      if (res.headersSent || res.destroyed) return undefined;
      logError(failureLine('poll', b.instanceId, error));
      return answer(res, 500, 'poll-failed');
    }
  });

  // POST /unpair: the node confirms a request of the owner. The broker
  // forgets the node first, so that nothing reaches it from here whatever
  // happens to the store, and the enrollment goes after.
  r.post('/unpair', body, (req, res) => {
    const b = req.body;
    if (!hasExactKeys(b, UNPAIR_KEYS) || b.ack !== true
      || !isHex(b.instanceId, store.NODE_ID_RE) || !isHex(b.acceptToken, store.TOKEN_RE)
      || !isHex(b.enrollmentId, ENROLLMENT_ID_RE)) {
      return answer(res, 400, 'invalid unpair acknowledgement');
    }
    const owner = localOwner();
    if (!owner) return answer(res, 503, 'owner identity unavailable');
    const { found, record } = enrolledOf('unpair', b.instanceId, b.acceptToken, owner);
    if (found.down) return answer(res, 503, 'enrollment store unavailable');
    if (!record) {
      const [status, code] = refuse(found);
      return answer(res, status, code);
    }
    // The id is one of correlation, not of authentication (VL poll.rs,
    // `enrollment_id`): it has to be the one this credential derives.
    if (record.enrollmentId !== b.enrollmentId) return answer(res, 400, 'invalid unpair acknowledgement');
    if (!record.unpairRequested) return answer(res, 409, 'unpair not requested');
    // Said with its protocol: a node of v1 with the same id is not forgotten from here.
    broker.forget(record.nodeId, PROTOCOL);
    let removed;
    try {
      removed = enrollments.removeEnrollment(enrollmentsPath, record.enrollmentId);
    } catch (error) {
      logError(failureLine('unpair', b.instanceId, error));
      return answer(res, 500, 'unpair error');
    }
    if (!removed) return answer(res, 404, 'enrollment not found');
    return res.json({ unpaired: true });
  });

  r.use(bodyError);

  return r;
}

module.exports = {
  vlNodeV3Routes,
  PROTOCOL_V3,
  OWNER_ID_RE,
  BODY_LIMIT,
  POLL_BODY_LIMIT,
  POLL_BODY_LIMIT_BYTES,
  POLL_WAIT_MS,
};

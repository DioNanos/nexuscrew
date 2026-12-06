'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const {
  createBroker, PROTOCOL, PROTOCOL_V3, COMMAND_TTL_MS, ONLINE_GRACE_MS,
} = require('../lib/vl-nodes/broker.js');

const node = { nodeId: 'a'.repeat(32), label: 'N900', pairedAt: 1 };

function heartbeat(sessionId, seq, over = {}) {
  return {
    protocol: PROTOCOL,
    nodeId: node.nodeId,
    sessionId,
    seq,
    version: '0.1.0',
    capabilities: ['status', 'restart'],
    health: { state: 'running', uptimeSec: 10, rssBytes: 2_000_000, processCount: 2, brokerReachable: true },
    ...over,
  };
}

test('live poll receives exactly one bounded command and completion requires ack', async () => {
  let now = 10_000;
  const broker = createBroker({ now: () => now, randomBytes: (n) => Buffer.alloc(n, 9) });
  const firstPoll = broker.poll(node, heartbeat('1'.repeat(32), 0), { waitMs: 5_000 });
  const submitted = broker.dispatch(node.nodeId, { kind: 'status', args: {} });
  assert.deepEqual(submitted, { ok: true, id: '09'.repeat(16), status: 'submitted', generation: 1 });
  const delivered = await firstPoll;
  assert.equal(delivered.type, 'command');
  assert.equal(delivered.command.kind, 'status');
  assert.equal(broker.list([node])[0].inflight.status, 'submitted');

  now += 50;
  const secondPoll = broker.poll(node, heartbeat('1'.repeat(32), 1, {
    ack: { id: submitted.id, status: 'ok', result: { state: 'running' } },
  }), { waitMs: 5_000 });
  const state = broker.list([node])[0];
  assert.equal(state.inflight, null);
  assert.equal(state.lastAck.id, submitted.id);
  assert.equal(state.online, false, 'an acknowledged poll with no waiter is not online by process presence');
  assert.equal((await secondPoll).type, 'acknowledged');
  broker.forget(node.nodeId);
});

test('offline nodes reject commands instead of inventing a queue', () => {
  const broker = createBroker();
  assert.deepEqual(broker.dispatch(node.nodeId, { kind: 'health', args: {} }), {
    ok: false, code: 'node-offline',
  });
});

test('new device session supersedes stale poll and clears delivery-unknown command', async () => {
  const broker = createBroker({ randomBytes: (n) => Buffer.alloc(n, 4) });
  const oldPoll = broker.poll(node, heartbeat('2'.repeat(32), 0), { waitMs: 5_000 });
  const submitted = broker.dispatch(node.nodeId, { kind: 'restart', args: {} });
  assert.equal((await oldPoll).type, 'command');

  const newPoll = broker.poll(node, heartbeat('3'.repeat(32), 0), { waitMs: 5_000 });
  const current = broker.list([node])[0];
  assert.equal(current.generation, 2);
  assert.equal(current.inflight, null);
  assert.equal(current.lastAck.id, submitted.id);
  assert.equal(current.lastAck.result.code, 'stale-session');
  const next = broker.dispatch(node.nodeId, { kind: 'health', args: {} });
  assert.equal(next.ok, true, 'fresh live session accepts a new command');
  assert.equal((await newPoll).command.kind, 'health');
});

test('same session repoll without matching ack clears delivery-unknown command', async () => {
  let now = 20_000;
  const broker = createBroker({ now: () => now, randomBytes: (n) => Buffer.alloc(n, 5) });
  const firstPoll = broker.poll(node, heartbeat('5'.repeat(32), 0), { waitMs: 5_000 });
  const submitted = broker.dispatch(node.nodeId, { kind: 'restart', args: {} });
  assert.equal((await firstPoll).type, 'command');

  now += 50;
  const recoveryPoll = broker.poll(node, heartbeat('5'.repeat(32), 1), { waitMs: 5_000 });
  const recovered = broker.list([node])[0];
  assert.equal(recovered.inflight, null);
  assert.equal(recovered.lastAck.id, submitted.id);
  assert.equal(recovered.lastAck.status, 'error');
  assert.equal(recovered.lastAck.result.code, 'delivery-unknown');

  const next = broker.dispatch(node.nodeId, { kind: 'health', args: {} });
  assert.equal(next.ok, true, 'a fresh poll accepts a new bounded command');
  assert.equal((await recoveryPoll).command.kind, 'health');
});

test('same-session replayed sequence is rejected fail-closed', async () => {
  const broker = createBroker();
  const first = broker.poll(node, heartbeat('4'.repeat(32), 7), { waitMs: 5_000 });
  const replay = await broker.poll(node, heartbeat('4'.repeat(32), 7), { waitMs: 5_000 });
  assert.deepEqual(replay, { type: 'error', code: 'stale-sequence' });
  broker.forget(node.nodeId);
  assert.equal((await first).type, 'revoked');
});

// --- sessione dichiarata nell'heartbeat (sidebar dei nodi) ------------------
// La forma del filo e' quella VERA che il device serializza (pinnata dal test
// Rust `heartbeat_declares_the_session_and_omits_it_without_a_profile_label`):
//   "session":{"attached":true,"profile":"ollama"}
// camelCase, nessun altro campo. Se quel test cambia, questo deve cambiare.

test('a declared session is preserved and exposed by list', async () => {
  const broker = createBroker();
  broker.poll(node, heartbeat('6'.repeat(32), 0, {
    session: { attached: true, profile: 'ollama' },
  }), { waitMs: 1 });
  const listed = broker.list([node])[0];
  assert.deepEqual(listed.session, { attached: true, profile: 'ollama' });
});

test('a heartbeat without session declares none — old binaries stay honest', async () => {
  const broker = createBroker();
  broker.poll(node, heartbeat('7'.repeat(32), 0), { waitMs: 1 });
  const listed = broker.list([node])[0];
  assert.equal(listed.session, null, 'assente sul filo -> nessuna sessione dichiarata');
});

test('a detached declaration stays a declaration with zero sessions', async () => {
  const broker = createBroker();
  broker.poll(node, heartbeat('8'.repeat(32), 0, {
    session: { attached: false, profile: 'ollama' },
  }), { waitMs: 1 });
  const listed = broker.list([node])[0];
  assert.deepEqual(listed.session, { attached: false, profile: 'ollama' });
});

test('session declarations are sanitized fail-closed', async () => {
  const broker = createBroker();
  // attached non-booleano, profile vuoto, campi extra, tipi sbagliati:
  // tutto cade a null o viene potato — mai un passthrough.
  for (const [i, bad] of [
    { attached: 'yes', profile: 'ollama' },
    { attached: true, profile: '' },
    { attached: true },
    'ollama',
    42,
    [],
  ].entries()) {
    const b = createBroker();
    b.poll(node, heartbeat(String(i).repeat(32), 0, { session: bad }), { waitMs: 1 });
    assert.equal(b.list([node])[0].session, null, `invalido -> null: ${JSON.stringify(bad)}`);
  }
  // campi extra potati, profile bounded: resta solo {attached, profile}.
  broker.poll(node, heartbeat('9'.repeat(32), 0, {
    session: { attached: true, profile: 'x'.repeat(200), lastAttachError: 'leak', text: 'leak' },
  }), { waitMs: 1 });
  const listed = broker.list([node])[0];
  assert.equal(listed.session.attached, true);
  assert.equal(listed.session.profile, 'x'.repeat(64), 'profile bounded a 64');
  assert.deepEqual(Object.keys(listed.session).sort(), ['attached', 'profile'], 'solo attach+label');
});

// --- the expiry of the command in flight: the five cases of the vl-node-v3 poll --
// The protocol is the caller's: the route of v1 passes nothing and every
// heartbeat is read as vl-node/1, exactly as before. A poll is read as
// vl-node-v3 only where the caller says so (options.protocol). The clock is
// injected and moves only when told; the timers are counted and never fired,
// so that "answered at once" is a number.

const V3 = { protocol: PROTOCOL_V3, waitMs: 5_000 };
const v3beat = (seq, over = {}) => heartbeat('d'.repeat(32), seq, { protocol: PROTOCOL_V3, ...over });
const strayAck = { id: 'c'.repeat(32), status: 'ok', result: { stray: 'STRAY-RESULT-7f3a' } };
// The ack kept with the heartbeat the broker holds for the node.
const keptAck = (broker) => broker._states.get(node.nodeId)?.heartbeat?.ack ?? null;

function v3Broker() {
  const clock = { now: 1_000 };
  const timers = { armed: 0 };
  const broker = createBroker({
    now: () => clock.now,
    randomBytes: (n) => Buffer.alloc(n, 9),
    setTimeout: () => { timers.armed += 1; return 1; },
    clearTimeout: () => {},
  });
  return { broker, timers, tick: (ms) => { clock.now += ms; } };
}

// Gives one command to a v3 poll that is waiting for it: the command stays open.
async function commandInFlight(broker, seq = 0) {
  const poll = broker.poll(node, v3beat(seq), V3);
  const submitted = broker.dispatch(node.nodeId, { kind: 'status', args: {} });
  assert.equal(submitted.ok, true);
  assert.equal((await poll).type, 'command');
  return submitted.id;
}

test('the broker knows vl-node-v3, and the TTL of its commands is the online grace', () => {
  assert.equal(PROTOCOL_V3, 'vl-node-v3');
  assert.equal(COMMAND_TTL_MS, ONLINE_GRACE_MS);
});

test('v3, expiry: the command in flight carries expiresAt = issuedAt + TTL; a command of vl-node/1 carries none', { timeout: 5_000 }, async () => {
  const { broker } = v3Broker();
  const id = await commandInFlight(broker);
  assert.deepEqual(broker.list([node])[0].inflight, {
    id, kind: 'status', status: 'submitted', submittedAt: 1_000, expiresAt: 1_000 + COMMAND_TTL_MS,
  });

  const v1 = createBroker({ now: () => 10_000, randomBytes: (n) => Buffer.alloc(n, 9) });
  const poll = v1.poll(node, heartbeat('1'.repeat(32), 0), { waitMs: 5_000 });
  const submitted = v1.dispatch(node.nodeId, { kind: 'status', args: {} });
  assert.equal((await poll).type, 'command');
  assert.deepEqual(v1.list([node])[0].inflight, {
    id: submitted.id, kind: 'status', status: 'submitted', submittedAt: 10_000,
  });
});

test('v3, 1: the ack of the command in flight closes it with that ack, at any age', { timeout: 5_000 }, async () => {
  const { broker, tick } = v3Broker();
  const id = await commandInFlight(broker);
  tick(COMMAND_TTL_MS + 3_600_000);
  const answer = await broker.poll(node, v3beat(1, { ack: { id, status: 'ok', result: { state: 'running' } } }), V3);
  assert.equal(answer.type, 'acknowledged');
  const listed = broker.list([node])[0];
  assert.equal(listed.inflight, null);
  assert.equal(listed.lastAck.id, id);
  assert.equal(listed.lastAck.status, 'ok');
});

test('v3, 2: an ack that finds no command in flight is acknowledged at once and kept nowhere', { timeout: 5_000 }, async () => {
  const { broker, tick, timers } = v3Broker();
  assert.equal(broker.observe(node, v3beat(0), V3).ok, true);
  tick(5_000);
  const answer = await broker.poll(node, v3beat(1, { ack: strayAck }), V3);
  assert.equal(answer.type, 'acknowledged');
  assert.equal(timers.armed, 0, 'answered at once: no wait is armed');
  const listed = broker.list([node])[0];
  assert.equal(listed.inflight, null);
  assert.equal(listed.lastAck, null, 'no command was in flight, so nothing was answered');
  assert.ok(!JSON.stringify(listed).includes('STRAY'), 'the listing carries no trace of it');
  assert.equal(keptAck(broker), null, 'nor does the heartbeat the broker keeps');
});

test('v3, 3: the ack of another command leaves the one in flight open, and the poll is answered idle at once', { timeout: 5_000 }, async () => {
  const { broker, tick, timers } = v3Broker();
  const id = await commandInFlight(broker);
  const armed = timers.armed;
  tick(COMMAND_TTL_MS - 1);
  const answer = await broker.poll(node, v3beat(1, { ack: strayAck }), V3);
  assert.equal(answer.type, 'idle');
  assert.equal(timers.armed, armed, 'idle at once: nothing is left waiting');
  assert.deepEqual(answer, { type: 'idle', generation: 1, eventsCursor: 0, outboxCursor: null });
  const listed = broker.list([node])[0];
  assert.equal(listed.inflight.id, id, 'the command in flight is still open');
  assert.equal(listed.inflight.status, 'submitted');
  assert.equal(listed.lastAck, null, 'nothing was closed, so nothing was answered');
  assert.equal(keptAck(broker), null, 'the ack of the other command is kept nowhere');
  assert.ok(!JSON.stringify(listed).includes('STRAY'), 'no trace of the other ack');
});

test('v3, 4: past the TTL, the ack of another command closes the one in flight as command-expired, and is acknowledged', { timeout: 5_000 }, async () => {
  const { broker, tick } = v3Broker();
  const id = await commandInFlight(broker);
  tick(COMMAND_TTL_MS);
  const answer = await broker.poll(node, v3beat(1, { ack: strayAck }), V3);
  assert.equal(answer.type, 'acknowledged');
  const listed = broker.list([node])[0];
  assert.equal(listed.inflight, null);
  assert.equal(listed.lastAck.id, id, 'closed under its own id');
  assert.equal(listed.lastAck.status, 'error');
  assert.equal(listed.lastAck.result.code, 'command-expired');
  assert.equal(listed.lastAck.at, 1_000 + COMMAND_TTL_MS, 'closed when the device came back');
  assert.equal(keptAck(broker), null, 'the ack of the other command is kept nowhere');
  assert.ok(!JSON.stringify(listed).includes('STRAY'), 'no trace of the other ack');
  // Then as in 2: the device takes commands again.
  const next = broker.poll(node, v3beat(2), V3);
  assert.equal(broker.dispatch(node.nodeId, { kind: 'health', args: {} }).ok, true);
  assert.equal((await next).command.kind, 'health');
});

test('v3: the TTL is 45 s: at 44 999 ms the command is still open, at 45 000 ms it is expired', { timeout: 5_000 }, async () => {
  const { broker, tick } = v3Broker();
  const id = await commandInFlight(broker);
  tick(44_999);
  assert.equal((await broker.poll(node, v3beat(1, { ack: strayAck }), V3)).type, 'idle');
  assert.equal(broker.list([node])[0].inflight.id, id, 'one millisecond before the TTL: still open');
  tick(1);
  assert.equal((await broker.poll(node, v3beat(2, { ack: strayAck }), V3)).type, 'acknowledged');
  assert.equal(broker.list([node])[0].lastAck.result.code, 'command-expired', 'at the TTL: expired');
});

test('v3, 5: the device back without the command has it closed as delivery-unknown at once, and takes the next command', { timeout: 5_000 }, async () => {
  const { broker, tick } = v3Broker();
  const id = await commandInFlight(broker);
  tick(5_000);
  const again = broker.poll(node, v3beat(1), V3);
  const listed = broker.list([node])[0];
  assert.equal(listed.inflight, null);
  assert.equal(listed.lastAck.id, id);
  assert.equal(listed.lastAck.result.code, 'delivery-unknown');
  assert.equal(broker.dispatch(node.nodeId, { kind: 'health', args: {} }).ok, true, 'the command after');
  assert.equal((await again).command.kind, 'health');
});

test('v3: a new device session closes the command in flight as stale-session, before the five cases', { timeout: 5_000 }, async () => {
  const { broker, tick } = v3Broker();
  const id = await commandInFlight(broker);
  tick(COMMAND_TTL_MS + 1);
  const newSession = broker.poll(node, v3beat(0, { sessionId: 'e'.repeat(32) }), V3);
  const listed = broker.list([node])[0];
  assert.equal(listed.inflight, null);
  assert.equal(listed.lastAck.id, id);
  assert.equal(listed.lastAck.result.code, 'stale-session');
  assert.equal(broker.dispatch(node.nodeId, { kind: 'health', args: {} }).ok, true);
  assert.equal((await newSession).command.kind, 'health');
});

// --- the same scenarios on vl-node/1: the outcome of today, held -------------

test('vl-node/1 is as before: the ack of another command closes the one in flight as delivery-unknown, at any age', async () => {
  let now = 10_000;
  const broker = createBroker({ now: () => now, randomBytes: (n) => Buffer.alloc(n, 9) });
  const first = broker.poll(node, heartbeat('1'.repeat(32), 0), { waitMs: 5_000 });
  broker.dispatch(node.nodeId, { kind: 'status', args: {} });
  assert.equal((await first).type, 'command');
  now += ONLINE_GRACE_MS + 3_600_000;
  const again = broker.poll(node, heartbeat('1'.repeat(32), 1, { ack: strayAck }), { waitMs: 1 });
  const listed = broker.list([node])[0];
  assert.equal(listed.inflight, null);
  assert.equal(listed.lastAck.result.code, 'delivery-unknown', 'never command-expired');
  assert.equal(keptAck(broker), null);
  assert.equal((await again).type, 'idle', 'not acknowledged: vl-node/1 is not told so');
});

test('vl-node/1 is as before: an ack that finds no command in flight waits like any poll and is not acknowledged', async () => {
  const broker = createBroker({ randomBytes: (n) => Buffer.alloc(n, 9) });
  const answer = await broker.poll(node, heartbeat('1'.repeat(32), 0, { ack: strayAck }), { waitMs: 1 });
  assert.equal(answer.type, 'idle', 'the wait ran to its end: vl-node/1 is not told acknowledged');
  assert.equal(broker.list([node])[0].lastAck, null);
});

// --- the protocol is the caller's ----------------------------------------------

test('where vl-node/1 is expected, a vl-node-v3 heartbeat is refused, as before', async () => {
  const broker = createBroker({ randomBytes: (n) => Buffer.alloc(n, 9) });
  const refused = await broker.poll(node, heartbeat('d'.repeat(32), 0, { protocol: 'vl-node-v3' }), { waitMs: 1 });
  assert.deepEqual(refused, { type: 'error', code: 'invalid-heartbeat' });
  assert.equal(broker.list([node])[0].lastSeen, null, 'nothing was kept of a refused heartbeat');
});

test('where vl-node-v3 is expected, a vl-node/1 heartbeat is refused, and a protocol the broker does not know reads as vl-node/1', async () => {
  const broker = createBroker({ randomBytes: (n) => Buffer.alloc(n, 9) });
  assert.deepEqual(await broker.poll(node, heartbeat('1'.repeat(32), 0), { protocol: PROTOCOL_V3, waitMs: 1 }),
    { type: 'error', code: 'invalid-heartbeat' });
  assert.deepEqual(await broker.poll(node, v3beat(0), { protocol: 'vl-node/9', waitMs: 1 }),
    { type: 'error', code: 'invalid-heartbeat' });
  const listed = broker.list([node])[0];
  assert.equal(listed.lastSeen, null, 'nothing was kept of a refused heartbeat');
  assert.equal(listed.generation, 0);
});

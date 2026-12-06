'use strict';

// Guards of the vl-node-v3 command expiry (lib/vl-nodes/broker.js).
// Each holds a fact the cases of vl-node-broker.test.js and
// of vl-nodes-orphan-ack.test.js do not. Every test builds its own broker, with
// its own clock: none depends on another, nor on the order of the file.

const { test } = require('node:test');
const assert = require('node:assert');
const {
  createBroker, PROTOCOL, PROTOCOL_V3, ONLINE_GRACE_MS,
} = require('../lib/vl-nodes/broker.js');

const node = { nodeId: 'a'.repeat(32), label: 'N900', pairedAt: 1 };
const OTHER_SESSION = 'e'.repeat(32);
const STATUS = { kind: 'status', args: {} };
const HEALTH = { kind: 'health', args: {} };
const UNKNOWN = {
  code: 'delivery-unknown',
  detail: 'device repolled without acknowledging the dispatched command',
};
const strayAck = () => ({ id: 'c'.repeat(32), status: 'ok', result: { stray: 'STRAY-RESULT-7f3a' } });

// A broker with its own clock. The waits it arms are counted and never fire:
// a poll that should answer at once and armed a wait instead is left hanging,
// and its test ends by its timeout.
function guardBroker(start = 10_000) {
  const b = { now: start, armed: 0 };
  b.broker = createBroker({
    now: () => b.now,
    randomBytes: (n) => Buffer.alloc(n, 7),
    setTimeout: () => { b.armed += 1; return 1; },
    clearTimeout: () => {},
  });
  b.listed = () => b.broker.list([node])[0];
  return b;
}

function beat(seq, over = {}, protocol = PROTOCOL_V3) {
  return {
    protocol,
    nodeId: node.nodeId,
    sessionId: '1'.repeat(32),
    seq,
    version: '0.1.0',
    capabilities: ['status', 'restart'],
    health: { state: 'running', uptimeSec: 10, rssBytes: 2_000_000, processCount: 2, brokerReachable: true },
    ...over,
  };
}
const V3 = { protocol: PROTOCOL_V3 };
const V1 = {};

// Gives one command to a poll that is waiting for it: the command stays open.
async function commandInFlight(b, { seq = 0, options = V3, protocol = PROTOCOL_V3 } = {}) {
  const poll = b.broker.poll(node, beat(seq, {}, protocol), options);
  const submitted = b.broker.dispatch(node.nodeId, STATUS);
  assert.equal(submitted.ok, true, 'the command is submitted');
  const answer = await poll;
  assert.equal(answer.type, 'command');
  return { id: submitted.id, answer, record: b.listed().inflight };
}

test('v3: a poll repeated with the seq of the poll that took the command is stale-sequence; the command stays in flight and its ack still closes it', { timeout: 5_000 }, async () => {
  const b = guardBroker();
  const { id, record } = await commandInFlight(b, { seq: 7 });
  const armed = b.armed;
  b.now += 5_000;
  // The state is read before the answer: a repeated poll must not have touched it.
  const repeated = b.broker.poll(node, beat(7), V3);
  assert.deepEqual(b.listed().inflight, record, 'a poll with the seq of the poll that took the command leaves it in flight');
  assert.equal(b.listed().lastAck, null, 'and closes nothing');
  assert.deepEqual(await repeated, { type: 'error', code: 'stale-sequence' });
  assert.deepEqual(await b.broker.poll(node, beat(6), V3), { type: 'error', code: 'stale-sequence' });
  assert.deepEqual(b.listed().inflight, record, 'nor does one with a lower seq');
  assert.equal(b.armed, armed, 'a refused poll arms no wait');
  const ack = { id, status: 'ok', result: { state: 'running' } };
  assert.equal((await b.broker.poll(node, beat(8, { ack }), V3)).type, 'acknowledged');
  assert.equal(b.listed().inflight, null);
  assert.equal(b.listed().lastAck.id, id);
  b.broker.forget(node.nodeId);
});

test('v3, 5 before 4: with no ack the command past its TTL is closed as delivery-unknown, never as command-expired, and the poll is not acknowledged', { timeout: 5_000 }, async () => {
  const b = guardBroker();
  const { id, record } = await commandInFlight(b);
  b.now = record.expiresAt + 1;
  const again = b.broker.poll(node, beat(1), V3);
  const listed = b.listed();
  assert.deepEqual(listed.lastAck, { id, status: 'error', result: UNKNOWN, at: listed.lastAck?.at });
  assert.equal(listed.inflight, null);
  assert.equal(b.broker.dispatch(node.nodeId, HEALTH).ok, true, 'the poll waits, and takes the command after');
  assert.equal((await again).command.kind, 'health');
  b.broker.forget(node.nodeId);
});

test('v3: one ms past expiresAt the ack of another command closes the one in flight as command-expired, and is acknowledged', { timeout: 5_000 }, async () => {
  const b = guardBroker();
  const { id, record } = await commandInFlight(b);
  const armed = b.armed;
  b.now = record.expiresAt + 1;
  const answer = await b.broker.poll(node, beat(1, { ack: strayAck() }), V3);
  assert.equal(answer.type, 'acknowledged');
  const listed = b.listed();
  assert.equal(listed.inflight, null);
  assert.deepEqual(listed.lastAck, {
    id,
    status: 'error',
    result: { code: 'command-expired', detail: 'the command expired before the device acknowledged it' },
    at: listed.lastAck?.at,
  });
  assert.equal(b.armed, armed, 'answered at once: no wait is armed');
  b.broker.forget(node.nodeId);
});

test('a command past its TTL that no poll has closed is still recorded, on v3 as on vl-node/1: dispatch answers node-offline, and the next poll closes it as delivery-unknown', { timeout: 5_000 }, async () => {
  for (const [protocol, options] of [[PROTOCOL_V3, V3], [PROTOCOL, V1]]) {
    const b = guardBroker();
    const { id, record } = await commandInFlight(b, { options, protocol });
    b.now += ONLINE_GRACE_MS + 1;
    assert.deepEqual(b.broker.dispatch(node.nodeId, HEALTH), { ok: false, code: 'node-offline' }, protocol);
    assert.deepEqual(b.listed().inflight, record, `${protocol}: still recorded, untouched: no timer closes it`);
    const again = b.broker.poll(node, beat(1, {}, protocol), options);
    const listed = b.listed();
    assert.deepEqual(listed.lastAck, { id, status: 'error', result: UNKNOWN, at: listed.lastAck?.at }, protocol);
    assert.equal(listed.inflight, null, protocol);
    assert.equal(b.broker.dispatch(node.nodeId, HEALTH).ok, true, protocol);
    assert.equal((await again).command.kind, 'health', protocol);
    b.broker.forget(node.nodeId);
  }
});

test('v3: the device is not told of the expiry: the command it receives has the five keys of today; expiresAt is in the record only', { timeout: 5_000 }, async () => {
  const b = guardBroker();
  const { answer } = await commandInFlight(b);
  assert.deepEqual(Object.keys(answer.command).sort(), ['args', 'generation', 'id', 'issuedAt', 'kind']);
  assert.equal(JSON.stringify(answer).includes('expiresAt'), false, 'nothing the device receives names the expiry');
  b.broker.forget(node.nodeId);
});

test('a command given to a vl-node/1 poll never expires, under a v3 poll of the same session too', { timeout: 5_000 }, async () => {
  const b = guardBroker();
  const { record } = await commandInFlight(b, { options: V1, protocol: PROTOCOL });
  assert.equal('expiresAt' in record, false);
  b.now += ONLINE_GRACE_MS + 3_600_000;
  assert.equal((await b.broker.poll(node, beat(1, { ack: strayAck() }), V3)).type, 'idle');
  assert.deepEqual(b.listed().inflight, record, 'still open: a record without an expiry never is expired');
  b.broker.forget(node.nodeId);
});

test('dispatch never meets an open command: after the poll that keeps it open it answers node-offline, not command-in-flight', { timeout: 5_000 }, async () => {
  const b = guardBroker();
  const { record } = await commandInFlight(b);
  const armed = b.armed;
  assert.equal((await b.broker.poll(node, beat(1, { ack: strayAck() }), V3)).type, 'idle');
  assert.equal(b.armed, armed, 'the poll that keeps the command open arms no wait');
  assert.deepEqual(b.broker.dispatch(node.nodeId, HEALTH), { ok: false, code: 'node-offline' });
  assert.deepEqual(b.listed().inflight, record);
  b.broker.forget(node.nodeId);
});

test('v3: after a session change the late ack of the old command, sent by the new session, is acknowledged and the stale-session record stays', { timeout: 5_000 }, async () => {
  const b = guardBroker();
  const { id } = await commandInFlight(b);
  const newSession = b.broker.poll(node, beat(0, { sessionId: OTHER_SESSION }), V3);
  const listed = b.listed();
  assert.deepEqual(listed.lastAck, {
    id,
    status: 'error',
    result: { code: 'stale-session', detail: 'device session changed before ack' },
    at: listed.lastAck?.at,
  });
  assert.equal(listed.generation, 2);
  const late = { id, status: 'ok', result: { state: 'running' } };
  const answer = b.broker.poll(node, beat(1, { sessionId: OTHER_SESSION, ack: late }), V3);
  assert.equal(b.listed().lastAck.result.code, 'stale-session', 'the late ack replaces nothing');
  assert.equal((await answer).type, 'acknowledged');
  assert.equal((await newSession).type, 'superseded');
  b.broker.forget(node.nodeId);
});

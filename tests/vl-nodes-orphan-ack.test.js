'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const {
  createBroker, PROTOCOL, PROTOCOL_V3, COMMAND_TTL_MS,
} = require('../lib/vl-nodes/broker.js');
const { publicRoutes } = require('../lib/vl-nodes/routes.js');
const store = require('../lib/vl-nodes/store.js');

const NODE_ID = 'a'.repeat(32);
const SESSION_ID = '1'.repeat(32);
const OWNER_ID = 'f'.repeat(32);
// Stands for anything an ack result may carry: nowhere but lastAck may it be found.
const STRAY = 'STRAY-RESULT-7f3a';
// Stands for a field of the request body: it must never reach the log.
const BODY_ONLY = 'BODY-ONLY-9c1d';

function heartbeat(seq, over = {}) {
  return {
    protocol: PROTOCOL,
    nodeId: NODE_ID,
    sessionId: SESSION_ID,
    seq,
    version: '0.1.0',
    capabilities: ['status', 'logs'],
    health: { state: 'running', uptimeSec: 10, rssBytes: 2_000_000, processCount: 2, brokerReachable: true },
    ...over,
  };
}

// A broker whose commands get distinct ids (01…, 02…) and whose clock moves
// only when told, so that "written again" and "left alone" can be told apart.
function scriptedBroker() {
  let clock = 1_000;
  let serial = 0;
  const broker = createBroker({
    randomBytes: (n) => Buffer.alloc(n, (serial += 1)),
    now: () => clock,
  });
  return { broker, tick: (ms = 1) => { clock += ms; } };
}

const node = { nodeId: NODE_ID, label: 'N900' };
const ackOf = (id, status = 'ok') => ({ id, status, result: { stray: STRAY } });
// The ack kept with the heartbeat the broker holds for the node.
const keptAck = (broker) => broker._states.get(NODE_ID)?.heartbeat?.ack ?? null;
// What an ack can change in a listing. lastSeen moves with every poll.
const outcome = (listed) => ({ inflight: listed.inflight, lastAck: listed.lastAck });

// Dispatches a command to a poll that is waiting for one.
async function dispatchToWaitingPoll(broker, seq) {
  const poll = broker.poll(node, heartbeat(seq), { waitMs: 5_000 });
  const submitted = broker.dispatch(NODE_ID, { kind: 'status' });
  assert.equal(submitted.ok, true);
  return { poll, id: submitted.id };
}

async function mountPublicRoutes(t, broker, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-orphan-ack-'));
  const storePath = path.join(dir, 'vl-nodes.json');
  const invite = store.createInvite(storePath, { label: 'N900' });
  const paired = store.pairNode(storePath, { invite: invite.invite, nodeId: NODE_ID, label: 'N900' });
  assert.equal(paired.ok, true);

  const app = express();
  // Lets a test learn the token before the first poll is sent.
  const { onPaired = () => {}, ...routeOptions } = options;
  onPaired(paired);
  app.use('/vl-node/v1', publicRoutes({ storePath, broker, ownerId: () => OWNER_ID, ...routeOptions }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (broker && typeof broker.flushPendingWaiters === 'function') broker.flushPendingWaiters();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    token: paired.token,
    node: paired.node,
    storePath,
  };
}

// --- an ack without a command in flight -------------------------------------

test('an ack that matches no command in flight is kept nowhere', (t) => {
  const { broker, tick } = scriptedBroker();
  t.after(() => broker.flushPendingWaiters());
  broker.observe(node, heartbeat(1));

  tick();
  assert.equal(broker.observe(node, heartbeat(2, { ack: ackOf('c'.repeat(32)) })).ok, true);

  const listed = broker.list([node])[0];
  assert.equal(listed.inflight, null);
  assert.equal(listed.lastAck, null, 'no command was in flight, so nothing was acknowledged');
  assert.ok(!JSON.stringify(listed).includes(STRAY), 'the listing carries no trace of it');
  // The heartbeat the broker keeps for the node was the one place it stayed.
  assert.equal(keptAck(broker), null, 'the heartbeat must not keep an ack that matched no command');
  // The rest of that heartbeat is kept as before.
  assert.equal(broker.list([node])[0].version, '0.1.0');
  assert.deepEqual(broker.list([node])[0].capabilities, ['status', 'logs']);
});

test('an ack that repeats the id of a closed command changes nothing', async (t) => {
  const { broker, tick } = scriptedBroker();
  t.after(() => broker.flushPendingWaiters());
  broker.observe(node, heartbeat(1));

  // The command is acknowledged, and closed.
  const first = await dispatchToWaitingPoll(broker, 2);
  assert.equal((await first.poll).type, 'command');
  tick();
  broker.observe(node, heartbeat(3, { ack: ackOf(first.id) }));
  const before = broker.list([node])[0];
  assert.equal(before.inflight, null);
  assert.equal(before.lastAck.id, first.id);

  // Its ack comes again on a later poll, as when the 204 that took it was lost.
  tick();
  broker.observe(node, heartbeat(4, { ack: ackOf(first.id) }));
  assert.deepEqual(outcome(broker.list([node])[0]), outcome(before), 'lastAck is not written a second time');
  assert.equal(keptAck(broker), null, 'the repeated ack is over with the request that carried it');

  // Again, saying something else this time: still nothing.
  tick();
  broker.observe(node, heartbeat(5, { ack: { id: first.id, status: 'error', result: { stray: STRAY } } }));
  assert.deepEqual(outcome(broker.list([node])[0]), outcome(before), 'a closed command is not rewritten by a late ack');
  assert.equal(keptAck(broker), null);
});

test('an ack that comes after its command was closed unanswered is kept nowhere', async (t) => {
  const { broker, tick } = scriptedBroker();
  t.after(() => broker.flushPendingWaiters());
  broker.observe(node, heartbeat(1));

  // The device polls again without acknowledging: the command is closed, its
  // delivery unknown.
  const first = await dispatchToWaitingPoll(broker, 2);
  await first.poll;
  tick();
  broker.observe(node, heartbeat(3));
  const closed = broker.list([node])[0];
  assert.equal(closed.inflight, null);
  assert.equal(closed.lastAck.id, first.id);
  assert.equal(closed.lastAck.result.code, 'delivery-unknown');

  // Now its ack arrives.
  tick();
  broker.observe(node, heartbeat(4, { ack: ackOf(first.id) }));
  assert.deepEqual(outcome(broker.list([node])[0]), outcome(closed), 'a closed command is not answered after the fact');
  assert.equal(keptAck(broker), null, 'the late ack is over with the request that carried it');
});

test('POST /poll answers a stray ack like any poll and keeps it nowhere', async (t) => {
  const { broker } = scriptedBroker();
  const { base, token, node: paired } = await mountPublicRoutes(t, broker);
  const res = await fetch(`${base}/vl-node/v1/poll`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-vl-wait-ms': '1' },
    body: JSON.stringify(heartbeat(0, { ack: ackOf('c'.repeat(32)) })),
  });
  assert.equal(res.status, 204);
  assert.equal(await res.text(), '');

  const listed = broker.list([paired])[0];
  assert.equal(listed.lastAck, null);
  assert.equal(listed.inflight, null);
  assert.ok(!JSON.stringify(listed).includes(STRAY));
  assert.equal(keptAck(broker), null);
});

// --- the log of a poll that failed ------------------------------------------

// Sends one poll that makes the broker throw, and returns what the route logged.
async function failedPoll(t, broker, over = {}, onPaired = () => {}) {
  const lines = [];
  const { base, token, node: paired } = await mountPublicRoutes(t, broker, {
    logError: (line) => lines.push(line),
    onPaired,
  });
  const res = await fetch(`${base}/vl-node/v1/poll`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(heartbeat(0, over)),
  });
  return { lines, token, nodeId: paired.nodeId, status: res.status, text: await res.text() };
}

const throwing = (error) => ({ poll() { throw error; }, forget() {} });

test('POST /poll logs a failed poll: the node, a fixed reason, and nothing else', async (t) => {
  const { lines, token, nodeId, status, text } = await failedPoll(
    t,
    throwing(new Error('store unreadable')),
    { version: BODY_ONLY },
  );
  assert.equal(status, 500);
  assert.deepEqual(JSON.parse(text), { error: 'poll-failed' });

  assert.equal(lines.length, 1, 'one line per failed poll');
  assert.equal(
    lines[0],
    `[nexuscrew] vl-nodes poll failed node=${nodeId} reason=internal error=Error`,
  );
  // Nothing else is in it: not the text, not the token, not the session,
  // not the body.
  assert.ok(!lines[0].includes('store unreadable'));
  assert.ok(!lines[0].includes(token));
  assert.ok(!lines[0].includes(SESSION_ID));
  assert.ok(!lines[0].includes(BODY_ONLY));
});

class UnusualFailure extends Error {}

test('the log line names a known class, or "other", and never the text', async (t) => {
  const cases = [
    ['an Error', new Error('first\nsecond\r\nthird /srv/nc/vl-nodes.json'), 'Error'],
    ['a TypeError', new TypeError('cannot read properties of undefined (reading x)'), 'TypeError'],
    ['a SyntaxError', new SyntaxError('Unexpected token } in JSON at position 3: secret'), 'SyntaxError'],
    ['another class', new UnusualFailure('boom'), 'other'],
    ['not an Error', 'plain string', 'other'],
    ['nothing', undefined, 'other'],
  ];
  for (const [label, error, expected] of cases) {
    const { lines, token, nodeId } = await failedPoll(t, throwing(error));
    assert.equal(lines.length, 1, label);
    const line = lines[0];
    assert.equal(
      line,
      `[nexuscrew] vl-nodes poll failed node=${nodeId} reason=internal error=${expected}`,
      label,
    );
    assert.ok(!line.includes(token), `${label}: no token`);
    // The text of the exception is not there, in any form.
    assert.ok(!line.includes('second'), `${label}: no message text`);
    assert.ok(!line.includes('/srv/'), `${label}: no path`);
  }
});

test('the token of the request never reaches the log, even when the error quotes it', async (t) => {
  let bearer = null;
  const { lines, token, nodeId } = await failedPoll(
    t,
    { poll() { throw new Error(`store rejected ${bearer}`); }, forget() {} },
    {},
    (paired) => { bearer = paired.token; },
  );
  assert.equal(lines.length, 1);
  assert.equal(
    lines[0],
    `[nexuscrew] vl-nodes poll failed node=${nodeId} reason=internal error=Error`,
  );
  assert.ok(!lines[0].includes(token));
  assert.ok(!lines[0].includes('store rejected'));
});

test('a store that cannot be read is logged by reason, never by its path', async (t) => {
  const { broker } = scriptedBroker();
  const lines = [];
  const { base, token, storePath } = await mountPublicRoutes(t, broker, {
    logError: (line) => lines.push(line),
  });
  // The real persistence path: the next authenticate fails with an error
  // whose message names the file.
  fs.chmodSync(storePath, 0o000);
  // The mount's own cleanup may remove the directory first.
  t.after(() => {
    try {
      fs.chmodSync(storePath, 0o600);
    } catch {}
  });

  const res = await fetch(`${base}/vl-node/v1/poll`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-vl-wait-ms': '1' },
    body: JSON.stringify(heartbeat(0)),
  });
  assert.equal(res.status, 500);
  assert.deepEqual(JSON.parse(await res.text()), { error: 'poll-failed' });

  assert.equal(lines.length, 1);
  const line = lines[0];
  assert.match(line, /reason=store-unavailable/);
  // Neither the path of the store nor what the exception said about it.
  assert.ok(!line.includes(path.dirname(storePath)), `no directory: ${line}`);
  assert.ok(!line.includes('vl-nodes.json'), `no file name: ${line}`);
  assert.ok(!line.includes('EACCES') && !line.includes('permission'), `no errno text: ${line}`);
  assert.ok(!line.includes(token));
  // The store is read before the node is validated: the line says so
  // instead of guessing an identity it does not have yet.
  assert.match(line, /node=unknown/);
});

test('an ack of another command closes the one in flight as delivery-unknown', async (t) => {
  const { broker, tick } = scriptedBroker();
  t.after(() => broker.flushPendingWaiters());
  broker.observe(node, heartbeat(1));

  // One command is delivered and stays open: nothing acknowledges it.
  const first = await dispatchToWaitingPoll(broker, 2);
  assert.equal((await first.poll).type, 'command');

  // A poll arrives carrying the ack of a command that is not this one.
  tick();
  broker.observe(node, heartbeat(3, { ack: ackOf('c'.repeat(32)) }));

  const listed = broker.list([node])[0];
  assert.equal(listed.inflight, null, 'the command in flight is closed');
  assert.equal(listed.lastAck.id, first.id, 'closed under its own id');
  assert.equal(listed.lastAck.result.code, 'delivery-unknown');
  assert.equal(keptAck(broker), null, 'the stray ack is not kept with the heartbeat');
  assert.ok(!JSON.stringify(listed).includes(STRAY), 'no trace of the stray result');
});

test('an ack the broker accepted is not reported as rejected', async (t) => {
  // The broker takes the ack and only then fails (the outbox runs after it):
  // the reason must be internal, because no rejection happened.
  const accepted = [];
  const broker = {
    poll(nodeArg, body) {
      if (body.ack) accepted.push(body.ack.id);
      throw new Error('outbox write failed: /srv/nc/vl-nodes.json');
    },
    forget() {},
  };
  const { lines, nodeId, status, text } = await failedPoll(
    t,
    broker,
    { ack: ackOf('c'.repeat(32)) },
  );
  assert.deepEqual(accepted, ['c'.repeat(32)], 'the ack reached the broker');
  assert.equal(status, 500);
  assert.deepEqual(JSON.parse(text), { error: 'poll-failed' });
  assert.equal(lines.length, 1);
  assert.equal(
    lines[0],
    `[nexuscrew] vl-nodes poll failed node=${nodeId} reason=internal error=Error`,
  );
  assert.ok(!lines[0].includes('ack-rejected'), 'no rejection is claimed');
  assert.ok(!lines[0].includes('/srv/'), 'no path');
});

test('POST /poll logs nothing when the poll is refused: only when it fails', async (t) => {
  const { broker } = scriptedBroker();
  const lines = [];
  const { base, token } = await mountPublicRoutes(t, broker, { logError: (line) => lines.push(line) });
  const json = { 'content-type': 'application/json' };

  // No token.
  let res = await fetch(`${base}/vl-node/v1/poll`, {
    method: 'POST', headers: json, body: JSON.stringify(heartbeat(0)),
  });
  assert.equal(res.status, 401);
  await res.text();

  // A heartbeat the broker refuses.
  res = await fetch(`${base}/vl-node/v1/poll`, {
    method: 'POST',
    headers: { ...json, authorization: `Bearer ${token}` },
    body: JSON.stringify(heartbeat(0, { protocol: 'nope' })),
  });
  assert.equal(res.status, 400);
  await res.text();

  assert.deepEqual(lines, []);
});

// --- the ack of another command, under the rules of the vl-node-v3 poll -------------
// The protocol is the caller's: `protocol` among the options of the poll. The
// clock is the one of scriptedBroker: it moves only when told.

const V3 = { protocol: PROTOCOL_V3, waitMs: 5_000 };
const v3beat = (seq, over = {}) => heartbeat(seq, { protocol: PROTOCOL_V3, ...over });

// Dispatches a command to a v3 poll that is waiting for one.
async function dispatchToV3WaitingPoll(broker, seq) {
  const poll = broker.poll(node, v3beat(seq), V3);
  const submitted = broker.dispatch(NODE_ID, { kind: 'status' });
  assert.equal(submitted.ok, true);
  return { poll, id: submitted.id };
}

test('v3: while the command in flight is open, the ack of another command leaves it open and is kept nowhere', async (t) => {
  const { broker, tick } = scriptedBroker();
  t.after(() => broker.flushPendingWaiters());
  broker.observe(node, v3beat(1), V3);
  const first = await dispatchToV3WaitingPoll(broker, 2);
  assert.equal((await first.poll).type, 'command');

  tick(COMMAND_TTL_MS - 1);
  const answer = await broker.poll(node, v3beat(3, { ack: ackOf('c'.repeat(32)) }), V3);
  assert.equal(answer.type, 'idle');
  const listed = broker.list([node])[0];
  assert.equal(listed.inflight.id, first.id, 'the command in flight is still open');
  assert.equal(listed.lastAck, null, 'no ack closed it, so nothing was answered');
  assert.equal(keptAck(broker), null, 'the stray ack is not kept with the heartbeat');
  assert.ok(!JSON.stringify(listed).includes(STRAY), 'no trace of the stray result');
});

test('v3: past the TTL, the ack of another command has the one in flight closed as command-expired, and is kept nowhere', async (t) => {
  const { broker, tick } = scriptedBroker();
  t.after(() => broker.flushPendingWaiters());
  broker.observe(node, v3beat(1), V3);
  const first = await dispatchToV3WaitingPoll(broker, 2);
  assert.equal((await first.poll).type, 'command');

  tick(COMMAND_TTL_MS);
  const answer = await broker.poll(node, v3beat(3, { ack: ackOf('c'.repeat(32)) }), V3);
  assert.equal(answer.type, 'acknowledged', 'then as an ack without a command: confirmed');
  const listed = broker.list([node])[0];
  assert.equal(listed.inflight, null, 'closed by the broker, at its expiry');
  assert.equal(listed.lastAck.id, first.id, 'closed under its own id');
  assert.equal(listed.lastAck.status, 'error');
  assert.equal(listed.lastAck.result.code, 'command-expired');
  assert.equal(keptAck(broker), null, 'the stray ack is not kept with the heartbeat');
  assert.ok(!JSON.stringify(listed).includes(STRAY), 'no trace of the stray result');
});

test('v3: an ack that finds no command in flight is confirmed and kept nowhere', async (t) => {
  const { broker, tick } = scriptedBroker();
  t.after(() => broker.flushPendingWaiters());
  broker.observe(node, v3beat(1), V3);
  tick();
  const answer = await broker.poll(node, v3beat(2, { ack: ackOf('c'.repeat(32)) }), V3);
  assert.equal(answer.type, 'acknowledged');
  const listed = broker.list([node])[0];
  assert.equal(listed.inflight, null);
  assert.equal(listed.lastAck, null, 'no command was in flight, so nothing was answered');
  assert.equal(keptAck(broker), null, 'the stray ack is not kept with the heartbeat');
  assert.ok(!JSON.stringify(listed).includes(STRAY), 'no trace of the stray result');
});

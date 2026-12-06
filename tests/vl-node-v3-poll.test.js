'use strict';

// The poll of a VL node enrolled as vl-node-v3, its unpair, and the routes of
// the owner for it. What must hold, and the test that holds it:
//   - a poll is always a 200 with four keys, and carries the clock of the
//     broker (a poll is always a 200...);
//   - the command of the owner reaches a poll in wait, in the envelope of five
//     keys; nothing is queued, and a command outside the three is refused
//     (the command of the owner..., a command to a node that is not polling...);
//   - the five cases of the command in flight, with a node that polls as the
//     client does (the five cases...);
//   - a session that is taken over is told so, and the generation never goes
//     back (a session that was taken over..., the generation does not go back...);
//   - the unpair is confirmed by the node and fences, and the request of the
//     owner is read by a poll in wait (the node confirms..., the unpair
//     fences..., the request of the owner...);
//   - the protocol is the one of the enrollment (a node of v1 never...);
//   - one node id is of one protocol on a hub: the pair of v1 refuses an id
//     enrolled here, and is a 503 while the store of the enrollments cannot
//     be read (the pair of v1 refuses...); an id written on both stores by
//     hand keeps the two protocols apart (with one id on both stores...);
//   - an enrollment of another owner is nobody's here (poll and unpair are
//     final on an enrollment...);
//   - a poll the client leaves releases its wait at once (a poll the client
//     leaves...);
//   - the owner sees the enrollments in its list, beside the nodes of v1 (the
//     list...).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const { createBroker } = require('../lib/vl-nodes/broker.js');
const enrollment = require('../lib/vl-nodes/enrollment.js');
const enrollments = require('../lib/vl-nodes/enrollments.js');
const vlStore = require('../lib/vl-nodes/store.js');
const { apiRoutes, publicRoutes } = require('../lib/vl-nodes/routes.js');
const { vlNodeV3Routes, POLL_BODY_LIMIT_BYTES, POLL_WAIT_MS } = require('../lib/vl-nodes/v3-routes.js');

// The vectors of the tests of the client (VL pairing.rs, `v3_payload`; poll.rs,
// `enrollment_id`; testutil.rs, `poll_command_id`). The poll is written key
// by key as PollRequest (VL poll.rs), the ack as PendingAck, the command is
// read as PollCommandWire, the health is V3Health (VL health.rs).
const OWNER = 'a'.repeat(32);
const NODE = 'b'.repeat(32);
const OTHER_NODE = 'c'.repeat(32);
const TOKEN = 'ab'.repeat(32);
const OTHER_TOKEN = 'cd'.repeat(32);
const NAME = 'n900';
const CAPABILITIES = ['status', 'health', 'version'];
const SESSION = '1'.repeat(32);
const OTHER_SESSION = '2'.repeat(32);
const COMMAND_ID = 'a'.repeat(32);
const HEALTH = { state: 'running', uptimeSec: 10, rssBytes: 2048, processCount: 1, detail: 'poll active' };
const ENROLLMENT_ID = enrollment.enrollmentIdOf(NODE, TOKEN);

async function fixture(t, { pollWaitMs = 400 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-vl-v3-poll-'));
  const fx = {
    dir,
    storePath: path.join(dir, 'vl-nodes.json'),
    invitesPath: path.join(dir, 'invites.json'),
    lines: [],
    ownerId: OWNER,
    clock: Date.now(),
    pollWaitMs,
  };
  fx.enrollmentsPath = enrollments.pathBeside(fx.storePath);
  fx.broker = createBroker({ now: () => fx.clock });
  const listen = async () => {
    const app = express();
    const owner = { storePath: fx.storePath, broker: fx.broker, ownerId: () => fx.ownerId };
    app.use('/vl-node/v1', publicRoutes({ ...owner, logError: (line) => fx.lines.push(line) }));
    app.use('/vl-node/v3', vlNodeV3Routes({
      ...owner,
      invitesPath: fx.invitesPath,
      pendingPairingsPath: path.join(dir, 'pairing-pending.json'),
      logError: (line) => fx.lines.push(line),
      pollWaitMs,
    }));
    app.use('/api/vl-nodes', apiRoutes(owner));
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    fx.base = `http://127.0.0.1:${server.address().port}`;
    currentBase = fx.base;
    return server;
  };
  fx.server = await listen();
  // The broker starts again: the stores stay, what was in memory goes.
  fx.restart = async () => {
    fx.broker = createBroker({ now: () => fx.clock });
    await new Promise((resolve) => {
      fx.server.close(resolve);
      fx.server.closeAllConnections();
    });
    fx.server = await listen();
    // The connections kept alive towards the hub that was are gone: a
    // request made at once could still take one of them.
    await new Promise((resolve) => setTimeout(resolve, 100));
  };
  t.after(async () => {
    await new Promise((resolve) => fx.server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return fx;
}

function enrolled(fx) {
  const out = enrollments.enroll(fx.enrollmentsPath, {
    ownerInstanceId: OWNER, nodeId: NODE, name: NAME, capabilities: CAPABILITIES, acceptToken: TOKEN,
  });
  assert.equal(out.ok, true);
}

function pairV1(fx) {
  const paired = vlStore.pairNode(fx.storePath, {
    invite: vlStore.createInvite(fx.storePath).invite, nodeId: OTHER_NODE, label: 'peer',
  });
  assert.equal(paired.ok, true);
  return paired;
}

// A node as the client is: one session, a sequence that only grows, and the
// request written key by key. `patch` is what changes from one poll to the next.
function node(sessionId = SESSION) {
  let seq = 0;
  const body = (patch = {}) => ({
    protocol: 'vl-node-v3',
    instanceId: NODE,
    acceptToken: TOKEN,
    sessionId,
    seq: seq++,
    version: '0.1.0',
    capabilities: CAPABILITIES,
    health: HEALTH,
    ack: null,
    events: [],
    ...patch,
  });
  return { body, poll: (patch) => post(null, '/vl-node/v3/poll', body(patch)) };
}

const unpairBody = (patch = {}) => ({
  instanceId: NODE, acceptToken: TOKEN, enrollmentId: ENROLLMENT_ID, ack: true, ...patch,
});

async function request(url, init) {
  const response = await fetch(url, init);
  const text = await response.text();
  const json = (response.headers.get('content-type') || '').startsWith('application/json')
    ? JSON.parse(text) : null;
  return { status: response.status, headers: response.headers, text, json };
}

// A POST to a route of the fixture. `raw` when the body is already text.
async function post(fx, route, body, raw = false) {
  const base = fx ? fx.base : currentBase;
  return request(`${base}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw ? body : JSON.stringify(body),
  });
}

// The base of the last fixture made: the node polls without carrying it.
let currentBase = null;
const fixtureFor = async (t, options) => {
  const fx = await fixture(t, options);
  currentBase = fx.base;
  return fx;
};

const command = (fx, kind, args) => post(fx, `/api/vl-nodes/${NODE}/commands`,
  args === undefined ? { kind } : { kind, args });
const revoke = (fx) => request(`${fx.base}/api/vl-nodes/${NODE}`, { method: 'DELETE' });

// What the broker knows of the node, as the list of the owner reads it.
const stateOf = (fx) => fx.broker.list([{ nodeId: NODE, label: NAME, pairedAt: 0 }])[0];
const onDisk = (fx) => enrollments.loadEnrollments(fx.enrollmentsPath)
  .enrollments.find((record) => record.nodeId === NODE);

// The node is online, for the broker, while one of its polls waits.
async function waitOnline(fx) {
  for (let tries = 0; tries < 400 && !stateOf(fx).online; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(stateOf(fx).online, true, 'a poll of the node is in wait');
}

// A command delivered to a poll in wait, as the owner sends it and the node
// reads it.
async function deliver(fx, client, kind = 'status') {
  const polling = client.poll();
  await waitOnline(fx);
  const sent = await command(fx, kind);
  assert.equal(sent.status, 202, sent.text);
  assert.match(sent.json.id, /^[a-f0-9]{32}$/);
  const out = await polling;
  assert.equal(out.json.type, 'command', out.text);
  return { out, id: sent.json.id };
}

test('a poll is always a 200 with the four keys, and carries the clock of the broker', async (t) => {
  const fx = await fixtureFor(t, { pollWaitMs: 20 });
  enrolled(fx);
  const before = Date.now();
  const out = await node().poll();
  assert.equal(out.status, 200, out.text);
  assert.deepEqual(out.json, { type: 'idle', generation: 1, unpairRequested: false, command: null });
  assert.deepEqual(Object.keys(out.json).sort(), ['command', 'generation', 'type', 'unpairRequested']);
  // Integer milliseconds (VL http.rs, `broker_time_from`): the clock of this broker.
  const serverTime = Number(out.headers.get('x-vl-server-time'));
  assert.ok(Number.isSafeInteger(serverTime) && serverTime >= before && serverTime <= Date.now(),
    String(out.headers.get('x-vl-server-time')));
  // And on the answers of the poll that are not an outcome.
  const refused = await node().poll({ protocol: 'vl-node/1' });
  assert.equal(refused.status, 400);
  assert.ok(Number(refused.headers.get('x-vl-server-time')) >= before);
});

test('the command of the owner reaches a poll in wait, in the envelope of five keys, and the ack closes it', async (t) => {
  const fx = await fixtureFor(t);
  enrolled(fx);
  const client = node();
  const polling = client.poll();
  await waitOnline(fx);
  const sent = await command(fx, 'status');
  assert.equal(sent.status, 202, sent.text);
  assert.equal(sent.json.status, 'submitted');
  assert.equal(sent.json.protocol, 'vl-node-v3');
  assert.deepEqual([stateOf(fx).inflight.id, stateOf(fx).inflight.kind, stateOf(fx).inflight.status],
    [sent.json.id, 'status', 'submitted']);
  // The node has no poll in wait any more: a second command is not queued.
  assert.deepEqual((await command(fx, 'health')).json, { error: 'node-offline' });
  const out = await polling;
  assert.deepEqual(out.json, {
    type: 'command',
    generation: 1,
    unpairRequested: false,
    command: { id: sent.json.id, generation: 1, actorOwnerInstanceId: OWNER, kind: 'status', args: {} },
  });
  assert.deepEqual(Object.keys(out.json.command).sort(),
    ['actorOwnerInstanceId', 'args', 'generation', 'id', 'kind']);
  // The node answers, and only then the command is over.
  const acked = await client.poll({ ack: { id: sent.json.id, status: 'ok', result: { state: 'online' } } });
  assert.deepEqual(acked.json, { type: 'acknowledged', generation: 1, unpairRequested: false, command: null });
  assert.equal(stateOf(fx).inflight, null);
  assert.deepEqual(stateOf(fx).lastAck.result, { state: 'online' });
});

test('a command to a node that is not polling is not queued, and one outside the three never reaches the broker', async (t) => {
  const fx = await fixtureFor(t, { pollWaitMs: 20 });
  enrolled(fx);
  const absent = await command(fx, 'status');
  assert.deepEqual([absent.status, absent.json], [409, { error: 'node-offline' }]);
  // A poll that waited and is over is a node that is not there any more.
  const client = node();
  await client.poll();
  const late = await command(fx, 'status');
  assert.deepEqual([late.status, late.json], [409, { error: 'node-offline' }]);
  for (const [kind, args] of [
    ['restart'], ['prompt', { text: 'ciao' }], ['logs', { limit: 5 }], ['unpair'], ['capabilities'],
    ['status', { deep: true }], ['status', []], [7], [undefined],
  ]) {
    const out = await command(fx, kind, args);
    assert.deepEqual([out.status, out.json.error], [400, 'unsupported command for a vl-node-v3 node'],
      JSON.stringify([kind, args]));
    assert.deepEqual(out.json.commands, CAPABILITIES);
  }
  // Nothing was queued: the next poll is idle.
  const next = await client.poll();
  assert.deepEqual(next.json, { type: 'idle', generation: 1, unpairRequested: false, command: null });
});

test('the five cases of the command in flight, with a node that polls as the client does', async (t) => {
  const fx = await fixtureFor(t);
  enrolled(fx);
  const client = node();
  const state = () => stateOf(fx);
  const ackOf = (id, status, result) => ({ ack: { id, status, result } });

  // 1. The ack of the command in flight closes it with that ack, at any age.
  let delivered = await deliver(fx, client);
  assert.equal(state().inflight.id, delivered.id);
  fx.clock += 46_000;
  let out = await client.poll(ackOf(delivered.id, 'ok', { n: 1 }));
  assert.deepEqual(out.json, { type: 'acknowledged', generation: 1, unpairRequested: false, command: null });
  assert.deepEqual([state().inflight, state().lastAck.result], [null, { n: 1 }]);

  // 2. An ack with no command in flight: nothing is kept, and the ack is confirmed.
  out = await client.poll(ackOf(COMMAND_ID, 'rejected', { code: 'unsupported-command' }));
  assert.equal(out.json.type, 'acknowledged', out.text);
  assert.deepEqual([state().inflight, state().lastAck.result], [null, { n: 1 }], 'the late ack keeps nothing');

  // 3. The ack is of another command and this one is still open: nothing
  //    closes, and the poll is answered at once.
  delivered = await deliver(fx, client);
  const started = Date.now();
  out = await client.poll(ackOf(COMMAND_ID, 'ok', {}));
  assert.equal(out.json.type, 'idle', out.text);
  assert.ok(Date.now() - started < fx.pollWaitMs, 'it waits for nothing');
  assert.equal(state().inflight.id, delivered.id, 'the command stays open');
  assert.equal(state().lastAck.result.n, 1, 'nothing is written over the last ack');
  out = await client.poll(ackOf(delivered.id, 'error', { code: 'boom' }));
  assert.equal(out.json.type, 'acknowledged');
  assert.deepEqual(state().lastAck.result, { code: 'boom' });

  // 4. The ack is of another command and this one is past its expiry: the
  //    broker closes it, not the ack.
  delivered = await deliver(fx, client);
  fx.clock += 46_000;
  out = await client.poll(ackOf(COMMAND_ID, 'ok', {}));
  assert.deepEqual([out.json.type, state().inflight, state().lastAck.result.code],
    ['acknowledged', null, 'command-expired']);

  // 5. The node is back without the command it was given: closed now, its
  //    delivery unknown.
  delivered = await deliver(fx, client);
  out = await client.poll();
  assert.deepEqual([out.json.type, state().inflight, state().lastAck.result.code],
    ['idle', null, 'delivery-unknown']);
});

test('a session that was taken over is told so, and the generation moves with the session and stays on disk', async (t) => {
  const fx = await fixtureFor(t);
  enrolled(fx);
  const first = node(SESSION);
  const second = node(OTHER_SESSION);
  const polling = first.poll();
  await waitOnline(fx);
  const taken = second.poll();
  const out = await polling;
  assert.deepEqual(out.json, { type: 'stale-session', generation: 2, unpairRequested: false, command: null });
  assert.deepEqual((await taken).json, { type: 'idle', generation: 2, unpairRequested: false, command: null });
  assert.equal(onDisk(fx).generation, 2);
  // The session that stays keeps its generation.
  assert.equal((await second.poll()).json.generation, 2);
  assert.equal(onDisk(fx).generation, 2);
});

test('the generation does not go back when the broker starts again', async (t) => {
  const fx = await fixtureFor(t, { pollWaitMs: 20 });
  enrolled(fx);
  assert.equal((await node(SESSION).poll()).json.generation, 1);
  assert.equal((await node(OTHER_SESSION).poll()).json.generation, 2);
  assert.equal(onDisk(fx).generation, 2);
  // The broker starts again: the session that continues sees what it has seen.
  await fx.restart();
  assert.deepEqual((await node(OTHER_SESSION).poll()).json,
    { type: 'idle', generation: 2, unpairRequested: false, command: null });
  // A session that changes moves the generation, on disk too.
  assert.equal((await node(SESSION).poll()).json.generation, 3);
  assert.equal(onDisk(fx).generation, 3);
  // And what is on disk is ahead of the memory of a broker that starts again.
  await fx.restart();
  assert.equal((await node(SESSION).poll()).json.generation, 3);
});

test('the node confirms the request of the owner: nothing is gone before, everything after', async (t) => {
  const fx = await fixtureFor(t, { pollWaitMs: 20 });
  enrolled(fx);
  const client = node();
  // Before the request, the node cannot unpair.
  const early = await post(fx, '/vl-node/v3/unpair', unpairBody());
  assert.deepEqual([early.status, early.json], [409, { error: 'unpair not requested' }]);
  // The owner asks. The answer says the request is pending, not that it is done.
  const asked = await revoke(fx);
  assert.equal(asked.status, 202, asked.text);
  assert.deepEqual(Object.keys(asked.json).sort(),
    ['nodeId', 'note', 'pending', 'protocol', 'unpairRequested', 'unpairRequestedAt']);
  assert.deepEqual([asked.json.pending, asked.json.unpairRequested, asked.json.protocol, asked.json.nodeId],
    [true, true, 'vl-node-v3', NODE]);
  assert.ok(Number.isSafeInteger(asked.json.unpairRequestedAt));
  assert.equal(onDisk(fx).unpairRequestedAt, asked.json.unpairRequestedAt);
  assert.equal(enrollments.listEnrollments(fx.enrollmentsPath).length, 1,
    'the enrollment stays until the node confirms');
  // Asked twice: the time of the first request stays.
  assert.equal((await revoke(fx)).json.unpairRequestedAt, asked.json.unpairRequestedAt);
  // The node reads it: on the resume, and on a poll at once.
  const resumed = await post(fx, '/vl-node/v3/resume', { instanceId: NODE, acceptToken: TOKEN });
  assert.equal(resumed.json.unpairRequested, true);
  const read = await client.poll();
  assert.deepEqual(read.json, { type: 'idle', generation: 1, unpairRequested: true, command: null });
  // A command has no place under the request.
  assert.deepEqual((await command(fx, 'status')).json, { error: 'unpair-pending' });
  // The node confirms: the enrollment is gone, and the broker forgot the node.
  const done = await post(fx, '/vl-node/v3/unpair', unpairBody());
  assert.deepEqual([done.status, done.json], [200, { unpaired: true }]);
  assert.equal(enrollments.listEnrollments(fx.enrollmentsPath).length, 0);
  assert.equal(fx.broker._states.has(NODE), false);
  // Again: already gone, which the node completes the same.
  const again = await post(fx, '/vl-node/v3/unpair', unpairBody());
  assert.deepEqual([again.status, again.json], [404, { error: 'enrollment not found' }]);
  const gone = await client.poll();
  assert.deepEqual([gone.status, gone.json], [404, { error: 'enrollment not found' }]);
});

test('the unpair fences: a poll in wait ends with it, and the broker forgets the node', async (t) => {
  const fx = await fixtureFor(t, { pollWaitMs: 4000 });
  enrolled(fx);
  const client = node();
  // A poll in wait, and a request that reaches the store without passing by
  // the broker: the poll keeps waiting.
  const polling = client.poll();
  await waitOnline(fx);
  assert.equal(enrollments.requestUnpair(fx.enrollmentsPath, ENROLLMENT_ID), true);
  const started = Date.now();
  const done = await post(fx, '/vl-node/v3/unpair', unpairBody());
  assert.deepEqual([done.status, done.json], [200, { unpaired: true }]);
  assert.equal(fx.broker._states.has(NODE), false, 'the broker forgot the node');
  const out = await polling;
  assert.ok(Date.now() - started < 2000, `the poll in wait ended with the unpair (${Date.now() - started} ms)`);
  assert.deepEqual([out.status, out.json], [404, { error: 'enrollment not found' }]);
});

test('the request of the owner reaches a poll in wait', async (t) => {
  const fx = await fixtureFor(t, { pollWaitMs: 4000 });
  enrolled(fx);
  const polling = node().poll();
  await waitOnline(fx);
  const started = Date.now();
  assert.equal((await revoke(fx)).status, 202);
  const out = await polling;
  assert.ok(Date.now() - started < 2000, `the poll read the request (${Date.now() - started} ms)`);
  assert.deepEqual(out.json, { type: 'idle', generation: 1, unpairRequested: true, command: null });
});

test('the request of the owner closes a command in flight and leaves no place for another', async (t) => {
  const fx = await fixtureFor(t);
  enrolled(fx);
  const client = node();
  const delivered = await deliver(fx, client);
  assert.equal(stateOf(fx).inflight.id, delivered.id);
  assert.equal((await revoke(fx)).status, 202);
  const state = stateOf(fx);
  assert.deepEqual([state.inflight, state.lastAck.id, state.lastAck.result.code],
    [null, delivered.id, 'unpair-requested']);
  assert.deepEqual((await command(fx, 'status')).json, { error: 'unpair-pending' });
  // The node that comes back with its ack is answered, and reads the request.
  const out = await client.poll({ ack: { id: delivered.id, status: 'ok', result: {} } });
  assert.deepEqual(out.json, { type: 'acknowledged', generation: 1, unpairRequested: true, command: null });
});

test('unpair refuses what it must, and nothing of it costs the enrollment', async (t) => {
  const fx = await fixtureFor(t);
  enrolled(fx);
  assert.equal((await revoke(fx)).status, 202);
  const good = unpairBody();
  for (const body of [
    { ...good, ack: false },
    { ...good, ack: 'true' },
    { ...good, extra: 1 },
    { instanceId: NODE, acceptToken: TOKEN, ack: true },
    { ...good, enrollmentId: 'f'.repeat(64) },
    { ...good, enrollmentId: ENROLLMENT_ID.toUpperCase() },
    { ...good, enrollmentId: ENROLLMENT_ID.slice(1) },
  ]) {
    const out = await post(fx, '/vl-node/v3/unpair', body);
    assert.deepEqual([out.status, out.json], [400, { error: 'invalid unpair acknowledgement' }],
      JSON.stringify(body).slice(0, 100));
  }
  const unknown = await post(fx, '/vl-node/v3/unpair', unpairBody({ instanceId: OTHER_NODE }));
  assert.deepEqual([unknown.status, unknown.json], [404, { error: 'enrollment not found' }]);
  const wrong = await post(fx, '/vl-node/v3/unpair', unpairBody({ acceptToken: OTHER_TOKEN }));
  assert.deepEqual([wrong.status, wrong.json], [401, { error: 'unauthorized' }]);
  fx.ownerId = null;
  const down = await post(fx, '/vl-node/v3/unpair', good);
  assert.deepEqual([down.status, down.json], [503, { error: 'owner identity unavailable' }]);
  fx.ownerId = OWNER;
  assert.equal(enrollments.listEnrollments(fx.enrollmentsPath).length, 1, 'the enrollment is still there');
  assert.notEqual(onDisk(fx).unpairRequestedAt, undefined);
});

test('a node of v1 never passes for vl-node-v3, and the other way round', async (t) => {
  const fx = await fixtureFor(t, { pollWaitMs: 20 });
  enrolled(fx);
  const v1 = pairV1(fx);
  const v1Node = { nodeId: OTHER_NODE, label: v1.node.label, pairedAt: v1.node.pairedAt };
  const heartbeat = {
    protocol: 'vl-node/1', sessionId: SESSION, seq: 1, version: '0.1.0', capabilities: ['status'],
    health: {}, ack: { id: COMMAND_ID, status: 'ok', result: {} },
  };
  // Read as v1, as its route does: the ack of nobody keeps the poll what it was.
  const asV1 = await fx.broker.poll(v1Node, heartbeat, { waitMs: 1 });
  assert.equal(asV1.type, 'idle');
  // Read as vl-node-v3: it is not a heartbeat of that protocol.
  assert.deepEqual(fx.broker.observe(v1Node, heartbeat, { protocol: 'vl-node-v3' }),
    { ok: false, code: 'invalid-heartbeat' });
  // On the routes: a node of v1 is answered as it has always been, and the
  // token of an enrollment of v3 opens nothing on the routes of v1.
  const headers = { 'content-type': 'application/json', 'x-vl-wait-ms': '1' };
  const v1Poll = await request(`${fx.base}/vl-node/v1/poll`, {
    method: 'POST', headers: { ...headers, authorization: `Bearer ${v1.token}` },
    body: JSON.stringify({ ...heartbeat, nodeId: OTHER_NODE, seq: 2 }),
  });
  assert.equal(v1Poll.status, 204, v1Poll.text);
  const stolen = await request(`${fx.base}/vl-node/v1/poll`, {
    method: 'POST', headers: { ...headers, authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ ...heartbeat, nodeId: NODE }),
  });
  assert.deepEqual([stolen.status, stolen.json], [401, { error: 'unauthorized-node' }]);
  // And for the owner: a node of v1 takes the commands of v1 and is revoked at
  // once, as before.
  const v1Command = await post(fx, `/api/vl-nodes/${OTHER_NODE}/commands`, { kind: 'restart' });
  assert.deepEqual([v1Command.status, v1Command.json], [409, { error: 'node-offline' }]);
  const v1Revoke = await request(`${fx.base}/api/vl-nodes/${OTHER_NODE}`, { method: 'DELETE' });
  assert.deepEqual([v1Revoke.status, v1Revoke.text], [204, '']);
  assert.deepEqual(vlStore.listNodes(fx.storePath), []);
});

test('the pair of v1 refuses a node id enrolled as vl-node-v3, and nowhere else does it answer differently', async (t) => {
  const fx = await fixtureFor(t, { pollWaitMs: 20 });
  enrolled(fx);
  const pair = (invite, nodeId) => request(`${fx.base}/vl-node/v1/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-vl-invite': invite },
    body: JSON.stringify({ protocol: 'vl-node/1', nodeId, label: 'peer' }),
  });
  // One id, one protocol on a hub: the id is taken, as the id of a node of v1 is.
  const v1Invite = vlStore.createInvite(fx.storePath).invite;
  const refused = await pair(v1Invite, NODE);
  assert.deepEqual([refused.status, refused.json], [409, { error: 'node-exists' }]);
  assert.deepEqual(vlStore.listNodes(fx.storePath), [], 'no node of v1 was written');
  assert.equal(enrollments.listEnrollments(fx.enrollmentsPath).length, 1, 'the enrollment stays');
  // The enrollment of another owner holds the id all the same.
  const THIRD = 'd'.repeat(32);
  assert.equal(enrollments.enroll(fx.enrollmentsPath, {
    ownerInstanceId: 'f'.repeat(32), nodeId: THIRD, name: NAME, capabilities: CAPABILITIES,
    acceptToken: OTHER_TOKEN,
  }).ok, true);
  const foreign = await pair(vlStore.createInvite(fx.storePath).invite, THIRD);
  assert.deepEqual([foreign.status, foreign.json], [409, { error: 'node-exists' }]);
  // Every other id pairs as it always did, with the enrollments there.
  const other = await pair(vlStore.createInvite(fx.storePath).invite, OTHER_NODE);
  assert.equal(other.status, 201, other.text);
  // The refusal spent nothing: the enrollment gone, the same invite of v1 pairs.
  assert.equal(enrollments.removeEnrollment(fx.enrollmentsPath, ENROLLMENT_ID), true);
  const freed = await pair(v1Invite, NODE);
  assert.equal(freed.status, 201, freed.text);
  // A store of the enrollments that is there and cannot be read is a 503:
  // nothing is written, the invite stays, and one line says it.
  const kept = vlStore.createInvite(fx.storePath).invite;
  const E = 'e'.repeat(32);
  const breaks = [
    ['not JSON', () => fs.writeFileSync(fx.enrollmentsPath, 'not json', { mode: 0o600 })],
    ['not a store', () => fs.writeFileSync(fx.enrollmentsPath, '[]', { mode: 0o600 })],
    ['a directory', () => { fs.rmSync(fx.enrollmentsPath); fs.mkdirSync(fx.enrollmentsPath); }],
    ['a symlink', () => { fs.rmdirSync(fx.enrollmentsPath); fs.symlinkSync('elsewhere.json', fx.enrollmentsPath); }],
  ];
  // Root reads a file with no permission on it all the same.
  if (process.getuid?.() !== 0) {
    breaks.push(['no permission to read', () => {
      fs.rmSync(fx.enrollmentsPath);
      fs.writeFileSync(fx.enrollmentsPath, '{}', { mode: 0o600 });
      fs.chmodSync(fx.enrollmentsPath, 0o000);
    }]);
  }
  for (const [what, breakIt] of breaks) {
    breakIt();
    const down = await pair(kept, E);
    assert.deepEqual([down.status, down.json], [503, { error: 'enrollment store unavailable' }], what);
    assert.equal(vlStore.listNodes(fx.storePath).some((node) => node.nodeId === E), false, what);
  }
  assert.deepEqual(fx.lines, breaks.map(() => `[nexuscrew] vl-nodes pair failed node=${E} error=Error`));
  // A store that is not there holds no enrollment: the same invite pairs, and
  // it is not a failure.
  if (fs.lstatSync(fx.enrollmentsPath).isSymbolicLink()) fs.rmSync(fx.enrollmentsPath);
  else {
    fs.chmodSync(fx.enrollmentsPath, 0o600);
    fs.rmSync(fx.enrollmentsPath);
  }
  const absent = await pair(kept, E);
  assert.equal(absent.status, 201, absent.text);
  assert.equal(fx.lines.length, breaks.length);
});

// One id on both stores, written by hand: the routes do not make it any more.
function collision(fx) {
  enrolled(fx);
  const ofV1 = vlStore.pairNode(fx.storePath, {
    invite: vlStore.createInvite(fx.storePath).invite, nodeId: NODE, label: 'peer',
  });
  assert.equal(ofV1.ok, true);
  return ofV1;
}

// A poll of the node of v1, as its route reads it.
const v1Poll = (fx, token) => request(`${fx.base}/vl-node/v1/poll`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-vl-wait-ms': '2000' },
  body: JSON.stringify({
    protocol: 'vl-node/1', nodeId: NODE, sessionId: SESSION, seq: 1, version: '0.1.0',
    capabilities: ['status'], health: {}, ack: null,
  }),
});
const v1Command = (fx) => post(fx, `/api/vl-nodes/${NODE}/commands`, { kind: 'prompt', args: { text: 'per il nodo di v1' } });

test('with one id on both stores, written by hand, a command of the routes of v1 never reaches a poll of vl-node-v3', async (t) => {
  const fx = await fixtureFor(t);
  collision(fx);
  const polling = node().poll();
  await waitOnline(fx);
  // The id is in the store of v1: the command of the owner takes the road of
  // v1, and ends there.
  const sent = await v1Command(fx);
  assert.deepEqual([sent.status, sent.json], [400, { error: 'protocol-mismatch' }], sent.text);
  assert.equal(stateOf(fx).inflight, null, 'nothing is in flight for the node of vl-node-v3');
  const out = await polling;
  assert.deepEqual([out.status, out.json.type, out.json.command], [200, 'idle', null]);
});

test('with one id on both stores, written by hand, the DELETE of the node of v1 leaves the poll of vl-node-v3 alone', async (t) => {
  const fx = await fixtureFor(t, { pollWaitMs: 5000 });
  t.after(() => fx.broker.flushPendingWaiters());
  collision(fx);
  const polling = node().poll();
  await waitOnline(fx);
  const gone = await revoke(fx);
  assert.deepEqual([gone.status, gone.text], [204, '']);
  assert.deepEqual(vlStore.listNodes(fx.storePath), [], 'the node of v1 is gone');
  assert.equal(stateOf(fx).online, true, 'the poll of vl-node-v3 is still in wait');
  // With the node of v1 gone, the same DELETE is the request of the owner to
  // the node of vl-node-v3.
  const asked = await revoke(fx);
  assert.deepEqual([asked.status, asked.json.pending], [202, true]);
  const out = await polling;
  assert.deepEqual([out.status, out.json.type, out.json.unpairRequested, out.json.command],
    [200, 'idle', true, null]);
  assert.equal(onDisk(fx).unpairRequestedAt !== undefined, true, 'the enrollment stays, with the request on it');
});

test('with one id on both stores, written by hand, the unpair of vl-node-v3 leaves the poll of v1 alone', async (t) => {
  const fx = await fixtureFor(t);
  const ofV1 = collision(fx);
  assert.equal(enrollments.requestUnpair(fx.enrollmentsPath, ENROLLMENT_ID), true);
  const polling = v1Poll(fx, ofV1.token);
  await waitOnline(fx);
  const done = await post(fx, '/vl-node/v3/unpair', unpairBody());
  assert.deepEqual([done.status, done.json], [200, { unpaired: true }]);
  assert.equal(stateOf(fx).online, true, 'the poll of v1 is still in wait');
  // It takes a command of v1, as any poll of v1.
  const sent = await v1Command(fx);
  assert.equal(sent.status, 202, sent.text);
  const out = await polling;
  assert.deepEqual([out.status, out.json.command.id, out.json.command.kind], [200, sent.json.id, 'prompt']);
});

test('with one id on both stores, written by hand, the unpair of the node of v1 leaves the poll of vl-node-v3 alone', async (t) => {
  const fx = await fixtureFor(t, { pollWaitMs: 5000 });
  t.after(() => fx.broker.flushPendingWaiters());
  const ofV1 = collision(fx);
  const polling = node().poll();
  await waitOnline(fx);
  const done = await request(`${fx.base}/vl-node/v1/unpair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ofV1.token}` },
    body: JSON.stringify({ protocol: 'vl-node/1', nodeId: NODE }),
  });
  assert.deepEqual([done.status, done.text], [204, '']);
  assert.deepEqual(vlStore.listNodes(fx.storePath), [], 'the node of v1 is gone');
  assert.equal(stateOf(fx).online, true, 'the poll of vl-node-v3 is still in wait');
  // With the node of v1 gone, the command of the owner takes the road of
  // vl-node-v3.
  const sent = await command(fx, 'status');
  assert.equal(sent.status, 202, sent.text);
  const out = await polling;
  assert.deepEqual([out.json.command.id, out.json.command.kind], [sent.json.id, 'status']);
});

test('poll and unpair are final on an enrollment of another owner: nothing of it is answered, moved or removed', async (t) => {
  const fx = await fixtureFor(t, { pollWaitMs: 20 });
  const foreign = enrollments.enroll(fx.enrollmentsPath, {
    ownerInstanceId: 'f'.repeat(32), nodeId: NODE, name: NAME, capabilities: CAPABILITIES, acceptToken: TOKEN,
  });
  assert.equal(foreign.ok, true);
  // The credential is the right one: what is not right is the hub.
  const client = node();
  const polled = await client.poll();
  assert.deepEqual([polled.status, polled.json], [404, { error: 'enrollment not found' }]);
  const unpaired = await post(fx, '/vl-node/v3/unpair', unpairBody());
  assert.deepEqual([unpaired.status, unpaired.json], [404, { error: 'enrollment not found' }]);
  // The poll observed nothing: the broker holds no state of that node.
  assert.equal(fx.broker._states.has(NODE), false);
  // With a request to unpair on it, the same: no confirmation is taken from here.
  assert.equal(enrollments.requestUnpair(fx.enrollmentsPath, foreign.enrollmentId), true);
  const again = await client.poll();
  const confirm = await post(fx, '/vl-node/v3/unpair', unpairBody());
  assert.deepEqual([again.status, confirm.status], [404, 404]);
  assert.equal(fx.broker._states.has(NODE), false);
  const kept = enrollments.loadEnrollments(fx.enrollmentsPath).enrollments;
  assert.deepEqual(kept.map((record) => [record.ownerInstanceId, record.generation, record.unpairRequestedAt !== undefined]),
    [['f'.repeat(32), 1, true]]);
});

test('a poll the client leaves releases its wait at once: a command sent right after is not lost', async (t) => {
  // A wait long enough that its end cannot be mistaken for the release.
  const fx = await fixtureFor(t, { pollWaitMs: 5000 });
  t.after(() => fx.broker.flushPendingWaiters());
  enrolled(fx);
  const client = node();
  const leaving = new AbortController();
  const gone = request(`${fx.base}/vl-node/v3/poll`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(client.body()),
    signal: leaving.signal,
  });
  await waitOnline(fx);
  const state = fx.broker._states.get(NODE);
  leaving.abort();
  await assert.rejects(gone);
  // In a moment, not at the end of the five seconds.
  for (let tries = 0; tries < 400 && state.waiter; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(state.waiter, null, 'the wait of a poll that is not there is kept');
  // A command sent right after is not delivered to a poll that is gone.
  const sent = await command(fx, 'status');
  assert.deepEqual([sent.status, sent.json], [409, { error: 'node-offline' }]);
  assert.equal(state.inflight, null);
  // It is for the poll that comes next.
  const { out, id } = await deliver(fx, client);
  assert.deepEqual([out.json.command.id, out.json.command.kind], [id, 'status']);
});

test('the poll takes the events the client sends: a batch of 16 KiB, in a body of its own limit', async (t) => {
  const fx = await fixtureFor(t, { pollWaitMs: 20 });
  enrolled(fx);
  const client = node();
  // The shape of an event of the client (VL egress.rs, `OutgoingEvent`):
  // flat, with its sequence. The ring of the broker counts from one.
  const events = [1, 2, 3, 4].map((seq) => ({ seq, kind: 'text', text: 'ciao' }));
  const taken = await client.poll({ events });
  assert.equal(taken.status, 200, taken.text);
  assert.deepEqual(fx.broker.events(NODE).events.map((event) => [event.seq, event.kind, event.text]),
    [[1, 'text', 'ciao'], [2, 'text', 'ciao'], [3, 'text', 'ciao'], [4, 'text', 'ciao']]);
  // A poll of exactly a size: the text of one event is what grows.
  const sized = (size) => {
    const body = client.body();
    const room = size - JSON.stringify({ ...body, events: [{ seq: 40, kind: 'text', text: '' }] }).length;
    return JSON.stringify({ ...body, events: [{ seq: 40, kind: 'text', text: 'x'.repeat(room) }] });
  };
  assert.equal(POLL_BODY_LIMIT_BYTES, 40 * 1024);
  assert.equal(Buffer.byteLength(sized(POLL_BODY_LIMIT_BYTES)), POLL_BODY_LIMIT_BYTES);
  // Past the limit of the other routes, a batch of 16 KiB with its body, and
  // the limit itself.
  for (const size of [9 * 1024, 16 * 1024 + 1024, POLL_BODY_LIMIT_BYTES]) {
    const out = await post(fx, '/vl-node/v3/poll', sized(size), true);
    assert.equal(out.status, 200, `${size} bytes: ${out.text}`);
  }
  const over = await post(fx, '/vl-node/v3/poll', sized(POLL_BODY_LIMIT_BYTES + 1), true);
  assert.deepEqual([over.status, over.json], [413, { error: 'body too large' }]);
  assert.equal(typeof POLL_WAIT_MS, 'number');
});

test('the poll refuses what is not the request of the client, and is final only on the credential and the enrollment', async (t) => {
  const fx = await fixtureFor(t, { pollWaitMs: 20 });
  enrolled(fx);
  const good = node().body();
  const noEvents = { ...good };
  delete noEvents.events;
  for (const body of [
    { ...good, extra: 1 },
    noEvents,
    { ...good, protocol: 'vl-node/1' },
    { ...good, sessionId: '1'.repeat(31) },
    { ...good, seq: -1 },
    { ...good, seq: 1.5 },
    { ...good, version: 7 },
    { ...good, capabilities: [] },
    { ...good, capabilities: ['reboot'] },
    { ...good, health: null },
    { ...good, health: [] },
    { ...good, ack: { id: COMMAND_ID, status: 'done', result: {} } },
    { ...good, ack: { id: 'no', status: 'ok', result: {} } },
    { ...good, ack: { id: COMMAND_ID, status: 'ok' } },
    { ...good, ack: { id: COMMAND_ID, status: 'ok', result: {}, extra: 1 } },
    { ...good, events: null },
    { ...good, events: {} },
  ]) {
    const out = await post(fx, '/vl-node/v3/poll', body);
    assert.deepEqual([out.status, out.json], [400, { error: 'invalid poll request' }],
      JSON.stringify(body).slice(0, 90));
  }
  // A body that is JSON but not an object is not read at all.
  const bare = await post(fx, '/vl-node/v3/poll', 'poll');
  assert.deepEqual([bare.status, bare.json], [400, { error: 'invalid JSON' }]);
  const wrong = await post(fx, '/vl-node/v3/poll', { ...good, acceptToken: OTHER_TOKEN });
  assert.deepEqual([wrong.status, wrong.json], [401, { error: 'unauthorized' }]);
  const unknown = await post(fx, '/vl-node/v3/poll', { ...good, instanceId: OTHER_NODE });
  assert.deepEqual([unknown.status, unknown.json], [404, { error: 'enrollment not found' }]);
  fx.ownerId = null;
  const down = await post(fx, '/vl-node/v3/poll', good);
  assert.deepEqual([down.status, down.json], [503, { error: 'owner identity unavailable' }]);
  fx.ownerId = OWNER;
  fs.writeFileSync(fx.enrollmentsPath, '{"version":1,"enrollments":[{"nope":1}]}\n', { mode: 0o600 });
  const blind = await post(fx, '/vl-node/v3/poll', good);
  assert.deepEqual([blind.status, blind.json], [503, { error: 'enrollment store unavailable' }]);
  assert.ok(Number(blind.headers.get('x-vl-server-time')) > 0, 'the clock is on every answer of the poll');
});

test('the list of the owner carries the enrollments beside the nodes of v1', async (t) => {
  const fx = await fixtureFor(t);
  enrolled(fx);
  pairV1(fx);
  const entry = async () => {
    const out = await request(`${fx.base}/api/vl-nodes`);
    assert.equal(out.status, 200, out.text);
    return Object.fromEntries(out.json.nodes.map((listed) => [listed.protocol, listed]));
  };
  const listed = await entry();
  assert.deepEqual(Object.keys(listed).sort(), ['vl-node-v3', 'vl-node/1']);
  assert.deepEqual([listed['vl-node/1'].id, listed['vl-node/1'].nodeId],
    [`${OWNER}:VL-${OTHER_NODE}`, OTHER_NODE]);
  const v3 = listed['vl-node-v3'];
  assert.deepEqual(
    [v3.id, v3.nodeId, v3.label, v3.cell, v3.canReceive, v3.online, v3.canManage, v3.capabilities, v3.generation, v3.unpairRequested],
    [`${OWNER}:VL-${NODE}`, NODE, NAME, `VL-${NODE.slice(0, 8)}`, false, false, false, CAPABILITIES, 1, false],
  );
  assert.equal(v3.enrollmentId, ENROLLMENT_ID);
  // While a poll waits, the node is online and can be managed.
  const polling = node().poll();
  await waitOnline(fx);
  const seen = (await entry())['vl-node-v3'];
  assert.deepEqual([seen.online, seen.canManage, seen.version, seen.health.state],
    [true, true, '0.1.0', 'running']);
  await polling;
  assert.equal((await revoke(fx)).status, 202);
  assert.equal((await entry())['vl-node-v3'].unpairRequested, true);
  // A store that cannot be read does not take the list of v1 away: it is said.
  fs.writeFileSync(fx.enrollmentsPath, 'not json', { mode: 0o600 });
  const blind = await request(`${fx.base}/api/vl-nodes`);
  assert.deepEqual([blind.status, blind.json.enrollmentsUnavailable, blind.json.nodes.map((one) => one.protocol)],
    [200, true, ['vl-node/1']]);
});

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const {
  createBroker,
  sanitizeAck,
  PROTOCOL,
  MAX_ACK_RESULT_BYTES,
} = require('../lib/vl-nodes/broker.js');
const { publicRoutes } = require('../lib/vl-nodes/routes.js');
const store = require('../lib/vl-nodes/store.js');

const NODE_ID = 'a'.repeat(32);
const SESSION_ID = '1'.repeat(32);
const OWNER_ID = 'f'.repeat(32);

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

async function mountPublicRoutes(t, broker, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-ack-trunc-'));
  const storePath = path.join(dir, 'vl-nodes.json');
  const invite = store.createInvite(storePath, { label: 'N900' });
  const paired = store.pairNode(storePath, { invite: invite.invite, nodeId: NODE_ID, label: 'N900' });
  assert.equal(paired.ok, true);

  const app = express();
  app.use('/vl-node/v1', publicRoutes({ storePath, broker, ownerId: () => OWNER_ID, ...options }));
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
  };
}

test('sanitizeAck replaces a 20 KB oversized result with a closed truncated marker without throwing', () => {
  assert.equal(MAX_ACK_RESULT_BYTES, 16_384);
  const ackId = 'b'.repeat(32);
  const bigResult = { output: 'x'.repeat(20_000) };
  const expectedBytes = Buffer.byteLength(JSON.stringify(bigResult), 'utf8');
  assert.ok(expectedBytes > MAX_ACK_RESULT_BYTES);

  const clean = sanitizeAck({ id: ackId, status: 'ok', result: bigResult });
  assert.deepEqual(clean, {
    id: ackId,
    status: 'ok',
    result: { truncated: true, bytes: expectedBytes },
  });

  // Multibyte UTF-8 exceeding 16384 bytes despite < 16384 UTF-16 code units.
  const utf8Result = { output: 'é'.repeat(8_200) };
  const utf8Bytes = Buffer.byteLength(JSON.stringify(utf8Result), 'utf8');
  assert.ok(JSON.stringify(utf8Result).length < MAX_ACK_RESULT_BYTES);
  assert.ok(utf8Bytes > MAX_ACK_RESULT_BYTES);
  assert.deepEqual(sanitizeAck({ id: ackId, status: 'error', result: utf8Result }), {
    id: ackId,
    status: 'error',
    result: { truncated: true, bytes: utf8Bytes },
  });

  // Unserializable JS object (circular reference) never throws.
  const circular = {};
  circular.self = circular;
  assert.deepEqual(sanitizeAck({ id: ackId, status: 'ok', result: circular }), {
    id: ackId,
    status: 'ok',
    result: { truncated: true, bytes: 0 },
  });
});

test('sanitizeAck preserves results within the 16384-byte cap and respects the exact boundary', () => {
  const ackId = 'c'.repeat(32);
  const small = { state: 'running', lines: ['ok', 'ready'] };
  assert.deepEqual(sanitizeAck({ id: ackId, status: 'ok', result: small }), {
    id: ackId,
    status: 'ok',
    result: small,
  });

  const overhead = Buffer.byteLength('{"d":""}', 'utf8');
  const atLimit = { d: 'a'.repeat(MAX_ACK_RESULT_BYTES - overhead) };
  assert.equal(Buffer.byteLength(JSON.stringify(atLimit), 'utf8'), MAX_ACK_RESULT_BYTES);
  assert.deepEqual(sanitizeAck({ id: ackId, status: 'ok', result: atLimit }), {
    id: ackId,
    status: 'ok',
    result: atLimit,
  });

  const overByOne = { d: 'a'.repeat(MAX_ACK_RESULT_BYTES - overhead + 1) };
  assert.equal(Buffer.byteLength(JSON.stringify(overByOne), 'utf8'), MAX_ACK_RESULT_BYTES + 1);
  assert.deepEqual(sanitizeAck({ id: ackId, status: 'ok', result: overByOne }), {
    id: ackId,
    status: 'ok',
    result: { truncated: true, bytes: MAX_ACK_RESULT_BYTES + 1 },
  });

  // Missing or non-object result keeps the legacy shape without result key.
  assert.deepEqual(sanitizeAck({ id: ackId, status: 'ok' }), { id: ackId, status: 'ok' });
  assert.deepEqual(sanitizeAck({ id: ackId, status: 'rejected', result: ['bad'] }), {
    id: ackId,
    status: 'rejected',
  });
});

test('POST /poll handles a 20 KB ACK within the 24 KB body cap without throwing and stores the truncated marker', async (t) => {
  const broker = createBroker({ randomBytes: (n) => Buffer.alloc(n, 7) });
  const { base, token, node } = await mountPublicRoutes(t, broker);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const poll1 = fetch(`${base}/vl-node/v1/poll`, {
    method: 'POST',
    headers: { ...headers, 'x-vl-wait-ms': '5000' },
    body: JSON.stringify(heartbeat(0)),
  });

  // Wait until poll1 registers its live waiter before dispatching.
  const deadline = Date.now() + 2000;
  while (!broker.list([node])[0].online && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const submitted = broker.dispatch(NODE_ID, { kind: 'logs', args: { limit: 50 } });
  assert.equal(submitted.ok, true);

  const res1 = await poll1;
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.command.id, submitted.id);

  const bigResult = { logs: 'z'.repeat(20_000) };
  const expectedBytes = Buffer.byteLength(JSON.stringify(bigResult), 'utf8');
  const res2 = await fetch(`${base}/vl-node/v1/poll`, {
    method: 'POST',
    headers: { ...headers, 'x-vl-wait-ms': '5000' },
    body: JSON.stringify(heartbeat(1, { ack: { id: submitted.id, status: 'ok', result: bigResult } })),
  });
  assert.equal(res2.status, 204);

  const listed = broker.list([node])[0];
  assert.equal(listed.inflight, null);
  assert.equal(listed.lastAck.id, submitted.id);
  assert.equal(listed.lastAck.status, 'ok');
  assert.deepEqual(listed.lastAck.result, { truncated: true, bytes: expectedBytes });
});

test('POST /poll catches broker.poll rejections, answers 500 with closed code and emits no unhandledRejection', async (t) => {
  let mode = 'reject';
  const stubBroker = {
    poll() {
      if (mode === 'throw') throw new Error('sync-secret /home/private/secret');
      return Promise.reject(new Error('async-secret /home/private/secret'));
    },
    forget() {},
  };
  // The route logs each failure: kept off stderr here, read in
  // vl-nodes-orphan-ack.test.js.
  const { base, token } = await mountPublicRoutes(t, stubBroker, { logError: () => {} });
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  for (const currentMode of ['reject', 'throw']) {
    mode = currentMode;
    const res = await fetch(`${base}/vl-node/v1/poll`, {
      method: 'POST',
      headers,
      body: JSON.stringify(heartbeat(0)),
    });
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { error: 'poll-failed' });
    assert.doesNotMatch(text, /secret|\/home\/|Error|\bat\s+\w/);
  }

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(unhandled.length, 0, 'poll route must never leak an unhandledRejection');
});

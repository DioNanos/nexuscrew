'use strict';

// The derivations of a VL node's v3 enrollment: pure functions, no file.
// The enrollment id has to be the one the node computes for itself (VL
// crates/vl-node/src/poll.rs, `enrollment_id`): the broker looks an id up on
// every poll, and a 404 there makes the node unpair itself. The vector below
// is the client's own, so a derivation that drifts from it fails here, before
// it reaches a node.

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const enrollment = require('../lib/vl-nodes/enrollment.js');

const NODE_ID = 'b'.repeat(32);
const TOKEN = 'ab'.repeat(32);
// VL crates/vl-node/src/poll.rs:378-398, `enrollment_id_matches_the_nexuscrew_helper`.
const CLIENT_VECTOR = '6ccc071779a7f0d24918b280359bc0fdf24185f67c9f2b113e129a42df423676';

// The derivation as the client documents it, written here a second time:
// SHA256("nexuscrew-vl-enrollment-v1" NUL nodeId NUL SHA256(utf8(token))), the
// inner digest as 32 raw bytes.
function documented(nodeId, token) {
  const tokenHash = crypto.createHash('sha256').update(token, 'utf8').digest();
  return crypto.createHash('sha256')
    .update('nexuscrew-vl-enrollment-v1', 'utf8').update(Buffer.from([0]))
    .update(nodeId, 'utf8').update(Buffer.from([0]))
    .update(tokenHash)
    .digest('hex');
}

const sha256Hex = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

test('enrollmentIdOf gives the id the VL client computes', () => {
  assert.equal(enrollment.enrollmentIdOf(NODE_ID, TOKEN), CLIENT_VECTOR);
});

test('enrollmentIdOf follows the documented derivation on other inputs', () => {
  const cases = [
    ['0123456789abcdef'.repeat(2), 'cd'.repeat(32)],
    ['f'.repeat(32), '00'.repeat(32)],
    ['c'.repeat(32), TOKEN],
    [NODE_ID, '0f'.repeat(32)],
  ];
  for (const [nodeId, token] of cases) {
    assert.equal(enrollment.enrollmentIdOf(nodeId, token), documented(nodeId, token), `${nodeId}:${token}`);
  }
});

test('enrollmentIdOf changes with the node and with the token', () => {
  const base = enrollment.enrollmentIdOf(NODE_ID, TOKEN);
  assert.notEqual(base, enrollment.enrollmentIdOf('c'.repeat(32), TOKEN));
  assert.notEqual(base, enrollment.enrollmentIdOf(NODE_ID, 'cd'.repeat(32)));
});

test('enrollmentIdOf refuses a node id or a token outside the contract shape', () => {
  const id = (nodeId, token) => enrollment.enrollmentIdOf(nodeId, token);
  for (const token of ['ab', 'AB'.repeat(32), 'ab'.repeat(31), 'a'.repeat(63),
    'gg'.repeat(32), `${TOKEN}\n`, ` ${TOKEN}`, '', null, undefined, 1234]) {
    assert.equal(id(NODE_ID, token), null, `token ${String(token)}`);
  }
  for (const nodeId of ['B'.repeat(32), 'b'.repeat(31), 'b'.repeat(33), 'gb'.repeat(16),
    `${NODE_ID} `, '', null, undefined, 1234]) {
    assert.equal(id(nodeId, TOKEN), null, `node ${String(nodeId)}`);
  }
});

test('acceptTokenHashOf is the sha256 of the token text, for a contract token only', () => {
  assert.equal(enrollment.acceptTokenHashOf(TOKEN), sha256Hex(TOKEN));
  assert.equal(enrollment.acceptTokenHashOf('cd'.repeat(32)), sha256Hex('cd'.repeat(32)));
  for (const token of ['AB'.repeat(32), 'ab', '', null, undefined]) {
    assert.equal(enrollment.acceptTokenHashOf(token), null, `token ${String(token)}`);
  }
});

test('validName takes lowercase letters, digits and hyphens, up to 32', () => {
  for (const name of ['n900', 'dwn', 'a', 'x'.repeat(32), 'pixel-9-pro']) {
    assert.equal(enrollment.validName(name), true, `name ${name}`);
  }
  for (const name of ['', 'x'.repeat(33), 'N900', 'n_900', 'n 900', 'n.900', 'nè', ' n900',
    null, undefined, 42]) {
    assert.equal(enrollment.validName(name), false, `name ${String(name)}`);
  }
});

test('validCapabilities takes a non-empty subset of the three, without duplicates', () => {
  for (const list of [['status'], ['health'], ['version'], ['version', 'status'],
    ['status', 'health', 'version']]) {
    assert.equal(enrollment.validCapabilities(list), true, `capabilities ${list}`);
  }
  for (const list of [[], ['status', 'status'], ['reboot'], ['STATUS'], ['status', ''],
    [null], 'status', null, undefined]) {
    assert.equal(enrollment.validCapabilities(list), false, `capabilities ${String(list)}`);
  }
});

'use strict';

// The public enrollment routes for vl-node-v3 cover
// identity, join, resume, and the pairing link they use. What
// must hold, and the test that holds it:
//   - the proof is the one the client verifies, for the invite of the v3
//     link, and it consumes nothing (identity answers the proof...);
//   - a join that succeeds burns the invite once and keeps the token only as
//     its hash; a join that cannot succeed burns nothing (join enrolls...,
//     a node that is already enrolled...);
//   - the codes are the ones the client tells apart, on the bodies the client
//     writes (every test with "refuses" or "final" in its name);
//   - a store that cannot be read is a 503, never a code the node reads as
//     final: the enrollments, and the archive of the invites (a store that
//     cannot be read..., an archive of the invites...), while the pairing of
//     the peers keeps reading that archive as empty (the pairing of the
//     peers...);
//   - an id belongs to one protocol on a hub: a node of v1 is not enrolled
//     here, and the refusal burns nothing (join is final on a node id...,
//     join says when the nodes of v1...);
//   - an enrollment of another owner is nobody's here (resume is final on an
//     enrollment that has another owner);
//   - the v3 link is emitted only on an explicit, valid endpoint, and what is
//     not possible is refused before the invite is written (createInvite...).

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const peering = require('../lib/nodes/peering.js');
const enrollment = require('../lib/vl-nodes/enrollment.js');
const enrollments = require('../lib/vl-nodes/enrollments.js');
const vlStore = require('../lib/vl-nodes/store.js');
const { vlNodeV3Routes, BODY_LIMIT } = require('../lib/vl-nodes/v3-routes.js');

// The vectors of the tests of the client: the owner, the other owner and the
// name of its Share-v3 link (VL pairing.rs, `v3_payload`; testutil.rs,
// `identity_wrong_owner`), the node and the token of its vector (VL poll.rs,
// `enrollment_id`). The bodies are the ones the client writes (VL enroll.rs,
// `IdentityRequest`, `JoinRequest`, `ResumeRequest`).
const OWNER = 'a'.repeat(32);
const OTHER_OWNER = 'f'.repeat(32);
const NODE = 'b'.repeat(32);
const OTHER_NODE = 'c'.repeat(32);
const TOKEN = 'ab'.repeat(32);
const OTHER_TOKEN = 'cd'.repeat(32);
const NAME = 'n900';
const CAPABILITIES = ['status', 'health', 'version'];
// 24 bytes in base64url: the challenge of the client (VL enroll.rs, `new_challenge`).
const CHALLENGE = Buffer.from(Array.from({ length: 24 }, (_, i) => i + 1)).toString('base64url');
const ENDPOINT = 'https://hub.example.test';
const BODY_BYTES = 8 * 1024;

const sha256Hex = (part) => crypto.createHash('sha256').update(part).digest('hex');

// The capability id and the check of the proof, as the client computes them
// (VL enroll.rs, `capability_id` and `proof_matches`).
const capabilityIdOf = (invite) => sha256Hex(Buffer.from(sha256Hex(Buffer.from(invite, 'utf8')), 'hex'));
const inviteKey = (invite) => Buffer.from(sha256Hex(Buffer.from(invite, 'utf8')), 'hex');
function proofMatches(invite, challenge, proof) {
  const expected = crypto.createHmac('sha256', inviteKey(invite)).update(challenge, 'utf8').digest();
  const given = Buffer.from(proof, 'base64url');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// A pairing link read as the client reads a Share-v3 (VL pairing.rs, `parse_share_v3`).
function shareOf(pairingUrl) {
  const fragment = new URL(pairingUrl).hash.replace(/^#/, '');
  return JSON.parse(Buffer.from(fragment.replace(/^pair=/, ''), 'base64url').toString('utf8'));
}

const identityBody = (invite, expectedInstanceId = OWNER) => ({
  capabilityId: capabilityIdOf(invite), challenge: CHALLENGE, expectedInstanceId,
});
const joinBody = (invite, patch = {}) => ({
  invite,
  instanceId: NODE,
  acceptToken: TOKEN,
  name: NAME,
  kind: 'vl',
  protocol: 'vl-node-v3',
  transport: 'outbound-constrained',
  capabilities: CAPABILITIES,
  ...patch,
});
const resumeBody = (patch = {}) => ({ instanceId: NODE, acceptToken: TOKEN, ...patch });

async function fixture(t, { owner = OWNER } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-vl-v3-'));
  const fx = {
    dir,
    storePath: path.join(dir, 'vl-nodes.json'),
    invitesPath: path.join(dir, 'invites.json'),
    pendingPath: path.join(dir, 'pairing-pending.json'),
    lines: [],
    ownerId: owner,
  };
  fx.enrollmentsPath = enrollments.pathBeside(fx.storePath);
  const app = express();
  app.use('/vl-node/v3', vlNodeV3Routes({
    storePath: fx.storePath,
    invitesPath: fx.invitesPath,
    pendingPairingsPath: fx.pendingPath,
    ownerId: () => fx.ownerId,
    logError: (line) => fx.lines.push(line),
  }));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  fx.base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return fx;
}

// An invite as the settings make it, with its two links: the one of the
// NexusCrew peers and the one a VL node reads.
function inviteWithLinks(fx, overrides = {}) {
  const made = peering.createInvite({
    invitesPath: fx.invitesPath,
    instanceId: OWNER,
    port: 41000,
    linkPort: 41821,
    label: 'N900',
    ssh: 'user@relay.example',
    publicBaseUrl: ENDPOINT,
    ...overrides,
  });
  return { ...made, share: shareOf(made.v3.pairingUrl) };
}

// The node enrolled through the route, as the client does: identity, then join.
async function enrollNode(fx) {
  const { share } = inviteWithLinks(fx);
  const proven = await post(fx, '/identity', identityBody(share.invite));
  assert.equal(proven.status, 200);
  const joined = await post(fx, '/join', joinBody(share.invite));
  assert.equal(joined.status, 201);
  return share.invite;
}

// A POST to the routes as the client sends it. `raw` when the body is already text.
async function post(fx, route, body, raw = false) {
  const response = await fetch(`${fx.base}/vl-node/v3${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    text,
    json: text ? JSON.parse(text) : null,
  };
}

const hasInvite = (fx, invite) => peering.hasInvite({ invitesPath: fx.invitesPath, invite });
const STORE_DOWN = [503, { error: 'enrollment store unavailable' }];

test('identity answers the proof the client verifies for the invite of a v3 link', async (t) => {
  const fx = await fixture(t);
  const made = inviteWithLinks(fx);
  const out = await post(fx, '/identity', identityBody(made.share.invite));
  assert.equal(out.status, 200);
  assert.deepEqual(Object.keys(out.json).sort(), ['instanceId', 'ok', 'proof']);
  assert.equal(out.json.ok, true);
  assert.equal(out.json.instanceId, OWNER);
  assert.ok(proofMatches(made.share.invite, CHALLENGE, out.json.proof),
    'base64url(HMAC-SHA256(SHA256(invite), challenge))');
  // The proof consumes nothing, and the invite is the one of the link of the
  // NexusCrew peers.
  assert.equal(hasInvite(fx, made.share.invite), true);
  assert.equal(shareOf(made.pairingUrl).invite, made.share.invite);
});

test('identity is final on an unknown capability and on the owner of another link', async (t) => {
  const fx = await fixture(t);
  const { share } = inviteWithLinks(fx);
  const unknown = await post(fx, '/identity', identityBody('i'.repeat(43)));
  assert.deepEqual([unknown.status, unknown.json], [404, { error: 'capability not found' }]);
  const elsewhere = await post(fx, '/identity', identityBody(share.invite, OTHER_OWNER));
  assert.deepEqual([elsewhere.status, elsewhere.json], [404, { error: 'owner identity mismatch' }]);
  assert.equal(hasInvite(fx, share.invite), true);
});

test('identity refuses a request that is not the one of the client', async (t) => {
  const fx = await fixture(t);
  const { share } = inviteWithLinks(fx);
  const good = identityBody(share.invite);
  const off = [
    { ...good, extra: 1 },
    { capabilityId: good.capabilityId, challenge: good.challenge },
    { ...good, capabilityId: good.capabilityId.toUpperCase() },
    { ...good, capabilityId: good.capabilityId.slice(1) },
    { ...good, challenge: CHALLENGE.slice(0, 15) },
    { ...good, challenge: `${CHALLENGE}!` },
    { ...good, expectedInstanceId: OWNER.toUpperCase() },
    { ...good, expectedInstanceId: 12 },
    [good.capabilityId, CHALLENGE, OWNER],
  ];
  for (const body of off) {
    const out = await post(fx, '/identity', body);
    assert.deepEqual([out.status, out.json], [400, { error: 'invalid identity proof request' }],
      JSON.stringify(body).slice(0, 90));
  }
  // A body that is JSON but not an object is not read at all.
  const bare = await post(fx, '/identity', 'identity');
  assert.deepEqual([bare.status, bare.json], [400, { error: 'invalid JSON' }]);
  // Not the content type the route reads: the body is not even looked at.
  const plain = await fetch(`${fx.base}/vl-node/v3/identity`, {
    method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(good),
  });
  assert.equal(plain.status, 400);
  assert.equal(hasInvite(fx, share.invite), true);
});

test('identity says when the hub has no identity the node can read', async (t) => {
  const fx = await fixture(t, { owner: null });
  const { share } = inviteWithLinks(fx);
  const none = await post(fx, '/identity', identityBody(share.invite));
  assert.deepEqual([none.status, none.json], [503, { error: 'owner identity unavailable' }]);
  // An id that is not the 32 lowercase hex the client reads is no identity here.
  fx.ownerId = '1'.repeat(40);
  const odd = await post(fx, '/identity', identityBody(share.invite));
  assert.deepEqual([odd.status, odd.json], [503, { error: 'owner identity unavailable' }]);
  fx.ownerId = OWNER;
  const back = await post(fx, '/identity', identityBody(share.invite));
  assert.equal(back.status, 200);
});

test('join enrolls with the body of the client and burns the invite once', async (t) => {
  const fx = await fixture(t);
  const { share } = inviteWithLinks(fx);
  const out = await post(fx, '/join', joinBody(share.invite));
  assert.equal(out.status, 201);
  assert.deepEqual(out.json, {
    paired: true,
    ownerInstanceId: OWNER,
    nodeId: NODE,
    kind: 'vl',
    protocol: 'vl-node-v3',
    transport: 'outbound-constrained',
    capabilities: CAPABILITIES,
  });
  const text = fs.readFileSync(fx.enrollmentsPath, 'utf8');
  const [record] = JSON.parse(text).enrollments;
  assert.equal(record.enrollmentId, enrollment.enrollmentIdOf(NODE, TOKEN), 'the id the node computes for itself');
  assert.equal(record.tokenHash, enrollment.acceptTokenHashOf(TOKEN));
  assert.equal(record.name, NAME);
  assert.equal(record.generation, 1);
  assert.equal(text.includes(TOKEN), false, 'the token is on disk only as its hash');
  assert.equal(text.includes(share.invite), false, 'the invite is never written here');
  assert.equal(fs.existsSync(fx.storePath), false, 'vl-nodes.json is not touched');
  // Spent: the same invite serves no second node, and this node is told to resume.
  const second = await post(fx, '/join', joinBody(share.invite, { instanceId: OTHER_NODE }));
  assert.deepEqual([second.status, second.json], [410, { error: 'invite consumed or unavailable' }]);
  const again = await post(fx, '/join', joinBody(share.invite));
  assert.deepEqual([again.status, again.json], [409, { error: 'authenticated resume required' }]);
  assert.equal(enrollments.listEnrollments(fx.enrollmentsPath).length, 1);
});

test('a node that is already enrolled is sent to the resume, and no invite is burnt for it', async (t) => {
  const fx = await fixture(t);
  await enrollNode(fx);
  const fresh = inviteWithLinks(fx).share.invite;
  const same = await post(fx, '/join', joinBody(fresh));
  assert.deepEqual([same.status, same.json], [409, { error: 'authenticated resume required' }]);
  assert.equal(hasInvite(fx, fresh), true);
  const other = await post(fx, '/join', joinBody(fresh, { acceptToken: OTHER_TOKEN }));
  assert.deepEqual([other.status, other.json], [409, { error: 'enrollment conflict' }]);
  assert.equal(hasInvite(fx, fresh), true);
  assert.equal(enrollments.listEnrollments(fx.enrollmentsPath)[0].enrollmentId,
    enrollment.enrollmentIdOf(NODE, TOKEN), 'nothing was replaced');
  // The invite refused to both is good for a node that can enroll.
  const third = await post(fx, '/join', joinBody(fresh, { instanceId: OTHER_NODE }));
  assert.equal(third.status, 201);
});

test('join is final on a node id that is a node of v1: one id, one protocol, and nothing is burnt', async (t) => {
  const fx = await fixture(t);
  // A node of v1 on this hub, with the id the node of v3 would take.
  const ofV1 = vlStore.pairNode(fx.storePath, {
    invite: vlStore.createInvite(fx.storePath).invite, nodeId: NODE, label: 'peer',
  });
  assert.equal(ofV1.ok, true);
  const { share } = inviteWithLinks(fx);
  // The id is told to the holder of a live invite only: without one the
  // answer is the one of an invite that is not there.
  const noInvite = await post(fx, '/join', joinBody('i'.repeat(43)));
  assert.deepEqual([noInvite.status, noInvite.json], [410, { error: 'invite consumed or unavailable' }]);
  // 400 is final on the client (VL enroll.rs, `classify_status`), which then
  // asks for a new link: a 409 would be retried without end.
  const refused = await post(fx, '/join', joinBody(share.invite));
  assert.deepEqual([refused.status, refused.json], [400, { error: 'node id already paired as vl-node/1' }]);
  assert.equal(fs.existsSync(fx.enrollmentsPath), false, 'no enrollment was written');
  assert.equal(hasInvite(fx, share.invite), true, 'the invite is not spent');
  assert.equal(vlStore.listNodes(fx.storePath).length, 1, 'the node of v1 stays');
  assert.deepEqual(fx.lines, [], 'a refusal is not a failure of the hub');
  // The owner removes the node of v1: the same link enrolls, nothing of it
  // was lost.
  assert.equal(vlStore.removeNode(fx.storePath, NODE), true);
  const joined = await post(fx, '/join', joinBody(share.invite));
  assert.equal(joined.status, 201, joined.text);
  assert.deepEqual(enrollments.listEnrollments(fx.enrollmentsPath).map((record) => record.nodeId), [NODE]);
});

test('join says when the nodes of v1 cannot be read: 503, and the invite stays', async (t) => {
  const fx = await fixture(t);
  const { share } = inviteWithLinks(fx);
  // A store of v1 that is not safe to read (store.js, `assertSafeFile`): the
  // id cannot be told, and the node is not told a final code for it.
  fs.writeFileSync(fx.storePath, '{"version":1,"nodes":[]}\n', { mode: 0o600 });
  fs.chmodSync(fx.storePath, 0o644);
  const out = await post(fx, '/join', joinBody(share.invite));
  assert.deepEqual([out.status, out.json], [503, { error: 'node store unavailable' }]);
  assert.equal(hasInvite(fx, share.invite), true, 'nothing was burnt');
  assert.equal(fs.existsSync(fx.enrollmentsPath), false);
  assert.equal(fx.lines.length, 1);
  assert.match(fx.lines[0], /^\[nexuscrew\] vl-node\/v3 join failed node=[a-f0-9]{32} error=\w+$/);
  assert.equal(fx.lines[0].includes(fx.dir), false);
});

test('join refuses a request that is not the one of the client', async (t) => {
  const fx = await fixture(t);
  const { share } = inviteWithLinks(fx);
  const good = joinBody(share.invite);
  const off = [
    { ...good, extra: 1 },
    { ...good, invite: undefined },
    { ...good, kind: 'peer' },
    { ...good, protocol: 'vl-node/1' },
    { ...good, transport: 'reverse' },
    { ...good, instanceId: 'B'.repeat(32) },
    { ...good, acceptToken: TOKEN.toUpperCase() },
    { ...good, acceptToken: 'ab'.repeat(31) },
    { ...good, name: '' },
    { ...good, name: 'N900' },
    { ...good, name: 'n900.phone' },
    { ...good, name: 'n'.repeat(33) },
    { ...good, capabilities: [] },
    { ...good, capabilities: ['status', 'status'] },
    { ...good, capabilities: ['status', 'reboot'] },
    { ...good, capabilities: ['status', 'health', 'version', 'status'].slice(0, 3).concat(['version']) },
    { ...good, capabilities: 'status' },
    { ...good, invite: 43 },
  ];
  for (const body of off) {
    const out = await post(fx, '/join', body);
    assert.deepEqual([out.status, out.json], [400, { error: 'invalid constrained join request' }],
      JSON.stringify(body).slice(0, 120));
  }
  assert.equal(hasInvite(fx, share.invite), true, 'nothing refused burnt the invite');
  assert.equal(fs.existsSync(fx.enrollmentsPath), false);
  // The edges of the rules: a name of 32 characters and a subset of two.
  const edge = await post(fx, '/join',
    joinBody(share.invite, { name: 'n'.repeat(32), capabilities: ['status', 'version'] }));
  assert.equal(edge.status, 201);
  assert.deepEqual(edge.json.capabilities, ['status', 'version']);
});

test('join is final on an invite that is spent, expired or unknown, and writes nothing', async (t) => {
  const fx = await fixture(t);
  const spent = inviteWithLinks(fx).share.invite;
  // Spent by the pairing between NexusCrew nodes.
  assert.equal(peering.consumeInvite({ invitesPath: fx.invitesPath, invite: spent }), true);
  const expired = inviteWithLinks(fx, { now: Date.now() - 11 * 60 * 1000 }).share.invite;
  for (const invite of [spent, expired, 'i'.repeat(43)]) {
    const out = await post(fx, '/join', joinBody(invite));
    assert.deepEqual([out.status, out.json], [410, { error: 'invite consumed or unavailable' }]);
  }
  assert.equal(fs.existsSync(fx.enrollmentsPath), false);
});

test('join and resume say when the hub has no identity the node can read, and a node that names the hub is refused', async (t) => {
  const fx = await fixture(t, { owner: null });
  const { share } = inviteWithLinks(fx);
  const join = await post(fx, '/join', joinBody(share.invite));
  assert.deepEqual([join.status, join.json], [503, { error: 'owner identity unavailable' }]);
  const resume = await post(fx, '/resume', resumeBody());
  assert.deepEqual([resume.status, resume.json], [503, { error: 'owner identity unavailable' }]);
  assert.equal(hasInvite(fx, share.invite), true);
  fx.ownerId = OWNER;
  const itself = await post(fx, '/join', joinBody(share.invite, { instanceId: OWNER }));
  assert.deepEqual([itself.status, itself.json], [400, { error: 'invalid constrained join request' }]);
  assert.equal(hasInvite(fx, share.invite), true);
});

test('resume answers the enrolled node, with the request to unpair when there is one', async (t) => {
  const fx = await fixture(t);
  await enrollNode(fx);
  const first = await post(fx, '/resume', resumeBody());
  assert.deepEqual([first.status, first.json], [200, {
    paired: true,
    ownerInstanceId: OWNER,
    nodeId: NODE,
    kind: 'vl',
    protocol: 'vl-node-v3',
    transport: 'outbound-constrained',
    capabilities: CAPABILITIES,
    unpairRequested: false,
  }]);
  assert.equal(enrollments.requestUnpair(fx.enrollmentsPath, enrollment.enrollmentIdOf(NODE, TOKEN)), true);
  const asked = await post(fx, '/resume', resumeBody());
  assert.equal(asked.status, 200);
  assert.equal(asked.json.unpairRequested, true);
  assert.equal(first.json.nodeId, asked.json.nodeId);
});

test('resume is final on a token that does not match and on a node that is not enrolled, and uncertain on shape', async (t) => {
  const fx = await fixture(t);
  await enrollNode(fx);
  const wrong = await post(fx, '/resume', resumeBody({ acceptToken: OTHER_TOKEN }));
  assert.deepEqual([wrong.status, wrong.json], [401, { error: 'unauthorized' }]);
  const unknown = await post(fx, '/resume', resumeBody({ instanceId: OTHER_NODE }));
  assert.deepEqual([unknown.status, unknown.json], [404, { error: 'enrollment not found' }]);
  for (const body of [
    { ...resumeBody(), extra: 1 },
    { acceptToken: TOKEN },
    resumeBody({ acceptToken: 'ab'.repeat(31) }),
    resumeBody({ instanceId: 'B'.repeat(32) }),
    resumeBody({ acceptToken: 7 }),
  ]) {
    const out = await post(fx, '/resume', body);
    assert.deepEqual([out.status, out.json], [400, { error: 'invalid constrained resume request' }],
      JSON.stringify(body).slice(0, 90));
  }
  const bare = await post(fx, '/resume', 'resume');
  assert.deepEqual([bare.status, bare.json], [400, { error: 'invalid JSON' }]);
  assert.equal(enrollments.listEnrollments(fx.enrollmentsPath).length, 1, 'nothing of this touched the enrollment');
});

test('resume is final on an enrollment that has another owner: this hub is not the one of that node', async (t) => {
  const fx = await fixture(t);
  const made = enrollments.enroll(fx.enrollmentsPath, {
    ownerInstanceId: OTHER_OWNER, nodeId: NODE, name: NAME, capabilities: CAPABILITIES, acceptToken: TOKEN,
  });
  assert.equal(made.ok, true);
  // The credential is the right one: what is not right is the hub.
  const out = await post(fx, '/resume', resumeBody());
  assert.deepEqual([out.status, out.json], [404, { error: 'enrollment not found' }]);
  // With a request to unpair on it, the same.
  assert.equal(enrollments.requestUnpair(fx.enrollmentsPath, made.enrollmentId), true);
  const asked = await post(fx, '/resume', resumeBody());
  assert.deepEqual([asked.status, asked.json], [404, { error: 'enrollment not found' }]);
  // Nothing of the node is answered from here.
  assert.deepEqual(enrollments.loadEnrollments(fx.enrollmentsPath).enrollments.map((record) => record.ownerInstanceId),
    [OTHER_OWNER]);
});

test('a store that cannot be read answers 503, never a code the node reads as final', async (t) => {
  const fx = await fixture(t);
  const { share } = inviteWithLinks(fx);
  const cases = [
    ['{"version":1,"enrollments":[{"nope":1}]}\n', 0o600],
    ['not json', 0o600],
    ['{"version":2,"enrollments":[]}\n', 0o600],
    ['{"version":1,"enrollments":[]}\n', 0o644],
  ];
  for (const [content, mode] of cases) {
    fs.writeFileSync(fx.enrollmentsPath, content, { mode: 0o600 });
    fs.chmodSync(fx.enrollmentsPath, mode);
    const resume = await post(fx, '/resume', resumeBody());
    assert.deepEqual([resume.status, resume.json], STORE_DOWN, content.slice(0, 40));
    const join = await post(fx, '/join', joinBody(share.invite));
    assert.deepEqual([join.status, join.json], STORE_DOWN, content.slice(0, 40));
  }
  assert.equal(hasInvite(fx, share.invite), true, 'a join that cannot read the store burns nothing');
  // One line for each failure: the route, the node, the class of the error.
  assert.equal(fx.lines.length, cases.length * 2);
  for (const line of fx.lines) {
    assert.match(line, /^\[nexuscrew\] vl-node\/v3 (resume|join) failed node=[a-f0-9]{32} error=\w+$/);
    assert.equal(line.includes(fx.dir), false);
    assert.equal(/enrollment store|unsafe|invalid/.test(line), false);
  }
  // The identity does not read the store.
  const identity = await post(fx, '/identity', identityBody(share.invite));
  assert.equal(identity.status, 200);
});

const INVITES_DOWN = [503, { error: 'invite store unavailable' }];

test('an archive of the invites that cannot be read is a 503 on the identity and on the join, never a final code', async (t) => {
  const fx = await fixture(t);
  const { share } = inviteWithLinks(fx);
  const identity = identityBody(share.invite);
  const whole = fs.readFileSync(fx.invitesPath, 'utf8');
  let failures = 0;
  const down = async (what) => {
    const proven = await post(fx, '/identity', identity);
    const joined = await post(fx, '/join', joinBody(share.invite));
    assert.deepEqual([proven.status, proven.json], INVITES_DOWN, what);
    assert.deepEqual([joined.status, joined.json], INVITES_DOWN, what);
    failures += 2;
  };
  // Content that is not the archive: not JSON, and JSON that is not a list of rows.
  for (const content of ['not json', '{"rows":[]}']) {
    fs.writeFileSync(fx.invitesPath, content, { mode: 0o600 });
    await down(JSON.stringify(content));
  }
  // A directory where the archive should be.
  fs.rmSync(fx.invitesPath);
  fs.mkdirSync(fx.invitesPath);
  await down('a directory');
  fs.rmdirSync(fx.invitesPath);
  // The archive of the pending pairings, which the identity reads with the invites.
  fs.writeFileSync(fx.invitesPath, whole, { mode: 0o600 });
  fs.writeFileSync(fx.pendingPath, 'not json', { mode: 0o600 });
  const pending = await post(fx, '/identity', identity);
  assert.deepEqual([pending.status, pending.json], INVITES_DOWN, 'the pending pairings');
  failures += 1;
  fs.rmSync(fx.pendingPath);
  // The archive whole again, but one this process cannot read (root reads anything).
  if (process.getuid?.() !== 0) {
    fs.chmodSync(fx.invitesPath, 0o000);
    await down('no permission to read');
    fs.chmodSync(fx.invitesPath, 0o600);
  }
  // Repaired: the failures consumed nothing.
  const proven = await post(fx, '/identity', identity);
  assert.equal(proven.status, 200, proven.text);
  const joined = await post(fx, '/join', joinBody(share.invite));
  assert.equal(joined.status, 201, joined.text);
  // One line for each failure: the route, the node when there is one, the class of the error.
  assert.equal(fx.lines.length, failures);
  for (const line of fx.lines) {
    assert.match(line, /^\[nexuscrew\] vl-node\/v3 (identity|join) failed node=(unknown|[a-f0-9]{32}) error=\w+$/);
    assert.equal(line.includes(fx.dir), false);
    assert.equal(/invites|unsafe|invalid/.test(line), false);
  }
});

test('the pairing of the peers keeps its reader: an archive it cannot read is one with no invite, as before', async (t) => {
  const fx = await fixture(t);
  const { share } = inviteWithLinks(fx);
  const identity = {
    invitesPath: fx.invitesPath, pendingPath: fx.pendingPath,
    capabilityId: capabilityIdOf(share.invite), challenge: CHALLENGE,
  };
  const one = { invitesPath: fx.invitesPath, invite: share.invite };
  const whole = fs.readFileSync(fx.invitesPath, 'utf8');
  assert.equal(typeof peering.readInvitesStrict, 'function');
  const breaks = [
    ['not JSON', () => fs.writeFileSync(fx.invitesPath, 'not json', { mode: 0o600 })],
    ['not a list', () => fs.writeFileSync(fx.invitesPath, '{"rows":[]}', { mode: 0o600 })],
    ['a directory', () => { fs.rmSync(fx.invitesPath); fs.mkdirSync(fx.invitesPath); }],
  ];
  // Root reads a file with no permission on it all the same.
  if (process.getuid?.() !== 0) breaks.push(['no permission to read', () => fs.chmodSync(fx.invitesPath, 0o000)]);
  const repair = () => {
    if (fs.existsSync(fx.invitesPath)) {
      if (fs.lstatSync(fx.invitesPath).isDirectory()) fs.rmdirSync(fx.invitesPath);
      else fs.chmodSync(fx.invitesPath, 0o600);
    }
    fs.writeFileSync(fx.invitesPath, whole, { mode: 0o600 });
  };
  assert.equal(typeof peering.capabilityIdentity(identity), 'string');
  assert.equal(peering.hasInvite(one), true);
  for (const [what, breakIt] of breaks) {
    breakIt();
    // No throw, and the answers of an archive with no invite in it.
    assert.equal(peering.capabilityIdentity(identity), null, what);
    assert.equal(peering.hasInvite(one), false, what);
    assert.equal(peering.consumeInvite(one), false, what);
    // The reader of the routes of v3 does not mix the two.
    assert.throws(() => peering.readInvitesStrict(fx.invitesPath), what);
    repair();
  }
  assert.equal(peering.hasInvite(one), true, 'nothing was consumed');
  // A file that is not there holds no invite, for one reader and the other.
  const nowhere = path.join(fx.dir, 'nowhere.json');
  assert.deepEqual([peering.readInvites(nowhere), peering.readInvitesStrict(nowhere)], [[], []]);
});

test('the bodies stay within 8 KiB and the answers say nothing of the inside', async (t) => {
  const fx = await fixture(t);
  // A join of exactly a size: the invite is the field that grows. Within the
  // limit the route reads it and refuses it for what it says; over it nobody
  // reads it.
  const sized = (size) => JSON.stringify(joinBody('x'.repeat(size - JSON.stringify(joinBody('')).length)));
  assert.equal(BODY_BYTES, 8 * 1024);
  assert.equal(Buffer.byteLength(sized(BODY_BYTES)), BODY_BYTES);
  const edge = await post(fx, '/join', sized(BODY_BYTES), true);
  assert.deepEqual([edge.status, edge.json], [400, { error: 'invalid constrained join request' }],
    'a body of exactly the limit is read');
  const over = await post(fx, '/identity', sized(BODY_BYTES + 1), true);
  assert.deepEqual([over.status, over.json], [413, { error: 'body too large' }]);
  const broken = await post(fx, '/join', '{ nope', true);
  assert.deepEqual([broken.status, broken.json], [400, { error: 'invalid JSON' }]);
  for (const out of [over, broken]) {
    assert.match(out.headers.get('content-type') || '', /^application\/json/);
    assert.doesNotMatch(out.text, /\/home\/|\/tmp\/|node_modules|SyntaxError|\bat\s+\w/);
  }
});

test('no answer carries the invite or the token', async (t) => {
  const fx = await fixture(t);
  const { share } = inviteWithLinks(fx);
  const answers = [
    await post(fx, '/identity', identityBody(share.invite)),
    await post(fx, '/identity', identityBody(share.invite, OTHER_OWNER)),
    await post(fx, '/join', joinBody(share.invite)),
    await post(fx, '/join', joinBody('i'.repeat(43))),
    await post(fx, '/resume', resumeBody()),
    await post(fx, '/resume', resumeBody({ acceptToken: OTHER_TOKEN })),
  ];
  for (const out of answers) {
    assert.equal(out.text.includes(TOKEN), false, out.text);
    assert.equal(out.text.includes(share.invite), false, out.text);
  }
});

test('createInvite emits the v3 link only on an explicit and valid endpoint', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-vl-v3-link-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const invitesPath = path.join(dir, 'invites.json');
  const base = {
    invitesPath, instanceId: OWNER, port: 41000, linkPort: 41821, label: 'N900', ssh: 'user@relay.example',
  };
  // Without the endpoint, the link of the NexusCrew peers is what it has always been.
  const plain = peering.createInvite(base);
  assert.deepEqual(Object.keys(plain).sort(), ['expiresAt', 'pairingUrl', 'version']);
  assert.equal(plain.version, 2);
  assert.ok(plain.pairingUrl.startsWith('http://127.0.0.1:41821/#pair='));
  assert.equal(JSON.parse(fs.readFileSync(invitesPath, 'utf8')).length, 1);

  const withV3 = peering.createInvite({ ...base, publicBaseUrl: ENDPOINT });
  assert.equal(withV3.version, 2, 'the link of the peers does not change');
  assert.ok(withV3.pairingUrl.startsWith('http://127.0.0.1:41821/#pair='));
  assert.deepEqual(Object.keys(withV3).sort(), ['expiresAt', 'pairingUrl', 'v3', 'version']);
  assert.deepEqual(withV3.v3, { pairingUrl: `${ENDPOINT}/#pair=${withV3.v3.pairingUrl.split('#pair=')[1]}`, version: 3 });
  const share = shareOf(withV3.v3.pairingUrl);
  // What the client requires of a Share-v3, and nothing else.
  assert.deepEqual(Object.keys(share).sort(), ['ep', 'instanceId', 'invite', 'label', 'name', 'port', 'ssh', 'v']);
  assert.deepEqual(share, {
    v: 3, instanceId: OWNER, port: 41000, label: 'N900', invite: shareOf(withV3.pairingUrl).invite,
    name: NAME, ep: ENDPOINT, ssh: 'user@relay.example',
  });
  assert.match(share.invite, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(JSON.parse(fs.readFileSync(invitesPath, 'utf8')).length, 2, 'one invite per link, not two');

  // The endpoints the client refuses (VL pairing.rs, `parse_endpoint_https_rejects_cleartext_and_extras`).
  const refused = [
    'http://hub.example.test',
    'https://user:p@hub.example.test',
    'https://hub.example.test/x',
    'https://hub.example.test?q=1',
    'https://hub.example.test#f',
    'not-a-url',
    `https://${'münich'}.example`,
    'https://hub%2eexample.test',
    `https://${'a'.repeat(600)}.example`,
    '',
    42,
  ];
  for (const publicBaseUrl of refused) {
    const before = fs.readFileSync(invitesPath, 'utf8');
    assert.throws(() => peering.createInvite({ ...base, publicBaseUrl }),
      (error) => error.status === 400 && error.code === 'v3-link-invalid', String(publicBaseUrl));
    assert.equal(fs.readFileSync(invitesPath, 'utf8'), before, 'nothing is written for a link that cannot be made');
  }
  // What else the link needs: the owner as 32 lowercase hex, a label without control characters.
  for (const patch of [{ instanceId: '1'.repeat(40) }, { instanceId: OWNER.toUpperCase() }, { label: 'N900\n' }]) {
    const before = fs.readFileSync(invitesPath, 'utf8');
    assert.throws(() => peering.createInvite({ ...base, publicBaseUrl: ENDPOINT, ...patch }),
      (error) => error.status === 400 && error.code === 'v3-link-invalid');
    assert.equal(fs.readFileSync(invitesPath, 'utf8'), before);
  }

  // The origins the client accepts, kept as it serializes them (VL pairing.rs,
  // `parse_endpoint_https_accepts_clean_origin`).
  assert.equal(peering.parseEndpointHttps('https://hub.example.test'), 'https://hub.example.test');
  assert.equal(peering.parseEndpointHttps('https://hub.example.test:41777'), 'https://hub.example.test:41777');
  assert.equal(peering.parseEndpointHttps('https://hub.example.test:443'), 'https://hub.example.test');
  assert.equal(peering.parseEndpointHttps('https://[2001:db8::1]:41777'), 'https://[2001:db8::1]:41777');
  assert.equal(peering.parseEndpointHttps('https://Hub.Example.TEST/'), 'https://hub.example.test');

  // A name asked for wins over the slug of the label, 32 characters is the edge.
  const named = peering.createInvite({
    ...base, publicBaseUrl: 'https://hub.example.test:443', name: 'n'.repeat(32), sshPort: 2222,
  });
  const namedShare = shareOf(named.v3.pairingUrl);
  assert.deepEqual(namedShare, {
    v: 3, instanceId: OWNER, port: 41000, label: 'N900', invite: namedShare.invite,
    name: 'n'.repeat(32), ep: 'https://hub.example.test', ssh: 'user@relay.example', sshPort: 2222,
  });
  assert.deepEqual(shareOf(named.pairingUrl).name, 'n'.repeat(32), 'the link of the peers carries the same name');
});

'use strict';

// The routes of a VL node enrolled as vl-node-v3 on the real hub are
// mounted at /vl-node/v3 beside the ones of v1, reachable with no
// NexusCrew token, and separated from them. On a hub a node id is of one
// protocol: a node of v1 is not enrolled as vl-node-v3, an id enrolled as
// vl-node-v3 is not paired as vl-node/1, and a collision is never made (on
// the hub a node id is of one protocol..., ...finds no vl-node-v3...,
// ...is not paired as vl-node/1...).

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createServer } = require('../lib/server.js');
const nodesStore = require('../lib/nodes/store.js');
const peering = require('../lib/nodes/peering.js');
const enrollment = require('../lib/vl-nodes/enrollment.js');
const vlStore = require('../lib/vl-nodes/store.js');
const enrollments = require('../lib/vl-nodes/enrollments.js');

// The vectors of the tests of the client (VL pairing.rs, `v3_payload`; poll.rs,
// `enrollment_id`).
const OWNER = 'a'.repeat(32);
const NODE = 'b'.repeat(32);
const TOKEN = 'ab'.repeat(32);
const CHALLENGE = Buffer.from(Array.from({ length: 24 }, (_, i) => i + 1)).toString('base64url');
const sha256Hex = (part) => crypto.createHash('sha256').update(part).digest('hex');
const capabilityIdOf = (invite) => sha256Hex(Buffer.from(sha256Hex(Buffer.from(invite, 'utf8')), 'hex'));

function shareOf(pairingUrl) {
  const fragment = new URL(pairingUrl).hash.replace(/^#/, '');
  return JSON.parse(Buffer.from(fragment.replace(/^pair=/, ''), 'base64url').toString('utf8'));
}

async function post(url, body, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const json = (response.headers.get('content-type') || '').startsWith('application/json')
    ? JSON.parse(text) : null;
  return { status: response.status, headers: response.headers, text, json };
}

// A hub on a temporary home, with one v3 link in it.
async function hub(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-vl-v3-hub-'));
  const configDir = path.join(home, '.nexuscrew');
  const nodesPath = path.join(configDir, 'nodes.json');
  const vlNodesPath = path.join(configDir, 'vl-nodes.json');
  const tokenPath = path.join(configDir, 'token');
  nodesStore.atomicWriteStore(nodesPath, nodesStore.emptyStore(OWNER));
  const made = createServer({
    protectSharedTmuxServer: false,
    home, configDir, nodesPath, vlNodesPath, tokenPath,
    filesRoot: path.join(home, 'files'), fleetEnabled: false, autoUpdate: false,
    bind: '127.0.0.1', port: 0, log: () => {},
  });
  await new Promise((resolve) => made.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => made.server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });
  const made2 = peering.createInvite({
    invitesPath: path.join(configDir, 'invites.json'),
    instanceId: OWNER,
    port: 41000,
    linkPort: 41821,
    label: 'N900',
    publicBaseUrl: 'https://hub.example.test',
  });
  return {
    base: `http://127.0.0.1:${made.server.address().port}`,
    vlNodesPath,
    enrollmentsPath: enrollments.pathBeside(vlNodesPath),
    invite: shareOf(made2.v3.pairingUrl).invite,
    bearer: `Bearer ${fs.readFileSync(tokenPath, 'utf8').trim()}`,
  };
}

const joinBody = (invite) => ({
  invite,
  instanceId: NODE,
  acceptToken: TOKEN,
  name: 'n900',
  kind: 'vl',
  protocol: 'vl-node-v3',
  transport: 'outbound-constrained',
  capabilities: ['status', 'health', 'version'],
});

test('the hub enrolls a VL node as vl-node-v3 on its own routes, with no NexusCrew token', async (t) => {
  const h = await hub(t);
  const identity = await post(`${h.base}/vl-node/v3/identity`, {
    capabilityId: capabilityIdOf(h.invite), challenge: CHALLENGE, expectedInstanceId: OWNER,
  });
  assert.equal(identity.status, 200);
  assert.equal(identity.json.instanceId, OWNER);
  const joined = await post(`${h.base}/vl-node/v3/join`, joinBody(h.invite));
  assert.equal(joined.status, 201, joined.text);
  const resumed = await post(`${h.base}/vl-node/v3/resume`, { instanceId: NODE, acceptToken: TOKEN });
  assert.deepEqual([resumed.status, resumed.json.unpairRequested], [200, false]);
  assert.equal(enrollments.listEnrollments(h.enrollmentsPath).length, 1);
  assert.deepEqual(vlStore.listNodes(h.vlNodesPath), [], 'the store of v1 is not touched');
});

test('nothing of v1 is reached under /vl-node/v3, and the bearer of the UI is not what a node authenticates with', async (t) => {
  const h = await hub(t);
  // The pair of v1, on the mount of v3: no node of v1 comes out of it.
  const v1Invite = vlStore.createInvite(h.vlNodesPath);
  const pair = await post(`${h.base}/vl-node/v3/pair`, { protocol: 'vl-node/1', nodeId: NODE, label: 'x' },
    { 'x-vl-invite': v1Invite.invite });
  assert.notEqual(pair.status, 201);
  assert.deepEqual(vlStore.listNodes(h.vlNodesPath), []);
  // A GET is no route here: the hub answers its page, never a proof.
  const read = await fetch(`${h.base}/vl-node/v3/identity`);
  assert.equal((read.headers.get('content-type') || '').includes('application/json'), false);
  // The bearer of the UI neither opens nor closes these routes.
  const identity = await post(`${h.base}/vl-node/v3/identity`, {
    capabilityId: capabilityIdOf(h.invite), challenge: CHALLENGE, expectedInstanceId: OWNER,
  }, { authorization: h.bearer });
  assert.equal(identity.status, 200);
  const unknown = await post(`${h.base}/vl-node/v3/identity`, {
    capabilityId: '0'.repeat(64), challenge: CHALLENGE, expectedInstanceId: OWNER,
  }, { authorization: h.bearer });
  assert.equal(unknown.status, 404);
});

// The poll of the client, key by key (VL poll.rs, `PollRequest`).
const POLL = {
  protocol: 'vl-node-v3',
  instanceId: NODE,
  acceptToken: TOKEN,
  sessionId: '1'.repeat(32),
  seq: 0,
  version: '0.1.0',
  capabilities: ['status', 'health', 'version'],
  health: { state: 'running', uptimeSec: 10, rssBytes: 2048, processCount: 1, detail: 'poll active' },
  ack: null,
  events: [],
};

test('on the hub the node polls as vl-node-v3, and the owner sees it in its list', async (t) => {
  const h = await hub(t);
  const joined = await post(`${h.base}/vl-node/v3/join`, joinBody(h.invite));
  assert.equal(joined.status, 201, joined.text);
  const list = await fetch(`${h.base}/api/vl-nodes`, { headers: { authorization: h.bearer } });
  const listed = await list.json();
  assert.deepEqual([list.status, listed.nodes.map((node) => [node.protocol, node.nodeId])],
    [200, [['vl-node-v3', NODE]]]);
  // The bearer of the UI is not what a node authenticates with: with it and
  // without a credential of the node, the poll is refused.
  const bearer = await fetch(`${h.base}/vl-node/v3/poll`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: h.bearer },
    body: JSON.stringify({ ...POLL, acceptToken: 'cd'.repeat(32) }),
  });
  assert.equal(bearer.status, 401);
  const polled = await fetch(`${h.base}/vl-node/v3/poll`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(POLL),
  });
  assert.equal(polled.status, 200);
  assert.ok(Number(polled.headers.get('x-vl-server-time')) > 0);
});

// The heartbeat of a node of v1 (VL transport.rs, the body of its poll).
const V1_HEARTBEAT = {
  protocol: 'vl-node/1', nodeId: NODE, sessionId: '1'.repeat(32), seq: 1, version: '0.1.0',
  capabilities: ['status'], health: {}, ack: null,
};
const REFUSED_AS_V1 = [400, { error: 'node id already paired as vl-node/1' }];

// A node of v1 on the hub, with the id the node of v3 would take.
function pairOfV1(h) {
  const paired = vlStore.pairNode(h.vlNodesPath, {
    invite: vlStore.createInvite(h.vlNodesPath).invite, nodeId: NODE, label: 'peer',
  });
  assert.equal(paired.ok, true);
  return paired;
}

// A POST read as the routes answer: the status, the body as JSON when it is.
async function read(response) {
  const text = await response.text();
  const json = (response.headers.get('content-type') || '').startsWith('application/json')
    ? JSON.parse(text) : null;
  return { status: response.status, text, json };
}

// The pair of v1 on the hub, for the id the node of v3 takes.
const pairAsV1 = async (h, invite) => read(await fetch(`${h.base}/vl-node/v1/pair`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-vl-invite': invite },
  body: JSON.stringify({ protocol: 'vl-node/1', nodeId: NODE, label: 'x' }),
}));

// What the list of the owner says of the id, read again until `ready` holds.
async function listed(h, ready = () => true) {
  let nodes = [];
  for (let tries = 0; tries < 400; tries += 1) {
    const out = await fetch(`${h.base}/api/vl-nodes`, { headers: { authorization: h.bearer } });
    nodes = (await out.json()).nodes.filter((node) => node.nodeId === NODE);
    if (ready(nodes)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return nodes;
}

test('on the hub a node id is of one protocol: a node of v1 does not enroll as vl-node-v3, and the command of the owner reaches its poll of v1', async (t) => {
  const h = await hub(t);
  const v1 = pairOfV1(h);
  const joined = await post(`${h.base}/vl-node/v3/join`, joinBody(h.invite));
  assert.deepEqual([joined.status, joined.json], REFUSED_AS_V1);
  assert.equal(enrollments.listEnrollments(h.enrollmentsPath).length, 0);
  // One entry for the id in the list of the owner, and it is the node of v1.
  assert.deepEqual((await listed(h)).map((node) => node.protocol), ['vl-node/1']);
  // No node is enrolled: nothing of v3 answers for this id.
  const resumed = await post(`${h.base}/vl-node/v3/resume`, { instanceId: NODE, acceptToken: TOKEN });
  assert.deepEqual([resumed.status, resumed.json], [404, { error: 'enrollment not found' }]);
  // The command of the owner reaches the poll of v1 in wait, as for any node of v1.
  const polling = fetch(`${h.base}/vl-node/v1/poll`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', authorization: `Bearer ${v1.token}`, 'x-vl-wait-ms': '4000',
    },
    body: JSON.stringify(V1_HEARTBEAT),
  }).then(read);
  assert.equal((await listed(h, (nodes) => nodes[0]?.online === true))[0].online, true, 'the poll of v1 is in wait');
  const sent = await post(`${h.base}/api/vl-nodes/${NODE}/commands`, { kind: 'status' }, { authorization: h.bearer });
  assert.equal(sent.status, 202, sent.text);
  const out = await polling;
  assert.equal(out.status, 200, out.text);
  assert.deepEqual([out.json.protocol, out.json.command.id, out.json.command.kind], ['vl-node/1', sent.json.id, 'status']);
});

test('on the hub the DELETE of a node of v1 finds no vl-node-v3 behind it, and the link refused is good once the node is gone', async (t) => {
  const h = await hub(t);
  pairOfV1(h);
  const refused = await post(`${h.base}/vl-node/v3/join`, joinBody(h.invite));
  assert.deepEqual([refused.status, refused.json], REFUSED_AS_V1);
  const gone = await fetch(`${h.base}/api/vl-nodes/${NODE}`, { method: 'DELETE', headers: { authorization: h.bearer } }).then(read);
  assert.deepEqual([gone.status, gone.text], [204, '']);
  // A node of v1 is revoked at once, as before: nothing stays for the id, in either store.
  assert.deepEqual(vlStore.listNodes(h.vlNodesPath), []);
  assert.equal(enrollments.listEnrollments(h.enrollmentsPath).length, 0);
  assert.deepEqual(await listed(h), []);
  // The refusal spent nothing: the same link enrolls the id, now that it is free.
  const joined = await post(`${h.base}/vl-node/v3/join`, joinBody(h.invite));
  assert.equal(joined.status, 201, joined.text);
});

test('on the hub a node id enrolled as vl-node-v3 is not paired as vl-node/1, and its unpair leaves the id free', async (t) => {
  const h = await hub(t);
  const joined = await post(`${h.base}/vl-node/v3/join`, joinBody(h.invite));
  assert.equal(joined.status, 201, joined.text);
  const v1Invite = vlStore.createInvite(h.vlNodesPath).invite;
  const pair = await pairAsV1(h, v1Invite);
  assert.deepEqual([pair.status, pair.json], [409, { error: 'node-exists' }]);
  assert.deepEqual(vlStore.listNodes(h.vlNodesPath), []);
  // The owner asks the node to unpair and the node confirms: no node of v1 is
  // there to be touched, and the id is free after.
  const asked = await fetch(`${h.base}/api/vl-nodes/${NODE}`, { method: 'DELETE', headers: { authorization: h.bearer } }).then(read);
  assert.deepEqual([asked.status, asked.json.pending], [202, true]);
  const done = await post(`${h.base}/vl-node/v3/unpair`, {
    instanceId: NODE, acceptToken: TOKEN, enrollmentId: enrollment.enrollmentIdOf(NODE, TOKEN), ack: true,
  });
  assert.deepEqual([done.status, done.json], [200, { unpaired: true }]);
  assert.deepEqual(vlStore.listNodes(h.vlNodesPath), []);
  // The refusal spent nothing: the same invite of v1 pairs the id.
  const later = await pairAsV1(h, v1Invite);
  assert.equal(later.status, 201, later.text);
  assert.deepEqual(vlStore.listNodes(h.vlNodesPath).map((node) => node.nodeId), [NODE]);
});

test('on the hub the pair of v1 is a 503 while the store of the enrollments is there and cannot be read, and pairs once it is gone', async (t) => {
  const h = await hub(t);
  const v1Invite = vlStore.createInvite(h.vlNodesPath).invite;
  for (const content of ['not json', '[]']) {
    fs.writeFileSync(h.enrollmentsPath, content, { mode: 0o600 });
    const down = await pairAsV1(h, v1Invite);
    assert.deepEqual([down.status, down.json], [503, { error: 'enrollment store unavailable' }], content);
  }
  assert.deepEqual(vlStore.listNodes(h.vlNodesPath), [], 'no node of v1 was written');
  // A store that is not there holds no enrollment: the same invite pairs.
  fs.rmSync(h.enrollmentsPath);
  const paired = await pairAsV1(h, v1Invite);
  assert.equal(paired.status, 201, paired.text);
});

test('on the hub, with one id on both stores written by hand, the DELETE of the node of v1 leaves the poll of vl-node-v3 alone', async (t) => {
  const h = await hub(t);
  pairOfV1(h);
  assert.equal(enrollments.enroll(h.enrollmentsPath, {
    ownerInstanceId: OWNER, nodeId: NODE, name: 'n900', capabilities: ['status', 'health', 'version'], acceptToken: TOKEN,
  }).ok, true);
  const polling = fetch(`${h.base}/vl-node/v3/poll`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(POLL),
  }).then(read);
  const online = (nodes) => nodes.some((node) => node.protocol === 'vl-node-v3' && node.online === true);
  assert.equal(online(await listed(h, online)), true, 'the poll of vl-node-v3 is in wait');
  const remove = () => fetch(`${h.base}/api/vl-nodes/${NODE}`, { method: 'DELETE', headers: { authorization: h.bearer } }).then(read);
  const gone = await remove();
  assert.deepEqual([gone.status, gone.text], [204, '']);
  assert.deepEqual(vlStore.listNodes(h.vlNodesPath), [], 'the node of v1 is gone');
  // With the node of v1 gone, the same DELETE is the request of the owner to
  // the node of vl-node-v3, which reads it on the poll still in wait.
  const asked = await remove();
  assert.deepEqual([asked.status, asked.json.pending], [202, true]);
  const out = await polling;
  assert.deepEqual([out.status, out.json.type, out.json.unpairRequested, out.json.command], [200, 'idle', true, null]);
  assert.equal(enrollments.listEnrollments(h.enrollmentsPath).length, 1, 'the enrollment stays');
});

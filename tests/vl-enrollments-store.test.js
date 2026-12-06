'use strict';

// The store of the v3 enrollments of the VL nodes: one file,
// vl-enrollments.json beside vl-nodes.json, read and written like the store
// of v1 (lib/vl-nodes/store.js) and refusing the same files: a symlink, loose
// permissions, a file too large. It differs from v1 on one point on purpose:
// a store whose CONTENT is off is refused, not sanitized. v1 drops a bad node
// record and goes on; here a dropped record would answer 404 to a node that
// believes itself enrolled, and the node would unpair itself.
//
// What must hold, and the test that holds it:
//   - the id is the one the node computes (the client's vector);
//   - the accept token is on disk only as its sha256;
//   - the generation is read from disk every time, so it never goes back
//     when the broker starts again;
//   - vl-nodes.json is never touched.

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../lib/vl-nodes/store.js');
const enrollments = require('../lib/vl-nodes/enrollments.js');

const OWNER = '1'.repeat(32);
const OTHER_OWNER = '2'.repeat(32);
const NODE_ID = 'b'.repeat(32);
const TOKEN = 'ab'.repeat(32);
const OTHER_TOKEN = 'cd'.repeat(32);
// The client's vector: same node id and token as crates/vl-node/src/poll.rs:383-388.
const ENROLLMENT_ID = '6ccc071779a7f0d24918b280359bc0fdf24185f67c9f2b113e129a42df423676';
const CAPABILITIES = ['status', 'health', 'version'];

const sha256Hex = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-vl-enr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'vl-enrollments.json') };
}

function join(file, over = {}, now = 1_000) {
  return enrollments.enroll(file, {
    ownerInstanceId: OWNER,
    nodeId: NODE_ID,
    name: 'n900',
    capabilities: CAPABILITIES,
    acceptToken: TOKEN,
    ...over,
  }, now);
}

// A store on disk, well-formed, written by hand: 0600, like the writer leaves it.
function writeStore(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

// Some hex that is well-formed and not used elsewhere in this file.
function someHex(salt) {
  return crypto.createHash('sha256').update(`vl-enrollments-store ${salt}`).digest('hex');
}

// The enrollment id from the hash of the token, as the client documents the
// derivation, written here a second time: for records built by hand.
function idOfHash(nodeId, tokenHash) {
  return crypto.createHash('sha256')
    .update('nexuscrew-vl-enrollment-v1', 'utf8').update(Buffer.from([0]))
    .update(nodeId, 'utf8').update(Buffer.from([0]))
    .update(Buffer.from(tokenHash, 'hex'))
    .digest('hex');
}

// The module loaded again, as a broker that starts again would load it: no
// state of the previous instance may survive in it.
function freshModule() {
  const modulePath = require.resolve('../lib/vl-nodes/enrollments.js');
  delete require.cache[modulePath];
  return require(modulePath);
}

const ENROLLED = {
  enrollmentId: ENROLLMENT_ID,
  nodeId: NODE_ID,
  ownerInstanceId: OWNER,
  name: 'n900',
  capabilities: CAPABILITIES,
  pairedAt: 1_000,
  generation: 1,
  unpairRequested: false,
};

test('enroll derives the id like the client and keeps the token only as its hash', (t) => {
  const { dir, file } = fixture(t);
  const result = join(file);
  assert.deepStrictEqual(result, { ok: true, enrollmentId: ENROLLMENT_ID, enrollment: ENROLLED });
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text.includes(TOKEN), false, 'the accept token is not on disk');
  assert.deepStrictEqual(JSON.parse(text), {
    version: 1,
    enrollments: [{
      enrollmentId: ENROLLMENT_ID,
      nodeId: NODE_ID,
      ownerInstanceId: OWNER,
      name: 'n900',
      capabilities: CAPABILITIES,
      tokenHash: sha256Hex(TOKEN),
      pairedAt: 1_000,
      generation: 1,
    }],
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['vl-enrollments.json'], 'no temporary file is left behind');
});

test('enroll is refused for a node that is already enrolled and leaves the file as it was', (t) => {
  const { file } = fixture(t);
  assert.equal(join(file).ok, true);
  const before = fs.readFileSync(file, 'utf8');
  const again = join(file, { acceptToken: OTHER_TOKEN, name: 'again' }, 2_000);
  assert.deepStrictEqual(again, { ok: false, code: 'node-exists' });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('enroll refuses malformed input and writes nothing', (t) => {
  const { file } = fixture(t);
  const cases = [
    [{ ownerInstanceId: '1'.repeat(31) }, 'invalid-owner'],
    [{ nodeId: 'B'.repeat(32) }, 'invalid-node-id'],
    [{ acceptToken: 'AB'.repeat(32) }, 'invalid-accept-token'],
    [{ acceptToken: 'ab' }, 'invalid-accept-token'],
    [{ name: 'N900' }, 'invalid-name'],
    [{ name: '' }, 'invalid-name'],
    [{ capabilities: [] }, 'invalid-capabilities'],
    [{ capabilities: ['status', 'status'] }, 'invalid-capabilities'],
    [{ capabilities: ['reboot'] }, 'invalid-capabilities'],
  ];
  for (const [over, code] of cases) {
    assert.deepStrictEqual(join(file, over), { ok: false, code }, JSON.stringify(over));
    assert.equal(fs.existsSync(file), false, `${JSON.stringify(over)}: no file`);
  }
});

test('enroll is refused when the store is full', (t) => {
  const { file } = fixture(t);
  const records = Array.from({ length: 256 }, (_, i) => {
    const tokenHash = someHex(`token-${i}`);
    const nodeId = someHex(`node-${i}`).slice(0, 32);
    return {
      enrollmentId: idOfHash(nodeId, tokenHash),
      nodeId,
      ownerInstanceId: OWNER,
      name: `node-${i}`,
      capabilities: ['status'],
      tokenHash,
      pairedAt: 1,
      generation: 1,
    };
  });
  writeStore(file, { version: 1, enrollments: records });
  const before = fs.readFileSync(file, 'utf8');
  assert.deepStrictEqual(join(file), { ok: false, code: 'store-full' });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('a reader that starts later finds the enrollment and authenticates by token', (t) => {
  const { file } = fixture(t);
  join(file);
  const later = freshModule();
  assert.deepStrictEqual(later.getEnrollment(file, ENROLLMENT_ID), ENROLLED);
  assert.deepStrictEqual(later.authenticate(file, { nodeId: NODE_ID, acceptToken: TOKEN }), ENROLLED);
  assert.equal(later.authenticate(file, { nodeId: NODE_ID, acceptToken: OTHER_TOKEN }), null);
  assert.equal(later.authenticate(file, { nodeId: 'c'.repeat(32), acceptToken: TOKEN }), null);
  assert.equal(later.authenticate(file, { nodeId: NODE_ID, acceptToken: 'AB'.repeat(32) }), null);
  assert.equal(later.authenticate(file, { nodeId: NODE_ID }), null);
  assert.equal(later.getEnrollment(file, someHex('unknown')), null);
  assert.equal(later.getEnrollment(file, 'not-an-id'), null);
});

test('listEnrollments lists the enrollments of one owner and never the token hash', (t) => {
  const { file } = fixture(t);
  join(file);
  join(file, { ownerInstanceId: OTHER_OWNER, nodeId: 'c'.repeat(32), acceptToken: OTHER_TOKEN, name: 'dwn' });
  const mine = enrollments.listEnrollments(file, OWNER);
  assert.deepStrictEqual(mine, [ENROLLED]);
  const every = enrollments.listEnrollments(file);
  assert.equal(every.length, 2);
  const text = JSON.stringify(enrollments.listEnrollments(file));
  assert.equal(text.includes(sha256Hex(TOKEN)), false);
  assert.equal(text.includes(sha256Hex(OTHER_TOKEN)), false);
  assert.equal(text.includes('tokenHash'), false);
});

test('the generation never goes back, not even after the broker starts again', (t) => {
  const { file } = fixture(t);
  join(file);
  assert.equal(enrollments.getEnrollment(file, ENROLLMENT_ID).generation, 1);
  assert.deepStrictEqual(enrollments.bumpGeneration(file, ENROLLMENT_ID, 2_000), { ok: true, generation: 2 });
  assert.equal(freshModule().getEnrollment(file, ENROLLMENT_ID).generation, 2);
  const restarted = freshModule();
  assert.deepStrictEqual(restarted.bumpGeneration(file, ENROLLMENT_ID, 3_000), { ok: true, generation: 3 });
  // A clock that went back does not lower what is on disk.
  assert.deepStrictEqual(restarted.bumpGeneration(file, ENROLLMENT_ID, 1_500), { ok: true, generation: 4 });
  assert.equal(enrollments.authenticate(file, { nodeId: NODE_ID, acceptToken: TOKEN }).generation, 4);
  const after = freshModule().getEnrollment(file, ENROLLMENT_ID);
  assert.equal(after.generation, 4);
  assert.equal(after.pairedAt, 1_000, 'a bump changes the generation only');
});

test('bumpGeneration on an unknown enrollment writes nothing', (t) => {
  const { file } = fixture(t);
  join(file);
  const before = fs.readFileSync(file, 'utf8');
  assert.deepStrictEqual(enrollments.bumpGeneration(file, someHex('unknown')), { ok: false, code: 'unknown-enrollment' });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('unpair is asked once and the enrollment goes away only when removed', (t) => {
  const { file } = fixture(t);
  join(file);
  assert.equal(enrollments.requestUnpair(file, ENROLLMENT_ID, 3_000), true);
  const asked = { ...ENROLLED, unpairRequested: true };
  assert.deepStrictEqual(enrollments.getEnrollment(file, ENROLLMENT_ID), asked);
  assert.deepStrictEqual(enrollments.authenticate(file, { nodeId: NODE_ID, acceptToken: TOKEN }), asked);
  assert.equal(enrollments.requestUnpair(file, ENROLLMENT_ID, 4_000), true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).enrollments[0].unpairRequestedAt, 3_000,
    'the second request keeps the time of the first');
  assert.equal(enrollments.removeEnrollment(file, ENROLLMENT_ID, 5_000), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1, enrollments: [] });
  assert.equal(enrollments.getEnrollment(file, ENROLLMENT_ID), null);
  assert.equal(enrollments.authenticate(file, { nodeId: NODE_ID, acceptToken: TOKEN }), null);
  assert.equal(enrollments.removeEnrollment(file, ENROLLMENT_ID), false);
  assert.equal(enrollments.requestUnpair(file, ENROLLMENT_ID), false);
});

test('the v1 node store beside the enrollments is not touched', (t) => {
  const { dir } = fixture(t);
  const nodesFile = path.join(dir, 'vl-nodes.json');
  const seams = { now: () => 500, randomBytes: (n) => Buffer.alloc(n, 7) };
  const issued = store.createInvite(nodesFile, { label: 'v1' }, seams);
  assert.equal(store.pairNode(nodesFile, { invite: issued.invite, nodeId: 'a'.repeat(32), label: 'v1' }, seams).ok, true);
  const before = fs.readFileSync(nodesFile);
  assert.equal(enrollments.pathBeside(nodesFile), path.join(dir, 'vl-enrollments.json'));
  assert.equal(join(enrollments.pathBeside(nodesFile)).ok, true);
  enrollments.bumpGeneration(enrollments.pathBeside(nodesFile), ENROLLMENT_ID);
  assert.deepEqual(fs.readFileSync(nodesFile), before);
  assert.equal(store.listNodes(nodesFile).length, 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['vl-enrollments.json', 'vl-nodes.json']);
  assert.equal(fs.readFileSync(nodesFile, 'utf8').includes('enrollment'), false);
});

test('a missing file is an empty store and the first write makes a private directory', (t) => {
  const { dir } = fixture(t);
  assert.deepEqual(enrollments.listEnrollments(path.join(dir, 'nope.json')), []);
  assert.equal(enrollments.defaultPath('/home/x'), '/home/x/.nexuscrew/vl-enrollments.json');
  assert.equal(enrollments.pathBeside('/etc/nexuscrew/vl-nodes.json'), '/etc/nexuscrew/vl-enrollments.json');
  fs.chmodSync(dir, 0o755);
  const file = path.join(dir, 'a', 'b', 'vl-enrollments.json');
  assert.equal(join(file).ok, true);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o755, 'the directories above the file are not its business');
  assert.equal(fs.statSync(path.join(dir, 'a')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, 'a', 'b')).mode & 0o777, 0o700);
});

test('a write whose store is off leaves nothing behind, not even a temporary file', (t) => {
  const { dir } = fixture(t);
  const file = path.join(dir, 'a', 'vl-enrollments.json');
  assert.throws(() => join(file, {}, 'not-a-time'), /invalid VL enrollment store/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(dir, 'a')), false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('the file is written the way the v1 writer writes its own', (t) => {
  const mine = fixture(t);
  join(mine.file);
  const text = fs.readFileSync(mine.file, 'utf8');
  assert.equal(text, `${JSON.stringify(JSON.parse(text), null, 2)}\n`, 'indented by two, one newline at the end');
  assert.equal(fs.statSync(mine.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(mine.dir).mode & 0o777, 0o700);
  const theirs = fixture(t);
  fs.chmodSync(theirs.dir, 0o755);
  store.createInvite(path.join(theirs.dir, 'vl-nodes.json'), { label: 'v1' });
  const v1Text = fs.readFileSync(path.join(theirs.dir, 'vl-nodes.json'), 'utf8');
  assert.equal(v1Text, `${JSON.stringify(JSON.parse(v1Text), null, 2)}\n`);
  assert.equal(fs.statSync(path.join(theirs.dir, 'vl-nodes.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(theirs.dir).mode & 0o777, 0o700);
});

test('a file with loose permissions is refused on read and on write, and stays as it is', (t) => {
  const { file } = fixture(t);
  join(file);
  fs.chmodSync(file, 0o644);
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => enrollments.getEnrollment(file, ENROLLMENT_ID), /unsafe VL enrollment store/);
  assert.throws(() => enrollments.listEnrollments(file), /unsafe VL enrollment store/);
  assert.throws(() => enrollments.bumpGeneration(file, ENROLLMENT_ID), /unsafe VL enrollment store/);
  assert.throws(() => join(file, { nodeId: 'c'.repeat(32), acceptToken: OTHER_TOKEN }), /unsafe VL enrollment store/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644, 'the store does not repair the file behind the operator');
});

test('a symlink in place of the file is refused and its target is not touched', (t) => {
  const { dir, file } = fixture(t);
  join(file);
  const target = path.join(dir, 'target.json');
  fs.renameSync(file, target);
  fs.symlinkSync(target, file);
  const before = fs.readFileSync(target, 'utf8');
  assert.throws(() => enrollments.getEnrollment(file, ENROLLMENT_ID), /unsafe VL enrollment store|ELOOP/);
  assert.throws(() => enrollments.listEnrollments(file), /unsafe VL enrollment store|ELOOP/);
  assert.throws(() => enrollments.bumpGeneration(file, ENROLLMENT_ID), /unsafe VL enrollment store|ELOOP/);
  assert.equal(fs.readFileSync(target, 'utf8'), before);
  assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
});

test('a directory that is a symlink is refused', (t) => {
  const { dir } = fixture(t);
  const real = path.join(dir, 'real');
  fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(dir, 'link'));
  assert.throws(() => join(path.join(dir, 'link', 'vl-enrollments.json')), /unsafe VL enrollment store directory/);
  assert.deepEqual(fs.readdirSync(real), []);
});

test('a file too large is refused before it is read', (t) => {
  const { file } = fixture(t);
  const text = JSON.stringify({ version: 1, enrollments: [] });
  fs.writeFileSync(file, text + ' '.repeat(256 * 1024 + 1 - text.length), { mode: 0o600 });
  assert.throws(() => enrollments.listEnrollments(file), /unsafe VL enrollment store/);
  assert.throws(() => join(file), /unsafe VL enrollment store/);
});

test('a store whose content is off is refused, not emptied, and no write goes over it', (t) => {
  const { file } = fixture(t);
  const good = { enrollmentId: ENROLLMENT_ID, nodeId: NODE_ID, ownerInstanceId: OWNER, name: 'n900',
    capabilities: CAPABILITIES, tokenHash: sha256Hex(TOKEN), pairedAt: 1_000, generation: 1 };
  const stores = [
    ['not json', '{'],
    ['another version', JSON.stringify({ version: 2, enrollments: [] })],
    ['an unknown key at the top', JSON.stringify({ version: 1, enrollments: [], extra: 1 })],
    ['enrollments is not a list', JSON.stringify({ version: 1, enrollments: {} })],
    ['the top level is a list', JSON.stringify([])],
    ['a record with a key of its own, the token in clear', JSON.stringify({ version: 1, enrollments: [{ ...good, acceptToken: TOKEN }] })],
    ['a record without the hash', JSON.stringify({ version: 1, enrollments: [{ enrollmentId: ENROLLMENT_ID, nodeId: NODE_ID }] })],
    ['a hash that is not hex', JSON.stringify({ version: 1, enrollments: [{ ...good, tokenHash: 'AB'.repeat(32) }] })],
    ['a generation of zero', JSON.stringify({ version: 1, enrollments: [{ ...good, generation: 0 }] })],
    ['a generation that is not a number', JSON.stringify({ version: 1, enrollments: [{ ...good, generation: '3' }] })],
    ['an id that does not match node and token', JSON.stringify({ version: 1, enrollments: [{ ...good, enrollmentId: someHex('other') }] })],
    ['two enrollments with the same id', JSON.stringify({ version: 1, enrollments: [good, good] })],
    ['two enrollments for the same node', JSON.stringify({ version: 1, enrollments: [
      good,
      { ...good, tokenHash: sha256Hex(OTHER_TOKEN), enrollmentId: idOfHash(NODE_ID, sha256Hex(OTHER_TOKEN)) },
    ] })],
  ];
  for (const [what, text] of stores) {
    fs.writeFileSync(file, text, { mode: 0o600 });
    assert.throws(() => enrollments.listEnrollments(file), /invalid VL enrollment store/, what);
    assert.throws(() => enrollments.getEnrollment(file, ENROLLMENT_ID), /invalid VL enrollment store/, what);
    assert.throws(() => join(file, { nodeId: 'c'.repeat(32), acceptToken: OTHER_TOKEN }), /invalid VL enrollment store/, what);
    assert.equal(fs.readFileSync(file, 'utf8'), text, `${what}: the file is left as it was`);
  }
});

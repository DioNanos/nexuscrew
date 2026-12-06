'use strict';

// Guards of the writer and the reader of lib/vl-nodes/enrollments.js that the
// bench cannot see: in a container there is one uid, and no test can wait for
// a crash. Four defences of the way v1 writes its store (store.js) stay
// unproven without them: the owner of the file and of its directory, the fsync
// of the file, the fsync of the directory, and the read through the descriptor
// that was checked. Each is made observable by putting a function in place of
// a system call for the length of one call. Every replacement is put back in
// a finally, and the last test holds that nothing is left replaced.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const enrollments = require('../lib/vl-nodes/enrollments.js');

const OWNER = '1'.repeat(32);
const NODE_ID = 'b'.repeat(32);
const TOKEN = 'ab'.repeat(32);
// What the module is written against, taken before any test replaces it.
const SYSTEM = Object.freeze({
  getuid: process.getuid,
  fsyncSync: fs.fsyncSync,
  readFileSync: fs.readFileSync,
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-vl-enr-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'vl-enrollments.json') };
}

function input(nodeId = NODE_ID, acceptToken = TOKEN) {
  return { ownerInstanceId: OWNER, nodeId, name: 'n900', capabilities: ['status'], acceptToken };
}

// A store with one enrollment, written by the module itself.
function enrolled(t) {
  const mine = fixture(t);
  assert.equal(enrollments.enroll(mine.file, input(), 1_000).ok, true);
  return mine;
}

// <fn> runs as a user whose uid is not the owner's. The real uid comes back
// whatever happens inside.
function asAnotherUid(fn) {
  const real = process.getuid;
  process.getuid = () => real() + 1;
  try {
    return fn();
  } finally {
    process.getuid = real;
  }
}

// fs.<name> is what <replacement> makes of the real function, for the length
// of <fn> only: the real function comes back in a finally. What <fn> returns
// is passed on. The tests give their verdict inside <fn>, where the
// replacement is still in place: a failure there has to give the real
// function back all the same.
function withFileSystem(name, replacement, fn) {
  const real = fs[name];
  fs[name] = replacement(real);
  try {
    return fn();
  } finally {
    fs[name] = real;
  }
}

// The message compared by hand: assert.throws matches a regular expression
// against the whole "Error: …" text.
const messageIs = (message) => (error) => error instanceof Error && error.message === message;
const FILE_UNSAFE = 'unsafe VL enrollment store';
const DIRECTORY_UNSAFE = 'unsafe VL enrollment store directory';

test('a file and a directory of another owner are refused, on read and on write', { skip: typeof process.getuid !== 'function' }, (t) => {
  const mine = enrolled(t);
  const before = fs.readFileSync(mine.file, 'utf8');
  const id = enrollments.loadEnrollments(mine.file).enrollments[0].enrollmentId;
  asAnotherUid(() => {
    assert.throws(() => enrollments.loadEnrollments(mine.file), messageIs(FILE_UNSAFE));
    assert.throws(() => enrollments.authenticate(mine.file, { nodeId: NODE_ID, acceptToken: TOKEN }),
      messageIs(FILE_UNSAFE));
    assert.throws(() => enrollments.getEnrollment(mine.file, id), messageIs(FILE_UNSAFE));
    assert.throws(() => enrollments.listEnrollments(mine.file), messageIs(FILE_UNSAFE));
    assert.throws(() => enrollments.bumpGeneration(mine.file, id), messageIs(FILE_UNSAFE));
    assert.throws(() => enrollments.enroll(mine.file, input('c'.repeat(32), 'cd'.repeat(32)), 2_000),
      messageIs(FILE_UNSAFE));
    // Were this write to go through, it would empty the store.
    assert.throws(() => enrollments.atomicWriteEnrollments(mine.file, enrollments.emptyStore()),
      messageIs(DIRECTORY_UNSAFE));
  });
  assert.equal(fs.readFileSync(mine.file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(mine.dir), ['vl-enrollments.json']);
});

test('one write syncs the file and then its directory', (t) => {
  const mine = fixture(t);
  const synced = [];
  withFileSystem('fsyncSync', (real) => (fd) => {
    synced.push(fs.fstatSync(fd).isFile());
    return real(fd);
  }, () => {
    assert.equal(enrollments.enroll(mine.file, input(), 1_000).ok, true);
    assert.deepEqual(synced, [true, false]);
  });
});

test('the store is read through the descriptor that was checked, never through the path', (t) => {
  const mine = enrolled(t);
  const targets = [];
  withFileSystem('readFileSync', (real) => (target, ...rest) => {
    targets.push(typeof target);
    return real(target, ...rest);
  }, () => {
    assert.equal(enrollments.listEnrollments(mine.file).length, 1);
    assert.deepEqual(targets, ['number']);
  });
});

test('no system call is left replaced after the guards', () => {
  assert.strictEqual(process.getuid, SYSTEM.getuid);
  assert.strictEqual(fs.fsyncSync, SYSTEM.fsyncSync);
  assert.strictEqual(fs.readFileSync, SYSTEM.readFileSync);
});

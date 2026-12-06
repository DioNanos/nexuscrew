'use strict';

// The v3 VL enrollment store lives in its own file,
// vl-enrollments.json, beside the v1 store in vl-nodes.json.
// The v3 routes use these records independently of the v1 store.
// Per enrollment it holds what the broker needs to answer a node that is not
// in memory: the id, the node, the owner, the name and the capabilities the
// node declared, the sha256 of the accept token, the time of the pairing, the
// generation and, when the owner asked for it, the time of that request.
//
// HOW IT IS READ AND WRITTEN. The way of the store of v1 (lib/vl-nodes/
// store.js, `loadStore` and `atomicWriteStore`), step by step: opened with
// O_NOFOLLOW and checked on the descriptor (a regular file, owned by the
// current user, no permission bit for group or other, at most 256 KiB);
// written to a temporary file opened with wx and 0600, fsync of the file,
// rename onto the file, chmod 0600, fsync of the directory; a directory that
// is a symlink or belongs to someone else is refused. Those functions are
// bound to the shape of vl-nodes.json (`atomicWriteStore` writes what
// `normalizeStore` returns), so they cannot serve another file: the steps are
// written here again, the same, and a test holds the two even.
//
// WHERE IT DIFFERS FROM v1, ON PURPOSE. v1 sanitizes the content: a record
// that is off is dropped and the store goes on. Here a store whose content is
// off is refused as a whole (`invalid VL enrollment store`). A record dropped
// on reading would answer 404 to a node that believes itself enrolled, and
// on the client a 404 on the poll is final: the node unpairs itself.
//
// THE GENERATION is on disk, per enrollment, and every call takes it from
// there: nothing is kept in memory between two calls. A broker that starts
// again finds the generation its node has seen, never a lower one (on the
// client a generation that goes back is a reason to stop: VL driver.rs). The
// only way to change it is `bumpGeneration`, which writes the stored value
// plus one.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { NODE_ID_RE, TOKEN_RE, timingSafeHex } = require('./store.js');
const enrollment = require('./enrollment.js');

const STORE_VERSION = 1;
const FILE_NAME = 'vl-enrollments.json';
// 256 records of about 400 bytes each stay far below MAX_STORE_BYTES.
const MAX_ENROLLMENTS = 256;
const MAX_STORE_BYTES = 256 * 1024;
const ENROLLMENT_ID_RE = /^[a-f0-9]{64}$/;
const RECORD_KEYS = Object.freeze([
  'enrollmentId', 'nodeId', 'ownerInstanceId', 'name', 'capabilities',
  'tokenHash', 'pairedAt', 'generation', 'unpairRequestedAt',
]);

function emptyStore() {
  return { version: STORE_VERSION, enrollments: [] };
}

function defaultPath(home) {
  return path.join(home, '.nexuscrew', FILE_NAME);
}

// The enrollments live beside the nodes: same directory, same owner.
function pathBeside(nodesFile) {
  return path.join(path.dirname(nodesFile), FILE_NAME);
}

function isHex(value, re) {
  return typeof value === 'string' && re.test(value);
}

function isAtLeast(value, minimum) {
  return Number.isSafeInteger(value) && value >= minimum;
}

function invalidStore() {
  const error = new Error('invalid VL enrollment store');
  error.code = 'VL_ENROLLMENTS_INVALID';
  return error;
}

// A record as it is on disk: the known keys and no other, every value in its
// contract shape. null when any of it fails.
function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length < RECORD_KEYS.length - 1 || keys.length > RECORD_KEYS.length) return null;
  if (keys.some((key) => !RECORD_KEYS.includes(key))) return null;
  const hasUnpairRequest = keys.includes('unpairRequestedAt');
  if (!isHex(raw.enrollmentId, ENROLLMENT_ID_RE) || !isHex(raw.nodeId, NODE_ID_RE)
    || !isHex(raw.ownerInstanceId, NODE_ID_RE) || !isHex(raw.tokenHash, TOKEN_RE)
    || !enrollment.validName(raw.name) || !enrollment.validCapabilities(raw.capabilities)
    || !isAtLeast(raw.pairedAt, 0) || !isAtLeast(raw.generation, 1)) return null;
  if (hasUnpairRequest && !isAtLeast(raw.unpairRequestedAt, 0)) return null;
  return {
    enrollmentId: raw.enrollmentId,
    nodeId: raw.nodeId,
    ownerInstanceId: raw.ownerInstanceId,
    name: raw.name,
    capabilities: [...raw.capabilities],
    tokenHash: raw.tokenHash,
    pairedAt: raw.pairedAt,
    generation: raw.generation,
    ...(hasUnpairRequest ? { unpairRequestedAt: raw.unpairRequestedAt } : {}),
  };
}

// The whole store, checked: throws on anything off. The id of a record has
// to be the one its node and its token hash derive, so a file cannot carry
// an id of its own.
function normalizeStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidStore();
  if (Object.keys(raw).some((key) => key !== 'version' && key !== 'enrollments')) {
    throw invalidStore();
  }
  if (raw.version !== STORE_VERSION || !Array.isArray(raw.enrollments)
    || raw.enrollments.length > MAX_ENROLLMENTS) throw invalidStore();
  const ids = new Set();
  const nodes = new Set();
  const records = [];
  for (const entry of raw.enrollments) {
    const record = normalizeRecord(entry);
    if (!record || ids.has(record.enrollmentId) || nodes.has(record.nodeId)) throw invalidStore();
    if (enrollment.enrollmentIdOfHash(record.nodeId, record.tokenHash) !== record.enrollmentId) {
      throw invalidStore();
    }
    ids.add(record.enrollmentId);
    nodes.add(record.nodeId);
    records.push(record);
  }
  return { version: STORE_VERSION, enrollments: records };
}

// The checks of the store of v1 on a file (store.js, `assertSafeFile`), with
// the name of this store in the error.
function ownedByCurrentUser(stat) {
  return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

function assertSafeFile(stat) {
  if (stat.isSymbolicLink() || !stat.isFile() || !ownedByCurrentUser(stat)
    || (stat.mode & 0o077) !== 0 || stat.size > MAX_STORE_BYTES) {
    throw new Error('unsafe VL enrollment store');
  }
}

// The store as it is on disk; an absent file is an empty store. Throws on a
// file that is not safe and on content that is off: nothing is repaired.
function loadEnrollments(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    assertSafeFile(fs.fstatSync(fd));
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } catch (_) {
      throw invalidStore();
    }
    return normalizeStore(raw);
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyStore();
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The write of the store of v1 (store.js, `atomicWriteStore`), on this file.
// The store is checked again before it is written.
function atomicWriteEnrollments(file, store) {
  // The store is checked before anything is made on disk: a store that is off
  // leaves nothing behind, not even the temporary file.
  const payload = `${JSON.stringify(normalizeStore(store), null, 2)}\n`;
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = fs.lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || !ownedByCurrentUser(dirStat)) {
    throw new Error('unsafe VL enrollment store directory');
  }
  fs.chmodSync(dir, 0o700);
  try {
    assertSafeFile(fs.lstatSync(file));
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, payload, { encoding: 'utf8' });
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
    try {
      const dirFd = fs.openSync(dir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch (_) {}
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw error;
  }
}

// What a caller may see: the record without the hash of the token, and the
// request to unpair as a fact instead of a time.
function redact(record) {
  return {
    enrollmentId: record.enrollmentId,
    nodeId: record.nodeId,
    ownerInstanceId: record.ownerInstanceId,
    name: record.name,
    capabilities: [...record.capabilities],
    pairedAt: record.pairedAt,
    generation: record.generation,
    unpairRequested: record.unpairRequestedAt !== undefined,
  };
}

function findEnrollment(store, enrollmentId) {
  return store.enrollments.find((record) => record.enrollmentId === enrollmentId) || null;
}

// A new enrollment. The node has to be new: an enrollment that exists is
// resumed by the node (VL enroll.rs, the resume that follows a lost join), it
// is never made twice. Nothing is written when the answer is a refusal.
function enroll(file, input, now = Date.now()) {
  const { ownerInstanceId, nodeId, name, capabilities, acceptToken } = input || {};
  if (!isHex(ownerInstanceId, NODE_ID_RE)) return { ok: false, code: 'invalid-owner' };
  if (!isHex(nodeId, NODE_ID_RE)) return { ok: false, code: 'invalid-node-id' };
  if (!isHex(acceptToken, TOKEN_RE)) return { ok: false, code: 'invalid-accept-token' };
  if (!enrollment.validName(name)) return { ok: false, code: 'invalid-name' };
  if (!enrollment.validCapabilities(capabilities)) return { ok: false, code: 'invalid-capabilities' };
  const store = loadEnrollments(file);
  if (store.enrollments.some((record) => record.nodeId === nodeId)) {
    return { ok: false, code: 'node-exists' };
  }
  if (store.enrollments.length >= MAX_ENROLLMENTS) return { ok: false, code: 'store-full' };
  const record = {
    enrollmentId: enrollment.enrollmentIdOf(nodeId, acceptToken),
    nodeId,
    ownerInstanceId,
    name,
    capabilities: [...capabilities],
    tokenHash: enrollment.acceptTokenHashOf(acceptToken),
    pairedAt: now,
    generation: 1,
  };
  store.enrollments.push(record);
  atomicWriteEnrollments(file, store);
  return { ok: true, enrollmentId: record.enrollmentId, enrollment: redact(record) };
}

// The enrollment of a node that presents its accept token, or null. The
// comparison of the hashes is the one of v1 (`timingSafeHex`).
function authenticate(file, credential) {
  const { nodeId, acceptToken } = credential || {};
  if (!isHex(nodeId, NODE_ID_RE) || !isHex(acceptToken, TOKEN_RE)) return null;
  const tokenHash = enrollment.acceptTokenHashOf(acceptToken);
  const record = loadEnrollments(file).enrollments.find((entry) => entry.nodeId === nodeId);
  return record && timingSafeHex(record.tokenHash, tokenHash) ? redact(record) : null;
}

function getEnrollment(file, enrollmentId) {
  if (!isHex(enrollmentId, ENROLLMENT_ID_RE)) return null;
  const record = findEnrollment(loadEnrollments(file), enrollmentId);
  return record ? redact(record) : null;
}

// Every enrollment, or the ones of one owner.
function listEnrollments(file, ownerInstanceId = null) {
  if (ownerInstanceId !== null && !isHex(ownerInstanceId, NODE_ID_RE)) return [];
  return loadEnrollments(file).enrollments
    .filter((record) => ownerInstanceId === null || record.ownerInstanceId === ownerInstanceId)
    .map(redact);
}

// The stored generation plus one, written before it is answered.
function bumpGeneration(file, enrollmentId) {
  if (!isHex(enrollmentId, ENROLLMENT_ID_RE)) return { ok: false, code: 'unknown-enrollment' };
  const store = loadEnrollments(file);
  const record = findEnrollment(store, enrollmentId);
  if (!record) return { ok: false, code: 'unknown-enrollment' };
  record.generation += 1;
  atomicWriteEnrollments(file, store);
  return { ok: true, generation: record.generation };
}

// The owner asks the node to unpair. Asked twice, the time of the first
// request stays.
function requestUnpair(file, enrollmentId, now = Date.now()) {
  if (!isHex(enrollmentId, ENROLLMENT_ID_RE)) return false;
  const store = loadEnrollments(file);
  const record = findEnrollment(store, enrollmentId);
  if (!record) return false;
  if (record.unpairRequestedAt === undefined) {
    record.unpairRequestedAt = now;
    atomicWriteEnrollments(file, store);
  }
  return true;
}

function removeEnrollment(file, enrollmentId) {
  if (!isHex(enrollmentId, ENROLLMENT_ID_RE)) return false;
  const store = loadEnrollments(file);
  const kept = store.enrollments.filter((record) => record.enrollmentId !== enrollmentId);
  if (kept.length === store.enrollments.length) return false;
  store.enrollments = kept;
  atomicWriteEnrollments(file, store);
  return true;
}

module.exports = {
  STORE_VERSION,
  FILE_NAME,
  MAX_ENROLLMENTS,
  MAX_STORE_BYTES,
  emptyStore,
  defaultPath,
  pathBeside,
  normalizeStore,
  loadEnrollments,
  atomicWriteEnrollments,
  enroll,
  authenticate,
  getEnrollment,
  listEnrollments,
  bumpGeneration,
  requestUnpair,
  removeEnrollment,
};

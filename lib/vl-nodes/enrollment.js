'use strict';

// The derivations of a VL node's v3 enrollment, in arithmetic only: no file,
// no process. The broker looks a node up by the id computed here on every
// poll, and the node computes the same id for itself (VL crates/vl-node/src/
// poll.rs, `enrollment_id`), so the two have to agree byte for byte:
//
//   enrollmentId = lowerhex(SHA256("nexuscrew-vl-enrollment-v1" NUL nodeId NUL
//                                  SHA256(utf8(acceptToken))))
//
// The inner digest enters as 32 raw bytes, not as its 64 hex characters, and
// the accept token enters only through it. The node id is 32 lowercase hex
// and the token 64, like the ids and the tokens of v1 (lib/vl-nodes/store.js);
// an input of any other shape gives null and no other encoding is tried,
// as on the client.

const crypto = require('node:crypto');
const { NODE_ID_RE, TOKEN_RE } = require('./store.js');

const ENROLLMENT_DOMAIN = 'nexuscrew-vl-enrollment-v1';
// What a node may declare it can do (VL enroll.rs, `CAPABILITIES_V3`).
const CAPABILITIES = Object.freeze(['status', 'health', 'version']);
const NAME_RE = /^[a-z0-9-]{1,32}$/;
const NUL = Buffer.from([0]);

function sha256(...parts) {
  const hash = crypto.createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function isContractNodeId(nodeId) {
  return typeof nodeId === 'string' && NODE_ID_RE.test(nodeId);
}

function isContractToken(token) {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

// The sha256 of the token text, as 64 lowercase hex: the only form in which
// the token is ever kept.
function acceptTokenHashOf(acceptToken) {
  if (!isContractToken(acceptToken)) return null;
  return sha256(Buffer.from(acceptToken, 'utf8')).toString('hex');
}

// The same derivation from the hash of the token, for a reader that has the
// hash and not the token: it can tell whether an id on disk is the one that
// its node and its hash derive. `tokenHash` has the shape of a token.
function enrollmentIdOfHash(nodeId, tokenHash) {
  if (!isContractNodeId(nodeId) || !isContractToken(tokenHash)) return null;
  return sha256(
    Buffer.from(ENROLLMENT_DOMAIN, 'utf8'),
    NUL,
    Buffer.from(nodeId, 'utf8'),
    NUL,
    Buffer.from(tokenHash, 'hex'),
  ).toString('hex');
}

function enrollmentIdOf(nodeId, acceptToken) {
  const tokenHash = acceptTokenHashOf(acceptToken);
  return tokenHash === null ? null : enrollmentIdOfHash(nodeId, tokenHash);
}

function validName(name) {
  return typeof name === 'string' && NAME_RE.test(name);
}

// A non-empty subset of the three, in the order the node gave it, without
// duplicates (VL enroll.rs, `validate_ack`).
function validCapabilities(capabilities) {
  if (!Array.isArray(capabilities) || capabilities.length === 0
    || capabilities.length > CAPABILITIES.length) return false;
  if (!capabilities.every((item) => typeof item === 'string' && CAPABILITIES.includes(item))) {
    return false;
  }
  return new Set(capabilities).size === capabilities.length;
}

module.exports = {
  ENROLLMENT_DOMAIN,
  CAPABILITIES,
  acceptTokenHashOf,
  enrollmentIdOf,
  enrollmentIdOfHash,
  validName,
  validCapabilities,
};

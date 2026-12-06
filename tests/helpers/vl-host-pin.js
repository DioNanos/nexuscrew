'use strict';
require('./vl-tmpdir-guard.cjs'); // per-process TMPDIR guard (direct node --test runs)
// Shared host-derived VL claim pin helper for isolated test runs.
// Reads the release manifest from disk (never importing vl-roots.js at load
// time so preload can populate require.cache before vl-roots reads it) and
// derives flock source/sha256/version from the runner host while preserving
// the release manifest's schema version and helper sha256.
const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MANIFEST_PATH = path.resolve(__dirname, '..', '..', 'lib', 'fleet', 'vl-claim-pin-manifest.json');
const PRELOAD_MARK = Symbol.for('nexuscrew.test.vlHostPinPreloaded');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function trovaFlockHost({ env = process.env, fallback = '/usr/bin/flock' } = {}) {
  const dirs = String((env && env.PATH) || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidato = path.join(dir, 'flock');
    try {
      const st = fs.statSync(candidato);
      if (st.isFile() && (st.mode & 0o111) !== 0) {
        try { return fs.realpathSync(candidato); } catch (_) { return candidato; }
      }
    } catch (_) { /* continue scanning PATH */ }
  }
  if (typeof fallback === 'string' && fallback) {
    try {
      const st = fs.statSync(fallback);
      if (st.isFile() && (st.mode & 0o111) !== 0) return fallback;
    } catch (_) { /* fallback absent */ }
  }
  return null;
}

function leggiVersioneFlockHost(bin) {
  if (typeof bin !== 'string' || !bin) return '';
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', shell: false, timeout: 2000 });
  if (r.error) return '';
  const testo = `${r.stdout || ''}\n${r.stderr || ''}`;
  const m = testo.match(/util-linux\s+(\d+\.\d+\.\d+)/);
  return m ? m[1] : '';
}

function caricaManifestSuDisco(manifestPath = MANIFEST_PATH) {
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

function costruisciManifestHost({
  baseManifest = null,
  manifestPath = MANIFEST_PATH,
  flockSource = null,
  env = process.env,
  platform = `${process.platform}-${process.arch}`,
} = {}) {
  const raw = baseManifest ? JSON.parse(JSON.stringify(baseManifest)) : caricaManifestSuDisco(manifestPath);
  const fallback = raw && raw.flock && typeof raw.flock.source === 'string' ? raw.flock.source : '/usr/bin/flock';
  const src = flockSource || trovaFlockHost({ env, fallback });
  if (!src) return null;
  let buf;
  try { buf = fs.readFileSync(src); } catch (_) { return null; }
  const version = leggiVersioneFlockHost(src);
  if (!version) return null;
  return {
    v: raw.v,
    platform,
    flock: {
      source: src,
      sha256: sha256(buf),
      version,
    },
    helper: { sha256: raw.helper && raw.helper.sha256 },
  };
}

function pinSistemaHost({
  manifestPath = MANIFEST_PATH,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const raw = caricaManifestSuDisco(manifestPath);
  const src = raw && raw.flock && raw.flock.source;
  const buf = fs.readFileSync(src);
  return {
    v: 2,
    schema: 'vl-claim-pin-local',
    provenance: 'operator-provisioned',
    platform: { platform, arch },
    components: {
      flock: { source: src, sha256: sha256(buf), version: leggiVersioneFlockHost(src) },
    },
    helper: { sha256: raw.helper.sha256 },
    ts: 1700000000,
    by: 'test-host',
  };
}

function installaPreloadManifestHost(opts = {}) {
  try {
    const requestedPath = path.resolve(opts.manifestPath || MANIFEST_PATH);
    let cacheKey;
    try { cacheKey = require.resolve(requestedPath); } catch (_) { cacheKey = requestedPath; }
    const platform = opts.platform || `${process.platform}-${process.arch}`;
    if (!platform.startsWith('linux-')) {
      return { installed: false, reason: 'non-linux', cacheKey };
    }
    const cache = opts.requireCache || require.cache;
    const raw = caricaManifestSuDisco(requestedPath);
    const derived = costruisciManifestHost({
      baseManifest: raw,
      flockSource: opts.flockSource || null,
      env: opts.env || process.env,
      platform,
    });
    if (!derived) return { installed: false, reason: 'no-flock', cacheKey };
    const existing = cache[cacheKey];
    if (existing && existing.loaded && existing.exports && existing.exports[PRELOAD_MARK] === true
      && existing.exports.flock
      && existing.exports.flock.source === derived.flock.source
      && existing.exports.flock.sha256 === derived.flock.sha256
      && existing.exports.flock.version === derived.flock.version) {
      return { installed: true, idempotent: true, cacheKey, manifest: existing.exports };
    }
    Object.defineProperty(derived, PRELOAD_MARK, { value: true, enumerable: false });
    const mod = new Module(cacheKey);
    mod.filename = cacheKey;
    mod.loaded = true;
    mod.exports = derived;
    cache[cacheKey] = mod;
    return { installed: true, idempotent: false, cacheKey, manifest: derived };
  } catch (_) {
    return { installed: false, reason: 'error' };
  }
}

module.exports = {
  MANIFEST_PATH,
  PRELOAD_MARK,
  sha256,
  trovaFlockHost,
  leggiVersioneFlockHost,
  caricaManifestSuDisco,
  costruisciManifestHost,
  pinSistemaHost,
  installaPreloadManifestHost,
};

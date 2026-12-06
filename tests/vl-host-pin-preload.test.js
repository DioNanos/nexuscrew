'use strict';
// Contract tests for the VL host-pin test preload module:
// (a) with a fake flock binary in tmpdir ahead on PATH, the preloaded manifest
//     in require.cache carries the fake flock's source/sha256/version while
//     preserving v and helper.sha256 from the repository manifest on disk;
// (b) without flock (or on non-Linux platforms), require.cache stays untouched,
//     no exception is thrown, and stdio remains completely silent;
// (c) loading/calling the preload twice is idempotent.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  MANIFEST_PATH,
  sha256,
  caricaManifestSuDisco,
  installaPreloadManifestHost,
} = require('./helpers/vl-host-pin.js');

const PRELOAD_PATH = path.resolve(__dirname, 'helpers', 'vl-host-pin-preload.cjs');

function mkTmp(t, prefix = 'nc-preload-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('preload (a): fake flock in tmpdir populates require.cache with fake sha/version and real helper/v, silent stdio', (t) => {
  const tmpBin = mkTmp(t, 'nc-preload-bin-');
  const fakeFlock = path.join(tmpBin, 'flock');
  fs.writeFileSync(fakeFlock, '#!/bin/sh\necho "flock from util-linux 2.41.9"\n', { mode: 0o755 });
  fs.chmodSync(fakeFlock, 0o755);
  const expectedFlockSha = sha256(fs.readFileSync(fakeFlock));
  const diskManifest = caricaManifestSuDisco(MANIFEST_PATH);

  // Unit check against an isolated cache object.
  const fakeCache = {};
  const res = installaPreloadManifestHost({
    requireCache: fakeCache,
    env: { PATH: tmpBin },
    platform: 'linux-x64',
  });
  assert.equal(res.installed, true);
  assert.equal(res.idempotent, false);
  const cached = fakeCache[res.cacheKey].exports;
  assert.deepEqual(Object.keys(cached).sort(), ['flock', 'helper', 'platform', 'v']);
  assert.equal(cached.v, diskManifest.v);
  assert.equal(cached.helper.sha256, diskManifest.helper.sha256);
  assert.equal(cached.flock.source, fakeFlock);
  assert.equal(cached.flock.sha256, expectedFlockSha);
  assert.equal(cached.flock.version, '2.41.9');

  // Subprocess check with real Node --require preload: silent stdout/stderr, exact manifest returned.
  const child = spawnSync(process.execPath, [
    '--require', PRELOAD_PATH,
    '-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(MANIFEST_PATH)})));`,
  ], {
    env: { PATH: `${tmpBin}:/usr/bin:/bin` },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '', 'preload must emit nothing on stderr');
  const parsed = JSON.parse(child.stdout);
  assert.deepEqual(Object.keys(parsed).sort(), ['flock', 'helper', 'platform', 'v']);
  assert.equal(parsed.v, diskManifest.v);
  assert.equal(parsed.helper.sha256, diskManifest.helper.sha256);
  assert.equal(parsed.flock.source, fakeFlock);
  assert.equal(parsed.flock.sha256, expectedFlockSha);
  assert.equal(parsed.flock.version, '2.41.9');
});

test('preload (b): missing flock or non-Linux platform leaves require.cache untouched and never throws', (t) => {
  const emptyDir = mkTmp(t, 'nc-preload-empty-');
  const tempManifest = path.join(emptyDir, 'manifest.json');
  const diskManifest = caricaManifestSuDisco(MANIFEST_PATH);
  fs.writeFileSync(tempManifest, JSON.stringify({
    ...diskManifest,
    flock: { ...diskManifest.flock, source: path.join(emptyDir, 'missing-flock') },
  }));

  const cacheMissing = {};
  const rMissing = installaPreloadManifestHost({
    manifestPath: tempManifest,
    requireCache: cacheMissing,
    env: { PATH: emptyDir },
    platform: 'linux-x64',
  });
  assert.equal(rMissing.installed, false);
  assert.deepEqual(Object.keys(cacheMissing), []);

  const cacheMac = {};
  const rMac = installaPreloadManifestHost({
    requireCache: cacheMac,
    env: { PATH: emptyDir },
    platform: 'darwin-arm64',
  });
  assert.equal(rMac.installed, false);
  assert.equal(rMac.reason, 'non-linux');
  assert.deepEqual(Object.keys(cacheMac), []);

  const cacheTermux = {};
  const rTermux = installaPreloadManifestHost({
    requireCache: cacheTermux,
    env: { PATH: emptyDir },
    platform: 'android-arm64',
  });
  assert.equal(rTermux.installed, false);
  assert.deepEqual(Object.keys(cacheTermux), []);
});

test('preload (c): idempotent when invoked twice on the same cache', (t) => {
  const tmpBin = mkTmp(t, 'nc-preload-idem-');
  const fakeFlock = path.join(tmpBin, 'flock');
  fs.writeFileSync(fakeFlock, '#!/bin/sh\necho "flock from util-linux 2.41.9"\n', { mode: 0o755 });
  fs.chmodSync(fakeFlock, 0o755);

  const fakeCache = {};
  const first = installaPreloadManifestHost({
    requireCache: fakeCache,
    env: { PATH: tmpBin },
    platform: 'linux-x64',
  });
  const second = installaPreloadManifestHost({
    requireCache: fakeCache,
    env: { PATH: tmpBin },
    platform: 'linux-x64',
  });
  assert.equal(first.installed, true);
  assert.equal(first.idempotent, false);
  assert.equal(second.installed, true);
  assert.equal(second.idempotent, true);
  assert.strictEqual(second.manifest, first.manifest);
});

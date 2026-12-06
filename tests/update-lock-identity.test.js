'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const core = require('../lib/update/core.js');
const startLock = require('../lib/update/start-lock.js');

const BOOT_A = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const BOOT_B = '11111111-2222-4333-8444-555555555555';
const BOOT_UPPER = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
const DARWIN_T1_LINE = 'S Fri Nov 20 10:00:00 2026\n';
const DARWIN_T1_SEC = Date.UTC(2026, 10, 20, 10, 0, 0) / 1000;
const DARWIN_T2_LINE = 'S Fri Nov 20 10:05:00 2026\n';
const DARWIN_T2_SEC = Date.UTC(2026, 10, 20, 10, 5, 0) / 1000;

function mkTmpDir(t, prefix = 'nc-upd-lock-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeProcStat(pid, state, starttime) {
  const zeros = Array(18).fill('0').join(' ');
  return `${pid} (node) ${state} ${zeros} ${starttime} 0 0\n`;
}

function fakeLinuxFs(pidMap, bootId = BOOT_A) {
  return {
    existsSync: (p) => (p === '/proc/self/stat' ? true : fs.existsSync(p)),
    readFileSync: (p, enc) => {
      if (p === '/proc/sys/kernel/random/boot_id') return `${bootId}\n`;
      const m = /^\/proc\/(\d+)\/stat$/.exec(p);
      if (m) {
        const pid = Number(m[1]);
        if (Object.prototype.hasOwnProperty.call(pidMap, pid)) {
          const entry = pidMap[pid];
          if (entry instanceof Error) throw entry;
          return makeProcStat(pid, entry.state || 'S', entry.starttime);
        }
        const err = new Error('No such file');
        err.code = 'ENOENT';
        throw err;
      }
      return fs.readFileSync(p, enc);
    },
  };
}

// --- core.js tests ----------------------------------------------------------

test('core.js: acquireUpdateLock writes additive v2 fields on linux and darwin', (t) => {
  const dir = mkTmpDir(t);
  const linuxFile = path.join(dir, 'linux.lock');
  const linuxRes = core.acquireUpdateLock(linuxFile, process.pid, 'tok-linux', {
    platform: 'linux',
    fs: fakeLinuxFs({ [process.pid]: { starttime: 424242 } }, BOOT_A),
  });
  assert.equal(linuxRes.ok, true);
  const linuxLock = core.readLock(linuxFile);
  assert.equal(linuxLock.v, 2);
  assert.equal(linuxLock.pid, process.pid);
  assert.equal(linuxLock.token, 'tok-linux');
  assert.deepEqual(linuxLock.processStartV2, { v: 1, platform: 'linux', value: 424242 });
  assert.equal(linuxLock.bootId, BOOT_A);
  assert.deepEqual(linuxLock.identity, {
    v: 1,
    platform: 'linux',
    unit: 'ticks',
    starttime: 424242,
    bootId: BOOT_A,
  });

  const darwinFile = path.join(dir, 'darwin.lock');
  const darwinRes = core.acquireUpdateLock(darwinFile, 54321, 'tok-darwin', {
    platform: 'darwin',
    kill0: () => {},
    execPs: () => ({ status: 0, stdout: DARWIN_T1_LINE }),
    execSysctl: () => ({ status: 0, stdout: `${BOOT_UPPER}\n` }),
  });
  assert.equal(darwinRes.ok, true);
  const darwinLock = core.readLock(darwinFile);
  assert.equal(darwinLock.v, 2);
  assert.equal(darwinLock.pid, 54321);
  assert.deepEqual(darwinLock.processStartV2, { v: 1, platform: 'darwin', value: DARWIN_T1_SEC });
  assert.equal(darwinLock.bootId, BOOT_A);
  assert.deepEqual(darwinLock.identity, {
    v: 1,
    platform: 'darwin',
    unit: 'epoch-sec',
    starttime: DARWIN_T1_SEC,
    bootId: BOOT_A,
  });
});

test('core.js: legacy v1 lock with alive PID stays in conflict (fail-closed)', (t) => {
  const dir = mkTmpDir(t);
  const file = path.join(dir, 'update.lock');
  fs.writeFileSync(file, `${JSON.stringify({ pid: process.pid, token: 'legacy-1', createdAt: Date.now() })}\n`, { mode: 0o600 });

  const res = core.acquireUpdateLock(file, process.pid, 'new-tok', {
    platform: 'linux',
    fs: fakeLinuxFs({ [process.pid]: { starttime: 100 } }, BOOT_B),
  });
  assert.equal(res.ok, false);
  assert.equal(res.current.token, 'legacy-1');
  assert.equal(core.readLock(file).token, 'legacy-1');
});

test('core.js: v2 lock with different bootId recovers on linux and darwin', (t) => {
  const dir = mkTmpDir(t);

  // Linux: old bootId BOOT_A, current bootId BOOT_B, even if PID is alive
  const fLinux = path.join(dir, 'boot-linux.lock');
  fs.writeFileSync(fLinux, `${JSON.stringify({
    v: 2,
    pid: process.pid,
    token: 'old-linux',
    createdAt: Date.now(),
    processStartV2: { v: 1, platform: 'linux', value: 500 },
    bootId: BOOT_A,
    identity: { v: 1, platform: 'linux', unit: 'ticks', starttime: 500, bootId: BOOT_A },
  })}\n`, { mode: 0o600 });

  const rLinux = core.acquireUpdateLock(fLinux, process.pid, 'new-linux', {
    platform: 'linux',
    fs: fakeLinuxFs({ [process.pid]: { starttime: 500 } }, BOOT_B),
  });
  assert.equal(rLinux.ok, true);
  assert.equal(core.readLock(fLinux).token, 'new-linux');
  assert.equal(core.readLock(fLinux).bootId, BOOT_B);

  // Darwin: old bootId BOOT_A, current sysctl returns BOOT_B
  const fDarwin = path.join(dir, 'boot-darwin.lock');
  fs.writeFileSync(fDarwin, `${JSON.stringify({
    v: 2,
    pid: 7777,
    token: 'old-darwin',
    createdAt: Date.now(),
    processStartV2: { v: 1, platform: 'darwin', value: DARWIN_T1_SEC },
    bootId: BOOT_A,
    identity: { v: 1, platform: 'darwin', unit: 'epoch-sec', starttime: DARWIN_T1_SEC, bootId: BOOT_A },
  })}\n`, { mode: 0o600 });

  const rDarwin = core.acquireUpdateLock(fDarwin, 8888, 'new-darwin', {
    platform: 'darwin',
    kill0: () => {},
    execPs: () => ({ status: 0, stdout: DARWIN_T1_LINE }),
    execSysctl: () => ({ status: 0, stdout: `${BOOT_B}\n` }),
  });
  assert.equal(rDarwin.ok, true);
  assert.equal(core.readLock(fDarwin).token, 'new-darwin');
  assert.equal(core.readLock(fDarwin).bootId, BOOT_B);
});

test('core.js: same birth and same boot causes conflict; PID reuse recovers', (t) => {
  const dir = mkTmpDir(t);
  const file = path.join(dir, 'reuse.lock');
  fs.writeFileSync(file, `${JSON.stringify({
    v: 2,
    pid: 7777,
    token: 'orig',
    createdAt: Date.now(),
    processStartV2: { v: 1, platform: 'darwin', value: DARWIN_T1_SEC },
    bootId: BOOT_A,
    identity: { v: 1, platform: 'darwin', unit: 'epoch-sec', starttime: DARWIN_T1_SEC, bootId: BOOT_A },
  })}\n`, { mode: 0o600 });

  // Same starttime and same boot -> conflict
  const conflict = core.acquireUpdateLock(file, 8888, 'second', {
    platform: 'darwin',
    kill0: () => {},
    execPs: () => ({ status: 0, stdout: DARWIN_T1_LINE }),
    execSysctl: () => ({ status: 0, stdout: `${BOOT_A}\n` }),
  });
  assert.equal(conflict.ok, false);
  assert.equal(core.readLock(file).token, 'orig');

  // Different starttime (PID reuse) on same boot -> recovery
  const recovered = core.acquireUpdateLock(file, 8888, 'third', {
    platform: 'darwin',
    kill0: () => {},
    execPs: () => ({ status: 0, stdout: DARWIN_T2_LINE }),
    execSysctl: () => ({ status: 0, stdout: `${BOOT_A}\n` }),
  });
  assert.equal(recovered.ok, true);
  assert.equal(core.readLock(file).token, 'third');
  assert.equal(core.readLock(file).processStartV2.value, DARWIN_T2_SEC);
});

test('core.js: non-comparable or indeterminate identity stays in conflict and never recovers', (t) => {
  const dir = mkTmpDir(t);
  const cases = [
    {
      name: 'identity with future schema version v=2',
      lock: {
        v: 2, pid: 7777, token: 't1', createdAt: Date.now(),
        bootId: BOOT_A,
        identity: { v: 2, platform: 'linux', unit: 'ticks', starttime: 1, bootId: BOOT_A },
      },
      opts: { platform: 'linux', fs: fakeLinuxFs({ 7777: { starttime: 999 } }, BOOT_B) },
    },
    {
      name: 'cross-platform darwin lock evaluated on linux',
      lock: {
        v: 2, pid: 7777, token: 't2', createdAt: Date.now(),
        processStartV2: { v: 1, platform: 'darwin', value: DARWIN_T1_SEC },
        bootId: BOOT_A,
        identity: { v: 1, platform: 'darwin', unit: 'epoch-sec', starttime: DARWIN_T1_SEC, bootId: BOOT_A },
      },
      opts: { platform: 'linux', fs: fakeLinuxFs({ 7777: { starttime: 999 } }, BOOT_B) },
    },
    {
      name: 'identity with mismatched unit on linux',
      lock: {
        v: 2, pid: 7777, token: 't3', createdAt: Date.now(),
        bootId: BOOT_A,
        identity: { v: 1, platform: 'linux', unit: 'epoch-sec', starttime: 1, bootId: BOOT_A },
      },
      opts: { platform: 'linux', fs: fakeLinuxFs({ 7777: { starttime: 999 } }, BOOT_B) },
    },
    {
      name: 'processStartV2 with invalid version v=9',
      lock: {
        v: 2, pid: 7777, token: 't4', createdAt: Date.now(),
        processStartV2: { v: 9, platform: 'linux', value: 1 },
        bootId: BOOT_A,
      },
      opts: { platform: 'linux', fs: fakeLinuxFs({ 7777: { starttime: 999 } }, BOOT_B) },
    },
    {
      name: 'uppercase / malformed bootId on record',
      lock: {
        v: 2, pid: 7777, token: 't5', createdAt: Date.now(),
        bootId: BOOT_UPPER,
      },
      opts: { platform: 'linux', fs: fakeLinuxFs({ 7777: { starttime: 999 } }, BOOT_B) },
    },
    {
      name: 'current bootId unreadable (null)',
      lock: {
        v: 2, pid: 7777, token: 't6', createdAt: Date.now(),
        bootId: BOOT_A,
      },
      opts: {
        platform: 'linux',
        bootIdImpl: () => null,
        identitaProcImpl: () => ({ esito: 'presente', nascita: 100 }),
      },
    },
    {
      name: 'inconsistent top-level bootId vs identity.bootId',
      lock: {
        v: 2, pid: 7777, token: 't7', createdAt: Date.now(),
        bootId: BOOT_A,
        identity: { v: 1, platform: 'linux', unit: 'ticks', bootId: '22222222-3333-4444-8555-666666666666' },
      },
      opts: { platform: 'linux', fs: fakeLinuxFs({ 7777: { starttime: 999 } }, BOOT_B) },
    },
    {
      name: 'inconsistent processStartV2.value vs identity.starttime',
      lock: {
        v: 2, pid: 7777, token: 't8', createdAt: Date.now(),
        processStartV2: { v: 1, platform: 'linux', value: 100 },
        identity: { v: 1, platform: 'linux', unit: 'ticks', starttime: 200 },
      },
      opts: { platform: 'linux', fs: fakeLinuxFs({ 7777: { starttime: 999 } }, BOOT_A) },
    },
    {
      name: 'darwin ps timeout/indeterminate with kill0 EPERM',
      lock: {
        v: 2, pid: 7777, token: 't9', createdAt: Date.now(),
        processStartV2: { v: 1, platform: 'darwin', value: DARWIN_T1_SEC },
        bootId: BOOT_A,
        identity: { v: 1, platform: 'darwin', unit: 'epoch-sec', starttime: DARWIN_T1_SEC, bootId: BOOT_A },
      },
      opts: {
        platform: 'darwin',
        kill0: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; },
        execPs: () => ({ status: null, stdout: '', signal: 'SIGTERM', error: new Error('timeout') }),
        execSysctl: () => ({ status: 0, stdout: `${BOOT_A}\n` }),
      },
    },
  ];

  for (const c of cases) {
    const file = path.join(dir, `${c.lock.token}.lock`);
    fs.writeFileSync(file, `${JSON.stringify(c.lock)}\n`, { mode: 0o600 });
    const res = core.acquireUpdateLock(file, 9999, 'contender', c.opts);
    assert.equal(res.ok, false, `expected conflict for: ${c.name}`);
    assert.equal(core.readLock(file).token, c.lock.token, `lock must remain intact for: ${c.name}`);
  }
});

test('core.js: adoptUpdateLock rewrites identity for the adopted PID and clears stale birth if unreadable', (t) => {
  const dir = mkTmpDir(t);
  const file = path.join(dir, 'adopt.lock');
  const acq = core.acquireUpdateLock(file, 1001, 'adopt-tok', {
    platform: 'linux',
    fs: fakeLinuxFs({ 1001: { starttime: 11111 } }, BOOT_A),
  });
  assert.equal(acq.ok, true);
  assert.equal(core.readLock(file).processStartV2.value, 11111);

  // Wrong token is rejected without changing the lock
  assert.equal(core.adoptUpdateLock(file, 'wrong-tok', 2002, {
    platform: 'linux',
    fs: fakeLinuxFs({ 2002: { starttime: 22222 } }, BOOT_A),
  }), false);
  assert.equal(core.readLock(file).pid, 1001);

  // Valid token rewrites pid, processStartV2 and identity for the adopted PID
  assert.equal(core.adoptUpdateLock(file, 'adopt-tok', 2002, {
    platform: 'linux',
    fs: fakeLinuxFs({ 2002: { starttime: 22222 } }, BOOT_A),
  }), true);
  const adopted = core.readLock(file);
  assert.equal(adopted.pid, 2002);
  assert.equal(adopted.token, 'adopt-tok');
  assert.ok(Number.isFinite(adopted.adoptedAt));
  assert.deepEqual(adopted.processStartV2, { v: 1, platform: 'linux', value: 22222 });
  assert.deepEqual(adopted.identity, {
    v: 1, platform: 'linux', unit: 'ticks', starttime: 22222, bootId: BOOT_A,
  });

  // If the new PID's birth is unreadable, old birth fields must NOT linger
  assert.equal(core.adoptUpdateLock(file, 'adopt-tok', 3003, {
    platform: 'linux',
    bootIdImpl: () => BOOT_A,
    identitaProcImpl: () => ({ esito: 'indeterminata', nascita: null }),
  }), true);
  const adoptedUnknown = core.readLock(file);
  assert.equal(adoptedUnknown.pid, 3003);
  assert.equal(adoptedUnknown.processStartV2, undefined);
  assert.equal(adoptedUnknown.identity.starttime, undefined);
  assert.equal(adoptedUnknown.bootId, BOOT_A);
});

test('core.js: token re-check before unlink prevents removing a concurrently replaced lock', (t) => {
  const dir = mkTmpDir(t);

  // Race 1: stale lock replaced by a live contender before unlink
  const f1 = path.join(dir, 'race-stale.lock');
  fs.writeFileSync(f1, `${JSON.stringify({
    v: 2, pid: 7777, token: 'stale-tok', createdAt: Date.now(),
    bootId: BOOT_A,
    identity: { v: 1, platform: 'linux', unit: 'ticks', starttime: 10, bootId: BOOT_A },
  })}\n`, { mode: 0o600 });

  const r1 = core.acquireUpdateLock(f1, 9001, 'late-tok', {
    platform: 'linux',
    fs: fakeLinuxFs({ 7777: { starttime: 10 }, 8000: { starttime: 80 }, 9001: { starttime: 90 } }, BOOT_B),
    onBeforeUnlink: () => {
      // Winner atomically replaces the lock with a fresh live token on BOOT_B
      fs.writeFileSync(f1, `${JSON.stringify({
        v: 2, pid: 8000, token: 'winner-tok', createdAt: Date.now(),
        processStartV2: { v: 1, platform: 'linux', value: 80 },
        bootId: BOOT_B,
        identity: { v: 1, platform: 'linux', unit: 'ticks', starttime: 80, bootId: BOOT_B },
      })}\n`, { mode: 0o600 });
    },
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.current.token, 'winner-tok');
  assert.equal(core.readLock(f1).token, 'winner-tok', 'winner lock must never be unlinked');

  // Race 2: corrupt lock replaced by a live contender before unlink
  const f2 = path.join(dir, 'race-corrupt.lock');
  fs.writeFileSync(f2, '{not valid json', { mode: 0o600 });
  const r2 = core.acquireUpdateLock(f2, 9001, 'late-tok-2', {
    platform: 'linux',
    fs: fakeLinuxFs({ 8000: { starttime: 80 }, 9001: { starttime: 90 } }, BOOT_B),
    onBeforeUnlink: () => {
      fs.writeFileSync(f2, `${JSON.stringify({
        v: 2, pid: 8000, token: 'winner-2', createdAt: Date.now(),
        processStartV2: { v: 1, platform: 'linux', value: 80 },
        bootId: BOOT_B,
        identity: { v: 1, platform: 'linux', unit: 'ticks', starttime: 80, bootId: BOOT_B },
      })}\n`, { mode: 0o600 });
    },
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.current.token, 'winner-2');
  assert.equal(core.readLock(f2).token, 'winner-2');
});

// --- start-lock.js tests ----------------------------------------------------

test('start-lock.js: writes additive v2 fields on linux and darwin', (t) => {
  const homeLinux = mkTmpDir(t, 'nc-sl-linux-');
  const hLinux = startLock.acquireStartLock({
    home: homeLinux,
    label: 'test-linux',
    impl: {
      platform: 'linux',
      fs: fakeLinuxFs({ [process.pid]: { starttime: 33333 } }, BOOT_A),
    },
  });
  try {
    const meta = startLock.readLock(startLock.lockPath(homeLinux));
    assert.equal(meta.v, 2);
    assert.equal(meta.pid, process.pid);
    assert.equal(meta.label, 'test-linux');
    assert.equal(meta.processStart, 'linux:33333');
    assert.deepEqual(meta.processStartV2, { v: 1, platform: 'linux', value: 33333 });
    assert.equal(meta.bootId, BOOT_A);
    assert.deepEqual(meta.identity, {
      v: 1, platform: 'linux', unit: 'ticks', starttime: 33333, bootId: BOOT_A,
    });
  } finally {
    hLinux.release();
  }

  const homeDarwin = mkTmpDir(t, 'nc-sl-darwin-');
  const hDarwin = startLock.acquireStartLock({
    home: homeDarwin,
    label: 'test-darwin',
    impl: {
      platform: 'darwin',
      kill0: () => {},
      execPs: () => ({ status: 0, stdout: DARWIN_T1_LINE }),
      execSysctl: () => ({ status: 0, stdout: `${BOOT_UPPER}\n` }),
    },
  });
  try {
    const meta = startLock.readLock(startLock.lockPath(homeDarwin));
    assert.equal(meta.v, 2);
    assert.equal(meta.pid, process.pid);
    assert.deepEqual(meta.processStartV2, { v: 1, platform: 'darwin', value: DARWIN_T1_SEC });
    assert.equal(meta.bootId, BOOT_A);
    assert.deepEqual(meta.identity, {
      v: 1, platform: 'darwin', unit: 'epoch-sec', starttime: DARWIN_T1_SEC, bootId: BOOT_A,
    });
  } finally {
    hDarwin.release();
  }
});

test('start-lock.js: TTL remains anti-deadlock even with live owner and matching identity; bootId/processStartV2 mismatch anticipates recovery before TTL', (t) => {
  const now = 1_000_000;
  const ttlMs = 60_000;
  const fresh = now - 1_000;
  const expired = now - ttlMs - 1;

  const darwinImpl = {
    platform: 'darwin',
    kill0: () => {},
    execPs: () => ({ status: 0, stdout: DARWIN_T1_LINE }),
    execSysctl: () => ({ status: 0, stdout: `${BOOT_A}\n` }),
  };

  const matchingMeta = {
    v: 2,
    pid: 7777,
    token: 'live-tok',
    createdAt: fresh,
    processStartV2: { v: 1, platform: 'darwin', value: DARWIN_T1_SEC },
    bootId: BOOT_A,
    identity: { v: 1, platform: 'darwin', unit: 'epoch-sec', starttime: DARWIN_T1_SEC, bootId: BOOT_A },
  };

  // Before TTL with matching identity -> NOT stale
  assert.equal(startLock.isStale(matchingMeta, now, ttlMs, darwinImpl), false);

  // Past TTL with live owner AND matching identity -> STILL stale (anti-deadlock preserved)
  assert.equal(startLock.isStale({ ...matchingMeta, createdAt: expired }, now, ttlMs, darwinImpl), true);

  // Before TTL with different bootId -> stale (anticipated recovery)
  assert.equal(startLock.isStale(matchingMeta, now, ttlMs, {
    ...darwinImpl,
    execSysctl: () => ({ status: 0, stdout: `${BOOT_B}\n` }),
  }), true);

  // Before TTL with processStartV2 mismatch (PID reuse) -> stale (anticipated recovery)
  assert.equal(startLock.isStale(matchingMeta, now, ttlMs, {
    ...darwinImpl,
    execPs: () => ({ status: 0, stdout: DARWIN_T2_LINE }),
  }), true);

  // Before TTL with non-comparable identity (cross-platform, bad version, legacy ps:, indeterminate ps) -> NOT stale
  assert.equal(startLock.isStale({
    ...matchingMeta,
    processStartV2: { v: 1, platform: 'linux', value: 123 },
    identity: { v: 1, platform: 'linux', unit: 'ticks', starttime: 123, bootId: BOOT_A },
  }, now, ttlMs, {
    ...darwinImpl,
    execSysctl: () => ({ status: 0, stdout: `${BOOT_B}\n` }),
  }), false);

  assert.equal(startLock.isStale({
    pid: 7777,
    token: 'legacy-ps',
    createdAt: fresh,
    processStart: 'ps:Thu Nov 19 09:00:00 2026',
  }, now, ttlMs, darwinImpl), false, 'legacy ps: prefix must not trigger early stale recovery');

  assert.equal(startLock.isStale(matchingMeta, now, ttlMs, {
    platform: 'darwin',
    kill0: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; },
    execPs: () => ({ status: null, stdout: '', signal: 'SIGTERM', error: new Error('timeout') }),
    execSysctl: () => ({ status: 0, stdout: `${BOOT_A}\n` }),
  }), false, 'indeterminate ps with EPERM must stay fail-closed before TTL');

  // End-to-end acquireStartLock recovers early before TTL on bootId mismatch
  const home = mkTmpDir(t, 'nc-sl-boot-');
  const lockFile = startLock.lockPath(home);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(lockFile, `${JSON.stringify(matchingMeta)}\n`, { mode: 0o600 });

  const h = startLock.acquireStartLock({
    home,
    ttlMs,
    waitMs: 500,
    label: 'post-reboot',
    impl: {
      ...darwinImpl,
      now: () => now,
      execSysctl: () => ({ status: 0, stdout: `${BOOT_B}\n` }),
    },
  });
  try {
    const recovered = startLock.readLock(lockFile);
    assert.equal(recovered.label, 'post-reboot');
    assert.equal(recovered.bootId, BOOT_B);
  } finally {
    h.release();
  }
});

test('start-lock.js: corrupt, symlink, and absent lock follow existing semantics', (t) => {
  const home = mkTmpDir(t, 'nc-sl-corrupt-');
  const file = startLock.lockPath(home);
  assert.equal(startLock.readLock(file), null);
  assert.equal(startLock.isStale(null, Date.now(), 60_000), true);

  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const target = path.join(home, 'target.txt');
  fs.writeFileSync(target, 'not-a-lock');
  fs.symlinkSync(target, file);
  const symMeta = startLock.readLock(file);
  assert.deepEqual(symMeta, { corrupt: true });
  assert.equal(startLock.isStale(symMeta, Date.now(), 60_000), true);
});

// --- Linux & Android invariance spy -----------------------------------------

test('invariance (linux/android): update locks never spawn ps or sysctl', (t) => {
  const origExecFileSync = childProcess.execFileSync;
  let execFileSyncCalls = 0;
  childProcess.execFileSync = (...args) => {
    execFileSyncCalls += 1;
    return origExecFileSync(...args);
  };
  t.after(() => { childProcess.execFileSync = origExecFileSync; });

  for (const platform of ['linux', 'android']) {
    const dir = mkTmpDir(t, `nc-inv-${platform}-`);
    let seamPs = 0;
    let seamSysctl = 0;
    const opts = {
      platform,
      fs: fakeLinuxFs({
        [process.pid]: { starttime: 5000 },
        7777: { starttime: 6000 },
      }, BOOT_A),
      execPs: () => { seamPs += 1; return { status: 0, stdout: DARWIN_T1_LINE }; },
      execSysctl: () => { seamSysctl += 1; return { status: 0, stdout: `${BOOT_A}\n` }; },
    };

    const updFile = path.join(dir, 'update.lock');
    assert.equal(core.acquireUpdateLock(updFile, process.pid, 't1', opts).ok, true);
    assert.equal(core.adoptUpdateLock(updFile, 't1', 7777, opts), true);
    assert.equal(core.lockHolderAlive(core.readLock(updFile), opts), true);
    assert.equal(core.lockHolderAlive(core.readLock(updFile), {
      ...opts,
      fs: fakeLinuxFs({ 7777: { starttime: 7000 } }, BOOT_A),
    }), false);
    assert.equal(core.releaseUpdateLock(updFile, 't1'), true);

    const h = startLock.acquireStartLock({ home: dir, label: platform, impl: opts });
    const slMeta = startLock.readLock(startLock.lockPath(dir));
    assert.equal(startLock.isStale(slMeta, Date.now(), 60_000, opts), false);
    assert.equal(startLock.isStale({
      pid: 7777, token: 'legacy', createdAt: Date.now(), processStart: 'linux:1234',
    }, Date.now(), 60_000, opts), true);
    h.release();

    assert.equal(seamPs, 0, `${platform}: execPs seam must never be invoked`);
    assert.equal(seamSysctl, 0, `${platform}: execSysctl seam must never be invoked`);
  }
  assert.equal(execFileSyncCalls, 0, 'linux/android update locks must never spawn external commands');
});

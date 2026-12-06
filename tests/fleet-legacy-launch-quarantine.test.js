'use strict';
// Assisted recovery for legacy 0.9.83/0.9.84 launch records and orphaned
// writer/takeover locks: read-only dry-run, explicit TTY confirmation,
// fail-closed probes on disk/processes/leases/tmux, symlink & containment
// guards, reversible quarantine with sha256 manifest, and Linux/Android
// invariance (zero ps/sysctl).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const { PassThrough } = require('node:stream');
const doctor = require('../lib/fleet/fleet-doctor-legacy-launches.js');
const { cellStateFile, leaseStateDir } = require('../lib/fleet/cell-lease-server.js');
const { dispatch } = require('../lib/cli/commands.js');

const OWNER = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
const BOOT_A = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const BOOT_B = '11111111-2222-4333-8444-555555555555';

function mkTempDir(t, prefix = 'nc-fleet-doctor-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeWorld(t) {
  const base = mkTempDir(t);
  const home = path.join(base, 'home');
  const filesRoot = path.join(home, 'NexusFiles');
  const ltDir = path.join(filesRoot, 'launch-targets');
  fs.mkdirSync(ltDir, { recursive: true, mode: 0o700 });
  return { base, home, filesRoot, ltDir };
}

function writeJson600(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(obj)}\n`, { mode: 0o600 });
}

function recordV1Legacy(overrides = {}) {
  return {
    version: 1,
    family: 'other',
    launchId: 'a1b2c3d4e5f6a7b8',
    sessionId: '$7',
    paneId: '%7',
    tmuxSocket: '',
    serverPid: null,
    panePid: null,
    paneStarttime: null,
    ts: 1732000000000,
    ...overrides,
  };
}

// Faithful to v0.9.84:lib/fleet/launch-target.js (registraPrepared + avanza).
function recordV2Darwin0984(sessione, phase = 'attested', overrides = {}) {
  const base = {
    version: 2,
    phase,
    family: 'other',
    launchId: 'a1b2c3d4e5f6a7b8',
    cellId: 'Dev',
    session: sessione,
    ownerInstanceId: OWNER,
    tmuxSocket: '/tmp/tmux-501/default',
    bootId: null,
    pidNs: null,
    daemonInc: 'inc-0984-darwin',
    res: null,
    incerto: phase !== 'attested',
    ts: 1732000000000,
  };
  if (phase === 'created') {
    return {
      ...base,
      sessionId: '$12',
      windowId: '@12',
      paneId: '%12',
      serverPid: 3001,
      serverStarttime: null,
      holdPid: 3002,
      holdStarttime: null,
      ...overrides,
    };
  }
  if (phase === 'attested') {
    return {
      ...base,
      sessionId: '$12',
      windowId: '@12',
      paneId: '%12',
      serverPid: 3001,
      serverStarttime: null,
      holdPid: 3002,
      holdStarttime: null,
      panePid: 3003,
      paneStarttime: null,
      ...overrides,
    };
  }
  return { ...base, ...overrides };
}

function recordV2LinuxValid(sessione, phase = 'attested', overrides = {}) {
  const base = recordV2Darwin0984(sessione, phase, {
    bootId: BOOT_A,
    pidNs: '4026531836',
    ...(phase === 'created' ? { serverStarttime: 100, holdStarttime: 101 } : {}),
    ...(phase === 'attested' ? { serverStarttime: 100, holdStarttime: 101, panePid: 4242, paneStarttime: 777 } : {}),
    ...overrides,
  });
  return base;
}

function recordV2Darwin0985Valid(sessione, phase = 'attested') {
  return recordV2Darwin0984(sessione, phase, {
    bootId: BOOT_A,
    pidNs: 'darwin-host',
    identity: { v: 1, platform: 'darwin', unit: 'epoch-sec' },
    ...(phase === 'attested' ? { panePid: 5151, paneStarttime: 1795168800 } : {}),
    ...(phase === 'created' ? { holdStarttime: 1795168799, serverStarttime: 1795168700 } : {}),
  });
}

function optsSicure(home, extra = {}) {
  return {
    home,
    ora: () => 1732000100000,
    leggiDemone: () => ({ stato: 'assente' }),
    tmuxHasSession: async () => 'assente',
    lockOpts: {
      identitaProcImpl: () => ({ esito: 'indeterminata', nascita: null }),
      kill0: () => { const e = new Error('esrch'); e.code = 'ESRCH'; throw e; },
    },
    ...extra,
  };
}

test('dry-run is the default, lists owner/session/pid/phase/reason/proofs, and leaves disk and mtime untouched', async (t) => {
  const { home, filesRoot, ltDir } = makeWorld(t);
  writeJson600(path.join(ltDir, 'cloud-Dev.json'), recordV2Darwin0984('cloud-Dev', 'attested'));
  writeJson600(path.join(ltDir, '.writer-lock.json'), { v: 1, pid: 999999, token: 'deadbeefdeadbeef' });
  const mtimeBefore = fs.statSync(ltDir).mtimeMs;
  const rawBefore = fs.readFileSync(path.join(ltDir, 'cloud-Dev.json'), 'utf8');

  const lines = [];
  const res = await dispatch(['fleet-doctor', 'legacy-launches'], {
    log: (m) => lines.push(m),
    config: { filesRoot, home },
    ...optsSicure(home),
  });
  assert.strictEqual(res.code, 0);
  const out = lines.join('\n');
  assert.ok(out.includes('cloud-Dev: v2 fase=attested'), out);
  assert.ok(out.includes(`owner=${OWNER}`), out);
  assert.ok(out.includes('cell=Dev'), out);
  assert.ok(out.includes('motivo=legacy-null-identity'), out);
  assert.ok(out.includes('pid=3003/null'), out);
  assert.ok(out.includes('prove: tmux=assente · lease=assente'), out);
  assert.ok(out.includes('.writer-lock.json: pid=999999 motivo=writer-lock-orfano'), out);

  assert.strictEqual(fs.readFileSync(path.join(ltDir, 'cloud-Dev.json'), 'utf8'), rawBefore);
  assert.strictEqual(fs.statSync(ltDir).mtimeMs, mtimeBefore);
  assert.strictEqual(fs.readdirSync(filesRoot).filter((n) => n.startsWith('launch-targets-quarantine')).length, 0);
});

test('v0.9.83/0.9.84 v2 Darwin null/null records are proposed; valid Linux v1/v2 and 0.9.85 v2 records are never proposed', async (t) => {
  const { home, filesRoot, ltDir } = makeWorld(t);
  // Proposed relics: v1 null/null + v2 0.9.84 Darwin attested/created/prepared
  writeJson600(path.join(ltDir, 'LegacyV1.json'), recordV1Legacy());
  writeJson600(path.join(ltDir, 'DarAtt.json'), recordV2Darwin0984('DarAtt', 'attested'));
  writeJson600(path.join(ltDir, 'DarCre.json'), recordV2Darwin0984('DarCre', 'created'));
  writeJson600(path.join(ltDir, 'DarPrep.json'), recordV2Darwin0984('DarPrep', 'prepared'));

  // Never proposed: valid Linux v1, Linux v2 (attested/prepared), 0.9.85 Darwin v2 (attested/prepared)
  writeJson600(path.join(ltDir, 'LinuxV1.json'), recordV1Legacy({ panePid: 4242, paneStarttime: 777 }));
  writeJson600(path.join(ltDir, 'LinuxV2Att.json'), recordV2LinuxValid('LinuxV2Att', 'attested'));
  writeJson600(path.join(ltDir, 'LinuxV2Prep.json'), recordV2LinuxValid('LinuxV2Prep', 'prepared'));
  writeJson600(path.join(ltDir, 'Dar0985Att.json'), recordV2Darwin0985Valid('Dar0985Att', 'attested'));
  writeJson600(path.join(ltDir, 'Dar0985Prep.json'), recordV2Darwin0985Valid('Dar0985Prep', 'prepared'));

  const probedTargets = [];
  const r = await doctor.analizza(filesRoot, optsSicure(home, {
    tmuxHasSession: async (_sock, target) => {
      probedTargets.push(target);
      return 'assente';
    },
  }));
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(
    r.candidati.map((c) => c.sessione).sort(),
    ['DarAtt', 'DarCre', 'DarPrep', 'LegacyV1'],
  );
  assert.strictEqual(r.scartati, 5);
  assert.strictEqual(r.blocco, null);
  // Prepared v2 without sessionId must probe by exact session name =DarPrep
  assert.ok(probedTargets.includes('=DarPrep'), `expected =DarPrep in ${JSON.stringify(probedTargets)}`);
});

test('the Android marker of the pid namespace counts as a node identity only with an identity that says android', () => {
  const BOOT = '12345678-1234-4abc-8def-123456789abc';
  const prepared = (over = {}) => ({
    version: 2, phase: 'prepared', bootId: BOOT, pidNs: 'android-no-pidns',
    panePid: null, paneStarttime: null, ...over,
  });
  // A well formed v1 identity is never a relic, whatever the pid namespace says:
  // the answer comes before the node is looked at.
  assert.equal(doctor.eRelittoLegacy(prepared({ identity: { v: 1, platform: 'android', unit: 'ticks' } })), false);
  assert.equal(doctor.eRelittoLegacy(prepared({ identity: { v: 1, platform: 'linux', unit: 'ticks' } })), false);
  // Without an identity block the marker is no namespace: the record stays a relic, as before.
  assert.equal(doctor.eRelittoLegacy(prepared({ identity: null })), true);
  assert.equal(doctor.eRelittoLegacy(prepared()), true);
  // An identity block that is not a v1 one leaves the word to the node, and there
  // the marker counts for android and for nothing else.
  assert.equal(doctor.eRelittoLegacy(prepared({ identity: { platform: 'android' } })), false);
  assert.equal(doctor.eRelittoLegacy(prepared({ identity: { platform: 'linux' } })), true);
  assert.equal(doctor.eRelittoLegacy(prepared({ identity: { platform: 'darwin' } })), true);
  assert.equal(doctor.eRelittoLegacy(prepared({ identity: { v: 2, platform: 'android', unit: 'ticks' } })), false);
  // An inode is a node with or without an identity block.
  assert.equal(doctor.eRelittoLegacy(prepared({ identity: null, pidNs: '4026531836' })), false);
});

test('quarantine awaits interactive TTY confirmation and refuses wrong keyword or missing prerequisites', async (t) => {
  const { home, filesRoot, ltDir } = makeWorld(t);
  writeJson600(path.join(ltDir, 'cloud-Dev.json'), recordV2Darwin0984('cloud-Dev', 'attested'));

  // Wrong confirmation on TTY -> code 1, nothing moved
  const stdinNo = new PassThrough();
  const stdoutNo = new PassThrough();
  const noLines = [];
  const pNo = dispatch(['fleet-doctor', 'legacy-launches', '--quarantine'], {
    log: (m) => noLines.push(m),
    config: { filesRoot, home },
    stdin: stdinNo,
    stdout: stdoutNo,
    isTTY: true,
    ...optsSicure(home),
  });
  setImmediate(() => { stdinNo.write('yes\n'); stdinNo.end(); });
  const rNo = await pNo;
  assert.strictEqual(rNo.code, 1);
  assert.ok(noLines.some((l) => l.includes('conferma mancante')));
  assert.ok(fs.existsSync(path.join(ltDir, 'cloud-Dev.json')));

  // Exact "quarantine" on TTY -> awaited properly and succeeds
  const stdinOk = new PassThrough();
  const stdoutOk = new PassThrough();
  const okLines = [];
  const pOk = dispatch(['fleet-doctor', 'legacy-launches', '--quarantine'], {
    log: (m) => okLines.push(m),
    config: { filesRoot, home },
    stdin: stdinOk,
    stdout: stdoutOk,
    isTTY: true,
    ...optsSicure(home),
  });
  setImmediate(() => { stdinOk.write('quarantine\n'); stdinOk.end(); });
  const rOk = await pOk;
  assert.strictEqual(rOk.code, 0, okLines.join('\n'));
  assert.ok(!fs.existsSync(path.join(ltDir, 'cloud-Dev.json')));
  assert.ok(okLines.some((l) => l.includes('manifest.json')));

  // Mutually exclusive flags and --help
  const errLines = [];
  const rBoth = await dispatch(['fleet-doctor', 'legacy-launches', '--dry-run', '--quarantine'], {
    log: (m) => errLines.push(m),
    config: { filesRoot, home },
  });
  assert.strictEqual(rBoth.code, 1);

  const helpLines = [];
  const rHelp = await dispatch(['fleet-doctor', '--help'], { log: (m) => helpLines.push(m) });
  assert.strictEqual(rHelp.code, 0);
  assert.ok(helpLines.some((l) => l.includes('legacy-launches')));
});

test('lease probe reads real <run>/cell-leases/<sanitizeCell(cellId)>.json and blocks on live or corrupt/symlink lease', async (t) => {
  const { home, filesRoot, ltDir } = makeWorld(t);
  writeJson600(path.join(ltDir, 'cloud-Dev.json'), recordV2Darwin0984('cloud-Dev', 'attested', { cellId: 'Dev' }));

  // Live lease in real cell-lease-server path (~/.nexuscrew/run/cell-leases/Dev.json)
  const realLeaseFile = cellStateFile({ home }, 'Dev');
  writeJson600(realLeaseFile, { launchEpoch: 'abc', graceDeadline: 1732000200000 });
  const rLive = await doctor.analizza(filesRoot, optsSicure(home));
  assert.strictEqual(rLive.blocco.motivo, 'lease-vivo');
  assert.strictEqual((await doctor.quarantena(filesRoot, optsSicure(home, { conferma: true }))).motivo, 'blocco');

  // Corrupt lease file -> lease-ignoto -> blocked
  fs.writeFileSync(realLeaseFile, '{corrupt', { mode: 0o600 });
  const rCorrupt = await doctor.analizza(filesRoot, optsSicure(home));
  assert.strictEqual(rCorrupt.blocco.motivo, 'lease-ignoto');

  // Symlink lease file -> lease-ignoto -> blocked
  const external = path.join(home, 'ext-lease.json');
  writeJson600(external, { launchEpoch: 'abc', graceDeadline: 1 });
  fs.unlinkSync(realLeaseFile);
  fs.symlinkSync(external, realLeaseFile);
  const rSym = await doctor.analizza(filesRoot, optsSicure(home));
  assert.strictEqual(rSym.blocco.motivo, 'lease-ignoto');

  // Expired lease file -> no block
  fs.unlinkSync(realLeaseFile);
  writeJson600(realLeaseFile, { launchEpoch: 'abc', graceDeadline: 1732000000000 });
  const rExpired = await doctor.analizza(filesRoot, optsSicure(home));
  assert.strictEqual(rExpired.blocco, null);
});

test('tmux probe reuses esitoAssenzaSessione (rejects generic exit 1 stderr and empty sessionId)', async (t) => {
  const { home, filesRoot, ltDir } = makeWorld(t);
  const bin = path.join(home, 'fake-tmux.cjs');
  const modeFile = path.join(home, 'tmux-mode.txt');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
if (mode === 'present') process.exit(0);
if (mode === 'cant-find') { process.stderr.write("can't find session: $7\\n"); process.exit(1); }
if (mode === 'no-server') { process.stderr.write("no server running on /tmp/tmux-1000/default\\n"); process.exit(1); }
if (mode === 'perm-denied') { process.stderr.write("error connecting to /tmp/tmux (Permission denied)\\n"); process.exit(1); }
process.exit(1);
`, { mode: 0o755 });

  fs.writeFileSync(modeFile, 'perm-denied');
  assert.strictEqual(await doctor.hasSessionReale('', '$7', { tmuxBin: bin }), 'ignoto');

  fs.writeFileSync(modeFile, 'cant-find');
  assert.strictEqual(await doctor.hasSessionReale('', '$7', { tmuxBin: bin }), 'assente');

  fs.writeFileSync(modeFile, 'no-server');
  assert.strictEqual(await doctor.hasSessionReale('', '$7', { tmuxBin: bin }), 'assente');

  fs.writeFileSync(modeFile, 'present');
  assert.strictEqual(await doctor.hasSessionReale('', '$7', { tmuxBin: bin }), 'presente');

  // Empty sessionId on v1 record must never be treated as absent
  writeJson600(path.join(ltDir, 'NoSid.json'), recordV1Legacy({ sessionId: '' }));
  fs.writeFileSync(modeFile, 'cant-find');
  const rEmpty = await doctor.analizza(filesRoot, optsSicure(home, {
    tmuxHasSession: undefined,
    tmuxBin: bin,
  }));
  assert.strictEqual(rEmpty.blocco.motivo, 'canale-ignoto');
});

test('fail-closed on corrupt/symlink/live daemon pidfile and live/unknown/corrupt writer or takeover locks', async (t) => {
  const { home, filesRoot, ltDir } = makeWorld(t);
  writeJson600(path.join(ltDir, 'Cella.json'), recordV1Legacy());
  const pidPath = path.join(home, '.nexuscrew', 'nexuscrew.pid');
  fs.mkdirSync(path.dirname(pidPath), { recursive: true, mode: 0o700 });

  // Corrupt pidfile -> ignoto -> blocks
  fs.writeFileSync(pidPath, '{broken json', { mode: 0o600 });
  const rCorruptPid = await doctor.analizza(filesRoot, {
    home,
    ora: () => 1732000100000,
    tmuxHasSession: async () => 'assente',
  });
  assert.strictEqual(rCorruptPid.demone.stato, 'ignoto');
  assert.strictEqual(rCorruptPid.blocco.motivo, 'demone-attivo-o-ignoto');

  // Symlink pidfile -> ignoto -> blocks
  const extPid = path.join(home, 'ext.pid');
  writeJson600(extPid, { pid: 999999 });
  fs.unlinkSync(pidPath);
  fs.symlinkSync(extPid, pidPath);
  const rSymPid = await doctor.analizza(filesRoot, {
    home,
    ora: () => 1732000100000,
    tmuxHasSession: async () => 'assente',
  });
  assert.strictEqual(rSymPid.demone.stato, 'ignoto');
  assert.strictEqual(rSymPid.blocco.motivo, 'demone-attivo-o-ignoto');
  fs.unlinkSync(pidPath);

  // Live daemon pidfile -> presente -> blocks
  const liveStart = require('../lib/fleet/process-identity.js').leggiStarttimeProc(process.pid);
  writeJson600(pidPath, {
    pid: process.pid,
    cmd: 'nexuscrew',
    processStartV2: { v: 1, platform: process.platform, value: liveStart },
  });
  const rLivePid = await doctor.analizza(filesRoot, {
    home,
    ora: () => 1732000100000,
    tmuxHasSession: async () => 'assente',
  });
  assert.strictEqual(rLivePid.demone.stato, 'presente');
  assert.strictEqual(rLivePid.blocco.motivo, 'demone-attivo-o-ignoto');
  fs.unlinkSync(pidPath);

  // Writer lock with throwing proprietarioVivo (vivo === null) -> writer-ignoto -> blocks
  const writerPath = path.join(ltDir, '.writer-lock.json');
  writeJson600(writerPath, { v: 1, pid: 77776, token: 'deadbeefdeadbeef' });
  const rWriterUnknown = await doctor.analizza(filesRoot, optsSicure(home, {
    lockOpts: {
      identitaProcImpl: () => { throw new Error('boom'); },
    },
  }));
  assert.strictEqual(rWriterUnknown.blocco.motivo, 'writer-ignoto');
  fs.unlinkSync(writerPath);

  // Live takeover mutex -> takeover-vivo -> blocks
  const takeoverPath = path.join(ltDir, '.writer-lock.takeover.json');
  writeJson600(takeoverPath, { v: 1, pid: 77777, token: 'deadbeefdeadbeef' });
  const rTakeoverLive = await doctor.analizza(filesRoot, optsSicure(home, {
    lockOpts: { identitaProcImpl: () => ({ esito: 'presente', nascita: 123 }) },
  }));
  assert.strictEqual(rTakeoverLive.blocco.motivo, 'takeover-vivo');

  // Corrupt takeover mutex -> takeover-illeggibile -> blocks
  fs.writeFileSync(takeoverPath, '{corrupt', { mode: 0o600 });
  const rTakeoverBad = await doctor.analizza(filesRoot, optsSicure(home));
  assert.strictEqual(rTakeoverBad.blocco.motivo, 'takeover-illeggibile');

  // Throwing proprietarioVivo (vivo === null) -> fail-closed takeover-ignoto -> blocks
  writeJson600(takeoverPath, { v: 1, pid: 77777, token: 'deadbeefdeadbeef' });
  const rTakeoverUnknown = await doctor.analizza(filesRoot, optsSicure(home, {
    lockOpts: {
      identitaProcImpl: () => { throw new Error('boom'); },
    },
  }));
  assert.strictEqual(rTakeoverUnknown.blocco.motivo, 'takeover-ignoto');
});

test('orphaned writer and takeover locks are proposed and quarantined even with zero launch-target relics; rollback restores on error', async (t) => {
  const { home, filesRoot, ltDir } = makeWorld(t);
  writeJson600(path.join(ltDir, '.writer-lock.json'), { v: 1, pid: 999998, token: 'aaaa1111aaaa1111' });
  writeJson600(path.join(ltDir, '.writer-lock.takeover.json'), { v: 1, pid: 999999, token: 'bbbb2222bbbb2222' });

  // Rollback when second rename fails
  let count = 0;
  const rFail = await doctor.quarantena(filesRoot, optsSicure(home, {
    conferma: true,
    renameSync: (src, dst) => {
      count += 1;
      if (count === 2) throw new Error('EIO simulated');
      fs.renameSync(src, dst);
    },
  }));
  assert.strictEqual(rFail.ok, false);
  assert.strictEqual(rFail.motivo, 'scrittura');
  assert.strictEqual(rFail.ripristinati, 1);
  assert.ok(fs.existsSync(path.join(ltDir, '.writer-lock.json')));
  assert.ok(fs.existsSync(path.join(ltDir, '.writer-lock.takeover.json')));

  // Successful quarantine of lock-only relics
  const rOk = await doctor.quarantena(filesRoot, optsSicure(home, { conferma: true }));
  assert.strictEqual(rOk.ok, true);
  assert.strictEqual(rOk.spostati, 2);
  assert.ok(!fs.existsSync(path.join(ltDir, '.writer-lock.json')));
  assert.ok(!fs.existsSync(path.join(ltDir, '.writer-lock.takeover.json')));
  const manifest = JSON.parse(fs.readFileSync(rOk.manifest, 'utf8'));
  assert.strictEqual(manifest.files.length, 2);
  assert.deepStrictEqual(
    manifest.files.map((f) => f.originale).sort(),
    ['launch-targets/.writer-lock.json', 'launch-targets/.writer-lock.takeover.json'],
  );
  for (const v of manifest.files) {
    const actualHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(rOk.directory, v.quarantena))).digest('hex');
    assert.strictEqual(v.sha256, actualHash);
  }
});

test('symlink and pre-existing destination guards keep quarantine strictly inside state directory', async (t) => {
  // 1) filesRoot is a symlink -> refused
  {
    const base = mkTempDir(t);
    const realRoot = path.join(base, 'real');
    const linkRoot = path.join(base, 'link');
    fs.mkdirSync(path.join(realRoot, 'launch-targets'), { recursive: true, mode: 0o700 });
    fs.symlinkSync(realRoot, linkRoot);
    const r = await doctor.analizza(linkRoot, optsSicure(base));
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.motivo, 'radice-symlink');
  }

  // 2) launch-targets is a symlink -> refused
  {
    const base = mkTempDir(t);
    const filesRoot = path.join(base, 'root');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(filesRoot, { recursive: true, mode: 0o700 });
    fs.mkdirSync(outside, { recursive: true, mode: 0o700 });
    writeJson600(path.join(outside, 'Cella.json'), recordV1Legacy());
    fs.symlinkSync(outside, path.join(filesRoot, 'launch-targets'));
    const r = await doctor.analizza(filesRoot, optsSicure(base));
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.motivo, 'launch-targets-non-sicura');
  }

  // 3) Symlink file inside launch-targets is ignored (illeggibile), never moved
  {
    const { home, filesRoot, ltDir } = makeWorld(t);
    const outsideFile = path.join(home, 'secret.json');
    writeJson600(outsideFile, recordV1Legacy());
    fs.symlinkSync(outsideFile, path.join(ltDir, 'Evil.json'));
    const r = await doctor.analizza(filesRoot, optsSicure(home));
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.candidati.length, 0);
    assert.strictEqual(r.illeggibili, 1);
  }

  // 4) Pre-existing destination directory or symlink at launch-targets-quarantine-<ts> -> refused
  {
    const { home, filesRoot, ltDir } = makeWorld(t);
    writeJson600(path.join(ltDir, 'Cella.json'), recordV1Legacy());
    const outsideDest = path.join(home, 'outside-dest');
    fs.mkdirSync(outsideDest, { recursive: true, mode: 0o700 });
    const preDest = path.join(filesRoot, 'launch-targets-quarantine-1732000100000');
    fs.symlinkSync(outsideDest, preDest);
    const q = await doctor.quarantena(filesRoot, optsSicure(home, { conferma: true }));
    assert.strictEqual(q.ok, false);
    assert.strictEqual(q.motivo, 'destinazione-esistente');
    assert.ok(fs.existsSync(path.join(ltDir, 'Cella.json')));
    assert.strictEqual(fs.readdirSync(outsideDest).length, 0);
  }
});

test('invariance (linux/android): analizza and quarantena never spawn ps or sysctl', async (t) => {
  const origExecFileSync = childProcess.execFileSync;
  let execFileSyncCalls = 0;
  childProcess.execFileSync = (...args) => {
    execFileSyncCalls += 1;
    return origExecFileSync(...args);
  };
  t.after(() => { childProcess.execFileSync = origExecFileSync; });

  for (const platform of ['linux', 'android']) {
    const { home, filesRoot, ltDir } = makeWorld(t);
    writeJson600(path.join(ltDir, 'cloud-Dev.json'), recordV2Darwin0984('cloud-Dev', 'attested'));
    writeJson600(path.join(ltDir, '.writer-lock.json'), {
      v: 1,
      pid: 999999,
      token: 'deadbeefdeadbeef',
      bootId: BOOT_A,
      identity: { v: 1, platform, unit: 'ticks', starttime: 1, bootId: BOOT_A },
    });
    const pidPath = path.join(home, '.nexuscrew', 'nexuscrew.pid');
    writeJson600(pidPath, {
      pid: 999999,
      cmd: 'nexuscrew',
      processStart: 'linux:1',
      processStartV2: { v: 1, platform, value: 1 },
      bootIdV2: BOOT_A,
    });
    fs.mkdirSync(leaseStateDir({ home }), { recursive: true, mode: 0o700 });

    const fakeFs = {
      existsSync: (p) => (p === '/proc/self/stat' ? true : fs.existsSync(p)),
      readFileSync: (p, enc) => {
        if (p === '/proc/sys/kernel/random/boot_id') return `${BOOT_B}\n`;
        if (p === '/proc/999999/stat') {
          const e = new Error('ENOENT');
          e.code = 'ENOENT';
          throw e;
        }
        return fs.readFileSync(p, enc);
      },
    };
    const res = await doctor.quarantena(filesRoot, {
      home,
      platform,
      conferma: true,
      ora: () => 1732000100000,
      tmuxHasSession: async () => 'assente',
      procOpts: { platform, fs: fakeFs },
      pidfileOpts: {
        killImpl: () => { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; },
      },
      lockOpts: { platform, fs: fakeFs },
    });
    assert.strictEqual(res.ok, true, `${platform}: expected quarantine ok, got ${JSON.stringify(res)}`);
    assert.strictEqual(res.spostati, 2);
  }
  assert.strictEqual(execFileSyncCalls, 0, 'linux/android fleet-doctor must never spawn ps or sysctl');
});

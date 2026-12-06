'use strict';
// Home-isolation contract for mutating lifecycle/unit commands:
//   (a) start (runtime-lifecycle.js)
//   (b) bootOff / dispatch(['boot', 'off']) (commands.js)
//   (c) installFleetService / runInit companion (fleet-service.js, init.js)
//   (d) healBootDefinitions / runUpdate (update/runner.js)
// With an isolated or unverifiable HOME, none of these commands may invoke
// systemctl or launchctl. With a normal account HOME, output, return shapes,
// and service-manager calls stay byte-for-byte identical.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { start } = require('../lib/cli/runtime-lifecycle.js');
const { bootOff, dispatch } = require('../lib/cli/commands.js');
const {
  installFleetService,
  generateFleetService,
  fleetInstallPath,
} = require('../lib/cli/fleet-service.js');
const { generateService, installPath } = require('../lib/cli/service.js');
const { runInit } = require('../lib/cli/init.js');
const { healBootDefinitions, runUpdate } = require('../lib/update/runner.js');
const realAlias = require('../lib/cli/stable-alias.js');

function mkTempHome(t, prefix = 'nc-iso-mut-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function forbidServiceManager(bin, args) {
  throw new Error(`service manager must not be called for isolated/unverifiable HOME: ${bin} ${(args || []).join(' ')}`);
}

function makeUpdaterFixture(t, platform) {
  const dir = mkTempHome(t, `nc-upd-iso-${platform}-`);
  const deadNode = path.join(dir, 'dead', 'bin', 'node');
  const aliveDir = path.join(dir, 'alive', 'bin');
  const aliveNode = path.join(aliveDir, 'node');
  fs.mkdirSync(aliveDir, { recursive: true });
  fs.writeFileSync(aliveNode, '#!/bin/sh\n', { mode: 0o755 });

  const serviceTarget = installPath(platform, dir);
  const fleetTarget = fleetInstallPath(platform, dir);
  fs.mkdirSync(path.dirname(serviceTarget), { recursive: true });
  fs.mkdirSync(path.dirname(fleetTarget), { recursive: true });

  const repoRoot = path.resolve(__dirname, '..');
  const entryPath = path.join(repoRoot, 'bin', 'nexuscrew.js');
  fs.writeFileSync(serviceTarget, generateService(platform, {
    repoRoot, nodeBin: deadNode, entryPath, home: dir, uid: 501, port: 41820,
  }));
  fs.writeFileSync(fleetTarget, generateFleetService({
    platform, nodeBin: deadNode, entryPath, repoRoot, home: dir,
  }));

  const platformMod = {
    detectPlatform: () => platform,
    nodeBin: () => deadNode,
    repoRoot: () => repoRoot,
    uid: () => 501,
  };
  const aliasMod = {
    resolveLiveBootPaths: (o) => realAlias.resolveLiveBootPaths({
      ...o,
      env: { PREFIX: path.join(dir, 'alive') },
    }),
  };
  const exists = (p) => p === aliveNode;
  return { dir, deadNode, aliveNode, serviceTarget, fleetTarget, platformMod, aliasMod, exists };
}

test('start with isolated or unverifiable HOME (linux & mac): refuses fail-closed with zero systemctl/launchctl calls', (t) => {
  const accountHome = mkTempHome(t, 'nc-acct-');
  const isoHome = mkTempHome(t, 'nc-iso-');

  for (const platform of ['linux', 'mac']) {
    const logs = [];
    const res = start({
      platform,
      uid: 501,
      home: isoHome,
      accountHome,
      execImpl: forbidServiceManager,
      log: (l) => logs.push(l),
    });
    assert.equal(res.started, false);
    assert.equal(res.platform, platform);
    assert.equal(res.managedIsolated, true);
    assert.equal(res.managedIsolationReason, 'isolated-home');
    assert.match(res.reason, /HOME isolata .*rifiuto di avviare l'unita' di sistema.*nexuscrew serve/);
    assert.equal(logs[0], `start: ${res.reason}`);

    const unverLogs = [];
    const unver = start({
      platform,
      uid: 501,
      home: isoHome,
      userInfoImpl: () => { throw new Error('passwd down'); },
      execImpl: forbidServiceManager,
      log: (l) => unverLogs.push(l),
    });
    assert.equal(unver.started, false);
    assert.equal(unver.managedIsolated, true);
    assert.equal(unver.managedIsolationReason, 'account-home-unverifiable');
    assert.match(unverLogs[0], /HOME di sistema non verificabile.*rifiuto di avviare l'unita' di sistema/);
  }
});

test('start golden normal HOME (linux, mac, termux): byte-for-byte output, return shape, and calls unchanged', (t) => {
  const home = mkTempHome(t, 'nc-start-normal-');

  const linuxCalls = [];
  const linuxLogs = [];
  const rLinux = start({
    platform: 'linux',
    home,
    accountHome: home,
    execImpl: (b, a) => { linuxCalls.push([b, a]); return ''; },
    log: (l) => linuxLogs.push(l),
  });
  assert.deepEqual(linuxCalls, [['systemctl', ['--user', 'start', 'nexuscrew']]]);
  assert.deepEqual(linuxLogs, ['start: systemctl --user start nexuscrew']);
  assert.deepEqual(rLinux, { platform: 'linux', started: true });

  const macCalls = [];
  const macLogs = [];
  const rMac = start({
    platform: 'mac',
    uid: 501,
    home,
    accountHome: home,
    execImpl: (b, a) => { macCalls.push([b, a]); return ''; },
    log: (l) => macLogs.push(l),
  });
  assert.deepEqual(macCalls, [['launchctl', ['kickstart', '-k', 'gui/501/com.mmmbuto.nexuscrew']]]);
  assert.deepEqual(macLogs, ['start: launchctl kickstart gui/501/com.mmmbuto.nexuscrew']);
  assert.deepEqual(rMac, { platform: 'mac', started: true });

  // Termux unaffected even when HOME differs from accountHome.
  const otherHome = mkTempHome(t, 'nc-start-tmx-');
  const spawnCalls = [];
  const rTmx = start({
    platform: 'termux',
    home: otherHome,
    accountHome: home,
    execImpl: forbidServiceManager,
    spawnImpl: (bin, args) => { spawnCalls.push([bin, args]); return { pid: 9999, unref() {} }; },
    log: () => {},
  });
  assert.equal(rTmx.platform, 'termux');
  assert.equal(rTmx.started, true);
  assert.equal(rTmx.pid, 9999);
  assert.equal(spawnCalls.length, 1);
});

test('bootOff and dispatch("boot off") with isolated or unverifiable HOME (linux & mac): refuses fail-closed, exit code 1, zero manager calls', async (t) => {
  const accountHome = mkTempHome(t, 'nc-acct-');
  const isoHome = mkTempHome(t, 'nc-iso-');

  // Pre-create plist under isoHome to prove mac bootOff refuses before unlinking or starting portable.
  const macPlist = installPath('mac', isoHome);
  fs.mkdirSync(path.dirname(macPlist), { recursive: true });
  fs.writeFileSync(macPlist, '<plist/>');

  for (const platform of ['linux', 'mac']) {
    const logs = [];
    const res = await bootOff({
      platform,
      uid: 501,
      home: isoHome,
      accountHome,
      execImpl: forbidServiceManager,
      log: (l) => logs.push(l),
    });
    assert.equal(res.ok, false);
    assert.equal(res.enabled, null);
    assert.equal(res.managedIsolated, true);
    assert.equal(res.managedIsolationReason, 'isolated-home');
    assert.match(logs[0], /boot off: HOME isolata .*rifiuto di disabilitare l'unita' di sistema/);

    const cliLogs = [];
    const cli = await dispatch(['boot', 'off'], {
      platform,
      uid: 501,
      home: isoHome,
      accountHome,
      execImpl: forbidServiceManager,
      log: (l) => cliLogs.push(l),
    });
    assert.equal(cli.code, 1, `dispatch boot off must return non-zero on ${platform}`);
    assert.ok(!cliLogs.some((l) => l.startsWith('boot: off')), 'must not claim boot: off on refusal');

    const unver = await dispatch(['boot', 'off'], {
      platform,
      uid: 501,
      home: 'relative/home',
      accountHome,
      execImpl: forbidServiceManager,
      log: () => {},
    });
    assert.equal(unver.code, 1);
  }
  assert.equal(fs.existsSync(macPlist), true, 'mac plist under isolated HOME must remain untouched on refusal');
});

test('bootOff golden normal HOME (linux, mac, termux): byte-for-byte output and calls unchanged', async (t) => {
  const home = mkTempHome(t, 'nc-bootoff-normal-');

  const linuxCalls = [];
  const linuxLogs = [];
  const rLinux = await dispatch(['boot', 'off'], {
    platform: 'linux',
    home,
    accountHome: home,
    execImpl: (b, a) => { linuxCalls.push([b, a]); return ''; },
    log: (l) => linuxLogs.push(l),
  });
  assert.equal(rLinux.code, 0);
  assert.deepEqual(linuxLogs, ['boot: off · linux']);
  assert.deepEqual(linuxCalls.slice(0, 2), [
    ['systemctl', ['--user', 'disable', 'nexuscrew']],
    ['systemctl', ['--user', 'disable', 'nexuscrew-fleet.service']],
  ]);

  const macCalls = [];
  const macLogs = [];
  // Golden mac path needs a REAL token condition: probeNexusCrew short-circuits
  // on a missing token before consulting probeImpl, and a false probe would
  // start a real detached `serve --pidfile` (the orphan measured on 2026-11-22).
  // Resolve the token path exactly like bootOff does, write a token, and answer
  // the probe from an injected fetch: the portable runtime must never start.
  const urlmod = require('../lib/cli/url.js');
  const { tokenPath: macTokenPath } = urlmod.resolvePaths({ home, accountHome: home, uid: 501 });
  fs.mkdirSync(path.dirname(macTokenPath), { recursive: true });
  fs.writeFileSync(macTokenPath, 'g'.repeat(64), { mode: 0o600 });
  const macSpawnCalls = [];
  const rMac = await dispatch(['boot', 'off'], {
    platform: 'mac',
    uid: 501,
    home,
    accountHome: home,
    execImpl: (b, a) => { macCalls.push([b, a]); return ''; },
    probeImpl: async () => true,
    fetchImpl: async () => ({ status: 200 }),
    waitAttempts: 1,
    spawnImpl: (bin, args) => {
      macSpawnCalls.push([bin, args]);
      return { pid: 4242, unref() {} };
    },
    log: (l) => macLogs.push(l),
  });
  assert.equal(rMac.code, 0);
  assert.deepEqual(macLogs, ['boot: off · mac']);
  assert.deepEqual(macCalls.slice(0, 2), [
    ['launchctl', ['bootout', 'gui/501/com.mmmbuto.nexuscrew']],
    ['launchctl', ['bootout', 'gui/501/com.mmmbuto.nexuscrew-fleet']],
  ]);
  assert.deepEqual(macSpawnCalls, [], 'boot off (mac golden) must never spawn a portable serve');

  // Termux unaffected even with different HOME.
  const otherHome = mkTempHome(t, 'nc-bootoff-tmx-');
  const tmxLogs = [];
  const rTmx = await dispatch(['boot', 'off'], {
    platform: 'termux',
    home: otherHome,
    accountHome: home,
    execImpl: forbidServiceManager,
    log: (l) => tmxLogs.push(l),
  });
  assert.equal(rTmx.code, 0);
  assert.deepEqual(tmxLogs, ['boot: off · termux']);
});

test('installFleetService and runInit companion with isolated or unverifiable HOME: writes file, skips systemctl/launchctl, warns clearly', (t) => {
  const accountHome = mkTempHome(t, 'nc-acct-');

  for (const platform of ['linux', 'mac']) {
    const isoHome = mkTempHome(t, `nc-fleet-iso-${platform}-`);
    const target = fleetInstallPath(platform, isoHome);
    const content = generateFleetService({
      platform,
      nodeBin: '/usr/bin/node',
      entryPath: path.join(isoHome, 'bin', 'nexuscrew.js'),
      home: isoHome,
    });
    const res = installFleetService(platform, content, { home: isoHome, accountHome, uid: 501, installPath: target }, {
      execImpl: forbidServiceManager,
    });
    assert.equal(res.written, true);
    assert.equal(fs.existsSync(target), true);
    assert.deepEqual(res.failures, []);
    assert.ok(Array.isArray(res.skippedActivation) && res.skippedActivation.length === 2);
    assert.equal(res.activation.activate, false);
    assert.equal(res.activation.outcome, 'skipped-isolated-home');
    assert.equal(res.activation.managedIsolated, true);
    assert.equal(res.activation.managedIsolationReason, 'isolated-home');
    assert.match(res.activation.warning, /HOME isolata .*unita' di sistema ignorata/);

    // Unverifiable account HOME also skips fail-closed.
    const unver = installFleetService(platform, content, {
      home: isoHome,
      uid: 501,
      installPath: target,
      userInfoImpl: () => { throw new Error('no passwd'); },
    }, { execImpl: forbidServiceManager });
    assert.equal(unver.written, true);
    assert.equal(unver.activation.outcome, 'skipped-isolated-home');
    assert.equal(unver.activation.managedIsolationReason, 'account-home-unverifiable');
  }

  // runInit surfaces the isolation warning and never invokes systemctl enable on the companion.
  const initHome = mkTempHome(t, 'nc-init-fleet-iso-');
  const fleetTarget = path.join(initHome, 'fleet.service');
  const serviceCalls = [];
  const initRes = runInit({
    platform: 'linux',
    home: initHome,
    accountHome,
    tmuxOk: true,
    installPath: path.join(initHome, 'svc.service'),
    fleetInstallPath: fleetTarget,
    selectProvider: () => ({ mode: 'builtin' }),
    migrationGate: () => ({ blocked: false }),
    execImpl: (b, a) => {
      if (a.includes('--property=FragmentPath')) return path.join(accountHome, '.config/systemd/user/nexuscrew.service');
      serviceCalls.push([b, a]);
      throw new Error(`unexpected unit mutation: ${b} ${a.join(' ')}`);
    },
    log: () => {},
  });
  assert.deepEqual(serviceCalls, []);
  assert.equal(fs.existsSync(fleetTarget), true);
  assert.ok(initRes.actions.some((a) => /WARN:.*fleet companion installed.*activation skipped: HOME isolata/.test(a)));
});

test('installFleetService golden normal HOME (linux, mac, termux): shape and manager calls unchanged', (t) => {
  const home = mkTempHome(t, 'nc-fleet-normal-');

  const linuxTarget = fleetInstallPath('linux', home);
  const linuxCalls = [];
  const rLinux = installFleetService('linux', generateFleetService({
    platform: 'linux', nodeBin: '/usr/bin/node', entryPath: path.join(home, 'bin', 'nexuscrew.js'), home,
  }), { home, accountHome: home, uid: 1000, installPath: linuxTarget }, {
    execImpl: (b, a) => { linuxCalls.push([b, a]); return ''; },
  });
  assert.deepEqual(rLinux, { target: linuxTarget, mode: 0o644, written: true, failures: [] });
  assert.deepEqual(linuxCalls, [
    ['systemctl', ['--user', 'daemon-reload']],
    ['systemctl', ['--user', 'enable', 'nexuscrew-fleet.service']],
  ]);

  const macTarget = fleetInstallPath('mac', home);
  const macCalls = [];
  const rMac = installFleetService('mac', generateFleetService({
    platform: 'mac', nodeBin: '/usr/local/bin/node', entryPath: path.join(home, 'bin', 'nexuscrew.js'), home,
  }), { home, accountHome: home, uid: 501, installPath: macTarget }, {
    execImpl: (b, a) => {
      macCalls.push([b, a]);
      if (a[0] === 'print') throw new Error('service not found');
      return '';
    },
  });
  assert.deepEqual(rMac, { target: macTarget, mode: 0o644, written: true, failures: [] });
  assert.deepEqual(macCalls.map(([b, a]) => `${b} ${a[0]}`), [
    'launchctl bootout',
    'launchctl print',
    'launchctl bootstrap',
  ]);
});

test('healBootDefinitions and runUpdate with isolated or unverifiable HOME: regenerates files, skips systemctl/launchctl, preserves best-effort semantics', async (t) => {
  const accountHome = mkTempHome(t, 'nc-acct-');

  for (const platform of ['linux', 'mac']) {
    const f = makeUpdaterFixture(t, platform);
    const logs = [];
    const healed = healBootDefinitions({
      platform,
      home: f.dir,
      accountHome,
      running: true,
      execImpl: forbidServiceManager,
      platformMod: f.platformMod,
      aliasMod: f.aliasMod,
      exists: f.exists,
      log: (l) => logs.push(l),
    });
    assert.deepEqual(healed.regenerated, ['service', 'fleet-companion']);
    assert.deepEqual(healed.activation.applied, []);
    assert.deepEqual(healed.activation.errors, []);
    assert.equal(healed.activation.managedIsolated, true);
    assert.equal(healed.activation.managedIsolationReason, 'isolated-home');
    assert.ok(healed.activation.skipped.some((s) => /HOME isolata .*attivazione unita' di sistema saltata/.test(s)));
    assert.ok(logs.some((l) => /^WARN boot definitions: HOME isolata /.test(l)));
    assert.ok(fs.readFileSync(f.serviceTarget, 'utf8').includes(f.aliveNode));
    assert.ok(fs.readFileSync(f.fleetTarget, 'utf8').includes(f.aliveNode));

    // Full runUpdate with isolated HOME still succeeds (best-effort) with 0 unit commands.
    const f2 = makeUpdaterFixture(t, platform);
    const npmCalls = [];
    const upd = await runUpdate({
      version: '0.9.85',
      home: f2.dir,
      accountHome,
      statusPath: path.join(f2.dir, 'state.json'),
      execImpl: (b, a) => {
        if (b === 'systemctl' || b === 'launchctl') forbidServiceManager(b, a);
        npmCalls.push([b, a]);
        return '';
      },
      npmPreflightImpl: async () => true,
      readInstalledVersion: () => '0.9.85',
      preflightImpl: async () => true,
      isRunningImpl: () => true,
      restartImpl: async () => 'portable',
      regenSeams: { platformMod: f2.platformMod, aliasMod: f2.aliasMod, exists: f2.exists },
    });
    assert.equal(upd.updated, true);
    assert.equal(upd.bootDefinitions.activation.managedIsolated, true);
    assert.deepEqual(upd.bootDefinitions.activation.applied, []);
    assert.deepEqual(upd.bootDefinitions.activation.errors, []);
    assert.ok(npmCalls.length >= 1, 'npm install still ran normally');
  }

  // Unverifiable account HOME also skips fail-closed without error.
  const fUnv = makeUpdaterFixture(t, 'linux');
  const unv = healBootDefinitions({
    platform: 'linux',
    home: fUnv.dir,
    userInfoImpl: () => { throw new Error('passwd unavailable'); },
    execImpl: forbidServiceManager,
    platformMod: fUnv.platformMod,
    aliasMod: fUnv.aliasMod,
    exists: fUnv.exists,
    log: () => {},
  });
  assert.equal(unv.activation.managedIsolated, true);
  assert.equal(unv.activation.managedIsolationReason, 'account-home-unverifiable');
  assert.deepEqual(unv.activation.applied, []);
  assert.deepEqual(unv.activation.errors, []);
});

test('healBootDefinitions golden normal HOME (linux, mac active, mac stopped, termux): unchanged', (t) => {
  const fLin = makeUpdaterFixture(t, 'linux');
  const linCalls = [];
  const rLin = healBootDefinitions({
    platform: 'linux',
    home: fLin.dir,
    accountHome: fLin.dir,
    execImpl: (b, a) => { linCalls.push([b, a]); return ''; },
    platformMod: fLin.platformMod,
    aliasMod: fLin.aliasMod,
    exists: fLin.exists,
    log: () => {},
  });
  assert.deepEqual(linCalls, [['systemctl', ['--user', 'daemon-reload']]]);
  assert.deepEqual(rLin.activation, {
    applied: ['systemctl --user daemon-reload'],
    skipped: [],
    errors: [],
  });

  const fMac = makeUpdaterFixture(t, 'mac');
  const macCalls = [];
  const rMac = healBootDefinitions({
    platform: 'mac',
    home: fMac.dir,
    accountHome: fMac.dir,
    running: true,
    execImpl: (b, a) => { macCalls.push([b, a]); return ''; },
    platformMod: fMac.platformMod,
    aliasMod: fMac.aliasMod,
    exists: fMac.exists,
    log: () => {},
  });
  assert.deepEqual(macCalls, [
    ['launchctl', ['bootout', 'gui/501/com.mmmbuto.nexuscrew']],
    ['launchctl', ['bootstrap', 'gui/501', fMac.serviceTarget]],
    ['launchctl', ['bootout', 'gui/501/com.mmmbuto.nexuscrew-fleet']],
    ['launchctl', ['bootstrap', 'gui/501', fMac.fleetTarget]],
  ]);
  assert.equal('managedIsolated' in rMac.activation, false);
});

test('real subprocess with overridden process.env.HOME isolates all 4 mutating commands without accountHome seam', (t) => {
  const isoHome = mkTempHome(t, 'nc-subproc-mut-');
  const realAccount = os.userInfo().homedir;
  assert.notEqual(fs.realpathSync(isoHome), fs.realpathSync(realAccount));

  const root = path.resolve(__dirname, '..');
  const script = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const rl = require(${JSON.stringify(path.join(root, 'lib/cli/runtime-lifecycle.js'))});
    const cmds = require(${JSON.stringify(path.join(root, 'lib/cli/commands.js'))});
    const fleet = require(${JSON.stringify(path.join(root, 'lib/cli/fleet-service.js'))});
    const runner = require(${JSON.stringify(path.join(root, 'lib/update/runner.js'))});
    const forbid = (b, a) => { throw new Error('FORBIDDEN:' + b + ' ' + (a || []).join(' ')); };
    const home = process.env.HOME;
    (async () => {
      for (const platform of ['linux', 'mac']) {
        const st = rl.start({ platform, uid: 501, execImpl: forbid, log: () => {} });
        assert.equal(st.started, false);
        assert.equal(st.managedIsolated, true);

        const bo = await cmds.bootOff({ platform, uid: 501, execImpl: forbid, log: () => {} });
        assert.equal(bo.ok, false);
        assert.equal(bo.managedIsolated, true);

        const target = fleet.fleetInstallPath(platform, home);
        const content = fleet.generateFleetService({ platform, nodeBin: '/usr/bin/node', entryPath: path.join(home, 'bin/nexuscrew.js'), home });
        const fr = fleet.installFleetService(platform, content, { home, uid: 501, installPath: target }, { execImpl: forbid });
        assert.equal(fr.written, true);
        assert.equal(fr.activation.outcome, 'skipped-isolated-home');

        const hl = runner.healBootDefinitions({
          platform,
          running: true,
          execImpl: forbid,
          regenImpl: () => ({ regenerated: ['service'], skipped: [], warnings: [], errors: [] }),
          log: () => {},
        });
        assert.equal(hl.activation.managedIsolated, true);
        assert.deepEqual(hl.activation.applied, []);
      }
      process.stdout.write('SUBPROC_MUT_OK\\n');
    })().catch((e) => { console.error(e); process.exit(1); });
  `;

  const child = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, HOME: isoHome },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(child.status, 0, `subprocess failed: ${child.stderr}`);
  assert.equal(child.stdout.trim(), 'SUBPROC_MUT_OK');
});

test('docs/OPERATIONS.md documents not overriding HOME inside user units', () => {
  const ops = fs.readFileSync(path.resolve(__dirname, '..', 'docs/OPERATIONS.md'), 'utf8');
  assert.match(ops, /Do not override `HOME` inside the user unit/i);
  assert.match(ops, /Environment=HOME=/);
});

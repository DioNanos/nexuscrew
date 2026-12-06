'use strict';
// Home-isolation contract for primary service installation, activation,
// launchd reinstall, Linux tmux survival drop-in, runInit, and bootOn.
// With an isolated or unverifiable HOME, none of these paths may invoke
// systemctl, launchctl, or loginctl, and files are written strictly under the
// given HOME (never under the account home). With a normal account HOME —
// including first-time installation when no unit is loaded yet — behavior and
// calls remain byte-for-byte identical.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  installService,
  planActivation,
  reinstallLaunchAgent,
  ensureLinuxTmuxSurvival,
  linuxTmuxSurvivalPath,
  generateLinux,
  generateMac,
  installPath,
  ACTIVATION_OUTCOMES,
} = require('../lib/cli/service.js');
const { runInit } = require('../lib/cli/init.js');
const { bootOn, dispatch } = require('../lib/cli/commands.js');
const { fleetInstallPath } = require('../lib/cli/fleet-service.js');

function mkTempHome(t, prefix = 'nc-e2c-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function forbidServiceManager(bin, args) {
  throw new Error(`service manager must not be called for isolated/unverifiable HOME: ${bin} ${(args || []).join(' ')}`);
}

function serviceCtx(home, extra = {}) {
  return {
    repoRoot: path.resolve(__dirname, '..'),
    nodeBin: '/usr/bin/node',
    port: 41820,
    home,
    uid: 501,
    ...extra,
  };
}

test('planActivation and installService with isolated or unverifiable HOME (linux & mac): writes only under isoHome, zero manager calls, skipped-isolated-home', (t) => {
  const accountHome = mkTempHome(t, 'nc-acct-');

  for (const platform of ['linux', 'mac']) {
    const isoHome = mkTempHome(t, `nc-iso-svc-${platform}-`);
    const target = installPath(platform, isoHome);
    const acctTarget = installPath(platform, accountHome);
    const ctx = serviceCtx(isoHome, { accountHome });
    const content = platform === 'linux' ? generateLinux(ctx) : generateMac(ctx);

    const plan = planActivation(platform, target, ctx, { execImpl: forbidServiceManager });
    assert.equal(plan.activate, false);
    assert.equal(plan.outcome, ACTIVATION_OUTCOMES.skippedIsolatedHome);
    assert.equal(plan.outcome, 'skipped-isolated-home');
    assert.equal(plan.managedIsolated, true);
    assert.equal(plan.managedIsolationReason, 'isolated-home');
    assert.match(plan.warning, /HOME isolata .*unita' di sistema ignorata/);

    const res = installService(platform, content, ctx, { execImpl: forbidServiceManager });
    assert.equal(res.written, true);
    assert.equal(fs.existsSync(target), true, 'unit must be written under isolated HOME');
    assert.equal(fs.existsSync(acctTarget), false, 'account HOME must remain untouched');
    assert.deepEqual(res.failures, []);
    assert.ok(Array.isArray(res.skippedActivation) && res.skippedActivation.length >= 2);
    assert.equal(res.activation.outcome, 'skipped-isolated-home');
    assert.equal(res.activation.managedIsolated, true);

    // Unverifiable account HOME also skips fail-closed with zero manager calls.
    const unver = installService(platform, content, serviceCtx(isoHome, {
      userInfoImpl: () => { throw new Error('passwd down'); },
    }), { execImpl: forbidServiceManager });
    assert.equal(unver.written, true);
    assert.deepEqual(unver.failures, []);
    assert.equal(unver.activation.outcome, 'skipped-isolated-home');
    assert.equal(unver.activation.managedIsolationReason, 'account-home-unverifiable');
    assert.match(unver.activation.warning, /HOME di sistema non verificabile/);
  }
});

test('golden first-time installation with normal HOME (linux & mac, unit absent): activates identically', (t) => {
  // Linux first-time install: FragmentPath is empty (unit never installed yet).
  const linuxHome = mkTempHome(t, 'nc-first-linux-');
  const linuxCtx = serviceCtx(linuxHome, { accountHome: linuxHome });
  const linuxCalls = [];
  const rLinux = installService('linux', generateLinux(linuxCtx), linuxCtx, {
    execImpl: (bin, args) => {
      linuxCalls.push([bin, args]);
      if (args.includes('--property=FragmentPath')) return '';
      return '';
    },
  });
  assert.equal(rLinux.written, true);
  assert.deepEqual(rLinux.failures, []);
  assert.deepEqual(rLinux.activation, {
    activate: true,
    outcome: 'activated',
    managerPath: null,
    warning: null,
  });
  assert.deepEqual(linuxCalls, [
    ['systemctl', ['--user', 'show', 'nexuscrew.service', '--property=FragmentPath', '--value']],
    ['systemctl', ['--user', 'daemon-reload']],
    ['systemctl', ['--user', 'enable', 'nexuscrew']],
    ['systemctl', ['--user', 'restart', 'nexuscrew']],
  ]);

  // macOS first-time install: launchctl print/bootout throw (job not loaded yet), bootstrap succeeds.
  const macHome = mkTempHome(t, 'nc-first-mac-');
  const macCtx = serviceCtx(macHome, { accountHome: macHome });
  const macTarget = installPath('mac', macHome);
  const macCalls = [];
  const rMac = installService('mac', generateMac(macCtx), macCtx, {
    execImpl: (bin, args) => {
      macCalls.push([bin, args]);
      if (args[0] === 'print' || args[0] === 'bootout') throw new Error('Could not find service');
      return '';
    },
  });
  assert.equal(rMac.written, true);
  assert.deepEqual(rMac.failures, []);
  assert.deepEqual(rMac.activation, {
    activate: true,
    outcome: 'activated',
    managerPath: null,
    warning: null,
  });
  assert.deepEqual(macCalls, [
    ['launchctl', ['print', 'gui/501/com.mmmbuto.nexuscrew']],
    ['launchctl', ['bootout', 'gui/501/com.mmmbuto.nexuscrew']],
    ['launchctl', ['bootstrap', 'gui/501', macTarget]],
  ]);
});

test('reinstallLaunchAgent direct call with isolated or unverifiable HOME: refuses fail-closed with zero launchctl calls', (t) => {
  const accountHome = mkTempHome(t, 'nc-acct-');
  const isoHome = mkTempHome(t, 'nc-iso-reinstall-');
  const plist = installPath('mac', isoHome);

  const isoFailures = reinstallLaunchAgent(plist, 'com.mmmbuto.nexuscrew', {
    home: isoHome,
    accountHome,
    uid: 501,
  }, { execImpl: forbidServiceManager });
  assert.equal(isoFailures.length, 1);
  assert.equal(isoFailures[0].managedIsolated, true);
  assert.equal(isoFailures[0].managedIsolationReason, 'isolated-home');
  assert.match(isoFailures[0].error, /HOME isolata .*rifiuto di toccare launchd/);

  const unverFailures = reinstallLaunchAgent(plist, 'com.mmmbuto.nexuscrew', {
    home: 'relative/home',
    accountHome,
    uid: 501,
  }, { execImpl: forbidServiceManager });
  assert.equal(unverFailures.length, 1);
  assert.equal(unverFailures[0].managedIsolationReason, 'home-unverifiable');

  // Normal HOME executes bootout -> print -> bootstrap as before.
  const calls = [];
  const ok = reinstallLaunchAgent(plist, 'com.mmmbuto.nexuscrew', {
    home: isoHome,
    accountHome: isoHome,
    uid: 501,
  }, {
    execImpl: (b, a) => {
      calls.push([b, a]);
      if (a[0] === 'print') throw new Error('not loaded');
      return '';
    },
  });
  assert.deepEqual(ok, []);
  assert.deepEqual(calls, [
    ['launchctl', ['bootout', 'gui/501/com.mmmbuto.nexuscrew']],
    ['launchctl', ['print', 'gui/501/com.mmmbuto.nexuscrew']],
    ['launchctl', ['bootstrap', 'gui/501', plist]],
  ]);
});

test('ensureLinuxTmuxSurvival with isolated or unverifiable HOME: throws fail-closed before writing drop-in or calling systemctl', (t) => {
  const accountHome = mkTempHome(t, 'nc-acct-');
  const isoHome = mkTempHome(t, 'nc-iso-tmux-');

  assert.throws(
    () => ensureLinuxTmuxSurvival({ home: isoHome, accountHome, execImpl: forbidServiceManager }),
    (err) => err.code === 'managed-home-isolated'
      && err.managedIsolated === true
      && err.managedIsolationReason === 'isolated-home'
      && /HOME isolata .*rifiuto di toccare systemd/.test(err.message),
  );
  assert.equal(fs.existsSync(linuxTmuxSurvivalPath(isoHome)), false);
  assert.equal(fs.existsSync(linuxTmuxSurvivalPath(accountHome)), false);

  assert.throws(
    () => ensureLinuxTmuxSurvival({
      home: isoHome,
      userInfoImpl: () => { throw new Error('passwd down'); },
      execImpl: forbidServiceManager,
    }),
    (err) => err.code === 'managed-home-isolated' && err.managedIsolationReason === 'account-home-unverifiable',
  );

  // Normal HOME writes drop-in and runs daemon-reload + show KillMode.
  const calls = [];
  const res = ensureLinuxTmuxSurvival({
    home: isoHome,
    accountHome: isoHome,
    execImpl: (b, a) => {
      calls.push([b, a]);
      return a.includes('--property=KillMode') ? 'process\n' : '';
    },
  });
  assert.equal(res.written, true);
  assert.equal(res.killMode, 'process');
  assert.deepEqual(calls, [
    ['systemctl', ['--user', 'daemon-reload']],
    ['systemctl', ['--user', 'show', 'nexuscrew.service', '--property=KillMode', '--value']],
  ]);
});

test('runInit with isolated HOME (linux & mac, builtin fleet): completes local files, emits WARN, zero systemctl/launchctl/loginctl calls', (t) => {
  const accountHome = mkTempHome(t, 'nc-acct-');

  for (const platform of ['linux', 'mac']) {
    const isoHome = mkTempHome(t, `nc-init-iso-${platform}-`);
    const logs = [];
    const res = runInit({
      platform,
      home: isoHome,
      accountHome,
      port: 41955,
      tmuxOk: true,
      selectProvider: () => ({ mode: 'builtin' }),
      execImpl: forbidServiceManager,
      log: (l) => logs.push(l),
    });

    assert.equal(fs.existsSync(path.join(isoHome, '.nexuscrew', 'config.json')), true);
    assert.equal(fs.existsSync(path.join(isoHome, '.nexuscrew', 'token')), true);
    assert.equal(fs.existsSync(installPath(platform, isoHome)), true);
    assert.equal(fs.existsSync(fleetInstallPath(platform, isoHome)), true);
    assert.equal(fs.existsSync(installPath(platform, accountHome)), false);
    assert.equal(fs.existsSync(fleetInstallPath(platform, accountHome)), false);
    assert.deepEqual(res.installFailures, []);
    assert.equal(res.serviceActivation.outcome, 'skipped-isolated-home');
    assert.ok(res.actions.some((a) => /^WARN: unit installed at .*activation skipped: HOME isolata/.test(a)));
    assert.ok(res.actions.some((a) => /^WARN: fleet companion installed at .*activation skipped: HOME isolata/.test(a)));
  }
});

test('bootOn and dispatch("boot" / "boot on") with isolated or unverifiable HOME: refuses fail-closed, exit code 1, zero manager calls', async (t) => {
  const accountHome = mkTempHome(t, 'nc-acct-');

  for (const platform of ['linux', 'mac']) {
    const isoHome = mkTempHome(t, `nc-booton-iso-${platform}-`);
    const logs = [];
    const res = await bootOn({
      platform,
      home: isoHome,
      accountHome,
      execImpl: forbidServiceManager,
      runInitImpl: () => { throw new Error('runInit must not run on isolated bootOn refusal'); },
      log: (l) => logs.push(l),
    });
    assert.equal(res.ok, false);
    assert.equal(res.boot, false);
    assert.equal(res.managedIsolated, true);
    assert.equal(res.managedIsolationReason, 'isolated-home');
    assert.match(logs[0], /boot on: HOME isolata .*rifiuto di abilitare l'unita' di sistema/);
    assert.equal(fs.existsSync(installPath(platform, isoHome)), false);
    assert.equal(fs.existsSync(installPath(platform, accountHome)), false);

    for (const argv of [['boot'], ['boot', 'on']]) {
      const cliLogs = [];
      const cli = await dispatch(argv, {
        platform,
        home: isoHome,
        accountHome,
        execImpl: forbidServiceManager,
        log: (l) => cliLogs.push(l),
      });
      assert.equal(cli.code, 1, `dispatch ${argv.join(' ')} must exit non-zero on ${platform}`);
      assert.match(cliLogs[0], /boot on: HOME isolata/);
    }

    const unver = await dispatch(['boot', 'on'], {
      platform,
      home: isoHome,
      userInfoImpl: () => { throw new Error('passwd down'); },
      execImpl: forbidServiceManager,
      log: () => {},
    });
    assert.equal(unver.code, 1);
  }
});

test('golden bootOn with normal HOME (linux first install) and Termux (any HOME): unchanged', async (t) => {
  const linuxHome = mkTempHome(t, 'nc-booton-linux-');
  const calls = [];
  const logs = [];
  const rLinux = await dispatch(['boot', 'on'], {
    platform: 'linux',
    home: linuxHome,
    accountHome: linuxHome,
    tmuxOk: true,
    noOpen: true,
    probeImpl: async () => true,
    execImpl: (b, a) => {
      calls.push([b, a]);
      if (a.includes('--property=FragmentPath')) return '';
      if (a.includes('is-enabled')) return 'enabled\n';
      if (a.includes('is-active')) return 'active\n';
      return '';
    },
    log: (l) => logs.push(l),
  });
  assert.equal(rLinux.code, 0);
  assert.equal(fs.existsSync(installPath('linux', linuxHome)), true);
  assert.ok(calls.some(([b, a]) => b === 'systemctl' && a.includes('enable') && a.includes('nexuscrew')));
  assert.ok(logs.some((l) => /^boot\s+on · linux/.test(l)));

  // Termux unaffected even when HOME differs from accountHome.
  const tmxHome = mkTempHome(t, 'nc-booton-tmx-');
  const rTmx = await dispatch(['boot', 'on'], {
    platform: 'termux',
    home: tmxHome,
    accountHome: linuxHome,
    tmuxOk: true,
    noOpen: true,
    probeImpl: async () => true,
    execImpl: forbidServiceManager,
    log: () => {},
  });
  assert.equal(rTmx.code, 0);
  assert.equal(fs.existsSync(installPath('termux', tmxHome)), true);
});

test('real subprocess with overridden process.env.HOME isolates installService, reinstallLaunchAgent, ensureLinuxTmuxSurvival, runInit, and bootOn without accountHome seam', (t) => {
  const isoHome = mkTempHome(t, 'nc-subproc-e2c-');
  const realAccount = os.userInfo().homedir;
  assert.notEqual(fs.realpathSync(isoHome), fs.realpathSync(realAccount));

  const root = path.resolve(__dirname, '..');
  const script = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const svc = require(${JSON.stringify(path.join(root, 'lib/cli/service.js'))});
    const init = require(${JSON.stringify(path.join(root, 'lib/cli/init.js'))});
    const cmds = require(${JSON.stringify(path.join(root, 'lib/cli/commands.js'))});
    const forbid = (b, a) => { throw new Error('FORBIDDEN:' + b + ' ' + (a || []).join(' ')); };
    const home = process.env.HOME;
    (async () => {
      for (const platform of ['linux', 'mac']) {
        const ctx = { repoRoot: ${JSON.stringify(root)}, nodeBin: '/usr/bin/node', port: 41956, home, uid: 501 };
        const content = platform === 'linux' ? svc.generateLinux(ctx) : svc.generateMac(ctx);
        const ins = svc.installService(platform, content, ctx, { execImpl: forbid });
        assert.equal(ins.written, true);
        assert.equal(ins.activation.outcome, 'skipped-isolated-home');
        assert.equal(fs.existsSync(svc.installPath(platform, home)), true);

        const initRes = init.runInit({
          platform, port: 41956, tmuxOk: true,
          selectProvider: () => ({ mode: 'builtin' }),
          execImpl: forbid, log: () => {},
        });
        assert.equal(initRes.serviceActivation.outcome, 'skipped-isolated-home');

        const bootRes = await cmds.bootOn({ platform, execImpl: forbid, log: () => {} });
        assert.equal(bootRes.ok, false);
        assert.equal(bootRes.boot, false);
        assert.equal(bootRes.managedIsolated, true);
      }
      const rla = svc.reinstallLaunchAgent(svc.installPath('mac', home), 'com.mmmbuto.nexuscrew', { home, uid: 501 }, { execImpl: forbid });
      assert.equal(rla[0].managedIsolated, true);
      assert.throws(() => svc.ensureLinuxTmuxSurvival({ execImpl: forbid }), (e) => e.code === 'managed-home-isolated');
      process.stdout.write('SUBPROC_E2C_OK\\n');
    })().catch((e) => { console.error(e); process.exit(1); });
  `;

  const child = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, HOME: isoHome },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(child.status, 0, `subprocess failed: ${child.stderr}`);
  assert.equal(child.stdout.trim(), 'SUBPROC_E2C_OK');
});

test('runInit with normal HOME and noActivate: migration gate still runs on linux (blocks legacy cloud-cell@*, queries when clean); isolated HOME + noActivate makes zero manager calls', (t) => {
  // (a) Normal HOME + linux + noActivate + legacy cloud-cell@x.service enabled -> gate blocks companion write with WARN.
  const normalBlockedHome = mkTempHome(t, 'nc-init-noact-blocked-');
  const blockedCalls = [];
  const blockedRes = runInit({
    platform: 'linux',
    home: normalBlockedHome,
    accountHome: normalBlockedHome,
    port: 41957,
    tmuxOk: true,
    noActivate: true,
    selectProvider: () => ({ mode: 'builtin' }),
    execImpl: (bin, args) => {
      blockedCalls.push([bin, args]);
      if (bin === 'systemctl' && args.includes('list-unit-files')) {
        return 'cloud-cell@x.service enabled\n';
      }
      throw new Error(`unexpected manager call under noActivate: ${bin} ${args.join(' ')}`);
    },
    log: () => {},
  });
  assert.deepEqual(blockedCalls, [
    ['systemctl', ['--user', 'list-unit-files', '--state=enabled', 'cloud-cell@*']],
  ]);
  assert.equal(fs.existsSync(fleetInstallPath('linux', normalBlockedHome)), false, 'companion must NOT be written when legacy cloud-cell@* blocks the gate');
  assert.ok(blockedRes.actions.some((a) => /WARN:.*migration gate bloccato.*cloud-cell@x\.service/.test(a)));

  // (b) Normal HOME + linux + noActivate + no legacy units -> gate is queried once and companion is written without activation.
  const normalCleanHome = mkTempHome(t, 'nc-init-noact-clean-');
  const cleanCalls = [];
  const cleanRes = runInit({
    platform: 'linux',
    home: normalCleanHome,
    accountHome: normalCleanHome,
    port: 41958,
    tmuxOk: true,
    noActivate: true,
    selectProvider: () => ({ mode: 'builtin' }),
    execImpl: (bin, args) => {
      cleanCalls.push([bin, args]);
      if (bin === 'systemctl' && args.includes('list-unit-files')) return '';
      throw new Error(`unexpected manager call under noActivate: ${bin} ${args.join(' ')}`);
    },
    log: () => {},
  });
  assert.deepEqual(cleanCalls, [
    ['systemctl', ['--user', 'list-unit-files', '--state=enabled', 'cloud-cell@*']],
  ]);
  assert.equal(fs.existsSync(fleetInstallPath('linux', normalCleanHome)), true);
  assert.ok(cleanRes.actions.some((a) => /fleet companion .*activation skipped \(--no-activate\)/.test(a)));

  // (c) Isolated HOME + noActivate -> zero service-manager calls, companion written locally without activation.
  // Record every exec call rather than throwing: migrationGate swallows exec errors,
  // so only an explicit call log proves zero manager invocations.
  const accountHome = mkTempHome(t, 'nc-acct-noact-');
  const isoHome = mkTempHome(t, 'nc-iso-noact-');
  const isoCalls = [];
  const isoRes = runInit({
    platform: 'linux',
    home: isoHome,
    accountHome,
    port: 41959,
    tmuxOk: true,
    noActivate: true,
    selectProvider: () => ({ mode: 'builtin' }),
    execImpl: (bin, args) => { isoCalls.push([bin, args]); return ''; },
    log: () => {},
  });
  assert.deepEqual(isoCalls, [], 'isolated HOME + noActivate must make zero service-manager calls');
  assert.equal(fs.existsSync(fleetInstallPath('linux', isoHome)), true);
  assert.equal(fs.existsSync(fleetInstallPath('linux', accountHome)), false);
  assert.ok(isoRes.actions.some((a) => /fleet companion .*activation skipped \(--no-activate\)/.test(a)));
});

test('module loading in either order (service -> runtime-lifecycle and reverse) shares the exact managedHomeScope without circular failure', () => {
  const root = path.resolve(__dirname, '..');
  const script = `
    const assert = require('node:assert/strict');
    const svc = require(${JSON.stringify(path.join(root, 'lib/cli/service.js'))});
    const rl = require(${JSON.stringify(path.join(root, 'lib/cli/runtime-lifecycle.js'))});
    assert.equal(typeof svc.planActivation, 'function');
    assert.equal(typeof rl.managedHomeScope, 'function');
    const p = svc.planActivation('linux', '/tmp/a', { home: '/tmp/a', accountHome: '/tmp/b' }, {
      execImpl: () => { throw new Error('must not call'); },
    });
    assert.equal(p.outcome, 'skipped-isolated-home');
    process.stdout.write('ORDER_OK\\n');
  `;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'ORDER_OK');
});

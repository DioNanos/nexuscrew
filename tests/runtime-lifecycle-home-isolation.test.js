'use strict';
// Home-isolation contract for managed runtime state, status, and stop.
// When HOME differs from the account's system home (or cannot be verified),
// lifecycle probes and stop actions must never query or stop the per-UID user
// service manager (systemd --user / launchd gui/<uid>), operating solely on
// the portable runtime under that HOME. With a normal account HOME, output and
// service-manager invocations stay byte-for-byte identical.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const {
  managedHomeScope,
  managedRuntimeState,
  resolveRuntimeOwner,
  stop,
  isServiceRunning,
} = require('../lib/cli/runtime-lifecycle.js');
const { dispatch, status } = require('../lib/cli/commands.js');
const pidf = require('../lib/cli/pidfile.js');

function mkTempHome(t, prefix = 'nc-home-iso-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initPortableConfig(home, port = 41899) {
  const ncDir = path.join(home, '.nexuscrew');
  fs.mkdirSync(ncDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(ncDir, 'config.json'), `${JSON.stringify({ port })}\n`, { mode: 0o600 });
  return ncDir;
}

function spawnPortableFixture(t, home) {
  initPortableConfig(home);
  const code = 'setInterval(() => {}, 1000)';
  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch (_) {} });
  const pidPath = pidf.defaultPidfilePath(home);
  pidf.writePidfile(pidPath, child.pid, `${process.execPath} -e ${code}`);
  return { child, pidPath };
}

function waitChildExit(child, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => reject(new Error(`child ${child.pid} did not exit`)), timeoutMs);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

function forbidServiceManager(bin, args) {
  throw new Error(`service manager must not be called for isolated/unverifiable HOME: ${bin} ${(args || []).join(' ')}`);
}

test('managedHomeScope: exact/canonical match, isolated HOME, fail-closed edge cases, and Termux', (t) => {
  const realHome = mkTempHome(t, 'nc-account-');
  const otherHome = mkTempHome(t, 'nc-other-');
  const linkDir = mkTempHome(t, 'nc-links-');

  const sameLink = path.join(linkDir, 'same-link');
  fs.symlinkSync(realHome, sameLink);
  const otherLink = path.join(linkDir, 'other-link');
  fs.symlinkSync(otherHome, otherLink);
  const brokenLink = path.join(linkDir, 'broken-link');
  fs.symlinkSync(path.join(linkDir, 'does-not-exist'), brokenLink);

  const canonReal = fs.realpathSync(realHome);
  const canonOther = fs.realpathSync(otherHome);

  // Exact match, trailing slash, dot-dot, and symlink to the exact same physical dir.
  for (const platform of ['linux', 'mac']) {
    for (const candidate of [realHome, `${realHome}/`, path.join(realHome, 'sub', '..'), sameLink]) {
      const s = managedHomeScope({ platform, home: candidate, accountHome: realHome });
      assert.deepEqual(s, {
        managed: true,
        isolated: false,
        reason: null,
        home: canonReal,
        accountHome: canonReal,
      });
    }
  }

  // Different HOME via opts.home, via opts.env.HOME, or via symlink to another directory.
  for (const platform of ['linux', 'mac']) {
    const byOpt = managedHomeScope({ platform, home: otherHome, accountHome: realHome });
    assert.deepEqual(byOpt, {
      managed: false,
      isolated: true,
      reason: 'isolated-home',
      home: canonOther,
      accountHome: canonReal,
    });

    const byEnv = managedHomeScope({ platform, env: { HOME: otherHome }, accountHome: realHome });
    assert.deepEqual(byEnv, {
      managed: false,
      isolated: true,
      reason: 'isolated-home',
      home: canonOther,
      accountHome: canonReal,
    });

    const bySymlink = managedHomeScope({ platform, home: otherLink, accountHome: realHome });
    assert.equal(bySymlink.managed, false);
    assert.equal(bySymlink.reason, 'isolated-home');
  }

  // Fail-closed on empty, relative, NUL-containing, or dangling-symlink HOME.
  for (const badHome of ['', 'relative/home', `${realHome}\0bad`, brokenLink]) {
    const s = managedHomeScope({ platform: 'linux', home: badHome, accountHome: realHome });
    assert.equal(s.managed, false);
    assert.equal(s.isolated, true);
    assert.equal(s.reason, 'home-unverifiable');
  }
  const emptyEnvHome = managedHomeScope({ platform: 'linux', env: { HOME: '' }, accountHome: realHome });
  assert.equal(emptyEnvHome.managed, false);
  assert.equal(emptyEnvHome.reason, 'home-unverifiable');

  // Fail-closed when userInfoImpl throws or returns invalid homedir.
  const throwingUser = managedHomeScope({
    platform: 'linux',
    home: realHome,
    userInfoImpl: () => { throw new Error('no passwd entry'); },
  });
  assert.equal(throwingUser.managed, false);
  assert.equal(throwingUser.isolated, true);
  assert.equal(throwingUser.reason, 'account-home-unverifiable');

  const emptyAccount = managedHomeScope({
    platform: 'mac',
    home: realHome,
    userInfoImpl: () => ({ homedir: '' }),
  });
  assert.equal(emptyAccount.managed, false);
  assert.equal(emptyAccount.reason, 'account-home-unverifiable');

  // Unset HOME falls back to homedirImpl; matches when identical, fails closed if unreadable.
  const unsetOk = managedHomeScope({
    platform: 'linux',
    env: {},
    homedirImpl: () => realHome,
    accountHome: realHome,
  });
  assert.equal(unsetOk.managed, true);

  const unsetFail = managedHomeScope({
    platform: 'linux',
    env: {},
    homedirImpl: () => { throw new Error('homedir failed'); },
    accountHome: realHome,
  });
  assert.equal(unsetFail.managed, false);
  assert.equal(unsetFail.reason, 'home-unverifiable');

  // Termux is portable-only regardless of HOME.
  const termux = managedHomeScope({ platform: 'termux', home: otherHome, accountHome: realHome });
  assert.deepEqual(termux, {
    managed: false,
    isolated: false,
    reason: 'portable-only',
    home: null,
    accountHome: null,
  });
});

test('isolated HOME (linux & mac): managedRuntimeState, resolveRuntimeOwner, isServiceRunning never invoke systemctl/launchctl', (t) => {
  const accountHome = mkTempHome(t, 'nc-acct-');
  const isoHome = mkTempHome(t, 'nc-iso-');

  for (const platform of ['linux', 'mac']) {
    const state = managedRuntimeState({
      platform,
      uid: 501,
      home: isoHome,
      accountHome,
      execImpl: forbidServiceManager,
    });
    assert.equal(state.supported, false);
    assert.equal(state.running, false);
    assert.equal(state.service, 'isolated-home');
    assert.equal(state.isolated, true);
    assert.equal(state.isolationReason, 'isolated-home');

    const owner = resolveRuntimeOwner({
      platform,
      uid: 501,
      home: isoHome,
      accountHome,
      execImpl: forbidServiceManager,
    });
    assert.equal(owner.owner, 'stopped');
    assert.equal(owner.managedRunning, false);
    assert.equal(owner.portableRunning, false);
    assert.equal(owner.service, 'isolated-home');
    assert.equal(owner.managedIsolated, true);
    assert.equal(owner.managedIsolationReason, 'isolated-home');

    assert.equal(
      isServiceRunning({ platform, uid: 501, home: isoHome, accountHome, execImpl: forbidServiceManager }),
      false,
    );
  }

  // With a live portable runtime under isoHome, only that portable owner is seen.
  const { child } = spawnPortableFixture(t, isoHome);
  for (const platform of ['linux', 'mac']) {
    const owner = resolveRuntimeOwner({
      platform,
      uid: 501,
      home: isoHome,
      accountHome,
      execImpl: forbidServiceManager,
    });
    assert.equal(owner.owner, 'portable');
    assert.equal(owner.managedRunning, false);
    assert.equal(owner.portableRunning, true);
    assert.equal(owner.portablePid, child.pid);
    assert.equal(
      isServiceRunning({ platform, uid: 501, home: isoHome, accountHome, execImpl: forbidServiceManager }),
      true,
    );
  }
});

test('stop with isolated HOME (linux & mac): kills only portable runtime of that HOME, never touches systemctl/launchctl or tmux guard', async (t) => {
  const accountHome = mkTempHome(t, 'nc-acct-');

  for (const platform of ['linux', 'mac']) {
    const isoHome = mkTempHome(t, `nc-iso-stop-${platform}-`);
    const { child } = spawnPortableFixture(t, isoHome);
    const logs = [];
    const tunnelHomes = [];

    const res = stop({
      platform,
      uid: 501,
      home: isoHome,
      accountHome,
      execImpl: forbidServiceManager,
      ensureTmuxSurvivalImpl: () => { throw new Error('tmux survival guard must not run when managed service is isolated'); },
      stopTunnelsImpl: (o) => { tunnelHomes.push(o.home); return []; },
      log: (line) => logs.push(line),
    });

    await waitChildExit(child);

    assert.equal(res.stopped, true);
    assert.equal(res.owner, 'portable');
    assert.deepEqual(res.stoppedOwners, ['portable']);
    assert.equal(res.managedIsolated, true);
    assert.equal(res.managedIsolationReason, 'isolated-home');
    assert.deepEqual(tunnelHomes, [isoHome]);
    assert.equal(pidf.pidExists(child.pid), false, 'portable runtime under isolated HOME must be stopped');
    assert.match(logs[0], /stop: HOME isolata .*unita' di sistema ignorata/);
    assert.equal(logs[1], `stop: killed portable pid ${child.pid}`);
  }
});

test('stop with isolated HOME and no portable runtime: alreadyStopped, zero service-manager calls, clear notice', (t) => {
  const accountHome = mkTempHome(t, 'nc-acct-');
  const isoHome = mkTempHome(t, 'nc-iso-empty-');

  for (const platform of ['linux', 'mac']) {
    const logs = [];
    const res = stop({
      platform,
      uid: 501,
      home: isoHome,
      accountHome,
      execImpl: forbidServiceManager,
      stopTunnelsImpl: () => [],
      log: (line) => logs.push(line),
    });
    assert.equal(res.stopped, true);
    assert.equal(res.alreadyStopped, true);
    assert.equal(res.owner, 'stopped');
    assert.deepEqual(res.stoppedOwners, []);
    assert.equal(res.managedIsolated, true);
    assert.equal(res.managedIsolationReason, 'isolated-home');
    assert.match(logs[0], /stop: HOME isolata .*unita' di sistema ignorata/);
    assert.equal(logs[1], 'stop: no pidfile');
  }
});

test('stop fail-closed when account HOME or effective HOME cannot be verified: zero service-manager calls', (t) => {
  const isoHome = mkTempHome(t, 'nc-unverifiable-');
  const linkDir = mkTempHome(t, 'nc-broken-');
  const dangling = path.join(linkDir, 'dangling');
  fs.symlinkSync(path.join(linkDir, 'missing'), dangling);

  const cases = [
    {
      name: 'userInfo throws',
      opts: {
        home: isoHome,
        userInfoImpl: () => { throw new Error('passwd unavailable'); },
      },
      expectedReason: 'account-home-unverifiable',
    },
    {
      name: 'relative HOME',
      opts: { home: 'relative/path', accountHome: isoHome },
      expectedReason: 'home-unverifiable',
    },
    {
      name: 'dangling symlink HOME',
      opts: { home: dangling, accountHome: isoHome },
      expectedReason: 'home-unverifiable',
    },
  ];

  for (const c of cases) {
    const logs = [];
    const res = stop({
      platform: 'linux',
      ...c.opts,
      execImpl: forbidServiceManager,
      stopTunnelsImpl: () => [],
      log: (line) => logs.push(line),
    });
    assert.equal(res.stopped, true, c.name);
    assert.equal(res.managedIsolated, true, c.name);
    assert.equal(res.managedIsolationReason, c.expectedReason, c.name);
    assert.match(logs[0], /HOME di sistema non verificabile.*unita' di sistema ignorata per sicurezza/, c.name);
  }
});

test('status (text & json) and dispatch with isolated HOME: zero service-manager calls and explicit isolation notice', async (t) => {
  const accountHome = mkTempHome(t, 'nc-acct-');
  const isoHome = mkTempHome(t, 'nc-iso-status-');
  initPortableConfig(isoHome, 41901);

  const textLogs = [];
  const res = await dispatch(['status'], {
    platform: 'linux',
    home: isoHome,
    accountHome,
    execImpl: forbidServiceManager,
    log: (line) => textLogs.push(line),
  });
  assert.equal(res.code, 0);
  assert.ok(textLogs.includes('service:   isolated-home'));
  assert.ok(textLogs.some((l) => l.startsWith('isolation: HOME isolata') && l.includes("unita' di sistema non interrogata")));
  assert.ok(textLogs.includes('running:   false'));
  assert.ok(textLogs.includes('runtime:   stopped'));

  const jsonLogs = [];
  const resJson = await dispatch(['status', '--json'], {
    platform: 'mac',
    uid: 501,
    home: isoHome,
    accountHome,
    execImpl: forbidServiceManager,
    log: (line) => jsonLogs.push(line),
  });
  assert.equal(resJson.code, 0);
  const parsed = JSON.parse(jsonLogs.join('\n'));
  assert.equal(parsed.service, 'isolated-home');
  assert.equal(parsed.running, false);
  assert.equal(parsed.runtimeOwner, 'stopped');
  assert.equal(parsed.managedRunning, false);
  assert.equal(parsed.managedIsolated, true);
  assert.equal(parsed.managedIsolationReason, 'isolated-home');
});

test('real subprocess with overridden process.env.HOME isolates without any accountHome seam', (t) => {
  const isoHome = mkTempHome(t, 'nc-env-subproc-');
  initPortableConfig(isoHome, 41902);
  const realAccountHome = os.userInfo().homedir;
  assert.notEqual(fs.realpathSync(isoHome), fs.realpathSync(realAccountHome));

  const lifecyclePath = path.resolve(__dirname, '..', 'lib/cli/runtime-lifecycle.js');
  const commandsPath = path.resolve(__dirname, '..', 'lib/cli/commands.js');
  const script = `
    const assert = require('node:assert/strict');
    const rl = require(${JSON.stringify(lifecyclePath)});
    const cmds = require(${JSON.stringify(commandsPath)});
    const forbid = (bin, args) => { throw new Error('FORBIDDEN:' + bin + ' ' + (args || []).join(' ')); };
    (async () => {
      for (const platform of ['linux', 'mac']) {
        const m = rl.managedRuntimeState({ platform, uid: 501, execImpl: forbid });
        assert.equal(m.isolated, true);
        assert.equal(m.running, false);
        assert.equal(m.service, 'isolated-home');
        assert.equal(rl.isServiceRunning({ platform, uid: 501, execImpl: forbid }), false);
        const stopLogs = [];
        const s = rl.stop({ platform, uid: 501, execImpl: forbid, stopTunnelsImpl: () => [], log: (l) => stopLogs.push(l) });
        assert.equal(s.stopped, true);
        assert.equal(s.alreadyStopped, true);
        assert.equal(s.managedIsolated, true);
        assert.match(stopLogs[0], /HOME isolata/);
        const stLogs = [];
        const st = await cmds.status({ platform, uid: 501, execImpl: forbid, log: (l) => stLogs.push(l) });
        assert.equal(st.running, false);
        assert.equal(st.service, 'isolated-home');
        assert.equal(st.managedIsolated, true);
        assert.ok(stLogs.some((l) => l.startsWith('isolation: HOME isolata')));
      }
      process.stdout.write('SUBPROC_OK\\n');
    })().catch((e) => { console.error(e); process.exit(1); });
  `;

  const child = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, HOME: isoHome },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(child.status, 0, `subprocess failed: ${child.stderr}`);
  assert.equal(child.stdout.trim(), 'SUBPROC_OK');
});

test('golden normal HOME (linux): byte-for-byte output, return shape, and systemctl calls unchanged', async (t) => {
  const home = mkTempHome(t, 'nc-golden-linux-');
  initPortableConfig(home, 41820);

  const stateCalls = [];
  const state = managedRuntimeState({
    platform: 'linux',
    home,
    accountHome: home,
    execImpl: (bin, args) => { stateCalls.push([bin, args]); return 'active\n'; },
  });
  assert.deepEqual(state, { supported: true, running: true, service: 'active' });
  assert.deepEqual(stateCalls, [['systemctl', ['--user', 'is-active', 'nexuscrew']]]);

  const stopCalls = [];
  const stopLogs = [];
  const stopRes = stop({
    platform: 'linux',
    home,
    accountHome: home,
    execImpl: (bin, args) => {
      stopCalls.push([bin, args]);
      return args.includes('is-active') ? 'active\n' : '';
    },
    ensureTmuxSurvivalImpl: () => ({ killMode: 'process' }),
    stopTunnelsImpl: () => [],
    log: (line) => stopLogs.push(line),
  });
  assert.deepEqual(stopCalls, [
    ['systemctl', ['--user', 'is-active', 'nexuscrew']],
    ['systemctl', ['--user', 'stop', 'nexuscrew']],
  ]);
  assert.deepEqual(stopLogs, ['stop: systemctl --user stop nexuscrew']);
  assert.deepEqual(stopRes, {
    platform: 'linux',
    owner: 'managed',
    stopped: true,
    stoppedOwners: ['managed'],
    alreadyStopped: false,
    reason: undefined,
  });

  const statusLogs = [];
  const statusOut = await status({
    platform: 'linux',
    home,
    accountHome: home,
    execImpl: () => 'active\n',
    log: (line) => statusLogs.push(line),
  });
  assert.deepEqual(statusLogs, [
    'platform:  linux',
    'service:   active',
    'running:   true',
    'runtime:   managed',
    'port:      41820',
    'url:       http://127.0.0.1:41820/',
    'roles:     client=false node=false',
    'nodes:     (nessuno)',
  ]);
  assert.equal('managedIsolated' in statusOut, false, 'normal HOME must not add isolation keys');
});

test('golden normal HOME (mac): byte-for-byte output, return shape, and launchctl calls unchanged', async (t) => {
  const home = mkTempHome(t, 'nc-golden-mac-');
  initPortableConfig(home, 41820);

  const stopCalls = [];
  const stopLogs = [];
  const stopRes = stop({
    platform: 'mac',
    uid: 501,
    home,
    accountHome: home,
    execImpl: (bin, args) => { stopCalls.push([bin, args]); return ''; },
    stopTunnelsImpl: () => [],
    log: (line) => stopLogs.push(line),
  });
  assert.deepEqual(stopCalls, [
    ['launchctl', ['print', 'gui/501/com.mmmbuto.nexuscrew']],
    ['launchctl', ['bootout', 'gui/501/com.mmmbuto.nexuscrew']],
  ]);
  assert.deepEqual(stopLogs, ['stop: launchctl bootout gui/501/com.mmmbuto.nexuscrew']);
  assert.deepEqual(stopRes, {
    platform: 'mac',
    owner: 'managed',
    stopped: true,
    stoppedOwners: ['managed'],
    alreadyStopped: false,
    reason: undefined,
  });

  const statusLogs = [];
  const statusOut = await status({
    platform: 'mac',
    uid: 501,
    home,
    accountHome: home,
    execImpl: () => '',
    log: (line) => statusLogs.push(line),
  });
  assert.deepEqual(statusLogs, [
    'platform:  mac',
    'service:   gui/501/com.mmmbuto.nexuscrew',
    'running:   true',
    'runtime:   managed',
    'port:      41820',
    'url:       http://127.0.0.1:41820/',
    'roles:     client=false node=false',
    'nodes:     (nessuno)',
  ]);
  assert.equal('managedIsolated' in statusOut, false);
});

test('golden Termux (same and different HOME): byte-for-byte unchanged, portable-only, zero manager calls', async (t) => {
  const accountHome = mkTempHome(t, 'nc-golden-tmx-acct-');
  const otherHome = mkTempHome(t, 'nc-golden-tmx-other-');
  initPortableConfig(otherHome, 41820);

  const state = managedRuntimeState({
    platform: 'termux',
    home: otherHome,
    accountHome,
    execImpl: forbidServiceManager,
  });
  assert.deepEqual(state, { supported: false, running: false, service: 'portable-only' });

  const stopLogs = [];
  const stopRes = stop({
    platform: 'termux',
    home: otherHome,
    accountHome,
    execImpl: (bin) => {
      assert.equal(bin, 'termux-wake-lock-release');
      return '';
    },
    stopTunnelsImpl: () => [],
    log: (line) => stopLogs.push(line),
  });
  assert.deepEqual(stopLogs, ['stop: no pidfile']);
  assert.deepEqual(stopRes, {
    platform: 'termux',
    owner: 'stopped',
    stopped: true,
    stoppedOwners: [],
    alreadyStopped: true,
    reason: 'no pidfile',
  });

  const statusLogs = [];
  const statusOut = await status({
    platform: 'termux',
    home: otherHome,
    accountHome,
    execImpl: forbidServiceManager,
    log: (line) => statusLogs.push(line),
  });
  assert.deepEqual(statusLogs, [
    'platform:  termux',
    'service:   no boot-script',
    'running:   false',
    'runtime:   stopped',
    'port:      41820',
    'url:       http://127.0.0.1:41820/',
    'roles:     client=false node=false',
    'nodes:     (nessuno)',
    'boot:      no boot-script',
  ]);
  assert.equal('managedIsolated' in statusOut, false);
});

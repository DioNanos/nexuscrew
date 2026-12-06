'use strict';
require('./helpers/vl-tmpdir-guard.cjs'); // per-process TMPDIR guard (direct node --test runs)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const pidf = require('../lib/cli/pidfile.js');
const { atomicWrite: writeFleet } = require('../lib/fleet/definitions.js');
const { defaultDefinitions } = require('../lib/fleet/managed.js');
const { dispatch, serve, start, stop, status, parseFlags, HELP,
  smartUp, url, tokenRotate, logs, update, doctor, restart,
  findAvailablePort, openPwa, startPortable, stopManagedTunnels } = require('../lib/cli/commands.js');

// Home "inizializzata" (config.json + token) per i test url/status/token/logs.
function initHome(port = 41822, token = 'SECRETTOKEN12345') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-a2-'));
  const dir = path.join(home, '.nexuscrew');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port }) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'token'), token + '\n', { mode: 0o600 });
  writeFleet(path.join(dir, 'fleet.json'), defaultDefinitions());
  return { home, token, port };
}

function portableFixture(home) {
  const code = 'setInterval(() => {}, 1000)';
  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
  const pidPath = path.join(home, '.nexuscrew', 'nexuscrew.pid');
  pidf.writePidfile(pidPath, child.pid, `${process.execPath} -e ${code}`);
  return { child, pidPath };
}

// Best-effort orphan cleanup for the runtime-owner restart test: if any
// production `serve --pidfile` child survived with this fixture HOME (the
// measured 2026-11-21 leak lived for 17 hours), stop it by its exact pid from
// the fixture pidfile, verifying the argv before signalling. Runs from
// t.after/finally, so it also fires when the test fails.
function fermaServeDaPidfile(home) {
  const pidPath = path.join(home, '.nexuscrew', 'nexuscrew.pid');
  const letto = pidf.readPidfile(pidPath);
  if (!letto || !Number.isInteger(letto.pid)) return;
  try {
    const argv = fs.readFileSync(`/proc/${letto.pid}/cmdline`, 'utf8').split('\0');
    if (argv.some((a) => a.endsWith('nexuscrew.js')) && argv.includes('serve') && argv.includes('--pidfile')) {
      try { process.kill(letto.pid, 'SIGKILL'); } catch (_) {}
    }
  } catch (_) { /* no /proc entry: already gone */ }
}

function childExit(child, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => reject(new Error(`child ${child.pid} did not exit`)), timeoutMs);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

// --- parseFlags ---

test('parseFlags: --dry-run, --port=N, --pidfile, rest', () => {
  const r = parseFlags(['init', '--dry-run', '--port=41820']);
  assert.equal(r.rest[0], 'init');
  assert.equal(r.flags['dry-run'], true);
  assert.equal(r.flags.port, '41820');
  const r2 = parseFlags(['serve', '--pidfile']);
  assert.equal(r2.flags.pidfile, true);
});

// --- dispatch help/unknown ---

test('dispatch: help -> code 0, stampa HELP', () => {
  const logs = [];
  const r = dispatch(['help'], { log: (m) => logs.push(m) });
  assert.equal(r.code, 0);
  assert.ok(logs.join('\n').includes('Usage'));
  const long = [];
  assert.equal(dispatch(['--help'], { log: (m) => long.push(m) }).code, 0);
  assert.ok(long.join('\n').includes('nexuscrew show'));
  // I quattro comandi runtime sono elencati: ometterli li rendeva invisibili a
  // chi legge solo l'help, pur essendo avviabili dalla CLI.
  const help = logs.join('\n');
  for (const cmd of ['nexuscrew serve', 'nexuscrew mcp', 'nexuscrew fleet-boot',
    'nexuscrew identity provision']) {
    assert.ok(help.includes(cmd), `l'help deve elencare "${cmd}"`);
  }
  const version = [];
  assert.equal(dispatch(['--version'], { log: (m) => version.push(m) }).code, 0);
  assert.equal(version[0], require('../package.json').version);
  assert.equal(dispatch(['--bogus'], { log: () => {} }).code, 1);
});

test('dispatch: init e pubblico, idempotente e inoltra dry-run/port senza tmux runtime', () => {
  const calls = [];
  const opts = {
    log: () => {},
    runInitImpl: (value) => { calls.push(value); return { actions: [] }; },
  };
  assert.equal(dispatch(['init', '--dry-run', '--port', '41923'], opts).code, 0);
  assert.equal(dispatch(['init'], opts).code, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].dryRun, true);
  assert.equal(calls[0].port, 41923);
  assert.equal(calls[1].dryRun, false);
  assert.equal(calls[1].port, undefined);
  assert.match(HELP, /nexuscrew init/);
  assert.equal(dispatch(['init', '--port', '70000'], opts).code, 1);
  assert.equal(calls.length, 2, 'porta invalida non deve invocare init');
});

test('dispatch: no args -> background, mini summary senza token + wizard solo al primo avvio', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-smartup-'));
  const logs = [];
  const opened = [];
  const r = await dispatch([], {
    log: (m) => logs.push(m),
    home, platform: 'linux', tmuxOk: true,
    execImpl: (_b, a) => { if (a && a.includes('is-active')) return 'active'; return ''; },
    spawnImpl: () => ({ unref() {} }),
    portAvailableImpl: async () => true,
    probeImpl: async () => true,
    openImpl: (u) => { opened.push(u); return true; },
  });
  assert.equal(r.code, 0);
  assert.ok(fs.existsSync(path.join(home, '.nexuscrew', 'config.json')));
  assert.ok(fs.existsSync(path.join(home, '.nexuscrew', 'token')));
  const tok = fs.readFileSync(path.join(home, '.nexuscrew', 'token'), 'utf8').trim();
  assert.match(logs.join('\n'), /server  .*running/);
  assert.match(logs.join('\n'), /nexuscrew show token/);
  assert.equal(logs.join('\n').includes(tok), false);
  assert.equal(fs.existsSync(path.join(home, '.config', 'systemd', 'user', 'nexuscrew.service')), false, 'boot is opt-in');
  assert.equal(opened.length, 1);
  assert.ok(opened[0].includes(`#token=${tok}`));
  fs.rmSync(home, { recursive: true, force: true });
});

test('smart-up configurato: avvia/riusa in background senza aprire; show apre', async () => {
  const { home } = initHome();
  const cp = path.join(home, '.nexuscrew', 'config.json');
  fs.writeFileSync(cp, JSON.stringify({ port: 41822, wizardDone: true }) + '\n', { mode: 0o600 });
  const opened = [];
  const common = {
    home, platform: 'linux', probeImpl: async () => true,
    execImpl: () => 'active', openImpl: (u) => { opened.push(u); }, log: () => {},
  };
  const background = await dispatch([], common);
  assert.equal(background.code, 0);
  assert.equal(opened.length, 0);
  const shown = await dispatch(['show'], common);
  assert.equal(shown.code, 0);
  assert.equal(opened.length, 1);
  fs.rmSync(home, { recursive: true, force: true });
});

test('smart-up ripara fleet.json mancante e riavvia un runtime gia vivo', async () => {
  const { home } = initHome();
  const fleetPath = path.join(home, '.nexuscrew', 'fleet.json');
  fs.unlinkSync(fleetPath);
  let restarts = 0;
  const r = await smartUp({
    home, platform: 'linux', probeImpl: async () => true,
    execImpl: () => { throw new Error('inactive'); },
    restartImpl: () => { restarts += 1; return { restarted: true }; },
    waitAttempts: 1,
  });
  assert.equal(r.running, true);
  assert.equal(restarts, 1);
  // Fetta A: il seed cambia ordine (non insieme) vs 0.8.55: codex-vl ora prima
  // di codex. Intent assertions: claude primo, shell ultimo, insieme invariato.
  const engineIds = JSON.parse(fs.readFileSync(fleetPath, 'utf8')).engines.map((engine) => engine.id);
  assert.equal(engineIds[0], 'claude.native');
  assert.equal(engineIds[engineIds.length - 1], 'shell.local');
  assert.deepEqual([...engineIds].sort(), ['claude.native', 'codex-vl.native', 'codex.native', 'pi.native', 'qwen.native', 'shell.local']);
  assert.ok(engineIds.indexOf('codex-vl.native') < engineIds.indexOf('codex.native'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('smart-up migra una service definition 0.8.0 che pinna NEXUSCREW_PORT', async () => {
  const { home } = initHome();
  const cp = path.join(home, '.nexuscrew', 'config.json');
  fs.writeFileSync(cp, JSON.stringify({ port: 41822, wizardDone: true }) + '\n', { mode: 0o600 });
  const servicePath = path.join(home, '.config', 'systemd', 'user', 'nexuscrew.service');
  fs.mkdirSync(path.dirname(servicePath), { recursive: true });
  fs.writeFileSync(servicePath, '[Service]\nEnvironment=NEXUSCREW_PORT=41822\n');
  await smartUp({
    home, platform: 'linux', installPath: servicePath, tmuxOk: true,
    execImpl: (_bin, args) => (args?.includes('is-active') ? 'active' : (args?.includes('is-enabled') ? 'enabled' : '')),
    restartImpl: () => ({ restarted: true }),
    probeImpl: async () => true,
  });
  assert.doesNotMatch(fs.readFileSync(servicePath, 'utf8'), /NEXUSCREW_PORT/);
  assert.equal(JSON.parse(fs.readFileSync(cp, 'utf8')).port, 41822);
  fs.rmSync(home, { recursive: true, force: true });
});

test('smart-up migra cwd Termux:Boot legacy e riavvia una sola volta', async () => {
  const { home } = initHome();
  const script = path.join(home, '.termux', 'boot', 'nexuscrew.sh');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '#!/bin/sh\ncd -- "$HOME/.nexuscrew"\n');
  let initCalls = 0;
  let restartCalls = 0;
  const r = await smartUp({
    home, platform: 'termux', installPath: script, noOpen: true,
    runInitImpl: () => {
      initCalls += 1;
      fs.writeFileSync(script, '#!/bin/sh\ncd -- "$HOME"\n');
    },
    restartImpl: () => { restartCalls += 1; return { restarted: true }; },
    probeImpl: async () => true,
  });
  assert.equal(r.running, true);
  assert.equal(initCalls, 1);
  assert.equal(restartCalls, 1);
  assert.match(fs.readFileSync(script, 'utf8'), /cd -- "\$HOME"/);
  assert.equal(fs.existsSync(path.join(home, '.nexuscrew', 'service-cwd-migration.pending')), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('smart-up migra la cwd legacy del companion Fleet anche con service principale gia stabile', async () => {
  const { home } = initHome();
  const service = path.join(home, '.config', 'systemd', 'user', 'nexuscrew.service');
  const companion = path.join(home, '.config', 'systemd', 'user', 'nexuscrew-fleet.service');
  fs.mkdirSync(path.dirname(service), { recursive: true });
  fs.writeFileSync(service, `WorkingDirectory=${home}\n`);
  fs.writeFileSync(companion, `WorkingDirectory=${home}/replaceable-package\n`);
  let initCalls = 0;
  let restartCalls = 0;
  const r = await smartUp({
    home,
    platform: 'linux',
    installPath: service,
    fleetInstallPath: companion,
    runInitImpl: () => {
      initCalls += 1;
      fs.writeFileSync(companion, `WorkingDirectory=${home}\n`);
    },
    restartImpl: () => { restartCalls += 1; return { restarted: true }; },
    execImpl: (_bin, args) => (args?.includes('is-enabled') ? 'enabled' : 'active'),
    probeImpl: async () => true,
  });
  assert.equal(r.running, true);
  assert.equal(initCalls, 1);
  assert.equal(restartCalls, 1);
  assert.match(fs.readFileSync(companion, 'utf8'), new RegExp(`^WorkingDirectory=${home}$`, 'm'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('smart-up fallisce chiuso se la migrazione cwd del companion non viene applicata', async () => {
  const { home } = initHome();
  const service = path.join(home, '.config', 'systemd', 'user', 'nexuscrew.service');
  const companion = path.join(home, '.config', 'systemd', 'user', 'nexuscrew-fleet.service');
  fs.mkdirSync(path.dirname(service), { recursive: true });
  fs.writeFileSync(service, `WorkingDirectory=${home}\n`);
  fs.writeFileSync(companion, `WorkingDirectory=${home}/replaceable-package\n`);
  await assert.rejects(
    smartUp({
      home,
      platform: 'linux',
      installPath: service,
      fleetInstallPath: companion,
      runInitImpl: () => {},
      execImpl: (_bin, args) => (args?.includes('is-enabled') ? 'enabled' : 'active'),
      probeImpl: async () => true,
    }),
    /cwd migration failed verification/,
  );
  fs.rmSync(home, { recursive: true, force: true });
});

test('smart-up fallisce chiuso se i file migrano ma service activation fallisce', async () => {
  const { home } = initHome();
  const service = path.join(home, '.config', 'systemd', 'user', 'nexuscrew.service');
  const companion = path.join(home, '.config', 'systemd', 'user', 'nexuscrew-fleet.service');
  fs.mkdirSync(path.dirname(service), { recursive: true });
  fs.writeFileSync(service, `WorkingDirectory=${home}\n`);
  fs.writeFileSync(companion, `WorkingDirectory=${home}/replaceable-package\n`);
  const marker = path.join(home, '.nexuscrew', 'migration-test.pending');
  let initCalls = 0;
  await assert.rejects(
    smartUp({
      home,
      platform: 'linux',
      installPath: service,
      fleetInstallPath: companion,
      serviceMigrationMarkerPath: marker,
      runInitImpl: () => {
        initCalls += 1;
        fs.writeFileSync(companion, `WorkingDirectory=${home}\n`);
        return { installFailures: [{ component: 'fleet-companion', phase: 'activation' }] };
      },
      execImpl: (_bin, args) => (args?.includes('is-enabled') ? 'enabled' : 'active'),
      probeImpl: async () => true,
    }),
    /activation failed verification \(fleet-companion\)/,
  );
  assert.equal(initCalls, 1);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'pending\n', 'failure leaves a durable retry marker');
  assert.equal(fs.statSync(marker).mode & 0o777, 0o600);

  const retried = await smartUp({
    home,
    platform: 'linux',
    installPath: service,
    fleetInstallPath: companion,
    serviceMigrationMarkerPath: marker,
    runInitImpl: () => { initCalls += 1; return { installFailures: [] }; },
    restartImpl: () => ({ restarted: true }),
    execImpl: (_bin, args) => (args?.includes('is-enabled') ? 'enabled' : 'active'),
    probeImpl: async () => true,
  });
  assert.equal(retried.running, true);
  assert.equal(initCalls, 2, 'pending marker retries even after files are already stable');
  assert.equal(fs.existsSync(marker), false, 'verified retry clears the marker');
  fs.rmSync(home, { recursive: true, force: true });
});

test('smart-up ritenta una migrazione se il runtime persistente non riparte', async () => {
  const { home } = initHome();
  const service = path.join(home, '.config', 'systemd', 'user', 'nexuscrew.service');
  const companion = path.join(home, '.config', 'systemd', 'user', 'nexuscrew-fleet.service');
  const marker = path.join(home, '.nexuscrew', 'migration-restart-test.pending');
  fs.mkdirSync(path.dirname(service), { recursive: true });
  fs.writeFileSync(service, `WorkingDirectory=${home}\n`);
  fs.writeFileSync(companion, `WorkingDirectory=${home}/replaceable-package\n`);
  let initCalls = 0;
  let restartCalls = 0;
  const common = {
    home,
    platform: 'linux',
    installPath: service,
    fleetInstallPath: companion,
    serviceMigrationMarkerPath: marker,
    runInitImpl: () => {
      initCalls += 1;
      fs.writeFileSync(companion, `WorkingDirectory=${home}\n`);
      return { installFailures: [] };
    },
    execImpl: (_bin, args) => (args?.includes('is-enabled') ? 'enabled' : 'active'),
    probeImpl: async () => true,
  };
  await assert.rejects(
    smartUp({
      ...common,
      restartImpl: () => { restartCalls += 1; return { restarted: false }; },
    }),
    /restart failed verification \(linux\)/,
  );
  assert.equal(initCalls, 1);
  assert.equal(restartCalls, 1);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'pending\n');

  const retried = await smartUp({
    ...common,
    restartImpl: () => { restartCalls += 1; return { restarted: true }; },
  });
  assert.equal(retried.running, true);
  assert.equal(initCalls, 2, 'pending marker forces regeneration after a failed runtime restart');
  assert.equal(restartCalls, 2);
  assert.equal(fs.existsSync(marker), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('smart-up rifiuta un marker migrazione symlink senza toccarne il target', async () => {
  const { home } = initHome();
  const marker = path.join(home, '.nexuscrew', 'migration-test.pending');
  const target = path.join(home, 'marker-target');
  fs.writeFileSync(target, 'keep\n');
  fs.symlinkSync(target, marker);
  await assert.rejects(
    smartUp({
      home,
      platform: 'linux',
      serviceMigrationMarkerPath: marker,
      execImpl: (_bin, args) => (args?.includes('is-enabled') ? 'enabled' : 'active'),
      probeImpl: async () => true,
    }),
    /unsafe service migration marker/,
  );
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep\n');
  fs.rmSync(home, { recursive: true, force: true });
});

test('show token stampa link autenticato senza aprire il browser', async () => {
  const { home } = initHome(); const logs = []; const opened = [];
  const r = await dispatch(['show', 'token'], { home, platform: 'linux', log: (x) => logs.push(x), probeImpl: async () => true, execImpl: () => '', openImpl: (u) => opened.push(u) });
  assert.equal(r.code, 0); assert.equal(opened.length, 0); assert.equal(logs.length, 1);
  const tok = fs.readFileSync(path.join(home, '.nexuscrew', 'token'), 'utf8').trim();
  assert.match(logs[0], /^http:\/\/127\.0\.0\.1:\d+\/#token=/); assert.ok(logs[0].endsWith(tok));
  fs.rmSync(home, { recursive: true, force: true });
});

test('boot status e off sono comandi pubblici idempotenti', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-boot-cli-')); const logs = [];
  assert.equal(dispatch(['boot', 'status'], { home, platform: 'termux', log: (x) => logs.push(x) }).code, 0);
  assert.match(logs[0], /boot: off/);
  const r = await dispatch(['boot', 'off'], { home, platform: 'termux', log: (x) => logs.push(x) });
  assert.equal((await r).code, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('boot on Termux installa esplicitamente lo startup script', async () => {
  const { home } = initHome();
  const cp = path.join(home, '.nexuscrew', 'config.json');
  fs.writeFileSync(cp, JSON.stringify({ port: 41822, wizardDone: true }) + '\n', { mode: 0o600 });
  const r = await dispatch(['boot'], {
    home, platform: 'termux', tmuxOk: true, log: () => {}, execImpl: () => '',
    probeImpl: async () => true,
  });
  assert.equal(r.code, 0);
  const script = path.join(home, '.termux', 'boot', 'nexuscrew.sh');
  assert.equal(fs.existsSync(script), true);
  assert.equal(fs.statSync(script).mode & 0o777, 0o700);
  fs.rmSync(home, { recursive: true, force: true });
});

test('startPortable passa HOME e path runtime espliciti al processo detached', () => {
  const { home } = initHome(); let seen;
  const r = startPortable({
    home, filesRoot: path.join(home, 'files'),
    spawnImpl: (_bin, _args, opts) => { seen = opts; return { pid: 77, unref() {} }; },
  });
  assert.equal(r.portable, true);
  assert.equal(seen.detached, true);
  assert.equal(seen.env.HOME, home);
  assert.equal(seen.env.NEXUSCREW_CONFIG_FILE, path.join(home, '.nexuscrew', 'config.json'));
  assert.equal(seen.env.NEXUSCREW_TOKEN_FILE, path.join(home, '.nexuscrew', 'token'));
  assert.equal(seen.env.NEXUSCREW_FILES_ROOT, path.join(home, 'files'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('smart-up: porta occupata da altro processo -> errore chiaro, la porta NON si sposta e config resta', async () => {
  const { home } = initHome(41822);
  const cp = path.join(home, '.nexuscrew', 'config.json');
  fs.writeFileSync(cp, JSON.stringify({ port: 41822, wizardDone: true }) + '\n', { mode: 0o600 });
  let wrote = false;
  await assert.rejects(() => smartUp({
    home, platform: 'linux',
    execImpl: () => { throw new Error('inactive'); },
    probeImpl: async () => false,
    probeStatusImpl: async () => null, lang: 'en',
    portAvailableImpl: async (port) => port === 41823,
    runInitImpl: () => { wrote = true; },
    waitAttempts: 1,
  }), /in use by another process.*--port/s);
  assert.equal(wrote, false);
  assert.equal(JSON.parse(fs.readFileSync(cp, 'utf8')).port, 41822);
  fs.rmSync(home, { recursive: true, force: true });
});

test('smart-up: non sposta la porta se esistono peer collegati', async () => {
  const { home } = initHome(41822);
  const dir = path.join(home, '.nexuscrew');
  const nodesStore = require('../lib/nodes/store.js');
  let st = nodesStore.emptyStore('a'.repeat(32));
  st = nodesStore.addNode(st, {
    name: 'hub', ssh: 'user@hub', remotePort: 41820, localPort: 43001,
    direction: 'outbound', transport: 'auto', autostart: true,
    nodeId: 'b'.repeat(32), token: 'to-hub', acceptToken: 'from-hub',
  });
  nodesStore.atomicWriteStore(path.join(dir, 'nodes.json'), st);
  let wrote = false;
  await assert.rejects(() => smartUp({
    home, platform: 'linux', execImpl: () => { throw new Error('inactive'); },
    probeImpl: async () => false, probeStatusImpl: async () => null, lang: 'en', portAvailableImpl: async (port) => port === 41823,
    runInitImpl: () => { wrote = true; }, waitAttempts: 1,
  }), /in use by another process/);
  assert.equal(wrote, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).port, 41822);
  fs.rmSync(home, { recursive: true, force: true });
});

test('dispatch: unknown command -> code 1', () => {
  const logs = [];
  const r = dispatch(['bogus'], { log: (m) => logs.push(m) });
  assert.equal(r.code, 1);
  assert.ok(logs.join('\n').includes('not a public CLI command'));
});

test('dispatch: status, stop and restart are public lifecycle commands', async () => {
  const { home } = initHome();
  const logs = [];
  const execImpl = (_bin, args) => args.includes('is-active') ? 'active' : '';
  // `status` legge lo stato NC delle celle dal server locale: promessa.
  assert.equal((await dispatch(['status'], { home, accountHome: home, platform: 'linux', execImpl, log: (x) => logs.push(x) })).code, 0);
  const lifecycle = { home, accountHome: home, platform: 'linux', execImpl, ensureTmuxSurvivalImpl: () => ({ killMode: 'process' }), log: (x) => logs.push(x) };
  assert.equal(dispatch(['stop'], lifecycle).code, 0);
  // `restart` ora attende la salute del servizio, quindi restituisce una
  // promessa: il seam evita di dipendere da un runtime vivo nel test.
  assert.equal((await dispatch(['restart'], { ...lifecycle, waitForRuntimeImpl: async () => true })).code, 0);
  assert.match(logs.join('\n'), /running:/);
  assert.match(logs.join('\n'), /systemctl --user stop nexuscrew/);
  assert.match(logs.join('\n'), /systemctl --user restart nexuscrew/);
  fs.rmSync(home, { recursive: true, force: true });
});

// Il difetto che questo test fissa e' costato oltre quattro ore il 2026-08-07:
// `nexuscrew restart` su Termux ha restituito 0 con il servizio MORTO, e da
// fuori si vedeva solo un KO generico. Il comando confermava che il RIAVVIO era
// partito, non che il servizio rispondesse — due cose diverse, e a chi guarda
// l'esito sembrano la stessa. Con l'auto-update acceso quel riavvio avviene da
// solo su ogni nodo della flotta, quindi un esito non verificato si moltiplica.
test('dispatch restart: un servizio che NON torna su e\' un fallimento, non un successo', async () => {
  const { home } = initHome();
  const logs = [];
  const opts = {
    home, platform: 'linux',
    execImpl: (_bin, args) => (args.includes('is-active') ? 'active' : ''),
    ensureTmuxSurvivalImpl: () => ({ killMode: 'process' }),
    log: (x) => logs.push(x),
    restartImpl: () => ({ restarted: true, runtimeOwner: 'portable' }),
    probeStatusImpl: async () => null, lang: 'en', // nessuna risposta: non e' il caso 401
    waitForRuntimeImpl: async () => false, // il comando parte, il processo non risponde
    // Porta ancora occupata: qualcosa la tiene senza servire, quindi non c'e'
    // niente da ritentare e il rimedio non e' riavviare.
    portAvailableImpl: async () => false,
    startPortableImpl: () => { throw new Error('non deve riavviare a porta occupata'); },
  };
  const out = await dispatch(['restart'], opts);

  assert.equal(out.code, 1, 'un riavvio non verificato non deve uscire 0');
  const detto = logs.join('\n');
  assert.match(detto, /NON risponde/);
  assert.match(detto, /porta e' ancora occupata|porta e’ ancora occupata/);
  assert.match(detto, /log del servizio/);
  fs.rmSync(home, { recursive: true, force: true });
});

// LA CAUSA, e il rimedio che ne discende. Sul percorso portatile — quello di
// Termux, dove nessun gestore di servizi rialza il processo — `restart` avvia
// il nuovo SUBITO dopo aver fermato il vecchio, senza aspettare che muoia ne'
// che la porta si liberi. Il nuovo non riesce ad ascoltare, esce, e nessuno se
// ne accorge. Il percorso dell'auto-update aspetta gia' fino a sei secondi: le
// due strade erano divergenti, e quella digitata a mano era la meno prudente.
test('dispatch restart: porta libera e servizio assente -> riprova UNA volta', async () => {
  const { home } = initHome();
  const logs = [];
  const avvii = [];
  let giro = 0;
  const out = await dispatch(['restart'], {
    home, platform: 'linux',
    execImpl: (_bin, args) => (args.includes('is-active') ? 'active' : ''),
    ensureTmuxSurvivalImpl: () => ({ killMode: 'process' }),
    log: (x) => logs.push(x),
    // Primo controllo: assente. Secondo, dopo il riavvio: presente.
    restartImpl: () => ({ restarted: true, runtimeOwner: 'portable' }),
    probeStatusImpl: async () => null, lang: 'en', // nessuna risposta: non e' il caso 401
    waitForRuntimeImpl: async () => { giro += 1; return giro > 1; },
    portAvailableImpl: async () => true, // il processo e' uscito davvero
    startPortableImpl: () => { avvii.push('start'); return { started: true }; },
  });

  assert.equal(out.code, 0, 'il recupero riuscito e\' un successo');
  assert.equal(avvii.length, 1, 'una volta sola: ripetere trasformerebbe un guasto in un ciclo');
  assert.match(logs.join('\n'), /Riprovo una volta/);
  assert.match(logs.join('\n'), /secondo tentativo/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('dispatch restart: se non resta su nemmeno al secondo avvio, e\' un fallimento', async () => {
  const { home } = initHome();
  const logs = [];
  const avvii = [];
  const out = await dispatch(['restart'], {
    home, platform: 'linux',
    execImpl: (_bin, args) => (args.includes('is-active') ? 'active' : ''),
    ensureTmuxSurvivalImpl: () => ({ killMode: 'process' }),
    log: (x) => logs.push(x),
    restartImpl: () => ({ restarted: true, runtimeOwner: 'portable' }),
    probeStatusImpl: async () => null, lang: 'en', // nessuna risposta: non e' il caso 401
    waitForRuntimeImpl: async () => false,
    portAvailableImpl: async () => true,
    startPortableImpl: () => { avvii.push('start'); return { started: true }; },
  });

  assert.equal(out.code, 1);
  assert.equal(avvii.length, 1, 'un solo ritentativo, non un ciclo');
  assert.match(logs.join('\n'), /nemmeno dopo un secondo avvio/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('managed stop/restart protect tmux before systemd and restart closes managed tunnels', () => {
  const { home } = initHome();
  const stopEvents = [];
  const stopResult = stop({
    home, accountHome: home, platform: 'linux', log: () => {},
    execImpl: (_bin, args) => args.includes('is-active') ? 'active' : '',
    ensureTmuxSurvivalImpl: () => stopEvents.push('protect'),
    stopTunnelsImpl: () => stopEvents.push('tunnels'),
  });
  assert.equal(stopResult.stopped, true);
  assert.deepEqual(stopEvents, ['protect', 'tunnels']);

  const restartEvents = [];
  const restartResult = restart({
    home, accountHome: home, platform: 'linux', log: () => {},
    execImpl: (_bin, args) => {
      if (args.includes('is-active')) return 'active';
      if (args.includes('restart')) restartEvents.push('restart');
      return '';
    },
    ensureTmuxSurvivalImpl: () => restartEvents.push('protect'),
    stopTunnelsImpl: () => restartEvents.push('tunnels'),
  });
  assert.equal(restartResult.restarted, true);
  assert.deepEqual(restartEvents, ['protect', 'tunnels', 'restart']);
  fs.rmSync(home, { recursive: true, force: true });
});

test('restart Termux ripara gli script legacy senza cambiare config, token o boot opt-in', () => {
  const { home, token } = initHome();
  const main = path.join(home, '.termux', 'boot', 'nexuscrew.sh');
  const fleet = path.join(home, '.termux', 'boot', 'nexuscrew-fleet.sh');
  fs.mkdirSync(path.dirname(main), { recursive: true });
  fs.writeFileSync(main, '#!/bin/sh\ncd -- "$HOME/.nexuscrew"\n');
  fs.writeFileSync(fleet, '#!/bin/sh\ncd -- "/global/npm/package"\n');
  const configBefore = fs.readFileSync(path.join(home, '.nexuscrew', 'config.json'));
  let starts = 0;
  const result = restart({
    home,
    platform: 'termux',
    tmuxOk: true,
    chdirImpl: (target) => { assert.equal(target, home); },
    startPortableImpl: () => { starts += 1; return { started: true, pid: 43210 }; },
    log: () => {},
  });
  assert.equal(result.restarted, true);
  assert.equal(starts, 1);
  assert.match(fs.readFileSync(main, 'utf8'), /^\s*cd -- "\$HOME"\s*$/m);
  assert.match(fs.readFileSync(fleet, 'utf8'), /^\s*cd -- "\$HOME"\s*$/m);
  assert.equal(fs.readFileSync(path.join(home, '.nexuscrew', 'token'), 'utf8').trim(), token);
  assert.deepEqual(fs.readFileSync(path.join(home, '.nexuscrew', 'config.json')), configBefore);
  assert.equal(fs.existsSync(path.join(home, '.nexuscrew', 'service-cwd-migration.pending')), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('restart Termux non abilita boot se gli script non erano installati', () => {
  const { home } = initHome();
  let starts = 0;
  const result = restart({
    home,
    platform: 'termux',
    chdirImpl: (target) => { assert.equal(target, home); },
    startPortableImpl: () => { starts += 1; return { started: true, pid: 43211 }; },
    log: () => {},
  });
  assert.equal(result.restarted, true);
  assert.equal(starts, 1);
  assert.equal(fs.existsSync(path.join(home, '.termux', 'boot', 'nexuscrew.sh')), false);
  assert.equal(fs.existsSync(path.join(home, '.termux', 'boot', 'nexuscrew-fleet.sh')), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('stopManagedTunnels ripulisce anche un supervisor orfano non piu nel node store', () => {
  const { home } = initHome();
  const orphan = path.join(home, '.nexuscrew', 'tunnels', 'orphan.pid');
  pidf.writePidfile(orphan, 2147483647, 'node tunnel-supervisor.js ssh -N');
  const stopped = stopManagedTunnels({ home });
  assert.deepEqual(stopped, ['orphan']);
  assert.equal(fs.existsSync(orphan), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('managed restart fails closed when tmux survival protection cannot be installed', () => {
  const { home } = initHome();
  const calls = [];
  const result = restart({
    home, accountHome: home, platform: 'linux', log: () => {}, stopTunnelsImpl: () => calls.push('tunnels'),
    execImpl: (_bin, args) => {
      if (args.includes('is-active')) return 'active';
      if (args.includes('restart')) calls.push('restart');
      return '';
    },
    ensureTmuxSurvivalImpl: () => { throw new Error('drop-in denied'); },
  });
  assert.equal(result.restarted, false);
  assert.match(result.reason, /drop-in denied/);
  assert.deepEqual(calls, []);
  fs.rmSync(home, { recursive: true, force: true });
});

test('managed stop/restart guard failure leaves portable owner and tunnels untouched', async (t) => {
  const { home } = initHome();
  const { child } = portableFixture(home);
  t.after(() => { try { child.kill('SIGKILL'); } catch (_) {} fs.rmSync(home, { recursive: true, force: true }); });
  for (const action of [stop, restart]) {
    const mutations = [];
    const result = action({
      home, accountHome: home, platform: 'linux', log: () => {},
      execImpl: (_bin, args) => {
        if (args.includes('is-active')) return 'active';
        mutations.push(args[2] || args[0]);
        return '';
      },
      ensureTmuxSurvivalImpl: () => { throw new Error('unsafe KillMode'); },
      stopPortableImpl: () => { mutations.push('portable'); return { killed: true, pid: child.pid }; },
      stopTunnelsImpl: () => mutations.push('tunnels'),
    });
    assert.equal(action === stop ? result.stopped : result.restarted, false);
    assert.match(result.reason, /unsafe KillMode/);
    assert.deepEqual(mutations, []);
    assert.equal(pidf.pidExists(child.pid), true);
  }
});

// --- legacy commands removed from the public surface ---

test('legacy configuration commands restano privati mentre init e pubblico', () => {
  const logs = [];
  for (const command of ['start', 'url', 'logs', 'update']) {
    assert.equal(dispatch([command], { log: (m) => logs.push(m) }).code, 1);
  }
  assert.ok(logs.join('\n').includes('nexuscrew show'));
});

// --- serve ---

test('serve: serverStart chiamato (mock)', () => {
  let called = false;
  serve({ fleetEnabled: false, serverStart: () => { called = true; } });
  assert.equal(called, true);
});

test('serve: bootstrap Fleet copre service manager e Termux:Boot', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-serve-fleet-'));
  let presentAtStart = false;
  serve({
    home,
    serverStart: () => { presentAtStart = fs.existsSync(path.join(home, '.nexuscrew', 'fleet.json')); },
  });
  assert.equal(presentAtStart, true);
  fs.rmSync(home, { recursive: true, force: true });
});

test('serve Termux ripara automaticamente entrambi gli script boot legacy prima del runtime', () => {
  const { home, token } = initHome();
  const main = path.join(home, '.termux', 'boot', 'nexuscrew.sh');
  const fleet = path.join(home, '.termux', 'boot', 'nexuscrew-fleet.sh');
  fs.mkdirSync(path.dirname(main), { recursive: true });
  fs.writeFileSync(main, '#!/bin/sh\ncd -- "$HOME/.nexuscrew"\n');
  fs.writeFileSync(fleet, '#!/bin/sh\ncd -- "/replaceable/npm/package"\n');
  const configBefore = fs.readFileSync(path.join(home, '.nexuscrew', 'config.json'));
  let chdir = null;
  let started = false;
  serve({
    home,
    platform: 'termux',
    tmuxOk: true,
    chdirImpl: (target) => { chdir = target; },
    lifecycleWarn: () => {},
    // This test is about the boot scripts; the pid file guard has its own suite.
    claimServiceImpl: () => ({ runId: 'f'.repeat(32) }),
    serverStart: () => {
      started = true;
      assert.match(fs.readFileSync(main, 'utf8'), /^\s*cd -- "\$HOME"\s*$/m);
      assert.match(fs.readFileSync(fleet, 'utf8'), /^\s*cd -- "\$HOME"\s*$/m);
    },
  });
  assert.equal(started, true);
  assert.equal(chdir, home);
  assert.equal(fs.readFileSync(path.join(home, '.nexuscrew', 'token'), 'utf8').trim(), token);
  assert.deepEqual(fs.readFileSync(path.join(home, '.nexuscrew', 'config.json')), configBefore);
  assert.equal(fs.existsSync(path.join(home, '.nexuscrew', 'service-cwd-migration.pending')), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('serve --pidfile: writes pidfile, bare exit preserves pidfile and quiescent shutdown removes own pidfile', async (t) => {
  const tmpPid = path.join(os.tmpdir(), 'nc-serve-test-' + process.pid + '-' + Date.now() + '.pid');
  const prevPidEnv = process.env.NEXUSCREW_PIDFILE;
  process.env.NEXUSCREW_PIDFILE = tmpPid;
  fs.rmSync(tmpPid, { force: true });
  t.after(() => {
    if (prevPidEnv === undefined) delete process.env.NEXUSCREW_PIDFILE;
    else process.env.NEXUSCREW_PIDFILE = prevPidEnv;
    fs.rmSync(tmpPid, { force: true });
  });

  // 1) Mock serverStart returning undefined: pidfile is preserved even on bare exit
  let started = false;
  const mockCtl = serve({ pidfile: true, fleetEnabled: false, serverStart: () => { started = true; } });
  assert.equal(started, true);
  assert.ok(fs.existsSync(tmpPid));
  process.emit('exit');
  assert.ok(fs.existsSync(tmpPid)); // bare OS exit never removes the pidfile
  const undefOutcome = await mockCtl.shutdown({ reason: 'programmatic' });
  assert.equal(undefOutcome.quiescent, false);
  assert.equal(undefOutcome.pidfileRemoved, false);
  assert.ok(fs.existsSync(tmpPid));

  // 2) Mock serverStart with quiescent closeOrdered: shutdown removes own pidfile
  fs.rmSync(tmpPid, { force: true });
  const fakeServer = {
    closeOrdered: async ({ reason, deadlineMono } = {}) => ({
      ok: true,
      quiescent: true,
      timedOut: false,
      elapsedMs: 1,
      counts: { activeOps: 0, activeClaims: 0, forcedConnections: 0, residues: [] },
      codes: [],
      fleet: null,
      reason,
      deadlineMono,
    }),
  };
  const quietCtl = serve({ pidfile: true, fleetEnabled: false, serverStart: () => fakeServer });
  assert.ok(fs.existsSync(tmpPid));
  const quietOutcome = await quietCtl.shutdown({ reason: 'programmatic' });
  assert.equal(quietOutcome.quiescent, true);
  assert.equal(quietOutcome.pidfileRemoved, true);
  assert.ok(!fs.existsSync(tmpPid));
});

test('serve --pidfile: already-running -> throw (no double start)', (t) => {
  const tmpPid = path.join(os.tmpdir(), 'nc-serve-running-' + process.pid + '.pid');
  t.after(() => { fs.rmSync(tmpPid, { force: true }); delete process.env.NEXUSCREW_PIDFILE; });
  process.env.NEXUSCREW_PIDFILE = tmpPid;
  fs.rmSync(tmpPid, { force: true });
  // pre-crea pidfile con pid vivo (self) e nascita attestata dal writer reale
  pidf.writePidfile(tmpPid, process.pid, 'node');
  assert.throws(
    () => serve({ pidfile: true, fleetEnabled: false, serverStart: () => {} }),
    /already running/i,
  );
});

// --- start/stop/status per-platform (mock execImpl) ---

test('start linux: systemctl --user start (mock)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-start-linux-'));
  try {
    const calls = [];
    const r = start({ platform: 'linux', home, accountHome: home, execImpl: (b, a) => calls.push([b, a]), log: () => {} });
    assert.equal(r.started, true);
    assert.ok(calls.some((c) => c[0] === 'systemctl' && c[1].includes('start')));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('start mac: launchctl kickstart (mock)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-start-mac-'));
  try {
    const calls = [];
    const r = start({ platform: 'mac', uid: 501, home, accountHome: home, execImpl: (b, a) => calls.push([b, a]), log: () => {} });
    assert.equal(r.started, true);
    assert.ok(calls.some((c) => c[0] === 'launchctl' && c[1].includes('kickstart')));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('start mac: se non caricato bootstrap domain-target, poi kickstart; errori non crashano', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-mac-start-'));
  const calls = [];
  const r = start({
    platform: 'mac', uid: 501, home, accountHome: home,
    execImpl: (b, a) => {
      calls.push([b, a]);
      if (a[0] === 'kickstart' && calls.length === 1) throw new Error('not loaded');
    },
    log: () => {},
  });
  assert.equal(r.started, true);
  assert.ok(calls.some(([b, a]) => b === 'launchctl' && a[0] === 'bootstrap'
    && a[1] === 'gui/501' && a[2].endsWith('com.mmmbuto.nexuscrew.plist')));
  const failed = start({ platform: 'mac', uid: 501, home, accountHome: home, execImpl: () => { throw new Error('launchd down'); }, log: () => {} });
  assert.equal(failed.started, false);
  assert.match(failed.reason, /launchd down/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('stop linux: systemctl --user stop (mock)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-stop-linux-'));
  try {
    const calls = []; let tunnelsStopped = 0;
    const r = stop({
      home, accountHome: home, platform: 'linux',
      execImpl: (b, a) => { calls.push([b, a]); return a.includes('is-active') ? 'active' : ''; },
      ensureTmuxSurvivalImpl: () => ({ killMode: 'process' }),
      stopTunnelsImpl: () => { tunnelsStopped += 1; }, log: () => {},
    });
    assert.equal(r.stopped, true);
    assert.ok(calls.some((c) => c[1].includes('stop')));
    assert.equal(tunnelsStopped, 1);
    const failed = stop({
      home, accountHome: home, platform: 'linux',
      execImpl: (_b, a) => { if (a.includes('is-active')) return 'active'; throw new Error('unit missing'); },
      ensureTmuxSurvivalImpl: () => ({ killMode: 'process' }),
      stopTunnelsImpl: () => { tunnelsStopped += 1; }, log: () => {},
    });
    assert.equal(failed.stopped, false);
    assert.equal(tunnelsStopped, 2, 'i tunnel vengono fermati anche se systemd fallisce');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('stop mac: bootout ferma davvero il job KeepAlive e pulisce i tunnel anche su errore', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-stop-mac-'));
  try {
    const calls = [];
    const r = stop({ home, accountHome: home, platform: 'mac', uid: 501, execImpl: (b, a) => calls.push([b, a]), stopTunnelsImpl: () => {}, log: () => {} });
    assert.equal(r.stopped, true);
    assert.ok(calls.some(([b, a]) => b === 'launchctl' && a[0] === 'bootout' && a[1] === 'gui/501/com.mmmbuto.nexuscrew'));
    let cleaned = 0;
    const failed = stop({
      home, accountHome: home, platform: 'mac', uid: 501,
      execImpl: (_b, a) => { if (a[0] === 'print') return ''; throw new Error('not loaded'); },
      stopTunnelsImpl: () => { cleaned += 1; }, log: () => {},
    });
    assert.equal(failed.stopped, false);
    assert.match(failed.reason, /not loaded/);
    assert.equal(cleaned, 1);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('stop termux: no pidfile e idempotente e pulisce supervisor orfani', () => {
  const tmpPid = path.join(os.tmpdir(), 'nc-stop-nopid-' + process.pid + '.pid');
  process.env.NEXUSCREW_PIDFILE = tmpPid;
  fs.rmSync(tmpPid, { force: true });
  let tunnelsStopped = 0;
  const r = stop({ platform: 'termux', execImpl: () => {}, stopTunnelsImpl: () => { tunnelsStopped += 1; }, log: () => {} });
  assert.equal(r.stopped, true);
  assert.equal(r.alreadyStopped, true);
  assert.match(r.reason, /no pidfile/);
  assert.equal(tunnelsStopped, 1, 'Termux stop pulisce anche supervisor orfani');
  delete process.env.NEXUSCREW_PIDFILE;
});

test('status linux: systemctl is-active (mock)', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-status-linux-'));
  try {
    const r = await status({
      platform: 'linux',
      execImpl: (b, a) => 'active',
      log: () => {},
      home,
      accountHome: home,
    });
    assert.equal(r.platform, 'linux');
    assert.equal(r.running, true);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('status: celle con ncControl dal server locale, non fatale se non risponde', async () => {
  const { home } = initHome();
  // fetch iniettabile: il server locale risponde con una cella dello strato
  // e una di un server PRECEDENTE (campo ncControl assente).
  const fetchVivo = async (url) => {
    if (!String(url).includes('/api/fleet/status')) return { status: 404 };
    return {
      status: 200,
      json: async () => ({
        cells: [
          { cell: 'dev', label: 'Dev', active: true, tmux: true, ncControl: 'attested' },
          { cell: 'vecchia', active: true, tmux: true },
        ],
      }),
    };
  };
  const base = { home, accountHome: home, platform: 'linux', execImpl: () => 'active', log: () => {}, fetchImpl: fetchVivo };
  const r = await status(base);
  assert.ok(Array.isArray(r.cells), 'server vivo: la sezione celle c\'e\'');
  const dev = r.cells.find((c) => c.cell === 'dev');
  assert.equal(dev.label, 'Dev');
  assert.equal(dev.ncControl, 'attested');
  assert.match(dev.ncControlText, /attestato/i);
  const vecchia = r.cells.find((c) => c.cell === 'vecchia');
  assert.equal(vecchia.ncControl, 'unverifiable', 'campo assente: MAI un none ricostruito');
  assert.match(vecchia.ncControlText, /non verificabile/i);
  // lingua esplicita: la stessa osservazione, testo localizzato
  const ren = await status({ ...base, lang: 'en' });
  assert.match(ren.cells.find((c) => c.cell === 'dev').ncControlText, /attested/i);
  // server fermo (fetch che rifiuta): status NON fallisce, nessuna sezione celle
  const rFermo = await status({ ...base, fetchImpl: async () => { throw new Error('connection refused'); } });
  assert.equal(rFermo.cells, null);
  assert.equal(rFermo.running, true);
  fs.rmSync(home, { recursive: true, force: true });
});

test('status termux: boot-script + pidfile state', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-st-'));
  const tmpPid = path.join(tmpHome, 'nexuscrew.pid');
  process.env.NEXUSCREW_PIDFILE = tmpPid;
  fs.rmSync(tmpPid, { force: true });
  // no boot script, no pidfile -> not installed, not running
  const r = await status({ platform: 'termux', execImpl: () => {}, log: () => {}, home: tmpHome });
  assert.equal(r.bootScriptInstalled, false);
  assert.equal(r.running, false);
  // crea boot script -> installed
  fs.mkdirSync(path.join(tmpHome, '.termux', 'boot'), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, '.termux', 'boot', 'nexuscrew.sh'), 'x');
  const r2 = await status({ platform: 'termux', execImpl: () => {}, log: () => {}, home: tmpHome });
  assert.equal(r2.bootScriptInstalled, true);
  assert.equal(r2.running, false); // nessun pidfile vivo
  delete process.env.NEXUSCREW_PIDFILE;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('linux/mac lifecycle riconosce un runtime portable anche col service manager inattivo', async (t) => {
  for (const platform of ['linux', 'mac']) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `nc-portable-${platform}-`));
    fs.mkdirSync(path.join(home, '.nexuscrew'), { recursive: true });
    const { child } = portableFixture(home);
    t.after(() => { try { child.kill('SIGKILL'); } catch (_) {} fs.rmSync(home, { recursive: true, force: true }); });
    const out = await status({ home, platform, uid: 501, log: () => {}, execImpl: () => { throw new Error('inactive'); } });
    assert.equal(out.running, true);
    assert.equal(out.runtimeOwner, 'portable');
    assert.equal(out.portablePid, child.pid);
    const stopped = stop({ home, platform, uid: 501, log: () => {}, execImpl: () => { throw new Error('inactive'); }, stopTunnelsImpl: () => {} });
    assert.equal(stopped.stopped, true);
    assert.deepEqual(stopped.stoppedOwners, ['portable']);
    await childExit(child);
  }
});

test('restart portable usa lo stesso owner; un conflitto viene ricondotto al managed owner', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-runtime-owner-'));
  fs.mkdirSync(path.join(home, '.nexuscrew'), { recursive: true });
  t.after(() => {
    try { fermaServeDaPidfile(home); } catch (_) {}
    fs.rmSync(home, { recursive: true, force: true });
  });

  let portableStarts = 0;
  const first = portableFixture(home);
  t.after(() => { try { first.child.kill('SIGKILL'); } catch (_) {} });
  const portable = restart({
    home, platform: 'linux', log: () => {}, execImpl: () => { throw new Error('inactive'); },
    stopTunnelsImpl: () => {}, startPortableImpl: () => { portableStarts += 1; return { started: true }; },
  });
  assert.equal(portable.owner, 'portable');
  assert.equal(portable.runtimeOwner, 'portable');
  assert.equal(portable.restarted, true);
  assert.equal(portableStarts, 1);
  await childExit(first.child);

  const second = portableFixture(home);
  t.after(() => { try { second.child.kill('SIGKILL'); } catch (_) {} });
  const calls = [];
  const conflict = restart({
    home, accountHome: home, platform: 'linux', log: () => {}, stopTunnelsImpl: () => {},
    execImpl: (bin, args) => { calls.push([bin, args]); return args.includes('is-active') ? 'active' : ''; },
    ensureTmuxSurvivalImpl: () => ({ killMode: 'process' }),
  });
  assert.equal(conflict.owner, 'conflict');
  assert.equal(conflict.runtimeOwner, 'managed');
  assert.equal(conflict.restarted, true);
  assert.ok(calls.some(([bin, args]) => bin === 'systemctl' && args.includes('restart')));
  await childExit(second.child);
});

test('dispatch serve: chiama serve + keepAlive (no exit, server resta vivo)', (t) => {
  let called = false;
  const r = dispatch(['serve'], { fleetEnabled: false, serverStart: () => { called = true; }, log: () => {} });
  t.after(() => {
    if (r && typeof r.disposeSignals === 'function') r.disposeSignals();
  });
  assert.equal(r.code, 0);
  assert.equal(r.keepAlive, true); // serve non deve exit (server.listen tiene il processo)
  assert.equal(called, true);
  assert.equal(typeof r.disposeSignals, 'function');
  assert.ok(r.controller);
});

test('dispatch serve --pidfile: bare exit preserves pidfile and an attested owned shutdown removes it', async (t) => {
  // The owned positive must cross the production server: a dedicated child
  // process runs the real dispatch (which mints the process owner) with the
  // production serverStart, so the binding, the hook and the validated
  // cleanup travel the product. The two proven properties stay separate:
  // the bare 'exit' event alone never removes the pidfile, and only an
  // attested owned shutdown does.
  const homePos = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-dispatch-owned-pos-'));
  const pidPos = path.join(homePos, 'owned-pos.pid');
  const commandsPath = require.resolve('../lib/cli/commands.js');
  const posScript = path.join(homePos, 'owned-positive-cli.js');
  fs.writeFileSync(posScript, `'use strict';
const fs = require('node:fs');
const { dispatch } = require(${JSON.stringify(commandsPath)});
const r = dispatch(['serve', '--pidfile'], {
  home: ${JSON.stringify(homePos)},
  port: 0,
  panelPort: 0,
  fleetEnabled: false,
  protectSharedTmuxServer: false,
  liveBridgeEnabled: false,
  autoUpdate: false,
  log: () => {},
});
(async () => {
  await new Promise((res) => { if (r.server.listening) res(); else r.server.once('listening', res); });
  const existsAtStart = fs.existsSync(${JSON.stringify(pidPos)});
  process.emit('exit');
  const existsAfterBareExit = fs.existsSync(${JSON.stringify(pidPos)});
  const outcome = await r.controller.shutdown({ reason: 'programmatic' });
  const so = r.server.shutdownController.state().outcome;
  process.stdout.write('POS|' + JSON.stringify({
    existsAtStart,
    existsAfterBareExit,
    quiescent: outcome.quiescent,
    pidfileRemoved: outcome.pidfileRemoved,
    existsAfterShutdown: fs.existsSync(${JSON.stringify(pidPos)}),
    cleanupOutcome: so.cleanup && so.cleanup.outcome,
    serverOk: so.ok,
  }) + '\\n');
  process.exit(0);
})().catch((e) => { console.error(String((e && e.message) || e)); process.exit(1); });
`);
  t.after(() => { try { fs.rmSync(homePos, { recursive: true, force: true }); } catch (_) {} });
  const posChild = spawn(process.execPath, [posScript], {
    cwd: path.dirname(commandsPath),
    env: { ...process.env, HOME: homePos, NEXUSCREW_PIDFILE: pidPos },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let posOut = '';
  let posErr = '';
  posChild.stdout.on('data', (d) => { posOut += d.toString('utf8'); });
  posChild.stderr.on('data', (d) => { posErr += d.toString('utf8'); });
  t.after(() => {
    if (posChild.exitCode === null && posChild.signalCode === null) {
      try { posChild.kill('SIGKILL'); } catch (_) {}
    }
  });
  const posExit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`positive child timeout: ${posErr}`)), 15000);
    posChild.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
  assert.equal(posExit.code, 0, `positive child stderr=${posErr} stdout=${posOut}`);
  const posLine = posOut.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('POS|')).pop();
  assert.ok(posLine, `missing POS line: stdout=${posOut}`);
  const pos = JSON.parse(posLine.slice('POS|'.length));
  assert.equal(pos.existsAtStart, true, JSON.stringify(pos));
  assert.equal(pos.existsAfterBareExit, true, 'the bare exit event alone must preserve the pidfile');
  assert.equal(pos.cleanupOutcome, 'done', 'the owned shutdown must be attested by a validated cleanup');
  assert.equal(pos.serverOk, true);
  assert.equal(pos.quiescent, true);
  assert.equal(pos.pidfileRemoved, true);
  assert.equal(pos.existsAfterShutdown, false, 'an attested owned shutdown removes its own pidfile');

  // The historic closeOrdered-only double is now an explicit conservative
  // negative: with the process owner minted by the dispatch, a green result
  // without the owned cleanup attestation can never be quiescent.
  const homeNeg = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-dispatch-owned-neg-'));
  const pidNeg = path.join(homeNeg, 'owned-neg.pid');
  const negScript = path.join(homeNeg, 'owned-negative-cli.js');
  fs.writeFileSync(negScript, `'use strict';
const fs = require('node:fs');
const { dispatch } = require(${JSON.stringify(commandsPath)});
const fakeServer = {
  closeOrdered: async () => ({
    ok: true,
    quiescent: true,
    timedOut: false,
    elapsedMs: 1,
    counts: { activeOps: 0, activeClaims: 0, forcedConnections: 0, residues: 0 },
    codes: [],
    fleet: null,
  }),
};
const r = dispatch(['serve', '--pidfile'], {
  home: ${JSON.stringify(homeNeg)},
  fleetEnabled: false,
  log: () => {},
  serverStart: () => fakeServer,
});
(async () => {
  const outcome = await r.controller.shutdown({ reason: 'programmatic' });
  process.stdout.write('NEG|' + JSON.stringify({
    quiescent: outcome.quiescent,
    codes: outcome.codes,
    pidfileRemoved: outcome.pidfileRemoved,
    pidfileStatus: outcome.pidfileStatus,
    existsAfter: fs.existsSync(${JSON.stringify(pidNeg)}),
  }) + '\\n');
  process.exit(0);
})().catch((e) => { console.error(String((e && e.message) || e)); process.exit(1); });
`);
  t.after(() => { try { fs.rmSync(homeNeg, { recursive: true, force: true }); } catch (_) {} });
  const negChild = spawn(process.execPath, [negScript], {
    cwd: path.dirname(commandsPath),
    env: { ...process.env, HOME: homeNeg, NEXUSCREW_PIDFILE: pidNeg },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let negOut = '';
  let negErr = '';
  negChild.stdout.on('data', (d) => { negOut += d.toString('utf8'); });
  negChild.stderr.on('data', (d) => { negErr += d.toString('utf8'); });
  t.after(() => {
    if (negChild.exitCode === null && negChild.signalCode === null) {
      try { negChild.kill('SIGKILL'); } catch (_) {}
    }
  });
  const negExit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`negative child timeout: ${negErr}`)), 15000);
    negChild.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
  assert.equal(negExit.code, 0, `negative child stderr=${negErr}`);
  const negLine = negOut.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('NEG|')).pop();
  assert.ok(negLine, `missing NEG line: stdout=${negOut}`);
  const neg = JSON.parse(negLine.slice('NEG|'.length));
  assert.equal(neg.quiescent, false, JSON.stringify(neg));
  assert.ok(neg.codes.includes('CLEANUP_REFUSED'), `codes must carry CLEANUP_REFUSED: ${negLine}`);
  assert.equal(neg.pidfileRemoved, false);
  assert.equal(neg.pidfileStatus, 'skipped');
  assert.equal(neg.existsAfter, true, 'the pidfile must stay conserved');
});

test('dispatch serve --pidfile with an injected ownerless coordinator keeps the legacy closeOrdered-only contract', async (t) => {
  // Explicit legacy case, distinct from the owned positives above: a
  // coordinator injected WITHOUT the process owner keeps accepting the
  // closeOrdered-only contract — that compatibility belongs to the
  // ownerless coordinator alone.
  const { createServeShutdownCoordinator } = require('../lib/cli/shutdown-coordinator.js');
  const tmpPid = path.join(os.tmpdir(), 'nc-dispatch-serve-legacy-' + process.pid + '-' + Date.now() + '.pid');
  const prevPidEnv = process.env.NEXUSCREW_PIDFILE;
  process.env.NEXUSCREW_PIDFILE = tmpPid;
  fs.rmSync(tmpPid, { force: true });
  let r = null;
  t.after(() => {
    if (r && typeof r.disposeSignals === 'function') r.disposeSignals();
    if (prevPidEnv === undefined) delete process.env.NEXUSCREW_PIDFILE;
    else process.env.NEXUSCREW_PIDFILE = prevPidEnv;
    fs.rmSync(tmpPid, { force: true });
  });
  const fakeServer = {
    closeOrdered: async () => ({
      ok: true,
      quiescent: true,
      timedOut: false,
      elapsedMs: 1,
      counts: { activeOps: 0, activeClaims: 0, forcedConnections: 0, residues: 0 },
      codes: [],
      fleet: null,
    }),
  };
  const legacyWarns = [];
  const coordinator = createServeShutdownCoordinator({
    writeLine: (line) => legacyWarns.push(line),
  });
  r = dispatch(['serve', '--pidfile'], {
    fleetEnabled: false,
    serverStart: () => fakeServer,
    log: () => {},
    shutdownCoordinator: coordinator,
  });
  assert.equal(r.code, 0);
  assert.equal(r.keepAlive, true);
  assert.ok(fs.existsSync(tmpPid));
  process.emit('exit');
  assert.ok(fs.existsSync(tmpPid));
  const outcome = await r.controller.shutdown({ reason: 'programmatic' });
  assert.equal(outcome.quiescent, true);
  assert.equal(outcome.pidfileRemoved, true);
  assert.ok(!fs.existsSync(tmpPid));
  assert.deepEqual(legacyWarns, [], 'the quiescent legacy shutdown emits no warning');
});

// ---------------------------------------------------------------------------
// Helpers interni usati dalla PWA/runtime; non sono comandi CLI pubblici.
// ---------------------------------------------------------------------------

test('url helper: costruisce URL autenticato', () => {
  const { home, token } = initHome();
  const l = [];
  const r = url({ log: (m) => l.push(m), home });
  assert.equal(r.hasToken, true);
  assert.ok(l.join('\n').includes(`#token=${token}`)); // url e' l'UNICO posto col token in chiaro
  const l2 = [];
  url({ log: (m) => l2.push(m), home, qr: true });
  assert.ok(l2.join('\n').includes('█')); // QR ASCII presente (no snapshot fragile)
  fs.rmSync(home, { recursive: true, force: true });
});

test('status --json: roles+nodes progettati, porta da config, MAI il token', async () => {
  const { home, token, port } = initHome();
  const l = [];
  const r = await status({
    home, platform: 'linux', log: (m) => l.push(m),
    execImpl: () => { throw new Error('inactive'); },
    fetchImpl: async () => { throw new Error('connection refused'); }, // isolato: mai una fetch reale
    json: true,
  });
  const out = JSON.parse(l.join('\n'));
  assert.deepEqual(out.roles, { client: false, node: false });
  assert.deepEqual(out.nodes, []);
  assert.equal(out.port, port);
  assert.equal(out.url, `http://127.0.0.1:${port}/`); // url in status SENZA token
  assert.equal(out.cells, null); // server locale non raggiungibile: nessuna sezione celle
  assert.ok(r.cells === null || r.cells === undefined);
  assert.ok(!l.join('\n').includes(token));
  fs.rmSync(home, { recursive: true, force: true });
});

test('status: roles letti dal config.json (default entrambi off)', async () => {
  const { home } = initHome();
  const cp = path.join(home, '.nexuscrew', 'config.json');
  fs.writeFileSync(cp, JSON.stringify({ port: 41822, roles: { client: true, node: false } }) + '\n');
  const r = await status({ home, platform: 'linux', json: true, log: () => {}, execImpl: () => { throw new Error('x'); } });
  assert.deepEqual(r.roles, { client: true, node: false });
  fs.rmSync(home, { recursive: true, force: true });
});

test('no token nei log: status e logs non stampano il token', () => {
  const { home, token } = initHome();
  const s = [];
  status({ home, platform: 'linux', log: (m) => s.push(m), execImpl: () => { throw new Error('x'); } });
  assert.ok(!s.join('\n').includes(token));
  const l = [];
  logs({ home, platform: 'linux', log: (m) => l.push(m), spawnImpl: () => ({}) });
  assert.ok(!l.join('\n').includes(token));
  fs.rmSync(home, { recursive: true, force: true });
});

test('token rotate: riscrive il token (0600), non lo stampa, READONLY blocca', () => {
  const { home, token: oldTok } = initHome();
  const tokenPath = path.join(home, '.nexuscrew', 'token');
  const l = [];
  const r = tokenRotate({ home, platform: 'linux', log: (m) => l.push(m), execImpl: () => { throw new Error('inactive'); } });
  assert.equal(r.rotated, true);
  const newTok = fs.readFileSync(tokenPath, 'utf8').trim();
  assert.notEqual(newTok, oldTok);
  assert.ok(!l.join('\n').includes(newTok)); // il nuovo token NON si stampa
  assert.ok(!l.join('\n').includes(oldTok));
  assert.equal(fs.lstatSync(tokenPath).mode & 0o777, 0o600); // permessi preservati
  // READONLY blocca la rotazione
  process.env.NEXUSCREW_READONLY = '1';
  const l2 = [];
  const r2 = tokenRotate({ home, platform: 'linux', log: (m) => l2.push(m) });
  delete process.env.NEXUSCREW_READONLY;
  assert.equal(r2.rotated, false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('token rotate: service attivo -> restart (invalidazione reale)', () => {
  const { home } = initHome();
  const calls = [];
  tokenRotate({
    home, accountHome: home, platform: 'linux', log: () => {},
    execImpl: (b, a) => { calls.push([b, a]); return (a && a.includes('is-active')) ? 'active' : ''; },
    ensureTmuxSurvivalImpl: () => ({ killMode: 'process' }),
  });
  assert.ok(calls.some((c) => c[0] === 'systemctl' && c[1].includes('restart')));
  fs.rmSync(home, { recursive: true, force: true });
});

test('token rotate: guard failure happens before the token is changed', () => {
  const { home, token: oldToken } = initHome();
  const logs = [];
  const result = tokenRotate({
    home, accountHome: home, platform: 'linux', log: (line) => logs.push(line),
    execImpl: (_bin, args) => args.includes('is-active') ? 'active' : '',
    ensureTmuxSurvivalImpl: () => { throw new Error('unsafe KillMode'); },
    restartImpl: () => { throw new Error('must not restart'); },
  });
  assert.equal(result.rotated, false);
  assert.equal(result.tokenWritten, false);
  assert.equal(result.restarted, false);
  assert.equal(fs.readFileSync(path.join(home, '.nexuscrew', 'token'), 'utf8').trim(), oldToken);
  assert.match(logs.join('\n'), /annullata/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('token rotate: restart failure reports an incomplete rotation without false invalidation claim', () => {
  const { home, token: oldToken } = initHome();
  const logs = [];
  const result = tokenRotate({
    home, accountHome: home, platform: 'linux', log: (line) => logs.push(line),
    execImpl: (_bin, args) => args.includes('is-active') ? 'active' : '',
    ensureTmuxSurvivalImpl: () => ({ killMode: 'process' }),
    restartImpl: () => ({ restarted: false, reason: 'health check failed' }),
  });
  assert.equal(result.rotated, false);
  assert.equal(result.tokenWritten, true);
  assert.equal(result.restarted, false);
  assert.notEqual(fs.readFileSync(path.join(home, '.nexuscrew', 'token'), 'utf8').trim(), oldToken);
  assert.match(logs.join('\n'), /INCOMPLETA/);
  assert.doesNotMatch(logs.join('\n'), /vecchio token invalidato \(401\)/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('token rotate end-to-end: vecchio token 401, nuovo 200 (restart = reload credenziali)', async (t) => {
  const { createServer } = require('../lib/server.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-rot-'));
  const tokenPath = path.join(dir, 'token');
  const s1 = createServer({ protectSharedTmuxServer: false, home: dir, tokenPath, nodesPath: path.join(dir, 'nodes.json'), filesRoot: path.join(dir, 'files'), fleetEnabled: false, autoUpdate: false });
  await new Promise((res) => s1.server.listen(0, '127.0.0.1', res));
  const oldTok = s1.token;
  const base1 = `http://127.0.0.1:${s1.server.address().port}`;
  assert.equal((await fetch(`${base1}/api/config`, { headers: { authorization: `Bearer ${oldTok}` } })).status, 200);
  s1.server.close(); s1.watcher.close();
  // rotazione atomica del file token (service non attivo nel test -> nessun restart reale)
  tokenRotate({ home: dir, configDir: dir, tokenPath, platform: 'linux', log: () => {}, execImpl: () => { throw new Error('inactive'); } });
  // restart-equivalente: un nuovo server rilegge il file -> nuove credenziali
  const s2 = createServer({ protectSharedTmuxServer: false, home: dir, tokenPath, nodesPath: path.join(dir, 'nodes.json'), filesRoot: path.join(dir, 'files'), fleetEnabled: false, autoUpdate: false });
  await new Promise((res) => s2.server.listen(0, '127.0.0.1', res));
  t.after(() => { s2.server.close(); s2.watcher.close(); });
  const base2 = `http://127.0.0.1:${s2.server.address().port}`;
  const newTok = s2.token;
  assert.notEqual(newTok, oldTok);
  assert.equal((await fetch(`${base2}/api/config`, { headers: { authorization: `Bearer ${oldTok}` } })).status, 401);
  assert.equal((await fetch(`${base2}/api/config`, { headers: { authorization: `Bearer ${newTok}` } })).status, 200);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('logs linux: journalctl --user -u nexuscrew; -f segue', () => {
  const cap = [];
  logs({ platform: 'linux', spawnImpl: (b, a) => { cap.push([b, a]); return {}; }, log: () => {} });
  assert.equal(cap[0][0], 'journalctl');
  assert.ok(cap[0][1].includes('nexuscrew'));
  assert.ok(!cap[0][1].includes('-f'));
  const cap2 = [];
  logs({ platform: 'linux', spawnImpl: (b, a) => { cap2.push([b, a]); return {}; }, follow: true, log: () => {} });
  assert.ok(cap2[0][1].includes('-f'));
});

test('logs helper termux: tail del logfile con follow', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-logs-'));
  const cap = [];
  const r = logs({ platform: 'termux', home, follow: true, spawnImpl: (b, a) => { cap.push([b, a]); return {}; }, log: () => {} });
  assert.equal(r.keepAlive, true);
  assert.equal(cap[0][0], 'tail');
  assert.ok(cap[0][1].includes('-f'));
  assert.ok(cap[0][1].some((x) => String(x).includes('nexuscrew.log')));
  fs.rmSync(home, { recursive: true, force: true });
});

test('doctor: tutto ok -> code 0', () => {
  const { home } = initHome();
  const svc = path.join(home, '.config', 'systemd', 'user', 'nexuscrew.service');
  fs.mkdirSync(path.dirname(svc), { recursive: true });
  fs.writeFileSync(svc, `WorkingDirectory=${home}\n`);
  const l = [];
  const r = doctor({
    home, platform: 'linux', log: (m) => l.push(m), installPath: svc,
    execImpl: (b, a) => {
      if (a && a.includes('is-active')) return 'active';
      if (a && a.includes('is-enabled')) return 'enabled';
      if (a && a.includes('--property=KillMode')) return 'process';
      return '';
    },
    ptyLoad: () => ({ spawn() {} }),
    commandExists: () => true,
  });
  assert.equal(r.code, 0);
  assert.ok(r.ok);
  assert.ok(l.some((line) => line.startsWith('OK')));
  fs.rmSync(home, { recursive: true, force: true });
});

test('doctor: tmux mancante -> code 1', () => {
  const { home } = initHome();
  const r = doctor({
    home, platform: 'linux', log: () => {},
    execImpl: (b, a) => { if (a && a.includes('is-active')) return 'active'; return ''; },
    ptyLoad: () => ({}),
    commandExists: (bin) => bin !== 'tmux',
    // Senza questo seam, checkTmux userebbe la resolveCommand REALE (legge
    // il PATH vero del processo di test) per arricchire il messaggio —
    // stessa famiglia di haveTmux che ignorava opts.env e openPwa che
    // ignorava opts.resolveCommand: un test che dichiara di isolarsi col
    // seam ma per una parte del comportamento legge l'ambiente vero. Qui
    // dichiara esplicitamente "assente, nessun blocco" per restare isolato
    // e deterministico, indipendente da cosa c'e' davvero sul PATH di chi
    // esegue il test.
    resolveCommand: () => ({ found: false, path: null, blocked: [] }),
  });
  assert.equal(r.code, 1);
  assert.ok(r.checks.some((c) => c.name.includes('tmux') && !c.ok));
  fs.rmSync(home, { recursive: true, force: true });
});

test('doctor: tmux non VERIFICABILE (PATH bloccato da permessi) -> stesso fail, ma il messaggio dice "non verificabile", mai "non trovato"', () => {
  const { home } = initHome();
  const r = doctor({
    home, platform: 'linux', log: () => {},
    execImpl: (b, a) => { if (a && a.includes('is-active')) return 'active'; return ''; },
    ptyLoad: () => ({}),
    commandExists: (bin) => bin !== 'tmux',
    // resolveCommand arricchisce SOLO il messaggio: qui simula una directory
    // PATH non attraversabile che conteneva tmux — non genuinamente assente.
    resolveCommand: (bin) => (bin === 'tmux'
      ? { found: false, path: null, blocked: [{ path: '/opt/blocked/tmux', code: 'EACCES', message: 'permission denied' }] }
      : { found: true, path: `/usr/bin/${bin}`, blocked: [] }),
  });
  assert.equal(r.code, 1, 'il fail resta: non abbiamo potuto verificare, non e\' un pass');
  const tmuxCheck = r.checks.find((c) => c.name.includes('tmux') && !c.ok);
  assert.ok(tmuxCheck);
  assert.match(tmuxCheck.detail, /non verificabile/i);
  assert.doesNotMatch(tmuxCheck.detail, /non trovato/i, 'non deve dire "non trovato" quando in realta\' non ha potuto guardare');
  assert.match(tmuxCheck.detail, /EACCES/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('doctor: launchd WorkingDirectory sostituibile e un blocker su macOS', () => {
  const { checkMacServiceWorkingDirectory } = require('../lib/cli/doctor.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-doctor-mac-cwd-'));
  const plist = path.join(home, 'nexuscrew.plist');
  const render = (cwd) => `<plist><dict><key>WorkingDirectory</key><string>${cwd}</string></dict></plist>\n`;

  const missing = checkMacServiceWorkingDirectory('mac', home, path.join(home, 'missing.plist'));
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /service non installato/);

  fs.writeFileSync(plist, render(home));
  assert.equal(checkMacServiceWorkingDirectory('mac', home, plist).ok, true);

  fs.writeFileSync(plist, render(`${home}/.nexuscrew`));
  const stale = checkMacServiceWorkingDirectory('mac', home, plist);
  assert.equal(stale.ok, false);
  assert.match(stale.detail, /atteso HOME stabile/);

  assert.equal(checkMacServiceWorkingDirectory('linux', home, plist).ok, true);
  fs.rmSync(home, { recursive: true, force: true });
});

test('doctor: fleet.json mancante o invalido e un FAIL azionabile', () => {
  const { checkFleetDefinitions } = require('../lib/cli/doctor.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-doctor-fleet-'));
  const fleetPath = path.join(home, '.nexuscrew', 'fleet.json');
  const missing = checkFleetDefinitions(home, fleetPath, true);
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /assente.*nexuscrew/);
  fs.mkdirSync(path.dirname(fleetPath), { recursive: true });
  fs.writeFileSync(fleetPath, '{broken\n', { mode: 0o600 });
  const invalid = checkFleetDefinitions(home, fleetPath, true);
  assert.equal(invalid.ok, false);
  assert.match(invalid.detail, /invalido.*preservato/);
  const disabled = checkFleetDefinitions(home, fleetPath, false);
  assert.equal(disabled.ok, true);
  assert.equal(disabled.warn, true);
  fs.rmSync(home, { recursive: true, force: true });
});

test('doctor: cwd stabile copre systemd e Termux:Boot senza seguire symlink', () => {
  const { checkServiceWorkingDirectory } = require('../lib/cli/doctor.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-doctor-service-cwd-'));
  const unit = path.join(home, 'nexuscrew.service');
  const boot = path.join(home, 'nexuscrew.sh');
  fs.writeFileSync(unit, `WorkingDirectory=${home}\n`);
  assert.equal(checkServiceWorkingDirectory('linux', home, unit).ok, true);
  fs.writeFileSync(unit, `WorkingDirectory=${home}/.nexuscrew\n`);
  const staleLinux = checkServiceWorkingDirectory('linux', home, unit);
  assert.equal(staleLinux.ok, false);
  assert.match(staleLinux.detail, /atteso HOME stabile/);

  fs.writeFileSync(boot, '#!/bin/sh\ncd -- "$HOME"\n');
  assert.equal(checkServiceWorkingDirectory('termux', home, boot).ok, true);
  fs.writeFileSync(boot, '#!/bin/sh\ncd -- "$HOME/.nexuscrew"\n');
  const staleTermux = checkServiceWorkingDirectory('termux', home, boot);
  assert.equal(staleTermux.ok, false);
  assert.match(staleTermux.detail, /atteso HOME stabile/);

  const real = path.join(home, 'real.service');
  const link = path.join(home, 'link.service');
  fs.writeFileSync(real, `WorkingDirectory=${home}\n`);
  fs.symlinkSync(real, link);
  const unsafe = checkServiceWorkingDirectory('linux', home, link);
  assert.equal(unsafe.ok, false);
  assert.match(unsafe.detail, /non regolare/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('doctor e smart-up coprono anche la cwd del companion Fleet', () => {
  const {
    checkFleetServiceWorkingDirectory,
  } = require('../lib/cli/doctor.js');
  const {
    serviceDefinitionNeedsRefresh,
  } = require('../lib/cli/commands.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-doctor-fleet-cwd-'));
  const service = path.join(home, 'nexuscrew.service');
  const companion = path.join(home, 'nexuscrew-fleet.service');
  fs.writeFileSync(service, `WorkingDirectory=${home}\n`);

  const missing = checkFleetServiceWorkingDirectory('linux', home, companion);
  assert.equal(missing.ok, true);
  assert.equal(missing.warn, true);
  assert.equal(serviceDefinitionNeedsRefresh('linux', home, service, companion), false);

  fs.writeFileSync(companion, `WorkingDirectory=${home}/replaceable-package\n`);
  const stale = checkFleetServiceWorkingDirectory('linux', home, companion);
  assert.equal(stale.ok, false);
  assert.match(stale.detail, /atteso HOME stabile/);
  assert.equal(serviceDefinitionNeedsRefresh('linux', home, service, companion), true);

  fs.writeFileSync(companion, `WorkingDirectory=${home}\n`);
  assert.equal(checkFleetServiceWorkingDirectory('linux', home, companion).ok, true);
  assert.equal(serviceDefinitionNeedsRefresh('linux', home, service, companion), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('doctor: controlla anche il companion Fleet e blocca KillMode control-group', () => {
  const { home } = initHome();
  const svc = path.join(home, '.config', 'systemd', 'user', 'nexuscrew.service');
  fs.mkdirSync(path.dirname(svc), { recursive: true });
  fs.writeFileSync(svc, `WorkingDirectory=${home}\n`);
  const r = doctor({
    home, platform: 'linux', installPath: svc, log: () => {},
    execImpl: (_bin, args) => {
      if (args.includes('is-active')) return 'active';
      if (args.includes('is-enabled')) return 'enabled';
      if (args.includes('--property=LoadState')) return 'loaded';
      if (args.includes('--property=KillMode')) {
        return args.includes('nexuscrew-fleet.service') ? 'control-group' : 'process';
      }
      return '';
    },
    ptyLoad: () => ({}), commandExists: () => true,
  });
  assert.equal(r.code, 1);
  assert.ok(r.checks.some((c) => c.name.includes('tmux survival')
    && !c.ok
    && /nexuscrew\.service: KillMode=process/.test(c.detail)
    && /nexuscrew-fleet\.service: KillMode=control-group/.test(c.detail)));
  fs.rmSync(home, { recursive: true, force: true });
});

test('doctor helpers: Termux dichiara il limite Termux:Boot e Linux segnala linger disabilitato', () => {
  const { checkBoot, checkUserLinger } = require('../lib/cli/doctor.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-doctor-boot-'));
  const script = path.join(home, '.termux', 'boot', 'nexuscrew.sh');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '#!/bin/sh\n');
  const termux = checkBoot('termux', home, () => '');
  assert.equal(termux.ok, true);
  assert.equal(termux.warn, true);
  assert.match(termux.detail, /Termux:Boot non verificabile/);
  const calls = [];
  const linger = checkUserLinger('linux', (bin, args) => {
    calls.push([bin, args]); return 'no\n';
  }, 1000);
  assert.equal(linger.ok, true);
  assert.equal(linger.warn, true);
  assert.match(linger.detail, /enable-linger/);
  assert.deepEqual(calls[0], ['loginctl', ['show-user', '1000', '--property=Linger', '--value']]);
  fs.rmSync(home, { recursive: true, force: true });
});

test('doctor checkMcpIdentity: NON-FAILING (PWA-only non rompe), WARN se nessuna identity env', () => {
  const { checkMcpIdentity } = require('../lib/cli/doctor.js');
  // PWA-only / nessuna identita: ok SEMPRE true, WARN informativo (mai FAIL).
  const empty = checkMcpIdentity({});
  assert.equal(empty.ok, true);
  assert.equal(empty.warn, true);
  assert.match(empty.detail, /nessun NEXUSCREW_VERIFIED_\*/i);
  assert.match(empty.detail, /PWA-only/i);
  assert.doesNotMatch(empty.detail, /--env-var/); // la vecchia allowlist legacy e' vietata
  assert.match(empty.detail, /authority mode provisionato/i);
  // Identita osservabile via NEXUSCREW_MCP_SESSION -> OK, nessun warn.
  const byEnv = checkMcpIdentity({ NEXUSCREW_MCP_SESSION: 'cloud-Dev' });
  assert.equal(byEnv.ok, true);
  assert.equal(byEnv.warn, undefined);
  assert.match(byEnv.detail, /NEXUSCREW_MCP_SESSION/);
  // Identita osservabile via TMUX -> OK, nessun warn.
  const byTmux = checkMcpIdentity({ TMUX: '/tmp/tmux,1,0' });
  assert.equal(byTmux.ok, true);
  assert.equal(byTmux.warn, undefined);
  assert.match(byTmux.detail, /TMUX/);
  // Stringa solo-spazi NON conta come presenza (trim a vuoto).
  const blank = checkMcpIdentity({ NEXUSCREW_MCP_SESSION: '   ' });
  assert.equal(blank.ok, true);
  assert.equal(blank.warn, true);
});

test('doctor: check MCP incluso ma non fail su PWA-only (env senza identita -> code 0)', () => {
  const { home } = initHome();
  const svc = path.join(home, '.config', 'systemd', 'user', 'nexuscrew.service');
  fs.mkdirSync(path.dirname(svc), { recursive: true });
  fs.writeFileSync(svc, `WorkingDirectory=${home}\n`);
  const r = doctor({
    home, platform: 'linux', log: () => {}, installPath: svc, env: {}, // PWA-only: no identity env
    execImpl: (b, a) => {
      if (a && a.includes('is-active')) return 'active';
      if (a && a.includes('is-enabled')) return 'enabled';
      if (a && a.includes('--property=KillMode')) return 'process';
      return '';
    },
    ptyLoad: () => ({ spawn() {} }),
    commandExists: () => true,
  });
  // Il check MCP e' presente e WARN, ma ok=true quindi NON fail.
  const mcp = r.checks.find((c) => c.name === 'MCP identity env');
  assert.ok(mcp);
  assert.equal(mcp.ok, true);
  assert.equal(mcp.warn, true);
  assert.equal(r.code, 0); // PWA-only non va in FAIL
  assert.ok(r.ok);
  fs.rmSync(home, { recursive: true, force: true });
});

test('update: npm ok -> installa @latest + restart se attivo', () => {
  // R28-rimedio: update() ora sana le definizioni di boot — home isolata,
  // mai quella reale di chi gira i test.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-update-man-'));
  try {
    const calls = [];
    const r = update({
      platform: 'linux', home: dir, accountHome: dir, log: () => {},
      execImpl: (b, a) => { calls.push([b, a]); if (a && a.includes('is-active')) return 'active'; return ''; },
      ensureTmuxSurvivalImpl: () => ({ killMode: 'process' }),
    });
    assert.equal(r.code, 0);
    assert.ok(calls.some((c) => c[0] === 'npm' && c[1].join(' ').includes('@mmmbuto/nexuscrew@latest')));
    assert.ok(calls.some((c) => c[0] === 'systemctl' && c[1].includes('restart')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('update: npm fallito -> code 1 + messaggio chiaro', () => {
  const l = [];
  const r = update({
    platform: 'linux', log: (m) => l.push(m),
    execImpl: (b) => { if (b === 'npm') throw new Error('EACCES'); return ''; },
  });
  assert.equal(r.code, 1);
  assert.equal(r.updated, false);
  assert.ok(l.join('\n').includes('fallito'));
});

test('update: restart fallito restituisce code 1 e non dichiara successo', () => {
  // R28-rimedio: home isolata (update() ora sana le definizioni di boot).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-update-manfail-'));
  try {
    const logs = [];
    const r = update({
      platform: 'linux', home: dir, accountHome: dir, log: (line) => logs.push(line),
      execImpl: (_bin, args) => args && args.includes('is-active') ? 'active' : '',
      restartImpl: () => ({ restarted: false, reason: 'tmux survival guard failed' }),
    });
    assert.equal(r.updated, true);
    assert.equal(r.restarted, false);
    assert.equal(r.code, 1);
    assert.match(r.reason, /tmux survival guard failed/);
    assert.match(logs.join('\n'), /restart fallito/);
    assert.doesNotMatch(logs.join('\n'), /servizio riavviato sul nuovo codice/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// R28-rimedio, difetto 1: `nexuscrew update` manuale reinstalla e
// riavvia MAI rigenerando le definizioni di boot — due cervelli per lo
// stesso concetto, uno dei quali sbagliato. La via manuale deve attraversare
// la STESSA sanazione del runner: un solo cervello per
// «reinstalla ⇒ sana le definizioni ⇒ rendile note al service manager».
test('update: la via manuale attraversa la STESSA sanazione delle definizioni del runner', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-r28man-heal-'));
  try {
    const calls = [];
    const r = update({
      platform: 'linux', home: dir, log: () => {},
      execImpl: (b, a) => { calls.push([b, a]); return a && a.includes('is-active') ? 'active' : ''; },
      ensureTmuxSurvivalImpl: () => ({ killMode: 'process' }),
      restartImpl: () => ({ restarted: true }),
      healBootImpl: () => {
        calls.push(['heal', 'called']);
        return { regenerated: [], skipped: [], warnings: [], errors: [], activation: { applied: [], skipped: [], errors: [] } };
      },
    });
    assert.equal(r.code, 0);
    assert.ok(calls.some((c) => c[0] === 'heal'),
      'update() deve chiamare la sanazione: senza, chi aggiorna a mano con un node appena cambiato riparte su path morti');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// R28-rimedio, difetto 1+2 end-to-end sulla via manuale: rigenera le
// definizioni sul node VIVO e applica daemon-reload nello stesso percorso.
test('update: npm ok -> rigenera le definizioni sul node VIVO e applica daemon-reload (via manuale)', (t) => {
  const serviceMod = require('../lib/cli/service.js');
  const fleetMod = require('../lib/cli/fleet-service.js');
  const realAlias = require('../lib/cli/stable-alias.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-r28man-e2e-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const deadNode = path.join(dir, 'dead', 'Cellar', 'node', '26.4.0', 'bin', 'node');
  const aliveNode = path.join(dir, 'alive', 'bin', 'node');
  fs.mkdirSync(path.dirname(aliveNode), { recursive: true });
  fs.writeFileSync(aliveNode, '#!/bin/sh\n', { mode: 0o755 });
  const serviceTarget = serviceMod.installPath('linux', dir);
  const fleetTarget = fleetMod.fleetInstallPath('linux', dir);
  fs.mkdirSync(path.dirname(serviceTarget), { recursive: true });
  fs.mkdirSync(path.dirname(fleetTarget), { recursive: true });
  // Generatore VERO col node morto: una fixture scritta a mano proverebbe la
  // guardia contro se' stessa invece che contro le definizioni reali.
  const entryPathFx = path.join(path.resolve(__dirname, '..'), 'bin', 'nexuscrew.js');
  fs.writeFileSync(serviceTarget, serviceMod.generateService('linux', {
    repoRoot: path.resolve(__dirname, '..'), nodeBin: deadNode, entryPath: entryPathFx,
    home: dir, uid: 1000, port: 41777,
  }));
  fs.writeFileSync(fleetTarget, fleetMod.generateFleetService({
    platform: 'linux', nodeBin: deadNode, entryPath: entryPathFx,
    repoRoot: path.resolve(__dirname, '..'), home: dir,
  }));
  const platformMod = {
    detectPlatform: () => 'linux',
    nodeBin: () => deadNode,
    repoRoot: () => path.resolve(__dirname, '..'),
    uid: () => 1000,
  };
  const aliasMod = {
    resolveLiveBootPaths: (o) => realAlias.resolveLiveBootPaths({
      ...o, env: { PREFIX: path.join(dir, 'alive') },
    }),
  };
  const onlyAlive = (p) => p === aliveNode;

  const calls = [];
  const r = update({
    platform: 'linux', home: dir, accountHome: dir, log: () => {},
    execImpl: (b, a) => { calls.push(`${b} ${(a || []).join(' ')}`); return a && a.includes('is-active') ? 'active' : ''; },
    ensureTmuxSurvivalImpl: () => ({ killMode: 'process' }),
    restartImpl: () => ({ restarted: true }),
    regenSeams: { platformMod, aliasMod, exists: onlyAlive },
  });
  assert.equal(r.code, 0);
  const svc = fs.readFileSync(serviceTarget, 'utf8');
  const flt = fs.readFileSync(fleetTarget, 'utf8');
  assert.ok(svc.includes(aliveNode) && !svc.includes(deadNode),
    'il servizio principale ripunta al node vivo anche dalla via manuale');
  assert.ok(flt.includes(aliveNode) && !flt.includes(deadNode),
    'la companion ripunta al node vivo anche dalla via manuale');
  assert.ok(calls.includes('systemctl --user daemon-reload'),
    'daemon-reload applicato nella via manuale — senza, il restart userebbe la definizione VECCHIA in memoria');
});

test('smart-up idempotente: gia\' attivo e configurato -> no start, no output, no browser', async () => {
  const { home } = initHome();
  const cp = path.join(home, '.nexuscrew', 'config.json');
  fs.writeFileSync(cp, JSON.stringify({ port: 41822, wizardDone: true }) + '\n', { mode: 0o600 });
  const calls = [];
  const l = [];
  let opened = false;
  const r = await smartUp({
    home, platform: 'linux', log: (m) => l.push(m),
    execImpl: (b, a) => { calls.push([b, a]); if (a && a.includes('is-active')) return 'active'; return ''; },
    probeImpl: async () => true,
    openImpl: () => { opened = true; },
    runInitImpl: () => { throw new Error('non deve re-init'); },
  });
  assert.equal(r.running, true);
  assert.ok(!calls.some((c) => c[1] && c[1].includes('start'))); // gia' attivo -> nessuno start
  assert.equal(l.length, 0);
  assert.equal(opened, false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('token rotate: runtime portable vivo viene riavviato e invalida il vecchio token', async (t) => {
  const { home } = initHome();
  const { child } = portableFixture(home);
  t.after(() => { try { child.kill('SIGKILL'); } catch (_) {} fs.rmSync(home, { recursive: true, force: true }); });
  const l = [];
  let portableStarts = 0;
  const result = tokenRotate({
    home, platform: 'linux', log: (m) => l.push(m),
    execImpl: () => { throw new Error('inactive'); }, stopTunnelsImpl: () => {},
    startPortableImpl: () => { portableStarts += 1; return { started: true }; },
  });
  assert.equal(result.running, true);
  assert.equal(portableStarts, 1);
  assert.ok(l.join('\n').includes('servizio riavviato'));
  await childExit(child);
});

// `autoupdate` esiste nel CLI perche' il momento in cui serve spegnerlo e'
// quello in cui la PWA non si apre — il nodo si e' aggiornato, il servizio non
// e' tornato su, e la riga di comando e' l'unica superficie rimasta.
test('autoupdate: a servizio acceso passa dall\'API, non scrive il file', async () => {
  const { home } = initHome();
  const logs = [];
  const chiamate = [];
  const out = await dispatch(['autoupdate', 'off'], {
    home, platform: 'linux', log: (x) => logs.push(x),
    isServiceRunningImpl: () => true,
    fetchImpl: async (url, init) => {
      chiamate.push({ url: String(url), body: init && init.body });
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  assert.equal(out.code, 0);
  assert.equal(chiamate.length, 1);
  assert.match(chiamate[0].url, /\/api\/settings\/config$/);
  assert.deepEqual(JSON.parse(chiamate[0].body), { autoUpdate: false });
  assert.match(logs.join('\n'), /applicato subito/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('autoupdate: se il servizio e\' acceso e non risponde, NON scrive il file', async () => {
  // Scriverlo lascerebbe un valore che il processo vivo non conosce: la
  // configurazione direbbe «spento» e gli aggiornamenti continuerebbero
  // all'ora prevista. Un interruttore che risulta spento e non spegne e'
  // peggio di un interruttore che manca.
  const { home } = initHome();
  const logs = [];
  const { configPath } = require('../lib/cli/url.js').resolvePaths({ home });
  const prima = fs.readFileSync(configPath, 'utf8');
  const out = await dispatch(['autoupdate', 'off'], {
    home, platform: 'linux', log: (x) => logs.push(x),
    isServiceRunningImpl: () => true,
    fetchImpl: async () => { throw new Error('connessione rifiutata'); },
  });

  assert.equal(out.code, 1, 'un flag non applicato non e\' un successo');
  assert.equal(fs.readFileSync(configPath, 'utf8'), prima, 'il file non va toccato');
  assert.match(logs.join('\n'), /non applicato/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('autoupdate: a servizio spento scrive il file e DICE quando varra\'', async () => {
  const { home } = initHome();
  const logs = [];
  const { configPath } = require('../lib/cli/url.js').resolvePaths({ home });
  const out = await dispatch(['autoupdate', 'off'], {
    home, platform: 'linux', log: (x) => logs.push(x),
    isServiceRunningImpl: () => false,
    fetchImpl: async () => { throw new Error('non deve essere chiamata'); },
  });

  assert.equal(out.code, 0);
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).autoUpdate, false);
  assert.match(logs.join('\n'), /prossimo avvio/,
    'tacerlo lascerebbe credere che abbia gia\' effetto');
  fs.rmSync(home, { recursive: true, force: true });
});

// SU UN RUNTIME GESTITO NON SI AVVIA NIENTE ACCANTO.
//
// Difetto mio, trovato rileggendo prima della verifica: il ritentativo chiamava
// `startPortable` in ogni caso. Su una macchina con systemd significherebbe
// mettere in piedi un processo che il gestore non conosce, mentre il gestore
// puo' rialzare la propria unita' — due processi sulla stessa porta, e il
// nostro sopravvivrebbe allo stop del servizio.
//
// I tre test scritti prima non lo avevano visto perche' dichiaravano
// `platform: 'linux'` con systemd attivo: esercitavano il ramo GESTITO
// credendo di provare quello portatile, e asseriscono come corretto proprio
// cio' che qui e' vietato. Un test che sceglie il ramo per caso prova per caso.
test('dispatch restart: su runtime GESTITO non avvia un processo accanto', async () => {
  const { home } = initHome();
  const logs = [];
  const out = await dispatch(['restart'], {
    home, platform: 'linux',
    execImpl: (_bin, args) => (args.includes('is-active') ? 'active' : ''),
    log: (x) => logs.push(x),
    restartImpl: () => ({ restarted: true, runtimeOwner: 'managed' }),
    probeStatusImpl: async () => null, lang: 'en',
    waitForRuntimeImpl: async () => false,
    portAvailableImpl: async () => { throw new Error('non deve nemmeno guardare la porta'); },
    startPortableImpl: () => { throw new Error('MAI avviare un portatile accanto a un servizio gestito'); },
  });

  assert.equal(out.code, 1);
  const detto = logs.join('\n');
  assert.match(detto, /gestito dal servizio di sistema/);
  assert.match(detto, /unita' di sistema|unita’ di sistema/,
    'e deve mandare dove il rimedio esiste davvero');
  fs.rmSync(home, { recursive: true, force: true });
});

test('dispatch restart: senza token non incolpa la porta, dice che non puo\' verificare', async () => {
  // La sonda di salute fallirebbe per AUTENTICAZIONE, e il messaggio avrebbe
  // dato la colpa alla porta o al processo — mandando a cercare dove il
  // problema non e'. Il riavvio pero' e' partito davvero: non e' un
  // fallimento, e' una verifica che non si e' potuta fare.
  const { home } = initHome();
  const logs = [];
  const { tokenPath } = require('../lib/cli/url.js').resolvePaths({ home });
  fs.rmSync(tokenPath, { force: true });

  const out = await dispatch(['restart'], {
    home, platform: 'linux',
    execImpl: (_bin, args) => (args.includes('is-active') ? 'active' : ''),
    log: (x) => logs.push(x),
    restartImpl: () => ({ restarted: true, runtimeOwner: 'portable' }),
    probeStatusImpl: async () => null, lang: 'en', // nessuna risposta: non e' il caso 401
    waitForRuntimeImpl: async () => { throw new Error('non deve nemmeno sondare'); },
    startPortableImpl: () => { throw new Error('non deve riavviare'); },
  });

  assert.equal(out.code, 0, 'il riavvio e\' partito: non e\' un fallimento');
  assert.match(logs.join('\n'), /NON e' verificabile|NON e’ verificabile/);
  assert.doesNotMatch(logs.join('\n'), /porta/, 'e non deve incolpare la porta');
  fs.rmSync(home, { recursive: true, force: true });
});

test('dispatch restart: un 401 dice che il servizio C\'E\', non che e\' morto', async () => {
  // `probeNexusCrew` collassa ogni non-200 su false, quindi un token invalido
  // era indistinguibile da «nessun servizio»: si sarebbe dichiarato fallito un
  // riavvio RIUSCITO, mandando a cercare un processo morto che e' vivo.
  // Rilievo della verifica: il caso token-ASSENTE era gia' coperto, questo no.
  const { home } = initHome();
  const logs = [];
  const out = await dispatch(['restart'], {
    home, platform: 'linux',
    execImpl: (_bin, args) => (args.includes('is-active') ? 'active' : ''),
    log: (x) => logs.push(x),
    restartImpl: () => ({ restarted: true, runtimeOwner: 'portable' }),
    waitForRuntimeImpl: async () => false,
    probeStatusImpl: async () => 401,
    portAvailableImpl: async () => { throw new Error('non deve guardare la porta'); },
    startPortableImpl: () => { throw new Error('non deve riavviare un servizio vivo'); },
  });

  assert.equal(out.code, 1, 'la credenziale non funziona: non e\' un successo');
  const detto = logs.join('\n');
  assert.match(detto, /RISPONDE/);
  assert.match(detto, /riavvio e' riuscito|riavvio e’ riuscito/);
  assert.doesNotMatch(detto, /porta/, 'non deve incolpare la porta');
  fs.rmSync(home, { recursive: true, force: true });
});

// --- openPwa: candidates.find() sceglieva SILENZIOSAMENTE il candidato ----
// successivo quando uno precedente non era verificabile (stessa forma del
// difetto in lib/cli/path.js: "assente" e "bloccato" collassavano allo
// stesso esito negativo). Misura: su piattaforma non-mac/non-termux i
// candidati sono ['xdg-open', 'gio'] — se 'xdg-open' e' bloccato (non
// assente) e 'gio' e' trovato, prima di questa correzione veniva eseguito
// 'gio' senza dire che 'xdg-open' non era stato genuinamente escluso.

test('openPwa: candidato preferito BLOCCATO (non assente) -> esegue comunque il fallback ma AVVISA, non tace', () => {
  const spawned = [];
  const logs = [];
  const r = openPwa('http://127.0.0.1:41820/#TOK', {
    platform: 'linux',
    resolveCommand: (bin) => (bin === 'xdg-open'
      ? { found: false, path: null, blocked: [{ path: '/opt/blocked/xdg-open', code: 'EACCES', message: 'permission denied' }] }
      : { found: true, path: '/usr/bin/gio', blocked: [] }),
    log: (m) => logs.push(m),
    spawnImpl: (bin, args) => { spawned.push({ bin, args }); return { on() {}, unref() {} }; },
  });
  assert.equal(r, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].bin, 'gio', 'il fallback resta best-effort: non blocchiamo l\'apertura per questo');
  assert.ok(logs.some((m) => /WARN/.test(m) && /xdg-open/.test(m) && /EACCES/.test(m)), 'ma il candidato bloccato deve comparire nel log, non sparire in silenzio');
});

test('openPwa: nessun candidato bloccato, semplice assenza -> nessun WARN (comportamento invariato)', () => {
  const logs = [];
  const spawned = [];
  openPwa('http://127.0.0.1:41820/#TOK', {
    platform: 'linux',
    resolveCommand: (bin) => (bin === 'xdg-open'
      ? { found: false, path: null, blocked: [] } // genuinamente assente
      : { found: true, path: '/usr/bin/gio', blocked: [] }),
    log: (m) => logs.push(m),
    spawnImpl: (bin) => { spawned.push(bin); return { on() {}, unref() {} }; },
  });
  assert.equal(spawned[0], 'gio');
  assert.equal(logs.length, 0, 'un\'assenza genuina non e\' un caso da segnalare: il fallback e\' il comportamento atteso');
});

test('openPwa: nessun candidato trovato (tutti bloccati) -> throw invariato', () => {
  assert.throws(() => openPwa('http://127.0.0.1:41820/#TOK', {
    platform: 'linux',
    resolveCommand: () => ({ found: false, path: null, blocked: [{ path: '/opt/x', code: 'EACCES', message: 'nope' }] }),
    log: () => {},
  }), /no URL opener found/);
});

test('openPwa: opts.commandExists (seam booleano esplicito) -> comportamento storico, nessun WARN possibile (nessuna informazione su blocked)', () => {
  const logs = [];
  const spawned = [];
  openPwa('http://127.0.0.1:41820/#TOK', {
    platform: 'linux',
    commandExists: (bin) => bin === 'gio',
    log: (m) => logs.push(m),
    spawnImpl: (bin) => { spawned.push(bin); return { on() {}, unref() {} }; },
  });
  assert.equal(spawned[0], 'gio');
  assert.equal(logs.length, 0);
});

// ===========================================================================
// Punto 3 — checkService / checkBoot collassavano "non installato", "non
// verificabile", "systemctl assente" e "dbus down" in "non attivo"/"non enabled".
// Il pattern corretto e' checkTmuxSurvival (stesso file): il discriminante e' CHI
// ha fallito. Verdetto (ok/warn) invariato; il messaggio distingue.
// ===========================================================================

test('checkService: linux systemctl assente (ENOENT) -> installato, stato NON VERIFICABILE, mai "installato ma non attivo"', () => {
  const { checkService } = require('../lib/cli/doctor.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-svc-blocked-'));
  const target = path.join(home, 'nexuscrew.service');
  fs.writeFileSync(target, '[Unit]\n'); // installato (fs.existsSync true)
  try {
    const r = checkService('linux', home, () => { const e = new Error('spawn systemctl ENOENT'); e.code = 'ENOENT'; throw e; }, 1000, target);
    assert.equal(r.ok, true, 'verdetto ok invariato (installato)');
    assert.equal(r.warn, true, 'warn invariato (active resta false)');
    assert.match(r.detail, /unverifiable/i, 'il messaggio dice "non verificabile"');
    assert.doesNotMatch(r.detail, /installed but not active/i, 'non deve dire "non attivo" quando non ha potuto guardare');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('checkService: linux systemctl risponde "inactive" -> "installato ma non attivo" (caso legittimo VERIFICATO, invariato)', () => {
  const { checkService } = require('../lib/cli/doctor.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-svc-legit-'));
  const target = path.join(home, 'nexuscrew.service');
  fs.writeFileSync(target, '[Unit]\n');
  try {
    const r = checkService('linux', home, () => { throw new Error('inactive'); }, 1000, target);
    assert.equal(r.ok, true);
    assert.equal(r.warn, true);
    assert.match(r.detail, /installed but not active/i, 'systemctl ha girato e ha risposto: legittimo "non attivo"');
    assert.doesNotMatch(r.detail, /unverifiable/i);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('checkBoot: linux dbus down -> "non verificabile", mai "non enabled"', () => {
  const { checkBoot } = require('../lib/cli/doctor.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-boot-blocked-'));
  try {
    const r = checkBoot('linux', home, () => { throw new Error('Failed to connect to bus: No such file or directory'); });
    assert.equal(r.ok, true, 'verdetto ok invariato');
    assert.equal(r.warn, true, 'warn invariato');
    assert.match(r.detail, /non verificabile/i);
    assert.doesNotMatch(r.detail, /non enabled/i, 'non deve dire "non enabled" quando non ha potuto guardare');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('checkBoot: linux systemctl risponde "disabled" -> "non enabled (non parte al boot)" (caso legittimo VERIFICATO, invariato)', () => {
  const { checkBoot } = require('../lib/cli/doctor.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-boot-legit-'));
  try {
    const r = checkBoot('linux', home, () => { throw new Error('disabled'); });
    assert.equal(r.ok, true);
    assert.equal(r.warn, true);
    assert.match(r.detail, /non enabled/i, 'systemctl ha girato e ha risposto: legittimo "non enabled"');
    assert.doesNotMatch(r.detail, /non verificabile/i);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

'use strict';
// Minimal public CLI plus internal service/MCP entry points.
// serve = foreground HTTP (+ --pidfile lifecycle su Termux/manuale).
// start/stop/status = per-platform: linux (systemctl --user), mac (launchctl),
// termux (nohup serve --pidfile + pidfile verificato; status boot-script vs running).
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { detectPlatform, nodeBin, repoRoot, uid } = require('./platform.js');
const { installPath: serviceInstallPath, ensureLinuxTmuxSurvival } = require('./service.js');
const { fleetInstallPath } = require('./fleet-service.js');
const pidf = require('./pidfile.js');
const { runInit, ensureFleetDefaults } = require('./init.js');
const { rotateToken } = require('../auth/token.js');
const urlmod = require('./url.js');
const { doctor, checkServiceWorkingDirectory } = require('./doctor.js');
const nodesStore = require('../nodes/store.js');
const nodesTunnel = require('../nodes/tunnel.js');
const nodesCmds = require('../nodes/commands.js');
const peering = require('../nodes/peering.js');
// Service/portable runtime ownership + start/stop lifecycle (Phase 3 extraction).
const runtimeLifecycle = require('./runtime-lifecycle.js');
const { withStartLock } = require('../update/start-lock.js');
const { portMessage } = require('./messages.js');
const {
  createServeShutdownCoordinator,
  installServeSignalAdapter,
  captureNonTermuxPidfileIdentity,
  captureTermuxPidfileIdentity,
  removeOwnNonTermuxPidfile,
  removeOwnTermuxPidfile,
} = require('./shutdown-coordinator.js');
const { performance } = require('node:perf_hooks');
const vlNodeCleanupHook = require('./vl-node-cleanup-hook.js');
const {
  start: startUnlocked, stop, isServiceRunning, bootState, stopManagedTunnels, fermaTunnelPrimaDiRiavviare,
  managedRuntimeState, portableRuntimeState, resolveRuntimeOwner,
  refusePairedPortRelocation, stopPortableRuntime, unlinkRegular,
} = runtimeLifecycle;

// Lock di avvio condiviso (boot/show/start/restart/runner): serializza chi EMETTE un avvio, mai chi attende la salute.
// Rientrante nello stesso processo; scadenza e proprietario verificato in lib/update/start-lock.js.
function locked(label, opts, fn) {
  return withStartLock(fn, { home: opts.home, label, waitMs: opts.startLockWaitMs, ttlMs: opts.startLockTtlMs });
}
function start(opts = {}) { return locked('start', opts, () => startUnlocked(opts)); }

const HELP = `NexusCrew — PWA for local and remote AI workers.

Usage:
  nexuscrew          start in background; show status and quick guide
  nexuscrew init [--dry-run] [--port PORT] [--no-activate]
                     initialize missing stores idempotently
  nexuscrew show     start when needed and open the authenticated PWA
  nexuscrew show token  print the clickable authenticated URL
  nexuscrew boot     enable startup at boot (use: boot off|status)
  nexuscrew status   show service, port, roles and node status
  nexuscrew stop     stop the background service
  nexuscrew restart  restart the background service (verifies it came back)
  nexuscrew autoupdate  turn automatic updates on or off (use: autoupdate on|off|status)
  nexuscrew doctor   run local diagnostics
  nexuscrew vl-pin provision|show   register or read the local toolchain pin (Termux, or Linux after a package update)
  nexuscrew nodes    list and manage connected peers (use: nodes help)
  nexuscrew help     show this help
  nexuscrew version  show the installed version

Runtime commands for service managers, MCP clients and the boot integration
(not configuration surfaces):

  nexuscrew serve    run the runtime in the foreground (--pidfile available)
  nexuscrew mcp      serve the MCP bridge on stdio for AI sessions
  nexuscrew fleet-boot  start the cells marked boot:true
  nexuscrew fleet-doctor legacy-launches [--dry-run|--quarantine]
                     inspect (or quarantine, reversible) legacy launch
                     records whose supervisor identity cannot be proven
  nexuscrew identity provision [--force] [--no-write-config] [--dir <path>]
                     write the node identity authority credentials

Configuration, engines, models and advanced lifecycle also live in the PWA.
NexusCrew binds only to 127.0.0.1 and automatically selects a free port.`;

const NODES_HELP = `NexusCrew nodes — headless peer management.

Usage:
  nexuscrew nodes list [--direct|--network] [--json]
  nexuscrew nodes inspect|show <name|nodeId> [--json]
  nexuscrew nodes doctor [name|nodeId] [--json]
  nexuscrew nodes edit <name|nodeId> [--label TEXT] [--ssh TARGET]
                         [--ssh-port PORT] [--autostart on|off]
                         [--visibility network|relay-only|selected]
                         [--selected NODE_ID,...]
  nexuscrew nodes remove <name|nodeId> --yes
  nexuscrew nodes test|up|down|connect|disconnect|restart|reconnect <name|nodeId>
                         [--persist]
  nexuscrew nodes rename <name|nodeId> --label TEXT
  nexuscrew nodes visibility <name|nodeId> network|relay-only|selected
  nexuscrew nodes cells <name|nodeId> all|none|Cella1,Cella2
                         [--selected NODE_ID,...]
  nexuscrew nodes share <name|nodeId> on|off [--json]
  nexuscrew nodes publish-remote <name|nodeId> on --audience <instanceId,...> [--json]
  nexuscrew nodes publish-remote <name|nodeId> off|status [--json]
  nexuscrew nodes panel <name|nodeId> on|off
  nexuscrew nodes live-host <name|nodeId> on|off
  nexuscrew nodes edit <name|nodeId> --access-role admin|user|nexushost
  nexuscrew nodes edit <name|nodeId> --events-access on|off [...grant flags]
  nexuscrew nodes edit <name|nodeId> --events-receive on|off
  nexuscrew nodes access [--json]
  nexuscrew nodes invite --ssh TARGET [--ssh-port PORT] [--name SLUG]
                         [--label TEXT] [--json]
  printf '%s' "$PAIRING_URL" | nexuscrew nodes pair|join
                         [--ssh TARGET] [--name SLUG] [--label TEXT]
                         [--local-name SLUG] [--local-label TEXT]
  nexuscrew nodes identity [--json]

Pairing links are read from stdin, never from argv. Mutations honor
NEXUSCREW_READONLY=1. Routed peers are inspect-only.

Lifecycle semantics:
  up          connect now and enable autostart
  down        disconnect and disable autostart
  disconnect  disconnect now without changing autostart
  restart     reconnect now without changing autostart`;

// TUTTE le opzioni CLI che prendono un valore. Ogni opzione con valore che
// manca da questo set ricade nel bug del parser: «--opt valore» diventa silenziosamente
// `--opt true` e il valore finisce nei posizionali (con `--events-access off` la
// revoca concessa per sbaglio è peggio dell'errore). Il test
// tests/cli-parse-flags.test.js copre entrambe le forme per OGNI chiave qui
// dentro e esplode se il set e la tabella degli esempi divergono.
const CLI_VALUE_FLAGS = new Set([
  'label', 'ssh', 'ssh-port', 'autostart', 'visibility', 'selected',
  'name', 'local-name', 'local-label', 'identity-file', 'port', 'dir', 'events-receive',
  'access-role', 'access-revision',
  'events-access', 'node-events-access', 'ask-reply-access', 'files-read-access', 'peer-operator-access',
  'audience',
  'prefix', 'by',
]);

// valueFlags (Set|array opzionale): flag che consumano il token successivo nella
// forma "--k v". Omesso -> comportamento storico (solo "--k" bool o "--k=v").
// Con valueFlags, un'opzione con valore che resta senza valore (fine argv, o
// token seguente che inizia per "--") è un ERRORE chiaro, non un booleano
// silenzioso: `error` è il messaggio da stampare, il parsing si ferma lì.
function parseFlags(argv, valueFlags) {
  const vf = valueFlags instanceof Set ? valueFlags
    : (Array.isArray(valueFlags) ? new Set(valueFlags) : null);
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        if (vf && vf.has(key)) {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('--')) {
            return {
              flags, rest,
              error: `l'opzione --${key} richiede un valore (--${key} <valore> oppure --${key}=<valore>)`,
            };
          }
          flags[key] = next; i += 1; // consuma il valore (forma "--k v")
        } else {
          flags[key] = true;
        }
      }
    } else rest.push(a);
  }
  return { flags, rest, error: null };
}

function serve(opts = {}) {
  const serverStart = opts.serverStart || require('../server.js').start;
  const platform = opts.platform || detectPlatform();
  const coordinator = opts.shutdownCoordinator || createServeShutdownCoordinator({
    budgetMs: opts.shutdownBudgetMs,
    nowMono: opts.nowMono,
    setTimer: opts.setTimer,
    clearTimer: opts.clearTimer,
    writeLine: opts.writeShutdownLine,
    exitImpl: opts.exitImpl,
    proc: opts.proc || process,
  });
  if (typeof opts.onShutdownCoordinator === 'function') {
    opts.onShutdownCoordinator(coordinator);
  }
  const abortIfDisarmed = () => {
    if (!coordinator.isDisarmed()) return;
    const err = new Error('serve disarmed during startup');
    err.code = 'SERVE_DISARMED';
    err.exitCode = 1;
    coordinator.registerStartupFailure(err);
    throw err;
  };
  abortIfDisarmed();
  // A legacy Termux:Boot script can start the new package from a replaceable
  // npm directory. Correct the live process before it can create the shared
  // tmux server, then atomically refresh both boot definitions for next boot.
  if (platform === 'termux') {
    stabilizeTermuxWorkingDirectory({ ...opts, platform });
    try {
      repairTermuxBootDefinitions({ ...opts, platform, clearMarker: true });
    } catch (error) {
      const warn = opts.lifecycleWarn || ((message) => process.stderr.write(`${message}\n`));
      warn(`nexuscrew: Termux boot auto-repair pending — ${String(error && error.message || error)}`);
    }
  }
  // Service manager e Termux:Boot entrano direttamente da `serve`, senza
  // passare per smartUp. Su Termux ripara anche gli script di boot legacy.
  // Per Fleet, ripara solo fleet.json MANCANTE; un file invalido
  // resta intatto e il provider continua a fallire chiuso.
  (opts.ensureFleetDefaultsImpl || ensureFleetDefaults)(opts);
  abortIfDisarmed();
  // On the portable platform the service ALWAYS records its pid file under the
  // liveness guard: launching without --pidfile does not bypass it.
  if (opts.pidfile || platform === 'termux') {
    const pidPath = pidf.defaultPidfilePath(opts.home);
    const cmd = [process.execPath].concat(process.argv.slice(1)).join(' ');
    // La porta entra nel pidfile: chi trova la porta occupata riconosce il PROPRIO processo (e sa su quale porta era).
    let servedPort; try { servedPort = Number(opts.port || urlmod.loadPort(opts)); } catch (_) { servedPort = undefined; }
    if (platform === 'termux') {
      // Guard first, then the judgement of the record, then the reservation:
      // see service-guard.js. A refusal throws before any server exists.
      const { runId } = (opts.claimServiceImpl || require('./service-guard.js').claimService)({
        pidPath, cmd, port: Number.isInteger(servedPort) ? servedPort : undefined,
        guardImpl: opts.guardImpl, pidImpl: opts.pidImpl, hooks: opts.claimHooks,
      });
      const snapshot = captureTermuxPidfileIdentity(pidPath, { runId, impl: opts.pidImpl });
      coordinator.registerPidCleanup(snapshot ? () => removeOwnTermuxPidfile(snapshot, opts.pidImpl) : () => false);
    } else {
      // Evidence-positive judgement, same states as the guarded platform: a
      // record that cannot be proven dead is never removed to make room.
      const ins = pidf.inspectPidfile(pidPath, opts.pidImpl || {});
      if (ins.state === 'alive') {
        throw new Error(`already running (pid ${ins.meta.pid}) — pidfile ${pidPath}`);
      }
      if (ins.state === 'invalid') {
        const e = new Error(`PIDFILE_INVALID (${ins.reason}) — pidfile ${pidPath}`);
        e.code = 'PIDFILE_INVALID';
        throw e;
      }
      if (ins.state === 'indeterminate') {
        const e = new Error(`PIDFILE_UNVERIFIABLE (${ins.reason}) — pidfile ${pidPath}`);
        e.code = 'PIDFILE_UNVERIFIABLE';
        throw e;
      }
      if (ins.state === 'stale' && !pidf.removeStalePidfile(pidPath, ins)) {
        const e = new Error(`PIDFILE_CONFLICT — pidfile ${pidPath}`);
        e.code = 'PIDFILE_CONFLICT';
        throw e;
      }
      const generationId = crypto.randomBytes(16).toString('hex');
      try {
        pidf.writePidfile(pidPath, process.pid, cmd, {
          ...(Number.isInteger(servedPort) ? { port: servedPort } : {}),
          generationId,
        });
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          // An unexpected EEXIST after the judgement is an explicit conflict:
          // the winner is never removed or retried destructively.
          const e = new Error(`PIDFILE_CONFLICT — pidfile ${pidPath}`);
          e.code = 'PIDFILE_CONFLICT';
          throw e;
        }
        throw err;
      }
      const snapshot = captureNonTermuxPidfileIdentity(pidPath, { generationId, impl: opts.pidImpl });
      coordinator.registerPidCleanup(snapshot ? () => removeOwnNonTermuxPidfile(snapshot, opts.pidImpl) : () => false);
    }
  }
  abortIfDisarmed();
  let started;
  try {
    started = serverStart(opts);
  } catch (err) {
    coordinator.registerStartupFailure(err);
    throw err;
  }
  coordinator.registerServer(started);
  return {
    server: started,
    controller: coordinator,
    shutdown: coordinator.shutdown,
    syncExitFallback: coordinator.syncExitFallback,
    getState: coordinator.getState,
  };
}

// start/stop/runtime-ownership lifecycle (start, stop, stopManagedTunnels,
// refusePairedPortRelocation, managedRuntimeState, portableRuntimeState,
// resolveRuntimeOwner, waitForPidExit, stopPortableRuntime, isServiceRunning,
// bootState, unlinkRegular) moved to ./runtime-lifecycle.js (Phase 3).

async function bootOn(opts = {}) {
  const platform = opts.platform || detectPlatform();
  const log = opts.log || console.log;
  if (platform === 'linux' || platform === 'mac') {
    const scope = runtimeLifecycle.managedHomeScope({ ...opts, platform });
    if (!scope.managed) {
      const reason = scope.reason === 'isolated-home'
        ? `HOME isolata (${scope.home} != ${scope.accountHome}) — rifiuto di abilitare l'unita' di sistema; esegui \`nexuscrew boot\` dalla HOME dell'account (oppure \`nexuscrew init --no-activate\` per scrivere solo i file)`
        : `HOME di sistema non verificabile (${scope.reason}) — rifiuto di abilitare l'unita' di sistema per sicurezza`;
      log(`boot on: ${reason}`);
      return {
        platform,
        ok: false,
        boot: false,
        running: isServiceRunning({ ...opts, platform }),
        reason,
        managedIsolated: true,
        managedIsolationReason: scope.reason,
      };
    }
  }
  const quiet = opts.lifecycleLog || (() => {});
  const { configPath, tokenPath } = urlmod.resolvePaths(opts);
  if (!fs.existsSync(configPath) || !urlmod.readToken(tokenPath)) {
    const selected = await findAvailablePort(opts.port || urlmod.loadPort(opts), opts);
    (opts.runInitImpl || runInit)({ ...opts, platform, port: selected, installBoot: false, printUrl: false, log: quiet });
  }
  try { pidf.killPidfile(pidf.defaultPidfilePath(opts.home)); } catch (_) {}
  (opts.runInitImpl || runInit)({ ...opts, platform, installBoot: true, printUrl: false, log: quiet });
  const result = await smartUp({ ...opts, platform });
  return { ...result, boot: bootState({ ...opts, platform }).enabled };
}

async function bootOff(opts = {}) {
  const platform = opts.platform || detectPlatform();
  const execImpl = opts.execImpl || execFileSync;
  const log = opts.log || console.log;
  const home = opts.home || require('node:os').homedir();
  if (platform === 'linux' || platform === 'mac') {
    const scope = runtimeLifecycle.managedHomeScope({ ...opts, platform });
    if (!scope.managed) {
      const reason = scope.reason === 'isolated-home'
        ? `HOME isolata (${scope.home} != ${scope.accountHome}) — rifiuto di disabilitare l'unita' di sistema; esegui \`nexuscrew boot off\` dalla HOME dell'account`
        : `HOME di sistema non verificabile (${scope.reason}) — rifiuto di disabilitare l'unita' di sistema per sicurezza`;
      log(`boot off: ${reason}`);
      return {
        platform,
        ok: false,
        enabled: null,
        running: isServiceRunning({ ...opts, platform }),
        reason,
        managedIsolated: true,
        managedIsolationReason: scope.reason,
      };
    }
  }
  if (platform === 'linux') {
    try { execImpl('systemctl', ['--user', 'disable', 'nexuscrew'], { stdio: 'ignore' }); } catch (_) {}
    try { execImpl('systemctl', ['--user', 'disable', 'nexuscrew-fleet.service'], { stdio: 'ignore' }); } catch (_) {}
  } else if (platform === 'mac') {
    const domain = `gui/${opts.uid || uid()}`;
    try { execImpl('launchctl', ['bootout', `${domain}/com.mmmbuto.nexuscrew`], { stdio: 'ignore' }); } catch (_) {}
    try { execImpl('launchctl', ['bootout', `${domain}/com.mmmbuto.nexuscrew-fleet`], { stdio: 'ignore' }); } catch (_) {}
    unlinkRegular(serviceInstallPath(platform, home));
    try { unlinkRegular(fleetInstallPath(platform, home)); } catch (_) {}
    const { tokenPath } = urlmod.resolvePaths(opts); const port = urlmod.loadPort(opts); const token = urlmod.readToken(tokenPath);
    if (!(await probeNexusCrew(port, token, opts))) {
      startPortable({ ...opts, platform });
      await waitForNexusCrew(port, token, opts);
    }
  } else if (platform === 'termux') {
    unlinkRegular(serviceInstallPath(platform, home));
    try { unlinkRegular(fleetInstallPath(platform, home)); } catch (_) {}
  }
  return { platform, enabled: false, running: isServiceRunning({ ...opts, platform }) || !!pidf.readPidfile(pidf.defaultPidfilePath(home)) };
}

function quickSummary(result, opts = {}) {
  const log = opts.log || console.log;
  const platform = result.platform || opts.platform || detectPlatform();
  const home = opts.home || require('node:os').homedir();
  const { configDir } = urlmod.resolvePaths(opts);
  const st = nodesStore.loadStore(opts.nodesPath || path.join(configDir, 'nodes.json'));
  let cached = [];
  try { cached = (require('../nodes/topology-cache.js').loadCache(opts.topologyCachePath || require('../nodes/topology-cache.js').defaultPath(home)) || {}).nodes || []; } catch (_) {}
  const direct = (st && st.nodes) || [];
  const managed = direct.filter((n) => n.direction !== 'inbound');
  const online = managed.filter((n) => nodesTunnel.readTunnelState(home, n.name).status === 'up').length;
  const known = direct.length + cached.filter((n) => !direct.some((d) => d.nodeId && d.nodeId === n.instanceId)).length;
  log(`NexusCrew ${require('../../package.json').version}`);
  log(`server  ${result.running ? '● running' : '○ stopped'} · 127.0.0.1:${result.port}`);
  log(`boot    ${bootState({ ...opts, platform }).enabled ? 'on' : 'off'} · ${platform}`);
  log(`nodes   ${known} known · ${online}/${managed.length} hub connections up`);
  log('');
  log('open    nexuscrew show');
  log('link    nexuscrew show token');
  log('boot    nexuscrew boot');
  log('check   nexuscrew doctor');
}

// Ruoli client/node dal config.json (default entrambi off — li popola dal wizard UI).
function readRoles(configPath) {
  try {
    const c = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const r = c && c.roles;
    return { client: !!(r && r.client), node: !!(r && r.node) };
  } catch (_) { return { client: false, node: false }; }
}

async function status(opts = {}) {
  const platform = opts.platform || detectPlatform();
  const execImpl = opts.execImpl || execFileSync;
  const log = opts.log || console.log;
  const home = opts.home || require('node:os').homedir();
  const { configPath, configDir, tokenPath } = urlmod.resolvePaths(opts);
  const nodesPath = opts.nodesPath || path.join(configDir, 'nodes.json');
  const controlView = require('../fleet/control-view.js');

  const runtime = resolveRuntimeOwner({ ...opts, platform, execImpl });
  const out = {
    platform, service: runtime.service, running: runtime.owner !== 'stopped',
    runtimeOwner: runtime.owner, managedRunning: runtime.managedRunning,
    portableRunning: runtime.portableRunning, portablePid: runtime.portablePid,
    port: null, url: null, roles: null, nodes: [], cells: null,
    ...(runtime.managedIsolated ? {
      managedIsolated: true,
      managedIsolationReason: runtime.managedIsolationReason,
    } : {}),
  };

  if (platform === 'termux') {
    // boot-script installed vs server running (pidfile vivo)
    const bootScript = path.join(home, '.termux', 'boot', 'nexuscrew.sh');
    out.bootScriptInstalled = fs.existsSync(bootScript);
    out.service = out.bootScriptInstalled ? 'boot-script installed' : 'no boot-script';
  }

  out.port = urlmod.loadPort(opts);
  out.url = urlmod.buildUrl(out.port, null, { withToken: false }); // MAI il token in status
  out.roles = readRoles(configPath);

  // nodes[] con stato tunnel REALE. Token per-nodo SEMPRE redatti (mai in status).
  // nodes.json assente/invalido -> nodes [] (non fa fallire status).
  try {
    const st = nodesStore.loadStore(nodesPath);
    if (st) {
      out.nodeId = st.nodeId;
      out.nodes = st.nodes.map((n) => {
        const red = nodesStore.redactNode(n); // hasToken, mai il token
        return {
          name: red.name, roles: red.roles,
          remotePort: red.remotePort, localPort: red.localPort,
          direction: red.direction, shared: red.shared, hasToken: red.hasToken,
          tunnel: n.direction === 'inbound'
            ? {
              status: n.shared === true ? 'shared-peer' : 'private-peer', managed: false,
              share: n.shared === true ? 'enabled' : 'disabled',
            }
            : nodesTunnel.readTunnelState(home, n.name),
        };
      });
    }
  } catch (_) { /* nodes opzionale: non rompe status */ }

  // Stato di supervisione NC per cella: la stessa distinzione dello /status
  // API, letta dal server locale quando risponde (sola lettura, non fatale:
  // server fermo o flotta assente => cells resta null). Il campo assente su
  // un server precedente resta «non verificabile», mai un none ricostruito.
  try {
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const token = urlmod.readToken(tokenPath);
    if (typeof fetchImpl === 'function' && token && out.port) {
      const r = await fetchImpl(`http://127.0.0.1:${out.port}/api/fleet/status`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout?.(opts.fleetTimeoutMs || 900),
      });
      if (r.status === 200) {
        const j = await r.json();
        const lang = opts.lang || process.env.NEXUSCREW_LANG || 'it';
        const raw = Array.isArray(j && j.cells) ? j.cells : [];
        out.cells = raw.map((c) => {
          const code = controlView.ncControlFromCell(c);
          return {
            cell: c.cell, label: c.label || '', active: c.active === true, tmux: c.tmux === true,
            ncControl: code, ncControlText: controlView.ncControlLabel(code, lang),
          };
        });
      }
    }
  } catch (_) { /* server fermo o flotta assente: nessuna sezione celle */ }

  if (opts.json) {
    log(JSON.stringify(out, null, 2));
  } else {
    log(`platform:  ${out.platform}`);
    log(`service:   ${out.service}`);
    if (runtime.managedIsolated) {
      const detail = runtime.managedIsolationReason === 'isolated-home'
        ? `HOME isolata (${runtime.managedHome} != ${runtime.managedAccountHome})`
        : `HOME di sistema non verificabile (${runtime.managedIsolationReason})`;
      log(`isolation: ${detail} — unita' di sistema non interrogata`);
    }
    log(`running:   ${out.running}`);
    log(`runtime:   ${out.runtimeOwner}${out.portablePid ? ` (pid ${out.portablePid})` : ''}`);
    log(`port:      ${out.port}`);
    log(`url:       ${out.url}`);
    log(`roles:     client=${out.roles.client} node=${out.roles.node}`);
    log(`nodes:     ${out.nodes.length === 0 ? '(nessuno)' : out.nodes.map((n) => `${n.name}[${n.tunnel.status}${n.tunnel.share ? `, Share ${n.tunnel.share}` : ''}]`).join(', ')}`);
    if (platform === 'termux') log(`boot:      ${out.bootScriptInstalled ? 'boot-script installed' : 'no boot-script'}`);
    if (Array.isArray(out.cells)) {
      log('cells:');
      for (const c of out.cells) {
        log(`  ${c.cell}${c.label ? ` (${c.label})` : ''}: ${c.active ? 'attiva' : 'non attiva'} · ${c.ncControlText}`);
      }
    }
  }
  return out;
}

// restart per-platform (shared da token rotate / update). execImpl per test.
function restart(opts = {}) { return locked('restart', opts, () => restartUnlocked(opts)); }
function restartUnlocked(opts = {}) {
  const platform = opts.platform || detectPlatform();
  const execImpl = opts.execImpl || execFileSync;
  const log = opts.log || console.log;
  if (!['linux', 'mac', 'termux'].includes(platform)) throw new Error(`restart: platform ${platform} non supportata`);
  let termuxRepair = null;
  if (platform === 'termux') {
    try {
      stabilizeTermuxWorkingDirectory({ ...opts, platform });
      termuxRepair = repairTermuxBootDefinitions({
        ...opts, platform, clearMarker: false,
      });
    } catch (error) {
      return {
        platform,
        runtimeOwner: 'portable',
        restarted: false,
        reason: `Termux boot auto-repair failed: ${String(error && error.message || error)}`,
      };
    }
  }
  const complete = (result) => {
    if (platform !== 'termux' || !result || result.restarted !== true || !termuxRepair?.markerPending) {
      return result;
    }
    try {
      clearServiceMigrationMarker(opts.home || require('node:os').homedir(), opts.serviceMigrationMarkerPath);
      return result;
    } catch (error) {
      return {
        ...result,
        serviceRepairPending: true,
        warning: `Termux boot repair marker cleanup pending: ${String(error && error.message || error)}`,
      };
    }
  };
  const before = resolveRuntimeOwner({ ...opts, platform, execImpl });

  // A managed owner can use the service manager's atomic restart. In a
  // conflict, first remove only the stray portable owner, then keep managed as
  // the single authority.
  if (before.managedRunning) {
    if (platform === 'linux') {
      try {
        (opts.ensureTmuxSurvivalImpl || ensureLinuxTmuxSurvival)({ ...opts, home: opts.home, execImpl });
      } catch (error) {
        return { platform, owner: before.owner, runtimeOwner: 'managed', restarted: false, reason: String(error.message || error) };
      }
    }
    if (before.portableRunning) {
      const portable = (opts.stopPortableImpl || stopPortableRuntime)(opts);
      if (!portable.killed) return { platform, owner: before.owner, restarted: false, reason: portable.reason };
    }
    try {
      // I tunnel si fermano PRIMA, dal punto unico condiviso con ogni altro
      // percorso di riavvio. Qui la policy è fail-closed: se il passo non
      // riesce, il riavvio gestito non parte — un tunnel vivo sopra un
      // servizio riavviato è il guasto misurato sul campo (2026-08-07).
      const tunnels = fermaTunnelPrimaDiRiavviare(opts);
      if (tunnels.error) {
        return { platform, owner: before.owner, runtimeOwner: 'managed', restarted: false, reason: `stop tunnel: ${tunnels.error}` };
      }
      if (platform === 'linux') {
        execImpl('systemctl', ['--user', 'restart', 'nexuscrew'], { stdio: 'ignore' });
        log('restart: systemctl --user restart nexuscrew');
      } else {
        const label = `gui/${opts.uid || uid()}/com.mmmbuto.nexuscrew`;
        execImpl('launchctl', ['kickstart', '-k', label], { stdio: 'ignore' });
        log(`restart: launchctl kickstart -k ${label}`);
      }
      return complete({ platform, owner: before.owner, runtimeOwner: 'managed', restarted: true });
    } catch (error) {
      return { platform, owner: before.owner, runtimeOwner: 'managed', restarted: false, reason: String(error.message || error) };
    }
  }

  if (before.portableRunning) {
    const stopped = stop({ ...opts, platform, execImpl, log });
    if (!stopped.stopped) return { platform, owner: before.owner, restarted: false, reason: stopped.reason };
    const started = (opts.startPortableImpl || startPortable)({ ...opts, platform, spawnImpl: opts.spawnImpl });
    const ok = !!(started && started.started !== false);
    if (ok) log('restart: portable runtime started');
    return complete({ platform, owner: before.owner, runtimeOwner: 'portable', restarted: ok, reason: ok ? undefined : started && started.reason });
  }

  // `restart` on a stopped runtime follows the explicit boot owner; with boot
  // disabled it starts a portable background runtime.
  const useManaged = platform !== 'termux' && bootState({ ...opts, platform, execImpl }).enabled;
  const started = useManaged
    ? start({ ...opts, platform, execImpl, spawnImpl: opts.spawnImpl, log })
    : (opts.startPortableImpl || startPortable)({ ...opts, platform, spawnImpl: opts.spawnImpl });
  const ok = !!(started && started.started !== false);
  if (ok) log(`restart: ${useManaged ? 'managed' : 'portable'} runtime started`);
  return complete({ platform, owner: before.owner, runtimeOwner: useManaged ? 'managed' : 'portable', restarted: ok, reason: ok ? undefined : started && started.reason });
}

function wizardComplete(configPath) {
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return cfg && cfg.wizardDone === true;
  } catch (_) { return false; }
}

function servicePinsLegacyPort(platform, home, installPath) {
  let target;
  try { target = installPath || serviceInstallPath(platform, home); } catch (_) { return false; }
  try { return /NEXUSCREW_PORT/.test(fs.readFileSync(target, 'utf8')); } catch (_) { return false; }
}

function fleetServiceDefinitionNeedsRefresh(platform, home, installPath) {
  let target;
  try { target = installPath || fleetInstallPath(platform, home); } catch (_) { return false; }
  try { fs.lstatSync(target); }
  catch (error) { return error.code !== 'ENOENT'; }
  return !checkServiceWorkingDirectory(platform, home, target).ok;
}

function serviceDefinitionNeedsRefresh(platform, home, installPath, fleetInstallPathOverride) {
  if (servicePinsLegacyPort(platform, home, installPath)) return true;
  if (!checkServiceWorkingDirectory(platform, home, installPath).ok) return true;
  return fleetServiceDefinitionNeedsRefresh(platform, home, fleetInstallPathOverride);
}

function serviceMigrationMarkerPath(home, override) {
  return override || path.join(home, '.nexuscrew', 'service-cwd-migration.pending');
}

function serviceMigrationPending(home, override) {
  const target = serviceMigrationMarkerPath(home, override);
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`unsafe service migration marker: ${target}`);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function ensureServiceMigrationMarker(home, override) {
  const target = serviceMigrationMarkerPath(home, override);
  if (serviceMigrationPending(home, override)) return target;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  let fd;
  try {
    fd = fs.openSync(target, 'wx', 0o600);
    fs.writeFileSync(fd, 'pending\n');
    fs.fsyncSync(fd);
    fs.fchmodSync(fd, 0o600);
  } catch (error) {
    if (error.code === 'EEXIST' && serviceMigrationPending(home, override)) return target;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return target;
}

function clearServiceMigrationMarker(home, override) {
  const target = serviceMigrationMarkerPath(home, override);
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`unsafe service migration marker: ${target}`);
    fs.unlinkSync(target);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// Termux app updates replace the global npm package while existing boot
// scripts remain on disk. Always enter the stable HOME before serving or
// booting Fleet so a legacy script cannot make tmux inherit the package cwd.
function stabilizeTermuxWorkingDirectory(opts = {}) {
  const platform = opts.platform || detectPlatform();
  if (platform !== 'termux') return { platform, changed: false };
  const home = opts.home || require('node:os').homedir();
  (opts.chdirImpl || process.chdir)(home);
  return { platform, changed: true, cwd: home };
}

// Refresh only an already-enabled Termux:Boot installation. Boot remains
// opt-in: missing scripts are never created by this repair path. A durable
// marker makes an interrupted refresh visible and retryable.
function repairTermuxBootDefinitions(opts = {}) {
  const platform = opts.platform || detectPlatform();
  const home = opts.home || require('node:os').homedir();
  if (platform !== 'termux') return { platform, persistent: false, refreshed: false, markerPending: false };
  const persistent = bootState({ ...opts, platform }).enabled;
  if (!persistent) return { platform, persistent: false, refreshed: false, markerPending: false };

  const markerPending = serviceMigrationPending(home, opts.serviceMigrationMarkerPath);
  const refreshNeeded = serviceDefinitionNeedsRefresh(
    platform, home, opts.installPath, opts.fleetInstallPath,
  );
  if (!markerPending && !refreshNeeded) {
    return { platform, persistent: true, refreshed: false, markerPending: false };
  }

  if (refreshNeeded) {
    ensureServiceMigrationMarker(home, opts.serviceMigrationMarkerPath);
    const result = (opts.runInitImpl || runInit)({
      ...opts,
      home,
      platform,
      installBoot: true,
      printUrl: false,
      log: opts.lifecycleLog || (() => {}),
    });
    if (serviceDefinitionNeedsRefresh(platform, home, opts.installPath, opts.fleetInstallPath)) {
      throw new Error('generated Termux boot definitions failed stable-HOME verification');
    }
    const failures = Array.isArray(result?.installFailures) ? result.installFailures : [];
    if (failures.length) {
      const components = [...new Set(failures.map((failure) => failure?.component)
        .filter((component) => component === 'service' || component === 'fleet-companion'))];
      throw new Error(`Termux boot definition install failed${components.length ? ` (${components.join(', ')})` : ''}`);
    }
  }

  const pending = markerPending || refreshNeeded;
  if (pending && opts.clearMarker !== false) {
    clearServiceMigrationMarker(home, opts.serviceMigrationMarkerPath);
  }
  return { platform, persistent: true, refreshed: refreshNeeded, markerPending: pending };
}

function portAvailable(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.unref();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

async function findAvailablePort(startPort, opts = {}) {
  const available = opts.portAvailableImpl || portAvailable;
  const first = Number(startPort);
  if (!Number.isInteger(first) || first < 1 || first > 65535) throw new Error(`invalid port: ${startPort}`);
  for (let port = first; port <= Math.min(65535, first + 200); port += 1) {
    if (await available(port, '127.0.0.1')) return port;
  }
  throw new Error(`no free loopback port found from ${first}`);
}

async function probeNexusCrew(port, token, opts = {}) {
  if (!token) return false;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return false;
  try {
    const r = await fetchImpl(`http://127.0.0.1:${port}/api/config`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout?.(700),
    });
    return r.status === 200;
  } catch (_) { return false; }
}

// probeNexusCrew restituisce un BOOLEANO e collassa ogni non-200 su `false`:
// per i suoi molti chiamanti va bene, e cambiarne il contratto ripercuoterebbe
// ovunque. Ma «non risponde» e «risponde 401» sono due cose opposte — un 401
// dice che il servizio E' IN PIEDI e che il token locale non vale — e chi deve
// spiegare un riavvio ha bisogno di distinguerle, altrimenti dichiara fallito
// un riavvio riuscito e manda a cercare un processo morto che e' vivo.
// Il caso token-assente era gia' coperto, questo no.
// Chiede al nodo un id dispositivo per il link che sta per aprire/stampare. Best-effort: senza risposta il link
// resta quello di sempre (il client ne chiedera' uno da se').
async function issueDeviceId(port, token, opts = {}) {
  if (typeof opts.deviceIdImpl === 'function') { try { return await opts.deviceIdImpl(port, token); } catch (_) { return null; } }
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (!token || typeof fetchImpl !== 'function') return null;
  try {
    const r = await fetchImpl(`http://127.0.0.1:${port}/api/prefs/devices`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout?.(1500),
    });
    if (r.status !== 201) return null;
    const j = await r.json();
    return typeof j.deviceId === 'string' ? j.deviceId : null;
  } catch (_) { return null; }
}

async function probeNexusCrewStatus(port, token, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return null;
  try {
    const r = await fetchImpl(`http://127.0.0.1:${port}/api/config`, {
      headers: { authorization: `Bearer ${token || ''}` },
      signal: AbortSignal.timeout?.(opts.probeTimeoutMs || 700),
    });
    return r.status;
  } catch (_) { return null; } // nessuna risposta: e' un altro guasto
}

async function waitForNexusCrew(port, token, opts = {}) {
  const probe = opts.probeImpl || probeNexusCrew;
  const attempts = opts.waitAttempts === undefined ? 30 : opts.waitAttempts;
  const delay = opts.waitDelayMs === undefined ? 100 : opts.waitDelayMs;
  for (let i = 0; i < attempts; i += 1) {
    if (await probe(port, token, opts)) return true;
    if (i + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return false;
}

function startPortable(opts = {}) { return locked('start', opts, () => startPortableUnlocked(opts)); }
function startPortableUnlocked(opts = {}) {
  const spawnImpl = opts.spawnImpl || spawn;
  const home = opts.home || require('node:os').homedir();
  const existing = portableRuntimeState({ home, ...(opts.pidImpl ? { pidImpl: opts.pidImpl } : {}) });
  if (existing.running) return { started: false, reason: 'already running', pid: existing.pid, portable: true };
  const logPath = path.join(home, '.nexuscrew', 'nexuscrew.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, 'a');
  const resolved = urlmod.resolvePaths(opts);
  const childEnv = {
    ...process.env,
    HOME: home,
    NEXUSCREW_CONFIG_FILE: resolved.configPath,
    NEXUSCREW_TOKEN_FILE: resolved.tokenPath,
    ...(opts.filesRoot ? { NEXUSCREW_FILES_ROOT: opts.filesRoot } : {}),
  };
  // config.json is authoritative after automatic port fallback.
  delete childEnv.NEXUSCREW_PORT;
  let child;
  try {
    child = spawnImpl(nodeBin(), [path.join(repoRoot(), 'bin', 'nexuscrew.js'), 'serve', '--pidfile'], {
      detached: true, stdio: ['ignore', logFd, logFd], env: childEnv,
    });
  } finally { try { fs.closeSync(logFd); } catch (_) {} }
  if (child && typeof child.unref === 'function') child.unref();
  return { started: true, pid: child && child.pid, portable: true };
}

function openPwa(fullUrl, opts = {}) {
  if (opts.openImpl) return opts.openImpl(fullUrl);
  const platform = opts.platform || detectPlatform();
  const env = opts.env || process.env;
  const log = opts.log || console.log;
  const candidates = platform === 'termux'
    ? ['termux-open-url']
    : platform === 'mac' ? ['open'] : ['xdg-open', 'gio'];

  let bin = null;
  const blockedBefore = [];
  if (opts.commandExists) {
    // Seam booleano esplicito (test): nessuna informazione su "bloccato" vs
    // "assente" disponibile — comportamento storico, nessun warning possibile.
    bin = candidates.find((candidate) => opts.commandExists(candidate, env)) || null;
  } else {
    const resolveCmd = opts.resolveCommand || require('./path.js').resolveCommand;
    for (const candidate of candidates) {
      const r = resolveCmd(candidate, env);
      if (r.found) { bin = candidate; break; }
      if (r.blocked && r.blocked.length) blockedBefore.push({ candidate, blocked: r.blocked });
    }
  }
  if (!bin) throw new Error('no URL opener found; install termux-tools or xdg-utils');
  if (blockedBefore.length) {
    // Un candidato preferito non era verificabile (permessi, symlink rotto),
    // non genuinamente assente: `find` sceglierebbe il successivo IN
    // SILENZIO. Continuiamo best-effort (non blocchiamo l'apertura del PWA
    // per questo), ma lo diciamo — altrimenti si esegue un binario diverso
    // da quello inteso senza che nessuno lo sappia.
    const detail = blockedBefore
      .map((b) => `${b.candidate}: ${b.blocked.map((x) => `${x.path} (${x.code})`).join('; ')}`)
      .join(' | ');
    log(`WARN: apertura PWA con "${bin}" — un candidato preferito non era verificabile, non assente (${detail})`);
  }
  const args = bin === 'gio' ? ['open', fullUrl] : [fullUrl];
  const child = (opts.spawnImpl || spawn)(bin, args, { detached: true, stdio: 'ignore' });
  if (child && typeof child.on === 'function') child.on('error', () => {});
  if (child && typeof child.unref === 'function') child.unref();
  return true;
}

// Normal entry point. It is deliberately quiet and returns after starting the
// background service. Only first-run opens the wizard; `show` always opens it.
// Porta occupata all'avvio: decide senza mai muovere la porta. 200 (anche lento) = il nodo c'e'; 401/403 = un
// NexusCrew che non accetta questo token; nessuna risposta = o e' il nostro processo che sta partendo (si attende)
// o e' un altro processo. Ogni esito negativo e' un errore chiaro; una porta diversa la sceglie l'utente (--port).
async function settleBusyPort(port, token, runtime, opts = {}) {
  const status = await (opts.probeStatusImpl || probeNexusCrewStatus)(port, token, { ...opts, probeTimeoutMs: opts.patientProbeMs || 3000 });
  if (status === 200) return true;
  if (status === 401 || status === 403) {
    throw new Error(portMessage('busy-token', { port }, { lang: opts.lang }));
  }
  if (runtime && runtime.owner !== 'stopped') {
    const waited = await waitForNexusCrew(port, token, { ...opts, waitAttempts: opts.busyWaitAttempts || 100, waitDelayMs: opts.busyWaitDelayMs || 100 });
    if (waited) return true;
    throw new Error(portMessage('busy-own-slow', { port }, { lang: opts.lang }));
  }
  throw new Error(portMessage('busy-other', { port }, { lang: opts.lang }));
}

async function smartUp(opts = {}) {
  const quiet = opts.lifecycleLog || (() => {});
  const platform = opts.platform || detectPlatform();
  const runInitImpl = opts.runInitImpl || runInit;
  const startImpl = opts.startImpl || start;
  const restartImpl = opts.restartImpl || restart;
  const portableStart = opts.startPortableImpl || startPortable;
  const probe = opts.probeImpl || probeNexusCrew;
  const { configPath, tokenPath } = urlmod.resolvePaths(opts);
  let initialized = fs.existsSync(configPath) && !!urlmod.readToken(tokenPath);
  let port;

  if (!initialized) {
    const requested = opts.port || urlmod.loadPort(opts);
    const selected = await findAvailablePort(requested, opts);
    refusePairedPortRelocation(opts, requested, selected);
    runInitImpl({ ...opts, port: selected, log: quiet, platform, installBoot: false, printUrl: false });
    port = selected;
    initialized = true;
  }

  // Config+token da soli non garantiscono un'installazione completa. Questo
  // era il buco delle installazioni/migrazioni Termux che lasciava il provider
  // disabilitato e l'editor Fleet irraggiungibile.
  const fleetBootstrap = (opts.ensureFleetDefaultsImpl || ensureFleetDefaults)(opts);

  // 0.8.0 services embedded NEXUSCREW_PORT in their environment, overriding
  // config.json forever. Regenerate once so config.json becomes authoritative.
  const home = opts.home || require('node:os').homedir();
  const persistent = bootState({ ...opts, platform }).enabled;
  let serviceRefreshed = false;
  const migrationPending = persistent
    ? serviceMigrationPending(home, opts.serviceMigrationMarkerPath) : false;
  if (persistent && (migrationPending || serviceDefinitionNeedsRefresh(
    platform, home, opts.installPath, opts.fleetInstallPath,
  ))) {
    ensureServiceMigrationMarker(home, opts.serviceMigrationMarkerPath);
    const initResult = runInitImpl({ ...opts, log: quiet, platform, installBoot: true, printUrl: false });
    serviceRefreshed = !serviceDefinitionNeedsRefresh(
      platform, home, opts.installPath, opts.fleetInstallPath,
    );
    if (!serviceRefreshed) {
      throw new Error('service cwd migration failed verification; refusing to continue with a replaceable working directory');
    }
    const installFailures = Array.isArray(initResult?.installFailures) ? initResult.installFailures : [];
    if (installFailures.length) {
      const components = [...new Set(installFailures.map((failure) => failure?.component)
        .filter((component) => component === 'service' || component === 'fleet-companion'))];
      throw new Error(`service cwd migration activation failed verification${components.length ? ` (${components.join(', ')})` : ''}; refusing to continue with an unverified service runtime`);
    }
    // Writing and activating a definition does not prove that an already-active
    // Linux unit adopted it (`systemctl enable --now` is a no-op for that
    // process). Restart every persistent runtime exactly once after the files
    // and activation outcomes are verified. The lifecycle helper preserves the
    // shared tmux server on Linux and uses PID-pinned portable restart on Termux.
    const migrated = restartImpl({ ...opts, platform, log: quiet });
    if (!migrated || migrated.restarted !== true) {
      throw new Error(`service cwd migration restart failed verification (${platform}); refusing to continue with an unverified service runtime`);
    }
    // Only a verified file migration plus successful service activation (and,
    // on Termux, a verified runtime restart) clears the durable retry marker.
    clearServiceMigrationMarker(home, opts.serviceMigrationMarkerPath);
  }

  if (!port) port = urlmod.loadPort(opts);
  let token = urlmod.readToken(tokenPath);
  let running = await probe(port, token, opts);
  let portableAttempted = false;
  let runtime = resolveRuntimeOwner({ ...opts, platform });

  // selectProvider() viene risolto una volta allo startup. Se abbiamo creato
  // fleet.json mentre un vecchio processo era gia' vivo, serve un restart
  // verificato per fargli acquisire il provider builtin.
  if (running && fleetBootstrap.created) {
    const restarted = restartImpl({ ...opts, platform, log: quiet });
    if (!restarted || restarted.restarted !== true) {
      throw new Error(`fleet bootstrap completato ma restart fallito: ${(restarted && restarted.reason) || 'esito non verificato'}`);
    }
    running = await waitForNexusCrew(port, token, opts);
    if (!running) throw new Error(`server non pronto dopo il bootstrap Fleet su 127.0.0.1:${port}`);
    runtime = resolveRuntimeOwner({ ...opts, platform });
  }
  if (!running && runtime.owner !== 'stopped') running = await waitForNexusCrew(port, token, opts);

  if (!running) {
    if (!(await (opts.portAvailableImpl || portAvailable)(port, '127.0.0.1'))) {
      // La porta e' occupata e il probe rapido (700 ms) non ha avuto 200: NON e' una prova che il nodo sia spento
      // (telefono lento, nodo sotto carico). Mai spostare la porta ne' riscrivere config.json da qui: un nodo che
      // cambia porta cambia origin e la PWA installata perde token e preferenze.
      running = await settleBusyPort(port, token, runtime, opts);
    } else {
      try {
        runtime = resolveRuntimeOwner({ ...opts, platform });
        const started = runtime.owner === 'conflict'
          ? restartImpl({ ...opts, platform, log: quiet })
          : persistent
            ? (runtime.managedRunning ? restartImpl({ ...opts, platform, log: quiet }) : startImpl({ ...opts, platform, log: quiet }))
            : (runtime.portableRunning ? restartImpl({ ...opts, platform, log: quiet }) : portableStart({ ...opts, platform }));
        if (started && started.started === false) {
          portableStart({ ...opts, platform }); portableAttempted = true;
        }
      } catch (_) {
        portableStart({ ...opts, platform }); portableAttempted = true;
      }
    }
    if (!running) running = await waitForNexusCrew(port, token, opts);
    if (!running && !portableAttempted) {
      try { portableStart({ ...opts, platform }); portableAttempted = true; } catch (_) {}
      running = await waitForNexusCrew(port, token, opts);
    }
    if (!running) throw new Error(`server did not become ready on 127.0.0.1:${port}`);
  }

  const shouldOpen = !opts.noOpen && (!!opts.forceOpen || !wizardComplete(configPath));
  if (shouldOpen) {
    const deviceId = await issueDeviceId(port, token, opts);
    openPwa(urlmod.buildUrl(port, token, { withToken: true, deviceId }), { ...opts, platform });
  }
  return { platform, initialized, running, opened: shouldOpen, port, url: urlmod.buildUrl(port, null) };
}

// url [--qr]: ristampa URL completo con #token — UNICO comando che mostra il token.
function url(opts = {}) {
  const log = opts.log || console.log;
  const { tokenPath } = urlmod.resolvePaths(opts);
  const port = urlmod.loadPort(opts);
  const token = urlmod.readToken(tokenPath);
  const full = urlmod.buildUrl(port, token, { withToken: true });
  log(full);
  if (opts.qr) {
    if (token) log(urlmod.renderQr(full, { qrcode: opts.qrcode }));
    else log('url: nessun token (esegui init) — QR non generato');
  }
  return { url: full, port, hasToken: !!token };
}

// Token rotation: atomic write of the new token plus real invalidation of the
// active sessions (service restart when running). The new token is never printed.
function tokenRotate(opts = {}) {
  const log = opts.log || console.log;
  const platform = opts.platform || detectPlatform();
  const execImpl = opts.execImpl || execFileSync;
  const { tokenPath } = urlmod.resolvePaths(opts);
  const readonly = process.env.NEXUSCREW_READONLY === '1' || opts.readonly;
  if (readonly) {
    log('token rotate: READONLY, rotazione bloccata');
    return { rotated: false, reason: 'readonly' };
  }
  const runtime = resolveRuntimeOwner({ ...opts, platform, execImpl });
  const running = runtime.owner !== 'stopped';
  if (runtime.managedRunning && platform === 'linux') {
    try {
      (opts.ensureTmuxSurvivalImpl || ensureLinuxTmuxSurvival)({ ...opts, home: opts.home, execImpl });
    } catch (error) {
      const reason = String(error.message || error);
      log(`token rotate: annullata — protezione tmux non verificata: ${reason}`);
      return { rotated: false, tokenWritten: false, restarted: false, running, reason };
    }
  }
  rotateToken(tokenPath); // atomico (tmp+rename, 0600, no-symlink); non stampa il token
  log(`token: nuovo segreto scritto (${tokenPath})`);
  if (running) {
    const restarted = (opts.restartImpl || restart)({ ...opts, platform, execImpl, log });
    if (!restarted || restarted.restarted !== true) {
      const reason = (restarted && restarted.reason) || 'esito restart non verificato';
      log(`token rotate: INCOMPLETA — nuovo token scritto ma restart fallito: ${reason}`);
      log('token rotate: non e\' possibile confermare l\'invalidazione del vecchio token; correggi il servizio e ripeti il restart');
      return { rotated: false, tokenWritten: true, restarted: false, running, reason };
    }
    log('token rotate: servizio riavviato — vecchio token invalidato (401), nuovo attivo (200)');
  } else {
    // il service manager non lo vede, ma un `serve` manuale (pidfile) puo' essere
    // vivo col VECCHIO token cachato allo startup: avvisa esplicitamente.
    // Giudizio a evidenza positiva: "non attivo" solo con prova; l'incerto
    // resta un avviso, mai una rassicurazione.
    const ins = pidf.inspectPidfile(pidf.defaultPidfilePath(opts.home), opts.pidImpl || {});
    if (ins.state === 'alive') {
      log(`token rotate: WARNING — manual server active (pid ${ins.meta.pid}): the old token stays valid until you restart it`);
    } else if (ins.state === 'indeterminate' || ins.state === 'invalid') {
      log(`token rotate: WARNING — manual server unverifiable (pidfile ${ins.state}${ins.reason ? `: ${ins.reason}` : ''}): the old token may stay valid`);
    } else {
      log('token rotate: service not active (the new token will apply on the next start)');
    }
  }
  log('usa `nexuscrew show token` per il nuovo URL (il token non si stampa qui)');
  return { rotated: true, tokenWritten: true, restarted: running, running };
}

// logs [-f]: passthrough. linux -> journalctl --user -u nexuscrew; mac/termux -> logfile.
function logs(opts = {}) {
  const platform = opts.platform || detectPlatform();
  const spawnImpl = opts.spawnImpl || spawn;
  const log = opts.log || console.log;
  const home = opts.home || require('node:os').homedir();
  const follow = !!opts.follow;

  let bin; let args;
  if (platform === 'linux') {
    bin = 'journalctl';
    args = ['--user', '-u', 'nexuscrew', '--no-pager'];
    if (follow) args.push('-f');
  } else {
    // mac (launchd StandardOutPath) / termux (nohup logfile): stesso path.
    const logPath = path.join(home, '.nexuscrew', 'nexuscrew.log');
    bin = 'tail';
    args = follow ? ['-f', logPath] : ['-n', '200', logPath];
  }
  log(`logs: ${bin} ${args.join(' ')}`);
  const child = spawnImpl(bin, args, { stdio: 'inherit' });
  // passthrough: quando il figlio esce (o subito, se non-follow), esce anche la CLI.
  if (child && typeof child.on === 'function') {
    child.on('exit', (code) => process.exit(code || 0));
  }
  return { platform, bin, args, follow, keepAlive: true };
}

// autoupdate on|off|status — l'aggiornamento automatico si spegne anche da qui.
//
// PERCHE' NEL CLI, visto che la casella esiste gia' in Settings. Perche' il
// momento in cui serve spegnerlo e' quello in cui la PWA non si apre: il nodo
// si e' aggiornato, il servizio non e' tornato su, e la riga di comando e'
// l'unica superficie rimasta. Un controllo che vive solo dove il guasto lo
// rende irraggiungibile e' mezzo assente.
//
// A SERVIZIO ACCESO PASSA DALL'API, e non e' un dettaglio: scrivere il file
// mentre il processo vive lascerebbe il manager in memoria con il vecchio
// valore, e continuerebbe ad aggiornare all'ora prevista. Un interruttore che
// risulta spento e non spegne e' peggio di un interruttore che manca. La route
// invece persiste E chiama `setEnabled`, quindi vale subito.
function autoUpdateCommand(args, opts = {}) {
  const log = opts.log || console.log;
  const azione = String(args[0] || 'status').toLowerCase();
  if (!['on', 'off', 'status'].includes(azione)) {
    log('uso: nexuscrew autoupdate on|off|status');
    return { code: 1 };
  }
  const { configPath, tokenPath } = urlmod.resolvePaths(opts);
  const port = urlmod.loadPort(opts);
  const token = urlmod.readToken(tokenPath);
  const attivo = (opts.isServiceRunningImpl || isServiceRunning)({ ...opts });
  const fetchImpl = opts.fetchImpl || fetch;

  const daFile = () => {
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      return cfg.autoUpdate === true;
    } catch (_) { return false; } // default OFF, come la configurazione
  };

  if (azione === 'status') {
    // A servizio acceso vince cio' che il processo sta DAVVERO facendo, non
    // cio' che il file dice: se i due divergono, e' il primo a spegnere o
    // accendere gli aggiornamenti.
    if (!attivo) {
      log(`autoupdate: ${daFile() ? 'on' : 'off'} (from configuration; service not active)`);
      return { code: 0 };
    }
    return fetchImpl(`http://127.0.0.1:${port}/api/settings`, {
      headers: { authorization: `Bearer ${token}` },
    }).then(async (r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const acceso = j.autoUpdate === true;
      log(`autoupdate: ${acceso ? 'on' : 'off'}`);
      if (j.update && j.update.latest) log(`  ultima versione vista su npm latest: ${j.update.latest}`);
      return { code: 0 };
    }).catch((e) => {
      log(`autoupdate: ${daFile() ? 'on' : 'off'} (da configurazione; servizio non interrogabile: ${e.message})`);
      return { code: 0 };
    });
  }

  const acceso = azione === 'on';
  if (!attivo) {
    // Servizio spento: si scrive il file, e si DICE che vale al prossimo avvio.
    // Tacerlo lascerebbe credere che abbia gia' effetto.
    // Se la config esiste ma non si legge, NON si riscrive: partire da un
    // oggetto vuoto cancellerebbe le chiavi dell'operatore (wizardDone e le
    // altre) per salvarne una sola. Motivo categorico, mai il messaggio del
    // parser (contiene un estratto del file).
    const letta = require('../config.js').readConfigForWrite(configPath);
    if (!letta.ok) {
      log(`autoupdate: config illeggibile ${letta.path} (${letta.motivo}) — non la riscrivo; ripara o rimuovi il file`);
      return { code: 1 };
    }
    const cfg = letta.cfg;
    // Scrittura atomica e rifiuto dei symlink, come fa la route che scrive lo
    // stesso file: tmp nella stessa directory, 0600, rename. Un `writeFileSync`
    // diretto puo' lasciare un config.json troncato se il processo muore a
    // meta' — e un config.json illeggibile e' un nodo che non riparte, cioe'
    // proprio il guasto che questo comando serve a evitare.
    try {
      if (fs.lstatSync(configPath).isSymbolicLink()) {
        log('autoupdate: config.json e\' un symlink, non lo scrivo');
        return { code: 1 };
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const dir = path.dirname(configPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(configPath)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmp, `${JSON.stringify({ ...cfg, autoUpdate: acceso }, null, 2)}\n`, { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, configPath);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) { /* best-effort */ }
      throw e;
    }
    log(`autoupdate: ${azione} (scritto in configurazione; vale al prossimo avvio del servizio)`);
    return { code: 0 };
  }
  return fetchImpl(`http://127.0.0.1:${port}/api/settings/config`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ autoUpdate: acceso }),
  }).then(async (r) => {
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      log(`autoupdate: non applicato — ${j.error || `HTTP ${r.status}`}`);
      return { code: 1 };
    }
    log(`autoupdate: ${azione} (applicato subito e salvato)`);
    return { code: 0 };
  }).catch((e) => {
    log(`autoupdate: non applicato — ${e.message}`);
    log('  il servizio risulta attivo ma non risponde: non scrivo il file, perche\' resterebbe');
    log('  un valore che il processo vivo non conosce.');
    return { code: 1 };
  });
}

// update: npm i -g @latest + sanazione definizioni di boot + restart se attivo.
// Fallimento npm -> messaggio chiaro, code 1.
// La via manuale attraversa la STESSA
// sanazione del runner (healBootDefinitions: rigenera le definizioni sul
// node vivo e APPLICA l'attivazione differita). Prima update() reinstallava
// e riavviava soltanto: chi aggiornava a mano con un node appena cambiato
// (il caso reale di chi lancia update) ripartiva su path morti. Un solo
// cervello per «reinstalla ⇒ sana le definizioni», non due.
function update(opts = {}) {
  const execImpl = opts.execImpl || execFileSync;
  const log = opts.log || console.log;
  const platform = opts.platform || detectPlatform();
  const pkg = '@mmmbuto/nexuscrew@latest';
  try {
    execImpl('npm', ['i', '-g', pkg], { stdio: 'inherit' });
    log(`update: ${pkg} installato`);
  } catch (e) {
    log(`update: npm install fallito — ${e && e.message ? e.message : e}`);
    log('update: controlla npm/rete/permessi globali, poi riprova: npm i -g @mmmbuto/nexuscrew@latest');
    return { updated: false, error: String(e && e.message ? e.message : e), code: 1 };
  }
  const running = isServiceRunning({ ...opts, platform });
  // Best-effort come nel runner: un errore della sanazione non blocca
  // l'aggiornamento, viene loggato e riportato nel risultato.
  const healed = (opts.healBootImpl || require('../update/runner.js').healBootDefinitions)({
    platform, home: opts.home, running, execImpl, log,
    ...(opts.accountHome !== undefined ? { accountHome: opts.accountHome } : {}),
    ...(opts.userInfoImpl ? { userInfoImpl: opts.userInfoImpl } : {}),
    ...(opts.homedirImpl ? { homedirImpl: opts.homedirImpl } : {}),
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.regenSeams || {}),
    ...(opts.regenBootImpl ? { regenImpl: opts.regenBootImpl } : {}),
  });
  if (running) {
    const restarted = (opts.restartImpl || restart)({ ...opts, platform, log });
    if (!restarted || restarted.restarted !== true) {
      const reason = (restarted && restarted.reason) || 'esito restart non verificato';
      log(`update: pacchetto installato ma restart fallito — ${reason}`);
      return { updated: true, running, restarted: false, reason, bootDefinitions: healed, code: 1 };
    }
    log('update: servizio riavviato sul nuovo codice');
  } else {
    log('update: service not active (no restart)');
  }
  return { updated: true, running, restarted: running, bootDefinitions: healed, code: 0 };
}

// Fleet boot companion: CLIENT del daemon persistente della stessa
// installazione — mai un provider locale.
// dispatch e' sync (bin/nexuscrew.js non fa await), quindi runFleetBoot (async)
// viene lanciato e il processo tenuto vivo (keepAlive) finche' non termina, poi
// esce col code risultante. runFleetBoot e' la unit testabile (no process.exit);
// dispatchFleetBoot e' il thin glue. Seam iniettabili: loadConfig / cfg /
// fetchImpl / readyBudget / readyTick / exit (per test, no process.exit che
// uccide il runner).
// --- Avviso operatore del boot fallito -------------------------------------
// Una notifica AGGREGATA per tentativo, sul canale che nc_notify usa gia'
// (`POST /api/notify`, montata su /api dal server). Best effort e bounded:
// parte dopo gli avvii, quindi non li ritarda; non lancia mai e non trasforma
// un fallimento in successo. Se l'API non risponde, il guasto resta nel journal
// e l'exit resta 1: questa notifica NON copre il caso del demone morto.
const BOOT_NOTIFY_MAX_CELLS = 8;

function righeEsitiBoot(res) {
  const out = [];
  const failed = Array.isArray(res && res.failed) ? res.failed : [];
  const unconfirmed = Array.isArray(res && res.unconfirmed) ? res.unconfirmed : [];
  const voce = (e) => `${e && e.cell ? e.cell : '?'} — ${e && e.code ? e.code : 'UNKNOWN'}`;
  for (const c of failed.slice(0, BOOT_NOTIFY_MAX_CELLS)) out.push(`failed: ${voce(c)}`);
  if (failed.length > BOOT_NOTIFY_MAX_CELLS) out.push(`failed: +${failed.length - BOOT_NOTIFY_MAX_CELLS} others`);
  for (const c of unconfirmed.slice(0, BOOT_NOTIFY_MAX_CELLS)) out.push(`start not confirmed (not a stopped cell): ${voce(c)}`);
  if (unconfirmed.length > BOOT_NOTIFY_MAX_CELLS) out.push(`start not confirmed: +${unconfirmed.length - BOOT_NOTIFY_MAX_CELLS} others`);
  return out;
}

async function avvisaBootFallito({ client, log, motivo = null, res = null }) {
  if (!client || typeof client.notify !== 'function') return;
  const failed = Array.isArray(res && res.failed) ? res.failed.length : 0;
  const unconfirmed = Array.isArray(res && res.unconfirmed) ? res.unconfirmed.length : 0;
  const started = Array.isArray(res && res.started) ? res.started.length : 0;
  const skipped = Array.isArray(res && res.skipped) ? res.skipped.length : 0;
  const titolo = motivo
    ? `Fleet boot not started — ${motivo}`
    : `Fleet boot incomplete — ${failed} failed, ${unconfirmed} unconfirmed`;
  const righe = [];
  try { righe.push(`node: ${require('node:os').hostname()}`); } catch (_) { /* hostname non essenziale */ }
  try { righe.push(`versione: ${require('../../package.json').version}`); } catch (_) { /* versione non essenziale */ }
  righe.push(`tentativo: ${new Date().toISOString()}`);
  if (motivo) {
    righe.push(`the daemon is not ready (${motivo}): no cell started`);
  } else {
    righe.push(`started ${started}, skipped ${skipped}, failed ${failed}, unconfirmed ${unconfirmed}`);
    righe.push(...righeEsitiBoot(res));
  }
  righe.push('Detail in the companion\'s local journal.');
  try {
    const esito = await client.notify({ title: titolo, body: righe.join('\n'), urgency: 'high' });
    if (esito && esito.kind === 'http' && esito.status >= 200 && esito.status < 300) {
      log(`fleet-boot: notify accepted (HTTP ${esito.status})`);
    } else if (esito && esito.kind === 'http') {
      log(`fleet-boot: notify refused (HTTP ${esito.status})`);
    } else {
      log('fleet-boot: notify unreachable');
    }
  } catch (e) {
    log(`fleet-boot: notify unreachable — ${e && e.message ? e.message : e}`);
  }
}

async function runFleetBoot(opts = {}) {
  const log = opts.log || console.log;
  stabilizeTermuxWorkingDirectory(opts);
  const loadConfig = opts.loadConfig || require('../config.js').loadConfig;
  const { bootCells } = require('../fleet/boot.js');
  const { createBootClient, awaitReady } = opts.bootClient || require('../fleet/boot-client.js');
  const cfg = opts.cfg || loadConfig();

  // Configurazione esplicitamente disabilitata: nessuna azione, nessuna
  // attesa del daemon, esito DISTINTO dagli altri motivi di uscita.
  if (cfg.fleetEnabled === false || cfg.builtinEnabled === false) {
    log('fleet-boot: nessun boot (fleet disabilitata nella configurazione locale)');
    return { code: 0, mode: 'disabled' };
  }

  // Il companion è un CLIENT del daemon della stessa installazione: porta,
  // token e identità attesa vengono dalla configurazione locale, mai
  // hardcodati, e il daemon deve dichiarare il PROPRIO instanceId.
  const port = opts.port || urlmod.loadPort();
  const paths = urlmod.resolvePaths();
  const token = opts.token || urlmod.readToken(paths.tokenPath);
  if (!token) {
    log('fleet-boot: credential absent — no notice possible (the operator channel requires the daemon token)');
    return { code: 1, mode: 'daemon-client', reason: 'credential-missing' };
  }
  const home = cfg.home || require('node:os').homedir();
  const nodesStore = opts.nodesStore || require('../nodes/store.js');
  let nodeId = null;
  let percheIdentita = 'nodeId assente';
  if (typeof opts.readNodeId === 'function') nodeId = opts.readNodeId();
  else {
    try {
      const store = nodesStore.loadStore(nodesStore.defaultNodesPath(home));
      nodeId = (store && store.nodeId) || null;
    } catch (e) {
      nodeId = null;
      percheIdentita = e && e.message ? e.message : 'node store non leggibile';
    }
  }
  if (!nodeId) {
    // Senza identita' non c'e' né il mittente né il daemon atteso: nessuna
    // cella avviata e nessun avviso possibile. Una riga locale, mai una notifica.
    log(`fleet-boot: node identity not available — ${percheIdentita}; no cell started, no notice possible without identity`);
    return { code: 1, mode: 'daemon-client', reason: 'identity-unavailable' };
  }

  const client = createBootClient({ port, token, expectedInstanceId: nodeId, fetchImpl: opts.fetchImpl });
  const ready = await awaitReady(client, {
    ...(opts.readyBudget ? { budgetMs: opts.readyBudget } : {}),
    ...(opts.readyTick ? { tickMs: opts.readyTick } : {}),
  });
  if (!ready.ok) {
    if (ready.reason === 'fleet-disabled') {
      log('fleet-boot: nessun boot (il daemon dichiara la fleet disabilitata)');
      return { code: 0, mode: 'disabled' };
    }
    log(`fleet-boot: daemon non pronto — ${ready.reason}`);
    // Identita' diversa o credenziale rifiutata: non e' il nostro daemon (o non
    // ci riconosce), quindi non gli si manda nulla. Ogni altro motivo e' la
    // nostra installazione che non e' pronta: li' l'avviso si tenta.
    if (ready.reason === 'identity-mismatch' || ready.reason === 'auth-rejected') {
      log('fleet-boot: no notice (the daemon is not the expected one or does not accept the credential)');
    } else {
      await avvisaBootFallito({ client, log, motivo: ready.reason });
    }
    return { code: 1, mode: 'daemon-client', reason: ready.reason };
  }

  // L'elenco autorevole delle celle boot:true arriva dallo status del daemon.
  // Il POST up porta il SOLO target: engine/boot/model nell'API sono atti di
  // configurazione persistenti e il companion non deve compierli. Lo status
  // dell'adattatore RILEGGE il daemon a ogni consultazione: la prova dello
  // skip qualificato deve essere corrente, mai la fotografia della readiness.
  const adapter = {
    available: true,
    status: async () => {
      const r = await client.fleetStatus();
      if (r.kind !== 'http' || r.status !== 200 || !r.json) {
        throw new Error('fleet status non leggibile');
      }
      return r.json;
    },
    up: async (id) => {
      const r = await client.postUp(id);
      if (r.kind === 'lost') {
        const e = new Error('up: risposta persa');
        e.lost = true;
        throw e;
      }
      if (r.status >= 400) {
        const j = r.json || {};
        const e = new Error(j.error || `up HTTP ${r.status}`);
        e.status = r.status;
        if (typeof j.code === 'string' && j.code) e.fleetCode = j.code;
        if (typeof j.phase === 'string' && j.phase) e.fleetPhase = j.phase;
        if (j.outcome !== undefined) e.data = { outcome: j.outcome };
        throw e;
      }
      return r.json;
    },
    launchState: async (id) => {
      const r = await client.launchState(id);
      return r.kind === 'http' && r.status === 200 ? r.json : null;
    },
  };

  const res = await bootCells(adapter, { log });
  log(`fleet-boot: ${res.started.length} started, ${res.skipped.length} skipped, ${res.failed.length} failed, ${res.unconfirmed.length} unconfirmed`);
  for (const f of res.failed) log(`  failed: ${f.cell} — ${f.code}`);
  for (const u of res.unconfirmed) log(`  unconfirmed: ${u.cell} — ${u.code}`);
  if (res.failed.length || res.unconfirmed.length) {
    await avvisaBootFallito({ client, log, res });
  }
  return { code: (res.failed.length || res.unconfirmed.length) ? 1 : 0, mode: 'daemon-client', summary: res };
}

async function leggiConfermaFleetDoctor(opts = {}) {
  const pulita = (v) => String(v || '').trim();
  if (typeof opts.confermaQuarantena === 'string') return pulita(opts.confermaQuarantena);
  if (typeof opts.confermaQuarantena === 'function') return pulita(await opts.confermaQuarantena());
  const stdin = opts.stdin || process.stdin;
  const stdout = opts.stdout || process.stdout;
  const isTTY = opts.isTTY !== undefined ? Boolean(opts.isTTY) : Boolean(stdin && stdin.isTTY);
  if (!isTTY) {
    if (opts.stdin) {
      return new Promise((resolve) => {
        let buf = '';
        stdin.on('data', (chunk) => { buf += String(chunk); });
        stdin.on('end', () => resolve(pulita(buf)));
        stdin.on('error', () => resolve(''));
      });
    }
    try { return pulita(fs.readFileSync(0, 'utf8')); } catch (_) { return ''; }
  }
  const readline = require('node:readline');
  const rl = readline.createInterface({ input: stdin, output: stdout });
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      try { rl.close(); } catch (_) {}
      resolve(pulita(v));
    };
    rl.once('close', () => done(''));
    rl.question('Digitare "quarantine" per spostare i relitti in launch-targets-quarantine-<ts>/: ', (r) => done(r));
  });
}

async function dispatchFleetDoctorDryRun(doctor, root, opts) {
  const log = opts.log || console.log;
  const r = await doctor.analizza(root, opts);
  if (!r.ok) {
    log(`fleet-doctor: analisi non riuscita (${r.motivo})`);
    return { code: 1 };
  }
  log(`fleet-doctor: filesRoot ${root}`);
  log(`fleet-doctor: demone=${r.demone.stato}${r.demone.pid ? ` (pid ${r.demone.pid})` : ''} · writer-lock=${r.lock.stato} · takeover=${r.takeover.stato}`);
  log(`fleet-doctor: relitti legacy-null-identity ${r.candidati.length} · lock-orfani ${r.lockOrfani.length} (scartati validi ${r.scartati}, illeggibili ${r.illeggibili})`);
  for (const c of r.candidati) {
    log(`  ${c.sessione}: v${c.versione} fase=${c.phase || 'legacy-v1'} owner=${c.ownerInstanceId || 'none'} cell=${c.cellId || '?'} motivo=${c.motivo} sessione=${c.sessionId || '?'} pane=${c.paneId || '?'} pid=${c.panePid ?? 'null'}/${c.paneStarttime ?? 'null'}`);
    log(`    prove: tmux=${c.prove.tmux} · lease=${c.prove.lease.stato}${c.prove.lease.vivo === true ? ' (vivo)' : ''}`);
  }
  for (const l of r.lockOrfani) {
    log(`  ${l.nome}: pid=${l.pid ?? 'null'} motivo=${l.motivo}`);
  }
  if (r.blocco) log(`fleet-doctor: quarantena BLOCCATA (${r.blocco.motivo})`);
  else log('fleet-doctor: nessun blocco; --quarantine richiede la conferma esplicita "quarantine"');
  return { code: 0 };
}

async function dispatchFleetDoctorQuarantine(doctor, root, opts) {
  const log = opts.log || console.log;
  const pre = await doctor.analizza(root, opts);
  if (!pre.ok) {
    log(`fleet-doctor: analisi non riuscita (${pre.motivo})`);
    return { code: 1 };
  }
  if (pre.blocco) {
    log(`fleet-doctor: quarantena rifiutata (${pre.blocco.motivo})`);
    return { code: 1 };
  }
  if (pre.candidati.length === 0 && pre.lockOrfani.length === 0) {
    log('fleet-doctor: quarantena non eseguita (nessun-relitto)');
    return { code: 1 };
  }
  // Conferma esplicita dell'operatore: parola chiave digitata, mai un flag.
  const risposta = await leggiConfermaFleetDoctor(opts);
  if (risposta !== 'quarantine') {
    log('fleet-doctor: conferma mancante, nessun file toccato');
    return { code: 1 };
  }
  const r = await doctor.quarantena(root, { ...opts, conferma: true });
  if (!r.ok) {
    if (r.motivo === 'blocco') log(`fleet-doctor: quarantena rifiutata (${r.blocco.motivo})`);
    else if (r.motivo === 'scrittura') log(`fleet-doctor: fallita a metà, ripristinati ${r.ripristinati} file: ${r.errore}`);
    else log(`fleet-doctor: quarantena non eseguita (${r.motivo})`);
    return { code: 1 };
  }
  log(`fleet-doctor: ${r.spostati} file spostati in ${r.directory}`);
  for (const v of r.voci) log(`  ${v.originale} -> ${v.quarantena} sha256 ${v.sha256}`);
  log(`fleet-doctor: manifest ${r.manifest} — per annullare riporta ogni file al suo percorso "originale"`);
  return { code: 0 };
}

function dispatchFleetBoot(opts) {
  const exit = typeof opts.exit === 'function' ? opts.exit : ((c) => process.exit(c));
  const log = opts.log || console.log;
  runFleetBoot(opts)
    .then((r) => {
      // Il reason di uscita non si butta via: finisce nel log, cosi' chi legge
      // il journal del companion vede il PERCHE' e non solo il codice.
      if (r && r.reason) log(`fleet-boot: uscita ${r.code} — ${r.reason}`);
      exit(r.code);
    })
    .catch((e) => {
      log(`fleet-boot: error — ${e && e.message ? e.message : e}`);
      exit(1);
    });
  return { code: 0, keepAlive: true }; // il processo resta vivo finche' runFleetBoot non chiama exit()
}

function boolFlag(value, name) {
  if (value === true || value === 'on' || value === 'true' || value === '1') return true;
  if (value === 'off' || value === 'false' || value === '0') return false;
  throw new Error(`${name}: atteso on|off`);
}

function readPairingStdin(opts = {}) {
  const clean = (value) => String(value || '').trim().replace(/[\r\n]/g, '');
  if (typeof opts.stdin === 'function') return clean(opts.stdin());
  if (typeof opts.stdin === 'string') return clean(opts.stdin);
  if (process.stdin.isTTY) return '';
  try { return clean(fs.readFileSync(0, 'utf8')); } catch (_) { return ''; }
}

async function localSettingsRequest(pathname, body, opts = {}) {
  const method = opts.method || 'POST';
  if (typeof opts.localApiImpl === 'function') return opts.localApiImpl(pathname, body, { method });
  const up = await (opts.smartUpImpl || smartUp)({
    ...opts, noOpen: true, log: opts.lifecycleLog || (() => {}),
  });
  const { tokenPath } = urlmod.resolvePaths(opts);
  const token = urlmod.readToken(tokenPath);
  if (!token) throw new Error('token locale assente: inizializza NexusCrew');
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('fetch non disponibile');
  const response = await fetchImpl(`http://127.0.0.1:${up.port || urlmod.loadPort(opts)}${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(value.error || `HTTP ${response.status}`);
    error.status = response.status;
    error.data = value;
    throw error;
  }
  return value;
}

async function dispatchNodes(rest, flags, opts = {}) {
  const log = opts.log || console.log;
  const sub = rest[1] || 'list';
  const ref = rest[2];
  if (sub === 'help' || sub === '--help' || sub === '-h') { log(NODES_HELP); return { code: 0 }; }
  if (sub === 'list') return { code: nodesCmds.nodesList({
    ...opts, log, json: flags.json === true, direct: flags.direct === true,
  }).code };
  if (sub === 'inspect' || sub === 'show') {
    const feedDiagnostics = await nodesCmds.fetchFeedDiagnostics(opts);
    return { code: (await nodesCmds.nodesInspect({ ...opts, log, ref, json: flags.json === true, feedDiagnostics })).code };
  }
  if (sub === 'doctor') {
    const view = nodesCmds.loadPeerInventory(opts);
    let peers = view.nodes;
    const feedDiagnostics = await nodesCmds.fetchFeedDiagnostics(opts);
    if (ref) {
      const inspected = await nodesCmds.nodesInspect({ ...opts, log: () => {}, ref });
      if (inspected.code !== 0) { log(`nodes doctor: nodo sconosciuto "${ref}"`); return { code: 1 }; }
      peers = [inspected.peer];
    }
    const checks = [];
    for (const peer of peers) {
      if (peer.kind === 'transitive') {
        checks.push({ name: peer.name, nodeId: peer.nodeId, ok: true, result: 'inspect-only', route: peer.route });
        continue;
      }
      const lines = [];
      const result = await nodesCmds.nodesTest({ ...opts, log: (line) => lines.push(String(line)), ref: peer.nodeId || peer.name });
      checks.push({
        name: peer.name, nodeId: peer.nodeId || null, ok: result.code === 0,
        result: result.result || (result.code === 0 ? 'ok' : 'failed'),
        detail: lines[lines.length - 1] || '',
      });
    }
    if (flags.json === true) log(JSON.stringify({ nodeId: view.nodeId, checks }, null, 2));
    else if (checks.length === 0) log('nodes doctor: nessun peer diretto');
    else for (const check of checks) {
      log(`${check.name}: ${check.ok ? 'OK' : 'KO'} — ${check.result}${check.detail ? ` · ${check.detail}` : ''}`);
      // Feed section per direct peer: kill-switch, cursor, last failure,
      // counters for observability. Read-only, no secrets.
      const peer = peers.find((p) => (p.nodeId || null) === (check.nodeId || null) && p.name === check.name);
      if (peer && peer.kind === 'direct') {
        for (const line of nodesCmds.feedLinesFor(feedDiagnostics, peer.nodeId)) log(`  ${line}`);
      }
    }
    return { code: checks.some((check) => !check.ok) ? 1 : 0 };
  }
  if (sub === 'identity') {
    const view = nodesCmds.loadPeerInventory(opts);
    const value = { nodeId: view.nodeId };
    if (flags.json === true) log(JSON.stringify(value, null, 2));
    else log(`nodeId: ${value.nodeId || '(store non inizializzato)'}`);
    return { code: value.nodeId ? 0 : 1 };
  }
  if (sub === 'edit') {
    const patch = {};
    if (flags.label !== undefined) patch.label = flags.label;
    if (flags.ssh !== undefined) patch.ssh = flags.ssh;
    if (flags['ssh-port'] !== undefined) patch.sshPort = Number(flags['ssh-port']);
    if (flags.autostart !== undefined) {
      try { patch.autostart = boolFlag(flags.autostart, '--autostart'); }
      catch (e) { log(e.message); return { code: 1 }; }
    }
    if (flags.visibility !== undefined) patch.visibility = flags.visibility;
    if (flags.selected !== undefined) patch.selected = String(flags.selected).split(',').map((x) => x.trim()).filter(Boolean);
    // Federated access: a preset sets the whole vector, the granular flags
    // refine one that was already set explicitly.
    if (flags['access-role'] !== undefined) patch.accessRole = String(flags['access-role']);
    for (const [flag, key] of [
      ['events-access', 'eventsAccess'],
      ['node-events-access', 'nodeEventsAccess'],
      ['ask-reply-access', 'askReplyAccess'],
      ['files-read-access', 'filesReadAccess'],
      ['peer-operator-access', 'peerOperatorAccess'],
    ]) {
      if (flags[flag] === undefined) continue;
      try { patch[key] = boolFlag(flags[flag], `--${flag}`); }
      catch (e) { log(e.message); return { code: 1 }; }
    }
    // The client's OWN choice to import a peer's feed (never an owner grant):
    // on|off, same shape as the other boolean switches.
    if (flags['events-receive'] !== undefined) {
      try { patch.eventsReceive = boolFlag(flags['events-receive'], '--events-receive'); }
      catch (e) { log(e.message); return { code: 1 }; }
    }
    const expectedRevision = flags['access-revision'] === undefined ? undefined : Number(flags['access-revision']);
    if (expectedRevision !== undefined && !Number.isInteger(expectedRevision)) {
      log('nodes edit: --access-revision vuole un intero (la revision letta da `nodes access`)');
      return { code: 1 };
    }
    return { code: nodesCmds.nodesEdit({ ...opts, log, ref, patch, expectedRevision }).code };
  }
  if (sub === 'rename') {
    if (flags.label === undefined) { log('nodes rename: --label TEXT obbligatorio'); return { code: 1 }; }
    return { code: nodesCmds.nodesEdit({ ...opts, log, ref, patch: { label: flags.label } }).code };
  }
  if (sub === 'visibility') {
    const visibility = rest[3] || flags.visibility;
    const selected = flags.selected === undefined ? []
      : String(flags.selected).split(',').map((value) => value.trim()).filter(Boolean);
    return { code: nodesCmds.nodesEdit({ ...opts, log, ref, patch: { visibility, selected } }).code };
  }
  // Scope celle: quali celle di QUESTO nodo il peer puo' vedere.
  // Diverso da `visibility`, che governa il transito e non l'accesso.
  if (sub === 'cells') {
    const arg = rest[3];
    if (!arg) {
      log('nodes cells: uso `nodes cells <nodo> all|none|Cella1,Cella2`');
      return { code: 1 };
    }
    if (arg === 'all' || arg === 'none') {
      return { code: nodesCmds.nodesEdit({ ...opts, log, ref, patch: { cellVisibility: arg, cells: undefined } }).code };
    }
    const cells = String(arg).split(',').map((v) => v.trim()).filter(Boolean);
    if (!cells.length) { log('nodes cells: elenco vuoto — usa `none` se intendi nessuna cella'); return { code: 1 }; }
    return { code: nodesCmds.nodesEdit({ ...opts, log, ref, patch: { cellVisibility: 'selected', cells } }).code };
  }
  // Accesso ai pannelli: dietro un pannello c'e' un browser con sessioni
  // gia' autenticate, e quell'accesso non si revoca cambiando una chiave. Il
  // resto del modello tratta un peer pairato come l'operatore stesso; qui no:
  // default negato, si concede un nodo per volta.
  if (sub === 'panel') {
    const arg = rest[3];
    if (arg !== 'on' && arg !== 'off') {
      log('nodes panel: uso `nodes panel <nodo> on|off`');
      return { code: 1 };
    }
    return { code: nodesCmds.nodesEdit({ ...opts, log, ref, patch: { panelAccess: arg === 'on' } }).code };
  }
  // Designazione della cella ospite Live (0.9.1): chi puo' dire quale cella di
  // QUESTO nodo fa da host Live. Stessa forma di `panel`, stessa ragione:
  // default negato, si concede un nodo per volta, mai per anzianita' del
  // pairing.
  if (sub === 'live-host') {
    const arg = rest[3];
    if (arg !== 'on' && arg !== 'off') {
      log('nodes live-host: uso `nodes live-host <nodo> on|off`');
      return { code: 1 };
    }
    return { code: nodesCmds.nodesEdit({ ...opts, log, ref, patch: { liveHostAccess: arg === 'on' } }).code };
  }
  // Inventario read-only delle concessioni: chi puo' fare cosa su QUESTO nodo,
  // con la revisione della policy. E' il punto di partenza della migrazione
  // esplicita: i peer non configurati restano negati finche' non lo sono.
  if (sub === 'access') {
    return { code: nodesCmds.nodesAccess({ ...opts, log, json: flags.json === true }).code };
  }
  if (sub === 'remove') {
    if (flags.yes !== true) { log('nodes remove: conferma richiesta con --yes'); return { code: 1 }; }
    return { code: nodesCmds.nodesRemove({ ...opts, log, ref }).code };
  }
  // Senza riferimento non e' un errore: e' la domanda "quali nodi sono davvero
  // condivisi?", che prima si poteva fare solo un nodo alla volta.
  if (sub === 'test') {
    return ref
      ? { code: (await nodesCmds.nodesTest({ ...opts, log, ref })).code }
      : { code: (await nodesCmds.nodesTestAll({ ...opts, log })).code };
  }
  if (['up', 'down', 'connect', 'disconnect', 'restart', 'reconnect'].includes(sub)) {
    const fn = sub === 'up' || sub === 'connect' ? nodesCmds.nodesUp
      : sub === 'restart' || sub === 'reconnect' ? nodesCmds.nodesRestart : nodesCmds.nodesDown;
    const persistAutostart = sub === 'up' || sub === 'down' || flags.persist === true;
    return { code: fn({ ...opts, log, ref, persistAutostart }).code };
  }
  if (sub === 'share') {
    const inspected = nodesCmds.nodesInspect({ ...opts, log: () => {}, ref });
    if (inspected.code !== 0 || inspected.peer.kind !== 'direct') {
      log(`nodes share: peer diretto sconosciuto "${ref || ''}"`); return { code: 1 };
    }
    let shared;
    try { shared = boolFlag(rest[3], 'nodes share'); }
    catch (error) { log(error.message); return { code: 1 }; }
    try {
      const result = await localSettingsRequest(
        `/api/settings/nodes/${encodeURIComponent(inspected.peer.name)}/share`,
        { shared }, { ...opts, method: 'PATCH' },
      );
      if (flags.json === true) log(JSON.stringify(result, null, 2));
      else log(`nodes share [${inspected.peer.name}]: ${shared ? 'on' : 'off'}`);
      return { code: 0 };
    } catch (error) { log(`nodes share: ${error.message}`); return { code: 1 }; }
  }
  // Host-only publication of a remote peer, one way, to an explicit audience of
  // our own admin nodes. NOT Share: it never calls the share path.
  if (sub === 'publish-remote') {
    const arg = rest[3];
    if (arg !== undefined && arg !== 'on' && arg !== 'off' && arg !== 'status') {
      log('nodes publish-remote: uso `nodes publish-remote <nodo> on --audience <id,id>|off|status`');
      return { code: 1 };
    }
    if (arg === 'on') {
      if (typeof flags.audience !== 'string' || !flags.audience.trim()) {
        log('nodes publish-remote: `on` richiede --audience <instanceId,instanceId,...> (gli id dei nodi admin che vedranno il peer)');
        return { code: 1 };
      }
    } else if (flags.audience !== undefined) {
      log('nodes publish-remote: --audience si usa solo con `on`');
      return { code: 1 };
    }
    const audience = arg === 'on' ? String(flags.audience).split(',').map((x) => x.trim()).filter(Boolean) : undefined;
    const expectedRevision = flags['access-revision'] === undefined ? undefined : Number(flags['access-revision']);
    if (expectedRevision !== undefined && !Number.isInteger(expectedRevision)) {
      log('nodes publish-remote: --access-revision vuole un intero (la revision letta da `nodes access`)');
      return { code: 1 };
    }
    return { code: nodesCmds.nodesPublishRemote({
      ...opts, log, ref, json: flags.json === true, audience, expectedRevision,
      enabled: arg === 'on' ? true : (arg === 'off' ? false : undefined),
    }).code };
  }
  if (sub === 'invite') {
    const body = {
      ...(flags.ssh !== undefined ? { ssh: flags.ssh } : {}),
      ...(flags['ssh-port'] !== undefined ? { sshPort: Number(flags['ssh-port']) } : {}),
      ...(flags.name !== undefined ? { name: flags.name } : {}),
      ...(flags.label !== undefined ? { label: flags.label } : {}),
    };
    if (!body.ssh) { log('nodes invite: --ssh TARGET obbligatorio'); return { code: 1 }; }
    try {
      const result = await localSettingsRequest('/api/settings/peering/invite', body, opts);
      if (flags.json === true) log(JSON.stringify(result, null, 2));
      else { log(result.pairingUrl); log(`scade: ${new Date(result.expiresAt).toISOString()}`); }
      return { code: 0 };
    } catch (e) { log(`nodes invite: ${e.message}`); return { code: 1 }; }
  }
  if (sub === 'pair' || sub === 'join') {
    const pairingUrl = readPairingStdin(opts);
    if (!pairingUrl) {
      log("nodes pair: passa il link via stdin (es. printf '%s' \"$PAIRING_URL\" | nexuscrew nodes pair)");
      return { code: 1 };
    }
    const decoded = peering.parsePairingUrl(pairingUrl);
    if (!decoded) { log('nodes pair: link non valido o corrotto'); return { code: 1 }; }
    const body = {
      pairingUrl,
      name: flags.name || decoded.name,
      ssh: flags.ssh || decoded.ssh,
      ...(flags.label !== undefined || decoded.label ? { label: flags.label || decoded.label } : {}),
      ...(flags['ssh-port'] !== undefined || decoded.sshPort ? { sshPort: Number(flags['ssh-port'] || decoded.sshPort) } : {}),
      ...(flags['local-label'] !== undefined ? { localLabel: flags['local-label'] } : {}),
      ...(flags['local-name'] !== undefined ? { localName: flags['local-name'] } : {}),
      ...(flags['identity-file'] !== undefined ? { identityFile: flags['identity-file'] } : {}),
    };
    if (!body.name || !body.ssh) {
      log('nodes pair: il link non contiene name/ssh; fornisci --name e --ssh');
      return { code: 1 };
    }
    try {
      const result = await localSettingsRequest('/api/settings/nodes/pair', body, opts);
      if (flags.json === true) log(JSON.stringify(result, null, 2));
      else log(`nodes pair: collegato "${result.name}" (${result.instanceId})`);
      return { code: 0 };
    } catch (e) {
      const stage = e.data && e.data.stage ? ` [${e.data.stage}]` : '';
      const hint = e.data && e.data.hint ? ` · ${e.data.hint}` : '';
      log(`nodes pair${stage}: ${e.message}${hint}`);
      return { code: 1 };
    }
  }
  log(`comando nodes sconosciuto: ${sub}\n\n${NODES_HELP}`);
  return { code: 1 };
}

function dispatch(argv, opts = {}) {
  const log = opts.log || console.log;
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    log(HELP);
    return { code: 0 };
  }
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) {
    log(require('../../package.json').version);
    return { code: 0 };
  }
  const parsed = parseFlags(argv, CLI_VALUE_FLAGS);
  if (parsed.error) {
    log(parsed.error);
    return { code: 1 };
  }
  const { flags, rest } = parsed;
  const cmd = rest[0];

  // Help-as-flag handling come flag, deciso qui e solo qui: dopo parseFlags `--help`
  // finisce in flags e `-h` resta come posizionale dopo il sottocomando; in
  // entrambi i casi il sottocomando NON deve essere eseguito. Prima di questa
  // guardia `nexuscrew init --help` eseguiva init davvero: rigenerava i plist,
  // riavviava il servizio e stampava in chiaro l'URL autenticato del pannello.
  // Scelta dichiarata: i sottocomandi con un help dedicato (nodes/peers, la
  // stessa costante NODES_HELP della gestione posizionale in dispatchNodes)
  // mostrano quello; per tutti gli altri non esiste help per-comando, quindi
  // si stampa l'HELP generale e si esce 0. La gestione posizionale esistente
  // (`help`/`-h` come primo argomento, `nodes help`) resta dov'è.
  if (flags.help === true || rest.slice(1).includes('-h')) {
    log(cmd === 'nodes' || cmd === 'peers' ? NODES_HELP : HELP);
    return { code: 0 };
  }

  // help esplicito
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    log(HELP);
    return { code: 0 };
  }
  // Public surface: normal start, init, show, boot, doctor, help, version.
  if (!cmd) {
    if (Object.keys(flags).length) {
      log(`unknown option: --${Object.keys(flags)[0]}\n\n${HELP}`);
      return { code: 1 };
    }
    return smartUp({ ...opts, log: opts.lifecycleLog || (() => {}) }).then((r) => { quickSummary(r, { ...opts, log }); return { code: 0 }; });
  }
  if (cmd === 'show') {
    if (rest[1] === 'token') {
      return smartUp({ ...opts, noOpen: true, log: opts.lifecycleLog || (() => {}) }).then(async (r) => {
        const { tokenPath } = urlmod.resolvePaths(opts); const token = urlmod.readToken(tokenPath);
        const deviceId = await issueDeviceId(r.port, token, opts);
        log(urlmod.buildUrl(r.port, token, { withToken: true, deviceId })); return { code: 0 };
      });
    }
    if (rest[1]) { log('usage: nexuscrew show [token]'); return { code: 1 }; }
    return smartUp({ ...opts, forceOpen: true, log: opts.lifecycleLog || (() => {}) }).then(() => ({ code: 0 }));
  }
  if (cmd === 'init') {
    const port = flags.port === undefined ? undefined : Number(flags.port);
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      log('usage: nexuscrew init [--dry-run] [--port PORT] [--no-activate]');
      return { code: 1 };
    }
    // --no-activate writes the boot definitions without asking the service
    // manager to load them: the per-UID manager belongs to the logged-in user,
    // not to the HOME being initialized.
    (opts.runInitImpl || runInit)({
      ...opts,
      dryRun: flags['dry-run'] === true,
      port,
      noActivate: flags['no-activate'] === true,
      log,
    });
    return { code: 0 };
  }
  if (cmd === 'boot') {
    const sub = rest[1] || 'on';
    if (sub === 'status') {
      const b = bootState(opts); log(`boot: ${b.enabled ? 'on' : 'off'} · ${b.platform}`); return { code: 0 };
    }
    if (sub === 'off') {
      return bootOff({ ...opts, log }).then((r) => {
        if (r && r.ok === false) return { code: 1 };
        log(`boot: off · ${r.platform}`);
        return { code: 0 };
      });
    }
    if (sub === 'on') {
      return bootOn({ ...opts, log }).then((r) => {
        if (r && r.ok === false) return { code: 1 };
        quickSummary(r, { ...opts, log });
        return { code: r.boot ? 0 : 1 };
      });
    }
    log('usage: nexuscrew boot [on|off|status]'); return { code: 1 };
  }
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
    log(require('../../package.json').version);
    return { code: 0 };
  }
  if (cmd === 'status') {
    return status({ ...opts, log, json: flags.json === true }).then(() => ({ code: 0 }));
  }
  if (cmd === 'nodes' || cmd === 'peers') return dispatchNodes(rest, flags, opts);
  if (cmd === 'vl-pin') return require('./vl-pin.js').run(rest.slice(1), flags, { ...opts, log });
  if (cmd === 'stop') {
    const result = stop({ ...opts, log });
    return { code: result.stopped || ['not running', 'stale pidfile'].includes(result.reason) ? 0 : 1 };
  }
  if (cmd === 'autoupdate') {
    return autoUpdateCommand(rest.slice(1), { ...opts, log });
  }
  if (cmd === 'restart') {
    // Seam come negli altri punti del file (`opts.restartImpl || restart`):
    // serve a poter dichiarare in prova QUALE runtime e' in piedi, perche' il
    // ritentativo si comporta in modo diverso fra gestito e portatile — e senza
    // il seam un test finisce per esercitare il ramo che non intendeva.
    const result = (opts.restartImpl || restart)({ ...opts, log });
    if (!result.restarted) return { code: 1 };
    // IL RIAVVIO ORA VERIFICA DI ESSERE TORNATO SU, e prima no. `restart`
    // dichiarava successo appena `systemctl restart` (o launchctl, o l'avvio
    // portatile) ritornava: quella e' la conferma che il COMANDO e' partito,
    // non che il servizio risponda. Su Termux, il 2026-08-07, ha restituito 0
    // con il servizio morto, e il nodo e' rimasto giu' oltre quattro ore senza
    // che nessuno lo sapesse — da fuori si vedeva solo un KO generico.
    //
    // La verifica esisteva gia' e veniva usata dal percorso di auto-update e
    // dal bootstrap Fleet («serve un restart verificato»); mancava proprio sul
    // comando che una persona digita a mano. Con l'auto-update acceso questo
    // riavvio avviene DA SOLO su ogni nodo, quindi un esito non verificato si
    // moltiplica per la flotta.
    //
    // Il ramo restituisce una PROMESSA e `dispatch` resta sincrona: e' il
    // disegno che il file ha gia' (dispatchNodes fa lo stesso) e il chiamante
    // avvolge in `Promise.resolve`. Cambiare la firma di dispatch avrebbe
    // rotto ottanta test che la chiamano in modo sincrono, per una verifica
    // che riguarda un comando solo.
    const { tokenPath } = urlmod.resolvePaths(opts);
    const port = urlmod.loadPort(opts);
    const token = urlmod.readToken(tokenPath);
    // SENZA TOKEN NON SI PUO' DIRE NIENTE SULLA SALUTE, e soprattutto non si
    // deve dire qualcosa di sbagliato: la sonda fallirebbe per autenticazione e
    // il messaggio incolperebbe la porta o il processo, mandando a cercare dove
    // il problema non e'. Il riavvio e' comunque partito,
    // quindi non e' un fallimento: e' una verifica che non si e' potuta fare, e
    // si dice cosi'.
    if (!token) {
      log('restart: comando eseguito, ma la salute NON e\' verificabile senza token locale.');
      log('  Controlla a mano che il servizio risponda.');
      return { code: 0 };
    }
    const attesa = (sano) => {
      if (sano) {
        log(`restart: servizio verificato su 127.0.0.1:${port}`);
        return { code: 0 };
      }
      // NON E' ANCORA UN FALLIMENTO: si prova a capire PERCHE' e, se e' la
      // causa nota, si rimedia una volta sola.
      //
      // LA CAUSA NOTA. Sul percorso portatile — quello di Termux, dove non c'e'
      // un gestore di servizi che rialzi il processo — `restart` avvia il
      // nuovo processo SUBITO dopo aver fermato il vecchio, senza aspettare che
      // muoia ne' che la porta si liberi. Il nuovo non riesce ad ascoltare,
      // esce, e nessuno se ne accorge: servizio giu', tunnel su (e' un
      // processo SSH separato), nessun auto-recupero. Misurato il 2026-08-07:
      // oltre venti minuti in quello stato.
      //
      // Il percorso dell'AUTO-UPDATE fa gia' la cosa giusta — aspetta che il
      // processo sia morto E che la porta sia libera, fino a sei secondi, e
      // solo allora avvia. Le due strade erano divergenti, e quella che una
      // persona digita a mano era la meno prudente.
      //
      // PRIMA DI DARE LA COLPA A QUALCUNO, si guarda se il servizio risponde
      // affatto. Un 401 significa che E' IN PIEDI e che il token locale non
      // vale: il riavvio e' riuscito, e dichiararlo fallito manderebbe a
      // cercare un processo morto che invece e' vivo.
      return (opts.probeStatusImpl || probeNexusCrewStatus)(port, token, opts).then((stato) => {
        if (stato === 401 || stato === 403) {
          log(`restart: il servizio RISPONDE su 127.0.0.1:${port}, ma il token locale non e' valido.`);
          log('  Il riavvio e\' riuscito; e\' la credenziale a non funzionare.');
          log('  Rigenera il token locale, poi riprova a collegarti.');
          return { code: 1 };
        }
        return continua();
      });
    };
    const continua = () => {
      // SOLO SUL RUNTIME PORTATILE. E' li' che manca un supervisore — ed e'
      // esattamente la ragione per cui il difetto esiste: su Termux nessuno
      // rialza il processo. Dove il servizio e' gestito (systemd, launchd) il
      // supervisore c'e' ed e' suo il compito: avviare noi un processo
      // portatile accanto significherebbe metterne in piedi uno che il gestore
      // non conosce, mentre il gestore puo' rialzare la propria unita' — due
      // processi sulla stessa porta, e il nostro sopravvivrebbe allo stop del
      // servizio. Li' si riferisce e basta.
      //
      // Invariante: il ramo managed non chiama `startPortable`; un fallback
      // locale creerebbe un secondo processo fuori dal controllo del gestore.
      if (result.runtimeOwner === 'managed') {
        log(`restart: il servizio NON risponde su 127.0.0.1:${port} dopo il riavvio.`);
        log('  Il runtime e\' gestito dal servizio di sistema: non avvio un processo accanto.');
        log('  Controlla lo stato e i log dell\'unita\' di sistema.');
        return { code: 1 };
      }
      // UN SOLO RITENTATIVO, e solo a porta libera. Se la porta e' ancora
      // occupata il problema e' un altro (un processo che non muore) e
      // riprovare lo nasconderebbe; se e' libera e il servizio non c'e', il
      // nuovo processo e' uscito e riavviarlo e' esattamente il rimedio.
      // Ripetere all'infinito trasformerebbe un guasto in un ciclo.
      return (opts.portAvailableImpl || portAvailable)(port, '127.0.0.1').then((libera) => {
        if (!libera) {
          log(`restart: il servizio NON risponde su 127.0.0.1:${port} e la porta e' ancora occupata.`);
          log('  Qualcosa tiene la porta senza servire: non riavvio a vuoto.');
          log('  Controlla i log del servizio e i processi rimasti.');
          return { code: 1 };
        }
        log(`restart: nessun servizio su ${port} e porta libera — il processo e' uscito. Riprovo una volta.`);
        (opts.startPortableImpl || startPortable)({ ...opts, spawnImpl: opts.spawnImpl });
        return (opts.waitForRuntimeImpl || waitForNexusCrew)(port, token, {
          ...opts, waitAttempts: opts.waitAttempts === undefined ? 60 : opts.waitAttempts,
          waitDelayMs: opts.waitDelayMs === undefined ? 250 : opts.waitDelayMs,
        }).then((sanoOra) => {
          if (sanoOra) {
            log(`restart: servizio verificato su 127.0.0.1:${port} al secondo tentativo`);
            return { code: 0 };
          }
          log(`restart: il servizio NON risponde su 127.0.0.1:${port} nemmeno dopo un secondo avvio.`);
          log('  Il comando di riavvio e\' partito, il processo non resta su.');
          log('  Controlla i log del servizio; su Termux puo\' servire riavviare il dispositivo.');
          return { code: 1 };
        });
      });
    };
    return (opts.waitForRuntimeImpl || waitForNexusCrew)(port, token, {
      ...opts, waitAttempts: opts.waitAttempts === undefined ? 60 : opts.waitAttempts,
      waitDelayMs: opts.waitDelayMs === undefined ? 250 : opts.waitDelayMs,
    }).then(attesa);
  }
  // Internal runtime commands used by service managers, MCP clients and the
  // boot integration. They are not configuration surfaces: the help lists
  // them under their own heading, apart from the public commands.
  if (cmd === 'serve') {
    // One monotonic clock for the whole CLI run, default included, forwarded
    // to BOTH the coordinator and the server: the shutdown deadline is born
    // and verified in the same domain. The process owner is minted here and
    // only here: never by createServer, by serve(opts) or by the coordinator
    // factory default, and a coordinator injected without an owner is never
    // elevated automatically.
    const nowMono = typeof opts.nowMono === 'function' ? opts.nowMono : (() => performance.now());
    const processOwner = opts.shutdownCoordinator ? null : vlNodeCleanupHook.createProcessOwner();
    const coordinator = opts.shutdownCoordinator || createServeShutdownCoordinator({
      budgetMs: opts.shutdownBudgetMs,
      nowMono,
      setTimer: opts.setTimer,
      clearTimer: opts.clearTimer,
      writeLine: opts.writeShutdownLine,
      exitImpl: opts.exitImpl,
      proc: opts.proc || process,
      processOwner,
    });
    const adapter = installServeSignalAdapter(coordinator, {
      proc: opts.proc || process,
      exitOnSignal: opts.exitOnSignal !== false,
    });
    try {
      const served = serve({
        ...opts,
        nowMono,
        pidfile: flags.pidfile,
        serverStart: opts.serverStart,
        shutdownCoordinator: coordinator,
      });
      return {
        code: 0,
        keepAlive: true,
        controller: coordinator,
        disposeSignals: adapter.dispose,
        server: served && served.server,
      };
    } catch (err) {
      coordinator.registerStartupFailure(err);
      void coordinator.shutdown({ reason: 'startup-error', exitOnFinish: opts.exitOnSignal !== false })
        .finally(() => {
          adapter.dispose();
        });
      throw err;
    }
  }
  if (cmd === 'identity') {
    const sub = rest[1];
    if (sub !== 'provision') {
      log('usage: nexuscrew identity provision [--force] [--no-write-config] [--dir <path>]');
      return { code: sub === undefined ? 0 : 1 };
    }
    const provision = require('../fleet/identity-provision.js').provisionIdentityAuthority;
    const home = opts.home || require('node:os').homedir();
    const result = provision({
      home,
      dir: flags.dir,
      force: flags.force === true,
      writeConfig: flags['no-write-config'] !== true,
    });
    if (!result.ok) {
      log(`identity provision: ${result.message}`);
      log(`  existing credential files:`);
      for (const filePath of result.existing) log(`    ${filePath}`);
      return { code: 1 };
    }
    log(`identity provision: credentials written under ${result.dir} (0600, dir 0700)`);
    log('identity provision: fleet.identity.mode = "authority"');
    if (result.configUpdated) {
      log(`identity provision: config updated (${result.mode})`);
    } else {
      log('identity provision: config NOT written (--no-write-config). Apply manually:');
      log('  fleet.identity.mode = "authority"');
      log(`  keep both credential files in place under ${result.dir}`);
    }
    log('identity provision: restart the NexusCrew service to activate authority mode');
    return { code: 0 };
  }
  if (cmd === 'doctor') {
    if (flags.peers === true) return dispatchNodes(['nodes', 'doctor'], flags, opts);
    const r = doctor({ ...opts, log });
    return { code: r.code };
  }
  if (cmd === 'mcp') {
    // Server MCP stdio (bridge cella→operatore): stdout e' il canale JSON-RPC, quindi
    // NESSUN log qui. keepAlive: resta vivo finche' il client tiene aperto stdin.
    // Il provider produttivo esiste soltanto se la cella ha un canale identity
    // authority persistito: senza canale il bridge resta sul percorso embedded
    // legacy, senza mai trasformare una dichiarazione in identita verificata.
    const startMcpImpl = opts.startMcpImpl || require('../mcp/server.js').startMcp;
    const cfg = opts.config || require('../config.js').loadConfig();
    const provider = opts.identityContextProvider !== undefined
      ? opts.identityContextProvider
      : require('../mcp/identity-provider.js')
        .createMcpIdentityProvider({ config: cfg, env: process.env });
    startMcpImpl(provider
      ? { ...opts, config: cfg, identityContextProvider: provider }
      : { ...opts, config: cfg });
    return { code: 0, keepAlive: true };
  }
  if (cmd === 'fleet-boot') {
    return dispatchFleetBoot({ ...opts, log });
  }
  if (cmd === 'fleet-doctor') {
    const sub = rest[1];
    if (flags.help === true || flags.h === true || sub === undefined) {
      log('usage: nexuscrew fleet-doctor legacy-launches [--dry-run|--quarantine]');
      return { code: 0 };
    }
    if (sub !== 'legacy-launches') {
      log('usage: nexuscrew fleet-doctor legacy-launches [--dry-run|--quarantine]');
      return { code: 1 };
    }
    if (flags.quarantine === true && flags['dry-run'] === true) {
      log('fleet-doctor: --quarantine e --dry-run sono alternativi (default: --dry-run)');
      return { code: 1 };
    }
    const doctor = opts.fleetDoctor || require('../fleet/fleet-doctor-legacy-launches.js');
    const cfg = opts.config || require('../config.js').loadConfig();
    const { filesRootDi } = require('../fleet/managed.js');
    const root = filesRootDi(cfg);
    if (!root) {
      log('fleet-doctor: filesRoot non risolvibile dalla configurazione');
      return { code: 1 };
    }
    const doctorOpts = { ...opts, config: cfg, log };
    if (flags.quarantine !== true) {
      return dispatchFleetDoctorDryRun(doctor, root, doctorOpts);
    }
    return dispatchFleetDoctorQuarantine(doctor, root, doctorOpts);
  }
  log(`"${cmd}" is not a public CLI command. Open the PWA with: nexuscrew show\n\n${HELP}`);
  return { code: 1 };
}

module.exports = {
  dispatch, dispatchNodes, serve, start, stop, status, parseFlags, CLI_VALUE_FLAGS, HELP, NODES_HELP,
  smartUp, url, tokenRotate, logs, doctor, update, restart,
  serviceDefinitionNeedsRefresh,
  fleetServiceDefinitionNeedsRefresh,
  serviceMigrationPending,
  stabilizeTermuxWorkingDirectory,
  repairTermuxBootDefinitions,
  portAvailable, findAvailablePort, probeNexusCrew, waitForNexusCrew, openPwa, startPortable, wizardComplete,
  servicePinsLegacyPort,
  isServiceRunning, readRoles,
  bootState, bootOn, bootOff, quickSummary,
  stopManagedTunnels,
  fermaTunnelPrimaDiRiavviare,
  stopPortableRuntime,
  managedRuntimeState, portableRuntimeState, resolveRuntimeOwner,
  runFleetBoot, dispatchFleetBoot,
};

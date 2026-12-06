'use strict';
// Service/portable runtime ownership and start/stop lifecycle. Extracted from
// commands.js (Phase 3 modularization) without behavior change: identical opts
// seams, return objects, log text, platform branches, tmux-survival fail-closed
// logic, tunnel cleanup and pidfile handling. No public CLI surface changes.
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { detectPlatform, nodeBin, repoRoot, uid } = require('./platform.js');
const { installPath: serviceInstallPath, ensureLinuxTmuxSurvival } = require('./service.js');
const pidf = require('./pidfile.js');
const urlmod = require('./url.js');
const nodesStore = require('../nodes/store.js');
const nodesTunnel = require('../nodes/tunnel.js');

// start per-platform. execImpl/spawnImpl per test.
function start(opts = {}) {
  const platform = opts.platform || detectPlatform();
  const execImpl = opts.execImpl || execFileSync;
  const spawnImpl = opts.spawnImpl || spawn;
  const log = opts.log || console.log;

  if (platform === 'linux' || platform === 'mac') {
    const scope = managedHomeScope({ ...opts, platform });
    if (!scope.managed) {
      const reason = scope.reason === 'isolated-home'
        ? `HOME isolata (${scope.home} != ${scope.accountHome}) — rifiuto di avviare l'unita' di sistema; per questa HOME usa \`nexuscrew serve\` (oppure \`nexuscrew serve --pidfile\`)`
        : `HOME di sistema non verificabile (${scope.reason}) — rifiuto di avviare l'unita' di sistema per sicurezza; usa \`nexuscrew serve\` per un avvio portatile`;
      log(`start: ${reason}`);
      return {
        platform,
        started: false,
        reason,
        managedIsolated: true,
        managedIsolationReason: scope.reason,
      };
    }
  }

  if (platform === 'linux') {
    execImpl('systemctl', ['--user', 'start', 'nexuscrew'], { stdio: 'ignore' });
    log('start: systemctl --user start nexuscrew');
    return { platform, started: true };
  }
  if (platform === 'mac') {
    const domain = `gui/${opts.uid || uid()}`;
    const label = `${domain}/com.mmmbuto.nexuscrew`;
    try {
      execImpl('launchctl', ['kickstart', '-k', label], { stdio: 'ignore' });
    } catch (_) {
      try {
        const home = opts.home || require('node:os').homedir();
        const plist = opts.installPath || serviceInstallPath('mac', home);
        execImpl('launchctl', ['bootstrap', domain, plist], { stdio: 'ignore' });
        execImpl('launchctl', ['kickstart', '-k', label], { stdio: 'ignore' });
      } catch (e) {
        const reason = String(e.message || e);
        log(`start: launchctl fallito: ${reason}`);
        return { platform, started: false, reason };
      }
    }
    log(`start: launchctl kickstart ${label}`);
    return { platform, started: true };
  }
  if (platform === 'termux') {
    const home = opts.home || require('node:os').homedir();
    // already-running?
    const pidPath = pidf.defaultPidfilePath(opts.home);
    // Observation only: the service entry takes its liveness guard and judges
    // the record itself. Nothing is cleaned here, and a record that cannot be
    // attested does not stop the launch (the entry refuses it by name).
    const ins = pidf.inspectPidfile(pidPath, opts.pidImpl || {});
    if (ins.state === 'alive') {
      log(`already running (pid ${ins.meta.pid}) — pidfile ${pidPath}`);
      return { platform, started: false, reason: 'already running' };
    }
    const repoBin = path.join(repoRoot(), 'bin', 'nexuscrew.js');
    const logPath = path.join(home, '.nexuscrew', 'nexuscrew.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const logFd = fs.openSync(logPath, 'a');
    const resolved = urlmod.resolvePaths(opts);
    const childEnv = {
      ...process.env,
      HOME: home,
      NEXUSCREW_CONFIG_FILE: resolved.configPath,
      NEXUSCREW_TOKEN_FILE: resolved.tokenPath,
    };
    // config.json is authoritative after automatic port fallback.
    delete childEnv.NEXUSCREW_PORT;
    let child;
    try {
      child = spawnImpl(nodeBin(), [repoBin, 'serve', '--pidfile'], {
        detached: true, stdio: ['ignore', logFd, logFd], env: childEnv,
      });
    } finally { try { fs.closeSync(logFd); } catch (_) {} }
    if (child && typeof child.unref === 'function') child.unref();
    log(`start: nohup ${nodeBin()} ${repoBin} serve --pidfile (>> ${logPath})`);
    return { platform, started: true, pid: child && child.pid };
  }
  throw new Error(`start: platform ${platform} non supportata`);
}

function stopManagedTunnels(opts = {}) {
  const home = opts.home || require('node:os').homedir();
  const { configDir } = urlmod.resolvePaths(opts);
  const nodesPath = opts.nodesPath || path.join(configDir, 'nodes.json');
  const st = nodesStore.loadStore(nodesPath);
  const stopped = [];
  for (const node of (st && st.nodes) || []) {
    if (node.direction === 'inbound') continue;
    try { nodesTunnel.stopTunnel({ home, name: node.name }); stopped.push(node.name); } catch (_) {}
  }
  if (st && st.rendezvous) {
    try { nodesTunnel.stopTunnel({ home, name: nodesTunnel.REVERSE_NAME }); stopped.push(nodesTunnel.REVERSE_NAME); } catch (_) {}
  }
  // Also recover supervisors whose node was already removed by an older or
  // interrupted runtime. The pidfile verifier prevents broad process kills.
  const recovered = nodesTunnel.reconcileTunnelSupervisors({ home, configuredNames: [] });
  for (const name of [...recovered.stopped, ...recovered.cleaned]) {
    if (!stopped.includes(name)) stopped.push(name);
  }
  return stopped;
}

// IL PASSO «I TUNNEL SI FERMANO PRIMA», una volta sola. Ogni percorso di
// riavvio — commands.restart (sincrona, mano), stop() e il ramo portatile
// dell'aggiornamento automatico — attraversa QUESTO ingresso: è il posto
// unico dove un domani si aggiunge un passo al riavvio, invece di scriverlo
// in una copia e dimenticarlo nell'altra (la divergenza trovata tre volte,
// una per guasto).
//
// Non lancia MAI: il passo è intrinsecamente best-effort (un tunnel che non
// si ferma non deve lasciare il riavvio a metà in modo diverso a seconda del
// chiamante) — ma non tace: l'esito torna a chi chiama, e la POLICY (abort
// fail-closed per il riavvio gestito, proseguire per l'aggiornamento il cui
// compito principale è aggiornare) resta a chi la possiede.
function fermaTunnelPrimaDiRiavviare(opts = {}) {
  const log = opts.log || (() => {});
  try {
    const stopped = (opts.stopTunnelsImpl || stopManagedTunnels)(opts);
    return { stopped, error: null };
  } catch (e) {
    const reason = String(e && e.message ? e.message : e);
    // Tacerlo lo renderebbe irrintracciabile la prossima volta.
    log(`stop tunnel non riuscito — ${reason}`);
    return { stopped: [], error: reason };
  }
}

function refusePairedPortRelocation(opts, from, to) {
  if (Number(from) === Number(to)) return;
  const { configDir } = urlmod.resolvePaths(opts);
  const nodesPath = opts.nodesPath || path.join(configDir, 'nodes.json');
  if (nodesStore.hasPairedPeers(nodesStore.loadStore(nodesPath))) {
    throw new Error(`port ${from} is busy and paired peers exist; refusing automatic move to ${to}. Free the configured port or reconnect peers intentionally.`);
  }
}

// Normalize an absolute path canonically, failing closed on relative paths,
// empty/NUL strings, dangling symlinks, or unreadable path components.
function canonicalAbsolutePath(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0')) return null;
  if (!path.isAbsolute(raw)) return null;
  try {
    return fs.realpathSync(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      try {
        if (fs.lstatSync(raw).isSymbolicLink()) return null;
      } catch (_) {}
      return path.resolve(raw);
    }
    return null;
  }
}

function resolveEffectiveHome(opts = {}) {
  if (opts.home !== undefined) return opts.home;
  const env = opts.env || process.env;
  if (env && Object.prototype.hasOwnProperty.call(env, 'HOME') && env.HOME !== undefined) {
    return env.HOME;
  }
  try {
    return typeof opts.homedirImpl === 'function' ? opts.homedirImpl() : os.homedir();
  } catch (_) {
    return null;
  }
}

function resolveAccountHome(opts = {}) {
  if (opts.accountHome !== undefined) return opts.accountHome;
  try {
    const info = typeof opts.userInfoImpl === 'function' ? opts.userInfoImpl() : os.userInfo();
    return info && typeof info.homedir === 'string' ? info.homedir : null;
  } catch (_) {
    return null;
  }
}

// Fail-closed ownership check for per-UID user service managers (`systemd --user`
// on Linux, `launchd gui/<uid>` on macOS). Those managers belong to the account's
// login home (`os.userInfo().homedir`), not to an arbitrary `HOME` override. If
// the caller's effective HOME cannot be proven identical to the account home,
// managed service probing and stop actions are skipped completely.
function managedHomeScope(opts = {}) {
  const platform = opts.platform || detectPlatform();
  if (platform !== 'linux' && platform !== 'mac') {
    return { managed: false, isolated: false, reason: 'portable-only', home: null, accountHome: null };
  }
  const rawHome = resolveEffectiveHome(opts);
  const rawAccount = resolveAccountHome(opts);
  const canonHome = canonicalAbsolutePath(rawHome);
  if (canonHome === null) {
    return {
      managed: false,
      isolated: true,
      reason: 'home-unverifiable',
      home: typeof rawHome === 'string' ? rawHome : null,
      accountHome: canonicalAbsolutePath(rawAccount),
    };
  }
  const canonAccount = canonicalAbsolutePath(rawAccount);
  if (canonAccount === null) {
    return {
      managed: false,
      isolated: true,
      reason: 'account-home-unverifiable',
      home: canonHome,
      accountHome: null,
    };
  }
  if (canonHome !== canonAccount) {
    return {
      managed: false,
      isolated: true,
      reason: 'isolated-home',
      home: canonHome,
      accountHome: canonAccount,
    };
  }
  return {
    managed: true,
    isolated: false,
    reason: null,
    home: canonHome,
    accountHome: canonAccount,
  };
}

function formatManagedIsolationNotice(before, action = 'stop') {
  if (!before || !before.managedIsolated) return null;
  if (before.managedIsolationReason === 'isolated-home') {
    return `${action}: HOME isolata (${before.managedHome} != ${before.managedAccountHome}) — unita' di sistema ignorata, opero solo sul runtime di questa HOME`;
  }
  return `${action}: HOME di sistema non verificabile (${before.managedIsolationReason}) — unita' di sistema ignorata per sicurezza, opero solo sul runtime di questa HOME`;
}

// Runtime ownership is independent from boot persistence.  With boot disabled,
// smartUp intentionally launches `serve --pidfile` on Linux/macOS too; lifecycle
// commands must therefore inspect both the service manager and that portable
// pidfile instead of assuming the platform selects exactly one owner.
function managedRuntimeState(opts = {}) {
  const platform = opts.platform || detectPlatform();
  if (platform !== 'linux' && platform !== 'mac') {
    return { supported: false, running: false, service: 'portable-only' };
  }
  const scope = managedHomeScope({ ...opts, platform });
  if (!scope.managed) {
    return {
      supported: false,
      running: false,
      service: scope.reason === 'isolated-home' ? 'isolated-home' : 'unverifiable-home',
      isolated: true,
      isolationReason: scope.reason,
      home: scope.home,
      accountHome: scope.accountHome,
    };
  }
  const execImpl = opts.execImpl || execFileSync;
  if (platform === 'linux') {
    try {
      const service = String(execImpl('systemctl', ['--user', 'is-active', 'nexuscrew'], { encoding: 'utf8' }) || '').trim();
      return { supported: true, running: service === 'active', service: service || 'inactive' };
    } catch (_) { return { supported: true, running: false, service: 'inactive' }; }
  }
  const service = `gui/${opts.uid || uid()}/com.mmmbuto.nexuscrew`;
  try {
    execImpl('launchctl', ['print', service], { stdio: 'ignore' });
    return { supported: true, running: true, service };
  } catch (_) { return { supported: true, running: false, service }; }
}

function portableRuntimeState(opts = {}) {
  const home = opts.home || require('node:os').homedir();
  const pidPath = pidf.defaultPidfilePath(home);
  // A state read never removes the record and never turns "cannot attest"
  // into "stopped": a replacement must not start under an unknown owner.
  // Same judgement on every platform: only positive proof of death is death.
  const ins = pidf.inspectPidfile(pidPath, opts.pidImpl || {});
  if (ins.state === 'absent') return { running: false, pidPath, reason: 'no pidfile' };
  if (ins.state === 'stale') return { running: false, pidPath, reason: 'stale pidfile' };
  if (ins.state === 'alive') return { running: true, pidPath, pid: ins.meta.pid, meta: ins.meta };
  return {
    running: true, pidPath, unverifiable: true, reason: `unverifiable pidfile (${ins.reason})`,
    ...(ins.meta ? { pid: ins.meta.pid, meta: ins.meta } : {}),
  };
}

function resolveRuntimeOwner(opts = {}) {
  const platform = opts.platform || detectPlatform();
  const managed = managedRuntimeState({ ...opts, platform });
  const portable = portableRuntimeState(opts);
  let owner = 'stopped';
  if (managed.running && portable.running) owner = 'conflict';
  else if (managed.running) owner = 'managed';
  else if (portable.running) owner = 'portable';
  return {
    platform, owner,
    managedRunning: managed.running,
    portableRunning: portable.running,
    service: managed.service,
    portablePid: portable.pid,
    pidPath: portable.pidPath,
    stalePidfile: portable.reason === 'stale pidfile',
    portableReason: portable.reason,
    ...(managed.isolated ? {
      managedIsolated: true,
      managedIsolationReason: managed.isolationReason,
      managedHome: managed.home,
      managedAccountHome: managed.accountHome,
    } : {}),
  };
}

function waitForPidExit(pid, timeoutMs = 2000, opts = {}) {
  const deadline = Date.now() + timeoutMs;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const hasAttestation = typeof opts.expectedProcessStart === 'string' && opts.expectedProcessStart.length > 0;
  const exited = () => {
    if (hasAttestation) {
      const verdict = pidf.evaluatePidExitProof(pid, {
        expectedProcessStart: opts.expectedProcessStart,
        expectedBootId: opts.expectedBootId || null,
        killImpl: opts.killImpl,
        bootIdImpl: opts.bootIdImpl,
        readProcessStartImpl: opts.readProcessStartImpl,
        readProcStatImpl: opts.readProcStatImpl,
      });
      return verdict.exited === true;
    }
    if (!pidf.pidExists(pid)) return true;
    // A test-owned child can remain as a zombie until this synchronous caller
    // returns to the event loop. It no longer owns sockets and is exited for
    // lifecycle purposes.
    const proc = pidf.readProcStat(pid, opts.readProcStatImpl);
    return Boolean(proc && (proc.state === 'Z' || proc.state === 'X'));
  };
  while (!exited() && Date.now() < deadline) Atomics.wait(sleeper, 0, 0, 25);
  return exited();
}

function stopPortableRuntime(opts = {}) {
  const home = opts.home || require('node:os').homedir();
  const log = opts.log || console.log;
  const pidPath = pidf.defaultPidfilePath(home);
  const pidImpl = opts.pidImpl || {};
  const preKill = pidf.inspectPidfile(pidPath, pidImpl);
  const expectedIdentity = preKill && preKill.meta
    ? {
        pid: preKill.meta.pid,
        processStart: typeof preKill.meta.processStart === 'string' ? preKill.meta.processStart : null,
        bootId: typeof preKill.meta.bootId === 'string' ? preKill.meta.bootId : null,
        generationId: typeof preKill.meta.generationId === 'string' ? preKill.meta.generationId : null,
        serviceRunId: typeof preKill.meta.serviceRunId === 'string' ? preKill.meta.serviceRunId : null,
      }
    : null;
  // On the portable platform the record is kept until the process is proven
  // gone: its owner removes it in its own cleanup, and the guard lets the next
  // start recognise a record left by a crash.
  const tieni = (opts.platform || detectPlatform()) === 'termux';
  const result = pidf.killPidfile(pidPath, 'SIGTERM', {
    ...pidImpl,
    ...(tieni ? { keepPidfile: true } : {}),
    ...(expectedIdentity ? { expectedIdentity } : {}),
  });
  // killPidfile puo' fermarsi su un'identita' non completamente verificata
  // (unverifiedBirth: 'unsupported' | 'ambiguous-compat') e tornare comunque
  // killed:true — il valore di ritorno da solo non basta: runner.js guarda
  // solo `.killed` quando e' true e ignora il resto, quindi senza questa riga
  // nessun operatore vedrebbe MAI che uno stop e' passato per il ramo
  // permissivo. Qui, non nel chiamante: e' l'unico posto attraversato sia dal
  // percorso manuale (commands.js stop/restart) sia dall'update automatico.
  if (result.killed && result.unverifiedBirth) {
    log(`stop portatile: pid ${result.pid} fermato con identita' NON completamente verificata (${result.unverifiedBirth}) — confermata solo per cmd, non per nascita`);
  }
  const waitProcessStart = result && typeof result.processStart === 'string'
    ? result.processStart
    : null;
  const waitBootId = result && typeof result.bootId === 'string'
    ? result.bootId
    : null;
  if (result.killed && !waitForPidExit(result.pid, opts.stopWaitMs || 2000, {
    ...pidImpl,
    expectedProcessStart: waitProcessStart,
    expectedBootId: waitBootId,
  })) {
    return { ...result, killed: false, reason: `pid ${result.pid} did not exit after SIGTERM` };
  }
  return result;
}

function stop(opts = {}) {
  const platform = opts.platform || detectPlatform();
  const execImpl = opts.execImpl || execFileSync;
  const log = opts.log || console.log;
  if (!['linux', 'mac', 'termux'].includes(platform)) throw new Error(`stop: platform ${platform} non supportata`);

  const before = resolveRuntimeOwner({ ...opts, platform, execImpl });
  const stoppedOwners = [];
  const errors = [];
  const isolationNotice = formatManagedIsolationNotice(before, 'stop');
  if (isolationNotice) log(isolationNotice);
  const isolationMeta = before.managedIsolated
    ? { managedIsolated: true, managedIsolationReason: before.managedIsolationReason }
    : {};

  // The shared tmux server can live in the NexusCrew systemd cgroup.  If the
  // effective KillMode cannot be proven safe, stop must not mutate *any*
  // runtime owner or detached tunnel: callers can then fix the unit and retry
  // without ending up in a partially stopped state.
  if (before.managedRunning && platform === 'linux') {
    try {
      (opts.ensureTmuxSurvivalImpl || ensureLinuxTmuxSurvival)({ ...opts, home: opts.home, execImpl });
    } catch (error) {
      const reason = String(error.message || error);
      log(`stop: annullato — protezione tmux non verificata: ${reason}`);
      return { platform, owner: before.owner, stopped: false, stoppedOwners, reason };
    }
  }

  if (before.managedRunning) {
    try {
      if (platform === 'linux') {
        execImpl('systemctl', ['--user', 'stop', 'nexuscrew'], { stdio: 'ignore' });
        log('stop: systemctl --user stop nexuscrew');
      } else {
        const label = `gui/${opts.uid || uid()}/com.mmmbuto.nexuscrew`;
        // bootout unloads KeepAlive, so a voluntary stop stays stopped.
        execImpl('launchctl', ['bootout', label], { stdio: 'ignore' });
        log(`stop: launchctl bootout ${label}`);
      }
      stoppedOwners.push('managed');
    } catch (error) { errors.push(String(error.message || error)); }
  }

  if (before.portableRunning) {
    const portable = (opts.stopPortableImpl || stopPortableRuntime)(opts);
    if (portable.killed) {
      stoppedOwners.push('portable');
      log(`stop: killed portable pid ${portable.pid}`);
    } else errors.push(portable.reason || 'portable stop failed');
  }

  // Detached tunnel supervisors are outside both server owners. A real stop
  // closes them once; the next start restores only autostart:true links.
  // Attraverso lo STESSO ingresso del riavvio (fermaTunnelPrimaDiRiavviare):
  // prima un fallimento qui sfuggiva come eccezione non gestita al chiamante
  // sincrono; ora è esito del stop, come ogni altro errore qui sopra.
  const tunnels = fermaTunnelPrimaDiRiavviare(opts);
  if (tunnels.error) errors.push(`stop tunnel: ${tunnels.error}`);
  if (platform === 'termux') {
    try { execImpl('termux-wake-lock-release', [], { stdio: 'ignore' }); } catch (_) {}
  }

  if (errors.length) {
    const reason = errors.join('; ');
    log(`stop: incompleto — ${reason}`);
    return { platform, owner: before.owner, stopped: false, stoppedOwners, reason, ...isolationMeta };
  }
  const alreadyStopped = before.owner === 'stopped';
  if (alreadyStopped) log(`stop: ${before.portableReason || 'already stopped'}`);
  return {
    platform, owner: before.owner, stopped: true, stoppedOwners, alreadyStopped,
    reason: alreadyStopped ? (before.portableReason || 'already stopped') : undefined,
    ...isolationMeta,
  };
}

// running-check per-platform (no log) — riusato da smart-up / token rotate / update.
function isServiceRunning(opts = {}) {
  return resolveRuntimeOwner(opts).owner !== 'stopped';
}

function bootState(opts = {}) {
  const platform = opts.platform || detectPlatform();
  const execImpl = opts.execImpl || execFileSync;
  const home = opts.home || require('node:os').homedir();
  if (platform === 'linux') {
    try { return { platform, enabled: execImpl('systemctl', ['--user', 'is-enabled', 'nexuscrew'], { encoding: 'utf8' }).trim() === 'enabled' }; }
    catch (_) { return { platform, enabled: false }; }
  }
  try { return { platform, enabled: fs.lstatSync(serviceInstallPath(platform, home)).isFile() }; }
  catch (_) { return { platform, enabled: false }; }
}

function unlinkRegular(target) {
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`refusing unsafe boot target: ${target}`);
    fs.unlinkSync(target); return true;
  } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

module.exports = {
  start,
  stopManagedTunnels,
  fermaTunnelPrimaDiRiavviare,
  refusePairedPortRelocation,
  managedHomeScope,
  managedRuntimeState,
  portableRuntimeState,
  resolveRuntimeOwner,
  waitForPidExit,
  stopPortableRuntime,
  stop,
  isServiceRunning,
  bootState,
  unlinkRegular,
};

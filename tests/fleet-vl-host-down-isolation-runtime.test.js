'use strict';
// Il RUNTIME calcola l'isolamento
// dell'host VL del lancio: probe dello stato sul binario pinnato, osservazione
// KERNEL del peer dichiarato, confronto con la tuple registrata nel contesto v2
// al primo sguardo, giudizio ternario (isolato / nel-gruppo / ignoto) passato a
// fermaHost. Questi test provano il cammino del runtime, NON il modulo con un
// parametro `isolato` costante: fermaHost qui è quello VERO e lo spawn pure.
//
// Fixture: fake tmux a stato vero (control-channel), fake `vl` che risponde per
// un processo host VERO (helper detached: pid==pgid==sid, osservabile in /proc),
// HOME isolata in /tmp. Nessun tmux/vl/cella veri, nessun ~/.nexuscrew reale.
// Il fake `vl` non consulta la --server-root: dichiara l'host del file hostpid,
// così il test governa la vitalità dell'host con processi reali.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { atomicWrite } = require('../lib/fleet/definitions.js');
const { createBuiltinFleet } = require('../lib/fleet/builtin.js');
const { vlCellBaseDir } = require('../lib/fleet/managed.js');
const launchTarget = require('../lib/fleet/launch-target.js');

const SESSIONE = 'cloud-CellaIso';
const OWNER = 'a'.repeat(32);
const dormi = (ms) => new Promise((r) => setTimeout(r, ms));

// Un host VERO: leader del proprio gruppo e della propria sessione
// (spawn detached => setsid), vive finché il test non lo ferma. E' il peer
// che il runtime deve osservare in /proc.
function avviaHostHelper() {
  const figlio = spawn(process.execPath, ['-e',
    'process.on("SIGTERM", () => process.exit(0)); process.on("SIGINT", () => process.exit(0)); setInterval(() => {}, 1 << 30);'],
  { detached: true, stdio: 'ignore' });
  figlio.unref();
  return figlio;
}

const vivo = (p) => {
  try { process.kill(p, 0); return true; } catch (_) { return false; }
};

const attendiVivo = async (figlio) => {
  for (let i = 0; i < 100; i += 1) {
    if (vivo(figlio.pid)) return;
    await dormi(20);
  }
  throw new Error('helper host non partito');
};

function mondo(t, extraCfg = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-host-isolation-'));
  const home = path.join(root, 'home');
  // Explicit home mode: keep the fixture umask-independent (the product
  // rejects group-writable ancestors of the vl root / broker runtime dir).
  fs.mkdirSync(home, { recursive: true, mode: 0o755 });
  fs.chmodSync(home, 0o755);
  const cwd = path.join(home, 'CellaIso');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  const hostpid = path.join(root, 'hostpid');
  fs.writeFileSync(hostpid, '0\n');
  const modef = path.join(root, 'stopmode');
  const nopidf = path.join(root, 'live-no-pid');
  const notinusef = path.join(root, 'live-not-in-use');
  const vllog = path.join(root, 'vl.log');
  fs.writeFileSync(vllog, '');
  const selectorCapf = path.join(root, 'selector-cap');
  const reqProff = path.join(root, 'require-profile');
  const statusProfLog = path.join(root, 'status-prof.log');
  fs.writeFileSync(statusProfLog, '');
  const muori = path.join(root, 'muori');
  const vlBin = path.join(home, '.local', 'bin', 'vl');
  fs.writeFileSync(vlBin, `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const LOG = ${JSON.stringify(vllog)};
const HOSTPID = ${JSON.stringify(hostpid)};
const MODE = ${JSON.stringify(modef)};
const NOPID = ${JSON.stringify(nopidf)};
const NOTINUSE = ${JSON.stringify(notinusef)};
const SELECTOR_CAP = ${JSON.stringify(selectorCapf)};
const REQPROF = ${JSON.stringify(reqProff)};
const STATUSPROFLOG = ${JSON.stringify(statusProfLog)};
const nota = (c) => fs.appendFileSync(LOG, c + '\\n');
const leggiPid = () => { try { return Number(fs.readFileSync(HOSTPID, 'utf8').trim()) || 0; } catch (_) { return 0; } };
const esiste = (p) => { try { process.kill(p, 0); return true; } catch (_) { return false; } };
const attesa = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// La tuple kernel del peer, letta da /proc col parsing di osservaPeerKernel:
// la tuple dichiarata in peer_identity coincide con quella che il runtime
// osservera' al down (identita' registrata all'up = identita' osservata).
const identitaKernel = (p) => {
  let stat;
  try { stat = fs.readFileSync('/proc/' + p + '/stat', 'utf8'); } catch (_) { return null; }
  const fine = stat.lastIndexOf(')');
  if (fine < 0) return null;
  const campi = stat.slice(fine + 2).trim().split(/\\s+/);
  let uid = null;
  try {
    const riga = fs.readFileSync('/proc/' + p + '/status', 'utf8')
      .split('\\n').find((r) => r.startsWith('Uid:'));
    uid = Number(riga.trim().split(/\\s+/)[2]);
  } catch (_) { return null; }
  let ino = null;
  try { ino = fs.statSync('/proc/' + p + '/ns/pid').ino; } catch (_) { return null; }
  let boot = null;
  try { boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch (_) { return null; }
  return { schema_version: 1, state: 'verified', pid: p, uid,
    starttime: Number(campi[19]), boot_id: boot, pidns: ino,
    pgid: Number(campi[2]), sid: Number(campi[3]) };
};
const argv = process.argv.slice(2);
if (argv[0] === '--version') { process.stdout.write('vl 0.4.0\\n'); process.exit(0); }
if (argv[0] === 'status') {
  if (!fs.existsSync(SELECTOR_CAP)) process.exit(1);
  process.stdout.write(JSON.stringify({ version: 'vl 0.4.0', capabilities: { model_selector: 'profile' } }) + '\\n');
  process.exit(0);
}
if (argv[0] === 'models' && argv[1] === '--json') {
  process.stdout.write(JSON.stringify({
    schema_version: 1, inventory: 'config',
    active: { profile: 'work', source: 'config_default' }, active_error: null,
    preset_names_resolvable: true, excluded: { not_assembled: 0, invalid_identifier: 0 },
    profiles: [
      { id: 'work', provider: 'openai-compat', model: 'm-work', context_window: 1000,
        max_output_tokens: 100, supported_efforts: [], source: 'config', key: 'not_needed', auth_surface: null },
      { id: 'other', provider: 'openai-compat', model: 'm-other', context_window: 1000,
        max_output_tokens: 100, supported_efforts: [], source: 'config', key: 'not_needed', auth_surface: null },
    ],
  }) + '\\n');
  process.exit(0);
}
if (argv[0] === 'host' && argv[1] === 'status') {
  nota('status');
  const p = leggiPid();
  const iRoot = argv.lastIndexOf('--server-root');
  const radice = iRoot >= 0 ? String(argv[iRoot + 1] || '') : '';
  const iProf = argv.lastIndexOf('--profile');
  const profArg = iProf >= 0 ? String(argv[iProf + 1] || '') : '';
  fs.appendFileSync(STATUSPROFLOG, (radice.indexOf('nc-vl-cap-') !== -1 ? 'cap:' : 'live:') + profArg + '\\n');
  // Schema REALE di \`vl host status --json\` (VL 0.4; catturato dall'E2E2:
  // schema_version, state, declared_pid, pid_number_in_use, since, server_root,
  // explicit_root, profile, profile_source, residual_lock, error). NON esiste
  // un campo \`pid\`: chi ne legge uno legge uno schema inventato.
  // Il binario qua' dentro e' QUALIFICATO peer/stop: le tre capacita' e il
  // support dell'osservazione sono fatti del binario, presenti in ogni stato
  // (contratto SESSION_LIFECYCLE): senza queste l'up e' rifiutato in preflight.
  const comune = {
    schema_version: 1, explicit_root: true, profile: 'e2emock',
    profile_source: 'config', residual_lock: null, error: null, server_root: radice,
    capabilities: ['host_stop_v1', 'host_peer_identity_v1', 'host_stop_expected_v1'],
    peer_identity_support: 'supported',
  };
  if (radice.indexOf('nc-vl-cap-') !== -1) {
    process.stdout.write(JSON.stringify({ ...comune, state: 'none', declared_pid: null,
      pid_number_in_use: null, since: null }) + '\\n');
    process.exit(0);
  }
  if (p > 0 && esiste(p)) {
    const attesoProf = fs.existsSync(REQPROF) ? fs.readFileSync(REQPROF, 'utf8').trim() : '';
    const peerId = (!attesoProf || profArg === attesoProf)
      ? identitaKernel(p)
      : { schema_version: 1, state: 'unverified' };
    process.stdout.write(JSON.stringify({ ...comune, state: 'live', declared_pid: p,
      pid_number_in_use: true, since: { source: 'declared', unix: 1 },
      peer_identity: peerId }) + '\\n');
  } else if (fs.existsSync(NOPID)) {
    process.stdout.write(JSON.stringify({ ...comune, state: 'live', declared_pid: null,
      pid_number_in_use: null, since: { source: 'declared', unix: 1 } }) + '\\n');
  } else if (fs.existsSync(NOTINUSE)) {
    process.stdout.write(JSON.stringify({ ...comune, state: 'live',
      declared_pid: p > 0 ? p : 4194242, pid_number_in_use: false,
      since: { source: 'declared', unix: 1 } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ ...comune, state: 'none', declared_pid: null,
      pid_number_in_use: null, since: null }) + '\\n');
  }
  process.exit(0);
}
if ((argv[0] === 'internal' && argv[1] === 'host-stop') || argv[0] === 'shutdown') {
  // Il binario dichiara host_stop_v1 (e le capacita' peer/stop): il runtime
  // sceglie il comando amministrativo \`vl internal host-stop\`. Il ramo
  // \`shutdown\` resta comunque implementato qui: e' il ripiego di un binario
  // senza capacita', provato altrove (fleet-vl-host-stop.test.js).
  nota('stop:' + (argv[0] === 'shutdown' ? 'legacy' : 'internal'));
  const mode = fs.existsSync(MODE) ? fs.readFileSync(MODE, 'utf8').trim() : '';
  if (mode === 'hang') { attesa(30000); process.exit(9); }
  if (mode === 'reject') {
    process.stdout.write('{"ok":false,"reason":"shutdown_rejected"}\\n');
    process.exit(1);
  }
  const p = leggiPid();
  if (p > 0) {
    try { process.kill(p, 'SIGTERM'); } catch (_) {}
    for (let i = 0; i < 80 && esiste(p); i += 1) attesa(25);
  }
  process.stdout.write('{"ok":true,"reason":"shutdown_ack"}\\n');
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });
  fs.chmodSync(vlBin, 0o755);
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: { nexuscrew: { command: 'nexuscrew' } },
  }), { mode: 0o600 });
  const filesRoot = path.join(home, 'NexusFiles');
  fs.mkdirSync(filesRoot, { recursive: true });
  const catalogoVl = path.join(home, '.config', 'vl');
  fs.mkdirSync(catalogoVl, { recursive: true });
  fs.writeFileSync(path.join(catalogoVl, 'config.toml'), '[profiles.work]\nmodel = "m-work"\n');

  const statoPath = path.join(root, 'sessions.txt');
  fs.writeFileSync(statoPath, '');
  const killLog = path.join(root, 'kill.log');
  fs.writeFileSync(killLog, '');
  const tmuxBin = path.join(root, 'fake-tmux.cjs');
  const script = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const argv = process.argv.slice(2);
const args = argv[0] === '-S' ? argv.slice(2) : argv;
if (args[0] === '-C') {
  if (process.argv.includes('new-session')) {
    const { spawnSync: creaSync } = require('node:child_process');
    const rCrea = creaSync(process.execPath, [__filename].concat(process.argv.slice(2).filter((a) => a !== '-C')), { encoding: 'utf8' });
    const corpoCrea = (s) => (s ? (s.endsWith('\\n') ? s : s + '\\n') : ''); if ((rCrea.status || 0) === 0) process.stdout.write('%begin 1 0 1\\n' + corpoCrea(rCrea.stdout) + '%end 1 0 1\\n');
    else process.stdout.write('%begin 1 0 1\\n' + corpoCrea(rCrea.stderr) + '%error 1 0 1\\n');
  } else {
    process.stdout.write('%begin 1 0 1\\nnc-control-open\\n%end 1 0 1\\n');
  }
  const { spawnSync } = require('node:child_process');
  const sparisco = () => { if (fs.existsSync(${JSON.stringify(muori)})) process.exit(0); };
  setInterval(sparisco, 25);
  let n = 0; let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const riga = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!riga) continue;
      if (riga === 'display-message -p nc-control-open') continue;
      n += 1;
      const r = spawnSync(process.execPath,
        [__filename, '-S', process.argv[3] || 'x'].concat(riga.split(/\\s+/)), { encoding: 'utf8' });
      if ((r.status || 0) === 0) {
        process.stdout.write('%begin 1 ' + n + ' 1\\n' + (r.stdout || '') + '%end 1 ' + n + ' 1\\n');
      } else {
        process.stdout.write('%begin 1 ' + n + ' 1\\n' + (r.stderr || '') + '%error 1 ' + n + ' 1\\n');
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
  return;
}
const STATO = ${JSON.stringify(statoPath)};
const KILLLOG = ${JSON.stringify(killLog)};
const vive = () => fs.readFileSync(STATO, 'utf8').split('\\n').filter(Boolean);
const cmd = args[0] || '';
if (cmd === 'list-sessions') { for (const n of vive()) process.stdout.write(n + '\\t1\\n'); process.exit(0); }
if (cmd === 'new-session') {
  if (vive().includes(${JSON.stringify(SESSIONE)})) { process.stderr.write('duplicate session: ' + ${JSON.stringify(SESSIONE)} + '\\n'); process.exit(1); }
  fs.writeFileSync(STATO, vive().concat([${JSON.stringify(SESSIONE)}]).join('\\n') + '\\n');
  process.stdout.write('$5\\t@1\\t%9\\n'); process.exit(0);
}
if (cmd === 'display-message') {
  const iF = args.indexOf('-F');
  const fmt = (iF >= 0 ? args[iF + 1] : args[args.length - 1]) || '';
  if (fmt.includes('socket_path')) { process.stdout.write('/tmp/nc-fake/socket\\t4242\\n'); process.exit(0); }
  if (fmt.includes('@nc_delivery')) { process.stdout.write('submitted\\n'); process.exit(0); }
  if ((typeof fmt === 'string' ? fmt : process.argv.join(' ')).includes('pane_pid')) { process.stdout.write('4242\\t2222\\n'); process.exit(0); }
  process.stdout.write('0\\t\\t%9\\n'); process.exit(0);
}
if (cmd === 'capture-pane') { process.stdout.write(''); process.exit(0); }
if (cmd === 'kill-session') {
  const bersaglio = String(args[args.length - 1] || '').replace(/^=/, '');
  const mia = bersaglio === ${JSON.stringify(SESSIONE)} || bersaglio === '$5';
  if (mia) {
    fs.appendFileSync(KILLLOG, 'kill\\n');
    fs.writeFileSync(STATO, vive().filter((n) => n !== ${JSON.stringify(SESSIONE)}).map((n) => n + '\\n').join(''));
  }
  process.exit(0);
}
if (cmd === 'has-session') {
  const bersaglio = String(args[args.length - 1] || '').replace(/^=/, '');
  const mia = bersaglio === ${JSON.stringify(SESSIONE)} || bersaglio === '$5';
  process.exit(mia && vive().includes(${JSON.stringify(SESSIONE)}) ? 0 : 1);
}
process.exit(0);
`;
  fs.writeFileSync(tmuxBin, script, { mode: 0o755 });
  fs.chmodSync(tmuxBin, 0o755);

  const defsPath = path.join(root, 'fleet.json');
  atomicWrite(defsPath, {
    schemaVersion: 1,
    engines: [{
      id: 'vl.native', label: 'VL', rc: false,
      managed: { client: 'vl', provider: 'native', model: '', permissionPolicy: 'standard' },
    }],
    cells: [{ id: 'CellaIso', tmuxSession: SESSIONE, cwd, engine: 'vl.native', boot: false, prompt: 'Leggi CLAUDE.md e parti' }],
  });

  const cfgBase = {
    home, fleetDefsPath: defsPath, tmuxBin,
    ensureTmuxProtection: async () => {},
    launchBroker: {
      issue: async () => ({ socketPath: path.join(root, 'broker.sock'), nonce: 'a'.repeat(64) }),
      revoke: async () => {},
      close: async () => {},
    },
    platform: 'linux', env: {},
    identityOwnerInstanceId: OWNER,
    launchReadyMs: 0, vlLaunchCooldownMs: 0,
    now: () => 0, monotonicNow: () => 0,
    ...extraCfg,
  };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mondoCfg = cfgBase;
  return {
    root, home, filesRoot, hostpid, modef, nopidf, notinusef, vllog, selectorCapf, reqProff, statusProfLog,
    muori, statoPath, mondoCfg,
    async fleet() {
      const f = await createBuiltinFleet(mondoCfg);
      t.after(() => f.close().catch(() => {}));
      return f;
    },
  };
}

const conta = (file, cosa) => fs.readFileSync(file, 'utf8').split('\n').filter((r) => r === cosa).length;
// Un comando di stop e' stato emesso, su quale dei due rami. Il binario
// qualificato dichiara host_stop_v1: il runtime sceglie il comando
// amministrativo `vl internal host-stop`.
const stops = (w) => conta(w.vllog, 'stop:internal') + conta(w.vllog, 'stop:legacy');
const sessioniVive = (w) => fs.readFileSync(w.statoPath, 'utf8').split('\n').filter(Boolean);

// 1. Il ciclo promesso dal recupero: host vivo e ISOLATO (kernel vero,
//    nessun seam) → down pulito → l'host esce davvero → nuovo up ammesso.
test('F1: host vivo isolato → down pulito, host uscito, up riammesso', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  const host = avviaHostHelper();
  t.after(() => { try { host.kill('SIGKILL'); } catch (_) {} });
  await attendiVivo(host);
  fs.writeFileSync(w.hostpid, `${host.pid}\n`);

  const up1 = await fleet.up('CellaIso');
  assert.equal(up1.ok, true);

  const down = await fleet.down('CellaIso');
  assert.equal(down.ok, true, JSON.stringify(down));
  assert.equal(down.killed, true);
  // L'host vero e' uscito per lo stop del runtime (non per il teardown della sessione).
  for (let i = 0; i < 80 && vivo(host.pid); i += 1) await dormi(25);
  assert.equal(vivo(host.pid), false, "l'host isolato e' stato fermato");
  assert.equal(stops(w), 1, 'esattamente uno stop host');
  assert.equal(conta(w.vllog, 'stop:internal'), 1, 'il comando del binario qualificato');

  // Identita' registrata nel contesto v2 al primo sguardo del lancio.
  const ctx = JSON.parse(fs.readFileSync(path.join(vlCellBaseDir(w.home, OWNER, 'CellaIso'), 'host-context.json'), 'utf8'));
  assert.equal(ctx.version, 2);
  assert.equal(ctx.hostIdentity.state, 'live');
  assert.equal(ctx.hostIdentity.source, 'kernel-peer-v1');
  assert.equal(ctx.hostIdentity.pid, host.pid);

  // Nuovo lancio, nuovo host: come la TUI vera, che l'host lo fa nascere
  // all'avvio, il secondo up trova un peer DA ATTESTARE (il vecchio e' uscito
  // per lo stop): senza un host vivo la registrazione rifiuterebbe l'up.
  const host2 = avviaHostHelper();
  t.after(() => { try { host2.kill('SIGKILL'); } catch (_) {} });
  await attendiVivo(host2);
  fs.writeFileSync(w.hostpid, `${host2.pid}\n`);

  const up2 = await fleet.up('CellaIso');
  assert.equal(up2.ok, true, 'nuovo up ammesso dopo il down pulito');
});

// 2. Host nel gruppo del coordinatore: rifiuto 409 HOST_IN_GROUP, nessuno stop.
//    Il peer resta osservato dal kernel (helper vero, leader del suo gruppo):
//    il seam dichiara soltanto il coordinatore, che nel runner reale sarebbe
//    /proc/self del runtime.
test('F1: host nel gruppo del coordinatore → HOST_IN_GROUP, host non toccato', async (t) => {
  const w = mondo(t);
  const host = avviaHostHelper();
  t.after(() => { try { host.kill('SIGKILL'); } catch (_) {} });
  await attendiVivo(host);
  fs.writeFileSync(w.hostpid, `${host.pid}\n`);
  // Coordinatore nel gruppo DELL'HOST (seam dichiarato: nel runner reale e'
  // /proc/self del runtime): il giudizio deve vederlo e rifiutare.
  w.mondoCfg.vlIsolationSeams = { identitaCoordinatore: () => ({ pgid: host.pid, sid: 1 }) };
  const fleet = await w.fleet();
  await fleet.up('CellaIso');
  await assert.rejects(() => fleet.down('CellaIso'), (e) => e.status === 409 && e.fleetCode === 'HOST_IN_GROUP');
  assert.equal(vivo(host.pid), true, "l'host nel gruppo non e' stato toccato");
  assert.equal(stops(w), 0, 'nessun comando di stop host');
  assert.equal(sessioniVive(w).length, 1, 'la sessione resta');
});

// 3a. Identita' mutata (host sostituito tra due down): il confronto con la
//     tuple registrata fallisce, il secondo down rifiuta SENZA segnali.
test('F1: identita mutata → IDENTITY_UNKNOWN con motivo, nessuno stop', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  const host1 = avviaHostHelper();
  t.after(() => { try { host1.kill('SIGKILL'); } catch (_) {} });
  await attendiVivo(host1);
  fs.writeFileSync(w.hostpid, `${host1.pid}\n`);
  fs.writeFileSync(w.modef, 'reject\n');
  await fleet.up('CellaIso');
  // Primo down: rifiuto dell'host (shutdown_rejected). L'identita' resta
  // registrata nel contesto perche' la qualifica l'ha gia' scritta.
  await assert.rejects(() => fleet.down('CellaIso'), (e) => e.fleetCode === 'HOST_STOP_FAILED');
  assert.equal(stops(w), 1);

  // Sostituzione: un ALTRO processo occupa la root e dichiara il suo pid.
  try { host1.kill('SIGKILL'); } catch (_) {}
  for (let i = 0; i < 80 && vivo(host1.pid); i += 1) await dormi(25);
  const host2 = avviaHostHelper();
  t.after(() => { try { host2.kill('SIGKILL'); } catch (_) {} });
  await attendiVivo(host2);
  fs.writeFileSync(w.hostpid, `${host2.pid}\n`);
  fs.writeFileSync(w.modef, '');

  await assert.rejects(() => fleet.down('CellaIso'), (e) => e.fleetCode === 'HOST_STOP_FAILED'
    && e.data && e.data.motivoIsolamento === 'ignoto');
  assert.equal(stops(w), 1, 'nessun nuovo comando di stop host');
  assert.equal(vivo(host2.pid), true, "il sostituto non e' stato fermato");
  assert.equal(sessioniVive(w).length, 1, 'la sessione resta viva');
});

// 3b. Host dichiarato vivo SENZA attestazione del peer (status live, nessun
//     pid): rifiuto con motivo bounded, zero stop, zero teardown. L'up parte
//     con un peer ATTESTATO (pezzo 2: senza verified l'up e' rifiutato), poi
//     la modalita' NOPID del fake dichiara un host vivo senza pid e il
//     pidfile torna a 0: e' quello che il down trova al probe.
test('F1: status live senza pid → IDENTITY_UNKNOWN (pid-assente), nessuno stop', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  const host = avviaHostHelper();
  t.after(() => { try { host.kill('SIGKILL'); } catch (_) {} });
  await attendiVivo(host);
  fs.writeFileSync(w.hostpid, `${host.pid}\n`);
  await fleet.up('CellaIso');
  fs.writeFileSync(w.hostpid, '0\n');
  fs.writeFileSync(w.nopidf, '1\n');
  await assert.rejects(() => fleet.down('CellaIso'), (e) => e.fleetCode === 'HOST_STOP_FAILED'
    && e.data && e.data.motivoIsolamento === 'pid-assente');
  assert.equal(stops(w), 0, 'nessun comando di stop host');
  assert.equal(vivo(host.pid), true);
  assert.equal(sessioniVive(w).length, 1, 'nessun teardown');
});

// 4. Rifiuto dichiarato dall'host (shutdown_rejected): fallimento pulito con
//    la parola dell'host, lancio incerto, nessuna sessione fermata.
test('F1: rifiuto dello stop da parte dell\'host → HOST_STOP_FAILED, host vivo', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  const host = avviaHostHelper();
  t.after(() => { try { host.kill('SIGKILL'); } catch (_) {} });
  await attendiVivo(host);
  fs.writeFileSync(w.hostpid, `${host.pid}\n`);
  fs.writeFileSync(w.modef, 'reject\n');
  await fleet.up('CellaIso');
  await assert.rejects(() => fleet.down('CellaIso'), (e) => e.fleetCode === 'HOST_STOP_FAILED');
  assert.equal(stops(w), 1, 'il comando di stop e stato emesso e l host non e caduto');
  assert.equal(vivo(host.pid), true);
  assert.equal(sessioniVive(w).length, 1);
  const record = path.join(w.filesRoot, launchTarget.DIR, `${SESSIONE}.json`);
  assert.equal(JSON.parse(fs.readFileSync(record, 'utf8')).incerto, true, 'lancio incerto');
  // S3 / Sedicesimo: canale posseduto e presenza VIVA provata => duplicato
  // vivo, nessun nuovo lancio. Contatori PRIMA dell'up, confrontati DOPO.
  const prima = JSON.parse(fs.readFileSync(record, 'utf8'));
  const sessionePrima = sessioniVive(w).length;
  const stopPrima = stops(w);
  const legacyPrima = conta(w.vllog, 'stop:legacy');
  const claimDir = path.join(w.home, '.nexuscrew', 'vl-root-claims');
  const claimPrima = fs.existsSync(claimDir) ? fs.readdirSync(claimDir).filter((n) => n.endsWith('.lease')).length : 0;
  const recoDir = path.join(w.filesRoot, launchTarget.DIR, 'reconciled');
  const recoPrima = fs.existsSync(recoDir) ? fs.readdirSync(recoDir).length : 0;
  const nascita = (p) => Number((fs.readFileSync(`/proc/${p}/stat`, 'utf8').split(') ')[1] || '').split(' ')[19]);
  const nascitaPrima = nascita(host.pid);
  await assert.rejects(() => fleet.up('CellaIso'), (e) => e.status === 409
    && e.fleetCode === 'SESSION_DUPLICATE', 'duplicato vivo provato: nessun up');
  const dopo = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.equal(dopo.launchId, prima.launchId, 'stesso launchId: nessun lancio nuovo registrato');
  assert.equal(dopo.incerto, true, 'il flag incerto resta');
  assert.equal(sessioniVive(w).length, sessionePrima, 'una sola sessione: nessuna new-session');
  assert.equal(stops(w), stopPrima, 'nessun altro stop');
  assert.equal(conta(w.vllog, 'stop:legacy'), legacyPrima, 'zero stop legacy');
  const claimDopo = fs.existsSync(claimDir) ? fs.readdirSync(claimDir).filter((n) => n.endsWith('.lease')).length : 0;
  assert.equal(claimDopo, claimPrima, 'claim originale conservata');
  const recoDopo = fs.existsSync(recoDir) ? fs.readdirSync(recoDir).length : 0;
  assert.equal(recoDopo, recoPrima, 'nessuna quarantena');
  assert.equal(vivo(host.pid), true, 'host originale ancora vivo');
  assert.equal(nascita(host.pid), nascitaPrima, 'identità dell host invariata');
});

// 5. Timeout del CLI di stop (budget corto): il comando muore, TIMEOUT, l'host
//    resta vivo, nessun teardown.
test('F1: timeout dello stop host → HOST_STOP_FAILED, host vivo, nessun kill', async (t) => {
  const w = mondo(t, { groupStopBudgetMs: 3000 });
  const fleet = await w.fleet();
  const host = avviaHostHelper();
  t.after(() => { try { host.kill('SIGKILL'); } catch (_) {} });
  await attendiVivo(host);
  fs.writeFileSync(w.hostpid, `${host.pid}\n`);
  fs.writeFileSync(w.modef, 'hang\n');
  await fleet.up('CellaIso');
  await assert.rejects(() => fleet.down('CellaIso'), (e) => e.fleetCode === 'HOST_STOP_FAILED');
  assert.equal(stops(w), 1);
  assert.equal(vivo(host.pid), true, 'il timeout uccide solo il CLI di controllo');
  assert.equal(sessioniVive(w).length, 1, 'nessun teardown');
});

// 6. Perdita del canale di controllo: il down rifiuta PRIMA di qualunque
//    azione sull'host — nessun probe, nessuno stop, host vivo.
test('F1: canale di controllo perso → IDENTITY_UNVERIFIED, host mai consultato', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  const host = avviaHostHelper();
  t.after(() => { try { host.kill('SIGKILL'); } catch (_) {} });
  await attendiVivo(host);
  fs.writeFileSync(w.hostpid, `${host.pid}\n`);
  await fleet.up('CellaIso');
  // Il preflight di capacità dell'up ha già interrogato lo status: quel che
  // conta è che NESSUN NUOVO comando parta dopo la perdita del canale.
  const logDopoUp = fs.readFileSync(w.vllog, 'utf8');
  fs.writeFileSync(w.muori, '1\n');
  await dormi(150); // il server di controllo sparisce: EOF sul canale
  await assert.rejects(() => fleet.down('CellaIso'),
    (e) => e.status === 409 && e.fleetCode === 'IDENTITY_UNVERIFIED');
  assert.equal(fs.readFileSync(w.vllog, 'utf8'), logDopoUp, 'nessun comando vl dopo la perdita del canale');
  assert.equal(vivo(host.pid), true);
  assert.equal(sessioniVive(w).length, 1);
});

// 7. F1-bis (E2E2, 2026-10-30) — il pid viene dal campo VERO dello status,
//    `declared_pid`. Su d6f93531 questo test e' ROSSO: il runtime leggeva
//    `stato.pid`, che `vl host status --json` non emette mai (lo schema reale
//    sta in crates/vivling/src/host_status.rs:35). Il finto `vl` qui sopra
//    emette lo schema reale proprio per questo.
test('F1-bis: declared_pid e il pid che conta → down pulito', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  const host = avviaHostHelper();
  t.after(() => { try { host.kill('SIGKILL'); } catch (_) {} });
  await attendiVivo(host);
  fs.writeFileSync(w.hostpid, `${host.pid}\n`);

  await fleet.up('CellaIso');
  const down = await fleet.down('CellaIso');
  assert.equal(down.ok, true, JSON.stringify(down));
  for (let i = 0; i < 80 && vivo(host.pid); i += 1) await dormi(25);
  assert.equal(vivo(host.pid), false, "l'host dichiarato da declared_pid e' stato fermato");
  assert.equal(stops(w), 1, 'un solo comando di stop');
  const ctx = JSON.parse(fs.readFileSync(path.join(vlCellBaseDir(w.home, OWNER, 'CellaIso'), 'host-context.json'), 'utf8'));
  assert.equal(ctx.hostIdentity.state, 'live');
  assert.equal(ctx.hostIdentity.pid, host.pid, 'la tuple kernel porta il pid dichiarato');
});

// 8. declared_pid presente ma `pid_number_in_use === false`: il numero non
//    nomina nessun processo, quindi non c'e' peer da osservare. Fail-closed
//    (pid-assente), zero stop, nessun teardown della sessione.
test('F1-bis: declared_pid non in uso → pid-assente, nessuno stop', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  const host = avviaHostHelper();
  t.after(() => { try { host.kill('SIGKILL'); } catch (_) {} });
  await attendiVivo(host);
  fs.writeFileSync(w.hostpid, `${host.pid}\n`);
  await fleet.up('CellaIso');
  // Dopo l'up attestato il pidfile torna a 0 e la modalita' NOTINUSE dichiara
  // un numero che non nomina nessun processo: e' quello che il down trova.
  fs.writeFileSync(w.hostpid, '0\n');
  fs.writeFileSync(w.notinusef, '1\n');
  await assert.rejects(() => fleet.down('CellaIso'), (e) => e.fleetCode === 'HOST_STOP_FAILED'
    && e.data && e.data.motivoIsolamento === 'pid-assente');
  assert.equal(stops(w), 0, 'nessun comando di stop');
  assert.equal(sessioniVive(w).length, 1, 'nessun teardown');
});

// 9. percorso del 500 di downSerializzato quando la prima fase host fallisce
//    con isolamento ignoto (registrata viva, pid dichiarato di un altro processo):
//    restituisce HOST_STOP_FAILED strutturato con motivoIsolamento, reattestRefused
//    e hostDetail, senza ReferenceError; zero stop, record marcato incerto.
test('downSerializzato 500 su prima fallita (ignoto) espone hostDetail e reattestRefused senza ReferenceError', async (t) => {
  const w = mondo(t);
  const fleet = await w.fleet();
  const host1 = avviaHostHelper();
  const host2 = avviaHostHelper();
  t.after(() => { try { host1.kill('SIGKILL'); } catch (_) {} });
  t.after(() => { try { host2.kill('SIGKILL'); } catch (_) {} });
  await attendiVivo(host1);
  await attendiVivo(host2);
  fs.writeFileSync(w.hostpid, `${host1.pid}\n`);
  await fleet.up('CellaIso');

  // host1 resta vivo; il pid diagnostico punta a host2 -> isolamento ignoto, morte:registrata-viva.
  fs.writeFileSync(w.hostpid, `${host2.pid}\n`);
  let err = null;
  try {
    await fleet.down('CellaIso');
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'down deve rifiutare su isolamento ignoto');
  assert.notEqual(err.name, 'ReferenceError', `nessun ReferenceError: ${err.message}`);
  assert.equal(err.status, 500);
  assert.equal(err.fleetCode, 'HOST_STOP_FAILED');
  assert.ok(err.data, 'data presente nel 500');
  assert.equal(err.data.outcome, 'host-stop-failed');
  assert.equal(err.data.motivoIsolamento, 'ignoto');
  assert.equal(err.data.reattestRefused, 'morte:registrata-viva');
  assert.deepEqual(err.data.hostDetail, {
    stopSent: false,
    race: false,
    via: null,
    spawned: 0,
    motivoIsolamento: 'ignoto',
    reattestRefused: 'morte:registrata-viva',
  });
  assert.equal(stops(w), 0, 'nessun comando di stop inviato');
  assert.equal(vivo(host1.pid), true, 'host1 resta vivo');
  assert.equal(vivo(host2.pid), true, 'host2 resta vivo');
  assert.equal(sessioniVive(w).length, 1, 'sessione intatta');
  const recPath = path.join(w.filesRoot, launchTarget.DIR, `${SESSIONE}.json`);
  assert.equal(JSON.parse(fs.readFileSync(recPath, 'utf8')).incerto, true, 'record marcato incerto');
});

// 10. launchProfile nel contesto del lancio — selettore VL_MODEL / bridge -p
//     senza managed.vlProfile, edit della definizione a lancio attivo, contesto
//     storico senza launchProfile e campo malformato (fail-closed).
test('runtime salva launchProfile (selettore VL_MODEL, bridge -p), ignora edit attivo, ripiega su storico e rifiuta malformato', async (t) => {
  const ctxPathOf = (w) => path.join(vlCellBaseDir(w.home, OWNER, 'CellaIso'), 'host-context.json');

  // (10a) Selettore VL_MODEL (vl.native senza managed.vlProfile) + edit definizione a lancio attivo.
  {
    const w = mondo(t);
    fs.writeFileSync(w.selectorCapf, '1\n');
    fs.writeFileSync(w.reqProff, 'work\n');
    const fleet = await w.fleet();
    await fleet.engine('CellaIso', 'vl.native', { model: 'm-work' });
    const host = avviaHostHelper();
    t.after(() => { try { host.kill('SIGKILL'); } catch (_) {} });
    await attendiVivo(host);
    fs.writeFileSync(w.hostpid, `${host.pid}\n`);
    await fleet.up('CellaIso');
    assert.equal(JSON.parse(fs.readFileSync(ctxPathOf(w), 'utf8')).launchProfile, 'work');

    // Edit legittimo con lancio attivo: cambia sia engine (vlProfile) sia cella (model).
    await fleet.editEngine('vl.native', {
      managed: { client: 'vl', provider: 'native', vlProfile: 'other', model: '', permissionPolicy: 'standard' },
    });
    await fleet.engine('CellaIso', 'vl.native', { model: 'm-other' });
    fs.writeFileSync(w.statusProfLog, '');

    const down = await fleet.down('CellaIso');
    assert.equal(down.ok, true, JSON.stringify(down));
    const sonde = fs.readFileSync(w.statusProfLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.ok(sonde.length >= 2, `sonde down + post-ack attese: ${JSON.stringify(sonde)}`);
    assert.ok(sonde.every((r) => r === 'live:work'), `down deve usare solo launchProfile=work: ${JSON.stringify(sonde)}`);
  }

  // (10b) Selettore bridge (-p aggiunto senza managed.vlProfile e senza capability selector).
  {
    const w = mondo(t);
    fs.writeFileSync(w.reqProff, 'work\n');
    const fleet = await w.fleet();
    await fleet.engine('CellaIso', 'vl.native', { model: 'work' });
    const host = avviaHostHelper();
    t.after(() => { try { host.kill('SIGKILL'); } catch (_) {} });
    await attendiVivo(host);
    fs.writeFileSync(w.hostpid, `${host.pid}\n`);
    await fleet.up('CellaIso');
    assert.equal(JSON.parse(fs.readFileSync(ctxPathOf(w), 'utf8')).launchProfile, 'work');
    fs.writeFileSync(w.statusProfLog, '');

    const down = await fleet.down('CellaIso');
    assert.equal(down.ok, true, JSON.stringify(down));
    const sonde = fs.readFileSync(w.statusProfLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.ok(sonde.length >= 2 && sonde.every((r) => r === 'live:work'), JSON.stringify(sonde));
  }

  // (10c) Contesto storico senza launchProfile: il profilo di ripiego deriva dalla definizione corrente.
  {
    const w = mondo(t);
    fs.writeFileSync(w.reqProff, 'work\n');
    const fleet = await w.fleet();
    await fleet.editEngine('vl.native', {
      managed: { client: 'vl', provider: 'native', vlProfile: 'work', model: '', permissionPolicy: 'standard' },
    });
    const host = avviaHostHelper();
    t.after(() => { try { host.kill('SIGKILL'); } catch (_) {} });
    await attendiVivo(host);
    fs.writeFileSync(w.hostpid, `${host.pid}\n`);
    await fleet.up('CellaIso');
    const ctx = JSON.parse(fs.readFileSync(ctxPathOf(w), 'utf8'));
    delete ctx.launchProfile;
    fs.writeFileSync(ctxPathOf(w), JSON.stringify(ctx));
    fs.writeFileSync(w.statusProfLog, '');

    const down = await fleet.down('CellaIso');
    assert.equal(down.ok, true, JSON.stringify(down));
    const sonde = fs.readFileSync(w.statusProfLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.ok(sonde.length >= 2 && sonde.every((r) => r === 'live:work'), JSON.stringify(sonde));
  }

  // (10d) Campo launchProfile malformato su disco: rifiuto fail-closed, zero stop, host e sessione intatti.
  {
    const w = mondo(t);
    const fleet = await w.fleet();
    const host = avviaHostHelper();
    t.after(() => { try { host.kill('SIGKILL'); } catch (_) {} });
    await attendiVivo(host);
    fs.writeFileSync(w.hostpid, `${host.pid}\n`);
    await fleet.up('CellaIso');
    const ctx = JSON.parse(fs.readFileSync(ctxPathOf(w), 'utf8'));
    ctx.launchProfile = '../bad';
    fs.writeFileSync(ctxPathOf(w), JSON.stringify(ctx));

    await assert.rejects(() => fleet.down('CellaIso'),
      (e) => e.status === 500 && e.fleetCode === 'HOST_UNRESOLVABLE');
    assert.equal(stops(w), 0, 'nessun comando di stop su launchProfile malformato');
    assert.equal(vivo(host.pid), true, 'host ancora vivo');
    assert.equal(sessioniVive(w).length, 1, 'sessione intatta');
  }
});

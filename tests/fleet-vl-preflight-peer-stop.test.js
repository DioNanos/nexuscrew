'use strict';
// Preflight di capacità peer/stop PRIMA dello spawn.
// Lo status del binario PINNATO deve dichiarare ENTRAMBE le capacità versionate
// del ciclo peer/stop (host_peer_identity_v1 e host_stop_expected_v1) E
// peer_identity_support uguale a "supported": sono fatti del binario, esposti
// in ogni stato, host assente compreso. Senza una di queste l'up è RIFIUTATO
// in modo visibile PRIMA dello spawn: zero sessioni, zero payload broker,
// zero contesto, claim della root rilasciata. NodeId e owner restano distinti
// dall'identità del processo host: qui non se ne fa nulla, il contesto resta
// un record di lancio con hostIdentity pending.
// Prima parte: unit della funzione (spawn finto). Seconda parte: runtime
// REALE con fake vl + fake tmux a stato vero, HOME isolata in /tmp.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { atomicWrite } = require('../lib/fleet/definitions.js');
const { createBuiltinFleet } = require('../lib/fleet/builtin.js');
const {
  vlCellBaseDir, vlCellSocketFit, setVlSocketRefusalExceptionForTestsOnly,
} = require('../lib/fleet/managed.js');
const host = require('../lib/fleet/vl-host-stop.js');
const {
  OWNER_INSTANCE_ID, STATO_HOST_ATTESTATO, IDENTITA_ATTESTATA,
} = require('./helpers/vl-attestato.js');

const STATO_CAPS = '{"state":"none","capabilities":["host_stop_v1","host_peer_identity_v1","host_stop_expected_v1"],"peer_identity_support":"supported"}';

// --- Unit: verificaCapacitaPeerStop ---------------------------------------

function procEsito(output, code) {
  const p = new EventEmitter();
  p.stdout = new EventEmitter();
  p.stderr = new EventEmitter();
  p.kill = () => {};
  p.unref = () => {};
  queueMicrotask(() => {
    if (output) p.stdout.emit('data', Buffer.from(output));
    p.emit('close', code);
  });
  return p;
}

// The host platform is read in a single place inside the module, so the
// exception can be exercised without a phone: the value is replaced and restored
// in a finally, never passed as a parameter. It stays replaced until the call is
// over, because the module reads it again after every await.
async function conPiattaforma(valore, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: valore, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', desc);
  }
}

const STATO_CAPS_ANDROID = '{"state":"none","capabilities":["host_stop_v1","host_peer_identity_v1","host_stop_expected_v1","host_peer_identity_android_v1"],"peer_identity_support":"supported"}';

test('unit: entrambe le capacità e support dichiarati — ok, host assente', async () => {
  const esito = await host.verificaCapacitaPeerStop({
    bin: '/pin/vl', env: {}, root: '/root/vl',
    spawnImpl: () => procEsito(STATO_CAPS + '\n', 0),
  });
  assert.equal(esito.ok, true);
  assert.equal(esito.stato.state, 'none');
});

test('unit: ok anche con un host GIA\' VIVO — le capacità sono del binario', async () => {
  const vivo = '{"state":"live","declared_pid":4242,"pid_number_in_use":true,'
    + '"capabilities":["host_stop_v1","host_peer_identity_v1","host_stop_expected_v1"],'
    + '"peer_identity_support":"supported"}';
  const esito = await host.verificaCapacitaPeerStop({
    bin: '/pin/vl', env: {}, root: '/root/vl',
    spawnImpl: () => procEsito(vivo + '\n', 0),
  });
  assert.equal(esito.ok, true);
  assert.equal(esito.stato.state, 'live');
});

test('unit: peer_identity_support assente (binario vecchio) — rifiuto support', async () => {
  const vecchio = '{"state":"none","capabilities":["host_stop_v1"]}';
  const esito = await host.verificaCapacitaPeerStop({
    bin: '/pin/vl', env: {}, root: '/root/vl',
    spawnImpl: () => procEsito(vecchio + '\n', 0),
  });
  assert.equal(esito.ok, false);
  assert.equal(esito.motivo, 'support');
});

test('unit: peer_identity_support "unsupported" — rifiuto support', async () => {
  const no = '{"state":"none","capabilities":["host_stop_v1","host_peer_identity_v1","host_stop_expected_v1"],"peer_identity_support":"unsupported"}';
  const esito = await host.verificaCapacitaPeerStop({
    bin: '/pin/vl', env: {}, root: '/root/vl',
    spawnImpl: () => procEsito(no + '\n', 0),
  });
  assert.equal(esito.ok, false);
  assert.equal(esito.motivo, 'support');
});

test('unit: manca host_stop_expected_v1 — rifiuto capacita', async () => {
  const parziale = '{"state":"none","capabilities":["host_stop_v1","host_peer_identity_v1"],"peer_identity_support":"supported"}';
  const esito = await host.verificaCapacitaPeerStop({
    bin: '/pin/vl', env: {}, root: '/root/vl',
    spawnImpl: () => procEsito(parziale + '\n', 0),
  });
  assert.equal(esito.ok, false);
  assert.equal(esito.motivo, 'capacita');
});

test('unit: manca host_peer_identity_v1 — rifiuto capacita', async () => {
  const parziale = '{"state":"none","capabilities":["host_stop_v1","host_stop_expected_v1"],"peer_identity_support":"supported"}';
  const esito = await host.verificaCapacitaPeerStop({
    bin: '/pin/vl', env: {}, root: '/root/vl',
    spawnImpl: () => procEsito(parziale + '\n', 0),
  });
  assert.equal(esito.ok, false);
  assert.equal(esito.motivo, 'capacita');
});

test('unit: android: verificaCapacitaPeerStop richiede host_peer_identity_android_v1', async () => {
  // Le tre capacità di Linux, da sole, su Android non bastano: il rifiuto arriva
  // in preflight, prima che nasca qualunque cosa.
  const tre = await conPiattaforma('android', () => host.verificaCapacitaPeerStop({
    bin: '/pin/vl', env: {}, root: '/root/vl',
    spawnImpl: () => procEsito(STATO_CAPS + '\n', 0),
  }));
  assert.equal(tre.ok, false);
  assert.equal(tre.motivo, 'capacita');
  // Le due di prima si chiedono sempre, anche con quella di Android dichiarata.
  const senzaStopAtteso = await conPiattaforma('android', () => host.verificaCapacitaPeerStop({
    bin: '/pin/vl', env: {}, root: '/root/vl',
    spawnImpl: () => procEsito(JSON.stringify({
      state: 'none',
      capabilities: ['host_stop_v1', 'host_peer_identity_v1', 'host_peer_identity_android_v1'],
      peer_identity_support: 'supported',
    }) + '\n', 0),
  }));
  assert.equal(senzaStopAtteso.ok, false);
  assert.equal(senzaStopAtteso.motivo, 'capacita');
  // Con le quattro il preflight passa.
  const quattro = await conPiattaforma('android', () => host.verificaCapacitaPeerStop({
    bin: '/pin/vl', env: {}, root: '/root/vl',
    spawnImpl: () => procEsito(STATO_CAPS_ANDROID + '\n', 0),
  }));
  assert.equal(quattro.ok, true);
  assert.equal(quattro.stato.state, 'none');
});

test('unit: linux: verificaCapacitaPeerStop non richiede host_peer_identity_android_v1', async () => {
  for (const piattaforma of ['linux', 'darwin']) {
    // Le tre capacità classiche passano come prima.
    const esito = await conPiattaforma(piattaforma, () => host.verificaCapacitaPeerStop({
      bin: '/pin/vl', env: {}, root: '/root/vl',
      spawnImpl: () => procEsito(STATO_CAPS + '\n', 0),
    }));
    assert.equal(esito.ok, true, piattaforma);
    assert.equal(esito.stato.state, 'none', piattaforma);
    // Quella di Android, dichiarata fuori da Android, non si chiede e non pesa.
    const conAndroid = await conPiattaforma(piattaforma, () => host.verificaCapacitaPeerStop({
      bin: '/pin/vl', env: {}, root: '/root/vl',
      spawnImpl: () => procEsito(STATO_CAPS_ANDROID + '\n', 0),
    }));
    assert.equal(conAndroid.ok, true, piattaforma);
    // E al posto di una delle tre non vale.
    const alPosto = await conPiattaforma(piattaforma, () => host.verificaCapacitaPeerStop({
      bin: '/pin/vl', env: {}, root: '/root/vl',
      spawnImpl: () => procEsito(JSON.stringify({
        state: 'none',
        capabilities: ['host_stop_v1', 'host_peer_identity_v1', 'host_peer_identity_android_v1'],
        peer_identity_support: 'supported',
      }) + '\n', 0),
    }));
    assert.equal(alPosto.ok, false, piattaforma);
    assert.equal(alPosto.motivo, 'capacita', piattaforma);
  }
});

test('unit: uscita senza JSON leggibile o rc non zero — rifiuto probe', async () => {
  const senzaJson = await host.verificaCapacitaPeerStop({
    bin: '/pin/vl', env: {}, root: '/root/vl',
    spawnImpl: () => procEsito('qualcosa di rotto\n', 0),
  });
  assert.equal(senzaJson.ok, false);
  assert.equal(senzaJson.motivo, 'probe');
  const rc2 = await host.verificaCapacitaPeerStop({
    bin: '/pin/vl', env: {}, root: '/root/vl',
    spawnImpl: () => procEsito(STATO_CAPS + '\n', 2),
  });
  assert.equal(rc2.ok, false);
  assert.equal(rc2.motivo, 'probe');
});

// --- Runtime reale ----------------------------------------------------------

const SESSIONE = 'cloud-CellaPre';
const PROMPT = 'Leggi CLAUDE.md e parti';

function vlCorpo(rispostaHost, vlLog) {
  const sullaSonda = String(rispostaHost).includes('host_peer_identity_v1') ? STATO_CAPS : rispostaHost;
  return `#!/bin/sh
if [ "$1" = "--version" ]; then printf 'vl 0.4.0\\n'; exit 0; fi
printf '%s\\n' "$0 $*" >> ${JSON.stringify(vlLog)}
if [ "$1" = "host" ]; then
  case " $* " in
    *host-v1*) printf '%s\\n' ${JSON.stringify(rispostaHost)} ;;
    *) printf '%s\\n' ${JSON.stringify(sullaSonda)} ;;
  esac
  exit 0
fi
if [ "$1" = "shutdown" ]; then printf '%s\\n' '{"ok":true}'; exit 0; fi
exit 0
`;
}

function mondo(t, { caps, owner, nomeHome } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-preflight-'));
  // `nomeHome`: le prove del socket di controllo chiedono una home più lunga
  // di `home` (v. in fondo al file). Le altre la lasciano com'è.
  const home = path.join(root, nomeHome || 'home');
  // Explicit home mode: keep the fixture umask-independent (the product
  // rejects group-writable ancestors of the vl root / broker runtime dir).
  fs.mkdirSync(home, { recursive: true, mode: 0o755 });
  fs.chmodSync(home, 0o755);
  const cwd = path.join(home, 'CellaPre');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  const vlBin = path.join(home, '.local', 'bin', 'vl');
  const vlLog = path.join(root, 'vl.log');
  fs.writeFileSync(vlLog, '');
  // Il binario qualificato non dichiara solo le capacita': risponde con l'host
  // LIVE e `peer_identity` verified che la registrazione all'up esige DOPO lo
  // spawn. Un `none` fisso fallirebbe l'up con VL_PEER_UNATTESTED.
  const rispostaHost = caps ? STATO_HOST_ATTESTATO : '{"state":"none"}';
  fs.writeFileSync(vlBin, vlCorpo(rispostaHost, vlLog), { mode: 0o755 });
  fs.chmodSync(vlBin, 0o755);
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: { nexuscrew: { command: 'nexuscrew' } },
  }), { mode: 0o600 });
  fs.mkdirSync(path.join(home, 'NexusFiles'), { recursive: true });
  const catalogoVl = path.join(home, '.config', 'vl');
  fs.mkdirSync(catalogoVl, { recursive: true });
  fs.writeFileSync(path.join(catalogoVl, 'config.toml'), '[profiles.work]\nmodel = "m-work"\n');

  const statoPath = path.join(root, 'sessions.txt');
  fs.writeFileSync(statoPath, '');
  const tmuxBin = path.join(root, 'fake-tmux.cjs');
  // Fake tmux a stato vero (come fleet-vl-bootstrap-claim-runtime.test.js): la
  // risposta al report @nc_delivery sblocca up() senza attendere timeout.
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
const cmd = args[0] || '';
const vive = () => fs.readFileSync(STATO, 'utf8').split('\\n').filter(Boolean);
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
  if (mia) fs.writeFileSync(STATO, vive().filter((n) => n !== ${JSON.stringify(SESSIONE)}).map((n) => n + '\\n').join(''));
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
    cells: [{ id: 'CellaPre', tmuxSession: SESSIONE, cwd, engine: 'vl.native', boot: false, prompt: PROMPT }],
  });

  const tickets = [];
  const launchBroker = {
    issue: async (payload) => {
      tickets.push(payload);
      return { socketPath: path.join(root, 'broker.sock'), nonce: 'a'.repeat(64) };
    },
    revoke: async () => {},
    close: async () => {},
  };
  const cfgBase = {
    home, fleetDefsPath: defsPath, tmuxBin,
    ensureTmuxProtection: async () => {}, launchBroker, platform: 'linux', env: {},
    launchReadyMs: 0, vlLaunchCooldownMs: 0,
    now: () => 0, monotonicNow: () => Date.now(),
    // Owner hex32 della tuple attestata: con `local` la tuple non e' valida
    // e l'up e' rifiutato per contratto. I test di identita' del nodo
    // (controprova) lo sostituiscono con null / 'local' / funzione.
    identityOwnerInstanceId: owner === undefined ? OWNER_INSTANCE_ID : owner,
  };
  const base = () => vlCellBaseDir(home, OWNER_INSTANCE_ID, 'CellaPre');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root, home, tickets, cfgBase, base, vlLog, statoPath,
    mettiVl(qualificato) {
      fs.writeFileSync(vlBin, vlCorpo(qualificato ? STATO_HOST_ATTESTATO : '{"state":"none"}', vlLog), { mode: 0o755 });
      fs.chmodSync(vlBin, 0o755);
    },
    async fleet() {
      const f = await createBuiltinFleet(cfgBase);
      t.after(() => f.close().catch(() => {}));
      return f;
    },
  };
}

test('runtime reale: binario senza capacita\' peer/stop — up RIFIUTATO prima dello spawn, zero effetti', async (t) => {
  const w = mondo(t, { caps: false });
  const fleet = await w.fleet();
  await assert.rejects(fleet.up('CellaPre'), (e) => {
    assert.equal(e.fleetCode, 'VL_PEER_STOP_UNSUPPORTED', 'cause enum stabile');
    assert.equal(e.fleetPhase, 'preflight');
    assert.equal(e.status, 500);
    assert.ok(e.data && ['probe', 'support', 'capacita'].includes(e.data.motivo), 'motivo bounded');
    assert.equal(e.data.motivo, 'support', 'il binario vecchio non dichiara il support');
    return true;
  });
  assert.equal(w.tickets.length, 0, 'zero payload broker: nessuno spawn deliberato');
  assert.equal(fs.readFileSync(w.statoPath, 'utf8').trim(), '', 'nessuna sessione tmux creata');
  assert.ok(!fs.existsSync(path.join(w.base(), 'host-context.json')), 'nessun contesto per un lancio rifiutato');
});

test('runtime reale: binario corretto dopo il rifiuto — up ok, claim rilasciata, preflight dal PIN', async (t) => {
  const w = mondo(t, { caps: false });
  const fleet = await w.fleet();
  await assert.rejects(fleet.up('CellaPre'), () => true);
  w.mettiVl(true);
  const res = await fleet.up('CellaPre');
  assert.equal(res.ok, true, 'la claim della root era stata rilasciata: nessun VL_ROOT_COLLISION');
  assert.equal(w.tickets.length, 1, 'un solo spawn, dopo la qualifica');
  const ctx = JSON.parse(fs.readFileSync(path.join(w.base(), 'host-context.json'), 'utf8'));
  assert.equal(ctx.version, 2);
  // La registratione all'up persiste la tuple kernel ATTESTATA nel contesto
  // del launchId: l'instanceId e' l'owner del nodo, distinto dai fatti del
  // processo host (che restano i sette campi kernel, non un nodeId).
  assert.deepEqual(ctx.hostIdentity, IDENTITA_ATTESTATA, 'la tuple attestata all\'up vive nel contesto del lancio');
  assert.match(ctx.vlBinSha256, /^[a-f0-9]{64}$/);
  const righe = fs.readFileSync(w.vlLog, 'utf8').split('\n')
    .filter((r) => r.includes('host status'));
  assert.ok(righe.length >= 1, 'il preflight ha interrogato lo status');
  assert.ok(righe.every((r) => r.includes(path.join('.nexuscrew', 'vl-control-pin'))),
    'il probe di capacità parte dal binario PINNATO, non da quello di origine');
});

test('runtime reale: binario qualificato fin da subito — up ok al primo colpo', async (t) => {
  const w = mondo(t, { caps: true });
  const fleet = await w.fleet();
  const res = await fleet.up('CellaPre');
  assert.equal(res.ok, true);
  assert.equal(w.tickets.length, 1);
  assert.ok(fs.existsSync(path.join(w.base(), 'host-context.json')));
});

test('runtime: EIO sul primo stat della sonda — il residuo resta', async (t) => {
  const w = mondo(t, { caps: true });
  const base = fs.mkdtempSync('/tmp/nc-vl-cap-');
  const orig = host.preparaSondaRadice;
  host.preparaSondaRadice = () => ({ ok: false, code: 'EIO', base, residuo: base });
  t.after(() => { host.preparaSondaRadice = orig; });
  const fleet = await w.fleet();
  await assert.rejects(fleet.up('CellaPre'), (e) => {
    assert.equal(e.fleetCode, 'VL_PEER_STOP_UNSUPPORTED');
    assert.equal(e.fleetPhase, 'preflight');
    assert.equal(e.data && e.data.residuo, true);
    assert.ok(String(e.message).includes(base));
    return true;
  });
  assert.equal(fs.existsSync(base), true);
  assert.equal(w.tickets.length, 0);
  fs.rmSync(base, { recursive: true, force: true });
});

test('runtime: EIO sullo stat del figlio — si rimuove la base qualificata', async (t) => {
  const w = mondo(t, { caps: true });
  const base = fs.mkdtempSync('/tmp/nc-vl-cap-');
  const dir = path.join(base, 'r');
  fs.mkdirSync(dir, { mode: 0o700 });
  const st = fs.lstatSync(base);
  const orig = host.preparaSondaRadice;
  host.preparaSondaRadice = () => ({
    ok: false, code: 'EIO', base, dir, baseDev: st.dev, baseIno: st.ino,
  });
  t.after(() => { host.preparaSondaRadice = orig; });
  const fleet = await w.fleet();
  await assert.rejects(fleet.up('CellaPre'), (e) => {
    assert.equal(e.fleetCode, 'VL_PEER_STOP_UNSUPPORTED');
    assert.equal(e.data && e.data.residuo, undefined);
    return true;
  });
  assert.equal(fs.existsSync(base), false);
  assert.equal(w.tickets.length, 0);
});

test('runtime: sonda temporanea con host vivo — rifiuto prima del contesto', async (t) => {
  const w = mondo(t, { caps: true });
  const hostRoot = path.join(w.base(), 'state', 'vl', 'host-v1');
  const vlBin = path.join(w.home, '.local', 'bin', 'vl');
  const vivo = STATO_HOST_ATTESTATO;
  fs.writeFileSync(vlBin, `#!/bin/sh
if [ "$1" = "--version" ]; then printf 'vl 0.4.0\\n'; exit 0; fi
printf '%s\\n' "$0 $*" >> ${JSON.stringify(w.vlLog)}
if [ "$1" = "host" ]; then printf '%s\\n' ${JSON.stringify(vivo)}; exit 0; fi
exit 0
`, { mode: 0o755 });
  const fleet = await w.fleet();
  await assert.rejects(fleet.up('CellaPre'), (e) => {
    assert.equal(e.fleetCode, 'VL_PEER_STOP_UNSUPPORTED');
    assert.equal(e.fleetPhase, 'preflight');
    assert.equal(e.data && e.data.motivo, 'probe');
    return true;
  });
  assert.equal(w.tickets.length, 0);
  assert.equal(fs.readFileSync(w.statoPath, 'utf8').trim(), '');
  assert.equal(fs.existsSync(path.join(w.base(), 'host-context.json')), false);
  assert.equal(fs.existsSync(hostRoot), false);
});

test('runtime: root reale gia presente e viva — la sonda resta sulla root vera', async (t) => {
  const w = mondo(t, { caps: true });
  const hostRoot = path.join(w.base(), 'state', 'vl', 'host-v1');
  fs.mkdirSync(hostRoot, { recursive: true, mode: 0o700 });
  for (const d of [
    path.join(w.home, '.nexuscrew'),
    path.join(w.home, '.nexuscrew', 'vl-cells'),
    w.base(),
    path.join(w.base(), 'state'),
    path.join(w.base(), 'state', 'vl'),
    hostRoot,
  ]) fs.chmodSync(d, 0o700);
  const fleet = await w.fleet();
  const res = await fleet.up('CellaPre');
  assert.equal(res.ok, true, `up con root gia presente: ${JSON.stringify(res)}`);
  const righe = fs.readFileSync(w.vlLog, 'utf8').split('\n').filter((r) => r.includes('--server-root'));
  assert.ok(righe.length >= 1);
  assert.ok(righe.every((r) => r.includes(hostRoot)));
  assert.ok(righe.every((r) => !r.includes('/tmp/nc-vl-cap-')));
});

test('runtime: root mai lanciata, probe rifiutata — niente ticket e temp sparita', async (t) => {
  const w = mondo(t, { caps: false });
  const hostRoot = path.join(w.base(), 'state', 'vl', 'host-v1');
  assert.equal(fs.existsSync(hostRoot), false);
  const fleet = await w.fleet();
  await assert.rejects(fleet.up('CellaPre'), (e) => {
    assert.equal(e.fleetCode, 'VL_PEER_STOP_UNSUPPORTED');
    assert.equal(e.fleetPhase, 'preflight');
    return true;
  });
  assert.equal(fs.existsSync(hostRoot), false);
  assert.equal(w.tickets.length, 0);
  assert.equal(fs.readFileSync(w.statoPath, 'utf8').trim(), '');
  assert.equal(fs.existsSync(path.join(w.base(), 'host-context.json')), false);
  const radici = fs.readFileSync(w.vlLog, 'utf8').split('\n')
    .filter((r) => r.includes('--server-root'))
    .map((r) => r.slice(r.indexOf('--server-root ') + '--server-root '.length).split(' ')[0]);
  assert.ok(radici.length >= 1);
  assert.ok(radici.every((r) => r.startsWith('/tmp/nc-vl-cap-') && !r.includes('host-v1')));
  assert.ok(radici.every((r) => !fs.existsSync(r)));
  await assert.rejects(fleet.up('CellaPre'), (e) => e.fleetCode === 'VL_PEER_STOP_UNSUPPORTED');
});

test('runtime: la root compare durante la protezione finale — niente sessione', async (t) => {
  const w = mondo(t, { caps: true });
  const hostRoot = path.join(w.base(), 'state', 'vl', 'host-v1');
  const vl = path.join(w.base(), 'state', 'vl');
  const vlBin = path.join(w.home, '.local', 'bin', 'vl');
  fs.writeFileSync(vlBin, `#!/bin/sh
if [ "$1" = "--version" ]; then printf 'vl 0.4.0\\n'; exit 0; fi
printf '%s\\n' "$0 $*" >> ${JSON.stringify(w.vlLog)}
if [ "$1" = "host" ]; then printf '%s\\n' ${JSON.stringify(STATO_CAPS)}; exit 0; fi
exit 0
`, { mode: 0o755 });
  let n = 0;
  const revoche = [];
  const broker = w.cfgBase.launchBroker;
  w.cfgBase.launchBroker = {
    ...broker,
    revoke: async (nonce) => { revoche.push(nonce); },
  };
  w.cfgBase.ensureTmuxProtection = async () => {
    n += 1;
    if (n === 3) fs.mkdirSync(hostRoot, { mode: 0o700 });
  };
  const fleet = await w.fleet();
  await assert.rejects(fleet.up('CellaPre'), (e) => {
    assert.equal(e.fleetCode, 'HOST_UNRESOLVABLE');
    assert.equal(e.fleetPhase, 'new-session');
    return true;
  });
  assert.equal(fs.existsSync(hostRoot), true);
  assert.equal(fs.readFileSync(w.statoPath, 'utf8').trim(), '');
  assert.equal(revoche.length, 1, 'il ticket gia emesso e\' revocato');
  assert.equal(fs.existsSync(vl), true);
});

test('runtime: un antenato cambia durante la protezione finale — niente sessione', async (t) => {
  const w = mondo(t, { caps: true });
  const vl = path.join(w.base(), 'state', 'vl');
  const hostRoot = path.join(vl, 'host-v1');
  const vlBin = path.join(w.home, '.local', 'bin', 'vl');
  fs.writeFileSync(vlBin, `#!/bin/sh
if [ "$1" = "--version" ]; then printf 'vl 0.4.0\\n'; exit 0; fi
if [ "$1" = "host" ]; then printf '%s\\n' ${JSON.stringify(STATO_CAPS)}; exit 0; fi
exit 0
`, { mode: 0o755 });
  let n = 0;
  w.cfgBase.ensureTmuxProtection = async () => {
    n += 1;
    if (n !== 3) return;
    fs.renameSync(vl, `${vl}-vecchia`);
    fs.mkdirSync(vl, { mode: 0o700 });
  };
  const fleet = await w.fleet();
  await assert.rejects(fleet.up('CellaPre'), (e) => {
    assert.equal(e.fleetCode, 'HOST_UNRESOLVABLE');
    assert.equal(e.fleetPhase, 'new-session');
    return true;
  });
  assert.equal(fs.existsSync(hostRoot), false);
  assert.equal(fs.readFileSync(w.statoPath, 'utf8').trim(), '');
});

test('runtime: la root compare durante la sonda — rifiuto prima dello spawn', async (t) => {
  const w = mondo(t, { caps: true });
  const hostRoot = path.join(w.base(), 'state', 'vl', 'host-v1');
  const vlBin = path.join(w.home, '.local', 'bin', 'vl');
  fs.writeFileSync(vlBin, `#!/bin/sh
if [ "$1" = "--version" ]; then printf 'vl 0.4.0\\n'; exit 0; fi
printf '%s\\n' "$0 $*" >> ${JSON.stringify(w.vlLog)}
if [ "$1" = "host" ]; then
  mkdir -m 0700 ${JSON.stringify(hostRoot)}
  printf '%s\\n' ${JSON.stringify(STATO_CAPS)}
  exit 0
fi
exit 0
`, { mode: 0o755 });
  const fleet = await w.fleet();
  await assert.rejects(fleet.up('CellaPre'), (e) => {
    assert.equal(e.fleetCode, 'HOST_UNRESOLVABLE');
    assert.equal(e.fleetPhase, 'preflight');
    return true;
  });
  assert.equal(w.tickets.length, 0);
  assert.equal(fs.readFileSync(w.statoPath, 'utf8').trim(), '');
  assert.equal(fs.existsSync(path.join(w.base(), 'host-context.json')), false);
  assert.equal(fs.existsSync(hostRoot), true);
  const righe = fs.readFileSync(w.vlLog, 'utf8').split('\n').filter((r) => r.includes('--server-root'));
  // La sonda di capacita' gira SOLO su una root usa e getta; la root vera, comparsa
  // nel frattempo, viene letta una volta sola dalla barriera dell'abort (prima di
  // sciogliere la claim) con un `host status` e mai altro: nessun host-stop.
  assert.equal(righe.length, 2);
  assert.ok(righe[0].includes('/tmp/nc-vl-cap-'));
  assert.equal(righe[0].includes(hostRoot), false);
  assert.ok(righe[1].includes(' host status '), righe[1]);
  assert.ok(righe[1].includes(hostRoot), righe[1]);
  assert.equal(righe.some((r) => /host-stop|shutdown/.test(r)), false);
});

// --- Identita' owner del nodo PRIMA dello spawn (controprova) ---------------
// Owner assente o di forma non valida: il rifiuto e' un PREFLIGHT visibile,
// prima di riserva/contesto/broker/new-session — zero effetti. Prima del fix
// il fallback `local` portava il lancio fino a sessione creata e ticket
// emesso, rifiutato poi come VL_PEER_UNATTESTED in readiness.

function nessunContesto(home) {
  // Cerca host-context.json ovunque sotto la home: con l'owner assente la
  // base non e' prevedibile (era `local`), quindi si nega per enumerazione.
  const pila = [home];
  while (pila.length) {
    const d = pila.pop();
    let nomi = [];
    try { nomi = fs.readdirSync(d); } catch (_) { continue; }
    for (const n of nomi) {
      const p = path.join(d, n);
      if (n === 'host-context.json') return p;
      try { if (fs.statSync(p).isDirectory()) pila.push(p); } catch (_) {}
    }
  }
  return null;
}

test('runtime reale: owner ASSENTE — up RIFIUTATO in preflight, zero effetti', async (t) => {
  const w = mondo(t, { caps: true, owner: null });
  const fleet = await w.fleet();
  await assert.rejects(fleet.up('CellaPre'), (e) => {
    assert.equal(e.fleetCode, 'NODE_IDENTITY_UNAVAILABLE', 'cause enum stabile');
    assert.equal(e.fleetPhase, 'preflight', 'prima di broker e new-session');
    assert.equal(e.status, 500);
    assert.equal(e.data && e.data.motivo, 'assente', 'motivo bounded');
    return true;
  });
  assert.equal(w.tickets.length, 0, 'zero payload broker: nessuno spawn deliberato');
  assert.equal(fs.readFileSync(w.statoPath, 'utf8').trim(), '', 'zero new-session');
  assert.equal(nessunContesto(w.home), null, 'nessun contesto scritto');
  assert.ok(!fs.existsSync(path.join(w.home, '.nexuscrew', 'vl-cells')),
    'nessuna riserva/lease della root per un lancio non iniziato');
});

test('runtime reale: owner con forma NON valida ("local") — stesso rifiuto preflight', async (t) => {
  const w = mondo(t, { caps: true, owner: 'local' });
  const fleet = await w.fleet();
  await assert.rejects(fleet.up('CellaPre'), (e) => {
    assert.equal(e.fleetCode, 'NODE_IDENTITY_UNAVAILABLE');
    assert.equal(e.fleetPhase, 'preflight');
    assert.equal(e.data && e.data.motivo, 'forma', 'non hex32');
    return true;
  });
  assert.equal(w.tickets.length, 0, 'zero payload broker');
  assert.equal(fs.readFileSync(w.statoPath, 'utf8').trim(), '', 'zero new-session');
  assert.equal(nessunContesto(w.home), null, 'nessun contesto scritto');
  assert.ok(!fs.existsSync(path.join(w.home, '.nexuscrew', 'vl-cells')),
    'nessuna riserva/lease della root');
});

test('runtime reale: owner risolto da FUNZIONE — up ok e UN solo valore ovunque', async (t) => {
  const w = mondo(t, { caps: true, owner: () => OWNER_INSTANCE_ID });
  const fleet = await w.fleet();
  const res = await fleet.up('CellaPre');
  assert.equal(res.ok, true, "la forma funzione dell'owner si risolve una volta");
  assert.equal(w.tickets.length, 1);
  // Il valore qualificato nel preflight e' quello che indirizza root, pin e
  // registrazione: il contesto sta nella base DERIVATA da quell'owner.
  const ctx = JSON.parse(fs.readFileSync(
    path.join(vlCellBaseDir(w.home, OWNER_INSTANCE_ID, 'CellaPre'), 'host-context.json'), 'utf8'));
  assert.equal(ctx.version, 2);
  assert.deepEqual(ctx.hostIdentity, IDENTITA_ATTESTATA, 'la tuple attestata e del peer host, non di un nodeId');
});

// --- Socket di controllo che non entra in sun_path --------------------------
// Una home dove il socket non entra nemmeno col nome corto della cartella:
// l'up e' RIFIUTATO in preflight, prima di claim, contesto, broker e
// new-session — zero effetti — con la causa chiusa e i byte misurati, invece
// di un lancio che muore dopo la sessione su un host che vl non puo' aprire.
// L'eccezione per i test la inietta il costruttore dei test con
// setVlSocketRefusalExceptionForTestsOnly, mai l'ambiente: il primo test la
// toglie (l'harness ne ha messa una in questo processo), il secondo la mette.

test('runtime reale: socket non entrante nemmeno col nome corto — up RIFIUTATO in preflight, zero effetti', async (t) => {
  // Dodici caratteri in piu' di `home`: sotto qualsiasi TMPDIR la home e' di
  // almeno 37 byte, oltre i 35 che il solo hash tollera.
  const w = mondo(t, { caps: true, nomeHome: 'h'.repeat(12) });
  const fit = vlCellSocketFit(w.home, OWNER_INSTANCE_ID, 'CellaPre');
  assert.equal(fit.ok, false, 'precondizione: con questa home il socket non entra nemmeno col solo hash');
  // Come nel demone: nessuna eccezione. In coda si rimette quella dell'harness.
  const eccezionePrima = setVlSocketRefusalExceptionForTestsOnly(null);
  t.after(() => setVlSocketRefusalExceptionForTestsOnly(eccezionePrima));
  const fleet = await w.fleet();
  await assert.rejects(fleet.up('CellaPre'), (e) => {
    assert.equal(e.fleetCode, 'VL_SOCKET_PATH_TOO_LONG', 'cause enum stabile');
    assert.equal(e.fleetPhase, 'preflight', 'prima di claim, contesto, broker e new-session');
    assert.equal(e.status, 500);
    assert.deepEqual(e.data, { bytes: fit.bytes, limit: fit.limit }, 'i byte misurati e il limite: numeri, nient\'altro');
    assert.match(e.message, /socket di controllo vl della cella CellaPre/);
    return true;
  });
  assert.equal(w.tickets.length, 0, 'zero payload broker: nessuno spawn deliberato');
  assert.equal(fs.readFileSync(w.statoPath, 'utf8').trim(), '', 'zero new-session');
  assert.equal(nessunContesto(w.home), null, 'nessun contesto scritto');
  assert.ok(!fs.existsSync(path.join(w.home, '.nexuscrew', 'vl-cells')),
    'nessuna cartella della cella per un lancio non iniziato');
});

test('runtime reale: la stessa home con l\'eccezione iniettata dal costruttore dei test — il rifiuto si spegne, la cartella e\' il solo hash e l\'up arriva in fondo', async (t) => {
  // L'eccezione la mette il test, con una chiamata: era quella dell'harness, in coda si rimette.
  const eccezionePrima = setVlSocketRefusalExceptionForTestsOnly(() => true);
  t.after(() => setVlSocketRefusalExceptionForTestsOnly(eccezionePrima));
  const w = mondo(t, { caps: true, nomeHome: 'h'.repeat(12) });
  assert.equal(vlCellSocketFit(w.home, OWNER_INSTANCE_ID, 'CellaPre').ok, false, 'la stessa home del rifiuto');
  const fleet = await w.fleet();
  const res = await fleet.up('CellaPre');
  assert.equal(res.ok, true, 'con l\'eccezione iniettata il preflight non rifiuta');
  assert.equal(w.tickets.length, 1);
  // La cartella della cella, col solo hash, e' quella da cui i lettori
  // riprendono il contesto del lancio.
  const base = w.base();
  assert.match(path.basename(base), /^[a-f0-9]{10}$/, 'la cartella della cella e il solo hash');
  const ctx = JSON.parse(fs.readFileSync(path.join(base, 'host-context.json'), 'utf8'));
  assert.equal(ctx.version, 2);
});

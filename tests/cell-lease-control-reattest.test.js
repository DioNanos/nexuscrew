'use strict';
// Riarmo provato del canale di controllo di stop dopo il riavvio del demone.
//
// Lo scenario e' quello del servizio ripartito con la cella accesa: il
// supervisore vivo riconnette con un proof valido, il lease torna live, ma il
// controllo si armava solo al lancio e viveva in memoria: la cella restava
// «unqualified» fino al rilancio (nessuna fermata cooperativa). Il legame del
// lancio {launchId, hash del token, epoca} e' ora persistito accanto al bound,
// e riarma il controllo SOLO con tutte le prove: proof HMAC e bound di grazia
// (i cancelli di oggi), legame autentico, stesso launchEpoch, record su disco
// del lancio col supervisore vivo dalla stessa nascita (letto dal runtime).
// In ogni altro caso resta unqualified come prima.
const { test } = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const controlProtocol = require('../lib/fleet/control-protocol.js');
const { atomicWrite, loadDefinitions } = require('../lib/fleet/definitions.js');
const { createBuiltinRuntime, barrieraDownIncerto } = require('../lib/fleet/runtime.js');
const { createLaunchBroker } = require('../lib/fleet/launch-broker.js');
const {
  createLeaseManager, leaseStateDir, cellStateFile,
} = require('../lib/fleet/cell-lease-server.js');

const CELLA = 'Dev';
const LANCIO = 'a1b2c3d4e5f60718';
const TOKEN = 's'.repeat(32);
const HASH = crypto.createHash('sha256').update(TOKEN, 'utf8').digest('hex');

// Coppia server/client su un server TCP throwaway: lato "server" passato al
// manager come connessione broker one-shot, lato "client" per scrivere/EOF.
function pair() {
  return new Promise((resolve, reject) => {
    let pending = null;
    const srv = net.createServer((sock) => {
      pending = sock;
    });
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      const client = net.createConnection(port, '127.0.0.1', () => {
        const wait = () => {
          if (pending) { srv.close(() => {}); resolve({ serverSide: pending, client }); }
          else setTimeout(wait, 2);
        };
        wait();
      });
      client.once('error', reject);
    });
  });
}

// Il timeout e' una guardia di liveness, non un'asserzione sul tempo: il
// messaggio o arriva (loopback in-process) o non arriva mai (difetto).
function recv(client, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const to = setTimeout(() => { cleanup(); reject(new Error('recv timeout')); }, timeoutMs);
    function cleanup() { clearTimeout(to); client.removeListener('data', on); }
    function on(chunk) {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let msg; try { msg = JSON.parse(line); } catch (_) { continue; }
        if (!predicate || predicate(msg)) { cleanup(); resolve(msg); }
      }
    }
    client.on('data', on);
  });
}

// Una cella col controllo ARMATO nella prima vita del demone: traccia,
// armamento al lancio, attacco iniziale e un refresh con ACK (il proof che il
// supervisore detiene). Torna il mondo e l'epoca aperta dalla connessione.
async function cellaArmata(seams = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'celllease-reattest-'));
  const clock = { t: 10_000 };
  const stateFile = cellStateFile({ leaseStateDir: leaseStateDir({ home }) }, CELLA);
  const mgr = createLeaseManager({ home, log: () => {} }, { now: () => clock.t, ...seams });
  const info = await mgr.track(CELLA);
  assert.ok(mgr.armControl(CELLA, { launchId: LANCIO, token: TOKEN }), 'armamento al lancio');
  const { serverSide, client } = await pair();
  assert.equal(mgr.attachInitial(CELLA, serverSide, { generation: 0 }), true, 'attacco iniziale');
  clock.t = 12_000;
  client.write(`${JSON.stringify({ type: 'refresh' })}\n`);
  const ack = await recv(client, (m) => m.type === 'ack');
  assert.ok(ack && ack.proof, 'il refresh risponde con ACK e proof');
  const epoca = mgr.controlEpoch(CELLA);
  try { client.destroy(); } catch (_) {}
  return { home, clock, stateFile, mgr, info, proof: ack.proof, epoca, platform: seams.platform };
}

// Il riavvio del demone: manager chiuso e ricreato sulla stessa installazione,
// boot di produzione. Il runtime registra qui la prova del record di lancio.
function dopoIlRiavvio(m, provaLancio, extra = {}) {
  try { m.mgr.close(); } catch (_) {}
  const { cfg: cfgExtra, ...seamsExtra } = extra || {};
  const seams = { now: () => m.clock.t, ...seamsExtra };
  if (m.platform) seams.platform = m.platform;
  const mgr = createLeaseManager({ home: m.home, log: () => {}, ...(cfgExtra || {}) }, seams);
  m.mgr = mgr;
  assert.equal(typeof mgr.registraProvaLancio, 'function',
    'il manager espone la registrazione della prova del lancio');
  if (provaLancio) mgr.registraProvaLancio(provaLancio);
  return mgr;
}

// La riconnessione del supervisore allo endpoint stabile: scrive il messaggio
// e risolve alla prima risposta, tenendo il client per i frame di controllo.
function riconnetti(stablePath, msg) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(stablePath, () => {
      client.write(`${JSON.stringify(msg)}\n`);
    });
    client.once('error', reject);
    recv(client, () => true).then((reply) => resolve({ client, reply }), reject);
  });
}

function idRichiesta() { return crypto.randomBytes(8).toString('hex'); }

// Un frame coordinatore -> NC di epoca data, con la prova del token di lancio.
function frameAck(epoca, tokenHash = HASH) {
  return `${JSON.stringify({
    op: 'prepare-ack', requestId: idRichiesta(), launchId: LANCIO, epoch: epoca,
    payload: { stopRequestId: idRichiesta(), tokenHash },
  })}\n`;
}

function ascolta(mgr) {
  const ammessi = [];
  mgr.ascoltaControl((cellId, frame) => { ammessi.push({ cellId, frame }); });
  return ammessi;
}

// Attesa limitata di una condizione: guardia di liveness, non un'asserzione
// sul tempo (loopback in-process: pochi ms, oppure mai).
function attendi(condizione, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const fine = Date.now() + timeoutMs;
    const tick = () => {
      if (condizione()) return resolve();
      if (Date.now() >= fine) return reject(new Error('attesa scaduta'));
      setTimeout(tick, 5);
    };
    tick();
  });
}

function pausa(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function leggiState(m) { return JSON.parse(fs.readFileSync(m.stateFile, 'utf8')); }

function scriviState(m, dato) {
  fs.writeFileSync(m.stateFile, JSON.stringify(dato), { mode: 0o600 });
}

function pulisci(m) {
  try { m.mgr.close(); } catch (_) {}
  try { fs.rmSync(m.home, { recursive: true, force: true }); } catch (_) {}
}

// ── nessun riarmo differito, tag solo se armato, barriere ──
const SESSIONE = 'cloud-Dev';
const BOOT = '00112233-4455-6677-8899-aabbccddeeff';
const PIDNS = '4026531838';

// Il runtime VERO su una radice di file, col lease server sostituito da un
// doppio che cattura le funzioni che il runtime gli registra. Nessun lancio:
// il record v2 di un lancio attestato si scrive a mano. Senza radice ne crea
// una; con la radice è «un runtime nuovo sugli stessi file».
function creaRuntimeSu(filesRoot) {
  const root = filesRoot
    ? path.dirname(path.dirname(filesRoot))
    : fs.mkdtempSync(path.join(os.tmpdir(), 'celllease-reattest-rt-'));
  const home = path.join(root, 'home');
  const radice = filesRoot || path.join(home, 'NexusFiles');
  const cwd = path.join(home, CELLA);
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(radice, { recursive: true });
  fs.mkdirSync(path.join(home, '.nexuscrew', 'run'), { recursive: true, mode: 0o700 });
  const defsPath = path.join(root, 'defs.json');
  atomicWrite(defsPath, {
    schemaVersion: 1,
    engines: [{ id: 'cat', label: 'Cat', rc: false, command: '/bin/cat', args: [], env: {}, promptMode: 'flag', promptFlag: '--prompt' }],
    cells: [{ id: CELLA, engine: 'cat', tmuxSession: SESSIONE, cwd }],
  });
  const defs = loadDefinitions(defsPath);
  const broker = createLaunchBroker({ home });
  let provaFn = null;
  let marcaturaFn = null;
  const rt = createBuiltinRuntime({
    cfg: {
      activityHooks: false, launchReadyMs: 0, filesRoot: radice, log: () => {}, vlLaunchCooldownMs: 0, env: {},
      identitaNodoKernel: () => ({ bootId: BOOT, pidNamespaceInode: PIDNS }),
    },
    home,
    defsPath,
    tmuxBin: '/bin/tmux',
    readonly: () => false,
    identityOwnerInstanceId: 'ab'.repeat(16),
    launchBroker: {
      issue: async (payload) => broker.issue(payload),
      revoke: async (nonce) => broker.revoke(nonce),
    },
    boot: defs,
    ensureProtection: () => { throw new Error('nessun lancio in questo test'); },
    leaseManager: {
      registraProvaLancio: (fn) => { provaFn = fn; },
      registraMarcaturaIncerto: (fn) => { marcaturaFn = fn; },
    },
    leggiIdentitaProc: () => ({ esito: 'presente', nascita: 4321 }),
  });
  const fileRecord = path.join(radice, 'launch-targets', `${SESSIONE}.json`);
  return {
    filesRoot: radice, fileRecord,
    prova: () => provaFn,
    marcatura: () => marcaturaFn,
    leggeRecord: () => JSON.parse(fs.readFileSync(fileRecord, 'utf8')),
    pulisci() {
      try { rt.shutdown(); } catch (_) {}
      try { broker.close(); } catch (_) {}
      try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
    },
  };
}

// Il record v2 di un lancio in fase attestata, con l'identità completa del nodo.
function scriviRecordLancio(w, campi = {}) {
  fs.mkdirSync(path.dirname(w.fileRecord), { recursive: true });
  fs.writeFileSync(w.fileRecord, JSON.stringify({
    version: 2, phase: 'attested', launchId: LANCIO, family: 'other', session: SESSIONE,
    cellId: CELLA, tmuxSocket: '/tmp/celllease-reattest/default', daemonInc: 'prova',
    ownerInstanceId: 'ab'.repeat(16), bootId: BOOT, pidNs: PIDNS, identity: { v: 1, platform: process.platform },
    sessionId: '$7', windowId: '@1', paneId: '%3',
    serverPid: 4242, serverStarttime: 1234.5, holdPid: null, holdStarttime: null,
    panePid: 777, paneStarttime: 4321,
    ...campi,
  }));
}

// Le righe del diario della lease come eventi.
function eventiLease(righe) {
  return righe.map((r) => {
    const i = String(r).indexOf('{');
    try { return JSON.parse(String(r).slice(i)); } catch (_) { return null; }
  }).filter(Boolean);
}

async function riconnessioneDopoRiavvio(m, provaLancio, extra) {
  const mgr = dopoIlRiavvio(m, provaLancio, extra);
  await mgr.boot();
  assert.equal(mgr.status(CELLA).state, 'none', 'fail-closed: nessun lease sopravvive al riavvio');
  assert.equal(mgr.controlArmato(CELLA), false, 'alla riacensione il controllo e\' disarmato');
  m.clock.t = 20_000;
  return { mgr, ...(await riconnetti(m.info.stablePath, { type: 'reconnect', generation: 0, proof: m.proof })) };
}

test('dopo il riavvio il supervisore vivo che riconnette col proof torna attestato: controllo riarmato, epoca da quella salvata, prepare-ack ammesso', async () => {
  const m = await cellaArmata();
  try {
    assert.equal(m.epoca, 1, 'la prima connessione apre l\'epoca 1');
    assert.equal(leggiState(m).control.epoch, 1, 'il legame su disco segue l\'epoca');
    assert.equal(leggiState(m).control.tokenHash, HASH, 'sul disco l\'hash del token, mai il token');
    assert.equal(JSON.stringify(leggiState(m)).includes(TOKEN), false, 'il token non sta su disco');
    const { mgr, client, reply } = await riconnessioneDopoRiavvio(m, (cellId, launchId) => {
      assert.equal(cellId, CELLA, 'la prova riguarda questa cella');
      assert.equal(launchId, LANCIO, 'la prova riguarda il lancio del legame');
      return true;
    });
    try {
      assert.equal(reply.type, 'lease', 'la riconnessione ricostruisce il lease');
      assert.equal(mgr.status(CELLA).state, 'live');
      assert.equal(mgr.controlArmato(CELLA), true, 'controllo riarmato dal legame persistito');
      assert.equal(mgr.controlConnesso(CELLA), true, 'sulla connessione appena ribindata');
      assert.equal(mgr.controlLaunchId(CELLA), LANCIO, 'legato al lancio persistito');
      assert.equal(mgr.controlEpoch(CELLA), 2, 'l\'epoca riparte da quella salvata, mai da 1');
      const ammessi = ascolta(mgr);
      client.write(frameAck(2));
      await attendi(() => ammessi.length === 1);
      assert.equal(ammessi[0].cellId, CELLA);
      assert.equal(ammessi[0].frame.op, 'prepare-ack');
      assert.equal(leggiState(m).control.epoch, 2, 'il legame su disco porta l\'epoca nuova');
    } finally { try { client.destroy(); } catch (_) {} }
  } finally { pulisci(m); }
});

test('dopo il riarmo un frame con un\'epoca piu bassa di quella corrente e scartato; quello dell\'epoca corrente passa', async () => {
  const m = await cellaArmata();
  try {
    const { mgr, client, reply } = await riconnessioneDopoRiavvio(m, () => true);
    try {
      assert.equal(reply.type, 'lease');
      assert.equal(mgr.controlEpoch(CELLA), 2);
      const ammessi = ascolta(mgr);
      client.write(frameAck(1));
      await pausa(150);
      assert.equal(ammessi.length, 0, 'l\'epoca 1, sotto la corrente, non e\' autoritativa');
      client.write(frameAck(2));
      await attendi(() => ammessi.length === 1);
      assert.equal(ammessi[0].frame.epoch, 2);
    } finally { try { client.destroy(); } catch (_) {} }
  } finally { pulisci(m); }
});

for (const [nome, prova] of [
  ['diversa', () => false],
  ['illeggibile', () => { throw new Error('record illeggibile'); }],
]) {
  test(`dopo il riavvio con un\'incarnazione ${nome} del supervisore la riconnessione ridà il lease ma il controllo resta disarmato`, async () => {
    const m = await cellaArmata();
    try {
      const { mgr, client, reply } = await riconnessioneDopoRiavvio(m, prova);
      try {
        assert.equal(reply.type, 'lease', 'il lease si ripristina come prima');
        assert.equal(mgr.controlArmato(CELLA), false, 'nessuna prova del supervisore, nessun riarmo');
        assert.equal(mgr.controlLaunchId(CELLA), null);
        const ammessi = ascolta(mgr);
        client.write(frameAck(1));
        await pausa(150);
        assert.equal(ammessi.length, 0, 'i frame del coordinatore non sono ammessi');
      } finally { try { client.destroy(); } catch (_) {} }
    } finally { pulisci(m); }
  });
}

test('dopo il riavvio senza la prova del record registrata il controllo resta disarmato', async () => {
  const m = await cellaArmata();
  try {
    const { mgr, client, reply } = await riconnessioneDopoRiavvio(m, null);
    try {
      assert.equal(reply.type, 'lease');
      assert.equal(mgr.controlArmato(CELLA), false, 'nessun lettore del record, nessun riarmo');
    } finally { try { client.destroy(); } catch (_) {} }
  } finally { pulisci(m); }
});

test('un hash alterato nel file per cella non riarma nulla: resta unqualified', async () => {
  const m = await cellaArmata();
  try {
    const dato = leggiState(m);
    assert.equal(dato.control.tokenHash, HASH);
    dato.control.tokenHash = '0'.repeat(64);
    scriviState(m, dato);
    const { mgr, client, reply } = await riconnessioneDopoRiavvio(m, () => true);
    try {
      assert.equal(reply.type, 'lease');
      assert.equal(mgr.controlArmato(CELLA), false, 'un legame non autentico non riarma');
      assert.equal(leggiState(m).control, undefined, 'il legame non autentico non si riscrive');
      const ammessi = ascolta(mgr);
      client.write(frameAck(1));
      client.write(frameAck(1, '0'.repeat(64)));
      await pausa(150);
      assert.equal(ammessi.length, 0, 'nemmeno l\'hash alterato apre il canale');
    } finally { try { client.destroy(); } catch (_) {} }
  } finally { pulisci(m); }
});

test('dopo il riavvio una riconnessione oltre il bound di grazia e negata e il controllo resta disarmato', async () => {
  const m = await cellaArmata();
  try {
    const mgr = dopoIlRiavvio(m, () => true);
    await mgr.boot();
    m.clock.t = leggiState(m).graceDeadline + 1;
    let esito = null;
    try {
      const { client, reply } = await riconnetti(m.info.stablePath, { type: 'reconnect', generation: 0, proof: m.proof });
      esito = reply.type;
      try { client.destroy(); } catch (_) {}
    } catch (e) { esito = `errore: ${e && e.message}`; }
    assert.equal(esito, 'deny', 'oltre il bound la riconnessione e\' negata');
    assert.equal(mgr.controlArmato(CELLA), false);
    assert.equal(mgr.status(CELLA).state, 'none');
  } finally { pulisci(m); }
});

for (const piattaforma of ['linux', 'android']) {
  test(`su ${piattaforma}, senza legame persistito, dopo il riavvio tutto come prima: lease vivo, controllo disarmato, epoca da 1`, async () => {
    const m = await cellaArmata({ platform: piattaforma });
    try {
      const dato = leggiState(m);
      delete dato.control;
      scriviState(m, dato);
      const { mgr, client, reply } = await riconnessioneDopoRiavvio(m, () => true);
      try {
        assert.equal(reply.type, 'lease');
        assert.equal(mgr.status(CELLA).state, 'live');
        assert.equal(mgr.controlArmato(CELLA), false);
        assert.equal(mgr.controlEpoch(CELLA), 1, 'senza legame l\'epoca conta da 1 come prima');
        assert.equal(leggiState(m).control, undefined, 'nessun legame viene inventato');
      } finally { try { client.destroy(); } catch (_) {} }
    } finally { pulisci(m); }
  });

  test(`su ${piattaforma}, col legame e tutte le prove, il controllo riarma come su ogni altra piattaforma`, async () => {
    const m = await cellaArmata({ platform: piattaforma });
    try {
      const { mgr, client, reply } = await riconnessioneDopoRiavvio(m, () => true);
      try {
        assert.equal(reply.type, 'lease');
        assert.equal(mgr.controlArmato(CELLA), true);
        assert.equal(mgr.controlEpoch(CELLA), 2);
        const ammessi = ascolta(mgr);
        client.write(frameAck(2));
        await attendi(() => ammessi.length === 1);
      } finally { try { client.destroy(); } catch (_) {} }
    } finally { pulisci(m); }
  });
}

test('la revoca a fine lancio toglie il legame dal file per cella', async () => {
  const m = await cellaArmata();
  try {
    assert.ok(leggiState(m).control, 'legame persistito al lancio');
    assert.equal(m.mgr.revokeControl(CELLA), true);
    assert.equal(leggiState(m).control, undefined, 'nessun legame dopo la revoca');
    assert.equal(m.mgr.controlArmato(CELLA), false);
  } finally { pulisci(m); }
});

test('il verificatore si arma da un hash gia calcolato e le epoche ripartono da quella data', () => {
  const v = controlProtocol.creaVerificatore();
  assert.equal(v.armaDaHash(HASH), HASH);
  assert.equal(v.hash, HASH);
  assert.equal(v.verifica(HASH), true);
  assert.equal(v.verifica('0'.repeat(64)), false);
  assert.throws(() => v.armaDaHash('non-hex'), 'forma rifiutata');
  assert.throws(() => v.armaDaHash(HASH.slice(0, 63)), 'lunghezza rifiutata');
  v.revoca();
  assert.equal(v.hash, '', 'la revoca azzera anche il verificatore nato da un hash');
  const e = controlProtocol.creaEpoche(4);
  assert.equal(e.nuova(), 5, 'le epoche ripartono da quella data');
  assert.equal(e.autoritativo(5), true);
  assert.equal(e.autoritativo(4), false);
  assert.equal(controlProtocol.creaEpoche().nuova(), 1, 'senza partenza contano da 1 come prima');
});

// Expiry, durable revocation, boot, and control epochs.
// Ogni test dice con la sua asserzione quale difetto copre; i nomi delle
// asserzioni sono anche la lettura del rosso.

test('la grazia si rivalida DOPO la prova: una prova che consuma il bound non riarma e non rinnova nulla', async () => {
  const m = await cellaArmata();
  try {
    const scadenza = leggiState(m).graceDeadline;
    const { mgr, client, reply } = await riconnessioneDopoRiavvio(m, () => {
      m.clock.t = scadenza + 1; // la prova sincrona (record, ps) consuma il bound
      return true;
    });
    try {
      assert.equal(reply.type, 'deny', 'oltre il bound riletto dopo la prova la riconnessione e\' negata');
    } finally { try { client.destroy(); } catch (_) {} }
    assert.equal(mgr.controlArmato(CELLA), false, 'nessun armamento su un bound gia consumato');
    assert.equal(mgr.status(CELLA).state, 'none');
    assert.equal(leggiState(m).graceDeadline, scadenza, 'il bound non viene rinnovato');
    assert.equal(leggiState(m).control.epoch, 1, 'il legame resta quello del lancio');
  } finally { pulisci(m); }
});

test('la revoca e durevole: con una scrittura fallita resta da completare, si ritenta, e finche resta il controllo non si riarma', async () => {
  const m = await cellaArmata();
  try {
    let writeFail = true;
    const fakeFs = {
      ...fs,
      writeFileSync(...args) {
        if (writeFail) throw new Error('disk full');
        return fs.writeFileSync(...args);
      },
    };
    const mgr = dopoIlRiavvio(m, () => true, { fs: fakeFs });
    await mgr.boot();
    assert.ok(leggiState(m).control, 'il legame del lancio e su disco');
    assert.equal(mgr.revokeControl(CELLA), false, 'una revoca non divenuta durevole lo dice');
    assert.ok(leggiState(m).control, 'la scrittura fallita lascia il legame su disco');
    assert.equal(mgr.controlArmato(CELLA), false, 'in memoria il controllo e disarmato lo stesso');
    writeFail = false;
    assert.equal(mgr.revokeControl(CELLA), true, 'una revoca successiva ripete la scrittura e riesce');
    assert.equal(leggiState(m).control, undefined, 'il legame revocato sparisce dal disco senza aspettare una riconnessione');
    m.clock.t = 20_000;
    const { client, reply } = await riconnetti(m.info.stablePath, { type: 'reconnect', generation: 0, proof: m.proof });
    try {
      assert.equal(reply.type, 'lease', 'il lease si ripristina come prima');
      assert.equal(mgr.controlArmato(CELLA), false, 'un controllo revocato non si riarma dal legame rimasto su disco');
      assert.equal(leggiState(m).control, undefined, 'il disco resta senza legame anche dopo la riconnessione');
    } finally { try { client.destroy(); } catch (_) {} }
    assert.equal(mgr.revokeControl(CELLA), true, 'revoca completata: l\'esito e confermato');
    assert.equal(leggiState(m).control, undefined);
  } finally { pulisci(m); }
});

test('una riconnessione arrivata senza prova registrata non riarma, e una registrazione successiva non arma: nessun riarmo differito', async () => {
  const m = await cellaArmata();
  try {
    const { mgr, client, reply } = await riconnessioneDopoRiavvio(m, null);
    try {
      assert.equal(reply.type, 'lease');
      assert.equal(mgr.controlArmato(CELLA), false, 'senza prova registrata niente riarmo');
      mgr.registraProvaLancio(() => true);
      assert.equal(mgr.controlArmato(CELLA), false, 'la registrazione tardiva non arma: la prova va registrata prima degli endpoint');
      assert.equal(mgr.controlLaunchId(CELLA), null);
      const ammessi = ascolta(mgr);
      client.write(frameAck(1));
      await pausa(150);
      assert.equal(ammessi.length, 0, 'nessun frame ammesso');
    } finally { try { client.destroy(); } catch (_) {} }
  } finally { pulisci(m); }
});

test('il tag control-rearmed si scrive solo se il controllo e armato dopo il bind', async () => {
  const righe = [];
  // (1) il bind non persiste il legame: il controllo si disarma, niente tag.
  const m = await cellaArmata();
  try {
    const fakeFs = {
      ...fs,
      writeFileSync(...args) {
        if (String(args[1]).includes('"epoch":2')) throw new Error('disk full');
        return fs.writeFileSync(...args);
      },
    };
    const { client } = await riconnessioneDopoRiavvio(m, () => true, { fs: fakeFs, cfg: { leaseLog: (riga) => righe.push(riga) } });
    try { client.destroy(); } catch (_) {}
    try { m.mgr.close(); } catch (_) {}
    const eventi = eventiLease(righe);
    assert.ok(eventi.some((e) => e.event === 'reconnected'), 'il diario della lease riceve la riconnessione');
    assert.equal(eventi.some((e) => e.tag === 'control-rearmed'), false, 'nessun tag se il controllo non e rimasto armato');
  } finally { pulisci(m); }
  // (2) riarmo riuscito: il tag c'e.
  righe.length = 0;
  const n = await cellaArmata();
  try {
    const { mgr, client } = await riconnessioneDopoRiavvio(n, () => true, { cfg: { leaseLog: (riga) => righe.push(riga) } });
    try { assert.equal(mgr.controlArmato(CELLA), true); } finally { try { client.destroy(); } catch (_) {} }
    try { n.mgr.close(); } catch (_) {}
    const eventi = eventiLease(righe);
    assert.equal(eventi.some((e) => e.event === 'reconnected' && e.tag === 'control-rearmed'), true, 'il tag c\'e con il controllo armato');
  } finally { pulisci(n); }
});

test('barriera (a): se la marcatura incerta del down non si scrive, la barriera e la revoca del legame e al riavvio non c\'e riarmo', async () => {
  const w = creaRuntimeSu();
  scriviRecordLancio(w);
  const m = await cellaArmata();
  try {
    assert.equal(typeof w.prova(), 'function', 'il runtime consegna la prova del lancio');
    m.mgr.registraProvaLancio(w.prova());
    const esito = barrieraDownIncerto({
      marcaIncerto: () => false, // la scrittura del record fallisce
      root: w.filesRoot, sessione: SESSIONE,
      revokeControl: () => m.mgr.revokeControl(CELLA),
    });
    assert.deepEqual(esito, { marcato: false, revocato: true }, 'la marcatura non c\'e, la seconda scrittura tiene');
    assert.equal(leggiState(m).control, undefined, 'il legame e tolto dal disco');
    assert.equal(w.leggeRecord().incerto, undefined, 'il record non e marcato: la sua scrittura e fallita');
    // RIAVVVIO: manager e runtime nuovi sugli stessi file.
    const w2 = creaRuntimeSu(w.filesRoot);
    const { mgr, client, reply } = await riconnessioneDopoRiavvio(m, w2.prova());
    try {
      assert.equal(reply.type, 'lease', 'il lease si ripristina come prima');
      assert.equal(mgr.controlArmato(CELLA), false, 'senza legame sul disco non c\'e riarmo');
    } finally { try { client.destroy(); } catch (_) {} }
  } finally { pulisci(m); w.pulisci(); }
});

test('barriera (b): se la revoca non si scrive, la barriera e la marcatura incerta del record e al riavvio non c\'e riarmo', async () => {
  const w = creaRuntimeSu();
  scriviRecordLancio(w);
  const m = await cellaArmata();
  try {
    assert.equal(typeof w.marcatura(), 'function', 'il runtime consegna al lease server la marcatura del record');
    const senzaScritture = { ...fs, writeFileSync() { throw new Error('disk full'); } };
    // Manager nuovo sullo stesso disco, con la scrittura che fallisce.
    const mgr = dopoIlRiavvio(m, w.prova(), { fs: senzaScritture });
    await mgr.boot();
    assert.equal(typeof mgr.registraMarcaturaIncerto, 'function', 'il lease server accetta la marcatura del record');
    mgr.registraMarcaturaIncerto(w.marcatura());
    assert.equal(mgr.revokeControl(CELLA), true, 'la revoca e dura: lo dice perche\' la barriera e scritta altrove');
    assert.ok(leggiState(m).control, 'il legame e rimasto sul disco: la sua scrittura e fallita');
    assert.equal(w.leggeRecord().incerto, true, 'il record del lancio e marcato incerto');
    // RIAVVVIO: manager e runtime nuovi sugli stessi file.
    const w2 = creaRuntimeSu(w.filesRoot);
    const r = await riconnessioneDopoRiavvio(m, w2.prova());
    try {
      assert.equal(r.reply.type, 'lease');
      assert.equal(r.mgr.controlArmato(CELLA), false, 'col record incerto non c\'e riarmo, anche col legame ancora sul disco');
    } finally { try { r.client.destroy(); } catch (_) {} }
  } finally { pulisci(m); w.pulisci(); }
});

test('la marcatura per barriera tocca solo il record del lancio revocato', () => {
  const w = creaRuntimeSu();
  try {
    assert.equal(typeof w.marcatura(), 'function', 'il runtime consegna la marcatura del record');
    scriviRecordLancio(w, { launchId: 'ff'.repeat(8) }); // un ALTRO lancio
    assert.equal(w.marcatura()(CELLA, LANCIO), false, 'un record di un altro lancio non si tocca');
    assert.equal(w.leggeRecord().incerto, undefined);
    fs.rmSync(w.fileRecord);
    assert.equal(w.marcatura()(CELLA, LANCIO), false, 'senza record non c\'e nulla da marcatura');
  } finally { w.pulisci(); }
});

test('il contatore persistito non torna indietro: dopo due riavvii un bind senza riarmo lascia il legame sull\'epoca gia salvata', async () => {
  const m = await cellaArmata();
  try {
    const primo = await riconnessioneDopoRiavvio(m, () => true);
    try {
      assert.equal(primo.reply.type, 'lease');
      assert.equal(primo.mgr.controlEpoch(CELLA), 2);
    } finally { try { primo.client.destroy(); } catch (_) {} }
    const salvato = leggiState(m).control;
    assert.equal(salvato.epoch, 2);
    const { mgr, client, reply } = await riconnessioneDopoRiavvio(m, () => false);
    try {
      assert.equal(reply.type, 'lease', 'il lease si ripristina lo stesso');
      assert.equal(mgr.controlArmato(CELLA), false);
      assert.deepEqual(leggiState(m).control, salvato, 'il legame autentico non si riscrive da un\'epoca piu bassa');
    } finally { try { client.destroy(); } catch (_) {} }
  } finally { pulisci(m); }
});

test('l\'epoca si espone solo dopo essere stata persistita: se la scrittura del legame fallisce il controllo non si arma', async () => {
  const m = await cellaArmata();
  try {
    const fakeFs = {
      ...fs,
      writeFileSync(...args) {
        if (String(args[1]).includes('"epoch":2')) throw new Error('disk full');
        return fs.writeFileSync(...args);
      },
    };
    const { mgr, client, reply } = await riconnessioneDopoRiavvio(m, () => true, { fs: fakeFs });
    try {
      assert.equal(reply.type, 'lease', 'il lease si ripristina lo stesso');
      assert.equal(mgr.controlArmato(CELLA), false, 'nessuna epoca esposta senza legame persistito');
      assert.equal(leggiState(m).control.epoch, 1, 'su disco resta il legame dell\'epoca precedente');
      const ammessi = ascolta(mgr);
      client.write(frameAck(2));
      client.write(frameAck(1));
      await pausa(150);
      assert.equal(ammessi.length, 0, 'senza armamento nessun frame e ammesso');
    } finally { try { client.destroy(); } catch (_) {} }
  } finally { pulisci(m); }
});

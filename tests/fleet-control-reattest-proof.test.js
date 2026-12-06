'use strict';
// La prova del lancio che il runtime consegna al lease server per il riarmo
// del canale di controllo di stop dopo il riavvio del demone: il record su
// disco della sessione di questa cella nomina quel lancio, e' in fase
// attestata, e il supervisore registrato vive con la stessa nascita, letta
// dallo stesso lettore del riaggancio del canale tmux.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicWrite, loadDefinitions } = require('../lib/fleet/definitions.js');
const { createBuiltinRuntime } = require('../lib/fleet/runtime.js');
const { createLaunchBroker } = require('../lib/fleet/launch-broker.js');
const { createBuiltinFleet } = require('../lib/fleet/builtin.js');

const CELLA = 'CellaPro';
const SESSIONE = 'cloud-CellaPro';
const LANCIO = 'a1b2c3d4e5f60718';
const NASCITA = 4321;
const BOOT = '00112233-4455-6677-8899-aabbccddeeff';
const PIDNS = '4026531838';

// Il mondo del test: HOME, root dei file, definizioni e broker VERO sotto
// mkdtemp. Nessun lancio: il record si scrive a mano. Il lease server e' un
// doppio che cattura la funzione che il runtime gli registra.
function creaMondo(leggiIdentitaProc) {
  const nodo = { val: { bootId: BOOT, pidNamespaceInode: PIDNS } };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-reattest-proof-'));
  const home = path.join(root, 'home');
  const cwd = path.join(home, CELLA);
  fs.mkdirSync(cwd, { recursive: true });
  const filesRoot = path.join(home, 'NexusFiles');
  fs.mkdirSync(filesRoot, { recursive: true });
  fs.mkdirSync(path.join(home, '.nexuscrew'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, '.nexuscrew', 'run'), { mode: 0o700 });
  const defsPath = path.join(root, 'defs.json');
  atomicWrite(defsPath, {
    schemaVersion: 1,
    engines: [{ id: 'cat', label: 'Cat', rc: false, command: '/bin/cat', args: [], env: {}, promptMode: 'flag', promptFlag: '--prompt' }],
    cells: [{ id: CELLA, engine: 'cat', tmuxSession: SESSIONE, cwd }],
  });
  const defs = loadDefinitions(defsPath);
  const broker = createLaunchBroker({ home });
  let catturata = undefined;
  let catturataMarcatura = undefined;
  const rt = createBuiltinRuntime({
    cfg: {
      activityHooks: false, launchReadyMs: 0, filesRoot, log: () => {}, vlLaunchCooldownMs: 0, env: {},
      identitaNodoKernel: () => nodo.val,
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
      registraProvaLancio: (fn) => { catturata = fn; },
      registraMarcaturaIncerto: (fn) => { catturataMarcatura = fn; },
    },
    leggiIdentitaProc,
  });
  return {
    rt, filesRoot, root, nodo,
    fileRecord: path.join(filesRoot, 'launch-targets', `${SESSIONE}.json`),
    prova: () => catturata,
    marcatura: () => catturataMarcatura,
    pulisci() {
      try { rt.shutdown(); } catch (_) {}
      try { broker.close(); } catch (_) {}
      try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
    },
  };
}

// Il record v2 di un lancio in fase attestata, come lo lascia un lancio vero.
function scriviRecord(w, campi = {}) {
  fs.mkdirSync(path.dirname(w.fileRecord), { recursive: true });
  fs.writeFileSync(w.fileRecord, JSON.stringify({
    version: 2, phase: 'attested', launchId: LANCIO, family: 'other', session: SESSIONE,
    cellId: CELLA, tmuxSocket: '/tmp/nc-reattest-proof/default', daemonInc: 'prova',
    ownerInstanceId: 'ab'.repeat(16), bootId: BOOT, pidNs: PIDNS, identity: { v: 1, platform: process.platform },
    sessionId: '$7', windowId: '@1', paneId: '%3',
    serverPid: 4242, serverStarttime: 1234.5, holdPid: null, holdStarttime: null,
    panePid: 777, paneStarttime: NASCITA,
    ...campi,
  }));
}

test('il runtime registra nel lease server la prova del lancio: vera solo con record attestato, stesso lancio e supervisore vivo dalla stessa nascita', () => {
  let nascita = NASCITA;
  let illecibile = false;
  const letti = [];
  const w = creaMondo((pid) => {
    letti.push(pid);
    if (illecibile) throw new Error('/proc illeggibile');
    return nascita === null ? { esito: 'assente' } : { esito: 'presente', nascita };
  });
  try {
    const prova = w.prova();
    assert.equal(typeof prova, 'function', 'il runtime consegna la prova al lease server');

    scriviRecord(w);
    assert.equal(prova(CELLA, LANCIO), true, 'record attested, stesso lancio, stessa nascita');
    assert.deepEqual(letti, [777], 'si legge la nascita del supervisore del record');

    assert.equal(prova(CELLA, 'ff'.repeat(8)), false, 'un altro lancio non e\' provato da questo record');
    nascita = NASCITA + 1;
    assert.equal(prova(CELLA, LANCIO), false, 'un\'altra nascita e\' un\'altra incarnazione');
    nascita = null;
    assert.equal(prova(CELLA, LANCIO), false, 'il supervisore assente non e\' vivo');
    nascita = NASCITA;
    illecibile = true;
    assert.equal(prova(CELLA, LANCIO), false, 'una lettura che lancia non prova nulla e non lancia');
    illecibile = false;
    assert.equal(prova(CELLA, LANCIO), true, 'tornato leggibile, torna provato');

    scriviRecord(w, { phase: 'created', panePid: null, paneStarttime: null });
    assert.equal(prova(CELLA, LANCIO), false, 'un record non ancora attestato non prova nulla');
    scriviRecord(w, { paneStarttime: null });
    assert.equal(prova(CELLA, LANCIO), false, 'senza nascita registrata non c\'e\' prova di incarnazione');
    scriviRecord(w);
    assert.equal(prova('Nessuna', LANCIO), false, 'una cella sconosciuta non ha sessione da leggere');
    assert.equal(prova(CELLA, undefined), false, 'senza lancio non c\'e\' nulla da provare');
    fs.rmSync(w.fileRecord);
    assert.equal(prova(CELLA, LANCIO), false, 'senza record non c\'e\' prova');
  } finally { w.pulisci(); }
});

test('la prova del lancio vuole un record qualificato, non incerto, di questa cella e di questo nodo, e un supervisore vivo', () => {
  let nascita = NASCITA;
  let stato;
  const w = creaMondo((pid) => (nascita === null
    ? { esito: 'assente' }
    : { esito: 'presente', nascita, ...(stato ? { stato } : {}) }));
  try {
    const prova = w.prova();
    const casi = [
      ['lancio marcato incerto', { incerto: true }],
      ['record non qualificato', { daemonInc: '' }],
      ['record di un\'altra cella', { cellId: 'AltraCella' }],
      ['record di un altro boot del nodo', { bootId: 'ffeeddcc-bbaa-9988-7766-554433221100' }],
      ['record di un altro owner', { ownerInstanceId: 'cd'.repeat(16) }],
      ['record di un\'altra piattaforma', { identity: { platform: 'darwin' } }],
    ];
    for (const [nome, campi] of casi) {
      scriviRecord(w, campi);
      assert.equal(prova(CELLA, LANCIO), false, nome);
    }
    scriviRecord(w);
    assert.equal(prova(CELLA, LANCIO), true, 'il record di partenza resta provato');
    stato = 'zombie';
    assert.equal(prova(CELLA, LANCIO), false, 'un supervisore zombie non e vivo');
    stato = undefined;
    assert.equal(prova(CELLA, LANCIO), true, 'tornato vivo, torna provato');
  } finally { w.pulisci(); }
});

test('il lettore Linux propaga lo stato del processo: Z e X sono presenti ma zombie, gli altri vivi', () => {
  const { leggiIdentitaProc } = require('../lib/fleet/process-identity.js');
  const riga = (stato) => `777 (sleep) ${stato} 1 777 777 0 -1 4194560 100 0 0 0 1 0 0 0 7 0 0 0 4321 50 0 0 0 0 0`;
  const leggi = (stato) => leggiIdentitaProc(777, { platform: 'linux', leggiStat: () => riga(stato) });
  assert.deepEqual(leggi('Z'), { esito: 'presente', nascita: 4321, stato: 'zombie' }, 'uno zombie non e vivo');
  assert.deepEqual(leggi('X'), { esito: 'presente', nascita: 4321, stato: 'zombie' }, 'un processo in uscita non e vivo');
  assert.deepEqual(leggi('S'), { esito: 'presente', nascita: 4321 }, 'un processo vivo non porta lo stato');
});

test('per il riarmo l\'identita del nodo e obbligatoria: bootId, pidNs, piattaforma e owner presenti e coincidenti, nodo leggibile', () => {
  const w = creaMondo(() => ({ esito: 'presente', nascita: NASCITA }));
  try {
    const prova = w.prova();
    scriviRecord(w);
    assert.equal(prova(CELLA, LANCIO), true, 'record completo, del nodo di adesso');
    for (const [nome, campi] of [
      ['senza bootId', { bootId: undefined }],
      ['senza pidNs', { pidNs: null }],
      ['senza identity', { identity: null }],
      ['senza owner', { ownerInstanceId: null }],
    ]) {
      scriviRecord(w, campi);
      assert.equal(prova(CELLA, LANCIO), false, nome);
    }
    scriviRecord(w);
    w.nodo.val = null;
    assert.equal(prova(CELLA, LANCIO), false, 'nodo non leggibile adesso');
    w.nodo.val = { bootId: BOOT, pidNamespaceInode: PIDNS };
    assert.equal(prova(CELLA, LANCIO), true, 'tornato leggibile, torna provato');
  } finally { w.pulisci(); }
});

test('la prova del lancio si registra PRIMA che il boot del lease manager esponga gli endpoint', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-reattest-boot-'));
  const home = path.join(root, 'home');
  const cwd = path.join(home, CELLA);
  const filesRoot = path.join(home, 'NexusFiles');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(filesRoot, { recursive: true });
  fs.mkdirSync(path.join(home, '.nexuscrew', 'run'), { recursive: true, mode: 0o700 });
  const defsPath = path.join(root, 'defs.json');
  atomicWrite(defsPath, {
    schemaVersion: 1,
    engines: [{ id: 'cat', label: 'Cat', rc: false, command: '/bin/cat', args: [], env: {}, promptMode: 'flag', promptFlag: '--prompt' }],
    cells: [{ id: CELLA, engine: 'cat', tmuxSession: SESSIONE, cwd }],
  });
  const fakeTmux = path.join(root, 'fake-tmux');
  fs.writeFileSync(fakeTmux, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // Doppio del lease server: segna se la prova era registrata quando il boot
  // (che apre gli endpoint) e' stato chiamato. Ogni altro metodo e' un no-op.
  const stato = { registrata: false, bootChiamato: false, allAvvio: undefined };
  const doppio = new Proxy({
    registraProvaLancio: (fn) => { stato.registrata = typeof fn === 'function'; },
    async boot() { stato.bootChiamato = true; stato.allAvvio = stato.registrata; },
  }, {
    get(target, k) {
      if (k in target) return target[k];
      if (typeof k === 'symbol') return undefined;
      return () => undefined;
    },
  });
  const fleet = await createBuiltinFleet({
    home, filesRoot, fleetDefsPath: defsPath, tmuxBin: fakeTmux, leaseManager: doppio, log: () => {},
  }).catch(() => null);
  t.after(async () => {
    if (fleet && typeof fleet.close === 'function') {
      try { await fleet.close(); } catch (_) {}
    }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  });
  assert.equal(stato.bootChiamato, true, 'il boot del lease manager e stato chiamato');
  assert.equal(stato.allAvvio, true, 'la prova e registrata prima che il boot esponga gli endpoint');
});

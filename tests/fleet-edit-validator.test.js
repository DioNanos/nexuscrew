'use strict';
// Il validatore comune delle richieste di modifica. edit-engine, edit-cell ed
// edit-model leggono la patch, ed edit-engine anche envChanges, con le stesse
// due funzioni prima di scrivere: una richiesta senza nulla da applicare, una
// patch che non è un oggetto e una forma sbagliata di envChanges sono rifiutate
// con 400 e un codice, dalla funzione e dalla rotta, e fleet.json resta byte
// per byte com'era.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { createBuiltinFleet } = require('../lib/fleet/builtin.js');
const { fleetRoutes } = require('../lib/fleet/routes.js');
const { atomicWrite, loadDefinitions } = require('../lib/fleet/definitions.js');

const ENGINE = 'claude';
const CELL = 'Dev';
const NOTHING = 'nothing-to-apply';
const NOT_OBJECT = 'patch-invalid';
const ENV_INVALID = 'env-invalid';

// Un mondo minimo, come in tests/fleet-edit-engine-patch.test.js: home e record
// di lancio sotto una radice temporanea, un engine fidato, una cella mai
// avviata, un tmux finto che non ha sessioni. Con `cellModel` la cella ha un
// modello, che un `model: null` deve togliere.
function makeWorld({ cellModel = undefined } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ncedit-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.chmodSync(home, 0o700);
  const filesRoot = path.join(root, 'files');
  fs.mkdirSync(filesRoot);
  const cwd = path.join(home, 'Dev');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(home, 'bin'));
  const command = path.join(home, 'bin', 'myclaude');
  fs.writeFileSync(command, '#!/bin/sh\necho hi\n');
  fs.chmodSync(command, 0o755);
  const defsPath = path.join(root, 'fleet.json');
  atomicWrite(defsPath, {
    schemaVersion: 1,
    engines: [{
      id: ENGINE, label: 'Claude', rc: true, command, args: [],
      env: { FLEET_TEST_KEY: 'placeholder' },
      model: { flag: '--model', value: 'sonnet' },
      promptMode: 'flag', promptFlag: '--append-system-prompt',
    }],
    cells: [{
      id: CELL, tmuxSession: 'ncedit-work', cwd, engine: ENGINE, boot: false,
      prompt: 'you are a test agent', ...(cellModel ? { model: cellModel } : {}),
    }],
  });
  const tmuxBin = path.join(root, 'fake-tmux.sh');
  fs.writeFileSync(tmuxBin, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(tmuxBin, 0o755);
  return {
    home, filesRoot, defsPath, tmuxBin,
    read: () => fs.readFileSync(defsPath, 'utf8'),
    engine: () => loadDefinitions(defsPath).engines.find((e) => e.id === ENGINE),
    cell: () => loadDefinitions(defsPath).cells.find((c) => c.id === CELL),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

const makeFleet = (w) => createBuiltinFleet({
  home: w.home, filesRoot: w.filesRoot, fleetDefsPath: w.defsPath, tmuxBin: w.tmuxBin,
});

// Il router vero, su un server che ascolta solo su loopback.
async function bootRoutes(t, fleet) {
  const app = express();
  app.use('/api/fleet', fleetRoutes(Promise.resolve(fleet), {}));
  const server = await new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

const post = (port, route, body) => fetch(`http://127.0.0.1:${port}/api/fleet/${route}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const isRefusal = (code) => (e) => e.status === 400 && !!e.data && e.data.code === code;

// Come si chiama ciascuna delle tre funzioni, e il corpo della sua rotta.
const CALLS = {
  editCell: {
    route: 'edit-cell',
    args: (patch) => [CELL, patch],
    body: (patch) => ({ id: CELL, patch }),
  },
  editModel: {
    route: 'edit-model',
    args: (patch) => ['m1', ENGINE, patch],
    body: (patch) => ({ id: 'm1', engine: ENGINE, patch }),
  },
  editEngine: {
    route: 'edit-engine',
    args: (patch, envChanges) => [ENGINE, patch, envChanges],
    body: (patch, envChanges) => ({ id: ENGINE, patch, envChanges }),
  },
};

// refused: il caso rifiutato con 400 e il suo codice, dalla funzione e dalla
// rotta, ognuno in un mondo nuovo, con fleet.json byte per byte com'era.
async function refused(t, fn, c) {
  const call = CALLS[fn];
  await t.test(`${c.name} (funzione)`, async (t) => {
    const w = makeWorld(); t.after(w.cleanup);
    const fleet = await makeFleet(w);
    const before = w.read();
    await assert.rejects(() => fleet[fn](...call.args(c.patch, c.envChanges)), isRefusal(c.code), c.name);
    assert.equal(w.read(), before, 'fleet.json resta byte per byte com\'era');
  });
  await t.test(`${c.name} (rotta)`, async (t) => {
    const w = makeWorld(); t.after(w.cleanup);
    const port = await bootRoutes(t, await makeFleet(w));
    const before = w.read();
    // Quel che la rotta riceve: il corpo già passato da JSON.
    const res = await post(port, call.route, JSON.parse(JSON.stringify(call.body(c.patch, c.envChanges))));
    assert.equal(res.status, 400, c.name);
    const json = await res.json();
    assert.equal(json.code, c.code);
    assert.ok(typeof json.error === 'string' && json.error.length > 0);
    assert.notEqual(json.ok, true);
    assert.equal(w.read(), before, 'fleet.json resta byte per byte com\'era');
  });
}

// Una patch che non porta nulla, o che non è un oggetto.
const PATCH_SHAPE = [
  { name: 'patch assente', patch: undefined, code: NOTHING },
  { name: 'patch null', patch: null, code: NOTHING },
  { name: 'patch vuota', patch: {}, code: NOTHING },
  { name: 'patch stringa', patch: 'ab', code: NOT_OBJECT },
  { name: 'patch array', patch: ['label'], code: NOT_OBJECT },
  { name: 'patch numero', patch: 42, code: NOT_OBJECT },
];

// In edit-cell engine e model sono gli unici campi letti per tipo.
const CELL_TYPES = [
  { name: 'engine null', patch: { engine: null }, code: NOT_OBJECT },
  { name: 'engine numero', patch: { engine: 5 }, code: NOT_OBJECT },
  { name: 'model numero', patch: { model: 5 }, code: NOT_OBJECT },
  { name: 'model oggetto', patch: { model: {} }, code: NOT_OBJECT },
];

// I rifiuti di edit-engine che prima non avevano un codice.
const ENGINE_CODED = [
  { name: 'id nella patch', patch: { id: 'altro' }, code: NOT_OBJECT },
  { name: 'env nella patch', patch: { env: { FLEET_TEST_A: '1' } }, code: NOT_OBJECT },
  { name: 'chiave riservata', patch: { label: 'x' }, envChanges: { set: { MCP_DEVICE: 'x' } }, code: ENV_INVALID },
  { name: 'valore d\'ambiente non stringa', patch: { label: 'x' }, envChanges: { set: { FLEET_TEST_NUM: 5 } }, code: ENV_INVALID },
];

test('edit-cell rifiuta una patch senza nulla da applicare o che non è un oggetto, con un codice', async (t) => {
  for (const c of PATCH_SHAPE) await refused(t, 'editCell', c);
});

test('edit-cell rifiuta engine e model presenti ma non stringa, con un codice', async (t) => {
  for (const c of CELL_TYPES) await refused(t, 'editCell', c);
});

test('edit-model rifiuta una patch senza nulla da applicare o che non è un oggetto, con un codice', async (t) => {
  for (const c of PATCH_SHAPE) await refused(t, 'editModel', c);
});

test('edit-engine: i rifiuti che non avevano un codice', async (t) => {
  for (const c of ENGINE_CODED) await refused(t, 'editEngine', c);
});

// Quello che resta come era.
test('edit-cell: model null vuol dire cancella e resta ammesso; una patch valida si applica', async (t) => {
  await t.test('dalla funzione', async (t) => {
    const w = makeWorld({ cellModel: 'sonnet' }); t.after(w.cleanup);
    const out = await (await makeFleet(w)).editCell(CELL, { model: null });
    assert.equal(out.ok, true);
    assert.equal(w.cell().model, undefined);
    const out2 = await (await makeFleet(w)).editCell(CELL, { label: 'Nuova' });
    assert.equal(out2.ok, true);
    assert.equal(w.cell().label, 'Nuova');
  });
  await t.test('dalla rotta', async (t) => {
    const w = makeWorld({ cellModel: 'sonnet' }); t.after(w.cleanup);
    const port = await bootRoutes(t, await makeFleet(w));
    const res = await post(port, 'edit-cell', { id: CELL, patch: { model: null } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    assert.equal(w.cell().model, undefined);
  });
});

test('edit-model: una patch valida passa il validatore', async (t) => {
  const w = makeWorld(); t.after(w.cleanup);
  const fleet = await makeFleet(w);
  // Nessun modello è dichiarato in questo mondo: il rifiuto è quello, non la patch.
  await assert.rejects(() => fleet.editModel('m1', ENGINE, { label: 'Nuovo' }), (e) => e.status === 404);
});

test('edit-cell: id e tmuxSession restano immutabili', async (t) => {
  const w = makeWorld(); t.after(w.cleanup);
  const fleet = await makeFleet(w);
  const before = w.read();
  await assert.rejects(() => fleet.editCell(CELL, { id: 'altro' }), (e) => e.status === 400);
  await assert.rejects(() => fleet.editCell(CELL, { tmuxSession: 'altra' }), (e) => e.status === 400);
  assert.equal(w.read(), before);
});

// I due casi che nessun test fissava.
test('edit-engine: patch vuota con il solo remove resta una modifica dell\'ambiente', async (t) => {
  const w = makeWorld(); t.after(w.cleanup);
  const out = await (await makeFleet(w)).editEngine(ENGINE, {}, { remove: ['FLEET_TEST_KEY'] });
  assert.equal(out.ok, true);
  assert.equal(w.engine().env.FLEET_TEST_KEY, undefined);
});

test('edit-engine: la stessa chiave in set e in remove, vince set', async (t) => {
  const w = makeWorld(); t.after(w.cleanup);
  const out = await (await makeFleet(w)).editEngine(ENGINE, { label: 'x' }, { set: { FLEET_TEST_KEY: 'nuova' }, remove: ['FLEET_TEST_KEY'] });
  assert.equal(out.ok, true);
  assert.equal(w.engine().env.FLEET_TEST_KEY, 'nuova');
});

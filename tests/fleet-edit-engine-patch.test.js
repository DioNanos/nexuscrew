'use strict';
// /fleet/edit-engine: una richiesta che non porta nulla da applicare risponde
// 400 con un codice e lascia fleet.json com'era. Prima una patch assente o
// vuota senza envChanges applicava nulla e rispondeva ok:true; una patch
// stringa o array scriveva perfino i propri indici come campi dell'engine.
// Una patch vuota con envChanges resta una modifica legittima del solo ambiente.
// envChanges si legge una volta sola: null è come assente, una forma sbagliata
// è rifiutata con 400 env-invalid prima di scrivere.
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

// Un mondo minimo: home e record di lancio sotto una radice temporanea, un
// engine fidato, una cella mai avviata, un tmux finto che non ha sessioni.
function makeWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ncb17-'));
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
      id: 'Dev', tmuxSession: 'ncb17-work', cwd, engine: ENGINE, boot: false,
      prompt: 'you are a test agent',
    }],
  });
  const tmuxBin = path.join(root, 'fake-tmux.sh');
  fs.writeFileSync(tmuxBin, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(tmuxBin, 0o755);
  return {
    home, filesRoot, defsPath, tmuxBin,
    read: () => fs.readFileSync(defsPath, 'utf8'),
    engine: () => loadDefinitions(defsPath).engines.find((e) => e.id === ENGINE),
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
const post = (port, body) => fetch(`http://127.0.0.1:${port}/api/fleet/edit-engine`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

// Corpi a cui non c'è nulla da applicare, oppure la patch non è un oggetto.
const BAD = [
  { name: 'patch assente', body: { id: ENGINE }, code: 'nothing-to-apply' },
  { name: 'patch null', body: { id: ENGINE, patch: null }, code: 'nothing-to-apply' },
  { name: 'patch vuota', body: { id: ENGINE, patch: {} }, code: 'nothing-to-apply' },
  { name: 'patch vuota con envChanges vuoto', body: { id: ENGINE, patch: {}, envChanges: {} }, code: 'nothing-to-apply' },
  { name: 'senza patch e con envChanges senza voci', body: { id: ENGINE, envChanges: { set: {}, remove: [] } }, code: 'nothing-to-apply' },
  { name: 'patch stringa', body: { id: ENGINE, patch: 'Claude' }, code: 'patch-invalid' },
  { name: 'patch numero', body: { id: ENGINE, patch: 42 }, code: 'patch-invalid' },
  { name: 'patch array', body: { id: ENGINE, patch: ['label'] }, code: 'patch-invalid' },
  { name: 'patch booleano', body: { id: ENGINE, patch: true }, code: 'patch-invalid' },
];
const isRefusal = (code) => (e) => e.status === 400 && !!e.data && e.data.code === code
  && typeof e.message === 'string' && e.message.length > 0;

test('editEngine: senza nulla da applicare rifiuta con 400 e un codice, e non scrive', async (t) => {
  const w = makeWorld();
  t.after(w.cleanup);
  const fleet = await makeFleet(w);
  const before = w.read();
  for (const c of BAD) {
    // Quel che la rotta riceve: il corpo già passato da JSON.
    const body = JSON.parse(JSON.stringify(c.body));
    await assert.rejects(() => fleet.editEngine(body.id, body.patch, body.envChanges), isRefusal(c.code), c.name);
  }
  assert.equal(w.read(), before, 'fleet.json resta byte per byte com\'era');
});

test('POST /api/fleet/edit-engine: 400 con error e code, mai ok:true', async (t) => {
  const w = makeWorld();
  t.after(w.cleanup);
  const fleet = await makeFleet(w);
  const port = await bootRoutes(t, fleet);
  const before = w.read();
  for (const c of BAD) {
    const res = await post(port, c.body);
    assert.equal(res.status, 400, c.name);
    const json = await res.json();
    assert.equal(json.code, c.code, c.name);
    assert.ok(typeof json.error === 'string' && json.error.length > 0, c.name);
    assert.notEqual(json.ok, true, c.name);
  }
  assert.equal(w.read(), before, 'fleet.json resta byte per byte com\'era');
});

test('una patch valida cambia il campo e risponde ok:true (funzione e rotta)', async (t) => {
  const w = makeWorld();
  t.after(w.cleanup);
  const fleet = await makeFleet(w);

  const out = await fleet.editEngine(ENGINE, { label: 'Claude Due' });
  assert.equal(out.ok, true);
  assert.equal(w.engine().label, 'Claude Due');

  const port = await bootRoutes(t, fleet);
  const res = await post(port, { id: ENGINE, patch: { label: 'Claude Tre' } });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.ok, true);
  assert.equal(w.engine().label, 'Claude Tre');
});

test('una patch valida con envChanges continua a funzionare', async (t) => {
  const w = makeWorld();
  t.after(w.cleanup);
  const fleet = await makeFleet(w);

  const out = await fleet.editEngine(ENGINE, { label: 'Con env' }, { set: { FLEET_TEST_EXTRA: '1' } });
  assert.equal(out.ok, true);
  assert.equal(w.engine().label, 'Con env');
  assert.equal(w.engine().env.FLEET_TEST_EXTRA, '1');
});

test('la modifica del solo ambiente resta ammessa: patch vuota con envChanges, o envChanges da sola', async (t) => {
  const w = makeWorld();
  t.after(w.cleanup);
  const fleet = await makeFleet(w);

  const out = await fleet.editEngine(ENGINE, {}, { set: { FLEET_TEST_EXTRA: '1' }, remove: [] });
  assert.equal(out.ok, true);
  assert.equal(w.engine().label, 'Claude');
  assert.equal(w.engine().env.FLEET_TEST_EXTRA, '1');

  const out2 = await fleet.editEngine(ENGINE, undefined, { set: { FLEET_TEST_MORE: '2' }, remove: ['FLEET_TEST_KEY'] });
  assert.equal(out2.ok, true);
  assert.equal(w.engine().env.FLEET_TEST_MORE, '2');
  assert.equal(w.engine().env.FLEET_TEST_KEY, undefined);

  const port = await bootRoutes(t, fleet);
  const res = await post(port, { id: ENGINE, patch: {}, envChanges: { set: { FLEET_TEST_BY_ROUTE: '3' }, remove: [] } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
  assert.equal(w.engine().env.FLEET_TEST_BY_ROUTE, '3');

  // remove da solo: set assente resta una forma valida.
  const out3 = await fleet.editEngine(ENGINE, { label: 'Solo remove' }, { remove: ['FLEET_TEST_BY_ROUTE'] });
  assert.equal(out3.ok, true);
  assert.equal(w.engine().label, 'Solo remove');
  assert.equal(w.engine().env.FLEET_TEST_BY_ROUTE, undefined);
  assert.equal(w.engine().env.FLEET_TEST_MORE, '2');
});

test('le regole già presenti restano: id ed env nella patch, engine inesistente, envChanges non valido', async (t) => {
  const w = makeWorld();
  t.after(w.cleanup);
  const fleet = await makeFleet(w);
  const before = w.read();
  await assert.rejects(() => fleet.editEngine(ENGINE, { id: 'altro' }), (e) => e.status === 400);
  await assert.rejects(() => fleet.editEngine(ENGINE, { env: { A: '1' } }), (e) => e.status === 400);
  await assert.rejects(() => fleet.editEngine('inesistente', { label: 'x' }), (e) => e.status === 400);
  await assert.rejects(() => fleet.editEngine('', { label: 'x' }), (e) => e.status === 400);
  await assert.rejects(() => fleet.editEngine(ENGINE, { label: 'x' }, 'env'), (e) => e.status === 400);
  assert.equal(w.read(), before);
});

// envChanges di forma sbagliata: con una patch non vuota (così si vede se
// viene ignorato in silenzio) oppure con una patch vuota o assente (il caso
// che rispondeva 500).
const PATCH = { label: 'Cambio' };
const BAD_ENV = [
  { name: 'set null', body: { id: ENGINE, patch: PATCH, envChanges: { set: null } } },
  { name: 'set null con patch vuota', body: { id: ENGINE, patch: {}, envChanges: { set: null } } },
  { name: 'set null senza patch', body: { id: ENGINE, envChanges: { set: null } } },
  { name: 'set array', body: { id: ENGINE, patch: PATCH, envChanges: { set: ['FLEET_TEST_EXTRA'] } } },
  { name: 'set stringa', body: { id: ENGINE, patch: PATCH, envChanges: { set: 'FLEET_TEST_EXTRA=1' } } },
  { name: 'remove stringa', body: { id: ENGINE, patch: PATCH, envChanges: { remove: 'FLEET_TEST_KEY' } } },
  { name: 'remove stringa con patch vuota', body: { id: ENGINE, patch: {}, envChanges: { remove: 'FLEET_TEST_KEY' } } },
  { name: 'remove oggetto', body: { id: ENGINE, patch: PATCH, envChanges: { remove: { FLEET_TEST_KEY: 1 } } } },
  { name: 'remove con un numero', body: { id: ENGINE, patch: PATCH, envChanges: { remove: [1] } } },
  { name: 'envChanges booleano', body: { id: ENGINE, patch: PATCH, envChanges: false } },
  { name: 'envChanges stringa', body: { id: ENGINE, patch: PATCH, envChanges: 'env' } },
  { name: 'envChanges array', body: { id: ENGINE, patch: PATCH, envChanges: [] } },
];

// Un mondo per caso: sulla base una risposta ok:true scrive, e il caso dopo
// deve partire da fleet.json com'era.
test('editEngine: envChanges di forma sbagliata rifiuta con 400 env-invalid, prima di scrivere', async (t) => {
  for (const c of BAD_ENV) {
    await t.test(c.name, async (t) => {
      const w = makeWorld();
      t.after(w.cleanup);
      const fleet = await makeFleet(w);
      const before = w.read();
      // Quel che la rotta riceve: il corpo già passato da JSON.
      const body = JSON.parse(JSON.stringify(c.body));
      await assert.rejects(() => fleet.editEngine(body.id, body.patch, body.envChanges), isRefusal('env-invalid'));
      assert.equal(w.read(), before, 'fleet.json resta byte per byte com\'era');
    });
  }
});

test('POST /api/fleet/edit-engine: envChanges di forma sbagliata risponde 400 con code env-invalid, e non scrive', async (t) => {
  for (const c of BAD_ENV) {
    await t.test(c.name, async (t) => {
      const w = makeWorld();
      t.after(w.cleanup);
      const port = await bootRoutes(t, await makeFleet(w));
      const before = w.read();
      const res = await post(port, c.body);
      assert.equal(res.status, 400);
      const json = await res.json();
      assert.equal(json.code, 'env-invalid');
      assert.ok(typeof json.error === 'string' && json.error.length > 0);
      assert.notEqual(json.ok, true);
      assert.equal(w.read(), before, 'fleet.json resta byte per byte com\'era');
    });
  }
});

// envChanges null è come assente: prima, con una patch, arrivava a
// rejectReservedEnvKey(envChanges.set, …) e rispondeva 500.
test('envChanges null vale come assente: con una patch applica la patch e non tocca l\'ambiente', async (t) => {
  await t.test('dalla funzione', async (t) => {
    const w = makeWorld();
    t.after(w.cleanup);
    const fleet = await makeFleet(w);
    const out = await fleet.editEngine(ENGINE, { label: 'Senza env' }, null);
    assert.equal(out.ok, true);
    assert.equal(w.engine().label, 'Senza env');
    assert.equal(w.engine().env.FLEET_TEST_KEY, 'placeholder');
    assert.equal(w.engine().env.FLEET_TEST_EXTRA, undefined);
  });
  await t.test('dalla rotta', async (t) => {
    const w = makeWorld();
    t.after(w.cleanup);
    const port = await bootRoutes(t, await makeFleet(w));
    const res = await post(port, { id: ENGINE, patch: { label: 'Via rotta' }, envChanges: null });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    assert.equal(w.engine().label, 'Via rotta');
    assert.equal(w.engine().env.FLEET_TEST_KEY, 'placeholder');
    assert.equal(w.engine().env.FLEET_TEST_EXTRA, undefined);
  });
});

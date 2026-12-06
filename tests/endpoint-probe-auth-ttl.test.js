'use strict';
// tests/endpoint-probe-auth-ttl.test.js — quanto dura un verdetto.
// La sonda manda un GET anonimo su /v1/models: un 401/403 significa «vivo, ma
// con una credenziale che non ti do», e non cambia il verdetto. Ripetere quella
// GET ogni 30 secondi riempiva i log del server di 401: un ready nato da un
// rifiuto di autenticazione vale dieci minuti. Tutti gli altri esiti restano a
// trenta secondi.
const { test } = require('node:test');
const assert = require('node:assert');
const { createEndpointProbe } = require('../lib/fleet/endpoint-probe.js');

const MINUTE = 60 * 1000;

function probeWith(statuses) {
  const state = { calls: 0, clock: 1_000_000 };
  const probe = createEndpointProbe({
    now: () => state.clock,
    fetchImpl: async () => {
      const status = statuses[Math.min(state.calls, statuses.length - 1)];
      state.calls += 1;
      return { status };
    },
  });
  return { probe, state };
}

test('dopo un 401 la sonda non ripete la GET prima di dieci minuti', async () => {
  const { probe, state } = probeWith([401]);
  const base = 'http://127.0.0.1:8080';

  assert.equal((await probe.status(base)).state, 'ready');
  assert.equal(state.calls, 1);

  state.clock += 9 * MINUTE;
  assert.equal((await probe.status(base)).state, 'ready');
  assert.equal(state.calls, 1, 'entro dieci minuti il verdetto vale ancora');

  state.clock += 2 * MINUTE;
  assert.equal((await probe.status(base)).state, 'ready');
  assert.equal(state.calls, 2, 'oltre dieci minuti si risonda');
});

test('dopo un 403 vale la stessa regola del 401', async () => {
  const { probe, state } = probeWith([403]);
  const base = 'http://127.0.0.1:8081';

  await probe.status(base);
  state.clock += 9 * MINUTE;
  await probe.status(base);
  assert.equal(state.calls, 1, 'un 403 e\' un rifiuto di credenziale, non un guasto');

  state.clock += 2 * MINUTE;
  await probe.status(base);
  assert.equal(state.calls, 2);
});

test('dopo un 200 il verdetto dura ancora trenta secondi', async () => {
  const { probe, state } = probeWith([200]);
  const base = 'http://127.0.0.1:8082';

  assert.equal((await probe.status(base)).state, 'ready');
  assert.equal(state.calls, 1);

  state.clock += 20_000;
  await probe.status(base);
  assert.equal(state.calls, 1, 'entro trenta secondi non si risonda');

  state.clock += 11_000;
  await probe.status(base);
  assert.equal(state.calls, 2, 'oltre trenta secondi si risonda');
});

test('dopo un 500 il verdetto dura ancora trenta secondi', async () => {
  const { probe, state } = probeWith([500]);
  const base = 'http://127.0.0.1:8083';

  assert.equal((await probe.status(base)).state, 'unreachable');
  assert.equal(state.calls, 1);
  state.clock += 20_000;
  await probe.status(base);
  assert.equal(state.calls, 1, 'entro trenta secondi non si risonda');
  state.clock += 11_000;
  await probe.status(base);
  assert.equal(state.calls, 2, 'oltre trenta secondi si risonda');
});

test('la chiave non entra nella sonda: nessun header, verdetto invariato', async () => {
  const seen = [];
  const probe = createEndpointProbe({
    now: () => 1_000_000,
    fetchImpl: async (url, options) => {
      seen.push({ url, options });
      return { status: 401 };
    },
  });
  const verdict = await probe.status('http://127.0.0.1:8084');
  assert.deepEqual(verdict, { state: 'ready', reason: 'ready' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'http://127.0.0.1:8084/v1/models');
  assert.deepEqual(Object.keys(seen[0].options).sort(), ['method', 'signal']);
  assert.equal(seen[0].options.method, 'GET');
});

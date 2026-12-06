'use strict';
// Exit window of the stop: when the supervisor declared ready (or commit) with
// a conclusive empty census, the proof of its exit gets max(residual, 3 s)
// instead of the bare residual of the deadline, never past deadline + 3 s.
// Clock and timers are injected (node mock timers): nothing here waits.

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const gruppo = require('../lib/fleet/group-stop.js');

const DEADLINE = 8000;
const VUOTO = { inGruppo: 0, fuoriGruppo: 0, qualita: 'noti' };

function hexId() { return crypto.randomBytes(8).toString('hex'); }

// A lease manager that lets the test decide when ready/commit and EOF arrive.
function mondo(t, { op = 'ready-to-exit', conti = VUOTO, uscitaA = null, senzaSeam = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stato = { clock: 0, ascolta: null, chiusura: null, requestId: null, estesa: [], uscitaChiamataA: null };
  const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };
  const avanza = async (ms) => {
    stato.clock += ms;
    t.mock.timers.tick(ms);
    await flush();
  };
  const mgr = {
    controlConnesso: () => true,
    ascoltaControl: (cb) => { stato.ascolta = cb; return () => { stato.ascolta = null; }; },
    suChiusuraControl: (_id, cb) => { stato.chiusura = cb; return () => { stato.chiusura = null; }; },
    sendControl: (_id, frame) => { stato.requestId = frame.requestId; return true; },
  };
  const arriva = () => {
    stato.ascolta('c', {
      op, requestId: hexId(),
      payload: { stopRequestId: stato.requestId, conti },
    });
    stato.chiusura();
  };
  const args = {
    leaseManager: mgr, cellId: 'c', launchId: hexId(),
    monoNow: () => stato.clock, deadlineAt: DEADLINE, graziaMs: 1500,
    attendiUscita: () => {
      stato.uscitaChiamataA = stato.clock;
      // The supervisor exits `uscitaA` ms of the injected clock from now, or never.
      return new Promise((resolve) => {
        if (uscitaA !== null) setTimeout(() => resolve({ provato: true }), uscitaA);
      });
    },
    osserva: () => VUOTO,
    ...(senzaSeam ? {} : { estendiDeadline: (nuova) => stato.estesa.push(nuova) }),
  };
  return { stato, avanza, arriva, args };
}

// Runs the wait to its end, 50 ms of injected time at a time; returns the
// outcome and the injected clock at which it settled.
async function corri(m, { readyA }) {
  let esito = null;
  const p = gruppo.attendiFermataGruppo(m.args).then((e) => { esito = e; });
  await m.avanza(readyA);
  m.arriva();
  for (let i = 0; i < 400 && esito === null; i += 1) await m.avanza(50);
  await p;
  return { esito, fine: m.stato.clock };
}

test('the supervisor exits residual + 1 s after the ready: killed-clean, not a false stop-unknown', async (t) => {
  // Ready at 7500, residual 500, the exit comes at 7500 + 1500 = residual + 1 s.
  const m = mondo(t, { uscitaA: 1500 });
  const { esito, fine } = await corri(m, { readyA: 7500 });
  assert.equal(esito.outcome, 'killed-clean', JSON.stringify(esito));
  assert.equal(esito.uscito, true);
  assert.equal(m.stato.estesa.length, 1, 'the deadline moved once');
  assert.ok(m.stato.estesa[0] > DEADLINE && m.stato.estesa[0] <= DEADLINE + gruppo.FINESTRA_USCITA_OLTRE_MAX_MS);
  assert.ok(fine > DEADLINE, 'the down went past the deadline');
  assert.ok(fine <= DEADLINE + 3000, `at most 3 s past the deadline, got ${fine}`);
});

test('same with an escalate-commit that left the group empty: killed-after-escalation', async (t) => {
  const m = mondo(t, { op: 'escalate-commit', uscitaA: 1500 });
  const { esito } = await corri(m, { readyA: 7500 });
  assert.equal(esito.outcome, 'killed-after-escalation', JSON.stringify(esito));
});

test('the supervisor never exits: stop-unknown within residual + 3 s, fail-closed', async (t) => {
  const m = mondo(t, { uscitaA: null });
  const { esito, fine } = await corri(m, { readyA: 7500 });
  assert.equal(esito.outcome, 'stop-unknown');
  assert.notEqual(esito.uscito, true);
  assert.equal(esito.motivoUscita, 'scaduta');
  assert.ok(fine <= 7500 + 3000 + 50, `ended at ${fine}, residual + 3 s is ${7500 + 3000}`);
  assert.ok(fine <= DEADLINE + gruppo.FINESTRA_USCITA_OLTRE_MAX_MS, 'never past the absolute cap');
});

test('late ready (residual 100 ms): the window is 3 s from now, capped at deadline + 3 s', async (t) => {
  const m = mondo(t, { uscitaA: null });
  const { esito, fine } = await corri(m, { readyA: 7900 });
  assert.equal(esito.outcome, 'stop-unknown');
  assert.ok(fine > DEADLINE, 'more than the bare residual');
  assert.ok(fine <= DEADLINE + 3000 + 50, `ended at ${fine}`);
});

test('inconclusive census: no extra window, the deadline stays the cut', async (t) => {
  for (const conti of [
    { inGruppo: 0, fuoriGruppo: 0, qualita: 'almeno' },
    { inGruppo: 0, fuoriGruppo: 0, qualita: 'ignoti' },
    { inGruppo: 1, fuoriGruppo: 0, qualita: 'noti' },
    { inGruppo: 0, fuoriGruppo: 1, qualita: 'noti' },
    null,
  ]) {
    const m = mondo(t, { conti, uscitaA: 1500 });
    const { esito, fine } = await corri(m, { readyA: 7500 });
    assert.equal(m.stato.estesa.length, 0, `window granted for ${JSON.stringify(conti)}`);
    assert.equal(esito.outcome, 'stop-unknown', JSON.stringify(conti));
    assert.notEqual(esito.uscito, true);
    assert.ok(fine <= DEADLINE + 50, `ended at ${fine} for ${JSON.stringify(conti)}`);
    t.mock.timers.reset();
  }
});

test('no estendiDeadline from the caller: nothing changes, even with a conclusive census', async (t) => {
  const m = mondo(t, { uscitaA: 1500, senzaSeam: true });
  const { esito, fine } = await corri(m, { readyA: 7500 });
  assert.equal(esito.outcome, 'stop-unknown');
  assert.equal(esito.motivoUscita, 'scaduta');
  assert.ok(fine <= DEADLINE + 50);
});

test('exit inside the old residual: no window is used and the result is the same', async (t) => {
  const m = mondo(t, { uscitaA: 200 });
  const { esito, fine } = await corri(m, { readyA: 7500 });
  assert.equal(esito.outcome, 'killed-clean');
  assert.ok(fine <= DEADLINE);
});

// --- the real lease manager: the close of the socket inside the window ------
//
// attendiUscita of createLeaseManager waits for the close of the lease socket
// before it polls the pid: 100 ms unless the down passes `attesaChiusuraMs`.
// Injected clock and timers, fake socket and fake /proc reader; the manager,
// the wait and the group-stop wait are the real ones.

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLeaseManager } = require('../lib/fleet/cell-lease-server.js');

const EMPTY = { inGruppo: 0, fuoriGruppo: 0, qualita: 'noti' };

async function conLeaseVero(t, { eofA, mortoA, passaOpzione }) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-window-lease-'));
  let clock = 0;
  const launchId = 'c'.repeat(16);
  const cellId = 'CellProbe';
  const socket = new EventEmitter();
  socket.destroyed = false;
  const manager = createLeaseManager({ home }, {
    now: () => clock,
    leggiStato: () => (mortoA !== null && clock >= mortoA
      ? { stato: 'terminato' } : { stato: 'vivo', starttime: 27 }),
  });
  manager._cells.set(cellId, { controlLaunchId: launchId, socket, lease: {
    state: 'live', leaseId: 'test-fixture', generation: 0, openedAt: 0, lastRefreshedAt: 0,
  } });
  t.after(() => { manager._cells.delete(cellId); manager.close(); fs.rmSync(home, { recursive: true, force: true }); });

  let onFrame; let onEOF; let sent; let esteso = null; let esito = null;
  const prove = [];
  const control = {
    controlConnesso: () => true,
    ascoltaControl: (fn) => { onFrame = fn; return () => {}; },
    suChiusuraControl: (_c, fn) => { onEOF = fn; return () => {}; },
    sendControl: (_c, frame) => { sent = frame; return true; },
  };
  const p = gruppo.attendiFermataGruppo({
    leaseManager: control, cellId, launchId, monoNow: () => clock, deadlineAt: DEADLINE, graziaMs: 2000,
    estendiDeadline: (d) => { esteso = d; },
    // Same shape as the runtime: the residual of the extended deadline, and the
    // window handed over by group-stop (the option only when the window is granted).
    attendiUscita: async (finestra) => {
      const timeoutMs = esteso - clock - 100;
      const inizio = clock;
      const proof = await manager.attendiUscita(cellId, {
        launchId, panePid: 77001, starttime: 27, timeoutMs,
        ...(passaOpzione && finestra && finestra.finestraUscitaMs
          ? { attesaChiusuraMs: finestra.finestraUscitaMs } : {}),
      });
      prove.push({ inizio, clock, timeoutMs, proof });
      return proof;
    },
    osserva: () => EMPTY,
  }).then((e) => { esito = e; });

  const avanza = async (ms) => {
    clock += ms;
    t.mock.timers.tick(ms);
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  };
  await avanza(7500);
  onFrame(cellId, { op: 'ready-to-exit', payload: { conti: EMPTY, stopRequestId: sent.requestId } });
  // From here on: 50 ms steps. The socket closes at `eofA` (never if null).
  let chiuso = false;
  for (let i = 0; i < 300 && esito === null; i += 1) {
    await avanza(50);
    if (!chiuso && eofA !== null && clock >= eofA) {
      chiuso = true;
      socket.destroyed = true;
      socket.emit('close');
      onEOF();
      for (let j = 0; j < 12; j += 1) await Promise.resolve();
    }
  }
  await p;
  return { esito, fine: clock, esteso, prove };
}

test('real lease: ready empty at 7500, deadline 8000 extended to 11000, EOF and pid death at 8500: killed-clean', async (t) => {
  const r = await conLeaseVero(t, { eofA: 8500, mortoA: 8500, passaOpzione: true });
  assert.equal(r.esteso, 11000);
  assert.equal(r.esito.outcome, 'killed-clean', JSON.stringify(r));
  assert.equal(r.esito.uscito, true);
  assert.ok(r.fine <= 11000);
});

test('real lease, without the option the wait for the close stays 100 ms: canale, stop-unknown', async (t) => {
  const r = await conLeaseVero(t, { eofA: 8500, mortoA: 8500, passaOpzione: false });
  assert.equal(r.prove[0].proof.motivo, 'canale');
  assert.ok(r.prove[0].clock - r.prove[0].inizio <= 150, `waited ${r.prove[0].clock - r.prove[0].inizio} ms`);
  assert.equal(r.esito.outcome, 'stop-unknown');
});

test('real lease: the socket never closes: stop-unknown within the cap, never past deadline + 3 s', async (t) => {
  const r = await conLeaseVero(t, { eofA: null, mortoA: null, passaOpzione: true });
  assert.equal(r.esito.outcome, 'stop-unknown');
  assert.notEqual(r.esito.uscito, true);
  assert.ok(r.fine <= DEADLINE + gruppo.FINESTRA_USCITA_OLTRE_MAX_MS + 50, `ended at ${r.fine}`);
});

test('real lease: the close wait and the polling share ONE residual, never twice', async (t) => {
  // EOF at 8500 (1000 ms into the window), the pid never dies: the polling gets
  // what is left of the residual, so the proof ends by the cap and not 2x.
  const r = await conLeaseVero(t, { eofA: 8500, mortoA: null, passaOpzione: true });
  assert.equal(r.esito.outcome, 'stop-unknown');
  assert.ok(r.fine <= DEADLINE + gruppo.FINESTRA_USCITA_OLTRE_MAX_MS + 50, `ended at ${r.fine}`);
});

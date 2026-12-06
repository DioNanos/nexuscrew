'use strict';
// Stop of a process group without /proc (Darwin).
//
// macOS has no /proc: the group of a process comes from one `ps -axo
// pid=,pgid=,stat=` table, injected as `leggiProcessi`. These tests feed a
// synthetic table and a synthetic signal-zero probe; nothing real is run or
// signalled. Linux and Android never pass the seam and keep reading /proc.

const { test } = require('node:test');
const assert = require('node:assert');
const gruppo = require('../lib/fleet/group-stop.js');

const PGRP = 424242;
const PGRP_PROPRIO = 9001;
const NASCITA = 1795168800;

function tabellaDa(voci) {
  const t = new Map([[process.pid, { pgrp: PGRP_PROPRIO, stato: 'S' }]]);
  for (const [pid, pgrp, stato] of voci) t.set(pid, { pgrp, stato });
  return () => t;
}

function sondaChe(codice) {
  const chiamate = [];
  return {
    chiamate,
    inviaSegnaleZero: (pgrp) => {
      chiamate.push(pgrp);
      if (codice) { const e = new Error(codice); e.code = codice; throw e; }
      return true;
    },
  };
}

// A /proc that must never be touched: any read through it fails the test.
function procVietata() {
  const letture = [];
  const vieta = (p) => { letture.push(p); const e = new Error('no /proc here'); e.code = 'ENOENT'; throw e; };
  return { letture, procRoot: '/nonexistent-proc-root', leggiStat: vieta, leggiDir: vieta };
}

const capo = (stato = 'S', nascita = NASCITA) => () => ({ esito: 'presente', nascita, stato });
const capoAssente = () => ({ esito: 'assente', nascita: null });

// --- the ps reader ----------------------------------------------------------

test('leggiProcessiDarwin: execFile of /bin/ps, no shell, C/UTC env, timeout, parsed table', () => {
  const chiamate = [];
  const tab = gruppo.leggiProcessiDarwin({
    execImpl: (bin, args, opts) => {
      chiamate.push({ bin, args, opts });
      return { status: 0, stdout: '    0     0 Ss\n  100   100 Ss+\n  101   100 S<\n  102   100 Z\n' };
    },
  });
  assert.equal(chiamate.length, 1);
  assert.equal(chiamate[0].bin, '/bin/ps');
  assert.deepEqual(chiamate[0].args, ['-axo', 'pid=,pgid=,stat=']);
  assert.equal(chiamate[0].opts.timeout, 2000);
  assert.equal(chiamate[0].opts.env.LC_ALL, 'C');
  assert.equal(chiamate[0].opts.env.TZ, 'UTC');
  assert.equal(chiamate[0].opts.shell, undefined, 'no shell');
  assert.deepEqual(tab.get(100), { pgrp: 100, stato: 'S' });
  assert.deepEqual(tab.get(101), { pgrp: 100, stato: 'S' });
  assert.deepEqual(tab.get(102), { pgrp: 100, stato: 'Z' }, 'zombies are Z as in /proc');
  assert.deepEqual(tab.get(0), { pgrp: 0, stato: 'S' }, 'pgrp 0 is a valid value');
});

test('leggiProcessiDarwin: a failing, timed out or unreadable ps is null, never a partial table', () => {
  const run = (r) => gruppo.leggiProcessiDarwin({ execImpl: () => r });
  assert.equal(run({ status: 1, stdout: '  1 1 S\n' }), null, 'exit code');
  assert.equal(run({ status: null, signal: 'SIGTERM', stdout: '  1 1 S\n' }), null, 'timeout');
  assert.equal(run({ status: 0, stdout: '  1 1 S\n', error: new Error('boom') }), null, 'error');
  assert.equal(run({ status: 0, stdout: '' }), null, 'empty');
  assert.equal(run({ status: 0, stdout: '  1 1 S\n  garbage\n  2 2 S\n' }), null, 'one odd line');
  assert.equal(run({ status: 0, stdout: '  1 x S\n' }), null, 'non numeric pgid');
  assert.equal(run({ status: 0, stdout: '  1 1 S\n  1 2 S\n' }), null, 'duplicate pid');
  assert.equal(run({ status: 0, stdout: '  1 -1 S\n' }), null, 'negative pgid');
  assert.equal(gruppo.leggiProcessiDarwin({ execImpl: () => { throw new Error('spawn failed'); } }), null);
});

test('leggiPgrpDaProcessi: group, 0 when absent from the table, null when the table is unreadable', () => {
  const leggi = tabellaDa([[500, 77, 'S']]);
  assert.equal(gruppo.leggiPgrpDaProcessi(leggi, 500), 77);
  assert.equal(gruppo.leggiPgrpDaProcessi(leggi, 501), 0);
  assert.equal(gruppo.leggiPgrpDaProcessi(() => null, 500), null);
  assert.equal(gruppo.leggiPgrpDaProcessi(() => { throw new Error('x'); }, 500), null);
});

// --- the probe --------------------------------------------------------------

test('sondaGruppo su Darwin: il gruppo proprio viene dalla tabella, ESRCH e\' gruppo vuoto', () => {
  const s = sondaChe('ESRCH');
  const foto = gruppo.sondaGruppo({
    pgrp: PGRP, identita: { esito: 'presente', nascita: NASCITA },
    procRoot: '/nonexistent-proc-root',
    leggiProcessi: tabellaDa([]), leggiIdentita: capoAssente, ...s,
  });
  assert.equal(foto.qualita, 'noti');
  assert.equal(foto.motivo, 'esrch');
  assert.deepEqual(s.chiamate, [PGRP]);
});

test('sondaGruppo su Darwin: restano tutti i rifiuti', () => {
  const base = {
    pgrp: PGRP, identita: { esito: 'presente', nascita: NASCITA },
    procRoot: '/nonexistent-proc-root',
    leggiProcessi: tabellaDa([]), leggiIdentita: capoAssente,
  };
  const rifiuta = (extra, motivo) => {
    const s = sondaChe('ESRCH');
    const foto = gruppo.sondaGruppo({ ...base, ...s, ...extra });
    assert.equal(foto.qualita, 'ignoti', motivo);
    assert.equal(foto.motivo, motivo);
    assert.equal(s.chiamate.length, 0, `${motivo}: no signal`);
  };
  rifiuta({ leggiProcessi: () => null }, 'gruppo-proprio');
  rifiuta({ leggiProcessi: tabellaDa([]), pgrp: PGRP_PROPRIO }, 'gruppo-proprio');
  rifiuta({ leggiProcessi: () => new Map() }, 'gruppo-proprio');
  rifiuta({ identita: null }, 'identita');
  rifiuta({ leggiIdentita: undefined }, 'identita');
  rifiuta({ leggiIdentita: () => ({ esito: 'indeterminata', nascita: null }) }, 'identita');
  rifiuta({ leggiIdentita: capo('S', NASCITA + 1) }, 'riuso');
  rifiuta({ pgrp: 1 }, 'argomenti');
  // A live leader is a certain residue, without probing.
  const s = sondaChe('ESRCH');
  const vivo = gruppo.sondaGruppo({ ...base, ...s, leggiIdentita: capo('S') });
  assert.equal(vivo.motivo, 'capo-vivo');
  assert.equal(vivo.qualita, 'almeno');
  assert.equal(s.chiamate.length, 0);
});

test('sondaGruppo su Darwin: un capo zombie dell\'identita\' Darwin non e\' un capo vivo', () => {
  const s = sondaChe('ESRCH');
  const foto = gruppo.sondaGruppo({
    pgrp: PGRP, identita: { esito: 'presente', nascita: NASCITA },
    procRoot: '/nonexistent-proc-root',
    leggiProcessi: tabellaDa([]), leggiIdentita: capo('zombie'), ...s,
  });
  assert.equal(foto.motivo, 'esrch', 'the probe runs and decides');
  assert.equal(s.chiamate.length, 1);
});

// --- the post-exit observation: probe + census, no /proc --------------------

function osservaDarwin({ tabella, sonda, identita = capoAssente, nascita = NASCITA, extra = {} }) {
  const vieta = procVietata();
  const out = gruppo.osservaGruppoDopoUscita({
    pgrp: PGRP,
    identita: { esito: 'presente', nascita },
    deadlineAt: 2000,
    monoNow: () => 0,
    attesa: async () => {},
    procRoot: vieta.procRoot,
    leggiStat: vieta.leggiStat,
    leggiDir: vieta.leggiDir,
    leggiProcessi: tabella,
    leggiIdentita: identita,
    ...sonda,
    ...extra,
  });
  return out.then((foto) => ({ foto, vieta }));
}

test('Darwin, uscito: true: gruppo vuoto per ESRCH senza leggere /proc', async () => {
  const { foto, vieta } = await osservaDarwin({ tabella: tabellaDa([]), sonda: sondaChe('ESRCH') });
  assert.deepEqual(foto, { inGruppo: 0, fuoriGruppo: 0, qualita: 'noti' });
  assert.equal(vieta.letture.length, 0);
});

test('Darwin: un membro vivo nel gruppo e\' un residuo (censimento dalla tabella)', async () => {
  const { foto, vieta } = await osservaDarwin({
    tabella: tabellaDa([[424243, PGRP, 'S'], [999, 1, 'S']]),
    sonda: sondaChe(null),
    identita: capoAssente,
  });
  assert.equal(foto.qualita, 'almeno');
  assert.ok(foto.inGruppo >= 1);
  assert.equal(vieta.letture.length, 0);
});

test('Darwin: capo vivo resta un residuo certo, anche con la tabella vuota di membri', async () => {
  const { foto } = await osservaDarwin({ tabella: tabellaDa([]), sonda: sondaChe('ESRCH'), identita: capo('S') });
  assert.equal(foto.qualita, 'almeno');
  assert.equal(foto.inGruppo, 1);
});

test('Darwin: solo zombie nel gruppo, due censimenti a zero eseguibili: conteggio conclusivo con zombie', async () => {
  const { foto, vieta } = await osservaDarwin({
    tabella: tabellaDa([[PGRP, PGRP, 'Z'], [424244, PGRP, 'Z']]),
    sonda: sondaChe(null),
    identita: capo('zombie'),
    extra: { noti: [{ pid: PGRP, nascita: NASCITA }] },
  });
  assert.equal(foto.qualita, 'noti');
  assert.equal(foto.inGruppo, 0);
  assert.equal(foto.fuoriGruppo, 0);
  assert.ok(foto.zombie >= 1);
  assert.equal(vieta.letture.length, 0);
});

test('Darwin: zombie e un membro vivo insieme: il vivo e\' un residuo', async () => {
  const { foto } = await osservaDarwin({
    tabella: tabellaDa([[PGRP, PGRP, 'Z'], [424244, PGRP, 'R']]),
    sonda: sondaChe(null),
    identita: capo('zombie'),
    extra: { noti: [{ pid: PGRP, nascita: NASCITA }] },
  });
  assert.equal(foto.qualita, 'almeno');
  assert.equal(foto.inGruppo, 1);
});

test('Darwin: solo zombie ma elenco dei membri noti non disponibile: mai pulito', async () => {
  const { foto } = await osservaDarwin({
    tabella: tabellaDa([[424244, PGRP, 'Z']]),
    sonda: sondaChe(null),
    identita: capo('zombie'),
    extra: { noti: null },
  });
  assert.notEqual(foto.qualita, 'noti');
});

test('Darwin: ps illeggibile al censimento, capo con pid riusato, nessuna tabella: ignoto, il blocco resta', async () => {
  // The probe repeats four times; the census reads the table after the last
  // signal. From then on ps fails.
  const s = sondaChe(null);
  const dopoLeSonde = () => (s.chiamate.length >= 4 ? null : tabellaDa([[424244, PGRP, 'Z']])());
  const { foto } = await osservaDarwin({
    tabella: dopoLeSonde, sonda: s, identita: capo('zombie'),
    extra: { noti: [{ pid: PGRP, nascita: NASCITA }] },
  });
  assert.equal(s.chiamate.length, 4);
  assert.equal(foto.qualita, 'ignoti', 'ps fails at the census');
  const riuso = await osservaDarwin({
    tabella: tabellaDa([]), sonda: sondaChe('ESRCH'), identita: capo('S', NASCITA + 5),
  });
  assert.equal(riuso.foto.qualita, 'ignoti');
  assert.equal(riuso.foto.motivo, 'riuso');
  const senzaTabella = await osservaDarwin({ tabella: () => null, sonda: sondaChe('ESRCH') });
  assert.equal(senzaTabella.foto.qualita, 'ignoti');
  assert.equal(senzaTabella.foto.motivo, 'gruppo-proprio');
});

test('Darwin: il pid di un membro noto riusato da un altro processo non e\' un membro', async () => {
  // The known member pid is taken again by a different process (other birth),
  // now in a foreign group: it must not count as a leftover of the launch.
  const { foto } = await osservaDarwin({
    tabella: tabellaDa([[PGRP, PGRP, 'Z'], [31337, 55, 'S']]),
    sonda: sondaChe(null),
    identita: (pid) => (pid === 31337 ? capo('S', NASCITA + 9)() : capo('zombie')()),
    extra: { noti: [{ pid: PGRP, nascita: NASCITA }, { pid: 31337, nascita: NASCITA }] },
  });
  assert.equal(foto.qualita, 'noti');
  assert.equal(foto.fuoriGruppo, 0);
});

test('senza leggiProcessi il percorso resta quello di /proc', async () => {
  const foto = await gruppo.osservaGruppoDopoUscita({
    pgrp: PGRP, identita: { esito: 'presente', nascita: NASCITA },
    deadlineAt: 2000, monoNow: () => 0, attesa: async () => {},
    procRoot: '/nonexistent-proc-root',
    leggiIdentita: capoAssente,
    ...sondaChe('ESRCH'),
  });
  // /proc of the test is missing, so the own group is unreadable.
  assert.equal(foto.qualita, 'ignoti');
  assert.equal(foto.motivo, 'gruppo-proprio');
});

// --- a known member missing from the table is qualified on its own ----------

const MEMBRO_NOTO = 424250;
const notiConMembro = [{ pid: PGRP, nascita: NASCITA }, { pid: MEMBRO_NOTO, nascita: NASCITA }];

test('Darwin: a known live member missing from a partial table is never a clean group', async () => {
  // Positive probe, one zombie, the known member is alive but the table does
  // not list it: before the fix this was `noti` with zombie 1 (killed-zombie-held).
  const letti = [];
  const { foto } = await osservaDarwin({
    tabella: tabellaDa([[424244, PGRP, 'Z']]),
    sonda: sondaChe(null),
    identita: (pid) => { letti.push(pid); return pid === PGRP ? capoAssente() : capo('S')(); },
    extra: { noti: notiConMembro },
  });
  assert.ok(letti.includes(MEMBRO_NOTO), 'the missing member is qualified by its own identity read');
  assert.equal(foto.qualita, 'ignoti');
  const esito = gruppo.classificaEsito({ uscito: true, commit: { conti: {} }, dopo: foto });
  assert.notEqual(esito.outcome, 'killed-zombie-held');
  assert.notEqual(esito.outcome, 'killed-clean');
});

test('Darwin: a known member missing from the table with an indeterminate identity is unknown', async () => {
  const { foto } = await osservaDarwin({
    tabella: tabellaDa([[424244, PGRP, 'Z']]),
    sonda: sondaChe(null),
    identita: (pid) => (pid === PGRP ? capoAssente() : { esito: 'indeterminato', nascita: null }),
    extra: { noti: notiConMembro },
  });
  assert.equal(foto.qualita, 'ignoti');
});

test('Darwin: a known member missing from the table whose identity read throws is unknown', async () => {
  const { foto } = await osservaDarwin({
    tabella: tabellaDa([[424244, PGRP, 'Z']]),
    sonda: sondaChe(null),
    identita: (pid) => { if (pid === PGRP) return capoAssente(); throw new Error('ps gone'); },
    extra: { noti: notiConMembro },
  });
  assert.equal(foto.qualita, 'ignoti');
});

test('Darwin: a known member missing from the table and proven absent is conclusive', async () => {
  const { foto } = await osservaDarwin({
    tabella: tabellaDa([[424244, PGRP, 'Z']]),
    sonda: sondaChe(null),
    identita: () => capoAssente(),
    extra: { noti: notiConMembro },
  });
  assert.equal(foto.qualita, 'noti');
  assert.equal(foto.inGruppo, 0);
  assert.equal(foto.fuoriGruppo, 0);
  assert.ok(foto.zombie >= 1);
});

test('Darwin: census without an identity reader, known member missing from the table: unknown (fail closed)', async () => {
  const foto = await gruppo.osservaProduzioneLimitata({
    noti: [{ pid: MEMBRO_NOTO, exited: false }],
    limite: 2000,
    monoNow: () => 0,
    pgrpTarget: PGRP,
    escludiZombie: true,
    leggiProcessi: tabellaDa([[424244, PGRP, 'Z']]),
  });
  assert.equal(foto.qualita, 'ignoti');
});

test('Darwin: an exited known member missing from the table is skipped', async () => {
  const foto = await gruppo.osservaProduzioneLimitata({
    noti: [{ pid: MEMBRO_NOTO, exited: true }],
    limite: 2000,
    monoNow: () => 0,
    pgrpTarget: PGRP,
    escludiZombie: true,
    leggiProcessi: tabellaDa([[424244, PGRP, 'Z']]),
  });
  assert.equal(foto.qualita, 'noti');
});

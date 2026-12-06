'use strict';
// tests/fleet-boot-namesake.test.js — la voce failed del boot per un'omonima
// senza record porta la diagnosi di launch-state e dice la via d'uscita.
//
// PERCHE' QUESTO TEST ESISTE. Al boot una cella il cui nome e' occupato da una
// sessione senza record del lancio finiva tra i failed con il solo code
// SESSION_DUPLICATE: l'operatore non sapeva che cosa avesse davanti ne' da che
// parte uscire. Ora launch-state, a record assente, riferisce la diagnosi
// dell'omonima (lib/fleet/namesake.js) e la voce la porta; la riga di log dice
// la via d'uscita. Il contratto: la decisione non cambia (resta un fallimento
// dichiarato, mai uno skip) e la voce si allarga SOLO quando la diagnosi c'e'
// ed e' ben formata. Nessun tmux qui: il fleet e' un mock.
const { test } = require('node:test');
const assert = require('node:assert');
const { bootCells } = require('../lib/fleet/boot.js');

// Il documento della procedura, letterale: e' quello che la riga di log nomina.
const DOC = 'docs/NAMESAKE_WITHOUT_RECORD.md';

function httpError(status, msg, extra = {}) {
  return Object.assign(new Error(msg), { status, ...extra });
}
const duplicato = () => httpError(409, 'session already running', { fleetCode: 'SESSION_DUPLICATE' });

// Lo snapshot di launch-state a record assente, con l'omonima viva: la
// classificazione del lancio resta none, la diagnosi sta in namesake.
function statoConOmonima(over = {}) {
  return {
    ok: true, cell: 'A', inFlight: false, classification: 'none', launchId: null, phase: null,
    control: { armed: false, connected: false, launchId: null },
    namesake: {
      classification: 'namesake-without-record', sessionId: '$7', serverPid: 4242,
      quarantinedRecord: 'none', wayOut: 'stop-outside-nc', ...over,
    },
  };
}

// La riga di log del fallimento, com'era prima della diagnosi.
const RIGA_PRIMA = 'fleet-boot: failed A — duplicate session without a current proof (missing proofs: live, attested, control, lease)';

async function boot(launchState) {
  const righe = [];
  const fleet = {
    available: true,
    status: async () => ({ cells: [{ cell: 'A', boot: true }] }),
    up: async () => { throw duplicato(); },
    ...(launchState ? { launchState: async () => launchState } : {}),
  };
  const r = await bootCells(fleet, { log: (l) => righe.push(l) });
  assert.deepEqual(r.started, []);
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(r.unconfirmed, []);
  return { r, righe };
}

test('omonima senza record: la voce failed porta la diagnosi, la riga dice la via d\'uscita', async () => {
  const { r, righe } = await boot(statoConOmonima());
  assert.deepEqual(r.failed, [{
    cell: 'A', code: 'SESSION_DUPLICATE',
    namesake: {
      classification: 'namesake-without-record', sessionId: '$7', serverPid: 4242,
      quarantinedRecord: 'none', wayOut: 'stop-outside-nc',
    },
  }]);
  assert.equal(righe.length, 1);
  assert.ok(righe[0].includes('duplicate session without a current proof'), 'la riga resta quella del fallimento');
  assert.ok(righe[0].includes('missing proofs: live, attested, control, lease'), 'le prove mancanti restano');
  assert.ok(righe[0].includes('namesake session $7 on tmux server 4242 without a launch record'), righe[0]);
  assert.ok(righe[0].includes(`to stop it follow ${DOC}`), `la riga dice dove sta la procedura: ${righe[0]}`);
});

test('un record in quarantena la nomina: la voce e la riga dicono che NC non la ferma per nome', async () => {
  const { r, righe } = await boot(statoConOmonima({ quarantinedRecord: 'named', wayOut: 'record-in-quarantine' }));
  assert.equal(r.failed[0].namesake.quarantinedRecord, 'named');
  assert.equal(r.failed[0].namesake.wayOut, 'record-in-quarantine');
  assert.ok(righe[0].includes('a record in quarantine names it on this server, NC does not stop it by name'), righe[0]);
  assert.ok(righe[0].includes(DOC));
  assert.ok(!righe[0].includes('to stop it follow'), 'la via d\'uscita fuori da NC non le si consiglia');
});

test('has-session muto: la voce dichiara che non sa, la riga lo dice', async () => {
  const { r, righe } = await boot({ ...statoConOmonima(), namesake: { classification: 'namesake-undeclared' } });
  assert.deepEqual(r.failed, [{ cell: 'A', code: 'SESSION_DUPLICATE', namesake: { classification: 'namesake-undeclared' } }]);
  assert.ok(righe[0].includes('has-session gave no verdict on the namesake session'), righe[0]);
});

test('prove non lette: la riga lo dice, non consiglia la procedura', async () => {
  const { r, righe } = await boot(statoConOmonima({ sessionId: null, serverPid: null, quarantinedRecord: 'not-read', wayOut: 'unknown' }));
  assert.equal(r.failed[0].namesake.wayOut, 'unknown');
  assert.ok(righe[0].includes('its proofs were not read'), righe[0]);
  assert.ok(!righe[0].includes('to stop it follow'));
});

test('daemon senza diagnosi (versione vecchia): la voce resta {cell, code}, la riga quella di prima', async () => {
  const stato = statoConOmonima();
  delete stato.namesake;
  const { r, righe } = await boot(stato);
  assert.deepEqual(r.failed, [{ cell: 'A', code: 'SESSION_DUPLICATE' }]);
  assert.deepEqual(righe, [RIGA_PRIMA]);
});

test('senza launchState: la voce resta {cell, code}, la riga quella di prima', async () => {
  const { r, righe } = await boot(null);
  assert.deepEqual(r.failed, [{ cell: 'A', code: 'SESSION_DUPLICATE' }]);
  assert.deepEqual(righe, [RIGA_PRIMA]);
});

test('diagnosi malformata: la voce resta {cell, code}, nel log niente di quello che non si capisce', async () => {
  const malformate = [
    { classification: 'namesake-without-record', sessionId: '/etc/passwd', serverPid: 4242, quarantinedRecord: 'none' },
    { classification: 'namesake-without-record', sessionId: '$7', serverPid: '4242', quarantinedRecord: 'none' },
    { classification: 'namesake-without-record', sessionId: '$7', serverPid: 4242, quarantinedRecord: 'presente' },
    { classification: 'live', sessionId: '$7' },
    'namesake-without-record',
  ];
  for (const namesake of malformate) {
    const { r, righe } = await boot({ ...statoConOmonima(), namesake });
    assert.deepEqual(r.failed, [{ cell: 'A', code: 'SESSION_DUPLICATE' }], `malformata: ${JSON.stringify(namesake)}`);
    assert.deepEqual(righe, [RIGA_PRIMA], `malformata: ${JSON.stringify(namesake)}`);
  }
});

test('la via d\'uscita scritta male non passa com\'era: vale quella della quarantena', async () => {
  // La decisione non si affida a un campo che contraddice gli altri.
  const { r } = await boot(statoConOmonima({ quarantinedRecord: 'named', wayOut: 'stop-outside-nc' }));
  assert.equal(r.failed[0].namesake.wayOut, 'record-in-quarantine');
});

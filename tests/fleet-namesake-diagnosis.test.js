'use strict';
// tests/fleet-namesake-diagnosis.test.js — la diagnosi, in sola lettura, di una
// sessione omonima a record assente.
//
// PERCHE' QUESTO TEST ESISTE. Una sessione che porta il nome di una cella
// senza il record del lancio: NC rifiuta il down (409 IDENTITY_UNVERIFIED) e
// fa bene, il nome e' un indirizzo riutilizzabile. Ma taceva su tutto il resto:
// l'operatore non sapeva quale sessione avesse davanti ne' da che parte
// uscire. Ora il rifiuto porta le prove lette (id $N, pid del server tmux,
// quarantena) e la frase dice la via d'uscita; lo stesso fa launch-state, e da
// li' la voce failed del boot (tests/fleet-boot-namesake.test.js).
//
// Il contratto fissato qui:
//   - il 409 non cambia nel resto: stato, codice, fase, la frase di prima. La
//     diagnosi si AGGIUNGE in data;
//   - nessun effetto: niente kill, niente new-session, nessuna scrittura nella
//     root dei file; solo client tmux in lettura;
//   - a omonima assente e a has-session muto niente diagnosi e nessuna lettura
//     oltre has-session: un verdetto che non c'e' non si inventa;
//   - la quarantena dice «nomina» solo con id, pid e nascita uguali: il pid da
//     solo si riusa.
// Il tmux qui e' finto (scenario su file, log delle chiamate); quello vero e'
// in tests/fleet-namesake-procedure.test.js.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const W = require('./helpers/launch-world.js');
const { phaseOf } = require('../lib/fleet/causes.js');

// Il documento della procedura, letterale: e' quello che la frase del 409
// nomina e che la voce del boot rimanda.
const DOC = 'docs/NAMESAKE_WITHOUT_RECORD.md';
const FRASE = `down rifiutato per la cella ${W.CELLA}: sessione omonima presente ma senza record del lancio di questo NC (nessuna azione eseguita)`;
const ID_OMONIMA = '$12';

// --- il mondo --------------------------------------------------------------
// Il mondo di launch-world (HOME, definizioni, root dei file) con un tmux finto
// nostro, pilotato dallo scenario:
//   omonima     true: has-session trova la sessione con quel nome
//   hasSession  'muto': has-session esce 1 senza il verdetto d'assenza
//   letturaId   'muto': la lettura di id e pid del server fallisce
//   pidServer   il pid del server che la lettura stampa
//   sessioni    l'elenco del server: [{ id: '$N', nome }]
// Il pid del server e' quello del processo del test: la sua nascita si legge
// da /proc, come quella di un server tmux vero.
function fintoTmux(d) {
  return `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const argv = process.argv.slice(2);
const args = argv[0] === '-S' ? argv.slice(2) : argv;
let S = {};
try { S = JSON.parse(fs.readFileSync(${JSON.stringify(d.scenarioPath)}, 'utf8')); } catch (_) {}
try { fs.appendFileSync(${JSON.stringify(d.callsLog)}, JSON.stringify(args) + '\\n'); } catch (_) {}
if (args[0] === 'has-session') {
  if (S.hasSession === 'muto') { process.stderr.write('lost connection\\n'); process.exit(1); }
  if (S.omonima === true) process.exit(0);
  process.stderr.write("can't find session: " + args[args.indexOf('-t') + 1] + '\\n');
  process.exit(1);
}
if (args[0] === 'display-message' && args.includes(';')) {
  if (S.letturaId === 'muto') { process.stderr.write('lost connection\\n'); process.exit(1); }
  process.stdout.write(String(S.pidServer) + '\\n');
  for (const s of S.sessioni || []) process.stdout.write(s.id + ':' + s.nome + '\\n');
  process.exit(0);
}
process.exit(0);
`;
}

function mondo(t, scenario = {}, opzioni = {}) {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  W.impostaScenario(d, { pidServer: process.pid, sessioni: [{ id: ID_OMONIMA, nome: W.SESSIONE }], ...scenario });
  fs.writeFileSync(d.tmuxBin, fintoTmux(d), { mode: 0o755 });
  fs.chmodSync(d.tmuxBin, 0o755);
  const { runtime } = W.apriRuntime(d, opzioni);
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  return { ...d, runtime };
}

// --- gli attrezzi ----------------------------------------------------------

// L'esito di una promessa, qualunque sia: { valore } oppure { errore }.
async function esitoDi(p) {
  try { return { valore: await p }; } catch (e) { return { errore: e }; }
}

async function il409Di(p) {
  const { errore, valore } = await esitoDi(p);
  assert.ok(errore, `atteso un rifiuto, arrivato ${JSON.stringify(valore)}`);
  assert.equal(errore.status, 409, `atteso 409, arrivato ${errore.status}: ${errore.message}`);
  assert.equal(errore.fleetCode, 'IDENTITY_UNVERIFIED');
  // La fase e' quella che la causa del down ha sempre dato: `teardown` non
  // e' nell'enum chiuso delle fasi (lib/fleet/causes.js), quindi il corpo dice
  // UNKNOWN, prima come adesso. Il contratto qui e' che non cambi.
  assert.equal(errore.fleetPhase, phaseOf('teardown'));
  return errore;
}

// Il corpo della risposta come lo compone il router della fleet
// (lib/fleet/routes.js: error, poi data, poi la causa).
const corpoDel409 = (e) => ({
  error: String(e.message),
  ...(e.data || {}),
  ...(e.fleetCode ? { code: e.fleetCode, phase: phaseOf(e.fleetPhase) } : {}),
});

// I FILE della root dei file, parola per parola: ogni file col suo sha256, in
// nessun ordine particolare. Le directory non si contano e il lucchetto dello
// scrittore resta fuori: `launch-targets/` col suo `.writer-lock.json` li
// crea il down da sempre, prima della lettura del record (assicuraScrittore),
// e non sono della diagnosi.
function fotografia(dir) {
  const fuori = [];
  const visita = (base) => {
    if (!fs.existsSync(base)) return;
    for (const v of fs.readdirSync(base, { withFileTypes: true })) {
      if (v.name === '.writer-lock.json') continue;
      const p = path.join(base, v.name);
      if (v.isDirectory()) visita(p);
      else fuori.push(`${path.relative(dir, p)} ${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`);
    }
  };
  visita(dir);
  return fuori.sort();
}

const comandi = (d) => W.chiamateTmux(d).map((a) => a[0]);
const lettureId = (d) => W.chiamateTmux(d).filter((a) => a[0] === 'display-message' && a.includes(';')).length;

// La nascita di un processo (campo 22 di /proc/<pid>/stat), letta qui per
// conto suo: e' quella che il record del lancio porta come serverStarttime.
function nascitaDi(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
}

// Un record nella quarantena, come lo lascia il commit di una riconciliazione
// (launch-targets/reconciled/, mai potato).
function inQuarantena(d, nome, dato) {
  const dir = path.join(d.filesRoot, 'launch-targets', 'reconciled');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, nome), `${JSON.stringify(dato)}\n`, { mode: 0o600 });
}

const nominaViva = (over = {}) => ({
  sessionId: ID_OMONIMA, serverPid: process.pid, serverStarttime: nascitaDi(process.pid), ...over,
});

// Un file qualunque nella quarantena, col suo testo esatto.
function testoInQuarantena(d, nome, testo) {
  inQuarantena(d, nome, null);
  fs.writeFileSync(path.join(d.filesRoot, 'launch-targets', 'reconciled', nome), testo, { mode: 0o600 });
}

const NESSUNA_PROVA = {
  classification: 'namesake-without-record', sessionId: null, serverPid: null,
  quarantinedRecord: 'not-read', wayOut: 'unknown',
};

const senzaEffetti = (d, prima, letturaAttese) => {
  assert.deepEqual(fotografia(d.filesRoot), prima, 'nessuna scrittura nella root dei file');
  const c = comandi(d);
  assert.ok(!c.includes('kill-session'), 'nessun kill-session');
  assert.ok(!c.includes('new-session'), 'nessun new-session');
  assert.equal(lettureId(d), letturaAttese, 'letture di id e pid del server');
};

// --- 1. down: l'omonima c'e' ------------------------------------------------

test('omonima presente: il 409 porta la diagnosi e dice la via d\'uscita, con nessun effetto', async (t) => {
  const d = mondo(t, { omonima: true });
  const prima = fotografia(d.filesRoot);
  const e = await il409Di(d.runtime.down(W.CELLA));
  // Il testo del 409, per chi legge il log: il corpo com'era com'e' adesso.
  console.log(`NAMESAKE-409 ${JSON.stringify(corpoDel409(e))}`);
  assert.ok(e.message.startsWith(FRASE), `la frase di prima resta in testa: ${e.message}`);
  assert.deepEqual(Object.keys(e.data).sort(),
    ['classification', 'quarantinedRecord', 'serverPid', 'sessionId', 'wayOut']);
  assert.equal(e.data.classification, 'namesake-without-record');
  assert.equal(e.data.sessionId, ID_OMONIMA);
  assert.equal(e.data.serverPid, process.pid);
  assert.equal(e.data.quarantinedRecord, 'none', 'nessun record in quarantena la nomina');
  assert.equal(e.data.wayOut, 'stop-outside-nc');
  assert.ok(e.message.includes(DOC), `la frase dice dove sta la via d'uscita: ${e.message}`);
  assert.ok(e.message.includes(ID_OMONIMA), `la frase dice l'id della sessione: ${e.message}`);
  assert.ok(!JSON.stringify(e.data).includes(d.filesRoot), 'nessun path nella diagnosi');
  senzaEffetti(d, prima, 1);
});

test('restart: stesso 409, stessa diagnosi, nessun rilancio', async (t) => {
  const d = mondo(t, { omonima: true });
  const prima = fotografia(d.filesRoot);
  const e = await il409Di(d.runtime.restart(W.CELLA));
  assert.ok(e.message.startsWith(FRASE));
  assert.deepEqual(e.data, {
    classification: 'namesake-without-record', sessionId: ID_OMONIMA, serverPid: process.pid,
    quarantinedRecord: 'none', wayOut: 'stop-outside-nc',
  });
  senzaEffetti(d, prima, 1);
});

// --- 2. down: l'omonima non c'e', o non si sa -------------------------------

test('omonima assente: down gia\' fermo com\'era, nessuna lettura oltre has-session', async (t) => {
  const d = mondo(t, { omonima: false });
  const prima = fotografia(d.filesRoot);
  const { valore, errore } = await esitoDi(d.runtime.down(W.CELLA));
  assert.ok(!errore, `nessun rifiuto: ${errore && errore.message}`);
  assert.equal(valore.outcome, 'alreadyAbsent');
  assert.equal(valore.killed, false);
  assert.ok(!('namesake' in valore), 'niente da diagnosticare');
  assert.deepEqual(fotografia(d.filesRoot), prima);
  assert.ok(comandi(d).includes('has-session'));
  assert.equal(lettureId(d), 0, 'la diagnosi si legge solo se c\'e\' un\'omonima');
});

test('has-session muto: 409 non dichiarabile com\'era, nessuna diagnosi, nessuna lettura oltre has-session', async (t) => {
  const d = mondo(t, { omonima: true, hasSession: 'muto' });
  const prima = fotografia(d.filesRoot);
  const e = await il409Di(d.runtime.down(W.CELLA));
  assert.match(e.message, /esito del has-session non dichiarabile, assenza della sessione non provata/);
  assert.equal(e.data, undefined, 'un verdetto che non c\'e\' non si inventa');
  assert.deepEqual(fotografia(d.filesRoot), prima);
  assert.equal(lettureId(d), 0);
  assert.ok(!comandi(d).includes('kill-session'));
});

// --- 3. down: la quarantena -------------------------------------------------

test('quarantena: un record con id, pid e nascita uguali nomina la sessione', async (t) => {
  const d = mondo(t, { omonima: true });
  inQuarantena(d, `${W.SESSIONE}-aaaaaaaaaaaaaaaa.json`, nominaViva());
  const prima = fotografia(d.filesRoot);
  const e = await il409Di(d.runtime.down(W.CELLA));
  console.log(`NAMESAKE-409 ${JSON.stringify(corpoDel409(e))}`);
  assert.equal(e.data.quarantinedRecord, 'named');
  assert.equal(e.data.wayOut, 'record-in-quarantine');
  assert.match(e.message, /Un record in quarantena nomina questa sessione \(\$12\) su questo server/);
  assert.ok(e.message.includes(DOC));
  assert.ok(!e.message.includes('fuori da NC'), 'la via d\'uscita fuori da NC vale per un\'altra sessione');
  senzaEffetti(d, prima, 1);
});

test('quarantena: id diverso, pid diverso o nascita diversa non la nominano', async (t) => {
  const d = mondo(t, { omonima: true });
  inQuarantena(d, 'altra-bbbbbbbbbbbbbbbb.json', nominaViva({ sessionId: '$13' }));
  inQuarantena(d, 'altro-cccccccccccccccc.json', nominaViva({ serverPid: process.pid + 1 }));
  inQuarantena(d, `${W.SESSIONE}-dddddddddddddddd.json`, nominaViva({ serverStarttime: nascitaDi(process.pid) + 1 }));
  const e = await il409Di(d.runtime.down(W.CELLA));
  assert.equal(e.data.quarantinedRecord, 'none');
  assert.equal(e.data.wayOut, 'stop-outside-nc');
});

test('quarantena: id e pid uguali senza nascita non la provano', async (t) => {
  const d = mondo(t, { omonima: true });
  // Il pid da solo si riusa: senza la nascita, da una delle due parti, il
  // record non dimostra di parlare di questo server.
  inQuarantena(d, `${W.SESSIONE}-eeeeeeeeeeeeeeee.json`, { sessionId: ID_OMONIMA, serverPid: process.pid });
  const e = await il409Di(d.runtime.down(W.CELLA));
  assert.equal(e.data.quarantinedRecord, 'unproven');
  assert.equal(e.data.wayOut, 'record-in-quarantine');
  assert.match(e.message, /senza la nascita che lo provi/);
});

test('quarantena: un file non interpretabile non lascia dire «nessuno»', async (t) => {
  const d = mondo(t, { omonima: true });
  inQuarantena(d, 'rotta.json', null); // "null" e' JSON valido: non e' un record, e non da' errore
  testoInQuarantena(d, 'troncata.json', '{"sessionId":"$12","serverPid":'); // a meta': non si interpreta
  inQuarantena(d, 'altra-ffffffffffffffff.json', nominaViva({ sessionId: '$13' }));
  const e = await il409Di(d.runtime.down(W.CELLA));
  assert.equal(e.data.quarantinedRecord, 'unreadable');
  assert.equal(e.data.wayOut, 'unknown');
  assert.doesNotMatch(e.message, /fuori da NC/);
});

test('quarantena: chi la nomina vale anche accanto a un file non interpretabile', async (t) => {
  const d = mondo(t, { omonima: true });
  testoInQuarantena(d, 'troncata.json', '{"sessionId":"$12","serverPid":');
  inQuarantena(d, `${W.SESSIONE}-aaaaaaaaaaaaaaaa.json`, nominaViva());
  const e = await il409Di(d.runtime.down(W.CELLA));
  assert.equal(e.data.quarantinedRecord, 'named');
});

test('id non leggibile: nessuna prova letta, quarantena non letta', async (t) => {
  const d = mondo(t, { omonima: true, letturaId: 'muto' });
  inQuarantena(d, `${W.SESSIONE}-aaaaaaaaaaaaaaaa.json`, nominaViva());
  const e = await il409Di(d.runtime.down(W.CELLA));
  assert.deepEqual(e.data, NESSUNA_PROVA);
  assert.ok(e.message.startsWith(FRASE));
  assert.match(e.message, /non ha letto le prove/);
});

test('id letto ma la sessione non e\' nell\'elenco: nessuna prova letta', async (t) => {
  // has-session la trova, l'elenco no (e' morta fra le due letture): la lettura
  // non dichiara niente.
  const d = mondo(t, { omonima: true, sessioni: [] });
  const e = await il409Di(d.runtime.down(W.CELLA));
  assert.deepEqual(e.data, NESSUNA_PROVA);
});

// --- 4. launch-state --------------------------------------------------------

test('launch-state a record assente con omonima: classification resta none, la diagnosi si aggiunge', async (t) => {
  const d = mondo(t, { omonima: true });
  const prima = fotografia(d.filesRoot);
  const st = await d.runtime.launchState(W.CELLA);
  console.log(`NAMESAKE-LS ${JSON.stringify(st)}`);
  assert.equal(st.ok, true);
  assert.equal(st.inFlight, false);
  assert.equal(st.classification, 'none', 'la classificazione del lancio resta quella');
  assert.equal(st.launchId, null);
  assert.deepEqual(st.namesake, {
    classification: 'namesake-without-record', sessionId: ID_OMONIMA, serverPid: process.pid,
    quarantinedRecord: 'none', wayOut: 'stop-outside-nc',
  });
  assert.ok(!JSON.stringify(st).includes(d.filesRoot), 'nessun path nella risposta');
  assert.deepEqual(fotografia(d.filesRoot), prima, 'launch-state non scrive');
  const c = comandi(d);
  assert.ok(!c.includes('kill-session') && !c.includes('new-session'));
  assert.equal(lettureId(d), 1);
});

test('launch-state a omonima assente: la risposta com\'era, senza namesake', async (t) => {
  const d = mondo(t, { omonima: false });
  const st = await d.runtime.launchState(W.CELLA);
  assert.equal(st.classification, 'none');
  assert.ok(!('namesake' in st), 'nessuna omonima, nessuna diagnosi');
  assert.equal(lettureId(d), 0);
});

test('launch-state con has-session muto: dichiara di non sapere', async (t) => {
  const d = mondo(t, { omonima: true, hasSession: 'muto' });
  const st = await d.runtime.launchState(W.CELLA);
  assert.equal(st.classification, 'none');
  assert.deepEqual(st.namesake, { classification: 'namesake-undeclared' });
  assert.equal(lettureId(d), 0);
});

test('launch-state con un lancio in corso: nessuna diagnosi, la catena non si aspetta', async (t) => {
  // Con un up in corso la sessione con quel nome puo' essere quella che sta
  // nascendo: non si legge niente. La barriera e' la protezione che l'up
  // aspetta dopo aver preso la catena e prima di scrivere il record; rilascio
  // nel finally, anche su rosso.
  let segnala; const arrivato = new Promise((ok) => { segnala = ok; });
  let libera; const via = new Promise((ok) => { libera = ok; });
  const d = mondo(t, { omonima: true }, { ensureProtection: () => { segnala(); return via; } });
  const p = d.runtime.up(W.CELLA).catch(() => {});
  try {
    await arrivato;
    assert.equal(fs.existsSync(W.fileRecord(d)), false, 'il record non c\'e\' ancora');
    const letturePrima = lettureId(d);
    const t0 = Date.now();
    const st = await d.runtime.launchState(W.CELLA);
    assert.ok(Date.now() - t0 < 2000, 'launch-state non aspetta la catena');
    assert.equal(st.inFlight, true);
    assert.ok(!('namesake' in st), 'con un lancio in corso nessuna diagnosi');
    assert.equal(lettureId(d), letturePrima, 'nessuna lettura dell\'omonima');
  } finally {
    libera();
    await p;
  }
});

// --- 5. il modulo, da solo --------------------------------------------------

test('modulo: la quarantena oltre il tetto non si dichiara letta tutta', async (t) => {
  const namesake = require('../lib/fleet/namesake.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-namesake-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  inQuarantena({ filesRoot: root }, 'una.json', nominaViva({ sessionId: '$13' }));
  inQuarantena({ filesRoot: root }, 'due.json', nominaViva({ sessionId: '$14' }));
  const tmuxExec = async () => ({
    err: null, code: 0, stdout: `${process.pid}\n${ID_OMONIMA}:${W.SESSIONE}\n`, stderr: '',
  });
  const base = { presenza: 'presente', tmuxExec, sessione: W.SESSIONE, targetRoot: root, nascitaProc: () => nascitaDi(process.pid) };
  const tutta = await namesake.diagnostica(base);
  assert.equal(tutta.quarantinedRecord, 'none');
  const tagliata = await namesake.diagnostica({ ...base, tettoQuarantena: 1 });
  assert.equal(tagliata.quarantinedRecord, 'unreadable', 'letta in parte: non si dice «nessuno»');
});

test('modulo: senza un verdetto di presenza non si legge niente', async (t) => {
  const namesake = require('../lib/fleet/namesake.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-namesake-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let chiamate = 0;
  const tmuxExec = async () => { chiamate += 1; throw new Error('non doveva leggere'); };
  assert.equal(await namesake.diagnostica({ presenza: 'assente', tmuxExec }), null, 'assenza provata: niente');
  assert.deepEqual(await namesake.diagnostica({ presenza: 'non-dichiarata', tmuxExec }),
    { classification: 'namesake-undeclared' });
  assert.equal(chiamate, 0);
  const guasta = await namesake.diagnostica({ presenza: 'presente', tmuxExec, sessione: W.SESSIONE, targetRoot: root });
  assert.deepEqual(guasta, NESSUNA_PROVA, 'una lettura che fallisce non lancia e non inventa prove');
});

test('modulo: una diagnosi malformata non passa, una buona torna coi soli campi noti', () => {
  const namesake = require('../lib/fleet/namesake.js');
  assert.equal(namesake.DOC, DOC, 'il documento che il codice nomina e quello del test');
  const buona = {
    classification: 'namesake-without-record', sessionId: '$7', serverPid: 4242,
    quarantinedRecord: 'named', wayOut: 'record-in-quarantine', inPiu: 'non si copia',
  };
  assert.deepEqual(namesake.bounded(buona), {
    classification: 'namesake-without-record', sessionId: '$7', serverPid: 4242,
    quarantinedRecord: 'named', wayOut: 'record-in-quarantine',
  });
  // La via d'uscita si ricalcola: una che contraddice la quarantena non passa com'era.
  assert.equal(namesake.bounded({ ...buona, wayOut: 'stop-outside-nc' }).wayOut, 'record-in-quarantine');
  assert.deepEqual(namesake.bounded({ classification: 'namesake-undeclared', path: '/etc/passwd' }),
    { classification: 'namesake-undeclared' });
  const malformate = [
    null, undefined, 'namesake', [], {},
    { ...buona, classification: 'live' },
    { ...buona, sessionId: '$7; rm -rf /' },
    { ...buona, sessionId: '/etc/passwd' },
    { ...buona, serverPid: '4242' },
    { ...buona, serverPid: -1 },
    { ...buona, quarantinedRecord: 'presente' },
    { ...buona, sessionId: null },                   // id ignoto con server e quarantena letti
    { ...buona, sessionId: null, serverPid: null, quarantinedRecord: 'named' },
    { ...buona, serverPid: null },                   // id letto senza il suo server
  ];
  for (const m of malformate) assert.equal(namesake.bounded(m), null, `malformata: ${JSON.stringify(m)}`);
  assert.deepEqual(namesake.bounded({
    classification: 'namesake-without-record', sessionId: null, serverPid: null,
    quarantinedRecord: 'not-read', wayOut: 'stop-outside-nc',
  }), NESSUNA_PROVA);
});

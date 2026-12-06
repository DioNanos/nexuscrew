'use strict';
// P1-b: il valutatore unico, le prove di morte e il commit condiviso del down.
// Mondo finto e isolato (tests/helpers/launch-world.js): nessun tmux reale,
// nessun servizio vivo. I processi «supervisore» e «server» sono figli di test
// fermati SOLO per PID esatto.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const launchTarget = require('../lib/fleet/launch-target.js');
const radici = require('../lib/fleet/vl-roots.js');
const { leggiStarttimeProc, leggiIdentitaProc } = require('../lib/fleet/definitions.js');
const { sharedTmuxSocketPath } = require('../lib/runtime/env.js');
const W = require('./helpers/launch-world.js');
const { valutaLancio, proveBoot, BLOCCHI } = require('../lib/fleet/launch-reconcile.js');
const { esitoAssenzaSessione } = require('../lib/fleet/runtime.js');
const processIdentity = require('../lib/fleet/process-identity.js');
const vlHostStop = require('../lib/fleet/vl-host-stop.js');

const { OWNER_INSTANCE_ID } = W;
const { vlCellBaseDir } = require('../lib/fleet/managed.js');
const LID = 'ab'.repeat(8);
const BOOT_ORA = '11111111-1111-4111-8111-111111111111';
const BOOT_PRIMA = '22222222-2222-4222-8222-222222222222';
const NS = '4026531836';

function nodoOra(over = {}) {
  return () => ({ bootId: BOOT_ORA, pidNamespaceInode: NS, ...over });
}

// The real inode of the pid namespace of this process. The child of
// mondoVlCrashato is spawned from here and writes its own into the record,
// and a valid proof of boot wants it equal to the one the runtime claims.
// Where /proc is missing (darwin, Android) the constant stays, as before.
function inodeNsReale() {
  try { return fs.readlinkSync('/proc/self/ns/pid').replace(/^pid:\[(.*)\]$/, '$1'); } catch (_) { return NS; }
}

function figlioVivo(t) {
  const f = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000000);'], { detached: true, stdio: 'ignore' });
  f.unref();
  t.after(() => { try { process.kill(f.pid, 'SIGKILL'); } catch (_) { /* gia' uscito */ } });
  return f;
}

// Ferma per PID esatto e ATTENDE la scomparsa senza bloccare l'event loop
// (altrimenti il figlio resta zombie finche' libuv non lo raccoglie).
async function morto(pid) {
  process.kill(pid, 'SIGKILL');
  const fine = Date.now() + 5000;
  while (Date.now() < fine) {
    try { process.kill(pid, 0); } catch (_) { return; }
    await new Promise((r) => setTimeout(r, 20));
  }
}

// Scrive un record v2 fino alla fase richiesta, con le API del modulo.
function scrivi(d, fase, {
  bootId = BOOT_PRIMA, pidNs = NS, owner = null, socket = sharedTmuxSocketPath(),
  created = {}, attested = null, famiglia = d.famiglia, launchId = LID,
} = {}) {
  const vl = famiglia === 'vl';
  const own = vl ? OWNER_INSTANCE_ID : owner;
  const r = launchTarget.registraPrepared(d.filesRoot, d.sessione, {
    launchId, family: famiglia, cellId: d.cella, ownerInstanceId: own, tmuxSocket: socket,
    bootId, pidNs, daemonInc: 'inc-0',
    res: vl ? { vlOwner: OWNER_INSTANCE_ID, vlRoot: radici.radiceServer(d.home, OWNER_INSTANCE_ID, d.cella) } : null,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  const passi = ['creating', 'created', 'attested'];
  let da = 'prepared';
  for (const a of passi) {
    if (fase === da) break;
    const campi = a === 'created' ? { sessionId: '$5', windowId: '@7', paneId: '%9', ...created }
      : a === 'attested' ? { ...attested } : {};
    const av = launchTarget.avanza(d.filesRoot, d.sessione, { launchId, da, a, campi });
    assert.equal(av.ok, true, JSON.stringify(av));
    da = a;
  }
}

function conoscenza(d, over = {}) {
  return { owner: true, cfg: { identitaNodoKernel: nodoOra(), ...over } };
}

function chiamate(d) { return W.chiamateTmux(d).map((a) => a.join(' ')); }

function quarantena(d, launchId = LID) {
  return launchTarget.percorsoQuarantena(d.filesRoot, d.sessione, launchId);
}

async function down(d, opz) {
  const { runtime } = W.apriRuntime(d, opz);
  return { runtime, esito: () => runtime.down(d.cella) };
}

const BLOCCO = (e) => e.fleetCode === 'IDENTITY_UNVERIFIED';

// ---------------------------------------------------------------------------
// prepared: questo lancio non ha emesso new-session
// ---------------------------------------------------------------------------

test('prepared (other): il down lo riconcilia, record in quarantena, nessun kill, l\'up riparte', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'prepared');
  const bytes = fs.readFileSync(W.fileRecord(d), 'utf8');
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const r = await runtime.down(d.cella);
  assert.equal(r.ok, true);
  assert.equal(r.outcome, 'resolved-unlaunched');
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'assente');
  assert.equal(fs.readFileSync(quarantena(d), 'utf8'), bytes, 'i byte del record, intatti');
  assert.equal(fs.statSync(quarantena(d)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(quarantena(d))).mode & 0o777, 0o700);
  assert.ok(!chiamate(d).some((c) => c.includes('kill-session') || c.includes('$') || c.includes('%')),
    'sola lettura: nessun comando distruttivo e nessun id');
  assert.equal(fs.existsSync(launchTarget.percorsoJournal(d.filesRoot, d.sessione)), false);
  assert.equal((await runtime.up(d.cella)).ok, true);
});

test('prepared con sessione omonima viva: nessuna prova di assenza, record intatto', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'prepared');
  W.impostaScenario(d, { omonima: true });
  const prima = fs.readFileSync(W.fileRecord(d), 'utf8');
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
  assert.equal(fs.readFileSync(W.fileRecord(d), 'utf8'), prima);
  assert.equal(fs.existsSync(quarantena(d)), false);
});

test('prepared (vl) con root assente: host -> claim -> record, nell\'ordine', async (t) => {
  const d = mondoVlCrashato(t);
  const ordine = [];
  const origCommit = launchTarget.riconciliaRecord;
  launchTarget.riconciliaRecord = (...a) => { ordine.push(`record(claim=${W.lease(d).length})`); return origCommit.apply(launchTarget, a); };
  t.after(() => { launchTarget.riconciliaRecord = origCommit; });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-unlaunched');
  // La prova che chiude e' la fase (phase-proof rule): un record fermo in prepared non
  // e' mai entrato nella creazione, root assente o meno.
  assert.equal(r.host, 'never-materialized');
  assert.deepStrictEqual(ordine, ['record(claim=0)'], 'la claim e\' sciolta PRIMA del commit del record');
  assert.deepStrictEqual(W.lease(d), []);
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'assente');
});

test('prepared (vl) con root preesistente e nessun contesto: la prova di fase chiude il tentativo, la root non si tocca', async (t) => {
  const d = W.scriviMondo({ famiglia: 'vl' });
  t.after(() => W.pulisci(d));
  const root = radici.radiceServer(d.home, OWNER_INSTANCE_ID, d.cella);
  await radici.riserva({ home: d.home, root, launchId: LID, ownerInstanceId: OWNER_INSTANCE_ID, cellId: d.cella, budgetMs: 4000 });
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const fotoRoot = fotoRadice(root);
  scrivi(d, 'prepared');
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  // Phase-proof rule: creating si impegna PRIMA della new-session, quindi un record
  // fermo in prepared e' certamente precedente a qualunque creazione: si chiude
  // con la prova della fase, senza esigere l'host-context (che per questo
  // lancio non puo' mai esistere). La root preesistente e' del vecchio lancio:
  // resta byte per byte.
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-unlaunched');
  assert.equal(r.host, 'never-materialized');
  assert.deepStrictEqual(W.lease(d), [], 'la claim del tentativo (effetto preparatorio proprio) si scioglie');
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'assente');
  assert.ok(fs.existsSync(quarantena(d)), 'record in quarantena');
  assert.equal(fotoRadice(root), fotoRoot, 'la root del vecchio lancio resta byte per byte (path, mode, sha256)');
});

test('prepared (vl) con claim di un ALTRO lancio (mismatch): la claim altrui resta, il tentativo si chiude', async (t) => {
  const d = mondoVlCrashato(t);
  const leaseFile = W.lease(d)[0];
  const dl = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
  dl.launchId = 'ee'.repeat(8);
  fs.writeFileSync(leaseFile, `${JSON.stringify(dl)}\n`);
  const prima = fs.readFileSync(leaseFile, 'utf8');
  const lid = launchTarget.leggi(d.filesRoot, d.sessione).record.launchId;
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  // Phase-proof rule: una lease certamente di un altro lancio non e' un effetto di
  // questo tentativo e non ne blocca la chiusura; resta al suo proprietario.
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-unlaunched');
  assert.equal(r.host, 'never-materialized');
  assert.equal(fs.readFileSync(leaseFile, 'utf8'), prima, 'la claim altrui non si tocca');
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'assente');
  assert.ok(fs.existsSync(quarantena(d, lid)), 'record in quarantena');
});

test('claim: assente prosegue (ripetibile), mismatch blocca', async (t) => {
  const d = W.scriviMondo({ famiglia: 'vl' });
  t.after(() => W.pulisci(d));
  const root = radici.radiceServer(d.home, OWNER_INSTANCE_ID, d.cella);
  const base = { home: d.home, root, ownerInstanceId: OWNER_INSTANCE_ID, cellId: d.cella, budgetMs: 4000 };
  const assente = await radici.rilascia({ ...base, launchId: LID });
  assert.equal(assente.ok, true);
  assert.equal(assente.outcome, 'not-held');
  await radici.riserva({ ...base, launchId: 'ee'.repeat(8) });
  const mismatch = await radici.rilascia({ ...base, launchId: LID });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.outcome, 'mismatch');
  assert.equal(W.lease(d).length, 1);
  const stesso = await radici.rilascia({ ...base, launchId: 'ee'.repeat(8) });
  assert.equal(stesso.outcome, 'released');
  const ancora = await radici.rilascia({ ...base, launchId: 'ee'.repeat(8) });
  assert.equal(ancora.outcome, 'not-held', 'gia\' rilasciata: ripetibile');
});

// ---------------------------------------------------------------------------
// creating / created: nessuna prova di pid, solo il boot
// ---------------------------------------------------------------------------

test('creating nello stesso boot: materializzazione ignota, nessuna azione', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'creating', { bootId: BOOT_ORA, owner: OWNER_INSTANCE_ID });
  const prima = fs.readFileSync(W.fileRecord(d), 'utf8');
  const { runtime } = W.apriRuntime(d, conoscenza(d));
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /MATERIALIZATION_UNKNOWN/.test(e.message));
  assert.equal(fs.readFileSync(W.fileRecord(d), 'utf8'), prima);
  assert.ok(!chiamate(d).some((c) => c.includes('kill-session')));
});

test('creating con boot DIVERSO (stesso nodo e namespace): prova di boot, sessione assente, lease none', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'creating', { bootId: BOOT_PRIMA, owner: OWNER_INSTANCE_ID });
  const { runtime } = W.apriRuntime(d, conoscenza(d));
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-dead');
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'assente');
  assert.ok(fs.existsSync(quarantena(d)));
});

const BOOT_NEGATIVI = [
  ['owner di un altro nodo', { owner: 'cd'.repeat(16) }, {}],
  ['record senza owner', { owner: null }, {}],
  ['namespace dei processi diverso', {}, { identitaNodo: { pidNamespaceInode: '1' } }],
  ['record senza namespace', { pidNs: null }, {}],
  ['boot id attuale non leggibile', {}, { identitaNodo: null }],
  ['boot id attuale malformato', {}, { identitaNodo: { bootId: 'xx' } }],
  ['stesso boot id', { bootId: BOOT_ORA }, {}],
  ['boot id del record assente', { bootId: null }, {}],
];

for (const [nome, recOver, nodoOver] of BOOT_NEGATIVI) {
  test(`prova di boot NON valida (${nome}): creating resta bloccato, record intatto`, async (t) => {
    const d = W.scriviMondo({ famiglia: 'other' });
    t.after(() => W.pulisci(d));
    scrivi(d, 'creating', { owner: OWNER_INSTANCE_ID, ...recOver });
    const prima = fs.readFileSync(W.fileRecord(d), 'utf8');
    const identita = 'identitaNodo' in nodoOver
      ? (nodoOver.identitaNodo === null ? () => null : nodoOra(nodoOver.identitaNodo))
      : nodoOra();
    const { runtime } = W.apriRuntime(d, { owner: true, cfg: { identitaNodoKernel: identita } });
    t.after(() => { try { runtime.shutdown(); } catch (_) {} });
    await assert.rejects(() => runtime.down(d.cella), BLOCCO);
    assert.equal(fs.readFileSync(W.fileRecord(d), 'utf8'), prima);
  });
}

test('la sola incarnazione del demone diversa non prova niente', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'creating', { bootId: BOOT_ORA, owner: OWNER_INSTANCE_ID });
  const { runtime } = W.apriRuntime(d, { owner: true, cfg: { identitaNodoKernel: nodoOra(), identityDaemonBootId: 'altra-incarnazione' } });
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
});

test('created: il pid del placeholder (morto) non e\' una prova nello stesso boot', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const f = figlioVivo(t);
  const nascita = leggiStarttimeProc(f.pid);
  await morto(f.pid);
  scrivi(d, 'created', { bootId: BOOT_ORA, owner: OWNER_INSTANCE_ID, created: { holdPid: f.pid, holdStarttime: nascita } });
  const { runtime } = W.apriRuntime(d, conoscenza(d));
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'presente');
});

test('created con boot diverso ma sessione omonima viva: bloccato; assente: riconciliato', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'created', { owner: OWNER_INSTANCE_ID });
  W.impostaScenario(d, { omonima: true });
  const { runtime } = W.apriRuntime(d, conoscenza(d));
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
  W.impostaScenario(d, { omonima: false });
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-dead');
});

// ---------------------------------------------------------------------------
// attested: prova ternaria sul supervisore
// ---------------------------------------------------------------------------

async function conSupervisore(t, d, { opz = {}, vivo = false, serverPid = null, serverStarttime = null } = {}) {
  const f = figlioVivo(t);
  const nascita = leggiStarttimeProc(f.pid);
  scrivi(d, 'attested', {
    bootId: BOOT_ORA, owner: OWNER_INSTANCE_ID,
    created: { serverPid, serverStarttime },
    attested: { panePid: f.pid, paneStarttime: nascita },
  });
  if (!vivo) await morto(f.pid);
  const { runtime } = W.apriRuntime(d, { ...conoscenza(d), ...opz });
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  return { runtime, f };
}

test('attested: supervisore morto (ternaria), sessione assente, lease none -> resolved-dead', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  // Anche il server registrato e' provato morto (PID assente): la
  // riconciliazione PROVATA resta esercitata senza appoggiarsi alle assenze
  // lette su un listener non correlato, che da R1 non chiudono la pratica.
  const srv = figlioVivo(t);
  const nascitaSrv = leggiStarttimeProc(srv.pid);
  await morto(srv.pid);
  const { runtime } = await conSupervisore(t, d, { serverPid: srv.pid, serverStarttime: nascitaSrv });
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-dead');
  assert.ok(fs.existsSync(quarantena(d)));
});

test('attested con supervisore VIVO (stessa nascita): bloccato, record intatto', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const { runtime } = await conSupervisore(t, d, { vivo: true });
  const prima = fs.readFileSync(W.fileRecord(d), 'utf8');
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /SUPERVISOR_ALIVE/.test(e.message));
  assert.equal(fs.readFileSync(W.fileRecord(d), 'utf8'), prima);
});

test('attested: la sola incarnazione diversa non sblocca un supervisore vivo', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const { runtime } = await conSupervisore(t, d, { vivo: true, opz: { cfg: { identitaNodoKernel: nodoOra(), identityDaemonBootId: 'zzz' } } });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
});

// ---------------------------------------------------------------------------
// lease di controllo
// ---------------------------------------------------------------------------

for (const [stato, atteso] of [['none', true], ['expired', true], ['grace', false], ['live', false], ['strano', false]]) {
  test(`lease di controllo «${stato}»: ${atteso ? 'ammessa' : 'blocca'}`, async (t) => {
    const d = W.scriviMondo({ famiglia: 'other' });
    t.after(() => W.pulisci(d));
    scrivi(d, 'prepared');
    const lm = { status: () => ({ state: stato }), revokeControl: () => {} };
    const { runtime } = W.apriRuntime(d, { leaseManager: lm });
    t.after(() => { try { runtime.shutdown(); } catch (_) {} });
    if (atteso) assert.equal((await runtime.down(d.cella)).outcome, 'resolved-unlaunched');
    else await assert.rejects(() => runtime.down(d.cella), BLOCCO);
  });
}

test('lease di controllo che lancia: errore di lettura blocca', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'prepared');
  const lm = { status: () => { throw new Error('boom'); }, revokeControl: () => {} };
  const { runtime } = W.apriRuntime(d, { leaseManager: lm });
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /LEASE_UNREADABLE/.test(e.message));
});

// ---------------------------------------------------------------------------
// server tmux
// ---------------------------------------------------------------------------

test('server registrato MORTO (prova positiva) e omonima assente sul server attuale: riconciliato', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const srv = figlioVivo(t);
  const nascita = leggiStarttimeProc(srv.pid);
  await morto(srv.pid);
  const { runtime } = await conSupervisore(t, d, { serverPid: srv.pid, serverStarttime: nascita });
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-dead');
});

test('server registrato morto ma omonima VIVA sul server attuale: bloccato', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const srv = figlioVivo(t);
  const nascita = leggiStarttimeProc(srv.pid);
  await morto(srv.pid);
  const { runtime } = await conSupervisore(t, d, { serverPid: srv.pid, serverStarttime: nascita });
  W.impostaScenario(d, { omonima: true });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
});

test('server registrato VIVO e qualificato, interrogato lo STESSO: «same», assenza sulla stessa connessione', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const srv = figlioVivo(t);
  const nascita = leggiStarttimeProc(srv.pid);
  const { runtime } = await conSupervisore(t, d, { serverPid: srv.pid, serverStarttime: nascita });
  W.impostaScenario(d, { serverOsservato: srv.pid });
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-dead');
  assert.ok(chiamate(d).some((c) => c.startsWith('display-message -p #{pid} ; has-session')), 'una sola connessione per identita\' e assenza');
});

test('server registrato VIVO, qualificato e RINOMINATO: gli id originali si cercano anche sul server dimostrato', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other', scenario: { rinominata: true, idVivi: true } });
  t.after(() => W.pulisci(d));
  const srv = figlioVivo(t);
  const nascita = leggiStarttimeProc(srv.pid);
  W.impostaScenario(d, { serverOsservato: srv.pid });
  const { runtime } = await conSupervisore(t, d, { serverPid: srv.pid, serverStarttime: nascita });
  const prima = fs.readFileSync(W.fileRecord(d), 'utf8');
  // Il nome non risolve più, ma la sessione $5 vive sullo STESSO server
  // dimostrato: senza la ricerca per id il record verrebbe archiviato con la
  // sessione ancora viva, e un secondo up sarebbe ammesso.
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /SESSION_PRESENT/.test(e.message));
  assert.equal(fs.readFileSync(W.fileRecord(d), 'utf8'), prima, 'il record non va toccato');
  assert.equal(fs.existsSync(quarantena(d)), false);
  assert.ok(chiamate(d).some((c) => c === 'display-message -p #{pid} ; has-session -t $5'),
    'identità del server e id originale sulla STESSA connessione');
});

test('id originali letti su un server SOSTITUITO: nessuna conclusione, SERVER_UNKNOWN', async (t) => {
  const d = W.scriviMondo({
    famiglia: 'other',
    scenario: { rinominata: true, idVivi: true },
  });
  t.after(() => W.pulisci(d));
  const srv = figlioVivo(t);
  const nascita = leggiStarttimeProc(srv.pid);
  // Il nome risponde dal server del record, la query per id da un ALTRO
  // listener: la risposta non è correlata al server giusto e non conclude
  // niente (mai archivio, mai duplicato «trovato» altrove).
  W.impostaScenario(d, { serverOsservato: srv.pid, serverOsservatoPerId: srv.pid + 1 });
  const { runtime } = await conSupervisore(t, d, { serverPid: srv.pid, serverStarttime: nascita });
  const prima = fs.readFileSync(W.fileRecord(d), 'utf8');
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /SERVER_UNKNOWN/.test(e.message));
  assert.equal(fs.readFileSync(W.fileRecord(d), 'utf8'), prima);
  assert.equal(fs.existsSync(quarantena(d)), false);
});

test('server registrato vivo ma la query arriva a un ALTRO server (cambio fra due letture): unknown', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const srv = figlioVivo(t);
  const nascita = leggiStarttimeProc(srv.pid);
  const { runtime } = await conSupervisore(t, d, { serverPid: srv.pid, serverStarttime: nascita });
  W.impostaScenario(d, { serverOsservato: srv.pid + 1 });
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /SERVER_UNKNOWN/.test(e.message));
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'presente');
});

test('server registrato vivo ma non raggiungibile: unknown', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const srv = figlioVivo(t);
  const nascita = leggiStarttimeProc(srv.pid);
  const { runtime } = await conSupervisore(t, d, { serverPid: srv.pid, serverStarttime: nascita });
  W.impostaScenario(d, { nessunServer: true });
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /SERVER_UNKNOWN/.test(e.message));
});

test('server registrato vivo senza nascita nel record: identità non dimostrabile, SERVER_UNKNOWN', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const srv = figlioVivo(t);
  const { runtime } = await conSupervisore(t, d, { serverPid: srv.pid, serverStarttime: null });
  // Senza serverStarttime il record NOMINA un server ma non ne dimostra
  // l'identità: un pid nudo è riusabile. Il pid VIVO non chiude la pratica e
  // nessuna query di sessione parte su un listener non correlato (l'assenza lì
  // non direbbe niente della sessione registrata).
  const prima = fs.readFileSync(W.fileRecord(d), 'utf8');
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /SERVER_UNKNOWN/.test(e.message));
  assert.equal(fs.readFileSync(W.fileRecord(d), 'utf8'), prima, 'il record non va toccato');
  assert.equal(fs.existsSync(quarantena(d)), false);
  assert.ok(!chiamate(d).some((c) => c.includes('has-session') || c.includes('list-panes')),
    'un server non correlato non viene interrogato: la sua risposta non è una prova');
});

test('identità del server illeggibile (nascita presente, lettura indeterminata): unknown', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const srv = figlioVivo(t);
  const nascita = leggiStarttimeProc(srv.pid);
  const { runtime } = await conSupervisore(t, d, {
    serverPid: srv.pid, serverStarttime: nascita,
    opz: { cfg: { identitaNodoKernel: nodoOra(), leggiIdentitaProc: (pid) => (pid === srv.pid ? { esito: 'indeterminata' } : leggiIdentitaProc(pid)) } },
  });
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /SERVER_UNKNOWN/.test(e.message));
});

// --- v1 senza serverStarttime (campo assente per schema): il caso Asus ------

test('v1 completo con serverPid positivamente ASSENTE e senza starttime: la morte del server chiude la pratica', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const sup = figlioVivo(t);
  const nascitaSup = leggiStarttimeProc(sup.pid);
  const srv = figlioVivo(t);
  await morto(sup.pid);
  await morto(srv.pid);
  launchTarget.registra(d.filesRoot, d.sessione, {
    launchId: LID, sessionId: '$5', paneId: '%9', tmuxSocket: sharedTmuxSocketPath(),
    serverPid: srv.pid, panePid: sup.pid, paneStarttime: nascitaSup, family: 'other',
  });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-dead', 'l\'assenza positiva del pid è parte della prova di morte');
  assert.ok(fs.existsSync(quarantena(d)));
});

test('v1 completo con serverPid vivo e senza starttime, sessione omonima viva: mai archivio, SERVER_UNKNOWN', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other', scenario: { omonima: true } });
  t.after(() => W.pulisci(d));
  const sup = figlioVivo(t);
  const nascitaSup = leggiStarttimeProc(sup.pid);
  const srv = figlioVivo(t);
  await morto(sup.pid);
  launchTarget.registra(d.filesRoot, d.sessione, {
    launchId: LID, sessionId: '$5', paneId: '%9', tmuxSocket: sharedTmuxSocketPath(),
    serverPid: srv.pid, panePid: sup.pid, paneStarttime: nascitaSup, family: 'other',
  });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const prima = fs.readFileSync(W.fileRecord(d), 'utf8');
  // La presenza letta su un listener NON correlato al server del record non è
  // un duplicato qualificato: il rifiuto è SERVER_UNKNOWN (STOP_UNKNOWN), non
  // SESSION_DUPLICATE, e il record resta intatto.
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /SERVER_UNKNOWN/.test(e.message));
  assert.equal(fs.readFileSync(W.fileRecord(d), 'utf8'), prima, 'il record non va toccato');
  assert.equal(fs.existsSync(quarantena(d)), false);
});

test('record SENZA serverPid con sessione RINOMINATA viva e pane respawnato: il blocco resta conservativo', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other', scenario: { rinominata: true, idVivi: true } });
  t.after(() => W.pulisci(d));
  const sup = figlioVivo(t);
  const nascitaSup = leggiStarttimeProc(sup.pid);
  await morto(sup.pid); // pane respawnato dopo la rinomina: il supervisore registrato è morto
  launchTarget.registra(d.filesRoot, d.sessione, {
    launchId: LID, sessionId: '$5', paneId: '%9', tmuxSocket: sharedTmuxSocketPath(),
    serverPid: null, panePid: sup.pid, paneStarttime: nascitaSup, family: 'other',
  });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const prima = fs.readFileSync(W.fileRecord(d), 'utf8');
  // Il controesempio R1: per NOME la sessione è «assente» (rinominata), il
  // supervisore registrato è morto e la lease è none. Senza la ricerca per id
  // originale il record verrebbe archiviato con la sessione ancora viva.
  // Con il ritocco di S2b l'oggetto trovato per id su un listener NON correlato
  // non è un duplicato provato (gli id si rinumerano da zero): resta un blocco
  // conservativo con esito server incerto, e il record non si tocca.
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /SERVER_UNKNOWN/.test(e.message));
  assert.equal(fs.readFileSync(W.fileRecord(d), 'utf8'), prima, 'il record non va toccato: mai archivio con l\'oggetto originale vivo');
  assert.equal(fs.existsSync(quarantena(d)), false, 'niente quarantena');
  assert.ok(chiamate(d).some((c) => c === 'has-session -t $5'), 'la prova è la ricerca della sessione per id originale');
});

test('v1 con tmuxSocket diverso: resta SERVER_UNKNOWN (replaced-unknown), nessuna query di sessione', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const sup = figlioVivo(t);
  const nascitaSup = leggiStarttimeProc(sup.pid);
  const srv = figlioVivo(t);
  await morto(sup.pid);
  launchTarget.registra(d.filesRoot, d.sessione, {
    launchId: LID, sessionId: '$5', paneId: '%9', tmuxSocket: '/tmp/altro-socket',
    serverPid: srv.pid, panePid: sup.pid, paneStarttime: nascitaSup, family: 'other',
  });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /SERVER_UNKNOWN/.test(e.message));
  assert.ok(!chiamate(d).some((c) => c.includes('has-session')),
    'replaced-unknown è informativo da solo: nessuna has-session sul server corrente');
});

test('socket del record diverso da quello corrente: replaced-unknown', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const f = figlioVivo(t);
  const nascita = leggiStarttimeProc(f.pid);
  await morto(f.pid);
  scrivi(d, 'attested', {
    bootId: BOOT_ORA, owner: OWNER_INSTANCE_ID, socket: '/tmp/altro-socket',
    created: { serverPid: 99999, serverStarttime: 5 }, attested: { panePid: f.pid, paneStarttime: nascita },
  });
  const { runtime } = W.apriRuntime(d, conoscenza(d));
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /SERVER_UNKNOWN/.test(e.message));
});

test('riconciliazione passiva: solo letture, mai mutazioni (gli id solo bersagli di lettura)', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  // Server registrato e provato morto: il positivo della riconciliazione
  // provata non si ottiene piu' dalle assenze su un listener non correlato.
  const srv = figlioVivo(t);
  const nascitaSrv = leggiStarttimeProc(srv.pid);
  await morto(srv.pid);
  const { runtime } = await conSupervisore(t, d, { serverPid: srv.pid, serverStarttime: nascitaSrv });
  await runtime.down(d.cella);
  // R1: la riconciliazione senza
  // identita' di server CERCA gli id originali del record, ma solo in LETTURA
  // (has-session/list-panes). Vietate resta ogni mutazione: kill, respawn,
  // creazione, opzioni, input.
  for (const c of chiamate(d)) {
    assert.ok(/^(has-session|display-message|list-panes)/.test(c), `comando inatteso: ${c}`);
    assert.ok(!/(kill-session|respawn-pane|new-session|set-option|send-keys)/.test(c), `comando non in sola lettura: ${c}`);
  }
});

// ---------------------------------------------------------------------------
// legacy v1
// ---------------------------------------------------------------------------

test('legacy v1 incompleto: solo diagnosi, record intatto', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  launchTarget.registraIntent(d.filesRoot, d.sessione, { launchId: LID, family: 'other', tmuxSocket: sharedTmuxSocketPath() });
  const prima = fs.readFileSync(W.fileRecord(d), 'utf8');
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /LEGACY_UNPROVABLE/.test(e.message));
  assert.equal(fs.readFileSync(W.fileRecord(d), 'utf8'), prima);
});

test('legacy v1 completo con supervisore morto: percorso ternario di sempre', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const f = figlioVivo(t);
  const nascita = leggiStarttimeProc(f.pid);
  await morto(f.pid);
  // Il server nominato e' provato morto (PID assente): senza l'identita' del
  // server le assenze sul listener corrente non chiudono (R1).
  const srv = figlioVivo(t);
  await morto(srv.pid);
  launchTarget.registra(d.filesRoot, d.sessione, {
    launchId: LID, sessionId: '$5', paneId: '%9', tmuxSocket: sharedTmuxSocketPath(),
    serverPid: srv.pid, panePid: f.pid, paneStarttime: nascita, family: 'other',
  });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-dead');
  assert.ok(fs.existsSync(quarantena(d)));
});

test('legacy v1 completo con supervisore VIVO: bloccato', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const f = figlioVivo(t);
  launchTarget.registra(d.filesRoot, d.sessione, {
    launchId: LID, sessionId: '$5', paneId: '%9', tmuxSocket: sharedTmuxSocketPath(),
    panePid: f.pid, paneStarttime: leggiStarttimeProc(f.pid), family: 'other',
  });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
});

// ---------------------------------------------------------------------------
// famiglia dal record, non dalla definizione
// ---------------------------------------------------------------------------

test('famiglia cambiata nella definizione: conta quella REGISTRATA nel record (vl -> chiusura effetti vl)', async (t) => {
  const d = W.scriviMondo({ famiglia: 'vl' });
  t.after(() => W.pulisci(d));
  const root = radici.radiceServer(d.home, OWNER_INSTANCE_ID, d.cella);
  await radici.riserva({ home: d.home, root, launchId: LID, ownerInstanceId: OWNER_INSTANCE_ID, cellId: d.cella, budgetMs: 4000 });
  fs.mkdirSync(root, { recursive: true, mode: 0o700 }); // root preesistente
  scrivi(d, 'prepared');
  // La definizione diventa un client generico DOPO il lancio.
  const { atomicWrite } = require('../lib/fleet/definitions.js');
  const client = path.join(d.home, 'client');
  fs.writeFileSync(client, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  atomicWrite(d.defsPath, {
    schemaVersion: 1,
    engines: [{ id: 'client', label: 'Client', rc: false, command: client, args: [], env: {}, promptMode: 'flag', promptFlag: '--prompt' }],
    cells: [{ id: d.cella, tmuxSession: d.sessione, cwd: path.join(d.home, d.cella), engine: 'client', boot: false }],
  });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  // Il record dice vl: la chiusura la governa la famiglia REGISTRATA, non la
  // definizione corrente. Per un prepared si chiude sulla prova di fase E la
  // claim vl (effetto vl del lancio registrato) si scioglie col protocollo vl:
  // fosse contato il client generico, quella claim resterebbe orfana.
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-unlaunched');
  assert.equal(r.host, 'never-materialized');
  assert.deepStrictEqual(W.lease(d), [], 'il record dice vl: la claim vl si scioglie');
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'assente');
  assert.ok(fs.existsSync(quarantena(d)), 'record in quarantena');
});

// ---------------------------------------------------------------------------
// errori di lettura e budget
// ---------------------------------------------------------------------------

test('record illeggibile (permessi): nessun intervento', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'prepared');
  fs.chmodSync(W.fileRecord(d), 0o000);
  t.after(() => { try { fs.chmodSync(W.fileRecord(d), 0o600); } catch (_) {} });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
  assert.equal(fs.existsSync(quarantena(d)), false);
});

test('record non qualificato (campo mancante): bloccato, mai interpretato', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'prepared');
  const dato = JSON.parse(fs.readFileSync(W.fileRecord(d), 'utf8'));
  delete dato.daemonInc;
  fs.writeFileSync(W.fileRecord(d), JSON.stringify(dato));
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), (e) => BLOCCO(e) && /RECORD_NOT_QUALIFIED/.test(e.message));
});

test('deadline attraversata da una risposta positiva: non vale, il record resta', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'prepared');
  // Il clock monotono salta oltre la deadline subito dopo la lettura della sessione.
  let tempo = 0;
  const lm = { status: () => { tempo = 100000; return { state: 'none' }; }, revokeControl: () => {} };
  const { runtime } = W.apriRuntime(d, { leaseManager: lm, cfg: { monotonicNow: () => tempo, groupStopBudgetMs: 4000 } });
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'presente');
  assert.equal(fs.existsSync(quarantena(d)), false);
});

// ---------------------------------------------------------------------------
// Commit in quarantena: crash a ogni passo, fsync incerto, ripresa
// ---------------------------------------------------------------------------

const { spawnSync } = require('node:child_process');
const FIGLIO = path.join(__dirname, 'helpers', 'launch-crash-child.cjs');
// Il figlio fa da demone sul mondo, ma non e' un worker della suite: il
// precarico con cui l'harness consegna l'eccezione al rifiuto del socket gli
// arriva solo se lo si passa qui, con --require.
const PRECARICO_FIGLIO = path.join(__dirname, 'helpers', 'launch-crash-preload.cjs');
const { spawnaHostFinto } = require('./helpers/vl-attestato.js');

function figlioDown(d, crash) {
  return spawnSync(process.execPath, [FIGLIO, JSON.stringify({ descr: d, azione: 'down', crash })],
    { encoding: 'utf8', timeout: 60000 });
}

const PASSI_CRASH = [
  ['dopo il backup, prima dell\'unlink del record', { fn: 'unlinkSync', suffisso: '/launch-targets/%S.json', quando: 'prima' }],
  ['dopo l\'unlink del record, prima dell\'fsync della directory', { fn: 'unlinkSync', suffisso: '/launch-targets/%S.json', quando: 'dopo' }],
  ['prima di togliere il journal', { fn: 'unlinkSync', suffisso: '/launch-targets/.commit-%S.json', quando: 'prima' }],
  ['dopo aver tolto il journal (commit completo)', { fn: 'unlinkSync', suffisso: '/launch-targets/.commit-%S.json', quando: 'dopo' }],
];

for (const [nome, passo] of PASSI_CRASH) {
  test(`crash ${nome}: il riavvio completa il commit PRIMA di far partire un lancio`, async (t) => {
    const d = W.scriviMondo({ famiglia: 'other' });
    t.after(() => W.pulisci(d));
    scrivi(d, 'prepared');
    const bytes = fs.readFileSync(W.fileRecord(d), 'utf8');
    const crash = { dove: 'fs', ...passo, suffisso: passo.suffisso.replace('%S', d.sessione) };
    const r = figlioDown(d, crash);
    assert.equal(r.signal, 'SIGKILL', `il figlio doveva morire al passo (stdout=${r.stdout} stderr=${r.stderr})`);
    // Un secondo runtime sullo stesso disco: il journal (se c'e') si completa, poi l'up parte.
    const { runtime } = W.apriRuntime(d, {});
    t.after(() => { try { runtime.shutdown(); } catch (_) {} });
    const su = await runtime.up(d.cella);
    assert.equal(su.ok, true);
    assert.equal(fs.readFileSync(quarantena(d), 'utf8'), bytes, 'il backup c\'e\' ed e\' identico');
    assert.equal(fs.existsSync(launchTarget.percorsoJournal(d.filesRoot, d.sessione)), false);
  });
}

test('fsync fallito DOPO l\'unlink: esito incerto, barriera durevole, up rifiutato finche\' non si completa', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'prepared');
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const origUnlink = fs.unlinkSync;
  const origFsync = fs.fsyncSync;
  let tolto = false;
  fs.unlinkSync = function osserva(...a) {
    const r = origUnlink.apply(this, a);
    if (String(a[0]).endsWith(`${d.sessione}.json`)) tolto = true;
    return r;
  };
  fs.fsyncSync = function guasta(...a) {
    if (tolto) throw Object.assign(new Error('EIO iniettato'), { code: 'EIO' });
    return origFsync.apply(this, a);
  };
  try {
    await assert.rejects(() => runtime.down(d.cella), BLOCCO);
    assert.ok(fs.existsSync(launchTarget.percorsoJournal(d.filesRoot, d.sessione)), 'barriera durevole di commit incompleto');
    // I marker in memoria restano: il commit non e' attestato.
    await assert.rejects(() => runtime.up(d.cella), (e) => e.fleetCode === 'STOP_UNKNOWN');
  } finally {
    fs.unlinkSync = origUnlink;
    fs.fsyncSync = origFsync;
  }
  // Guasto finito: il tentativo successivo completa il commit e solo allora l'up parte.
  const su = await runtime.up(d.cella);
  assert.equal(su.ok, true);
  assert.equal(fs.existsSync(launchTarget.percorsoJournal(d.filesRoot, d.sessione)), false);
  assert.ok(fs.existsSync(quarantena(d)));
});

test('retry dopo riavvio con quarantena identica gia\' presente: ripresa verificata', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'prepared');
  const bytes = fs.readFileSync(W.fileRecord(d));
  fs.mkdirSync(path.dirname(quarantena(d)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(quarantena(d), bytes, { mode: 0o600 });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-unlaunched');
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'assente');
});

test('quarantena DIVERSA gia\' presente: il down blocca, l\'up resta bloccato dal journal, record intatto', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'prepared');
  const bytes = fs.readFileSync(W.fileRecord(d), 'utf8');
  fs.mkdirSync(path.dirname(quarantena(d)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(quarantena(d), 'estraneo\n', { mode: 0o600 });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
  assert.equal(fs.readFileSync(W.fileRecord(d), 'utf8'), bytes);
  assert.equal(fs.readFileSync(quarantena(d), 'utf8'), 'estraneo\n', 'mai sovrascritta');
  await assert.rejects(() => runtime.up(d.cella), (e) => e.fleetCode === 'STOP_UNKNOWN');
});

test('i marker in memoria si tolgono solo dopo il commit attestato (T70/T71)', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'prepared');
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  // commit fallito: l'up resta rifiutato
  const orig = launchTarget.riconciliaRecord;
  launchTarget.riconciliaRecord = () => ({ ok: false, codice: 'unlink', incompleto: false });
  try {
    await assert.rejects(() => runtime.down(d.cella), BLOCCO);
    await assert.rejects(() => runtime.up(d.cella), (e) => e.fleetCode === 'STOP_UNKNOWN');
  } finally { launchTarget.riconciliaRecord = orig; }
  // commit attestato: l'up non e' piu' bloccato dai marker
  assert.equal((await runtime.down(d.cella)).outcome, 'resolved-unlaunched');
  assert.equal((await runtime.up(d.cella)).ok, true);
});

// ---------------------------------------------------------------------------
// Un solo writer per filesRoot
// ---------------------------------------------------------------------------

test('single writer: un altro processo NC che tiene il lock blocca up e down; fermato per PID esatto, si riprende', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'prepared');
  const figlio = spawn(process.execPath, [FIGLIO, JSON.stringify({ descr: d, azione: 'tieni-lock' })], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { try { process.kill(figlio.pid, 'SIGKILL'); } catch (_) { /* gia' fermo */ } });
  await new Promise((resolveP, rejectP) => {
    figlio.stdout.once('data', (b) => (String(b).includes('"lock":true') ? resolveP() : rejectP(new Error(String(b)))));
    figlio.once('error', rejectP);
    figlio.once('exit', (code) => rejectP(new Error(`il figlio e' uscito prima di tenere il lock (rc=${code})`)));
  });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const e1 = await runtime.down(d.cella).then(() => null, (e) => e);
  assert.ok(e1 && e1.fleetCode === 'STOP_UNKNOWN' && /altro processo NC/.test(e1.message), e1 && e1.message);
  const e2 = await runtime.up(d.cella).then(() => null, (e) => e);
  assert.ok(e2 && e2.fleetCode === 'STOP_UNKNOWN' && /altro processo NC/.test(e2.message));
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'presente', 'nessuna mutazione');
  // Il possessore muore (PID esatto): il lock di un processo morto si riprende.
  const fine = new Promise((r) => figlio.once('exit', r));
  process.kill(figlio.pid, 'SIGKILL');
  await fine;
  assert.equal((await runtime.down(d.cella)).outcome, 'resolved-unlaunched');
});

test('single writer: lo shutdown rilascia il lock', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  scrivi(d, 'prepared');
  const { runtime } = W.apriRuntime(d, {});
  await runtime.down(d.cella);
  const file = path.join(d.filesRoot, 'launch-targets', '.writer-lock.json');
  assert.ok(fs.existsSync(file));
  runtime.shutdown();
  assert.equal(fs.existsSync(file), false);
});

// ---------------------------------------------------------------------------
// Host vl: «prepared» non prova l'assenza di un host
// ---------------------------------------------------------------------------

function mondoVlCrashato(t) {
  const d = W.scriviMondo({ famiglia: 'vl' });
  t.after(() => W.pulisci(d));
  const r = spawnSync(process.execPath,
    ['--require', PRECARICO_FIGLIO, FIGLIO, JSON.stringify({ descr: d, crash: { dove: 'issue' } })],
    { encoding: 'utf8', timeout: 60000 });
  assert.equal(r.signal, 'SIGKILL', `${r.stdout} ${r.stderr}`);
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).record.phase, 'prepared');
  assert.equal(W.lease(d).length, 1);
  return d;
}

function rootVl(d) { return radici.radiceServer(d.home, OWNER_INSTANCE_ID, d.cella); }

// Fotografia ricorsiva di una radice: path, tipo, mode e sha256 di ogni file.
// E' l'oracolo «la root del vecchio lancio non si tocca»: un isDirectory o un
// confronto su un file solo lascerebbero vedere qualunque altra scrittura.
function fotoRadice(radice) {
  const righe = [];
  const percorri = (dir, rel) => {
    const st = fs.statSync(dir);
    righe.push(`${rel || '.'}|dir|${st.mode.toString(8)}`);
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) percorri(p, r);
      else if (ent.isSymbolicLink()) righe.push(`${r}|symlink|${fs.readlinkSync(p)}`);
      else {
        const s = fs.statSync(p);
        righe.push(`${r}|file|${s.mode.toString(8)}|${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`);
      }
    }
  };
  percorri(radice, '');
  return righe.join('\n');
}

// Vita VERA di un figlio, non la sola assenza di raccolta: exitCode===null
// resta vero anche dopo un SIGKILL il cui exit e' gia' stato raccolto
// (signalCode='SIGKILL'), e uno zombie risponderebbe comunque a kill(0).
// Qui si chiedono entrambe le assenze E il pid raggiungibile.
function processoVivo(figlio) {
  if (figlio.exitCode !== null || figlio.signalCode !== null) return false;
  try { process.kill(figlio.pid, 0); return true; } catch (_) { return false; }
}

// Bounded liveness barrier between spawn and kill: the SIGKILL must hit a
// child that is really up, otherwise the oracle below is not exercised.
// Polls kill(pid, 0) with a deadline; a spawn 'error' event (which may never
// come with an 'exit') or an early self-exit fails the test right away with
// a clear message instead of leaving it hanging on the exit wait.
function waitChildAlive(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    let timer = null;
    const onSpawnError = (err) => {
      clearInterval(timer);
      reject(new Error(`fake host spawn failed before the SIGKILL: ${err.message}`));
    };
    child.once('error', onSpawnError);
    timer = setInterval(() => {
      const stop = () => { clearInterval(timer); child.removeListener('error', onSpawnError); };
      if (child.exitCode !== null || child.signalCode !== null) {
        stop();
        reject(new Error(`fake host exited on its own before the SIGKILL (exitCode=${child.exitCode}, signalCode=${child.signalCode})`));
        return;
      }
      let alive = false;
      try { process.kill(child.pid, 0); alive = true; } catch (_) { alive = false; }
      if (alive) { stop(); resolve(); return; }
      if (Date.now() - start >= timeoutMs) {
        stop();
        reject(new Error(`fake host not alive within ${timeoutMs} ms of the spawn`));
      }
    }, 25);
  });
}

// Sensibilità dell'oracolo stesso: un figlio ucciso per SIGKILL il cui exit
// e' GIA' stato raccolto mantiene exitCode===null (signalCode='SIGKILL') e
// uno zombie risponderebbe comunque a kill(0). L'oracolo deve vederlo morto,
// altrimenti attestarebbe vivo un host che il prodotto avesse ucciso.
test('oracolo host vivo: un figlio ucciso per SIGKILL e gia\' raccolto NON risulta vivo', async () => {
  const host = spawnaHostFinto();
  const uscita = new Promise((r) => host.once('exit', r));
  // Bounded barrier: kill only a child that is really up (see waitChildAlive).
  await waitChildAlive(host, 10000);
  // From here on, a spawn/kill 'error' must fail the test instead of
  // leaving the exit wait hanging (a failed kill may never emit 'exit').
  const failure = new Promise((_, reject) => host.once('error',
    (err) => reject(new Error(`fake host error after the liveness barrier: ${err.message}`))));
  process.kill(host.pid, 'SIGKILL');
  await Promise.race([uscita, failure]);
  assert.equal(host.exitCode, null, 'morto per segnale: exitCode resta null');
  assert.equal(host.signalCode, 'SIGKILL', 'la morte per segnale si vede qui');
  assert.equal(processoVivo(host), false, 'l\'oracolo vede il morto: il solo exitCode===null non attesta la vita');
});

test('vl: crash al broker, root assente => riconciliato, claim sciolta, nessun host da giudicare', async (t) => {
  const d = mondoVlCrashato(t);
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-unlaunched');
  assert.equal(r.host, 'never-materialized');
  assert.deepStrictEqual(W.lease(d), []);
});

test('vl: root preesistente senza host e contesto di QUESTO lancio + pin: si chiude sulla prova di fase', async (t) => {
  const d = mondoVlCrashato(t);
  fs.mkdirSync(rootVl(d), { recursive: true, mode: 0o700 });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-unlaunched');
  assert.equal(r.host, 'never-materialized');
  assert.deepStrictEqual(W.lease(d), []);
});

test('vl: root preesistente con host VIVO => il tentativo si chiude, l\'host precedente resta vivo e intatto', async (t) => {
  const d = mondoVlCrashato(t);
  fs.mkdirSync(rootVl(d), { recursive: true, mode: 0o700 });
  const fotoRoot = fotoRadice(rootVl(d));
  const host = spawnaHostFinto();
  host.ref();
  t.after(async () => { if (host.exitCode === null && host.signalCode === null) { const f = new Promise((r) => host.once('exit', r)); host.kill('SIGTERM'); await f; } });
  fs.writeFileSync(path.join(d.root, 'hostpid'), String(host.pid));
  const hostpidPrima = fs.readFileSync(path.join(d.root, 'hostpid'), 'utf8');
  const lid = launchTarget.leggi(d.filesRoot, d.sessione).record.launchId;
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  // Phase-proof rule: riconciliare un prepared mai materializzato NON ferma e NON
  // adotta l'eventuale host precedente: qui e' certamente di un altro lancio
  // (il nostro non e' mai entrato in creazione). Si chiude il tentativo, si
  // scioglie la sola claim nostra, l'host e la root non si toccano.
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-unlaunched');
  assert.equal(r.host, 'never-materialized');
  assert.deepStrictEqual(W.lease(d), [], 'la claim del tentativo si scioglie');
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'assente');
  assert.ok(fs.existsSync(quarantena(d, lid)), 'record in quarantena');
  assert.equal(fotoRadice(rootVl(d)), fotoRoot, 'la root vl del vecchio lancio resta byte per byte');
  assert.equal(fs.readFileSync(path.join(d.root, 'hostpid'), 'utf8'), hostpidPrima, 'l\'hostpid non si tocca');
  assert.ok(processoVivo(host), 'l\'host e\' vivo: nessun segnale, nessuna uscita, pid raggiungibile');
});

const GUASTI_BARRIERA = [
  ['contesto assente', (d) => { for (const f of W.trova(path.join(d.home), 'host-context.json')) fs.unlinkSync(f); }],
  ['contesto illeggibile', (d) => { for (const f of W.trova(path.join(d.home), 'host-context.json')) fs.writeFileSync(f, '{ non json'); }],
  ['contesto di un ALTRO lancio', (d) => {
    for (const f of W.trova(path.join(d.home), 'host-context.json')) {
      const c = JSON.parse(fs.readFileSync(f, 'utf8')); c.launchId = 'ee'.repeat(8); fs.writeFileSync(f, JSON.stringify(c));
    }
  }],
  ['pin del binario mancante', (d) => { fs.rmSync(path.join(d.home, '.nexuscrew', 'vl-control-pin'), { recursive: true, force: true }); }],
];

for (const [nome, guasto] of GUASTI_BARRIERA) {
  test(`vl: root preesistente e ${nome} => il tentativo si chiude sulla prova di fase`, async (t) => {
    const d = mondoVlCrashato(t);
    fs.mkdirSync(rootVl(d), { recursive: true, mode: 0o700 });
    const fotoRoot = fotoRadice(rootVl(d));
    guasto(d);
    const lid = launchTarget.leggi(d.filesRoot, d.sessione).record.launchId;
    const { runtime } = W.apriRuntime(d, {});
    t.after(() => { try { runtime.shutdown(); } catch (_) {} });
    // Phase-proof rule: la prova di fase e' autonoma da contesto e pin — un prepared
    // mai materializzato non li ha mai prodotti — quindi nessuno di questi
    // guasti puo' piu' trattenere la pratica. La root resta com'e'.
    const r = await runtime.down(d.cella);
    assert.equal(r.outcome, 'resolved-unlaunched');
    assert.equal(r.host, 'never-materialized');
    assert.deepStrictEqual(W.lease(d), [], 'la claim del tentativo si scioglie');
    assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'assente');
    assert.ok(fs.existsSync(quarantena(d, lid)), 'record in quarantena');
    assert.equal(fotoRadice(rootVl(d)), fotoRoot, 'la root preesistente resta byte per byte');
  });
}

test('vl: la root del record non e\' quella canonica del nodo e della cella => blocco', async (t) => {
  const d = mondoVlCrashato(t);
  const dato = JSON.parse(fs.readFileSync(W.fileRecord(d), 'utf8'));
  dato.res.vlRoot = '/tmp/altra/root';
  fs.writeFileSync(W.fileRecord(d), JSON.stringify(dato));
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
  assert.equal(W.lease(d).length, 1);
});

// ---------------------------------------------------------------------------
// Oltre prepared: con una prova di boot VALIDA (stesso nodo e namespace, boot
// diverso) la valutazione ammette alla riconciliazione e la BARRIERA HOST
// decide. Sono i negativi che sostituiscono i vecchi blocchi di GUASTI_BARRIERA
// e P1B-02, ora divenuti positivi di fase: un v2 gia' entrato in creazione
// (creating, created) non si chiude sul silenzio di contesto, pin, base o ack
// (phase-proof rule, second paragraph). Il record avanza dal prepared del figlio; il
// bootId del figlio e' quello reale, si riscrive quello di prima per rendere
// la prova di boot valida.
// ---------------------------------------------------------------------------
function avanzaOltrePrepared(d, fase) {
  const lid = LID_REALE(d);
  let da = 'prepared';
  for (const tappa of ['creating', 'created']) {
    const campi = tappa === 'created' ? { sessionId: '$5', windowId: '@7', paneId: '%9' } : {};
    const av = launchTarget.avanza(d.filesRoot, d.sessione, { launchId: lid, da, a: tappa, campi, ora: Date.now() });
    assert.equal(av.ok, true, JSON.stringify(av));
    da = tappa;
    if (tappa === fase) break;
  }
  const file = W.fileRecord(d);
  const dato = JSON.parse(fs.readFileSync(file, 'utf8'));
  dato.bootId = BOOT_PRIMA;
  // formato canonico del modulo: JSON + newline, cosi' il confronto
  // byte per byte del record non vede la sola normalizzazione del file.
  fs.writeFileSync(file, `${JSON.stringify(dato)}\n`);
}

const OLTRE_PREPARED_ROOT = [
  ['root presente senza contesto', (d) => { fs.mkdirSync(rootVl(d), { recursive: true, mode: 0o700 }); }],
  ['base assente', () => {}],
];

for (const fase of ['creating', 'created']) {
  for (const [nome, prepara] of OLTRE_PREPARED_ROOT) {
    test(`oltre prepared (${fase}), ${nome}, prova di boot valida: la barriera NON si scioglie`, async (t) => {
      const d = W.scriviMondo({ famiglia: 'vl' });
      t.after(() => W.pulisci(d));
      const root = radici.radiceServer(d.home, OWNER_INSTANCE_ID, d.cella);
      await radici.riserva({ home: d.home, root, launchId: LID, ownerInstanceId: OWNER_INSTANCE_ID, cellId: d.cella, budgetMs: 4000 });
      scrivi(d, fase);
      prepara(d);
      const recordPrima = fs.readFileSync(W.fileRecord(d));
      const claimPrima = fs.readFileSync(W.lease(d)[0]);
      const { runtime } = W.apriRuntime(d, conoscenza(d));
      t.after(() => { try { runtime.shutdown(); } catch (_) {} });
      const r = await runtime.reconcile(d.cella, LID);
      assert.equal(r.outcome, 'blocked', `${fase} senza prova host NON si chiude: ${JSON.stringify(r)}`);
      assert.equal(r.code, 'HOST_BARRIER');
      assert.deepStrictEqual(fs.readFileSync(W.fileRecord(d)), recordPrima, 'record intatto');
      assert.deepStrictEqual(fs.readFileSync(W.lease(d)[0]), claimPrima, 'claim intatta');
      assert.equal(fs.existsSync(quarantena(d)), false, 'nessuna quarantena');
    });
  }
}

const OLTRE_PREPARED_BASE = [
  ['contesto di un ALTRO lancio', (d) => {
    for (const f of W.trova(path.join(d.home), 'host-context.json')) {
      const c = JSON.parse(fs.readFileSync(f, 'utf8')); c.launchId = 'ee'.repeat(8); fs.writeFileSync(f, JSON.stringify(c));
    }
  }],
  ['contesto illeggibile', (d) => {
    for (const f of W.trova(path.join(d.home), 'host-context.json')) fs.writeFileSync(f, '{ non json');
  }],
  ['pin del binario mancante', (d) => { fs.rmSync(path.join(d.home, '.nexuscrew', 'vl-control-pin'), { recursive: true, force: true }); }],
  ['base spostata', (d) => { fs.renameSync(baseVl(d), `${baseVl(d)}.spostata`); }],
  ['base sostituita', (d) => { fs.renameSync(baseVl(d), `${baseVl(d)}.spostata`); fs.mkdirSync(baseVl(d), { recursive: true, mode: 0o700 }); }],
];

for (const fase of ['creating', 'created']) {
  for (const [nome, guasto] of OLTRE_PREPARED_BASE) {
    test(`oltre prepared (${fase}), ${nome}: blocked, claim e record intatti`, async (t) => {
      const d = mondoVlCrashato(t);
      avanzaOltrePrepared(d, fase);
      fs.mkdirSync(rootVl(d), { recursive: true, mode: 0o700 });
      guasto(d);
      const recordPrima = fs.readFileSync(W.fileRecord(d));
      const claimPrima = fs.readFileSync(W.lease(d)[0]);
      const { runtime } = W.apriRuntime(d, conoscenza(d, { identitaNodoKernel: nodoOra({ pidNamespaceInode: inodeNsReale() }) }));
      t.after(() => { try { runtime.shutdown(); } catch (_) {} });
      const r = await runtime.reconcile(d.cella, LID_REALE(d));
      assert.equal(r.outcome, 'blocked', `${fase} senza prova host NON si chiude: ${JSON.stringify(r)}`);
      assert.equal(r.code, 'HOST_BARRIER');
      assert.deepStrictEqual(fs.readFileSync(W.fileRecord(d)), recordPrima, 'record intatto');
      assert.deepStrictEqual(fs.readFileSync(W.lease(d)[0]), claimPrima, 'claim intatta');
      assert.equal(fs.existsSync(quarantena(d, LID_REALE(d))), false, 'nessuna quarantena');
    });
  }

  test(`oltre prepared (${fase}) con host VIVO e contesto valido: blocked, host e root intatti`, async (t) => {
    const d = mondoVlCrashato(t);
    avanzaOltrePrepared(d, fase);
    fs.mkdirSync(rootVl(d), { recursive: true, mode: 0o700 });
    const fotoRoot = fotoRadice(rootVl(d));
    const host = spawnaHostFinto();
    host.ref();
    t.after(async () => { if (host.exitCode === null && host.signalCode === null) { const f = new Promise((r) => host.once('exit', r)); host.kill('SIGTERM'); await f; } });
    fs.writeFileSync(path.join(d.root, 'hostpid'), String(host.pid));
    const recordPrima = fs.readFileSync(W.fileRecord(d));
    const claimPrima = fs.readFileSync(W.lease(d)[0]);
    const { runtime } = W.apriRuntime(d, conoscenza(d, { identitaNodoKernel: nodoOra({ pidNamespaceInode: inodeNsReale() }) }));
    t.after(() => { try { runtime.shutdown(); } catch (_) {} });
    const r = await runtime.reconcile(d.cella, LID_REALE(d));
    assert.equal(r.outcome, 'blocked', `un host osservato vivo blocca la chiusura: ${JSON.stringify(r)}`);
    assert.equal(r.code, 'HOST_BARRIER');
    assert.deepStrictEqual(fs.readFileSync(W.fileRecord(d)), recordPrima, 'record intatto');
    assert.deepStrictEqual(fs.readFileSync(W.lease(d)[0]), claimPrima, 'claim intatta');
    assert.equal(fs.existsSync(quarantena(d, LID_REALE(d))), false, 'nessuna quarantena');
    assert.equal(fotoRadice(rootVl(d)), fotoRoot, 'la root resta byte per byte');
    assert.ok(processoVivo(host), 'l\'host e\' vivo: nessun segnale, nessuna uscita, pid raggiungibile');
  });
}

// ---------------------------------------------------------------------------
// R2 / P1B-02: la base della cella scomparsa non prova l'assenza dell'host
// ---------------------------------------------------------------------------

function baseVl(d) {
  return vlCellBaseDir(d.home, OWNER_INSTANCE_ID, d.cella);
}

function avviaHostVivo(t, d) {
  fs.mkdirSync(rootVl(d), { recursive: true, mode: 0o700 });
  const host = spawnaHostFinto();
  host.ref();
  t.after(async () => { if (host.exitCode === null && host.signalCode === null) { const f = new Promise((r) => host.once('exit', r)); host.kill('SIGTERM'); await f; } });
  fs.writeFileSync(path.join(d.root, 'hostpid'), String(host.pid));
  return host;
}

async function bloccatoSenzaEffetti(t, d, host) {
  // Phase-proof rule: la base qualificata serve alla prova HOST (interrogare il
  // binario pinnato); per un prepared mai materializzato la prova e' la fase,
  // quindi la pratica si chiude comunque. Le garanzie del vecchio oracolo
  // restano, spostate dove il disegno le mette: l'host vivo non si tocca, la
  // root resta, la claim del tentativo si scioglie, il record in quarantena.
  // In questi scenari la root vl vive DENTRO la base che il test stesso ha
  // spostato o rimosso: la fotografia byte per byte va quindi sulla base che
  // resta (spostata o sostituita), e una base rimossa non deve riapparire.
  const fotoBasi = [];
  for (const dir of [baseVl(d), `${baseVl(d)}.spostata`]) {
    if (fs.existsSync(dir)) fotoBasi.push([dir, fotoRadice(dir)]);
  }
  const baseAssente = !fs.existsSync(baseVl(d));
  const hostpid = path.join(d.root, 'hostpid');
  const hostpidPrima = fs.existsSync(hostpid) ? fs.readFileSync(hostpid, 'utf8') : null;
  const lid = launchTarget.leggi(d.filesRoot, d.sessione).record.launchId;
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-unlaunched');
  assert.equal(r.host, 'never-materialized');
  assert.deepStrictEqual(W.lease(d), [], 'la claim del tentativo si scioglie');
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'assente', 'record chiuso');
  assert.ok(fs.existsSync(quarantena(d, lid)), 'record in quarantena');
  for (const [dir, foto] of fotoBasi) {
    assert.equal(fotoRadice(dir), foto, `${dir} resta byte per byte: il prodotto non scrive nel territorio del vecchio lancio`);
  }
  if (baseAssente) {
    assert.equal(fs.existsSync(baseVl(d)), false, 'la base rimossa non viene ricreata dal prodotto');
  }
  if (hostpidPrima !== null) {
    assert.equal(fs.readFileSync(hostpid, 'utf8'), hostpidPrima, 'l\'hostpid non si tocca');
  }
  if (host) assert.ok(processoVivo(host), 'l\'host e\' vivo: nessun segnale, nessuna uscita, pid raggiungibile');
}

test('R2/P1B-02: base qualificata SPOSTATA con host vivo => il tentativo si chiude, host intatto', async (t) => {
  const d = mondoVlCrashato(t);
  const host = avviaHostVivo(t, d);
  fs.renameSync(baseVl(d), `${baseVl(d)}.spostata`);
  await bloccatoSenzaEffetti(t, d, host);
});

test('R2/P1B-02: base RIMOSSA con host vivo => il tentativo si chiude, host intatto', async (t) => {
  const d = mondoVlCrashato(t);
  const host = avviaHostVivo(t, d);
  fs.rmSync(baseVl(d), { recursive: true, force: true });
  await bloccatoSenzaEffetti(t, d, host);
});

test('R2/P1B-02: base SOSTITUITA da una directory nuova (senza il contesto del lancio) con host vivo => chiusura di fase', async (t) => {
  const d = mondoVlCrashato(t);
  const host = avviaHostVivo(t, d);
  fs.renameSync(baseVl(d), `${baseVl(d)}.spostata`);
  fs.mkdirSync(baseVl(d), { recursive: true, mode: 0o700 });
  await bloccatoSenzaEffetti(t, d, host);
});

test('R2/P1B-02: il positivo resta — root assente dentro una base qualificata con il contesto del lancio', async (t) => {
  const d = mondoVlCrashato(t);
  assert.equal(fs.existsSync(baseVl(d)), true);
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  const r = await runtime.down(d.cella);
  assert.equal(r.outcome, 'resolved-unlaunched');
  assert.equal(r.host, 'never-materialized');
  assert.deepStrictEqual(W.lease(d), []);
});

// ---------------------------------------------------------------------------
// R2 / P1B-03: il record cambiato durante le prove blocca OGNI azione correlata
// ---------------------------------------------------------------------------

test('R2/P1B-03: il record avanza a creating durante le prove => claim, host e record intatti', async (t) => {
  const d = mondoVlCrashato(t);
  let avanzato = false;
  const lm = {
    status: () => {
      if (!avanzato) {
        avanzato = true;
        const av = launchTarget.avanza(d.filesRoot, d.sessione, { launchId: LID_REALE(d), da: 'prepared', a: 'creating', campi: {} });
        assert.equal(av.ok, true, JSON.stringify(av));
      }
      return { state: 'none' };
    },
    revokeControl: () => {},
  };
  const { runtime } = W.apriRuntime(d, { leaseManager: lm });
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
  assert.equal(avanzato, true);
  assert.equal(W.lease(d).length, 1, 'la claim NON si rilascia sulla prova vecchia');
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).record.phase, 'creating');
  assert.equal(fs.existsSync(quarantena(d, LID_REALE(d))), false);
  assert.equal(fs.existsSync(launchTarget.percorsoJournal(d.filesRoot, d.sessione)), false);
});

test('R2/P1B-03: stessa fase ma byte diversi durante le prove => nessuna azione', async (t) => {
  const d = mondoVlCrashato(t);
  let toccato = false;
  const lm = {
    status: () => {
      if (!toccato) {
        toccato = true;
        const dato = JSON.parse(fs.readFileSync(W.fileRecord(d), 'utf8'));
        fs.writeFileSync(W.fileRecord(d), `${JSON.stringify(dato)}\n\n`);
      }
      return { state: 'none' };
    },
    revokeControl: () => {},
  };
  const { runtime } = W.apriRuntime(d, { leaseManager: lm });
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
  assert.equal(W.lease(d).length, 1);
  assert.equal(fs.existsSync(quarantena(d, LID_REALE(d))), false);
});

test('R2/P1B-03: il record cambia DOPO la barriera host, prima del rilascio della claim => claim intatta', async (t) => {
  const d = mondoVlCrashato(t);
  const orig = launchTarget.leggiGrezzo;
  let letture = 0;
  launchTarget.leggiGrezzo = (...a) => {
    letture += 1;
    // 1a: fotografia; 2a: prima della barriera; poi la barriera passiva legge solo
    // contesto/pin/root: alla 3a lettura (prima del rilascio) il record e' cambiato.
    if (letture === 3) {
      const dato = JSON.parse(fs.readFileSync(W.fileRecord(d), 'utf8'));
      fs.writeFileSync(W.fileRecord(d), `${JSON.stringify(dato)}\n\n`);
    }
    return orig.apply(launchTarget, a);
  };
  t.after(() => { launchTarget.leggiGrezzo = orig; });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
  assert.equal(W.lease(d).length, 1, 'rilascio condizionato al confronto');
});

function LID_REALE(d) {
  return launchTarget.leggi(d.filesRoot, d.sessione).record.launchId;
}

// ---------------------------------------------------------------------------
// R3 / R2-B: il record cambia durante l'host-stop del ramo ternario
// ---------------------------------------------------------------------------

test('R3/R2-B: ternary vl, il record cambia durante lo stop dell\'host => la claim resta', async (t) => {
  const d = mondoVlCrashato(t);
  const lid = LID_REALE(d);
  const f = figlioVivo(t);
  const nascita = leggiStarttimeProc(f.pid);
  await morto(f.pid);
  // L'invariante sotto test e' il cambio del record durante la fase host: la
  // si esercita con un server registrato PROVATO MORTO, perche' le assenze sul
  // listener corrente da sole non chiudono piu' (R1).
  const srv = figlioVivo(t);
  await morto(srv.pid);
  assert.equal(launchTarget.registra(d.filesRoot, d.sessione, {
    launchId: lid, sessionId: '$5', paneId: '%9', tmuxSocket: sharedTmuxSocketPath(),
    serverPid: srv.pid, panePid: f.pid, paneStarttime: nascita, family: 'vl',
  }), true);
  let toccato = false;
  // The host phase reads the context through the module, by descriptor: a hook
  // on fs.readFileSync by path would not see that read, and the record would
  // be changed only later, past the guard this test is written for.
  const leggiContestoConFoto = vlHostStop.leggiContestoConFoto;
  vlHostStop.leggiContestoConFoto = function (...a) {
    if (!toccato) {
      toccato = true;
      const dato = JSON.parse(fs.readFileSync(W.fileRecord(d), 'utf8'));
      fs.writeFileSync(W.fileRecord(d), `${JSON.stringify(dato)}\n\n`);
    }
    return leggiContestoConFoto.apply(this, a);
  };
  t.after(() => { vlHostStop.leggiContestoConFoto = leggiContestoConFoto; });
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  await assert.rejects(() => runtime.down(d.cella), BLOCCO);
  vlHostStop.leggiContestoConFoto = leggiContestoConFoto;
  assert.equal(toccato, true, 'il record e\' stato modificato durante la fase host');
  assert.equal(W.lease(d).length, 1, 'la claim NON si rilascia: la fotografia non vale piu\'');
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'presente');
  assert.equal(fs.existsSync(quarantena(d, lid)), false);
});

// ---------------------------------------------------------------------------
// R3 / R2-A: due runtime nello stesso processo, stessa radice e stessa cella
// ---------------------------------------------------------------------------

test('R3/R2-A: due runtime nello stesso processo su stessa radice e cella => uno solo arriva a issue', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  let chiamate = 0;
  let liberaPrimo;
  const sospeso = new Promise((r) => { liberaPrimo = r; });
  const broker = async () => { chiamate += 1; await sospeso; return null; };
  const a = W.apriRuntime(d, { issue: broker });
  const b = W.apriRuntime(d, { issue: broker });
  t.after(() => { for (const x of [a, b]) { try { x.runtime.shutdown(); } catch (_) {} } });
  const upA = a.runtime.up(d.cella).catch((e) => e);
  const upB = b.runtime.up(d.cella).catch((e) => e);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(chiamate, 1, 'il secondo runtime non oltrepassa la guardia mentre il primo ciclo e\' sospeso');
  liberaPrimo();
  await Promise.all([upA, upB]);
});

// ---------------------------------------------------------------------------
// R4 / R3-01: restart acquisisce la STESSA catena, una volta per down+up
// ---------------------------------------------------------------------------

// Un broker con barriera di arrivo: `arrivato` si risolve quando il PRIMO
// lancio entra in issue; resta sospeso finche' il test non chiama libera().
function brokerSospeso({ fallisci = false } = {}) {
  let chiamate = 0;
  let segnala; let libera;
  const arrivato = new Promise((r) => { segnala = r; });
  const via = new Promise((r) => { libera = r; });
  const issue = async () => {
    chiamate += 1;
    if (chiamate === 1) {
      segnala();
      await via;
      if (fallisci) throw new Error('broker rifiutato dal test');
    } else {
      await via;
    }
    return null;
  };
  return { issue, arrivato, libera, chiamate: () => chiamate };
}

// Lascia correre il loop abbastanza perche' un'operazione NON serializzata
// raggiunga issue (down + preflight + prepared sono tutti asincroni).
async function lasciaCorrere() {
  for (let i = 0; i < 100; i += 1) await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 400));
}

async function raccogli(promesse) {
  return Promise.all(promesse.map((p) => p.then((v) => v, (e) => e)));
}

for (const [nome, stessoRuntime] of [['stesso runtime', true], ['due runtime', false]]) {
  test(`R4/R3-01: up sospeso contro restart (${nome}) => issue una sola volta`, async (t) => {
    const d = W.scriviMondo({ famiglia: 'other' });
    t.after(() => W.pulisci(d));
    const b = brokerSospeso();
    const a1 = W.apriRuntime(d, { issue: b.issue });
    const a2 = stessoRuntime ? a1 : W.apriRuntime(d, { issue: b.issue });
    t.after(() => { for (const x of [a1, a2]) { try { x.runtime.shutdown(); } catch (_) {} } });
    const upP = a1.runtime.up(d.cella);
    await b.arrivato;
    const restartP = a2.runtime.restart(d.cella);
    try {
      await lasciaCorrere();
      assert.equal(b.chiamate(), 1, 'il restart non oltrepassa la guardia mentre l\'up e\' sospeso');
    } finally {
      b.libera();
      await raccogli([upP, restartP]);
    }
  });

  test(`R4/R3-01: restart sospeso contro down e contro un secondo restart (${nome})`, async (t) => {
    const d = W.scriviMondo({ famiglia: 'other' });
    t.after(() => W.pulisci(d));
    const b = brokerSospeso();
    const a1 = W.apriRuntime(d, { issue: b.issue });
    const a2 = stessoRuntime ? a1 : W.apriRuntime(d, { issue: b.issue });
    t.after(() => { for (const x of [a1, a2]) { try { x.runtime.shutdown(); } catch (_) {} } });
    const primo = a1.runtime.restart(d.cella);
    await b.arrivato;
    let downFinita = false;
    const downP = a2.runtime.down(d.cella).then((v) => { downFinita = true; return v; }, (e) => { downFinita = true; throw e; });
    const secondo = a2.runtime.restart(d.cella);
    try {
      await lasciaCorrere();
      assert.equal(downFinita, false, 'il down aspetta la fine dell\'intera transizione del restart');
      assert.equal(b.chiamate(), 1, 'il secondo restart non raggiunge issue');
    } finally {
      b.libera();
      await raccogli([primo, downP, secondo]);
    }
  });
}

test('R4/R3-01: dopo un fallimento la coda avanza (restart fallito, poi up)', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  const b = brokerSospeso({ fallisci: true });
  const a = W.apriRuntime(d, { issue: b.issue });
  t.after(() => { try { a.runtime.shutdown(); } catch (_) {} });
  const primo = a.runtime.restart(d.cella);
  await b.arrivato;
  const dopo = a.runtime.up(d.cella);
  let esiti;
  try {
    await lasciaCorrere();
    assert.equal(b.chiamate(), 1);
  } finally {
    b.libera();
    esiti = await raccogli([primo, dopo]);
  }
  const [e1] = esiti;
  assert.ok(e1 instanceof Error, 'il primo restart e\' fallito');
  assert.ok(b.chiamate() >= 2, 'la coda e\' avanzata: il secondo ciclo ha raggiunto issue');
});

test('R4/R3-01: radici (e quindi celle) diverse restano indipendenti', async (t) => {
  const d1 = W.scriviMondo({ famiglia: 'other' });
  const d2 = W.scriviMondo({ famiglia: 'other' });
  t.after(() => { W.pulisci(d1); W.pulisci(d2); });
  const b1 = brokerSospeso();
  const b2 = brokerSospeso();
  const r1 = W.apriRuntime(d1, { issue: b1.issue });
  const r2 = W.apriRuntime(d2, { issue: b2.issue });
  t.after(() => { for (const x of [r1, r2]) { try { x.runtime.shutdown(); } catch (_) {} } });
  const p1 = r1.runtime.restart(d1.cella);
  const p2 = r2.runtime.restart(d2.cella);
  try {
    await Promise.all([b1.arrivato, b2.arrivato]);
    assert.equal(b1.chiamate() + b2.chiamate(), 2, 'entrambi arrivano a issue insieme');
  } finally {
    b1.libera(); b2.libera();
    await raccogli([p1, p2]);
  }
});

// ---------------------------------------------------------------------------
// R1: un record GIA' MATERIALIZZATO senza identita' del
// server non si chiude con le assenze lette sul listener corrente. Il pathname
// del socket puo' essere servito da un server sostituto mentre l'originario
// tiene ancora la sessione rinominata: assenza per nome e per id non provano
// nulla su QUEL server. Le prove di never-materialized e di boot restano.
// ---------------------------------------------------------------------------
function tmuxTuttoAssente() {
  const calls = [];
  const exec = async (bin, args) => {
    calls.push(args.join(' '));
    const pane = args[0] === 'list-panes';
    return {
      code: 1, err: true, killed: false, signal: null, stdout: '',
      stderr: pane ? "can't find pane: %9" : "can't find session: cell-a",
    };
  };
  return { calls, exec };
}

function ctxValutatore(tmux, over = {}) {
  return {
    nomeSessione: 'cell-a',
    tmuxBin: '/usr/bin/tmux',
    tmuxExec: tmux.exec,
    minimalEnv: () => ({}),
    esitoAssenzaSessione,
    socketCorrente: '/tmp/nc-rid-socket',
    identitaProc: async () => ({ esito: 'assente' }),
    sondaSocket: async () => ({ esito: 'enoent' }),
    identitaNodo: nodoOra(),
    ownerNodo: () => OWNER_INSTANCE_ID,
    leaseStatus: () => ({ state: 'none' }),
    canaleVivo: () => false,
    lancioInCorso: () => false,
    monoNow: () => 0,
    scadenza: 5000,
    ...over,
  };
}

test('R1 riduzione: record materializzato senza serverPid — le assenze sul sostituto non chiudono', async () => {
  const tmux = tmuxTuttoAssente();
  const ctx = ctxValutatore(tmux);
  // v1 completo, serverPid null (ammesso da launch-target): il supervisore
  // registrato e' morto, la lease e' none, nome e id originali assenti sul
  // listener corrente — che pero' e' un sostituto non correlato.
  const record = {
    version: 1, family: 'other', launchId: LID,
    sessionId: '$5', paneId: '%9', tmuxSocket: ctx.socketCorrente,
    serverPid: null, panePid: 4242, paneStarttime: 111, ts: 1,
  };
  const esito = await valutaLancio(ctx, { stato: 'presente', record });
  assert.equal(esito.prova, 'ternary', JSON.stringify(esito));
  assert.equal(esito.proofs.session, 'absent', 'la lettura resta quella osservata');
  assert.ok(esito.blocchi.includes(BLOCCHI.SERVER_UNKNOWN), JSON.stringify(esito.blocchi));
  assert.equal(esito.riconciliabile, false, 'il listener non correlato non autorizza quarantena ne rilancio');
});

test('R1 riduzione: un record MAI materializzato conserva la prova di assenza sul listener corrente', async () => {
  const tmux = tmuxTuttoAssente();
  const ctx = ctxValutatore(tmux);
  // prepared: nessun new-session emesso, quindi nessuna sessione puo' esistere
  // per questo lancio e l'assenza letta sul corrente resta la prova di sempre.
  const record = {
    version: 2, qualificato: true, phase: 'prepared', family: 'other', launchId: LID,
    tmuxSocket: ctx.socketCorrente, serverPid: null, ts: 1,
  };
  const esito = await valutaLancio(ctx, { stato: 'presente', record });
  assert.equal(esito.classificazione, 'never-materialized', JSON.stringify(esito));
  assert.equal(esito.proofs.session, 'absent');
  assert.deepEqual(esito.blocchi, []);
  assert.equal(esito.riconciliabile, true);
});

test('R1 riduzione: record materializzato senza serverPid — un ID originale sul corrente è un veto conservativo', async () => {
  const tmux = tmuxTuttoAssente();
  const ctx = ctxValutatore(tmux, {
    // Il listener corrente ha un oggetto con l'id $5 del record (rinominato o
    // rinumerato dopo il riavvio: per l'id non si distingue).
    tmuxExec: async (bin, args) => {
      tmux.calls.push(args.join(' '));
      if (args[0] === 'list-panes') return { code: 1, err: true, stdout: '', stderr: "can't find pane: %9" };
      // Il NOME è assente (sessione rinominata); è l'id $5 a esistere.
      if (args.includes('=cell-a')) return { code: 1, err: true, stdout: '', stderr: "can't find session: cell-a" };
      return { code: 0, err: false, stdout: '', stderr: '' };
    },
  });
  const record = {
    version: 1, family: 'other', launchId: LID,
    sessionId: '$5', paneId: '%9', tmuxSocket: ctx.socketCorrente,
    serverPid: null, panePid: 4242, paneStarttime: 111, ts: 1,
  };
  const esito = await valutaLancio(ctx, { stato: 'presente', record });
  assert.equal(esito.prova, 'ternary', JSON.stringify(esito));
  assert.ok(esito.blocchi.includes(BLOCCHI.SERVER_UNKNOWN), JSON.stringify(esito.blocchi));
  assert.ok(!esito.blocchi.includes(BLOCCHI.SESSION_PRESENT), 'un id su un listener non correlato non è un duplicato provato');
  assert.equal(esito.proofs.sessionIdOriginale, 'session', 'l\'evidenza dice quale oggetto è stato visto');
  assert.equal(esito.riconciliabile, false);
});

// ---------------------------------------------------------------------------
// Prova di boot v1 (Darwin + Linux), cablaggio identitaNodo in runtime.js e
// isolamento anti-falso-morto di vl-host-stop.osservatoreKernel
// ---------------------------------------------------------------------------

const DARWIN_ID = { v: 1, platform: 'darwin', unit: 'epoch-sec' };
const LINUX_ID = { v: 1, platform: 'linux', unit: 'ticks' };
const BOOT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BOOT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

test('proveBoot: Darwin identity v1 (boot vecchio vs nuovo, stesso owner, darwin-host) -> dead-by-boot; ogni deviazione -> false', async () => {
  const ctxBase = (over = {}) => ({
    platform: 'darwin',
    identitaNodo: () => ({ bootId: BOOT_B, pidNamespaceInode: 'darwin-host' }),
    ownerNodo: () => OWNER_INSTANCE_ID,
    ...over,
  });
  const recBase = (over = {}) => ({
    version: 2,
    phase: 'creating',
    qualificato: true,
    launchId: LID,
    family: 'other',
    session: 'cell-a',
    ownerInstanceId: OWNER_INSTANCE_ID,
    tmuxSocket: '/tmp/nc-sock',
    bootId: BOOT_A,
    pidNs: 'darwin-host',
    identity: DARWIN_ID,
    ...over,
  });

  // Positivo Darwin: tutti i requisiti soddisfatti -> proveBoot true e valutaLancio dead-by-boot
  assert.equal(proveBoot(ctxBase(), recBase()), true);
  const tmux = tmuxTuttoAssente();
  const esitoDarwin = await valutaLancio(ctxValutatore(tmux, {
    platform: 'darwin',
    identitaNodo: () => ({ bootId: BOOT_B, pidNamespaceInode: 'darwin-host' }),
    ownerNodo: () => OWNER_INSTANCE_ID,
  }), { stato: 'presente', record: recBase({ tmuxSocket: '/tmp/nc-reconcile-boot.sock' }) });
  assert.equal(esitoDarwin.classificazione, 'proven-dead');
  assert.equal(esitoDarwin.prova, 'boot');
  assert.equal(esitoDarwin.proofs.supervisor, 'dead-by-boot');
  assert.equal(esitoDarwin.riconciliabile, true);

  // Negativi su bootId: null, invalido, maiuscolo, uguale
  assert.equal(proveBoot(ctxBase({ identitaNodo: () => null }), recBase()), false);
  assert.equal(proveBoot(ctxBase({ identitaNodo: () => ({ bootId: null, pidNamespaceInode: 'darwin-host' }) }), recBase()), false);
  assert.equal(proveBoot(ctxBase({ identitaNodo: () => ({ bootId: BOOT_B.toUpperCase(), pidNamespaceInode: 'darwin-host' }) }), recBase()), false);
  assert.equal(proveBoot(ctxBase({ identitaNodo: () => ({ bootId: BOOT_A, pidNamespaceInode: 'darwin-host' }) }), recBase()), false);
  assert.equal(proveBoot(ctxBase(), recBase({ bootId: null })), false);
  assert.equal(proveBoot(ctxBase(), recBase({ bootId: BOOT_A.toUpperCase() })), false);

  // Negativi su owner e pidNs
  assert.equal(proveBoot(ctxBase({ ownerNodo: () => 'ff'.repeat(16) }), recBase()), false);
  assert.equal(proveBoot(ctxBase({ ownerNodo: () => null }), recBase()), false);
  assert.equal(proveBoot(ctxBase(), recBase({ ownerInstanceId: null })), false);
  assert.equal(proveBoot(ctxBase({ identitaNodo: () => ({ bootId: BOOT_B, pidNamespaceInode: NS }) }), recBase()), false);
  assert.equal(proveBoot(ctxBase(), recBase({ pidNs: NS })), false);
  assert.equal(proveBoot(ctxBase(), recBase({ pidNs: null })), false);

  // Negativi su contratto/identity: cross-platform, versione sconosciuta, darwin-host senza identity
  assert.equal(proveBoot(ctxBase({ platform: 'linux' }), recBase()), false, 'record darwin su host linux -> false');
  assert.equal(proveBoot(ctxBase({ platform: 'darwin' }), recBase({ identity: LINUX_ID, pidNs: 'darwin-host' })), false, 'record linux su host darwin -> false');
  assert.equal(proveBoot(ctxBase(), recBase({ identity: { v: 2, platform: 'darwin', unit: 'epoch-sec' } })), false, 'identity v2 -> false');
  assert.equal(proveBoot(ctxBase(), recBase({ identity: null })), false, 'darwin-host senza identity -> false');
  assert.equal(proveBoot(ctxBase({ platform: 'linux', identitaNodo: () => ({ bootId: BOOT_B, pidNamespaceInode: 'darwin-host' }) }), recBase({ identity: null })), false, 'darwin-host senza identity su linux -> false');

  // Invarianza Linux: UUID procfs + inode numerico (sia con identity linux sia legacy senza identity)
  const ctxLinux = ctxBase({ platform: 'linux', identitaNodo: () => ({ bootId: BOOT_B, pidNamespaceInode: NS }) });
  assert.equal(proveBoot(ctxLinux, recBase({ identity: LINUX_ID, pidNs: NS })), true);
  assert.equal(proveBoot(ctxLinux, recBase({ identity: null, pidNs: NS })), true);
  assert.equal(proveBoot(ctxLinux, recBase({ identity: LINUX_ID, pidNs: '9999999' })), false);
});

// Su Android l'app non legge /proc/<pid>/ns/pid: il nodo e il record portano il
// marcatore android-no-pidns al posto dell'inode. La prova vale solo la', e solo
// con un'identity che dice android.
const ANDROID_ID = { v: 1, platform: 'android', unit: 'ticks' };
const MARCATORE = 'android-no-pidns';

test('proveBoot: Android identity v1 (boot vecchio vs nuovo, stesso owner, marcatore android-no-pidns) -> true; su linux, darwin o con inode e marcatore scambiati -> false', () => {
  const ctxBase = (over = {}) => ({
    platform: 'android',
    identitaNodo: () => ({ bootId: BOOT_B, pidNamespaceInode: MARCATORE }),
    ownerNodo: () => OWNER_INSTANCE_ID,
    ...over,
  });
  const recBase = (over = {}) => ({
    version: 2,
    phase: 'creating',
    qualificato: true,
    launchId: LID,
    family: 'other',
    session: 'cell-a',
    ownerInstanceId: OWNER_INSTANCE_ID,
    tmuxSocket: '/tmp/nc-sock',
    bootId: BOOT_A,
    pidNs: MARCATORE,
    identity: ANDROID_ID,
    ...over,
  });

  // Positivo Android: boot diverso, stesso owner, stesso marcatore
  assert.equal(proveBoot(ctxBase(), recBase()), true);

  // Il marcatore scambiato con l'inode, da una parte o dall'altra
  assert.equal(proveBoot(ctxBase({ identitaNodo: () => ({ bootId: BOOT_B, pidNamespaceInode: NS }) }), recBase()), false,
    'il nodo mostra l\'inode, il record il marcatore');
  assert.equal(proveBoot(ctxBase(), recBase({ pidNs: NS })), false, 'il record mostra l\'inode, il nodo il marcatore');
  assert.equal(proveBoot(ctxBase(), recBase({ pidNs: 'darwin-host' })), false);
  assert.equal(proveBoot(ctxBase(), recBase({ pidNs: null })), false);

  // Il marcatore con un'identity che non dice android, o senza identity
  assert.equal(proveBoot(ctxBase(), recBase({ identity: LINUX_ID })), false, 'marcatore con identity linux su android');
  assert.equal(proveBoot(ctxBase(), recBase({ identity: DARWIN_ID })), false);
  assert.equal(proveBoot(ctxBase(), recBase({ identity: null })), false, 'marcatore senza identity: il legacy resta solo inode');
  assert.equal(proveBoot(ctxBase(), recBase({ identity: { v: 2, platform: 'android', unit: 'ticks' } })), false, 'identity v2 -> false');
  assert.equal(proveBoot(ctxBase({ platform: 'linux' }), recBase()), false, 'record android su host linux -> false');
  assert.equal(proveBoot(ctxBase({ platform: 'darwin' }), recBase()), false, 'record android su host darwin -> false');

  // Lo stesso record letto da linux o da macOS non e' una prova, nemmeno dove il
  // nodo dica il marcatore: li' il marcatore non e' un namespace.
  for (const piattaforma of ['linux', 'darwin']) {
    const ctx = ctxBase({ platform: piattaforma });
    assert.equal(proveBoot(ctx, recBase()), false, `${piattaforma}: record android`);
    assert.equal(proveBoot(ctx, recBase({ identity: piattaforma === 'linux' ? LINUX_ID : DARWIN_ID })), false,
      `${piattaforma}: marcatore con identity ${piattaforma}`);
    assert.equal(proveBoot(ctx, recBase({ identity: null })), false, `${piattaforma}: marcatore senza identity`);
  }

  // Un telefono che mostra il file: l'inode resta la prova, con identity android o legacy
  const ctxInode = ctxBase({ identitaNodo: () => ({ bootId: BOOT_B, pidNamespaceInode: NS }) });
  assert.equal(proveBoot(ctxInode, recBase({ identity: ANDROID_ID, pidNs: NS })), true);
  assert.equal(proveBoot(ctxInode, recBase({ identity: null, pidNs: NS })), true);

  // Negativi di boot e owner, come sempre
  assert.equal(proveBoot(ctxBase({ identitaNodo: () => null }), recBase()), false);
  assert.equal(proveBoot(ctxBase(), recBase({ bootId: BOOT_B })), false);
  assert.equal(proveBoot(ctxBase({ ownerNodo: () => null }), recBase()), false);
});

test('runtime Darwin simulato: identitaNodo da processIdentity abilita proveBoot e attestazione operatore', async (t) => {
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  let sysctlCalls = 0;
  const darwinOpts = {
    platform: 'darwin',
    kill0: () => {},
    execPs: () => ({ status: 0, stdout: 'S Mon Jan  1 00:00:00 2024\n' }),
    execSysctl: (bin, args) => {
      sysctlCalls += 1;
      assert.equal(bin, '/usr/sbin/sysctl');
      assert.deepEqual(args, ['-n', 'kern.bootsessionuuid']);
      return { status: 0, stdout: `${BOOT_B.toUpperCase()}\n` };
    },
  };
  const darwinIdentity = {
    identitaNodo: () => processIdentity.identitaNodo(darwinOpts),
    bootIdNodo: () => processIdentity.bootIdNodo(darwinOpts),
    leggiIdentitaProc: (pid) => processIdentity.leggiIdentitaProc(pid, darwinOpts),
    leggiStarttimeProc: (pid) => processIdentity.leggiStarttimeProc(pid, darwinOpts),
  };

  // 1) Record creating Darwin scritto sul boot precedente (BOOT_A): dopo reboot (BOOT_B)
  // il runtime legge processIdentity.identitaNodo() (senza identitaNodoKernel iniettato) e riconcilia via proveBoot.
  const okPrep = launchTarget.registraPrepared(d.filesRoot, d.sessione, {
    launchId: LID,
    family: 'other',
    cellId: d.cella,
    ownerInstanceId: OWNER_INSTANCE_ID,
    tmuxSocket: sharedTmuxSocketPath(),
    bootId: BOOT_A,
    pidNs: 'darwin-host',
    identity: DARWIN_ID,
    daemonInc: 'inc-darwin',
    res: null,
  });
  assert.deepEqual(okPrep, { ok: true });
  assert.deepEqual(launchTarget.avanza(d.filesRoot, d.sessione, { launchId: LID, da: 'prepared', a: 'creating' }), { ok: true });

  const { runtime } = W.apriRuntime(d, {
    owner: true,
    cfg: {
      platform: 'darwin',
      processIdentity: darwinIdentity,
      reconcileLegacyAttest: true,
    },
  });
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });

  const diag = await runtime.launchState(d.cella);
  assert.equal(diag.classification, 'proven-dead', JSON.stringify(diag));
  assert.equal(diag.reconcilable, true, JSON.stringify(diag));
  assert.equal(diag.proofs.supervisor, 'dead-by-boot', JSON.stringify(diag));
  assert.ok(sysctlCalls >= 1, 'identitaNodo del runtime deve passare da processIdentity su Darwin');

  const esito = await runtime.reconcile(d.cella, LID);
  assert.equal(esito.outcome, 'reconciled', JSON.stringify(esito));
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'assente');

  // 2) Attestazione operatore (anteprima + conferma su record v1 incompleto):
  // legge bootId e pidNs ('darwin-host') da identitaNodoOra() su Darwin.
  const lidLegacy = 'cd'.repeat(8);
  assert.equal(launchTarget.registraIntent(d.filesRoot, d.sessione, {
    launchId: lidLegacy,
    tmuxSocket: sharedTmuxSocketPath(),
    family: 'other',
  }), true);
  const anteprima = await runtime.reconcile(d.cella, lidLegacy, { azione: 'anteprima' });
  assert.equal(anteprima.outcome, 'anteprima', JSON.stringify(anteprima));
  assert.equal(anteprima.classification, 'legacy-unprovable', JSON.stringify(anteprima));
  assert.equal(anteprima.bootId, BOOT_B, 'anteprima attestazione usa bootId da processIdentity.identitaNodo');
  assert.equal(anteprima.pidNs, 'darwin-host', 'anteprima attestazione usa pidNs darwin-host');

  const conferma = await runtime.reconcile(d.cella, lidLegacy, {
    azione: 'archivia-legacy',
    conferma: {
      recordSha256: anteprima.recordSha256,
      bootId: BOOT_B,
      ownerInstanceId: OWNER_INSTANCE_ID,
      hostAssente: false,
      motivo: 'test attestazione darwin',
    },
  });
  assert.equal(conferma.outcome, 'reconciled', JSON.stringify(conferma));
  assert.equal(launchTarget.leggi(d.filesRoot, d.sessione).stato, 'assente');
});

test('anti-falso-morto VL: identita di nodo Darwin non arriva mai a vl-host-stop.osservatoreKernel', () => {
  // vl-host-stop.identitaNodoKernel resta procfs-only: su Darwin torna null e non invoca sysctl.
  let sysctlInvocato = false;
  const nodoDarwin = vlHostStop.identitaNodoKernel({
    platform: 'darwin',
    execSysctl: () => { sysctlInvocato = true; return { status: 0, stdout: `${BOOT_B}\n` }; },
  });
  assert.equal(nodoDarwin, null, 'vl-host-stop.identitaNodoKernel deve restare null su Darwin');
  assert.equal(sysctlInvocato, false, 'vl-host-stop non deve mai invocare sysctl');

  // Simulazione host senza /proc (come macOS): osservatoreKernel vede ENOENT su /proc/<pid>/stat
  // e /proc/sys/kernel/random/boot_id -> deve rispondere unverifiable (absent-domain-unknown),
  // MAI 'absent' (altrimenti un peer VL vivo su macOS verrebbe dichiarato morto).
  const enoent = (p) => { const e = new Error(`ENOENT: ${p}`); e.code = 'ENOENT'; return e; };
  const fsSenzaProc = {
    readFileSync(p) { throw enoent(p); },
    statSync(p) { throw enoent(p); },
    existsSync() { return false; },
  };
  const osserva = vlHostStop.osservatoreKernel(fsSenzaProc);
  const res = osserva(42424, 'instance-vl-vivo');
  assert.equal(res.state, 'unverifiable', `mai absent senza /proc: ${JSON.stringify(res)}`);
  assert.equal(res.reason, 'absent-domain-unknown');
});

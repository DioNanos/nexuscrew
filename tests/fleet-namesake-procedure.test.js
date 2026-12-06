'use strict';
// tests/fleet-namesake-procedure.test.js — la procedura del documento
// (docs/NAMESAKE_WITHOUT_RECORD.md) su un tmux VERO.
//
// PERCHE' QUESTO TEST ESISTE. Il documento dice come fermare un'omonima che NC
// non puo' provare: controllare l'id $N, fermare per id, mai per nome. Un
// documento dice il vero solo se quello che consiglia funziona: qui si fanno
// i SUOI comandi, sul server tmux di prova, e si misura.
//   - l'omonima nasce da tmux, non da NC: nessun record del lancio;
//   - il 409 di NC legge lo stesso id e lo stesso pid che legge chi guarda;
//   - fermata per id, l'omonima sparisce, l'altra sessione resta, l'id non si
//     riusa e NC risponde gia-fermata;
//   - se l'omonima era l'ultima sessione, il server esce con lei: si misura
//     che cosa risponde NC da li' in poi;
//   - senza server la lettura di NC fallisce e non ne avvia uno;
//   - un record in quarantena con id, pid e nascita del server vero lo nomina,
//     e con un'altra nascita no.
// Il server e' quello della fabbrica dei test (socket dedicato, -f /dev/null,
// chiuso per pid): mai quello della fleet.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const W = require('./helpers/launch-world.js');
const { avviaTmuxTest, pidVivo } = require('./tmux-test-server.js');
const { phaseOf } = require('../lib/fleet/causes.js');

const TMUX_BIN = process.env.NEXUSCREW_TEST_TMUX_BIN || 'tmux';
const FORMAT = '#{session_id}:#{session_name}';
const LETTURA = `display-message -p #{pid} ; list-sessions -F ${FORMAT}`;
const ESCA = 'nc-namesake-decoy';

// L'esito di una promessa, qualunque sia: { valore } oppure { errore }.
const esitoDi = async (p) => {
  try { return { valore: await p }; } catch (e) { return { errore: e }; }
};

// Il corpo della risposta come lo compone il router della fleet
// (lib/fleet/routes.js: error, poi data, poi la causa).
const corpoDel409 = (e) => ({
  error: String(e.message),
  ...(e.data || {}),
  ...(e.fleetCode ? { code: e.fleetCode, phase: phaseOf(e.fleetPhase) } : {}),
});

// Il comando del documento, com'e' scritto li': il socket passato con -S.
// L'ambiente mente — $TMUX di un server che non c'e' e una TMUX_TMPDIR che non
// c'entra — perche' si veda che con -S nessuno dei due sceglie il server.
function comeNelDocumento(server, args) {
  try {
    return {
      code: 0, stderr: '',
      stdout: execFileSync(TMUX_BIN, ['-S', server.socketPath, ...args], {
        encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, TMUX: '/non/esiste,finto,0', TMUX_TMPDIR: server.dirMentita },
      }),
    };
  } catch (e) {
    return {
      code: typeof e.status === 'number' ? e.status : 1,
      stdout: String(e.stdout || ''), stderr: String(e.stderr || ''),
    };
  }
}

// L'id $N della sessione con quel nome, dall'elenco del server: e' la lettura
// che il documento dice di fare prima di fermare. null se non c'e'.
function idDi(server, nome) {
  const r = comeNelDocumento(server, ['list-sessions', '-F', FORMAT]);
  assert.equal(r.code, 0, r.stderr);
  const riga = r.stdout.split('\n').find((l) => l.endsWith(`:${nome}`));
  return riga ? riga.slice(0, riga.indexOf(':')) : null;
}

// La nascita di un processo (campo 22 di /proc/<pid>/stat), letta per conto
// suo: e' quella che il record del lancio porta come serverStarttime.
function nascitaDi(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
}

function inQuarantena(d, nome, dato) {
  const dir = path.join(d.filesRoot, 'launch-targets', 'reconciled');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, nome), `${JSON.stringify(dato)}\n`, { mode: 0o600 });
}

// I client tmux della runtime vanno al server di prova e lasciano una riga
// ciascuno: e' l'unico modo di vedere che cosa legge NC attraverso un tmux vero.
function tmuxConLog(d, wrapper) {
  const log = path.join(d.root, 'tmux-vere.log');
  const bin = path.join(d.root, 'tmux-con-log');
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(wrapper)} "$@"\n`, { mode: 0o755 });
  fs.chmodSync(bin, 0o755);
  return () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
}

// Il mondo di launch-world con sopra il server tmux di prova, e l'omonima nata
// da tmux: NC non ha alcun record del lancio. `soloOmonima`: nessun'altra
// sessione oltre la sentinella di avvio, che viene tolta.
async function mondoVero(t, { soloOmonima = false } = {}) {
  const server = await avviaTmuxTest();
  t.after(() => server.chiudi());
  const d = W.scriviMondo({ famiglia: 'other' });
  t.after(() => W.pulisci(d));
  server.dirMentita = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-namesake-foreign-'));
  t.after(() => fs.rmSync(server.dirMentita, { recursive: true, force: true }));
  for (const nome of soloOmonima ? [W.SESSIONE] : [W.SESSIONE, ESCA]) {
    const crea = server.runSync(['new-session', '-d', '-s', nome, '-c', d.root, '/bin/sleep', '3600']);
    assert.equal(crea.code, 0, `new-session ${nome}: ${crea.stderr}`);
  }
  if (soloOmonima) server.uccidiSessioneBoot();
  assert.equal(fs.existsSync(W.fileRecord(d)), false, 'nessun record del lancio');
  const chiamate = tmuxConLog(d, server.wrapper());
  d.tmuxBin = path.join(d.root, 'tmux-con-log');
  const { runtime } = W.apriRuntime(d, {});
  t.after(() => { try { runtime.shutdown(); } catch (_) {} });
  return { server, d, runtime, chiamate };
}

const lettureNC = (chiamate) => chiamate().filter((l) => l.startsWith(LETTURA)).length;

test('su un tmux vero: il 409 legge id e pid veri, e la procedura del documento ferma solo l\'omonima', async (t) => {
  const { server, d, runtime, chiamate } = await mondoVero(t);
  const idOmonima = idDi(server, W.SESSIONE);
  const idEsca = idDi(server, ESCA);
  assert.match(idOmonima, /^\$[0-9]+$/);
  assert.notEqual(idOmonima, idEsca);

  // 1. NC rifiuta e riferisce le prove: l'id dell'elenco, il pid del server.
  const prima = await esitoDi(runtime.down(W.CELLA));
  const e = prima.errore;
  assert.ok(e, 'atteso un rifiuto');
  console.log(`NAMESAKE-409-LIVE ${JSON.stringify(corpoDel409(e))}`);
  assert.equal(e.status, 409);
  assert.equal(e.fleetCode, 'IDENTITY_UNVERIFIED');
  assert.equal(e.data.classification, 'namesake-without-record');
  assert.equal(e.data.sessionId, idOmonima, 'l\'id che NC legge e\' quello dell\'elenco');
  assert.equal(e.data.serverPid, server.pid, 'il pid che NC legge e\' quello del server');
  assert.equal(e.data.quarantinedRecord, 'none');
  assert.equal(e.data.wayOut, 'stop-outside-nc');
  assert.equal(idDi(server, W.SESSIONE), idOmonima, 'NC non ha fermato niente');
  assert.equal(lettureNC(chiamate), 1, 'una sola lettura di id e pid, su una connessione');
  assert.ok(!chiamate().some((l) => /^(kill-session|new-session)/.test(l)), 'nessun kill-session e nessun new-session da NC');

  // launch-state dice lo stesso.
  const st = await runtime.launchState(W.CELLA);
  console.log(`NAMESAKE-LS-LIVE ${JSON.stringify(st.namesake)}`);
  assert.equal(st.classification, 'none');
  assert.deepEqual(st.namesake, e.data);

  // 2. Il documento, passo dopo passo. Prima il controllo: l'id dell'elenco e'
  //    ancora quello della diagnosi.
  assert.equal(idDi(server, W.SESSIONE), e.data.sessionId);
  // Poi la fermata per quell'id, mai per nome.
  const ferma = comeNelDocumento(server, ['kill-session', '-t', e.data.sessionId]);
  assert.equal(ferma.code, 0, ferma.stderr);
  assert.equal(idDi(server, W.SESSIONE), null, 'l\'omonima non c\'e\' piu\'');
  assert.equal(idDi(server, ESCA), idEsca, 'l\'altra sessione resta, col suo id');

  // 3. L'id non si riusa: una sessione nuova con lo stesso nome ne ha un altro.
  const rinata = server.runSync(['new-session', '-d', '-s', W.SESSIONE, '-c', d.root, '/bin/sleep', '3600']);
  assert.equal(rinata.code, 0, rinata.stderr);
  const idNuovo = idDi(server, W.SESSIONE);
  assert.notEqual(idNuovo, e.data.sessionId, 'fermare oggi per l\'id di ieri non toccherebbe questa');
  comeNelDocumento(server, ['kill-session', '-t', idNuovo]);

  // 4. Senza l'omonima NC risponde gia-fermata, e launch-state non la nomina piu'.
  const esito = await runtime.down(W.CELLA);
  assert.equal(esito.ok, true);
  assert.equal(esito.outcome, 'alreadyAbsent');
  const dopo = await runtime.launchState(W.CELLA);
  assert.ok(!('namesake' in dopo));
});

test('su un tmux vero: l\'omonima era l\'ultima sessione, il server esce con lei — che cosa risponde NC dopo', async (t) => {
  const { server, runtime, chiamate } = await mondoVero(t, { soloOmonima: true });
  const { errore: e } = await esitoDi(runtime.down(W.CELLA));
  assert.ok(e, 'atteso un rifiuto');
  assert.equal(e.data.wayOut, 'stop-outside-nc');
  const ferma = comeNelDocumento(server, ['kill-session', '-t', e.data.sessionId]);
  assert.equal(ferma.code, 0, ferma.stderr);
  // Con exit-empty com'e' (on) il server esce con l'ultima sessione.
  const fine = Date.now() + 3000;
  while (Date.now() < fine && pidVivo(server.pid)) await new Promise((r) => setTimeout(r, 50));
  assert.equal(pidVivo(server.pid), false, 'il server e\' uscito con l\'ultima sessione');
  // Da qui in poi NC parla a un socket senza server: misura. Il file del
  // socket resta (lo dice la fabbrica dei server di prova), e il client
  // riceve il rifiuto della connessione: per NC la sessione e' assenta.
  const dopo = await esitoDi(runtime.down(W.CELLA));
  console.log(`NAMESAKE-RECOVERY ${JSON.stringify(dopo.errore ? corpoDel409(dopo.errore) : dopo.valore)}`);
  assert.ok(!chiamate().some((l) => l.startsWith('kill-session')), 'NC non ha fermato niente');
  assert.ok(!dopo.errore, `NC risponde gia-fermata, misurato: ${dopo.errore && dopo.errore.message}`);
  assert.equal(dopo.valore.ok, true);
  assert.equal(dopo.valore.outcome, 'alreadyAbsent');
  // La risposta di NC qui e' quella che era gia' del down a sessione assente:
  // la diagnosi non c'entra (nessuna lettura oltre has-session).
  assert.equal(lettureNC(chiamate), 1, 'nessuna lettura dell\'omonima dopo la fermata');
});

test('su un tmux vero: un record in quarantena con id, pid e nascita del server lo nomina, con un\'altra nascita no', async (t) => {
  const { server, d, runtime } = await mondoVero(t);
  const idOmonima = idDi(server, W.SESSIONE);
  inQuarantena(d, `${W.SESSIONE}-aaaaaaaaaaaaaaaa.json`, {
    sessionId: idOmonima, serverPid: server.pid, serverStarttime: nascitaDi(server.pid) + 1,
  });
  const { errore: altraNascita } = await esitoDi(runtime.down(W.CELLA));
  assert.equal(altraNascita.data.quarantinedRecord, 'none', 'stesso id e stesso pid, altra nascita: un altro server');
  inQuarantena(d, `${W.SESSIONE}-bbbbbbbbbbbbbbbb.json`, {
    sessionId: idOmonima, serverPid: server.pid, serverStarttime: nascitaDi(server.pid),
  });
  const { errore: nominata } = await esitoDi(runtime.down(W.CELLA));
  console.log(`NAMESAKE-409-LIVE ${JSON.stringify(corpoDel409(nominata))}`);
  assert.equal(nominata.data.quarantinedRecord, 'named');
  assert.equal(nominata.data.wayOut, 'record-in-quarantine');
  assert.equal(idDi(server, W.SESSIONE), idOmonima, 'NC non ha fermato niente');
});

test('su un tmux vero: senza server la lettura di id e pid fallisce e non ne avvia uno', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-namesake-empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const esito = await new Promise((ok) => execFile(TMUX_BIN,
    ['-f', '/dev/null', '-L', `nc-namesake-empty-${process.pid}`, 'display-message', '-p', '#{pid}', ';', 'list-sessions', '-F', FORMAT],
    { env: { ...process.env, TMUX_TMPDIR: dir, TMUX: '' }, timeout: 5000 },
    (err, stdout, stderr) => ok({ err, stdout: String(stdout || ''), stderr: String(stderr || '') })));
  console.log(`NAMESAKE-NO-SERVER ${JSON.stringify({ err: !!esito.err, stderr: esito.stderr.trim(), dentro: fs.readdirSync(dir) })}`);
  assert.ok(esito.err, `senza server il client fallisce: ${esito.stdout}`);
  assert.equal(esito.stdout, '');
  assert.match(esito.stderr, /error connecting|no server running/i);
  // Il client crea la cartella del socket, mai il socket: senza file non c'e'
  // un server. Misurato su tmux 3.5a: dentro resta la sola «tmux-<uid>».
  const file = fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((v) => !v.isDirectory()).map((v) => path.join(path.relative(dir, v.parentPath), v.name));
  assert.deepEqual(file, [], 'nessun socket: la lettura non ha avviato un server');
});

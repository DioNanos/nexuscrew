'use strict';
// Il server tmux VIVO ma VUOTO e' assenza PROVATA.
//
// Il difetto: con exit-empty off (la protezione che il demone stesso applica
// all'avvio) e zero sessioni, tmux 3.4 risponde a `has-session -t =X` con
// exit 1 e stderr «no current target»: un verdetto di assenza che il
// predicato di runtime.js non riconosceva, dopo ogni riavvio del nodo ogni
// up con record e ogni down senza record finivano in SESSION_UNKNOWN.
//
// Contratto (2026-11-10):
//  1. has-session -t =<sessione>: exit esattamente 1, non killed/scaduto e
//     non interrotto da segnale, stderr INTERO esattamente «no current
//     target» (normalizzata solo la terminazione di riga) -> assenza provata.
//     «can't find session» e «no server running» restano prova come prima.
//  2. list-sessions sullo stesso socket: exit 0, stdout vuoto, stderr vuoto
//     -> verdetto POSITIVO di elenco vuoto, tenuto SEPARATO dal predicato
//     degli errori: un exit 0 senza testo NON rende vero il predicato di
//     has-session (display-message non prova nulla).
//  3. Tutto il resto NON prova: Permission denied, timeout, segnale, spawn
//     fallito, stderr sconosciuto o contaminato (anche una sola riga
//     innocua accanto), prefissi/suffissi della stringa, exit diverso.
//
// Tre gruppi: (a) unitari sul predicato esportato, con sintetici; (b)
// comportamento del down senza record e di refreshSessions con tmux finto
// scriptato; (c) up e down dopo un «riavvio» simulato con tmux VERO su
// socket privato (-f /dev/null, exit-empty off, zero sessioni), dove il
// record del lancio vecchio deve riconciliarsi invece di generare
// SESSION_DUPLICATE, e la sessione omonima viva resta un duplicato.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { loadDefinitions, leggiStarttimeProc } = require('../lib/fleet/definitions.js');
const { createBuiltinRuntime } = require('../lib/fleet/runtime.js');
const { createLaunchBroker } = require('../lib/fleet/launch-broker.js');
const launchTarget = require('../lib/fleet/launch-target.js');
const { sharedTmuxSocketPath } = require('../lib/runtime/env.js');
const { verificaUscitaServer } = require('./tmux-server-exit-guard.js');

const runtimeMod = require('../lib/fleet/runtime.js');

// ===========================================================================
// (a) Unitari sul predicato: i risultati sono i sintetici con la STESSA forma
// di tmuxExec ({ err, stdout, stderr, code }), cosi' ogni esito e' isolato
// dal come e' stato prodotto.
// ===========================================================================

const errExit = (code, extra = {}) => ({ code, killed: false, ...extra });
const esitoHas = (code, stderr, errExtra = {}) => ({
  err: errExit(code, errExtra), stdout: '', stderr, code,
});

test('a1: i predicati di assenza e di elenco vuoto sono esportati dal modulo runtime', () => {
  assert.equal(typeof runtimeMod.esitoAssenzaSessione, 'function',
    'esitoAssenzaSessione deve essere esportato per la prova unitaria');
  assert.equal(typeof runtimeMod.esitoElencoVuoto, 'function',
    'esitoElencoVuoto deve essere esportato per la prova unitaria');
});

test('a2: i due esiti positivi di has-session provano l\'assenza', () => {
  const p = runtimeMod.esitoAssenzaSessione;
  assert.equal(typeof p, 'function', 'predicato esportato (vedi a1)');
  // Il negativo qualificato di sempre resta valido.
  assert.equal(p(esitoHas(1, "can't find session: cloud-X\n")), true,
    'can\'t find session resta una prova');
  assert.equal(p(esitoHas(1, 'no server running on /tmp/tmux-1000/default\n')), true,
    'no server running resta una prova');
  // Il caso nuovo: server VIVO ma vuoto. Lo stderr intero e' esattamente la
  // stringa, con la sola terminazione di riga normalizzata.
  assert.equal(p(esitoHas(1, 'no current target')), true, 'senza newline');
  assert.equal(p(esitoHas(1, 'no current target\n')), true, 'con newline');
  assert.equal(p(esitoHas(1, 'no current target\r\n')), true, 'con CRLF');
});

test('a3: nessun negativo del contratto diventa una prova', () => {
  const p = runtimeMod.esitoAssenzaSessione;
  assert.equal(typeof p, 'function', 'predicato esportato (vedi a1)');
  // stderr contaminato: prefissi, suffissi, righe innocue accanto (anche
  // accanto a un errore vero), righe extra.
  assert.equal(p(esitoHas(1, 'no current target: x\n')), false, 'suffisso «: x»');
  assert.equal(p(esitoHas(1, 'no current target x\n')), false, 'suffisso con spazio');
  assert.equal(p(esitoHas(1, 'x: no current target\n')), false, 'prefisso');
  assert.equal(p(esitoHas(1, 'riga innocua\nno current target\n')), false,
    'una riga innocua accanto non e\' il verdetto intero');
  assert.equal(p(esitoHas(1, 'no current target\nerror connecting to /s (Permission denied)\n')), false,
    'verdetto accanto a Permission denied');
  assert.equal(p(esitoHas(1, 'error connecting to /s (Permission denied)\nno current target\n')), false,
    'Permission denied accanto al verdetto');
  assert.equal(p(esitoHas(1, 'No current target\n')), false, 'il caso non e\' la stringa esatta');
  // Exit diverso da 1: nemmeno lo stderr giusto conta.
  assert.equal(p(esitoHas(2, 'no current target\n')), false, 'exit 2');
  assert.equal(p(esitoHas(2, "can't find session: X\n")), false, 'exit 2 sul negativo di sempre');
  // Processo interrotto o scaduto, segnale, spawn fallito.
  assert.equal(p(esitoHas(1, 'no current target\n', { killed: true })), false, 'killed (timeout)');
  assert.equal(p({ ...esitoHas(1, 'no current target\n'), err: { code: null, signal: 'SIGKILL', killed: false } }), false,
    'morto per segnale');
  assert.equal(p({ err: { code: 'ENOENT', killed: false }, stdout: '', stderr: '', code: 1 }), false,
    'spawn fallito');
  // exit 0 senza testo (display-message '#{session_id}' con target =X):
  // NON e' il predicato di has-session e non prova l'assenza.
  assert.equal(p({ err: null, stdout: '', stderr: '', code: 0 }), false,
    'exit 0 senza testo non e\' un verdetto di has-session');
});

test('a4: il verdetto di elenco vuoto e\' positivo SOLO con exit 0 e flussi esattamente vuoti', () => {
  const l = runtimeMod.esitoElencoVuoto;
  assert.equal(typeof l, 'function', 'predicato esportato (vedi a1)');
  // Il positivo: server vivo, zero sessioni (misura tmux 3.4, caso b).
  assert.equal(l({ err: null, stdout: '', stderr: '', code: 0 }), true,
    'exit 0 con stdout e stderr vuoti');
  // Ogni negativo: e' un elenco letto o un errore, mai «il server e' vuoto».
  assert.equal(l({ err: null, stdout: 'Y: 1 windows\n', stderr: '', code: 0 }), false,
    'un elenco con sessioni non e\' vuoto');
  assert.equal(l({ err: null, stdout: '\n', stderr: '', code: 0 }), false,
    'stdout non esattamente vuoto non e\' il verdetto');
  assert.equal(l({ err: null, stdout: '', stderr: 'x\n', code: 0 }), false,
    'stderr sporco non e\' il verdetto');
  assert.equal(l(esitoHas(1, 'error connecting to /s (Permission denied)\n')), false,
    'un errore NON e\' un elenco vuoto positivo');
  assert.equal(l(esitoHas(1, 'no server running on /s\n')), false,
    'l\'uscita di errore del server resta nel predicato degli errori');
  assert.equal(l(esitoHas(1, 'no sessions\n', { killed: true })), false, 'lettura interrotta');
});

// ===========================================================================
// (b) Comportamento con tmux FINTO scriptato: il ramo «assente» del down
// (has-session in sola lettura) e refreshSessions (list-sessions). Ogni
// marker forza un esito diverso dello stesso comando.
// ===========================================================================

const CELLA = 'CellaUno';
const NOME = 'nc-s1-vuota';

function attendi(check, ms = 5000, passo = 20) {
  const fine = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tick = () => {
      let v = null;
      try { v = check(); } catch (e) { reject(e); return; }
      if (v) { resolve(v); return; }
      if (Date.now() > fine) { reject(new Error('attesa scaduta')); return; }
      setTimeout(tick, passo);
    };
    tick();
  });
}

function creaMondoFinto(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-s1-finto-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  const cwd = path.join(home, CELLA);
  fs.mkdirSync(cwd);
  const filesRoot = path.join(home, 'NexusFiles');
  fs.mkdirSync(filesRoot);
  const markers = {
    lenta: path.join(root, 'lenta'),
    vuota: path.join(root, 'vuota'),
    contaminata: path.join(root, 'contaminata'),
    suffisso: path.join(root, 'suffisso'),
    permesso: path.join(root, 'permesso'),
    exit2: path.join(root, 'exit2'),
    listaErr: path.join(root, 'lista-err'),
  };
  const tmuxBin = path.join(root, 'fake-tmux.cjs');
  fs.writeFileSync(tmuxBin, `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const argv = process.argv.slice(2);
const args = argv[0] === '-S' ? argv.slice(2) : argv;
const NOME = ${JSON.stringify(NOME)};
const M = ${JSON.stringify(markers)};
const esiste = (p) => fs.existsSync(p);
if (args[0] === 'has-session') {
  if (esiste(M.lenta)) { setTimeout(() => process.exit(1), 8000); return; }
  if (esiste(M.vuota)) { process.stderr.write('no current target\\n'); process.exit(1); }
  if (esiste(M.contaminata)) { process.stderr.write('riga innocua\\nno current target\\n'); process.exit(1); }
  if (esiste(M.suffisso)) { process.stderr.write('no current target: x\\n'); process.exit(1); }
  if (esiste(M.permesso)) { process.stderr.write('error connecting to /tmp/x (Permission denied)\\n'); process.exit(1); }
  if (esiste(M.exit2)) { process.stderr.write('no current target\\n'); process.exit(2); }
  process.stderr.write("can't find session: " + NOME + "\\n");
  process.exit(1);
}
if (args[0] === 'list-sessions') {
  if (esiste(M.listaErr)) {
    process.stderr.write('error connecting to /tmp/x (Permission denied)\\n');
    process.exit(1);
  }
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });
  fs.chmodSync(tmuxBin, 0o755);
  const defsPath = path.join(root, 'fleet.json');
  fs.writeFileSync(defsPath, JSON.stringify({
    schemaVersion: 1,
    engines: [{ id: 'eg', label: 'G', managed: { client: 'claude', provider: 'native', model: '', permissionPolicy: 'unsafe' } }],
    cells: [{ id: CELLA, tmuxSession: NOME, cwd, engine: 'eg', boot: false }],
  }));
  const runtime = createBuiltinRuntime({
    cfg: { launchReadyMs: 0, filesRoot, activityHooks: false, groupStopBudgetMs: 4000 },
    home, defsPath, tmuxBin, readonly: () => false,
    launchBroker: {
      issue: async () => ({ socketPath: path.join(root, 'broker.sock'), nonce: 'n'.repeat(64) }),
      revoke: async () => {}, close: async () => {},
    },
    boot: loadDefinitions(defsPath),
  });
  t.after(() => {
    try { runtime.shutdown(); } catch (_) {}
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, runtime, markers };
}

function esitoDown(runtime, cella) {
  return runtime.down(cella).then(
    (r) => ({ ok: r.ok === true, risposta: r }),
    (e) => ({ ok: false, perche: e && e.status != null ? `${e.status} ${e.fleetCode || '-'} ${e.message}` : String(e && e.message || e) }),
  );
}


test('b1: down senza record, server vuoto («no current target»): gia\' fermo, non 409', async (t) => {
  const w = creaMondoFinto(t);
  fs.writeFileSync(w.markers.vuota, '1');
  const esito = await esitoDown(w.runtime, CELLA);
  assert.equal(esito.ok, true, `il down sul server vivo ma vuoto deve riuscire: ${esito.perche}`);
  assert.equal(esito.risposta.outcome, 'alreadyAbsent');
});

test('b2: down senza record, «can\'t find session» di sempre: gia\' fermo', async (t) => {
  const w = creaMondoFinto(t);
  const esito = await esitoDown(w.runtime, CELLA);
  assert.equal(esito.ok, true, `il negativo qualificato di sempre resta una prova: ${esito.perche}`);
  assert.equal(esito.risposta.outcome, 'alreadyAbsent');
});

test('b3: stderr contaminato da una riga innocua: resta 409, non e\' il verdetto intero', async (t) => {
  const w = creaMondoFinto(t);
  fs.writeFileSync(w.markers.contaminata, '1');
  await assert.rejects(() => w.runtime.down(CELLA), (e) => e.status === 409
    && e.fleetCode === 'IDENTITY_UNVERIFIED'
    && /esito del has-session non dichiarabile/.test(e.message));
});

test('b4: suffisso sulla stringa («no current target: x»): resta 409', async (t) => {
  const w = creaMondoFinto(t);
  fs.writeFileSync(w.markers.suffisso, '1');
  await assert.rejects(() => w.runtime.down(CELLA), (e) => e.status === 409
    && e.fleetCode === 'IDENTITY_UNVERIFIED'
    && /esito del has-session non dichiarabile/.test(e.message));
});

test('b5: Permission denied: resta 409, un errore non prova l\'assenza', async (t) => {
  const w = creaMondoFinto(t);
  fs.writeFileSync(w.markers.permesso, '1');
  await assert.rejects(() => w.runtime.down(CELLA), (e) => e.status === 409
    && e.fleetCode === 'IDENTITY_UNVERIFIED'
    && /esito del has-session non dichiarabile/.test(e.message));
});

test('b6: exit 2 con lo stderr giusto: resta 409, solo exit 1 e\' un verdetto', async (t) => {
  const w = creaMondoFinto(t);
  fs.writeFileSync(w.markers.exit2, '1');
  await assert.rejects(() => w.runtime.down(CELLA), (e) => e.status === 409
    && e.fleetCode === 'IDENTITY_UNVERIFIED'
    && /esito del has-session non dichiarabile/.test(e.message));
});

test('b7: lettura scaduta (timeout): resta 409', async (t) => {
  const w = creaMondoFinto(t);
  fs.writeFileSync(w.markers.lenta, '1');
  await assert.rejects(() => w.runtime.down(CELLA), (e) => e.status === 409
    && e.fleetCode === 'IDENTITY_UNVERIFIED'
    && /esito del has-session non dichiarabile/.test(e.message));
});

test('b8: client che non parte (spawn fallito): resta 409', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-s1-nobin-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(path.join(home, CELLA));
  const filesRoot = path.join(home, 'NexusFiles');
  fs.mkdirSync(filesRoot);
  const defsPath = path.join(root, 'fleet.json');
  fs.writeFileSync(defsPath, JSON.stringify({
    schemaVersion: 1,
    engines: [{ id: 'eg', label: 'G', managed: { client: 'claude', provider: 'native', model: '', permissionPolicy: 'unsafe' } }],
    cells: [{ id: CELLA, tmuxSession: NOME, cwd: path.join(home, CELLA), engine: 'eg', boot: false }],
  }));
  const runtime = createBuiltinRuntime({
    cfg: { launchReadyMs: 0, filesRoot, activityHooks: false },
    home, defsPath, tmuxBin: path.join(root, 'tmux-inesistente'), readonly: () => false,
    launchBroker: {
      issue: async () => ({ socketPath: path.join(root, 'b.sock'), nonce: 'n'.repeat(64) }),
      revoke: async () => {}, close: async () => {},
    },
    boot: loadDefinitions(defsPath),
  });
  t.after(() => {
    try { runtime.shutdown(); } catch (_) {}
    fs.rmSync(root, { recursive: true, force: true });
  });
  await assert.rejects(() => runtime.down(CELLA), (e) => e.status === 409
    && e.fleetCode === 'IDENTITY_UNVERIFIED'
    && /esito del has-session non dichiarabile/.test(e.message));
});

test('b9: refreshSessions — l\'elenco vuoto con exit 0 e\' conclusivo, un errore NON lo e\'', async (t) => {
  const w = creaMondoFinto(t);
  const vuoto = await w.runtime.refreshSessions();
  assert.equal(vuoto.size, 0, 'il server vivo senza sessioni ha elenco vuoto');
  assert.equal(vuoto.conclusivo, true, 'exit 0 con stdout vuoto: elenco vuoto POSITIVO');
  fs.writeFileSync(w.markers.listaErr, '1');
  const errato = await w.runtime.refreshSessions();
  assert.equal(errato.conclusivo, false, 'Permission denied non e\' un elenco vuoto, resta non conclusivo');
  assert.equal(errato.size, 0);
});

// ===========================================================================
// (c) tmux VERO: up e down dopo un «riavvio» simulato del nodo, con il
// server vivo e vuoto. Il socket e' il default risolto dal runtime dentro
// una base privata che il test crea e mette lui stesso in TMUX_TMPDIR per
// la sola durata del test: mai il valore dell'ambiente, mai il server
// della flotta. Il filtro su /tmp, sulla radice di os.tmpdir() e sui valori
// non canonici resta, e in coda si toglie la cartella del socket solo se e'
// rimasta quella creata qui, letta sull'handle aperto e senza rm ricorsivo.
// Il server di test nasce con -f /dev/null (nessuna config, nessun alias),
// il suo pid si legge all'avvio, il cleanup si registra appena le risorse
// esistono, e si chiude per quel pid finche' e' ancora quello.
// ===========================================================================

const TMUX = process.env.NEXUSCREW_TEST_TMUX_BIN || '/bin/tmux';
const CELLA_E2E = 'CellaUnoE2e';
const NOME_E2E = 'nc-s1-e2e';

function sh(cmd, args, env, timeoutMs = 8000) {
  return spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, env });
}

async function figlioMorto(t) {
  const f = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000000);'], { detached: true, stdio: 'ignore' });
  f.unref();
  t.after(() => { try { process.kill(f.pid, 'SIGKILL'); } catch (_) { /* gia' uscito */ } });
  // La nascita si legge quando il pid e' osservabile, MAI dopo l'uscita.
  await attendi(() => { try { process.kill(f.pid, 0); return true; } catch (_) { return false; } });
  const nascita = leggiStarttimeProc(f.pid);
  assert.ok(Number.isFinite(nascita), 'nascita del figlio di prova non letta');
  process.kill(f.pid, 'SIGKILL');
  return { pid: f.pid, nascita };
}

async function attendiMorto(pid) {
  await attendi(() => { try { process.kill(pid, 0); return false; } catch (_) { return true; } });
}

// Il processo che ora ha quel pid e' ancora quello di cui e' stata letta la
// nascita? Solo con il pid E la nascita letti insieme, e solo se quel
// processo ha la stessa nascita. Senza la nascita la risposta e' sempre no:
// un pid vivo da solo non dice che sia ancora lui, il numero puo' essere
// passato a un altro processo, e un segnale colpirebbe quello.
function ancoraLui(pid, nascita, leggi = leggiStarttimeProc, vivo = (p) => process.kill(p, 0)) {
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(nascita)) return false;
  try { vivo(pid); } catch (_) { return false; }
  return leggi(pid) === nascita;
}

function esitoUp(runtime, cella) {
  return runtime.up(cella).then(
    (r) => ({ ok: r.ok === true, risposta: r }),
    (e) => ({ ok: false, perche: e && e.status != null ? `${e.status} ${e.fleetCode || '-'} ${e.message}` : String(e && e.message || e) }),
  );
}

// La TMUX_TMPDIR dell'ambiente non si fida. Il socket di default del runtime
// sta in <TMUX_TMPDIR>/tmux-<uid>/default: con TMUX_TMPDIR=/tmp e' la
// cartella del server VERO della flotta, e una rimozione ricorsiva in coda al
// test lo spegne. Null se il valore va bene, altrimenti il motivo del rifiuto.
// Un componente che sia un link basta a far puntare altrove una TMUX_TMPDIR:
// il confronto fra stringhe non lo vede, il percorso reale si'.
function componenteConLink(p) {
  let cur = path.sep;
  for (const parte of p.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, parte);
    let st;
    try { st = fs.lstatSync(cur); } catch (_) { return null; }
    if (st.isSymbolicLink()) return cur;
  }
  return null;
}

function rifiutoTmuxTmpdir(base, tmpdir = os.tmpdir()) {
  if (typeof base !== 'string' || !path.isAbsolute(base)) {
    return 'assente o non assoluta: serve la TMUX_TMPDIR privata del runner';
  }
  if (base !== path.resolve(base)) return 'non canonica (barra finale, . o ..)';
  if (base === '/tmp') return '/tmp: la base del socket del server della flotta';
  if (base === path.parse(base).root) return 'la radice del filesystem';
  if (base === tmpdir) return 'la radice di os.tmpdir()';
  const link = componenteConLink(base);
  if (link) return `un componente del percorso e' un link: ${link}`;
  let reale;
  try { reale = fs.realpathSync(base); }
  catch (e) {
    // Una base che non c'e' non si accetta: la crea chi la usa, prima di
    // dichiararla, e il mkdir della foglia la troverebbe.
    return e && e.code === 'ENOENT' ? `assente: ${base}` : `percorso non risolvibile: ${(e && e.code) || e}`;
  }
  if (reale === fs.realpathSync('/tmp')) {
    return '/tmp (dopo la risoluzione dei link): la base del socket del server della flotta';
  }
  if (reale === fs.realpathSync(tmpdir)) {
    return 'la radice di os.tmpdir() (dopo la risoluzione dei link)';
  }
  if (reale === path.parse(reale).root) return 'la radice del filesystem (dopo la risoluzione dei link)';
  return null;
}

// Nella cartella del socket tmux sta il solo socket, «default». Un nome
// diverso, o una voce che non e' un socket né un file, non e' atteso: la
// cartella non si toglie.
const NOME_SOCKET = 'default';
const voceAttesa = (st) => !!st && (st.isSocket() || st.isFile());

// L'identita' di una cartella (dev e inode), letta sull'handle aperto senza
// seguire i link: null se non si apre, se e' un link o se non e' una
// cartella.
function identitaCartella(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  } catch (_) { return null; }
  let st = null;
  try { st = fs.fstatSync(fd); } catch (_) { /* resta null */ }
  finally { try { fs.closeSync(fd); } catch (_) { /* gia' chiuso */ } }
  if (!st || !st.isDirectory()) return null;
  return { dev: st.dev, ino: st.ino };
}

// Il percorso e' ancora la cartella creata dal test? Si rilegge ogni volta:
// fra un controllo e quello dopo il percorso puo' essere diventato un altro.
function stessaCartella(dir, identita) {
  const ora = identitaCartella(dir);
  return !!ora && !!identita && ora.dev === identita.dev && ora.ino === identita.ino;
}

// Cosa fa la rimozione della cartella del socket: mai un rm ricorsivo. Si
// tolgono i soli nomi attesi, come voci (unlink non segue i link), e a vuota
// la cartella se ne va con rmdir. L'identita' della cartella si rilegge
// subito prima di ogni rimozione: se non e' piu' quella creata dal test, o
// se dentro c'e' qualcosa che non era atteso, ci si ferma con un errore e
// quel che resta non si toglie.
function togliCartellaSocket(dir, identita) {
  for (const nome of fs.readdirSync(dir)) {
    if (nome !== NOME_SOCKET || !voceAttesa(fs.lstatSync(path.join(dir, nome)))) {
      throw new Error(`nella cartella del socket c'e' «${nome}», che non e' atteso: niente tolto`);
    }
    if (!stessaCartella(dir, identita)) {
      throw new Error(`la cartella ${dir} non e' piu' quella creata dal test: niente tolto`);
    }
    fs.unlinkSync(path.join(dir, nome));
  }
  if (!stessaCartella(dir, identita)) {
    throw new Error(`la cartella ${dir} non e' piu' quella creata dal test: niente tolto`);
  }
  if (fs.readdirSync(dir).length !== 0) {
    throw new Error(`la cartella del socket ${dir} non e' vuota: non si toglie`);
  }
  fs.rmdirSync(dir);
}

// Rimozione della cartella del socket: SOLO quella che questo test ha creato.
// Rifiuta /tmp, la radice di os.tmpdir() e del filesystem, ogni percorso che
// non e' figlio diretto della base dichiarata, un link, un non-directory,
// ogni nome che non sia il socket e ogni voce che non sia un socket o un
// file, e una cartella che non ha piu' il dev e l'inode letti alla creazione.
// L'identita' si legge sull'handle aperto senza seguire i link, non sul
// percorso. Rifiutato significa false, con la rimozione mai chiamata.
function rimuoviCartellaSocket(dir, base, identita, togli = togliCartellaSocket) {
  if (!identita || typeof dir !== 'string' || typeof base !== 'string') return false;
  if (dir === '/tmp' || dir === os.tmpdir() || dir === path.parse(dir).root) return false;
  if (path.dirname(dir) !== base) return false;
  if (!stessaCartella(dir, identita)) return false;
  for (const nome of fs.readdirSync(dir)) {
    if (nome !== NOME_SOCKET) return false;
    if (!voceAttesa(fs.lstatSync(path.join(dir, nome)))) return false;
  }
  togli(dir, identita);
  return true;
}

// La base si toglie vuota e per ultima: solo se e' ancora la cartella
// creata dal test (stesso dev e stesso inode, letti subito prima, senza
// seguire i link) e solo con rmdir, che su una cartella non vuota fallisce.
function rimuoviBase(base, identita) {
  if (!identita || typeof base !== 'string') return false;
  if (base === '/tmp' || base === os.tmpdir() || base === path.parse(base).root) return false;
  if (!stessaCartella(base, identita)) return false;
  fs.rmdirSync(base);
  return true;
}

test('c0: la cartella del socket si toglie solo se l\'ha creata il test; /tmp, la radice di os.tmpdir() e ogni altra cartella sono rifiutate senza chiamare rm', (t) => {
  // --- Il valore di TMUX_TMPDIR: cosa va rifiutato, prima di ogni effetto.
  assert.equal(rifiutoTmuxTmpdir(undefined), 'assente o non assoluta: serve la TMUX_TMPDIR privata del runner');
  assert.equal(rifiutoTmuxTmpdir(''), 'assente o non assoluta: serve la TMUX_TMPDIR privata del runner');
  assert.equal(rifiutoTmuxTmpdir('tmp/relativa'), 'assente o non assoluta: serve la TMUX_TMPDIR privata del runner');
  assert.equal(rifiutoTmuxTmpdir('/tmp/'), 'non canonica (barra finale, . o ..)');
  assert.equal(rifiutoTmuxTmpdir('/tmp/./x'), 'non canonica (barra finale, . o ..)');
  assert.equal(rifiutoTmuxTmpdir('/tmp'), '/tmp: la base del socket del server della flotta');
  assert.equal(rifiutoTmuxTmpdir('/'), 'la radice del filesystem');
  // La radice di os.tmpdir(): il valore che il runner mette in TMPDIR.
  assert.equal(rifiutoTmuxTmpdir('/tmp/nc-abc/t1defg', '/tmp/nc-abc/t1defg'), 'la radice di os.tmpdir()');
  // Una base che non c'e' si rifiuta: la crea chi la usa.
  assert.equal(rifiutoTmuxTmpdir('/tmp/nc-abc/tmux/pid-123', '/tmp/nc-abc/t1defg'), 'assente: /tmp/nc-abc/tmux/pid-123');
  // Una base privata che c'e' va bene.
  const baseVera = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-abs-ok-'));
  t.after(() => { try { fs.rmdirSync(baseVera); } catch (_) { /* gia' tolta */ } });
  assert.equal(rifiutoTmuxTmpdir(baseVera), null);
  // Un link in coda o in un componente: la stringa resta assoluta e canonica,
  // il percorso reale no.
  const baseLink = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-abs-lnk-'));
  t.after(() => fs.rmSync(baseLink, { recursive: true, force: true }));
  const linkVersoTmp = path.join(baseLink, 'base');
  fs.symlinkSync('/tmp', linkVersoTmp);
  assert.match(String(rifiutoTmuxTmpdir(linkVersoTmp)), /link/, 'un link a /tmp non deve passare');
  const meta = path.join(baseLink, 'meta');
  fs.mkdirSync(meta, { mode: 0o700 });
  fs.symlinkSync(meta, path.join(meta, 'dentro'));
  assert.match(String(rifiutoTmuxTmpdir(path.join(meta, 'dentro'))), /link/, 'un componente link non deve passare');

  // --- La rimozione: rm e' finto, registra e FALLISCE se viene chiamato per
  // un percorso rifiutato. Nessuna cancellazione vera in questo test, salvo
  // la cartella che il test stesso ha creato (in coda).
  const chiamate = [];
  const rmFinto = (p) => { chiamate.push(p); throw new Error(`rm finto chiamato su ${p}`); };
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-abs-rm-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const identitaDi = (p) => { const s = fs.lstatSync(p); return { dev: s.dev, ino: s.ino }; };
  // La cartella del test, con l'identita' letta subito dopo la creazione.
  const dir = path.join(base, 'tmux-0');
  fs.mkdirSync(dir, { mode: 0o700 });
  const identita = identitaDi(dir);
  // Un'altra cartella, con la sua identita'; una nested (non figlia diretta
  // della base) e un link al posto della cartella: tutti con l'identita' VERA
  // del loro percorso, cosi' ogni rifiuto prova la sua clausola e non il
  // confronto dell'inode.
  const altra = path.join(base, 'tmux-1');
  fs.mkdirSync(altra, { mode: 0o700 });
  const nested = path.join(base, 'fuori', 'tmux-0');
  fs.mkdirSync(nested, { recursive: true, mode: 0o700 });
  const link = path.join(base, 'tmux-2');
  fs.symlinkSync(dir, link);
  const tmpdir = os.tmpdir();
  const rifiutati = [
    ['/tmp', '/', identitaDi('/tmp')],
    [tmpdir, path.dirname(tmpdir), identitaDi(tmpdir)],
    [path.parse(dir).root, path.parse(dir).root, identitaDi(path.parse(dir).root)],
    [base, base, identitaDi(base)],
    [nested, base, identitaDi(nested)],
    [altra, base, identita],
    [dir, base, identitaDi(altra)],
    [link, base, identitaDi(link)],
    [path.join(base, 'assente'), base, identita],
    [dir, base, null],
  ];
  for (const [d, b, i] of rifiutati) {
    assert.equal(rimuoviCartellaSocket(d, b, i, rmFinto), false, `rifiutato: ${d}`);
  }
  assert.deepEqual(chiamate, [], 'rm mai chiamato per un percorso rifiutato');
  for (const p of [dir, altra, nested]) assert.equal(fs.existsSync(p), true, `intatta: ${p}`);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);

  // La cartella giusta: rm riceve esattamente quel percorso, una volta sola.
  const viste = [];
  assert.equal(rimuoviCartellaSocket(dir, base, identita, (p) => viste.push(p)), true);
  assert.deepEqual(viste, [dir]);

  // Dentro la cartella ci stanno socket e file, mai directory: una directory
  // trovata ferma tutto prima di chiamare la rimozione.
  const conDir = path.join(base, 'tmux-3');
  fs.mkdirSync(conDir, { mode: 0o700 });
  fs.mkdirSync(path.join(conDir, 'dentro'), { mode: 0o700 });
  const visteDir = [];
  assert.equal(rimuoviCartellaSocket(conDir, base, identitaDi(conDir), (p) => visteDir.push(p)), false,
    'una directory dentro: rifiutata');
  assert.deepEqual(visteDir, [], 'la rimozione non e\' chiamata');
  assert.equal(fs.existsSync(path.join(conDir, 'dentro')), true);
  // Con dentro un file la rimozione vera toglie il file e la cartella, e
  // niente accanto.
  const conFile = path.join(base, 'tmux-4');
  fs.mkdirSync(conFile, { mode: 0o700 });
  fs.writeFileSync(path.join(conFile, 'default'), '');
  assert.equal(rimuoviCartellaSocket(conFile, base, identitaDi(conFile)), true);
  assert.equal(fs.existsSync(conFile), false);
  assert.equal(fs.existsSync(altra), true, 'la cartella accanto non si tocca');
  // Il percorso cambiato dopo la lettura dell'identita': un link al posto
  // della cartella, e l'apertura non lo segue.
  const scambiata = path.join(base, 'tmux-5');
  fs.mkdirSync(scambiata, { mode: 0o700 });
  const identitaScambiata = identitaDi(scambiata);
  fs.rmdirSync(scambiata);
  fs.symlinkSync(altra, scambiata);
  const visteLink = [];
  assert.equal(rimuoviCartellaSocket(scambiata, base, identitaScambiata, (p) => visteLink.push(p)), false,
    'un link al posto della cartella: rifiutato');
  assert.deepEqual(visteLink, []);
  assert.equal(fs.lstatSync(scambiata).isSymbolicLink(), true);
  assert.deepEqual(fs.readdirSync(altra), []);
  // Il caso che l'identita' da sola non vede: al posto della cartella un link
  // alla cartella STESSA, spostata accanto. Stesso dev e stesso inode: a
  // rifiutare e' l'apertura, che non segue i link. Senza, la rimozione
  // riceverebbe il percorso e toccherebbe dentro la cartella.
  const spostata = path.join(base, 'tmux-6');
  fs.renameSync(dir, spostata);
  fs.symlinkSync(spostata, dir);
  const visteStesso = [];
  assert.equal(rimuoviCartellaSocket(dir, base, identita, (p) => visteStesso.push(p)), false,
    'un link alla cartella stessa al posto della cartella: rifiutato');
  assert.deepEqual(visteStesso, [], 'la rimozione non e\' chiamata');
  assert.equal(fs.lstatSync(dir).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(spostata).isDirectory(), true);

  // Dentro solo il socket: un nome che non e' «default» viene rifiutato anche
  // se e' un file, e la cartella resta com'e'.
  const strano = path.join(base, 'tmux-7');
  fs.mkdirSync(strano, { mode: 0o700 });
  fs.writeFileSync(path.join(strano, 'spia'), '');
  const visteStrano = [];
  assert.equal(rimuoviCartellaSocket(strano, base, identitaDi(strano), (p) => visteStrano.push(p)), false,
    'un nome non atteso dentro: rifiutata');
  assert.deepEqual(visteStrano, []);
  assert.equal(fs.existsSync(path.join(strano, 'spia')), true);
  // Un link col nome del socket non e' il socket: rifiutata.
  const colLink = path.join(base, 'tmux-8');
  fs.mkdirSync(colLink, { mode: 0o700 });
  fs.symlinkSync(altra, path.join(colLink, 'default'));
  const visteColLink = [];
  assert.equal(rimuoviCartellaSocket(colLink, base, identitaDi(colLink), (p) => visteColLink.push(p)), false,
    'un link col nome del socket: rifiutata');
  assert.deepEqual(visteColLink, []);
  assert.equal(fs.lstatSync(path.join(colLink, 'default')).isSymbolicLink(), true);

  // L'identita' si rilegge subito prima di ogni rimozione, anche dentro la
  // rimozione vera: al posto della cartella un'ALTRA, con lo stesso nome e
  // un file «default» dentro. Ci si ferma e non si toglie niente.
  const vera = path.join(base, 'tmux-9');
  fs.mkdirSync(vera, { mode: 0o700 });
  fs.writeFileSync(path.join(vera, 'default'), '');
  const identitaVera = identitaDi(vera);
  const veraSpostata = path.join(base, 'tmux-10');
  fs.renameSync(vera, veraSpostata);
  fs.mkdirSync(vera, { mode: 0o700 });
  fs.writeFileSync(path.join(vera, 'default'), 'impostore');
  assert.equal(rimuoviCartellaSocket(vera, base, identitaVera, rmFinto), false,
    'un\'altra cartella al posto di quella creata: rifiutata');
  assert.throws(() => togliCartellaSocket(vera, identitaVera), /non e' piu' quella creata dal test/,
    'e la rimozione vera da sola si ferma lo stesso');
  assert.equal(fs.readFileSync(path.join(vera, 'default'), 'utf8'), 'impostore', 'dall\'impostore non si toglie niente');
  assert.equal(fs.readFileSync(path.join(veraSpostata, 'default'), 'utf8'), '', 'e nemmeno dalla vera');
  togliCartellaSocket(veraSpostata, identitaVera);
  assert.equal(fs.existsSync(veraSpostata), false, 'la vera, dovunque sia stata spostata, si toglie: e\' la sua identita\'');

  // La base: si toglie vuota, solo se e' ancora quella creata dal test.
  const baseProva = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-abs-base-'));
  const baseSpostata = `${baseProva}-spostata`;
  t.after(() => { for (const p of [baseProva, baseSpostata]) { try { fs.rmdirSync(p); } catch (_) { /* gia' tolta */ } } });
  const identitaBaseProva = identitaDi(baseProva);
  assert.equal(rimuoviBase('/tmp', identitaDi('/tmp')), false);
  assert.equal(rimuoviBase(baseProva, null), false, 'senza identita\' letta non si toglie niente');
  fs.renameSync(baseProva, baseSpostata);
  fs.mkdirSync(baseProva);
  assert.equal(rimuoviBase(baseProva, identitaBaseProva), false, 'un\'altra cartella al posto della base: resta');
  assert.equal(fs.lstatSync(baseProva).isDirectory(), true);
  assert.equal(rimuoviBase(baseSpostata, identitaBaseProva), true, 'la base vera si toglie');
  assert.equal(fs.existsSync(baseSpostata), false);
});

test('c0b: un segnale va solo a un processo con il pid e la nascita letti insieme; senza nascita un pid vivo non basta', () => {
  const vivi = new Set([4242, 4343]);
  const vivo = (pid) => { if (!vivi.has(pid)) throw new Error('ESRCH'); };
  const nascite = new Map([[4242, 12.5], [4343, 77]]);
  const leggi = (pid) => (nascite.has(pid) ? nascite.get(pid) : null);
  assert.equal(ancoraLui(4242, 12.5, leggi, vivo), true, 'stesso pid, stessa nascita: e\' ancora lui');
  assert.equal(ancoraLui(4242, null, leggi, vivo), false,
    'nascita non letta: nessun segnale, anche se il pid e\' vivo');
  assert.equal(ancoraLui(4242, NaN, leggi, vivo), false, 'nascita non numerica: nessun segnale');
  assert.equal(ancoraLui(5252, 12.5, leggi, vivo), false, 'pid non piu\' vivo');
  assert.equal(ancoraLui(null, 12.5, leggi, vivo), false, 'pid non letto');
  assert.equal(ancoraLui(0, 12.5, leggi, vivo), false, 'pid zero');
  // Il numero e' passato a un altro processo: stesso pid, altra nascita.
  nascite.set(4242, 99);
  assert.equal(ancoraLui(4242, 12.5, leggi, vivo), false, 'pid riusato: non e\' piu\' lui');
  // Sparito fra il controllo che e' vivo e la lettura della nascita.
  assert.equal(ancoraLui(4343, 77, () => null, vivo), false, 'nascita non piu\' leggibile: nessun segnale');
  assert.equal(ancoraLui(4343, 77, leggi, vivo), true);
});

test('c: server tmux vivo e vuoto — l\'up col record vecchio riconcilia e lancia, il down senza record dichiara gia\' fermo, la sessione viva resta duplicato', async (t) => {
  const probe = sh(TMUX, ['-V']);
  if (probe.status !== 0) { t.skip('tmux di sistema non disponibile'); return; }

  // Il socket di default del runtime sta in <TMUX_TMPDIR>/tmux-<uid>/default.
  // La base e' di questo test: la crea qui, sotto la TMPDIR privata del
  // processo, e la mette lei stessa in TMUX_TMPDIR per la sola durata del
  // test, cosi' il runtime sotto prova risolve lo stesso socket di default.
  // Il valore che l'ambiente aveva non si usa: fuori dal runner potrebbe
  // essere la cartella del server vero. Il filtro vale anche per lei.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-abs-tmx-'));
  // L'identita' della base, letta subito dopo la creazione: e' quella che
  // deve avere ancora, subito prima di essere tolta.
  const identitaBase = identitaCartella(base);
  const rifiutoBase = rifiutoTmuxTmpdir(base);
  assert.equal(rifiutoBase, null, `base del socket rifiutata (${rifiutoBase}): nessuna cartella creata né rimossa`);
  const tmuxTmpdirPrima = process.env.TMUX_TMPDIR;
  process.env.TMUX_TMPDIR = base;
  const uidDir = `tmux-${typeof process.getuid === 'function' ? process.getuid() : 0}`;
  const socketDir = path.join(base, uidDir);
  // La cartella del socket nasce qui, in una base appena creata: una che ci
  // fosse gia' non sarebbe di questo test e non si adotta.
  assert.equal(fs.existsSync(socketDir), false,
    `cartella del socket gia' esistente: non si adotta e non si tocca (${socketDir})`);
  fs.mkdirSync(socketDir, { mode: 0o700 });
  const stSocketDir = fs.lstatSync(socketDir);
  const identitaSocketDir = { dev: stSocketDir.dev, ino: stSocketDir.ino };
  const socket = path.join(socketDir, 'default');
  const tmuxEnv = () => ({ ...process.env, TMUX: '', TMUX_PANE: '' });
  const pidServer = () => Number(String(sh(TMUX, ['-S', socket, 'display-message', '-p', '#{pid}'], tmuxEnv()).stdout || '').trim());
  let runtimeA = null;
  let broker = null;
  let home = null;
  // L'identita' del server di test, letta all'avvio e non piu' cambiata: il
  // pid e la nascita, l'uno senza l'altra non bastano (vedi ancoraLui).
  let serverPid = null;
  let nascitaAllAvvio = null;

  // IL CLEANUP, REGISTRATO QUI: base e cartella del socket esistono, e da
  // qui in poi qualunque asserzione rossa non li lascia sul disco e non
  // lascia vivo il server. Prima si toglie tutto, poi si dicono i problemi:
  // un'asserzione in mezzo non puo' interrompere le rimozioni.
  t.after(async () => {
    const problemi = [];
    try { if (runtimeA) runtimeA.shutdown(); } catch (_) { /* best-effort */ }
    try { if (broker) await broker.close(); } catch (_) { /* best-effort */ }
    // Chiusura DAVVERO (kill-server non e' affidabile): SIGTERM, attesa,
    // SIGKILL, e solo mentre il pid e' ancora quello dell'avvio. Il server
    // va chiuso per primo: con il socket gia' tolto non lo troverebbe piu'
    // nessuna sonda.
    const pidLetto = Number.isInteger(serverPid) && serverPid > 0;
    // Con un pid letto ma senza la nascita letta all'avvio l'identita' non
    // e' stabile: a quel pid non va nessun segnale, perche' il numero
    // potrebbe essere passato a un altro processo. Il server resta vivo
    // dov'e', col socket al suo posto, e il test fallisce dicendo dove
    // trovarlo: base e cartella non si tolgono, se no non lo raggiunge
    // piu' nessuno.
    const senzaIdentita = pidLetto && !Number.isFinite(nascitaAllAvvio);
    let serverFermo = true;
    let socketTolta = true;
    let baseTolta = true;
    if (senzaIdentita) {
      problemi.push(`server tmux di test lasciato vivo: pid ${serverPid}, socket ${socket}. `
        + 'La nascita del processo non e\' stata letta all\'avvio: senza pid e nascita letti '
        + 'insieme non si manda nessun segnale. Per chiuderlo: tmux -S ' + socket
        + ` kill-server; poi si possono togliere ${socketDir} e ${base}.`);
    } else {
      // Chiusura DAVVERO (kill-server non e' affidabile): SIGTERM, attesa,
      // SIGKILL, e solo mentre il processo con quel pid e' ancora quello
      // dell'avvio. Il server va chiuso per primo: con il socket gia' tolto
      // non lo troverebbe piu' nessuna sonda.
      if (pidLetto && ancoraLui(serverPid, nascitaAllAvvio)) {
        try { process.kill(serverPid, 'SIGTERM'); } catch (_) { /* gia' uscito */ }
        const fine = Date.now() + 5000;
        while (Date.now() < fine && ancoraLui(serverPid, nascitaAllAvvio)) spawnSync('sleep', ['0.05']);
        if (ancoraLui(serverPid, nascitaAllAvvio)) {
          try { process.kill(serverPid, 'SIGKILL'); } catch (_) { /* gia' uscito */ }
        }
      }
      if (pidLetto) {
        try { verificaUscitaServer(spawnSync, serverPid, { etichetta: 'server tmux di test' }); }
        catch (e) { problemi.push(`server tmux di test: ${e && e.message}`); }
      } else {
        // Senza un pid letto resta il kill-server sul NOSTRO socket.
        sh(TMUX, ['-S', socket, 'kill-server'], tmuxEnv(), 3000);
      }
      // La sonda si fa con il socket ancora al suo posto.
      const sonda = sh(TMUX, ['-S', socket, 'display-message', '-p', '#{pid}'], tmuxEnv(), 3000);
      serverFermo = sonda.status !== 0;
      // La cartella del socket: solo se e' rimasta quella creata qui, e la
      // sua identita' si rilegge subito prima di ogni rimozione. La base si
      // toglie vuota, per ultima, e solo se e' ancora quella creata qui.
      try { socketTolta = rimuoviCartellaSocket(socketDir, base, identitaSocketDir); }
      catch (e) { problemi.push(`rimozione della cartella del socket: ${e && e.message}`); }
      try { if (home) fs.rmSync(home, { recursive: true, force: true }); } catch (_) { /* best-effort */ }
      try { baseTolta = rimuoviBase(base, identitaBase); }
      catch (e) { problemi.push(`rimozione della base: ${e && e.message}`); }
    }
    if (process.env.TMUX_TMPDIR === base) {
      if (tmuxTmpdirPrima === undefined) delete process.env.TMUX_TMPDIR;
      else process.env.TMUX_TMPDIR = tmuxTmpdirPrima;
    }
    // Ora le asserzioni.
    assert.deepEqual(problemi, []);
    assert.equal(serverFermo, true, 'dopo la chiusura nessun server deve rispondere sul socket di test');
    assert.equal(socketTolta, true, 'la cartella del socket creata dal test va rimossa, e solo quella');
    assert.equal(baseTolta, true, 'la base creata dal test va rimossa, vuota, e solo quella');
  });

  assert.equal(sharedTmuxSocketPath(), socket, 'il socket di default del runtime deve essere quello di test');

  // Il server DI TEST: -f /dev/null (nessuna config dell'operatore, nessun
  // alias), exit-empty off, NESSUNA sessione: il mondo che il demone crea da
  // se dopo un riavvio vero del nodo. Il pid si legge SUBITO, prima di ogni
  // asserzione: e' quello che il cleanup usa fino alla fine.
  const avvio = sh(TMUX, ['-f', '/dev/null', '-S', socket,
    'start-server', ';', 'set-option', '-s', 'exit-empty', 'off'], tmuxEnv());
  serverPid = pidServer();
  if (Number.isInteger(serverPid) && serverPid > 0) nascitaAllAvvio = leggiStarttimeProc(serverPid);
  assert.equal(avvio.status, 0, `avvio del server di test fallito: ${avvio.stderr}`);
  // Il pid da solo non e' un'identita': senza la nascita letta qui, insieme
  // a lui, il cleanup non mandera' segnali e il server restera' vivo.
  assert.ok(!Number.isInteger(serverPid) || serverPid <= 0 || Number.isFinite(nascitaAllAvvio),
    `nascita del server di test non letta (pid ${serverPid}): senza pid e nascita letti insieme `
    + 'nessun segnale verra\' inviato e il server restera\' vivo');

  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-abs-e2e-'));
  fs.mkdirSync(path.join(home, 'cwd'));
  const filesRoot = path.join(home, 'NexusFiles');
  fs.mkdirSync(filesRoot);
  fs.mkdirSync(path.join(home, '.nexuscrew', 'run'), { recursive: true, mode: 0o700 });
  const defsPath = path.join(home, 'defs.json');
  const defs = {
    engines: [{ id: 'e', command: '/bin/cat', args: [] }],
    cells: [{ id: CELLA_E2E, engine: 'e', tmuxSession: NOME_E2E, cwd: path.join(home, 'cwd') }],
  };
  broker = createLaunchBroker({ home });
  const apri = () => createBuiltinRuntime({
    cfg: { activityHooks: false, launchReadyMs: 0, filesRoot, log: () => {}, vlLaunchCooldownMs: 0 },
    home, defsPath, tmuxBin: TMUX, readonly: () => false,
    launchBroker: {
      issue: async (payload) => broker.issue(payload),
      revoke: async (nonce) => broker.revoke(nonce),
    },
    boot: defs,
  });
  runtimeA = apri();

  const hasSessionEsterno = () => sh(TMUX, ['has-session', '-t', `=${NOME_E2E}`], tmuxEnv()).status === 0;
  const elenco = () => sh(TMUX, ['list-sessions'], tmuxEnv());

  // La fotografia del caso (b) della misura: server vivo, ZERO sessioni.
  const fotoElenco = elenco();
  assert.equal(fotoElenco.status, 0, 'list-sessions su server vivo vuoto esce 0');
  assert.equal(String(fotoElenco.stdout || ''), '', '...con stdout vuoto');
  assert.equal(String(fotoElenco.stderr || ''), '', '...e stderr vuoto');
  const primoHas = sh(TMUX, ['has-session', '-t', `=${NOME_E2E}`], tmuxEnv());
  assert.equal(primoHas.status, 1);
  assert.equal(String(primoHas.stderr || '').replace(/\r\n?/g, '\n').replace(/\n+$/, ''), 'no current target',
    'lo stderr del has-session sul server vuoto deve essere esattamente «no current target»');
  assert.ok(Number.isInteger(serverPid) && serverPid > 0, 'PID del server di test letto');

  // I «morti» del record vecchio: supervisore e server del lancio
  // precedente, con nascita letta PRIMA dell'uscita.
  const supMorto1 = await figlioMorto(t);
  const srvMorto1 = await figlioMorto(t);
  await attendiMorto(supMorto1.pid);
  await attendiMorto(srvMorto1.pid);

  const LID1 = crypto.randomBytes(8).toString('hex');
  const registraV1 = (launchId, sup, srv) => assert.equal(launchTarget.registra(filesRoot, NOME_E2E, {
    launchId, sessionId: '$3', paneId: '%5', tmuxSocket: socket,
    serverPid: srv.pid, panePid: sup.pid, paneStarttime: sup.nascita, family: 'other',
  }), true, 'semina del record v1 fallita');

  // (1) Riavvio simulato: server VUOTO + record del lancio vecchio con
  // server e supervisore morti. L'up deve RICONCILIARE e lanciare, non
  // rifiutare con SESSION_DUPLICATE.
  registraV1(LID1, supMorto1, srvMorto1);
  const up1 = await esitoUp(runtimeA, CELLA_E2E);
  assert.equal(up1.ok, true, `l'up dopo il riavvio simulato deve riuscire: ${up1.perche}`);
  assert.equal(hasSessionEsterno(), true, 'la sessione della cella deve essere viva dopo l\'up');
  const dopo1 = launchTarget.leggi(filesRoot, NOME_E2E);
  assert.equal(dopo1.stato, 'presente');
  assert.notEqual(dopo1.record.launchId, LID1, 'il record presente deve essere del lancio nuovo');
  assert.ok(fs.existsSync(launchTarget.percorsoQuarantena(filesRoot, NOME_E2E, LID1)),
    'il record del lancio vecchio deve essere in quarantena');

  // (2) Down regolare col canale posseduto: chiude la sessione, il record
  // va via e il server RESTA (exit-empty off, zero sessioni di nuovo).
  const down1 = await runtimeA.down(CELLA_E2E);
  assert.equal(down1.ok, true, `down riuscito: ${JSON.stringify(down1)}`);
  assert.equal(hasSessionEsterno(), false);
  assert.equal(launchTarget.leggi(filesRoot, NOME_E2E).stato, 'assente');
  assert.equal(pidServer(), serverPid, 'il server deve restare vivo dopo il down');
  const elenco2 = elenco();
  assert.equal(elenco2.status, 0);
  assert.equal(String(elenco2.stdout || ''), '', 'dopo il down il server e\' di nuovo vuoto');

  // (3) Down SENZA record sul server vuoto: gia' fermo, non 409.
  const down2 = await esitoDown(runtimeA, CELLA_E2E);
  assert.equal(down2.ok, true, `il down senza record sul server vuoto deve dichiarare gia' fermo: ${down2.perche}`);
  assert.equal(down2.risposta.outcome, 'alreadyAbsent');

  // (4) Un up senza record su server vuoto lancia normalmente.
  const up2 = await esitoUp(runtimeA, CELLA_E2E);
  assert.equal(up2.ok, true, `l\'up senza record deve lanciare: ${up2.perche}`);
  assert.equal(hasSessionEsterno(), true);

  // (5) La sessione omonima VIVA resta un DUPLICATO: record del lancio
  // vecchio seminato sopra la sessione viva, e un runtime NUOVO (il demone
  // dopo il riavvio, senza canali in-process): la presenza provata dalla
  // lettura blocca, non riconcilia.
  const supMorto2 = await figlioMorto(t);
  const srvMorto2 = await figlioMorto(t);
  await attendiMorto(supMorto2.pid);
  await attendiMorto(srvMorto2.pid);
  const LID2 = crypto.randomBytes(8).toString('hex');
  registraV1(LID2, supMorto2, srvMorto2);
  const runtimeB = apri();
  t.after(() => { try { runtimeB.shutdown(); } catch (_) { /* best-effort */ } });
  await assert.rejects(() => runtimeB.up(CELLA_E2E), (e) => e.status === 409
    && e.fleetCode === 'SESSION_DUPLICATE'
    && /SESSION_PRESENT/.test(e.message), 'la sessione presente resta un duplicato');
  assert.equal(hasSessionEsterno(), true, 'nessuna sessione in piu\' dopo il rifiuto');
  assert.equal(elenco().stdout.trim().split('\n').filter(Boolean).length, 1,
    'solo la sessione della cella resta sul server');

  // (6) Il ramo ALIVE del valutatore: il record porta il PID e la nascita
  // del server DI TEST (vivo, stesso socket) e un supervisore morto. La
  // lettura combinata display-message ; has-session stampa il pid del
  // server e poi «no current target»: assenza provata, riconcilia e lancia.
  sh(TMUX, ['kill-session', '-t', `=${NOME_E2E}`], tmuxEnv());
  await attendi(() => !hasSessionEsterno());
  launchTarget.rimuovi(filesRoot, NOME_E2E);
  const nascitaServer = leggiStarttimeProc(serverPid);
  assert.ok(Number.isFinite(nascitaServer), 'nascita del server di test letta');
  const supMorto3 = await figlioMorto(t);
  await attendiMorto(supMorto3.pid);
  const LID3 = crypto.randomBytes(8).toString('hex');
  const prep = launchTarget.registraPrepared(filesRoot, NOME_E2E, {
    launchId: LID3, family: 'other', cellId: CELLA_E2E, ownerInstanceId: null,
    tmuxSocket: socket, bootId: null, pidNs: null, daemonInc: 'inc-0',
  });
  assert.equal(prep.ok, true, JSON.stringify(prep));
  for (const [da, a, campi] of [
    ['prepared', 'creating', {}],
    ['creating', 'created', { sessionId: '$3', windowId: '@9', paneId: '%5', serverPid, serverStarttime: nascitaServer }],
    ['created', 'attested', { panePid: supMorto3.pid, paneStarttime: supMorto3.nascita }],
  ]) {
    const av = launchTarget.avanza(filesRoot, NOME_E2E, { launchId: LID3, da, a, campi });
    assert.equal(av.ok, true, JSON.stringify(av));
  }
  const up3 = await esitoUp(runtimeA, CELLA_E2E);
  assert.equal(up3.ok, true, `l'up col record del server vivo e vuoto deve riconciliare e lanciare: ${up3.perche}`);
  assert.equal(hasSessionEsterno(), true);

  // Chiusura pulita del lancio dell'ultimo up, prima del teardown.
  const down3 = await runtimeA.down(CELLA_E2E);
  assert.equal(down3.ok, true, `down finale: ${JSON.stringify(down3)}`);
  assert.equal(hasSessionEsterno(), false);
});

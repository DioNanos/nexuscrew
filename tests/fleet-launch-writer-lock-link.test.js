'use strict';
// Il gemello CON IL LINK VERO dei test sull'fsync ESTERNO della cartella del
// lock di scrittore (i T8/T9 di fleet-launch-writer-lock-nolink.test.js).
// Dove link(2) funziona, pubblicaEsclusivo non fsynca la cartella: l'UNICO
// fsync della cartella in tutta acquisisci e' quello che resta FUORI, dopo la
// pubblicazione riuscita (acquisizione iniziale e takeover del mutex). Se
// quello fallisce, il file pubblicato e' completo, con il NOSTRO pid e token,
// ma nessun possessore e' registrato: senza pulizia resta per sempre e il
// processo STESSO viene poi respinto come 'altro-scrittore' fino al riavvio.
// Il difetto e' piu' vecchio del ripiego senza link: qui si prova per strada.
//
// Stessa iniezione della probe: fd tracciati per percorso, EIO sull'fsync
// numero N della cartella (qui sempre 1). Tutto il resto del fs resta vero.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const lock = require('../lib/fleet/launch-writer-lock.js');
const { leggiStarttimeProc } = require('../lib/fleet/definitions.js');

// --- mondo di prova --------------------------------------------------------

function radiceNuova() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nc-lock-link-'));
}

function fileLock(root) {
  return path.join(root, 'launch-targets', lock.NOME);
}

function leggiFileLock(root) {
  const grezzo = fs.readFileSync(fileLock(root), 'utf8');
  return { grezzo, dato: JSON.parse(grezzo), st: fs.statSync(fileLock(root)) };
}

function figlioVivo(t) {
  const f = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000000);'], { detached: true, stdio: 'ignore' });
  f.unref();
  t.after(() => { try { process.kill(f.pid, 'SIGKILL'); } catch (_) { /* gia' uscito */ } });
  return f;
}

// Ferma per PID esatto e ATTENDE la scomparsa senza bloccare l'event loop.
async function morto(pid) {
  process.kill(pid, 'SIGKILL');
  const fine = Date.now() + 5000;
  while (Date.now() < fine) {
    try { process.kill(pid, 0); } catch (_) { return; }
    await new Promise((r) => setTimeout(r, 20));
  }
}

// Scrive a mano il lock di un ALTRO processo, nei byte e nel modo che leggi()
// accetta (JSON completo, 0600).
function scriviLockDi(root, dato) {
  const dir = path.join(root, 'launch-targets');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, lock.NOME);
  fs.writeFileSync(file, `${JSON.stringify(dato)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

// Lock di un processo DAVVERO morto: spawn, nascita letta mentre e' vivo,
// poi attesa della scomparsa (serve al percorso di takeover).
async function datoDiUnMorto(t) {
  const f = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000000);'], { detached: true, stdio: 'ignore' });
  f.unref();
  const nascita = leggiStarttimeProc(f.pid);
  await morto(f.pid);
  return { v: 1, pid: f.pid, starttime: nascita, token: 'defunto' };
}

// --- seam -------------------------------------------------------------------

const openSyncVero = fs.openSync;
const fsyncSyncVero = fs.fsyncSync;
const writeFileSyncVero = fs.writeFileSync;

// EIO sull'fsync numero `numero` della cartella dei lanci: con il link vero
// e' sempre il primo, quello esterno dopo la pubblicazione riuscita.
// `primaDelGuasto` consente di far subentrare un altro scrittore nel punto
// esatto del guasto (T9).
function guastoSulFsyncDirNumero(t, root, numero, primaDelGuasto) {
  const dir = path.join(root, 'launch-targets');
  const fdAPercorso = new Map();
  let visti = 0;
  fs.openSync = function (p, ...a) {
    const fd = openSyncVero.call(fs, p, ...a);
    fdAPercorso.set(fd, String(p));
    return fd;
  };
  fs.fsyncSync = function (fd) {
    if (fdAPercorso.get(fd) === dir && (visti += 1) === numero) {
      if (primaDelGuasto) primaDelGuasto();
      const e = new Error(`seam: EIO sull'fsync esterno della cartella (n ${numero})`);
      e.code = 'EIO';
      throw e;
    }
    return fsyncSyncVero.call(fs, fd);
  };
  t.after(() => {
    fs.openSync = openSyncVero;
    fs.fsyncSync = fsyncSyncVero;
  });
}

// Nel punto del guasto un ALTRO scrittore prende il nome dest: dest passa a un
// file suo, con un token suo.
function scambiaDestConAltro(dest, datoAltro) {
  return () => {
    fs.unlinkSync(dest);
    writeFileSyncVero.call(fs, dest, `${JSON.stringify(datoAltro)}\n`, { mode: 0o600 });
    fs.chmodSync(dest, 0o600);
  };
}

// --- T8: dopo il guasto non resta lock nostro, e lo STESSO processo riprova -

test('T8 link acquisizione: EIO sull\'unico fsync della cartella, nessun lock nostro resta e lo STESSO processo riprova pulito', (t) => {
  const root = radiceNuova();
  guastoSulFsyncDirNumero(t, root, 1);
  const r1 = lock.acquisisci(root);
  assert.notEqual(r1.ok, true, 'il rifiuto al guasto resta sicuro');
  assert.equal(r1.codice, 'scrittura', JSON.stringify(r1));
  assert.equal(fs.existsSync(fileLock(root)), false, 'il lock pubblicato ma non registrato non deve restare a terra');
  assert.deepEqual(fs.readdirSync(path.join(root, 'launch-targets')), [], 'la cartella torna vuota, senza temporanei');
  // il guasto e' passato: lo STESSO processo deve poter ripartire, non trovarsi
  // davanti il proprio lock come 'altro-scrittore'
  const r2 = lock.acquisisci(root);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  const { dato } = leggiFileLock(root);
  assert.equal(dato.token, r2.token);
  assert.equal(dato.pid, process.pid);
  assert.deepEqual(fs.readdirSync(path.join(root, 'launch-targets')), [lock.NOME]);
  assert.equal(lock.rilascia(root, r2.token), true);
});

test('T8 link takeover: EIO sull\'unico fsync della cartella, nessun lock nostro resta e lo STESSO processo riprova pulito', async (t) => {
  const root = radiceNuova();
  scriviLockDi(root, await datoDiUnMorto(t));
  guastoSulFsyncDirNumero(t, root, 1);
  const r1 = lock.acquisisci(root);
  assert.notEqual(r1.ok, true, 'il rifiuto al guasto resta sicuro');
  assert.equal(r1.codice, 'scrittura', JSON.stringify(r1));
  assert.equal(fs.existsSync(fileLock(root)), false, 'il lock pubblicato ma non registrato non deve restare a terra');
  assert.deepEqual(fs.readdirSync(path.join(root, 'launch-targets')), [], 'neanche il mutex di takeover deve restare');
  const r2 = lock.acquisisci(root);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  const { dato } = leggiFileLock(root);
  assert.equal(dato.token, r2.token);
  assert.equal(dato.pid, process.pid);
  assert.deepEqual(fs.readdirSync(path.join(root, 'launch-targets')), [lock.NOME]);
  assert.equal(lock.rilascia(root, r2.token), true);
});

// --- T9: il lock di un ALTRO, con token diverso, non viene mai toccato ------

test('T9 link acquisizione: un lock altrui con token diverso non viene mai toccato', (t) => {
  const root = radiceNuova();
  const vivo = figlioVivo(t);
  const altrui = { v: 1, pid: vivo.pid, starttime: leggiStarttimeProc(vivo.pid), token: 'altrui' };
  guastoSulFsyncDirNumero(t, root, 1, scambiaDestConAltro(fileLock(root), altrui));
  const r1 = lock.acquisisci(root);
  assert.notEqual(r1.ok, true);
  assert.equal(r1.codice, 'scrittura', JSON.stringify(r1));
  // il lock dell'altro e' ancora li', intatto: stessi byte, modo 0600
  const { grezzo, st } = leggiFileLock(root);
  assert.deepEqual(JSON.parse(grezzo), altrui, 'il contenuto dell\'altro non va toccato');
  assert.equal(st.mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.join(root, 'launch-targets')), [lock.NOME]);
  // e un nuovo tentativo rifiuta SU DI LUI, senza levarlo di mezzo
  const r2 = lock.acquisisci(root);
  assert.equal(r2.ok, false, 'mai ok mentre un altro vivo tiene il lock');
  assert.equal(r2.codice, 'altro-scrittore', JSON.stringify(r2));
  assert.equal(r2.pid, vivo.pid);
  assert.deepEqual(JSON.parse(fs.readFileSync(fileLock(root), 'utf8')), altrui);
});

test('T9 link takeover: un lock altrui con token diverso non viene mai toccato', async (t) => {
  const root = radiceNuova();
  scriviLockDi(root, await datoDiUnMorto(t));
  const vivo = figlioVivo(t);
  const altrui = { v: 1, pid: vivo.pid, starttime: leggiStarttimeProc(vivo.pid), token: 'altrui' };
  guastoSulFsyncDirNumero(t, root, 1, scambiaDestConAltro(fileLock(root), altrui));
  const r1 = lock.acquisisci(root);
  assert.notEqual(r1.ok, true);
  assert.equal(r1.codice, 'scrittura', JSON.stringify(r1));
  // il lock dell'altro e' ancora li', intatto, e il mutex non resta in giro
  const { grezzo, st } = leggiFileLock(root);
  assert.deepEqual(JSON.parse(grezzo), altrui, 'il contenuto dell\'altro non va toccato');
  assert.equal(st.mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.join(root, 'launch-targets')), [lock.NOME]);
  const r2 = lock.acquisisci(root);
  assert.equal(r2.ok, false, 'mai ok mentre un altro vivo tiene il lock');
  assert.equal(r2.codice, 'altro-scrittore', JSON.stringify(r2));
  assert.equal(r2.pid, vivo.pid);
  assert.deepEqual(JSON.parse(fs.readFileSync(fileLock(root), 'utf8')), altrui);
});


// --- il 409 del takeover porta il pid del proprietario leggibile -------

test('link takeover occupato: il rifiuto porta il pid del proprietario vivo e omette un pid non positivo', async (t) => {
  const root = radiceNuova();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  scriviLockDi(root, await datoDiUnMorto(t));

  const vivo = figlioVivo(t);
  const dir = path.join(root, 'launch-targets');
  const mutex = path.join(dir, lock.NOME_MUTEX);
  fs.writeFileSync(mutex, `${JSON.stringify({ v: 1, pid: vivo.pid, starttime: leggiStarttimeProc(vivo.pid), token: 'takeover-vivo' })}\n`, { mode: 0o600 });
  fs.chmodSync(mutex, 0o600);
  const conPid = lock.acquisisci(root);
  assert.equal(conPid.ok, false);
  assert.deepEqual(conPid, { ok: false, codice: 'takeover', pid: vivo.pid });

  fs.rmSync(root, { recursive: true, force: true });
  scriviLockDi(root, await datoDiUnMorto(t));
  fs.writeFileSync(mutex, `${JSON.stringify({ v: 1, pid: -9, starttime: 1, token: 'takeover-invalido' })}\n`, { mode: 0o600 });
  fs.chmodSync(mutex, 0o600);
  const senzaPid = lock.acquisisci(root);
  assert.equal(senzaPid.ok, false);
  assert.deepEqual(senzaPid, { ok: false, codice: 'takeover' });
});

// --- Identita' additiva (bootId + identity v1) e matrice di takeover --------

const BOOT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BOOT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

test('writer lock: PID vivo + bootId diverso -> takeover riesce e scrive bootId/identity v1', (t) => {
  const root = radiceNuova();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vivo = figlioVivo(t);
  const nascitaVivo = leggiStarttimeProc(vivo.pid);
  scriviLockDi(root, {
    v: 1,
    pid: vivo.pid,
    starttime: nascitaVivo,
    token: 'vecchio-boot',
    bootId: BOOT_A,
    identity: { v: 1, platform: process.platform, unit: 'ticks', starttime: nascitaVivo, bootId: BOOT_A },
  });

  const r = lock.acquisisci(root, { bootIdImpl: () => BOOT_B });
  assert.equal(r.ok, true, JSON.stringify(r));
  const { dato } = leggiFileLock(root);
  assert.equal(dato.pid, process.pid);
  assert.equal(dato.token, r.token);
  assert.equal(dato.bootId, BOOT_B);
  assert.deepEqual(dato.identity, {
    v: 1,
    platform: process.platform,
    unit: 'ticks',
    starttime: leggiStarttimeProc(process.pid),
    bootId: BOOT_B,
  });
  assert.deepEqual(fs.readdirSync(path.join(root, 'launch-targets')), [lock.NOME]);
  assert.equal(lock.rilascia(root, r.token), true);
});

test('writer lock: PID vivo + stesso boot + nascita diversa -> takeover riesce', (t) => {
  const root = radiceNuova();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vivo = figlioVivo(t);
  const nascitaVivo = leggiStarttimeProc(vivo.pid);
  const nascitaVecchia = nascitaVivo === 1 ? 2 : 1;
  scriviLockDi(root, {
    v: 1,
    pid: vivo.pid,
    starttime: nascitaVecchia,
    token: 'pid-riusato',
    bootId: BOOT_A,
    identity: { v: 1, platform: process.platform, unit: 'ticks', starttime: nascitaVecchia, bootId: BOOT_A },
  });

  const r = lock.acquisisci(root, { bootIdImpl: () => BOOT_A });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(leggiFileLock(root).dato.token, r.token);
  assert.equal(lock.rilascia(root, r.token), true);
});

test('writer lock: PID vivo + stesso boot + stessa nascita -> altro-scrittore con pid', (t) => {
  const root = radiceNuova();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vivo = figlioVivo(t);
  const nascitaVivo = leggiStarttimeProc(vivo.pid);
  const altrui = {
    v: 1,
    pid: vivo.pid,
    starttime: nascitaVivo,
    token: 'stesso-owner',
    bootId: BOOT_A,
    identity: { v: 1, platform: process.platform, unit: 'ticks', starttime: nascitaVivo, bootId: BOOT_A },
  };
  scriviLockDi(root, altrui);

  const r = lock.acquisisci(root, { bootIdImpl: () => BOOT_A });
  assert.deepEqual(r, { ok: false, codice: 'altro-scrittore', pid: vivo.pid });
  assert.deepEqual(leggiFileLock(root).dato, altrui);
});

test('writer lock: compatibilita\' legacy 0.9.84 (senza bootId ne\' identity, starttime null) + PID vivo -> altro-scrittore', (t) => {
  const root = radiceNuova();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vivo = figlioVivo(t);
  const legacyNull = { v: 1, pid: vivo.pid, starttime: null, token: 'legacy-null' };
  scriviLockDi(root, legacyNull);

  const r = lock.acquisisci(root, { bootIdImpl: () => BOOT_B });
  assert.deepEqual(r, { ok: false, codice: 'altro-scrittore', pid: vivo.pid });
  assert.deepEqual(leggiFileLock(root).dato, legacyNull);
});

test('writer lock: boot corrente null -> nessuna decisione per boot (fail-closed su PID vivo)', (t) => {
  const root = radiceNuova();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vivo = figlioVivo(t);
  const nascitaVivo = leggiStarttimeProc(vivo.pid);
  scriviLockDi(root, {
    v: 1,
    pid: vivo.pid,
    starttime: nascitaVivo,
    token: 'con-boot',
    bootId: BOOT_A,
    identity: { v: 1, platform: process.platform, unit: 'ticks', starttime: nascitaVivo, bootId: BOOT_A },
  });

  const r = lock.acquisisci(root, { bootIdImpl: () => null });
  assert.deepEqual(r, { ok: false, codice: 'altro-scrittore', pid: vivo.pid });
  assert.equal(leggiFileLock(root).dato.token, 'con-boot');
});

test('writer lock: leggi() valida bootId/identity, campi malformati = assenti e mai morte', (t) => {
  const root = radiceNuova();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vivo = figlioVivo(t);
  scriviLockDi(root, {
    v: 1,
    pid: vivo.pid,
    starttime: null,
    token: 'malformato',
    bootId: 'NOT-A-VALID-UUID',
    identity: { v: 2, platform: 'linux', unit: 'ticks', starttime: 1, bootId: BOOT_A },
  });

  const letto = lock.leggi(fileLock(root));
  assert.equal(letto.stato, 'presente');
  assert.equal(letto.dato.pid, vivo.pid);
  assert.equal(letto.dato.bootId, undefined, 'bootId malformato trattato come assente');
  assert.equal(letto.dato.identity, undefined, 'identity malformato trattato come assente');

  const r = lock.acquisisci(root, { bootIdImpl: () => BOOT_B });
  assert.deepEqual(r, { ok: false, codice: 'altro-scrittore', pid: vivo.pid });

  // Contratto valido di un'altra piattaforma (darwin su linux): preservato da leggi(), ma non comparabile -> mai morte.
  const crossPlatform = {
    v: 1,
    pid: vivo.pid,
    starttime: 1,
    token: 'cross-platform',
    bootId: BOOT_A,
    identity: { v: 1, platform: 'darwin', unit: 'epoch-sec', starttime: 1, bootId: BOOT_A },
  };
  scriviLockDi(root, crossPlatform);
  const lettoCross = lock.leggi(fileLock(root));
  assert.equal(lettoCross.stato, 'presente');
  assert.deepEqual(lettoCross.dato.identity, crossPlatform.identity);
  const rCross = lock.acquisisci(root, { bootIdImpl: () => BOOT_B });
  assert.deepEqual(rCross, { ok: false, codice: 'altro-scrittore', pid: vivo.pid });
});

test('writer lock: lettura ternaria indeterminata conserva vivo/EPERM e recupera solo su ESRCH provato', (t) => {
  const root = radiceNuova();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vivo = figlioVivo(t);
  scriviLockDi(root, { v: 1, pid: vivo.pid, starttime: 123, token: 'indet' });

  // Indeterminata + PID vivo (o EPERM) -> mai morto
  const rVivo = lock.acquisisci(root, {
    bootIdImpl: () => null,
    identitaProcImpl: () => ({ esito: 'indeterminata', nascita: null }),
    kill0: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; },
  });
  assert.deepEqual(rVivo, { ok: false, codice: 'altro-scrittore', pid: vivo.pid });

  // Indeterminata + ESRCH provato -> morto -> takeover riesce
  const rEsrch = lock.acquisisci(root, {
    bootIdImpl: () => BOOT_B,
    identitaProcImpl: () => ({ esito: 'indeterminata', nascita: null }),
    kill0: () => { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; },
  });
  assert.equal(rEsrch.ok, true, JSON.stringify(rEsrch));
  assert.equal(lock.rilascia(root, rEsrch.token), true);
});

test('writer lock: mutex takeover di boot diverso -> recupero con verifica ino/dev; se ino cambia -> conflitto bounded', (t) => {
  // Caso 1: mutex di boot precedente, ino/dev stabile -> recupero riesce
  const root1 = radiceNuova();
  t.after(() => fs.rmSync(root1, { recursive: true, force: true }));
  const vivo = figlioVivo(t);
  const nascitaVivo = leggiStarttimeProc(vivo.pid);
  const vecchioLock = {
    v: 1,
    pid: vivo.pid,
    starttime: nascitaVivo,
    token: 'lock-boot-a',
    bootId: BOOT_A,
    identity: { v: 1, platform: process.platform, unit: 'ticks', starttime: nascitaVivo, bootId: BOOT_A },
  };
  scriviLockDi(root1, vecchioLock);
  const mutex1 = path.join(root1, 'launch-targets', lock.NOME_MUTEX);
  fs.writeFileSync(mutex1, `${JSON.stringify({ ...vecchioLock, token: 'mutex-boot-a' })}\n`, { mode: 0o600 });
  fs.chmodSync(mutex1, 0o600);

  const r1 = lock.acquisisci(root1, { bootIdImpl: () => BOOT_B });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(leggiFileLock(root1).dato.token, r1.token);
  assert.equal(leggiFileLock(root1).dato.bootId, BOOT_B);
  assert.deepEqual(fs.readdirSync(path.join(root1, 'launch-targets')), [lock.NOME]);
  assert.equal(lock.rilascia(root1, r1.token), true);

  // Caso 2: mutex di boot precedente ma ino cambia prima dell'unlink -> mai cancellato, conflitto bounded
  const root2 = radiceNuova();
  t.after(() => fs.rmSync(root2, { recursive: true, force: true }));
  scriviLockDi(root2, vecchioLock);
  const mutex2 = path.join(root2, 'launch-targets', lock.NOME_MUTEX);
  fs.writeFileSync(mutex2, `${JSON.stringify({ ...vecchioLock, token: 'mutex-vecchio' })}\n`, { mode: 0o600 });
  fs.chmodSync(mutex2, 0o600);

  const subentrato = {
    v: 1,
    pid: vivo.pid,
    starttime: nascitaVivo,
    token: 'mutex-nuovo-boot',
    bootId: BOOT_B,
    identity: { v: 1, platform: process.platform, unit: 'ticks', starttime: nascitaVivo, bootId: BOOT_B },
  };
  let lettureMutex = 0;
  fs.openSync = function (p, ...a) {
    const fd = openSyncVero.call(fs, p, ...a);
    if (String(p) === mutex2 && (lettureMutex += 1) === 1) {
      // Dopo la prima lettura del mutex vecchio, un altro scrittore lo rimpiazza con un nuovo inode.
      fs.unlinkSync(mutex2);
      writeFileSyncVero.call(fs, mutex2, `${JSON.stringify(subentrato)}\n`, { mode: 0o600 });
      fs.chmodSync(mutex2, 0o600);
    }
    return fd;
  };
  t.after(() => { fs.openSync = openSyncVero; });

  const r2 = lock.acquisisci(root2, { bootIdImpl: () => BOOT_B });
  fs.openSync = openSyncVero;
  assert.deepEqual(r2, { ok: false, codice: 'takeover', pid: vivo.pid });
  assert.deepEqual(JSON.parse(fs.readFileSync(mutex2, 'utf8')), subentrato, 'il mutex sostitutivo resta intatto');
});

test('writer lock: Darwin simulato (execPs + execSysctl) scrive identity v1 darwin e recupera dopo reboot', (t) => {
  const root = radiceNuova();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const execPs = (bin, args, opts) => {
    assert.equal(bin, '/bin/ps');
    assert.equal(opts.env.LC_ALL, 'C');
    assert.equal(opts.env.TZ, 'UTC');
    return { status: 0, stdout: 'S Mon Jan  1 00:00:00 2024\n' };
  };
  const makeSysctl = (uuid) => (bin, args) => {
    assert.equal(bin, '/usr/sbin/sysctl');
    assert.deepEqual(args, ['-n', 'kern.bootsessionuuid']);
    return { status: 0, stdout: `${uuid}\n` };
  };

  // Lock esistente su Darwin dal boot A (PID 7777 vivo con stessa nascita)
  const epochSec = 1704067200;
  scriviLockDi(root, {
    v: 1,
    pid: 7777,
    starttime: epochSec,
    token: 'darwin-boot-a',
    bootId: BOOT_A,
    identity: { v: 1, platform: 'darwin', unit: 'epoch-sec', starttime: epochSec, bootId: BOOT_A },
  });

  // Stesso boot A, stessa nascita -> altro-scrittore con pid 7777
  const rSame = lock.acquisisci(root, {
    platform: 'darwin',
    kill0: () => {},
    execPs,
    execSysctl: makeSysctl(BOOT_A.toUpperCase()),
  });
  assert.deepEqual(rSame, { ok: false, codice: 'altro-scrittore', pid: 7777 });

  // Dopo reboot (boot B) -> takeover riesce e scrive bootId lowercase + identity darwin v1
  const rReboot = lock.acquisisci(root, {
    platform: 'darwin',
    kill0: () => {},
    execPs,
    execSysctl: makeSysctl(BOOT_B.toUpperCase()),
  });
  assert.equal(rReboot.ok, true, JSON.stringify(rReboot));
  const { dato } = leggiFileLock(root);
  assert.equal(dato.pid, process.pid);
  assert.equal(dato.starttime, epochSec);
  assert.equal(dato.bootId, BOOT_B);
  assert.deepEqual(dato.identity, {
    v: 1,
    platform: 'darwin',
    unit: 'epoch-sec',
    starttime: epochSec,
    bootId: BOOT_B,
  });
  assert.equal(lock.rilascia(root, rReboot.token), true);
});

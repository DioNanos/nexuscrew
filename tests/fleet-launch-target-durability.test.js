'use strict';

// Durability of the owned-launch record: the intent barrier must survive a
// crash of the writer, so every commit (file content, rename, directory
// entry, directory creation, removal) is synced before success is reported,
// and every fault point leaves the previous state intact or the launch
// refused. The reader is restarted as a fresh process: what is on disk, not
// what lives in the writer's cache.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const target = require('../lib/fleet/launch-target.js');

const NODE = process.execPath;
const LAUNCH_ID = '11'.repeat(8);
const INTENT = { launchId: LAUNCH_ID, tmuxSocket: '/synthetic/socket', family: 'vl' };
const FULL = {
  launchId: LAUNCH_ID, sessionId: '$1', paneId: '%1',
  tmuxSocket: '/synthetic/socket', serverPid: 4242, family: 'vl',
};

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nc-target-dur-'));
}

// Fault the Nth directory fsync (1-based); 0 = never.
function withDirSyncFault(n, fn) {
  const sync = fs.fsyncSync;
  let dirs = 0;
  try {
    fs.fsyncSync = (fd) => {
      if (fs.fstatSync(fd).isDirectory() && ++dirs === n) {
        throw Object.assign(new Error('synthetic dir sync EIO'), { code: 'EIO' });
      }
      return sync(fd);
    };
    return fn(dirs);
  } finally {
    fs.fsyncSync = sync;
  }
}

test('intent write syncs file and directory before reporting success', () => {
  const root = scratch();
  try {
    let syncs = 0;
    const sync = fs.fsyncSync;
    try {
      fs.fsyncSync = (fd) => { syncs += 1; return sync(fd); };
      assert.equal(target.registraIntent(root, 'Cell', INTENT), true);
    } finally {
      fs.fsyncSync = sync;
    }
    assert.ok(syncs >= 2, `file and directory must be durable (got ${syncs} syncs)`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('intent write failure rejects the launch and preserves the previous record', () => {
  const root = scratch();
  try {
    assert.equal(target.registra(root, 'Cell', FULL), true);
    const open = fs.openSync;
    try {
      fs.openSync = (p, flags, ...rest) => {
        if (flags === 'wx' && String(p).endsWith('.tmp')) {
          throw Object.assign(new Error('synthetic write ENOSPC'), { code: 'ENOSPC' });
        }
        return open(p, flags, ...rest);
      };
      assert.equal(target.registraIntent(root, 'Cell', { ...INTENT, launchId: '22'.repeat(8) }), false);
    } finally {
      fs.openSync = open;
    }
    const letto = target.leggi(root, 'Cell');
    assert.equal(letto.stato, 'presente');
    assert.equal(letto.record.launchId, LAUNCH_ID);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('file fsync failure rejects the intent before the rename', () => {
  const root = scratch();
  try {
    const sync = fs.fsyncSync;
    try {
      fs.fsyncSync = (fd) => {
        if (!fs.fstatSync(fd).isDirectory()) {
          throw Object.assign(new Error('synthetic file sync EIO'), { code: 'EIO' });
        }
        return sync(fd);
      };
      assert.equal(target.registraIntent(root, 'Cell', INTENT), false);
    } finally {
      fs.fsyncSync = sync;
    }
    assert.equal(target.leggi(root, 'Cell').stato, 'assente');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rename failure rejects the launch and preserves the previous record', () => {
  const root = scratch();
  try {
    assert.equal(target.registra(root, 'Cell', FULL), true);
    const rename = fs.renameSync;
    try {
      fs.renameSync = (...args) => {
        throw Object.assign(new Error('synthetic rename EIO'), { code: 'EIO' });
      };
      assert.equal(target.registraIntent(root, 'Cell', { ...INTENT, launchId: '22'.repeat(8) }), false);
    } finally {
      fs.renameSync = rename;
    }
    const letto = target.leggi(root, 'Cell');
    assert.equal(letto.stato, 'presente');
    assert.equal(letto.record.launchId, LAUNCH_ID);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('directory sync failure after the rename is reported as failure', () => {
  const root = scratch();
  try {
    withDirSyncFault(1, () => {
      assert.equal(target.registraIntent(root, 'Cell', INTENT), false);
    });
    // The rename may have reached the page cache; the API must not promise
    // durability it could not prove. Whatever is on disk stays a barrier.
    const letto = target.leggi(root, 'Cell');
    assert.ok(letto.stato === 'assente' || letto.stato === 'presente');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('removal commits with a directory sync; its failure keeps the barrier declared', () => {
  const root = scratch();
  try {
    assert.equal(target.registra(root, 'Cell', FULL), true);
    assert.equal(target.rimuovi(root, 'Cell'), true);
    assert.equal(target.leggi(root, 'Cell').stato, 'assente');
    assert.equal(target.registra(root, 'Cell', FULL), true);
    withDirSyncFault(1, () => {
      assert.equal(target.rimuovi(root, 'Cell'), false);
    });
    // The unlink may or may not be durable: the honest answer is "not
    // provably removed", never a success that could resurrect the barrier
    // on the reader side after a crash.
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a restarted reader process sees the durable intent', () => {
  const root = scratch();
  try {
    assert.equal(target.registraIntent(root, 'Cell', INTENT), true);
    const script = [
      `const t = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'fleet', 'launch-target.js'))});`,
      `const letto = t.leggi(${JSON.stringify(root)}, ${JSON.stringify('Cell')});`,
      'process.stdout.write(JSON.stringify(letto));',
    ].join('\n');
    const r = spawnSync(NODE, ['-e', script], { encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, `reader restart failed: ${r.stderr}`);
    const letto = JSON.parse(r.stdout);
    assert.equal(letto.stato, 'presente');
    assert.equal(letto.record.launchId, LAUNCH_ID);
    assert.equal(letto.record.incerto, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('nested newly created ancestors are all committed and retried on failure', () => {
  const base = scratch();
  try {
    const root = path.join(base, 'a', 'b', 'c');
    const sync = fs.fsyncSync;
    const synced = [];
    try {
      fs.fsyncSync = (fd) => {
        if (fs.fstatSync(fd).isDirectory()) synced.push(fs.readlinkSync('/proc/self/fd/' + fd));
        return sync(fd);
      };
      assert.equal(target.registraIntent(root, 'Cell', INTENT), true);
    } finally {
      fs.fsyncSync = sync;
    }
    assert.ok(synced.includes(path.join(base, 'a', 'b')));
    assert.ok(synced.includes(path.join(base, 'a')));
    assert.ok(synced.includes(base));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// Un fsync fallito su UN antenato (a qualunque livello, incluso il primo
// antenato GIA' ESISTENTE) deve restare tra i commit ancora dovuti: il retry
// non puo' dichiarare successo senza risincronizzare proprio quel livello.
function iniettaEioSulPrimoSyncDi(fallito, registra) {
  const sync = fs.fsyncSync;
  let iniettato = false;
  try {
    fs.fsyncSync = (fd) => {
      if (fs.fstatSync(fd).isDirectory()
        && fs.readlinkSync('/proc/self/fd/' + fd) === fallito && !iniettato) {
        iniettato = true;
        throw Object.assign(new Error('synthetic ancestor sync EIO'), { code: 'EIO' });
      }
      return sync(fd);
    };
    return { esito: registra(), iniettato };
  } finally {
    fs.fsyncSync = sync;
  }
}

function registraRegistrandoSync(registra, registro) {
  const sync = fs.fsyncSync;
  try {
    fs.fsyncSync = (fd) => {
      if (fs.fstatSync(fd).isDirectory()) registro.push(fs.readlinkSync('/proc/self/fd/' + fd));
      return sync(fd);
    };
    return registra();
  } finally {
    fs.fsyncSync = sync;
  }
}

test('a failed ancestor fsync at any level stays in the retry plan', () => {
  // La catena: base esiste gia', x/y/z e launch-targets vengono creati.
  // Il fallimento viene iniettato una volta per livello, incluso base.
  const base = scratch();
  try {
    const root = path.join(base, 'x', 'y', 'z');
    const livelli = [
      path.join(root, target.DIR),
      root,
      path.join(base, 'x', 'y'),
      path.join(base, 'x'),
      base,
    ];
    for (const fallito of livelli) {
      const primo = iniettaEioSulPrimoSyncDi(
        fallito,
        () => target.registraIntent(root, 'Cell', INTENT),
      );
      assert.equal(primo.iniettato, true, `il fault doveva scattare su ${fallito}`);
      assert.equal(primo.esito, false, `il primo tentativo con EIO su ${fallito} deve fallire`);

      const ritentati = [];
      const secondo = registraRegistrandoSync(
        () => target.registraIntent(root, 'Cell', INTENT),
        ritentati,
      );
      assert.equal(secondo, true, `il retry dopo EIO su ${fallito} deve completare la catena`);
      assert.ok(ritentati.includes(fallito),
        `il retry deve risincronizzare proprio ${fallito} prima di dichiarare successo`);

      // La catena completata per questa iterazione non deve inquinare la
      // successiva: si riparte da una base nuova.
      fs.rmSync(base, { recursive: true, force: true });
      fs.mkdirSync(base, { recursive: true });
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the commit plan survives consecutive failures until the chain completes', () => {
  const base = scratch();
  try {
    const root = path.join(base, 'x', 'y');
    const livelloBasso = path.join(base, 'x', 'y');
    const livelloAlto = base;

    // Primo tentativo: EIO sul padre della record dir.
    const primo = iniettaEioSulPrimoSyncDi(
      livelloBasso,
      () => target.registraIntent(root, 'Cell', INTENT),
    );
    assert.equal(primo.iniettato, true);
    assert.equal(primo.esito, false);

    // Secondo tentativo: il livello basso viene risincronizzato (il suo
    // fsync fallito rientra tra i commit da rifare), ma stavolta fallisce
    // l'antenato gia' esistente. Nessun successo parziale puo' essere
    // dichiarato.
    const ritentati = [];
    const secondo = iniettaEioSulPrimoSyncDi(
      livelloAlto,
      () => registraRegistrandoSync(() => target.registraIntent(root, 'Cell', INTENT), ritentati),
    );
    assert.equal(secondo.iniettato, true);
    assert.equal(secondo.esito, false);
    assert.ok(ritentati.includes(livelloBasso),
      'il retry deve includere il livello il cui fsync era fallito prima');

    // Terzo tentativo pulito: la catena si chiude fino in cima, incluso
    // l'antenato esistente il cui sync e' fallito al secondo tentativo.
    const finali = [];
    const terzo = registraRegistrandoSync(
      () => target.registraIntent(root, 'Cell', INTENT),
      finali,
    );
    assert.equal(terzo, true);
    assert.ok(finali.includes(livelloAlto),
      'la chiusura della catena deve risincronizzare l\'antenato rimasto in sospeso');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// --- Schema v2 con identity v1, darwin-host, UUID lowercase e invarianza Linux ---

const BOOT_LOWER = 'a1b2c3d4-e5f6-4789-abcd-0123456789ab';
const BOOT_UPPER = BOOT_LOWER.toUpperCase();
const DARWIN_ID = { v: 1, platform: 'darwin', unit: 'epoch-sec' };
const LINUX_ID = { v: 1, platform: 'linux', unit: 'ticks' };

function preparedBase(extra = {}) {
  return {
    launchId: LAUNCH_ID,
    family: 'other',
    cellId: 'Dev',
    ownerInstanceId: null,
    tmuxSocket: '/synthetic/tmux-1000/default',
    bootId: BOOT_LOWER,
    pidNs: '4026531836',
    daemonInc: 'daemon-inc-1',
    res: null,
    ora: 1704067200000,
    ...extra,
  };
}

test('schema v2: pidNs darwin-host accettato SOLO con identity darwin valida, rifiutato su linux o senza identity', () => {
  const root = scratch();
  try {
    // 1) darwin-host + identity darwin valida -> prepared -> creating -> created -> attested qualificato
    const okDarwin = target.registraPrepared(root, 'CellDarwin', preparedBase({
      pidNs: 'darwin-host',
      identity: DARWIN_ID,
    }));
    assert.deepEqual(okDarwin, { ok: true });
    assert.deepEqual(target.avanza(root, 'CellDarwin', {
      launchId: LAUNCH_ID, da: 'prepared', a: 'creating', ora: 1704067200010,
    }), { ok: true });
    assert.deepEqual(target.avanza(root, 'CellDarwin', {
      launchId: LAUNCH_ID, da: 'creating', a: 'created',
      campi: {
        sessionId: '$5', windowId: '@7', paneId: '%9',
        serverPid: 4242, serverStarttime: 1704067200,
        holdPid: 1111, holdStarttime: 1704067205,
        identity: DARWIN_ID,
      },
      ora: 1704067200020,
    }), { ok: true });
    // Cambio di piattaforma/contratto via avanza.campi.identity -> rifiutato
    assert.deepEqual(target.avanza(root, 'CellDarwin', {
      launchId: LAUNCH_ID, da: 'created', a: 'attested',
      campi: { panePid: 2222, paneStarttime: 1704067210, identity: LINUX_ID },
      ora: 1704067200030,
    }), { ok: false, codice: 'campi' });
    assert.deepEqual(target.avanza(root, 'CellDarwin', {
      launchId: LAUNCH_ID, da: 'created', a: 'attested',
      campi: { panePid: 2222, paneStarttime: 1704067210, serverPid: 4242 },
      ora: 1704067200030,
    }), { ok: true });
    const lettoD = target.leggi(root, 'CellDarwin');
    assert.equal(lettoD.stato, 'presente');
    assert.equal(lettoD.record.qualificato, true);
    assert.equal(lettoD.record.incerto, false);
    assert.equal(lettoD.record.bootId, BOOT_LOWER);
    assert.equal(lettoD.record.pidNs, 'darwin-host');
    assert.deepEqual(lettoD.record.identity, DARWIN_ID);
    assert.equal(lettoD.record.serverStarttime, 1704067200);
    assert.equal(lettoD.record.holdStarttime, 1704067205);
    assert.equal(lettoD.record.paneStarttime, 1704067210);

    // 2) darwin-host su identity Linux -> rifiutato in scrittura e qualificato:false in lettura
    const noLinuxDarwinHost = target.registraPrepared(root, 'CellBad1', preparedBase({
      pidNs: 'darwin-host',
      identity: LINUX_ID,
    }));
    assert.equal(noLinuxDarwinHost.ok, false);
    assert.equal(noLinuxDarwinHost.motivo, 'pidNs');

    // 3) darwin-host senza identity -> rifiutato in scrittura
    const noBareDarwinHost = target.registraPrepared(root, 'CellBad2', preparedBase({
      pidNs: 'darwin-host',
    }));
    assert.equal(noBareDarwinHost.ok, false);
    assert.equal(noBareDarwinHost.motivo, 'pidNs');

    // 4) pidNs numerico su identity Darwin -> rifiutato
    const noNumericDarwin = target.registraPrepared(root, 'CellBad3', preparedBase({
      pidNs: '4026531836',
      identity: DARWIN_ID,
    }));
    assert.equal(noNumericDarwin.ok, false);
    assert.equal(noNumericDarwin.motivo, 'pidNs');

    // 5) UUID maiuscolo -> rifiutato in scrittura
    const noUpperUuid = target.registraPrepared(root, 'CellBad4', preparedBase({
      bootId: BOOT_UPPER,
      identity: LINUX_ID,
    }));
    assert.equal(noUpperUuid.ok, false);
    assert.equal(noUpperUuid.motivo, 'bootId');

    // 6) identity malformata (versione o unit incoerente) -> rifiutata in scrittura
    assert.equal(target.registraPrepared(root, 'CellBad5', preparedBase({
      identity: { v: 2, platform: 'darwin', unit: 'epoch-sec' },
    })).motivo, 'identity');
    assert.equal(target.registraPrepared(root, 'CellBad6', preparedBase({
      pidNs: 'darwin-host',
      identity: { v: 1, platform: 'darwin', unit: 'ticks' },
    })).motivo, 'identity');

    // In lettura da disco: record invalidi restano presenti (mai cancellati) con qualificato:false
    const dirTarget = path.join(root, target.DIR);
    const scriviRaw = (sess, obj) => fs.writeFileSync(
      path.join(dirTarget, `${sess}.json`),
      `${JSON.stringify({ version: 2, phase: 'prepared', family: 'other', launchId: LAUNCH_ID, cellId: 'Dev', session: sess, ownerInstanceId: null, tmuxSocket: '/synthetic/sock', daemonInc: 'inc', res: null, incerto: true, ts: 1, ...obj })}\n`,
      { mode: 0o600 },
    );
    scriviRaw('DiskLinuxDarwinHost', { bootId: BOOT_LOWER, pidNs: 'darwin-host', identity: LINUX_ID });
    scriviRaw('DiskBareDarwinHost', { bootId: BOOT_LOWER, pidNs: 'darwin-host' });
    scriviRaw('DiskUpperBoot', { bootId: BOOT_UPPER, pidNs: '4026531836', identity: LINUX_ID });
    for (const sess of ['DiskLinuxDarwinHost', 'DiskBareDarwinHost', 'DiskUpperBoot']) {
      const r = target.leggi(root, sess);
      assert.equal(r.stato, 'presente', `${sess} non viene cancellato`);
      assert.equal(r.record.qualificato, false, `${sess} deve essere qualificato:false`);
      assert.equal(fs.existsSync(path.join(dirTarget, `${sess}.json`)), true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Su Android l'app non legge /proc/<pid>/ns/pid: il record porta il marcatore
// android-no-pidns al posto dell'inode. Lo decide l'identity del record, non la
// piattaforma di chi lo legge, quindi gli stessi file si provano da qui.
const ANDROID_ID = { v: 1, platform: 'android', unit: 'ticks' };

test('schema v2: pidNs android-no-pidns accettato SOLO con identity android valida, rifiutato su linux, darwin o senza identity', () => {
  const root = scratch();
  try {
    // 1) android-no-pidns + identity android valida -> prepared -> creating -> created -> attested qualificato
    const okAndroid = target.registraPrepared(root, 'CellAndroid', preparedBase({
      pidNs: 'android-no-pidns',
      identity: ANDROID_ID,
    }));
    assert.deepEqual(okAndroid, { ok: true });
    assert.deepEqual(target.avanza(root, 'CellAndroid', {
      launchId: LAUNCH_ID, da: 'prepared', a: 'creating', ora: 1704067200010,
    }), { ok: true });
    assert.deepEqual(target.avanza(root, 'CellAndroid', {
      launchId: LAUNCH_ID, da: 'creating', a: 'created',
      campi: {
        sessionId: '$5', windowId: '@7', paneId: '%9',
        serverPid: 4242, serverStarttime: 1704067200,
        holdPid: 1111, holdStarttime: 1704067205,
        identity: ANDROID_ID,
      },
      ora: 1704067200020,
    }), { ok: true });
    assert.deepEqual(target.avanza(root, 'CellAndroid', {
      launchId: LAUNCH_ID, da: 'created', a: 'attested',
      campi: { panePid: 2222, paneStarttime: 1704067210, serverPid: 4242 },
      ora: 1704067200030,
    }), { ok: true });
    const lettoA = target.leggi(root, 'CellAndroid');
    assert.equal(lettoA.stato, 'presente');
    assert.equal(lettoA.record.qualificato, true);
    assert.equal(lettoA.record.incerto, false);
    assert.equal(lettoA.record.pidNs, 'android-no-pidns');
    assert.deepEqual(lettoA.record.identity, ANDROID_ID);

    // 2) il marcatore con un'altra identity, o senza -> rifiutato in scrittura
    const conMarcatore = (identity) => preparedBase({ pidNs: 'android-no-pidns', ...(identity ? { identity } : {}) });
    for (const [sess, identity] of [['CellBadA1', LINUX_ID], ['CellBadA2', DARWIN_ID], ['CellBadA3', undefined]]) {
      const rifiutato = target.registraPrepared(root, sess, conMarcatore(identity));
      assert.equal(rifiutato.ok, false, sess);
      assert.equal(rifiutato.motivo, 'pidNs', sess);
    }

    // 3) con identity android l'inode resta accettato, e la marca di Darwin no
    assert.deepEqual(target.registraPrepared(root, 'CellAndroidInode', preparedBase({ identity: ANDROID_ID })), { ok: true });
    assert.equal(target.registraPrepared(root, 'CellBadA4', preparedBase({
      pidNs: 'darwin-host',
      identity: ANDROID_ID,
    })).motivo, 'pidNs');

    // 4) identity malformata (unit incoerente) -> rifiutata in scrittura
    assert.equal(target.registraPrepared(root, 'CellBadA5', preparedBase({
      pidNs: 'android-no-pidns',
      identity: { v: 1, platform: 'android', unit: 'epoch-sec' },
    })).motivo, 'identity');

    // In lettura da disco: il marcatore con un'altra identity, o senza, resta
    // presente (mai cancellato) e non e' qualificato
    const dirTarget = path.join(root, target.DIR);
    const scriviRaw = (sess, obj) => fs.writeFileSync(
      path.join(dirTarget, `${sess}.json`),
      `${JSON.stringify({ version: 2, phase: 'prepared', family: 'other', launchId: LAUNCH_ID, cellId: 'Dev', session: sess, ownerInstanceId: null, tmuxSocket: '/synthetic/sock', daemonInc: 'inc', res: null, incerto: true, ts: 1, ...obj })}\n`,
      { mode: 0o600 },
    );
    scriviRaw('DiskLinuxAndroidMarker', { bootId: BOOT_LOWER, pidNs: 'android-no-pidns', identity: LINUX_ID });
    scriviRaw('DiskDarwinAndroidMarker', { bootId: BOOT_LOWER, pidNs: 'android-no-pidns', identity: DARWIN_ID });
    scriviRaw('DiskBareAndroidMarker', { bootId: BOOT_LOWER, pidNs: 'android-no-pidns' });
    for (const sess of ['DiskLinuxAndroidMarker', 'DiskDarwinAndroidMarker', 'DiskBareAndroidMarker']) {
      const r = target.leggi(root, sess);
      assert.equal(r.stato, 'presente', `${sess} non viene cancellato`);
      assert.equal(r.record.qualificato, false, `${sess} deve essere qualificato:false`);
      assert.equal(fs.existsSync(path.join(dirTarget, `${sess}.json`)), true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('schema v2: record Linux legacy senza identity resta leggibile e qualificato; record golden Linux invariato salvo identity additivo', () => {
  const root = scratch();
  try {
    // Record Linux senza identity (forma preesistente): leggibile, qualificato e avanzabile.
    assert.deepEqual(target.registraPrepared(root, 'CellLegacy', preparedBase()), { ok: true });
    assert.deepEqual(target.avanza(root, 'CellLegacy', {
      launchId: LAUNCH_ID, da: 'prepared', a: 'creating', ora: 1704067200010,
    }), { ok: true });
    assert.deepEqual(target.avanza(root, 'CellLegacy', {
      launchId: LAUNCH_ID, da: 'creating', a: 'created',
      campi: {
        sessionId: '$5', windowId: '@7', paneId: '%9',
        serverPid: 4242, serverStarttime: 12345,
        holdPid: 1111, holdStarttime: 12346,
      },
      ora: 1704067200020,
    }), { ok: true });
    assert.deepEqual(target.avanza(root, 'CellLegacy', {
      launchId: LAUNCH_ID, da: 'created', a: 'attested',
      campi: { panePid: 2222, paneStarttime: 12347, serverPid: 4242 },
      ora: 1704067200030,
    }), { ok: true });

    const lettoLegacy = target.leggi(root, 'CellLegacy');
    assert.equal(lettoLegacy.stato, 'presente');
    assert.equal(lettoLegacy.record.qualificato, true);
    assert.equal(lettoLegacy.record.identity, null);

    // Record Linux nuovo con identity additivo: serializzato identico al golden salvo `identity`.
    assert.deepEqual(target.registraPrepared(root, 'CellNew', preparedBase({ identity: LINUX_ID })), { ok: true });
    assert.deepEqual(target.avanza(root, 'CellNew', {
      launchId: LAUNCH_ID, da: 'prepared', a: 'creating', ora: 1704067200010,
    }), { ok: true });
    assert.deepEqual(target.avanza(root, 'CellNew', {
      launchId: LAUNCH_ID, da: 'creating', a: 'created',
      campi: {
        sessionId: '$5', windowId: '@7', paneId: '%9',
        serverPid: 4242, serverStarttime: 12345,
        holdPid: 1111, holdStarttime: 12346,
      },
      ora: 1704067200020,
    }), { ok: true });
    assert.deepEqual(target.avanza(root, 'CellNew', {
      launchId: LAUNCH_ID, da: 'created', a: 'attested',
      campi: { panePid: 2222, paneStarttime: 12347, serverPid: 4242 },
      ora: 1704067200030,
    }), { ok: true });

    const rawLegacy = JSON.parse(fs.readFileSync(path.join(root, target.DIR, 'CellLegacy.json'), 'utf8'));
    const rawNew = JSON.parse(fs.readFileSync(path.join(root, target.DIR, 'CellNew.json'), 'utf8'));
    assert.deepEqual(rawNew.identity, LINUX_ID);
    const { identity: _rimosso, ...senzaIdentity } = rawNew;
    assert.deepEqual(
      { ...senzaIdentity, session: 'CellLegacy' },
      rawLegacy,
      'il record Linux serializzato coincide con il golden preesistente salvo il blocco additivo identity',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

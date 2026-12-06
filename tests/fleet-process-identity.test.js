'use strict';
// Contratto unico delle identita' di processo e di nodo. Le due famiglie non
// si mescolano: una lettura di PID non tocca boot_id ne il namespace del nodo,
// e il ramo Linux resta solo fs (nessun ps/sysctl/kill).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const childProcess = require('node:child_process');
const { spawn } = childProcess;
const identity = require('../lib/fleet/process-identity.js');
const { leggiStarttimeProc, leggiIdentitaProc } = require('../lib/fleet/definitions.js');
const host = require('../lib/fleet/vl-host-stop.js');

const errConCodice = (code) => { const e = new Error(code); e.code = code; return e; };
const statConNascita = (nascita) => `4242 (nome con spazio) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 ${nascita} 0 0\n`;
const UUID = '12345678-1234-4abc-8def-123456789abc';

function fsNodo({ boot = UUID, ino = 4026531836, errori = {} } = {}) {
  const letture = [];
  return {
    letture,
    readFileSync(p) {
      letture.push(['read', p]);
      if (p === `/proc/${process.pid}/stat`) return statConNascita(777);
      if (errori.boot) throw errConCodice(errori.boot);
      if (p !== '/proc/sys/kernel/random/boot_id') throw errConCodice('ENOENT');
      return `${boot}\n`;
    },
    statSync(p) {
      letture.push(['stat', p]);
      if (errori.ns) throw errConCodice(errori.ns);
      if (p !== '/proc/self/ns/pid') throw errConCodice('ENOENT');
      return { ino };
    },
    existsSync(p) { letture.push(['exists', p]); return p === '/proc/self/stat'; },
  };
}

test('contratto v1: processo e nodo restano famiglie separate', () => {
  assert.equal(identity.CONTRATTO_V1.v, 1);
  assert.deepEqual(identity.CONTRATTO_V1.processo.esiti, ['presente', 'assente', 'indeterminata']);
  assert.deepEqual(identity.CONTRATTO_V1.nodo.leggi, ['bootId', 'pidNamespaceInode']);
  assert.equal(identity.CONTRATTO_V1.piattaforme.linux.comandiEsterni, false);
  assert.equal(identity.CONTRATTO_V1.piattaforme.android.kernel, 'termux-procfs');
  assert.equal(identity.CONTRATTO_V1.piattaforme.android.comandiEsterni, false);
  // La marca di Android e' nel contratto come quella di Darwin, e esportata.
  assert.equal(identity.PID_NS_ANDROID_NO_PIDNS, 'android-no-pidns');
  assert.equal(identity.CONTRATTO_V1.nodo.pidNsAndroidNoPidns, 'android-no-pidns');
  assert.equal(identity.CONTRATTO_V1.piattaforme.android.pidNsFallback, 'android-no-pidns');
  assert.equal(identity.CONTRATTO_V1.piattaforme.linux.pidNsFallback, undefined);
  assert.equal(identity.CONTRATTO_V1.piattaforme.darwin.pidNsFallback, undefined);
});

test('processo: /proc reale legge lo stesso campo 22 del helper binario', () => {
  const id = identity.leggiIdentitaProc(process.pid, { platform: 'linux' });
  const nascita = identity.leggiStarttimeProc(process.pid, { platform: 'linux' });
  assert.equal(id.esito, 'presente');
  assert.equal(id.nascita, nascita);
  assert.equal(leggiIdentitaProc(process.pid).nascita, nascita);
  assert.equal(leggiStarttimeProc(process.pid), nascita);
});

test('invarianza Linux: i valori reali coincidono con i reader precedenti', () => {
  const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
  const coda = stat.slice(stat.lastIndexOf(')') + 2);
  const nascitaPrecedente = Number(coda.split(' ')[19]);
  const bootPrecedente = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const inodePrecedente = String(fs.statSync('/proc/self/ns/pid').ino);
  assert.equal(identity.leggiStarttimeProc(process.pid, { platform: 'linux' }), nascitaPrecedente);
  assert.equal(identity.leggiIdentitaProc(process.pid, { platform: 'linux' }).nascita, nascitaPrecedente);
  assert.deepEqual(identity.identitaNodoKernel({ platform: 'linux' }), {
    bootId: bootPrecedente,
    pidNamespaceInode: inodePrecedente,
  });
});

test('processo: il comm con spazi e parentesi resta un golden case', () => {
  const st = '4242 (nome (con) spazio) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 777 0 0\n';
  assert.deepEqual(identity.leggiIdentitaProc(4242, { platform: 'linux', leggiStat: () => st }), { esito: 'presente', nascita: 777 });
  assert.equal(identity.leggiStarttimeProc(4242, { platform: 'linux', leggiStat: () => st }), 777);
});

test('processo: malformato o EACCES resta indeterminato e il binario resta null', () => {
  for (const st of ['', 'senza parentesi']) {
    assert.equal(identity.leggiIdentitaProc(4242, { platform: 'linux', leggiStat: () => st }).esito, 'indeterminata');
    assert.equal(identity.leggiStarttimeProc(4242, { platform: 'linux', leggiStat: () => st }), null);
  }
  assert.equal(identity.leggiIdentitaProc(4242, { platform: 'linux', leggiStat: () => statConNascita('') }).esito, 'indeterminata');
  assert.equal(identity.leggiStarttimeProc(4242, { platform: 'linux', leggiStat: () => statConNascita('') }), 0);
  assert.equal(identity.leggiIdentitaProc(4242, { platform: 'linux', leggiStat: () => statConNascita('1.5') }).esito, 'indeterminata');
  assert.equal(identity.leggiStarttimeProc(4242, { platform: 'linux', leggiStat: () => statConNascita('1.5') }), 1.5);
  assert.equal(identity.leggiIdentitaProc(4242, { platform: 'linux', leggiStat: () => { throw errConCodice('EACCES'); } }).esito, 'indeterminata');
  assert.equal(identity.leggiStarttimeProc(4242, { platform: 'linux', leggiStat: () => { throw errConCodice('EACCES'); } }), null);
});

test('processo: ENOENT senza procfs resta indeterminato', () => {
  const id = identity.leggiIdentitaProc(4242, {
    platform: 'linux',
    leggiStat: () => { throw errConCodice('ENOENT'); },
    esisteProc: () => false,
  });
  assert.deepEqual(id, { esito: 'indeterminata', nascita: null });
});

test('separazione: la lettura di un PID non legge l\'identita\' del nodo', () => {
  const fsImpl = fsNodo();
  identity.leggiIdentitaProc(process.pid, { platform: 'linux', fs: fsImpl });
  identity.leggiStarttimeProc(process.pid, { platform: 'linux', fs: fsImpl });
  assert.ok(fsImpl.letture.every(([, p]) => p === `/proc/${process.pid}/stat`));
});

test('nodo: boot lowercase e inode decimale, senza letture di PID', () => {
  const fsImpl = fsNodo();
  const nodo = identity.identitaNodoKernel({ platform: 'linux', fs: fsImpl });
  assert.deepEqual(nodo, { bootId: UUID, pidNamespaceInode: '4026531836' });
  assert.deepEqual(fsImpl.letture, [
    ['read', '/proc/sys/kernel/random/boot_id'],
    ['stat', '/proc/self/ns/pid'],
  ]);
  assert.equal(identity.bootIdKernel({ platform: 'linux', fs: fsImpl }), UUID);
});

test('android/Termux: tutte e quattro le API seguono il procfs finto', () => {
  const fsImpl = fsNodo();
  const opzioni = { platform: 'android', fs: fsImpl };
  assert.deepEqual(identity.leggiIdentitaProc(process.pid, opzioni), { esito: 'presente', nascita: 777 });
  assert.equal(identity.leggiStarttimeProc(process.pid, opzioni), 777);
  assert.equal(identity.bootIdKernel(opzioni), UUID);
  assert.deepEqual(identity.identitaNodoKernel(opzioni), {
    bootId: UUID,
    pidNamespaceInode: '4026531836',
  });
  assert.deepEqual(fsImpl.letture, [
    ['read', `/proc/${process.pid}/stat`],
    ['read', `/proc/${process.pid}/stat`],
    ['read', '/proc/sys/kernel/random/boot_id'],
    ['read', '/proc/sys/kernel/random/boot_id'],
    ['stat', '/proc/self/ns/pid'],
  ]);
});

test('nodo: errore, UUID maiuscolo o malformed non vengono promossi', () => {
  assert.equal(identity.bootIdKernel({ platform: 'linux', fs: fsNodo({ boot: UUID.toUpperCase() }) }), null);
  assert.equal(identity.bootIdKernel({ platform: 'linux', fs: fsNodo({ boot: 'non-uuid' }) }), null);
  assert.equal(identity.bootIdKernel({ platform: 'linux', fs: fsNodo({ errori: { boot: 'EACCES' } }) }), null);
  assert.equal(identity.identitaNodoKernel({ platform: 'linux', fs: fsNodo({ errori: { ns: 'EACCES' } }) }), null);
  assert.equal(identity.identitaNodoKernel({ platform: 'linux', fs: fsNodo({ ino: 0 }) }), null);
  assert.equal(identity.identitaNodoKernel({ platform: 'linux', fs: fsNodo({ ino: 1.5 }) }), null);
});

test('delega: definitions e vl-host-stop usano lo stesso contratto', () => {
  const st = statConNascita(777);
  assert.deepEqual(leggiIdentitaProc(4242, { leggiStat: () => st }), { esito: 'presente', nascita: 777 });
  const fsImpl = fsNodo();
  assert.deepEqual(host.bootIdKernel(fsImpl), identity.bootIdKernel({ platform: 'linux', fs: fsImpl }));
  assert.deepEqual(host.identitaNodoKernel(fsImpl), identity.identitaNodoKernel({ platform: 'linux', fs: fsImpl }));
});

test('linux: i seam kill0/ps/sysctl non vengono chiamati', () => {
  const chiamate = [];
  const segna = (nome) => () => { chiamate.push(nome); throw new Error(`seam inatteso: ${nome}`); };
  const fsImpl = fsNodo();
  const opzioni = {
    platform: 'linux', fs: fsImpl, kill0: segna('kill0'),
    execPs: segna('execPs'), execSysctl: segna('execSysctl'),
  };
  assert.equal(identity.leggiIdentitaProc(process.pid, opzioni).esito, 'presente');
  assert.equal(identity.leggiStarttimeProc(process.pid, opzioni), 777);
  assert.equal(identity.bootIdKernel(opzioni), UUID);
  assert.equal(identity.identitaNodoKernel(opzioni).bootId, UUID);
  assert.deepEqual(chiamate, []);
});

test('linux: il modulo non spawn command esterni', async () => {
  const originali = {};
  for (const nome of ['exec', 'execFile', 'execFileSync', 'execSync', 'spawn', 'spawnSync']) {
    originali[nome] = childProcess[nome];
    childProcess[nome] = () => { throw new Error(`comando esterno inatteso: ${nome}`); };
  }
  try {
    const figlio = spawn(process.execPath, ['-e', 'process.exit(0);'], { stdio: 'ignore' });
    const pid = figlio.pid;
    await new Promise((risolvi) => figlio.on('exit', risolvi));
    assert.equal(identity.leggiIdentitaProc(process.pid, { platform: 'linux' }).esito, 'presente');
    assert.equal(identity.leggiIdentitaProc(pid, { platform: 'linux' }).esito, 'assente');
    assert.equal(identity.leggiStarttimeProc(pid, { platform: 'linux' }), null);
    assert.ok(identity.identitaNodoKernel({ platform: 'linux' }));
  } finally {
    for (const [nome, valore] of Object.entries(originali)) childProcess[nome] = valore;
  }
});

test('android/Termux: il ramo darwin non viene mai raggiunto (zero chiamate ai seam)', () => {
  const chiamate = [];
  const segna = (nome) => () => { chiamate.push(nome); throw new Error(`seam inatteso: ${nome}`); };
  const fsImpl = fsNodo();
  const opzioni = {
    platform: 'android', fs: fsImpl, kill0: segna('kill0'),
    execPs: segna('execPs'), execSysctl: segna('execSysctl'),
  };
  assert.equal(identity.leggiIdentitaProc(process.pid, opzioni).esito, 'presente');
  assert.equal(identity.leggiStarttimeProc(process.pid, opzioni), 777);
  assert.equal(identity.bootIdKernel(opzioni), UUID);
  assert.equal(identity.identitaNodoKernel(opzioni).bootId, UUID);
  assert.deepEqual(chiamate, []);
});

test('darwin: lstart standard e giorno a una cifra con ambiente C/UTC e senza Date.parse', () => {
  const invocazioni = [];
  const execPs = (bin, args, opts) => {
    invocazioni.push({ bin, args, opts });
    return args[1] === '4242'
      ? { status: 0, stdout: 'S    Fri Nov 20 07:58:12 2026\n' }
      : { status: 0, stdout: 'S+   Thu Nov  5 07:58:12 2026\n' };
  };
  const dateParseOrig = Date.parse;
  Date.parse = () => { throw new Error('Date.parse permissivo non ammesso'); };
  try {
    const r1 = identity.leggiIdentitaProc(4242, { platform: 'darwin', kill0: () => {}, execPs });
    assert.deepEqual(r1, {
      esito: 'presente',
      nascita: Math.floor(Date.UTC(2026, 10, 20, 7, 58, 12) / 1000),
    });
    const r2 = identity.leggiIdentitaProc(4243, { platform: 'darwin', kill0: () => {}, execPs });
    assert.deepEqual(r2, {
      esito: 'presente',
      nascita: Math.floor(Date.UTC(2026, 10, 5, 7, 58, 12) / 1000),
    });
    assert.equal(
      identity.leggiStarttimeProc(4242, { platform: 'darwin', kill0: () => {}, execPs }),
      r1.nascita
    );
  } finally {
    Date.parse = dateParseOrig;
  }
  assert.equal(invocazioni[0].bin, '/bin/ps');
  assert.deepEqual(invocazioni[0].args, ['-p', '4242', '-o', 'state=,lstart=']);
  assert.equal(invocazioni[0].opts.env.LC_ALL, 'C');
  assert.equal(invocazioni[0].opts.env.TZ, 'UTC');
  assert.equal(invocazioni[0].opts.env.PATH, '/bin:/usr/bin');
  assert.deepEqual(Object.keys(invocazioni[0].opts.env).sort(), ['LC_ALL', 'PATH', 'TZ']);
});

test('darwin: stato zombie Z e Z+ resta presente con stato zombie', () => {
  const atteso = Math.floor(Date.UTC(2026, 10, 20, 7, 58, 12) / 1000);
  for (const riga of ['Z    Fri Nov 20 07:58:12 2026\n', 'Z+   Fri Nov 20 07:58:12 2026\n']) {
    const r = identity.leggiIdentitaProc(5150, {
      platform: 'darwin',
      kill0: () => {},
      execPs: () => ({ status: 0, stdout: riga }),
    });
    assert.deepEqual(r, { esito: 'presente', nascita: atteso, stato: 'zombie' });
  }
});

test('darwin: ESRCH su kill0 e\' assente senza invocare ps', () => {
  let psChiamato = 0;
  const r = identity.leggiIdentitaProc(99999, {
    platform: 'darwin',
    kill0: () => { throw errConCodice('ESRCH'); },
    execPs: () => { psChiamato += 1; return { status: 0, stdout: '' }; },
  });
  assert.deepEqual(r, { esito: 'assente', nascita: null });
  assert.equal(psChiamato, 0);
  assert.equal(identity.leggiStarttimeProc(99999, {
    platform: 'darwin',
    kill0: () => { throw errConCodice('ESRCH'); },
    execPs: () => { psChiamato += 1; return { status: 0, stdout: '' }; },
  }), null);
  assert.equal(psChiamato, 0);
});

test('darwin: ps exit 1 vuoto e\' assente solo se ricontrollato con ESRCH, altrimenti indeterminata', () => {
  let chiamateKill = 0;
  const rAssente = identity.leggiIdentitaProc(7001, {
    platform: 'darwin',
    kill0: () => {
      chiamateKill += 1;
      if (chiamateKill === 2) throw errConCodice('ESRCH');
    },
    execPs: () => ({ status: 1, stdout: '' }),
  });
  assert.deepEqual(rAssente, { esito: 'assente', nascita: null });
  assert.equal(chiamateKill, 2);

  // Anche con EPERM al ricontrollo (es. demone root) non e' mai assente.
  const rEperm = identity.leggiIdentitaProc(1, {
    platform: 'darwin',
    kill0: () => { throw errConCodice('EPERM'); },
    execPs: () => ({ status: 1, stdout: '' }),
  });
  assert.deepEqual(rEperm, { esito: 'indeterminata', nascita: null });

  // EPERM su kill0 ma ps risponde valido (es. processo root): presente.
  const rRoot = identity.leggiIdentitaProc(1, {
    platform: 'darwin',
    kill0: () => { throw errConCodice('EPERM'); },
    execPs: () => ({ status: 0, stdout: 'Ss   Fri Nov 20 07:58:12 2026\n' }),
  });
  assert.deepEqual(rRoot, {
    esito: 'presente',
    nascita: Math.floor(Date.UTC(2026, 10, 20, 7, 58, 12) / 1000),
  });

  // Processo vivo al ricontrollo dopo ps vuoto -> indeterminata.
  const rVivo = identity.leggiIdentitaProc(7002, {
    platform: 'darwin',
    kill0: () => {},
    execPs: () => ({ status: 1, stdout: '' }),
  });
  assert.deepEqual(rVivo, { esito: 'indeterminata', nascita: null });
});

test('darwin: errori ps, timeout, output malformato o calendario invalido restano indeterminata', () => {
  const casi = [
    () => { throw errConCodice('ENOENT'); },
    () => { throw errConCodice('ETIMEDOUT'); },
    () => ({ status: null, stdout: '', signal: 'SIGKILL' }),
    () => ({ status: 2, stdout: '' }),
    () => ({ status: 0, stdout: 'S Mon Nov 20 07:58:12 2026\n' }),
    () => ({ status: 0, stdout: 'S Foo 20 07:58:12 2026\n' }),
    () => ({ status: 0, stdout: 'S Fri Foo 20 07:58:12 2026\n' }),
    () => ({ status: 0, stdout: 'S Thu Feb 30 07:58:12 2026\n' }),
    () => ({ status: 0, stdout: 'S Thu Apr 31 07:58:12 2026\n' }),
    () => ({ status: 0, stdout: 'S Fri Nov 00 07:58:12 2026\n' }),
    () => ({ status: 0, stdout: 'S Fri Nov 20 25:58:12 2026\n' }),
    () => ({ status: 0, stdout: 'S 2026-11-20T07:58:12Z\n' }),
    () => ({ status: 0, stdout: 'S Nov 20, 2026 07:58:12\n' }),
    () => ({ status: 0, stdout: 'S Fri Nov 20 07:58:12 2026\nS Fri Nov 20 07:58:13 2026\n' }),
    () => 'S Fri Nov 20 07:58:12 2026\n',
  ];
  for (const execPs of casi) {
    assert.deepEqual(
      identity.leggiIdentitaProc(8080, { platform: 'darwin', kill0: () => {}, execPs }),
      { esito: 'indeterminata', nascita: null }
    );
    assert.equal(
      identity.leggiStarttimeProc(8080, { platform: 'darwin', kill0: () => {}, execPs }),
      null
    );
  }
  assert.deepEqual(
    identity.leggiIdentitaProc(-1, { platform: 'darwin', kill0: () => {}, execPs: () => ({ status: 0, stdout: 'S Fri Nov 20 07:58:12 2026\n' }) }),
    { esito: 'indeterminata', nascita: null }
  );
});

test('darwin: memoizzazione di process.pid evita ps ripetuti ed e\' saltata con seam custom', () => {
  let chiamatePs = 0;
  const execPs = () => {
    chiamatePs += 1;
    return { status: 0, stdout: 'S    Fri Nov 20 07:58:12 2026\n' };
  };
  // Con seam custom e senza cacheSelf la memoizzazione viene saltata.
  identity.leggiIdentitaProc(process.pid, { platform: 'darwin', kill0: () => {}, execPs });
  identity.leggiIdentitaProc(process.pid, { platform: 'darwin', kill0: () => {}, execPs });
  assert.equal(chiamatePs, 2);

  // Con slot cacheSelf dedicato: process.pid viene memoizzato alla prima lettura valida.
  chiamatePs = 0;
  const cacheSelf = { valore: null };
  const r1 = identity.leggiIdentitaProc(process.pid, { platform: 'darwin', kill0: () => {}, execPs, cacheSelf });
  const r2 = identity.leggiIdentitaProc(process.pid, { platform: 'darwin', kill0: () => {}, execPs, cacheSelf });
  assert.equal(chiamatePs, 1);
  assert.deepEqual(r2, r1);
  // Mutare il ritorno non sporca la cache.
  r1.nascita = 0;
  assert.equal(
    identity.leggiIdentitaProc(process.pid, { platform: 'darwin', kill0: () => {}, execPs, cacheSelf }).nascita,
    r2.nascita
  );
  // Un altro PID non usa la cache di process.pid.
  identity.leggiIdentitaProc(process.pid + 1, { platform: 'darwin', kill0: () => {}, execPs, cacheSelf });
  assert.equal(chiamatePs, 2);

  // Un esito indeterminato non viene mai memoizzato.
  const cacheErr = { valore: null };
  let tentativi = 0;
  const execFail = () => { tentativi += 1; throw errConCodice('ETIMEDOUT'); };
  assert.equal(identity.leggiIdentitaProc(process.pid, { platform: 'darwin', kill0: () => {}, execPs: execFail, cacheSelf: cacheErr }).esito, 'indeterminata');
  assert.equal(identity.leggiIdentitaProc(process.pid, { platform: 'darwin', kill0: () => {}, execPs: execFail, cacheSelf: cacheErr }).esito, 'indeterminata');
  assert.equal(tentativi, 2);
  assert.equal(cacheErr.valore, null);
});

test('darwin nodo: sysctl UUID maiuscolo normalizzato in minuscolo con pidNs darwin-host e ambiente fisso', () => {
  const invocazioni = [];
  const execSysctl = (bin, args, opts) => {
    invocazioni.push({ bin, args, opts });
    return { status: 0, stdout: `  ${UUID.toUpperCase()}  \n` };
  };
  const failSeChiamato = (nome) => () => { throw new Error(`seam inatteso: ${nome}`); };
  const opzioni = {
    platform: 'darwin',
    execSysctl,
    execPs: failSeChiamato('execPs'),
    kill0: failSeChiamato('kill0'),
  };
  assert.equal(identity.bootIdNodo(opzioni), UUID);
  assert.deepEqual(identity.identitaNodo(opzioni), {
    bootId: UUID,
    pidNamespaceInode: 'darwin-host',
  });
  assert.equal(invocazioni[0].bin, '/usr/sbin/sysctl');
  assert.deepEqual(invocazioni[0].args, ['-n', 'kern.bootsessionuuid']);
  assert.equal(invocazioni[0].opts.env.LC_ALL, 'C');
  assert.equal(invocazioni[0].opts.env.TZ, 'UTC');
  assert.equal(invocazioni[0].opts.env.PATH, '/bin:/usr/bin');
  assert.deepEqual(Object.keys(invocazioni[0].opts.env).sort(), ['LC_ALL', 'PATH', 'TZ']);
  assert.equal(invocazioni[0].opts.timeout, 2000);
});

test('darwin nodo: garbage, exit non zero, segnale, timeout o multi-riga restituiscono null', () => {
  const casi = [
    () => { throw errConCodice('ENOENT'); },
    () => { throw errConCodice('ETIMEDOUT'); },
    () => ({ status: null, stdout: '', signal: 'SIGKILL' }),
    () => ({ status: 1, stdout: `${UUID.toUpperCase()}\n` }),
    () => ({ status: 0, stdout: '' }),
    () => ({ status: 0, stdout: '   \n' }),
    () => ({ status: 0, stdout: 'non-e-un-uuid\n' }),
    () => ({ status: 0, stdout: `${UUID.slice(0, -1)}\n` }),
    () => ({ status: 0, stdout: `${UUID} extra\n` }),
    () => ({ status: 0, stdout: `${UUID}\n${UUID}\n` }),
    () => `${UUID.toUpperCase()}\n`,
  ];
  for (const execSysctl of casi) {
    assert.equal(identity.bootIdNodo({ platform: 'darwin', execSysctl }), null);
    assert.equal(identity.identitaNodo({ platform: 'darwin', execSysctl }), null);
  }
});

test('darwin nodo: memoizzazione bootId esegue sysctl una volta ed e\' saltata con seam custom', () => {
  let chiamate = 0;
  const execSysctl = () => {
    chiamate += 1;
    return { status: 0, stdout: `${UUID.toUpperCase()}\n` };
  };
  // Con seam custom e senza cacheBoot la memoizzazione viene saltata.
  assert.equal(identity.bootIdNodo({ platform: 'darwin', execSysctl }), UUID);
  assert.equal(identity.identitaNodo({ platform: 'darwin', execSysctl }).bootId, UUID);
  assert.equal(chiamate, 2);

  // Con slot cacheBoot dedicato: sysctl viene eseguito una sola volta.
  chiamate = 0;
  const cacheBoot = { valore: null };
  assert.equal(identity.bootIdNodo({ platform: 'darwin', execSysctl, cacheBoot }), UUID);
  assert.deepEqual(identity.identitaNodo({ platform: 'darwin', execSysctl, cacheBoot }), {
    bootId: UUID,
    pidNamespaceInode: 'darwin-host',
  });
  assert.equal(chiamate, 1);

  // Gli errori non vengono mai memoizzati.
  const cacheErr = { valore: null };
  let tentativi = 0;
  const execFail = () => { tentativi += 1; throw errConCodice('ETIMEDOUT'); };
  assert.equal(identity.bootIdNodo({ platform: 'darwin', execSysctl: execFail, cacheBoot: cacheErr }), null);
  assert.equal(identity.identitaNodo({ platform: 'darwin', execSysctl: execFail, cacheBoot: cacheErr }), null);
  assert.equal(tentativi, 2);
  assert.equal(cacheErr.valore, null);
});

test('invarianza nodo: linux e android non invocano sysctl e rifiutano darwin-host come pidNs', () => {
  for (const platform of ['linux', 'android']) {
    let sysctlChiamato = 0;
    const execSysctl = () => { sysctlChiamato += 1; throw new Error('sysctl inatteso'); };
    const fsValido = fsNodo();
    assert.equal(identity.bootIdNodo({ platform, fs: fsValido, execSysctl }), UUID);
    assert.deepEqual(identity.identitaNodo({ platform, fs: fsValido, execSysctl }), {
      bootId: UUID,
      pidNamespaceInode: '4026531836',
    });
    assert.equal(sysctlChiamato, 0);

    // darwin-host non e' mai accettato come pidNs su Linux/Android.
    assert.equal(identity.identitaNodo({ platform, fs: fsNodo({ ino: 'darwin-host' }), execSysctl }), null);
    assert.equal(identity.identitaNodoKernel({ platform, fs: fsNodo({ ino: 'darwin-host' }), execSysctl }), null);
    assert.equal(identity.pidNsValido('darwin-host', platform), false);
    assert.equal(identity.pidNsValido('4026531836', platform), true);
  }
  assert.equal(identity.pidNsValido('darwin-host', 'darwin'), true);
  assert.equal(identity.pidNsValido('4026531836', 'darwin'), false);
  assert.equal(identity.pidNsValido('', 'darwin'), false);
});

test('separazione vl-host-stop: bootIdKernel e identitaNodoKernel restano procfs-only su darwin', () => {
  let sysctlChiamato = 0;
  const execSysctl = () => { sysctlChiamato += 1; return { status: 0, stdout: `${UUID}\n` }; };
  assert.equal(identity.bootIdKernel({ platform: 'darwin', execSysctl }), null);
  assert.equal(identity.identitaNodoKernel({ platform: 'darwin', execSysctl }), null);
  assert.equal(host.bootIdKernel({ platform: 'darwin', execSysctl }), null);
  assert.equal(host.identitaNodoKernel({ platform: 'darwin', execSysctl }), null);
  assert.equal(sysctlChiamato, 0);
});

test('android/Termux: ENOENT su /proc/self/ns/pid usa marcatore android-no-pidns; EACCES resta null', () => {
  const atteso = { bootId: UUID, pidNamespaceInode: 'android-no-pidns' };
  const fsImpl = fsNodo({ errori: { ns: 'ENOENT' } });
  assert.deepEqual(identity.identitaNodo({ platform: 'android', fs: fsImpl }), atteso);
  assert.deepEqual(identity.identitaNodoKernel({ platform: 'android', fs: fsImpl }), atteso);
  assert.deepEqual(fsImpl.letture, [
    ['read', '/proc/sys/kernel/random/boot_id'],
    ['stat', '/proc/self/ns/pid'],
    ['read', '/proc/sys/kernel/random/boot_id'],
    ['stat', '/proc/self/ns/pid'],
  ]);
  // Un file che c'e' si legge come su Linux: l'inode, o nulla se non e' un inode.
  assert.deepEqual(identity.identitaNodo({ platform: 'android', fs: fsNodo({ ino: 0 }) }), null);
  assert.deepEqual(identity.identitaNodo({ platform: 'android', fs: fsNodo({ ino: '4026531836' }) }), null);
  // Solo ENOENT dice che il file non c'e': ogni altro errore lascia il nodo ignoto.
  for (const code of ['EACCES', 'EIO', 'EPERM']) {
    const fsErrore = fsNodo({ errori: { ns: code } });
    assert.equal(identity.identitaNodo({ platform: 'android', fs: fsErrore }), null);
    assert.equal(identity.identitaNodoKernel({ platform: 'android', fs: fsErrore }), null);
  }
  // Senza boot id non c'e' nodo, nemmeno con il marcatore.
  assert.equal(identity.identitaNodo({
    platform: 'android', fs: fsNodo({ errori: { boot: 'EACCES', ns: 'ENOENT' } }),
  }), null);
});

test('linux: ENOENT su /proc/self/ns/pid resta null e rifiuta android-no-pidns', () => {
  const fsImpl = fsNodo({ errori: { ns: 'ENOENT' } });
  assert.equal(identity.identitaNodo({ platform: 'linux', fs: fsImpl }), null);
  assert.equal(identity.identitaNodoKernel({ platform: 'linux', fs: fsImpl }), null);
  assert.equal(identity.pidNsValido('android-no-pidns', 'linux'), false);
  assert.equal(identity.pidNsValido('android-no-pidns', 'darwin'), false);
  assert.equal(identity.pidNsValido('android-no-pidns', 'android'), true);
  // La marca di Android non e' un inode e non e' la marca di Darwin.
  assert.equal(identity.pidNsValido('darwin-host', 'android'), false);
  assert.equal(identity.pidNsValido('4026531836', 'android'), true);
  assert.equal(identity.pidNsValido('4026531836', 'linux'), true);
  assert.equal(identity.pidNsValido('darwin-host', 'darwin'), true);
});

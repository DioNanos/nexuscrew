'use strict';
// La cartella di una cella vl e il socket che vl apre sotto di lei.
//
// Il nome resta <slug>-<hash10> finché il socket di controllo
// (<base>/state/vl/host-v1/server/.vl/control.sock) sta in sun_path della
// piattaforma (107 byte su Linux e Android, 103 su macOS: lo stesso budget
// del socket della lease). Oltre, è <hash10> da solo: su Termux la home è di
// 32 byte, con lo slug `research` il socket viene 113 e vl lo rifiuta (da
// 108), col solo hash 104. La scelta dipende da home, cella e piattaforma,
// mai da ciò che c'è su disco. Qui: i confini in byte, il differenziale con
// la funzione di prima, i lettori che derivano tutto da quella funzione e il
// rifiuto del lancio quando non entra nessun nome.

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  vlCellBaseDir, vlCellSocketFit, vlCellSocketRefusal, ensureVlCellDirs, setVlSocketRefusalExceptionForTestsOnly,
} = require('../lib/fleet/managed.js');
const { socketPathLimit } = require('../lib/fleet/cell-lease-server.js');
const { radiceServer, qualificaAssenzaRadice } = require('../lib/fleet/vl-roots.js');
const {
  decideVlBootstrap, readVlBootstrapClaim, claimDir,
} = require('../lib/fleet/vl-bootstrap-claim.js');
const { CODES, codeOf } = require('../lib/fleet/causes.js');

const SOCKET = path.join('state', 'vl', 'host-v1', 'server', '.vl', 'control.sock');
const CELLE = path.join('.nexuscrew', 'vl-cells');
// Le due home di Termux: profilo principale (32 byte) e di lavoro (35 byte).
const HOME_TERMUX = '/data/data/com.termux/files/home';
const HOME_LAVORO_TERMUX = '/data/user/10/com.termux/files/home';
const OWNER = 'ab'.repeat(16);
const RE_HASH10 = /^[a-f0-9]{10}$/;
const RE_NOME_LUNGO = /^[-a-z0-9]+-[a-f0-9]{10}$/;

// La funzione COM'ERA prima del cambiamento, copia letterale: il nome era
// sempre <slug>-<hash10>. Il differenziale la confronta con la nuova.
function vlCellBaseDirDiPrima(home, ownerInstanceId, cellId) {
  const owner = typeof ownerInstanceId === 'string' && ownerInstanceId ? ownerInstanceId : 'local';
  const id = typeof cellId === 'string' ? cellId : '';
  if (!id || id === '.' || id === '..' || id.includes('/')) throw new Error('unsafe vl cell id');
  const slug = id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'cell';
  const hash = crypto.createHash('sha256').update(`${owner}\0${id}`).digest('hex').slice(0, 10);
  return path.join(home, '.nexuscrew', 'vl-cells', `${slug}-${hash}`);
}

// Una home di ESATTAMENTE `byte` byte, tutti ASCII.
function homeDi(byte) {
  const h = `/${'h'.repeat(byte - 1)}`;
  assert.equal(Buffer.byteLength(h), byte, 'la home di prova ha la lunghezza richiesta');
  return h;
}

const socketSotto = (dir) => Buffer.byteLength(path.join(dir, SOCKET), 'utf8');

// La cartella temporanea di un test e la sua rimozione: solo quella, solo se
// è figlia diretta della tmpdir, col prefisso di questo file e la stessa
// identità (dev e ino) letta alla creazione. Tutto il resto non si tocca.
function cartellaDelTest(t, prefisso) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefisso));
  const st = fs.lstatSync(dir);
  const identita = { dev: st.dev, ino: st.ino };
  t.after(() => {
    if (path.dirname(dir) !== os.tmpdir() || !path.basename(dir).startsWith(prefisso)) return;
    let ora;
    try { ora = fs.lstatSync(dir); } catch (_) { return; }
    if (!ora.isDirectory() || ora.dev !== identita.dev || ora.ino !== identita.ino) return;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// La fotografia di un albero: nome, modo e, per i file, la dimensione. La
// dimensione delle cartelle no: cambia da sola.
function foto(dir) {
  const righe = [];
  const visita = (d, pref) => {
    for (const nome of fs.readdirSync(d).sort()) {
      const p = path.join(d, nome);
      const st = fs.lstatSync(p);
      righe.push(`${pref}${nome}:${st.mode & 0o777}:${st.isDirectory() ? 'd' : st.size}`);
      if (st.isDirectory()) visita(p, `${pref}${nome}/`);
    }
  };
  visita(dir, '');
  return righe.join('\n');
}

// I marcatori espliciti di una run di test, quelli che il runner mette
// nell'ambiente. Il rifiuto non li legge più: stanno qui per provare che,
// presenti o assenti, non cambiano niente.
//
// `conMarcatori` li mette tutti e due per la sola durata, sincrona, di fn.
// `senzaEccezione` toglie, per la stessa durata, l'eccezione che l'harness
// ha iniettato in questo processo: è come nel demone. Entrambi rimettono
// tutto com'era, anche se fn solleva.
function conMarcatori(fn) {
  const aveva = {};
  for (const k of ['NEXUSCREW_TEST_HOME_ROOT', 'NODE_TEST_CONTEXT']) {
    aveva[k] = Object.prototype.hasOwnProperty.call(process.env, k);
  }
  const prima = {
    NEXUSCREW_TEST_HOME_ROOT: process.env.NEXUSCREW_TEST_HOME_ROOT,
    NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
  };
  process.env.NEXUSCREW_TEST_HOME_ROOT = '/radice-di-prova';
  process.env.NODE_TEST_CONTEXT = 'child-v8';
  try {
    return fn();
  } finally {
    for (const k of ['NEXUSCREW_TEST_HOME_ROOT', 'NODE_TEST_CONTEXT']) {
      if (aveva[k]) process.env[k] = prima[k];
      else delete process.env[k];
    }
  }
}

function senzaEccezione(fn) {
  const prima = setVlSocketRefusalExceptionForTestsOnly(null);
  try {
    return fn();
  } finally {
    setVlSocketRefusalExceptionForTestsOnly(prima);
  }
}

// --- Termux ---------------------------------------------------------------

test('Termux: con lo slug il socket supera 107 e la cartella è il solo hash; il socket scende a 104, la chiave resta la stessa', () => {
  assert.equal(Buffer.byteLength(HOME_TERMUX), 32);
  // Con lo slug il socket viene 105 + lunghezza dello slug: `cell` 109,
  // `research` 113, 32 caratteri 137.
  const android = { platform: 'android' };
  const attese = { cell: 109, Research: 113, ['a'.repeat(32)]: 137 };
  for (const [id, byte] of Object.entries(attese)) {
    const prima = vlCellBaseDirDiPrima(HOME_TERMUX, OWNER, id);
    const nome = path.basename(prima);
    assert.equal(socketSotto(prima), byte, `con lo slug: ${id}`);
    assert.ok(socketSotto(prima) > 107, `con lo slug il socket non entra: ${id}`);
    const hash = nome.slice(-10);
    const fit = vlCellSocketFit(HOME_TERMUX, OWNER, id, android);
    assert.deepEqual(fit, {
      ok: true, nome: 'hash', dir: path.join(HOME_TERMUX, CELLE, hash), bytes: 104, limit: 107,
    });
    assert.equal(vlCellBaseDir(HOME_TERMUX, OWNER, id, android), fit.dir, 'la cartella è quella del solo hash');
    assert.equal(hash, path.basename(vlCellBaseDir(HOME_TERMUX, OWNER, id, android)),
      'lo stesso hash di prima: la chiave owner+cella non cambia');
    assert.equal(path.dirname(fit.dir), path.dirname(prima), 'stessa cartella madre');
    assert.equal(socketSotto(fit.dir), 104);
  }
});

test('Termux nel profilo di lavoro (home di 35 byte): col solo hash il socket è di 107, entra di un byte; con lo slug è 116', () => {
  assert.equal(Buffer.byteLength(HOME_LAVORO_TERMUX), 35);
  const prima = vlCellBaseDirDiPrima(HOME_LAVORO_TERMUX, OWNER, 'Research');
  assert.equal(socketSotto(prima), 116);
  const fit = vlCellSocketFit(HOME_LAVORO_TERMUX, OWNER, 'Research', { platform: 'android' });
  assert.equal(fit.nome, 'hash');
  assert.equal(fit.bytes, 107);
  assert.equal(fit.ok, true);
  assert.equal(fit.limit, 107);
});

// --- I confini in byte ------------------------------------------------------

test('confine su Linux (massimo 107): lo slug resta fino a 107, da 108 la cartella è il solo hash; anche il solo hash smette di entrare da 108', () => {
  const linux = { platform: 'linux' };
  // slug `cell` (4 caratteri): home di 30 byte → 107, di 31 → 108.
  const a107 = vlCellSocketFit(homeDi(30), OWNER, 'Cell', linux);
  assert.deepEqual(a107, {
    ok: true, nome: 'slug', dir: vlCellBaseDirDiPrima(homeDi(30), OWNER, 'Cell'), bytes: 107, limit: 107,
  });
  const a108 = vlCellSocketFit(homeDi(31), OWNER, 'Cell', linux);
  assert.equal(a108.nome, 'hash');
  assert.equal(a108.ok, true);
  assert.equal(a108.bytes, 103, 'home di 31 + 72');
  assert.equal(a108.dir, path.join(homeDi(31), CELLE, path.basename(a108.dir)));
  // Solo hash: home di 35 byte → 107, entra; di 36 → 108, non entra.
  const corto107 = vlCellSocketFit(homeDi(35), OWNER, 'Cell', linux);
  assert.equal(corto107.nome, 'hash');
  assert.equal(corto107.bytes, 107);
  assert.equal(corto107.ok, true);
  const corto108 = vlCellSocketFit(homeDi(36), OWNER, 'Cell', linux);
  assert.equal(corto108.nome, 'hash');
  assert.equal(corto108.bytes, 108);
  assert.equal(corto108.ok, false, 'non entra nemmeno col nome corto');
  assert.equal(corto108.limit, 107);
  // La cartella è la stessa, entri o no: chi legge risolve sempre lo stesso percorso.
  assert.equal(vlCellBaseDir(homeDi(36), OWNER, 'Cell', linux), corto108.dir);
  assert.equal(corto108.dir, path.join(homeDi(36), CELLE, path.basename(a108.dir)), 'stesso hash: cambia solo la home');
  // Slug di 32 caratteri, il massimo: home di 2 byte → 107, di 3 → 108.
  const lungo = vlCellSocketFit(homeDi(2), OWNER, 'a'.repeat(32), linux);
  assert.equal(lungo.nome, 'slug');
  assert.equal(lungo.bytes, 107);
  assert.equal(vlCellBaseDir(homeDi(2), OWNER, 'a'.repeat(32), linux), vlCellBaseDirDiPrima(homeDi(2), OWNER, 'a'.repeat(32)));
  const lungo108 = vlCellSocketFit(homeDi(3), OWNER, 'a'.repeat(32), linux);
  assert.equal(lungo108.nome, 'hash');
  assert.equal(lungo108.bytes, 75);
});

test('una home da server Linux (14 byte): ogni slug fino a 20 caratteri resta com\'è, dal 21° la cartella è il solo hash', () => {
  const home = '/home/operator';
  const linux = { platform: 'linux' };
  assert.equal(Buffer.byteLength(home), 14);
  const venti = vlCellSocketFit(home, OWNER, 'a'.repeat(20), linux);
  assert.equal(venti.nome, 'slug');
  assert.equal(venti.bytes, 107);
  assert.equal(venti.dir, vlCellBaseDirDiPrima(home, OWNER, 'a'.repeat(20)));
  const ventuno = vlCellSocketFit(home, OWNER, 'a'.repeat(21), linux);
  assert.equal(ventuno.nome, 'hash');
  assert.equal(ventuno.ok, true);
  assert.equal(ventuno.bytes, 86, 'home di 14 + 72');
  assert.equal(socketSotto(vlCellBaseDirDiPrima(home, OWNER, 'a'.repeat(21))), 108);
});

test('darwin (massimo 103): la soglia scende di 4 byte come il socket della lease; lo stesso slug su Linux resta', () => {
  const darwin = { platform: 'darwin' };
  const linux = { platform: 'linux' };
  assert.equal(socketPathLimit('darwin'), 103);
  assert.equal(socketPathLimit('linux'), 107);
  assert.equal(socketPathLimit('android'), 107);
  // slug `cell`: home di 26 byte → 103 su macOS; di 27 → 104, non entra.
  const a103 = vlCellSocketFit(homeDi(26), OWNER, 'Cell', darwin);
  assert.deepEqual(a103, {
    ok: true, nome: 'slug', dir: vlCellBaseDirDiPrima(homeDi(26), OWNER, 'Cell'), bytes: 103, limit: 103,
  });
  const a104 = vlCellSocketFit(homeDi(27), OWNER, 'Cell', darwin);
  assert.equal(a104.nome, 'hash');
  assert.equal(a104.ok, true);
  assert.equal(a104.bytes, 99);
  assert.equal(a104.limit, 103);
  // La stessa home, lo stesso slug, su Linux: entra ancora col nome lungo.
  assert.equal(vlCellSocketFit(homeDi(27), OWNER, 'Cell', linux).nome, 'slug');
  assert.equal(vlCellSocketFit(homeDi(27), OWNER, 'Cell', linux).bytes, 104);
  // Solo hash su macOS: home di 31 byte → 103; di 32 → 104, non entra.
  const corto103 = vlCellSocketFit(homeDi(31), OWNER, 'Cell', darwin);
  assert.equal(corto103.ok, true);
  assert.equal(corto103.bytes, 103);
  const corto104 = vlCellSocketFit(homeDi(32), OWNER, 'Cell', darwin);
  assert.equal(corto104.ok, false);
  assert.equal(corto104.bytes, 104);
  // Senza seam decide la piattaforma Vera del processo.
  assert.equal(vlCellSocketFit(homeDi(30), OWNER, 'Cell').limit, socketPathLimit());
  if (process.platform === 'linux') {
    assert.deepEqual(vlCellSocketFit(homeDi(27), OWNER, 'Cell'), vlCellSocketFit(homeDi(27), OWNER, 'Cell', linux));
  }
});

// --- Differenziale con la funzione di prima ---------------------------------

test('differenziale: dove lo slug entra il percorso è identico a prima; dove non entra la cartella è il solo hash; due celle mai si fondono', () => {
  const ids = [
    ...Array.from({ length: 32 }, (_, k) => 'a'.repeat(k + 1)),
    'Cell', 'Research', 'cell', 'CELL', 'Cella Prova', 'cella_prova-2', 'ÀÉ', 'é', 'a-b',
    'X'.repeat(40), 'ab '.repeat(20).trim(),
  ];
  const owners = ['local', 'node-1', OWNER, '', null, undefined];
  // Ogni lunghezza di home da 1 a 48 byte, poi home vere e home a byte multipli
  // (i caratteri contano due byte: si misura in byte, non a caratteri).
  const homes = [
    ...Array.from({ length: 48 }, (_, k) => homeDi(k + 1)),
    '/home/operator', '/root', HOME_TERMUX, HOME_LAVORO_TERMUX, '/Users/operator',
    `/home/${'é'.repeat(5)}`, `/a${'ü'.repeat(20)}`,
  ];
  let confronti = 0;
  let conSlug = 0;
  let soloHash = 0;
  let nessuno = 0;
  const distintePrima = new Set();
  // Il confronto è per piattaforma: la stessa cella tiene il nome lungo su
  // Linux e ha il solo hash su macOS, dove il limite è più stretto. Sono due
  // percorsi della stessa cella, non una fusione.
  const distinteDopo = { linux: new Set(), darwin: new Set(), android: new Set() };
  for (const platform of ['linux', 'darwin', 'android']) {
    const limite = socketPathLimit(platform);
    for (const home of homes) {
      for (const owner of owners) {
        for (const id of ids) {
          const dove = `${platform} ${home} ${owner} ${id}`;
          const prima = vlCellBaseDirDiPrima(home, owner, id);
          const nome = path.basename(prima);
          const hash = nome.slice(-10);
          const bytesPrima = socketSotto(prima);
          const entra = bytesPrima <= limite;
          // Oggi il percorso è sempre quello col nome lungo; il nuovo lo
          // tiene finché il socket entra, poi tiene il solo hash.
          const attesa = entra ? prima : path.join(home, CELLE, hash);
          const fit = vlCellSocketFit(home, owner, id, { platform });
          assert.equal(fit.dir, attesa, dove);
          assert.equal(vlCellBaseDir(home, owner, id, { platform }), attesa, dove);
          assert.equal(vlCellBaseDir(home, owner, id, { platform }), vlCellBaseDir(home, owner, id, { platform }),
            `deterministica: ${dove}`);
          assert.equal(fit.limit, limite, dove);
          assert.equal(fit.nome, entra ? 'slug' : 'hash', dove);
          assert.equal(fit.bytes, socketSotto(attesa), dove);
          assert.equal(fit.ok, fit.bytes <= limite, dove);
          assert.equal(path.dirname(attesa), path.join(home, CELLE), `stessa cartella madre di oggi: ${dove}`);
          if (entra) {
            conSlug += 1;
            assert.match(nome, RE_NOME_LUNGO, dove);
            assert.equal(fit.ok, true, `una cella che oggi entra resta valida: ${dove}`);
          } else {
            assert.equal(path.basename(attesa), hash, dove);
            assert.match(hash, RE_HASH10, dove);
            if (fit.ok) soloHash += 1;
            else nessuno += 1;
          }
          distintePrima.add(prima);
          distinteDopo[platform].add(attesa);
          confronti += 1;
        }
      }
    }
  }
  assert.ok(confronti > 40000, `confronti: ${confronti}`);
  assert.ok(conSlug > 5000 && soloHash > 5000 && nessuno > 500,
    `col nome lungo ${conSlug}, col solo hash ${soloHash}, senza nome ${nessuno}`);
  // L'hash10 è di owner+cella: il nome corto conserva tutte le distinzioni
  // che faceva il nome lungo. Due celle non si fondono, su nessuna piattaforma.
  for (const [platform, distinti] of Object.entries(distinteDopo)) {
    assert.equal(distinti.size, distintePrima.size, platform);
  }
});

test('id non sicuri: rifiutati come prima, da tutte le funzioni', () => {
  for (const id of ['', '.', '..', 'a/b', undefined, null, 42]) {
    assert.throws(() => vlCellBaseDirDiPrima('/home/operator', 'local', id), /unsafe vl cell id/);
    assert.throws(() => vlCellBaseDir('/home/operator', 'local', id), /unsafe vl cell id/);
    assert.throws(() => vlCellSocketFit('/home/operator', 'local', id), /unsafe vl cell id/);
    assert.throws(() => vlCellSocketRefusal('/home/operator', 'local', id), /unsafe vl cell id/);
  }
});

// --- Il disco non decide ----------------------------------------------------

test('il disco non decide: la cartella vecchia col nome lungo resta dov\'è, intatta; quella nuova è il solo hash', (t) => {
  const root = cartellaDelTest(t, 'nc-vlcell-');
  const home = path.join(root, 'h'.repeat(44));
  fs.mkdirSync(home, { mode: 0o700 });
  // A secco, prima di ogni cartella: già il solo hash.
  const asciutta = vlCellBaseDir(home, OWNER, 'Research');
  assert.match(path.basename(asciutta), RE_HASH10);
  // Quella che il prodotto scriveva col nome lungo, con ciò che ci lasciava.
  const vecchia = vlCellBaseDirDiPrima(home, OWNER, 'Research');
  assert.notEqual(vecchia, asciutta);
  fs.mkdirSync(path.join(vecchia, 'config', 'vl'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(vecchia, 'state'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(vecchia, 'config', 'vl', 'config.toml'), '[profiles.work]\nmodel = "m-work"\n', { mode: 0o600 });
  fs.writeFileSync(path.join(vecchia, 'config', 'vl', 'selected.toml'), 'profile = "work"\n', { mode: 0o600 });
  const fotoVecchia = foto(vecchia);
  assert.equal(vlCellBaseDir(home, OWNER, 'Research'), asciutta,
    'la cartella vecchia presente non riporta il nome lungo');
  const d = ensureVlCellDirs(home, OWNER, 'Research');
  assert.equal(d.base, asciutta);
  assert.equal(foto(vecchia), fotoVecchia, 'la cartella vecchia non è spostata, cancellata né toccata');
  for (const dir of [d.base, path.join(d.base, 'state'), path.join(d.base, 'data'), path.join(d.base, 'config')]) {
    const st = fs.lstatSync(dir);
    assert.equal(st.isDirectory(), true, dir);
    assert.equal(st.mode & 0o777, 0o700, dir);
  }
  assert.equal(d.env.XDG_STATE_HOME, path.join(asciutta, 'state'));
  assert.equal(d.env.XDG_DATA_HOME, path.join(asciutta, 'data'));
  assert.equal(d.env.XDG_CONFIG_HOME, path.join(asciutta, 'config'));
  assert.equal(d.configVlDir, path.join(asciutta, 'config', 'vl'));
  assert.equal(vlCellBaseDir(home, OWNER, 'Research'), asciutta, 'nemmeno la cartella nuova cambia il nome');
  assert.deepEqual(fs.readdirSync(path.join(home, CELLE)).sort(),
    [path.basename(asciutta), path.basename(vecchia)].sort(), 'le due cartelle convivono');
});

// --- I lettori derivano dalla stessa funzione --------------------------------

test('i lettori derivano dalla stessa funzione: root, catena e claim restano sotto la stessa cartella, anche col solo hash', (t) => {
  // Su Termux, dove nessun slug entra: la root e il socket. Il socket parte
  // dalla base, non dalla root: la root è già state/vl/host-v1.
  const baseTermux = vlCellBaseDir(HOME_TERMUX, OWNER, 'Research');
  assert.match(path.basename(baseTermux), RE_HASH10);
  assert.equal(radiceServer(HOME_TERMUX, OWNER, 'Research'), path.join(baseTermux, 'state', 'vl', 'host-v1'));
  assert.equal(socketSotto(baseTermux), 104);
  assert.equal(path.join(radiceServer(HOME_TERMUX, OWNER, 'Research'), 'server', '.vl', 'control.sock'),
    path.join(baseTermux, SOCKET));
  // Dove lo slug entra, la root è quella di sempre.
  assert.equal(radiceServer('/home/operator', OWNER, 'Research'),
    path.join(vlCellBaseDirDiPrima('/home/operator', OWNER, 'Research'), 'state', 'vl', 'host-v1'));

  // Su una home vera, lunga abbastanza da rendere necessario il solo hash.
  const root = cartellaDelTest(t, 'nc-vlcell-r-');
  const home = path.join(root, 'h'.repeat(44));
  fs.mkdirSync(home, { mode: 0o700 });
  const base = vlCellBaseDir(home, OWNER, 'Research');
  assert.match(path.basename(base), RE_HASH10);
  assert.equal(radiceServer(home, OWNER, 'Research'), path.join(base, 'state', 'vl', 'host-v1'));
  ensureVlCellDirs(home, OWNER, 'Research');
  // La catena della root si qualifica sotto la base attesa: non è «confine».
  const q = qualificaAssenzaRadice(radiceServer(home, OWNER, 'Research'), base);
  assert.equal(q.esito, 'assente', `la root attesa sta sotto la base attesa (${q.code})`);
  assert.equal(claimDir(home, OWNER, 'Research'), path.join(base, 'nc'));
  const chiave = { home, ownerInstanceId: OWNER, cellId: 'Research', launchId: 'aabbccdd11223344' };
  const claim = decideVlBootstrap(chiave);
  assert.equal(claim.eligible, true, claim.reason);
  assert.equal(claim.claimPath, path.join(base, 'nc', 'bootstrap-aabbccdd11223344.json'));
  assert.equal(readVlBootstrapClaim(chiave).launchId, 'aabbccdd11223344');
  assert.deepEqual(fs.readdirSync(path.join(home, CELLE)), [path.basename(base)]);
});

// --- Il rifiuto del lancio --------------------------------------------------

test('rifiuto del lancio: niente se il socket entra; altrimenti VL_SOCKET_PATH_TOO_LONG con i byte misurati; né l\'ambiente né una cfg lo spengono', () => {
  // Come nel demone: nessuna eccezione. L'harness di test ne ha iniettata una
  // in questo processo, qui si toglie per la sola durata di ogni chiamata.
  // Home di 36 byte: il socket col solo hash è di 108, oltre il massimo di ogni piattaforma.
  const rifiuto = senzaEccezione(() => conMarcatori(
    () => vlCellSocketRefusal(homeDi(36), OWNER, 'Cell', { vlSocketPathStrict: false })));
  assert.equal(rifiuto.code, 'VL_SOCKET_PATH_TOO_LONG');
  assert.equal(rifiuto.bytes, 108);
  assert.equal(rifiuto.limit, socketPathLimit());
  assert.match(rifiuto.message, /socket di controllo vl della cella Cell/);
  assert.match(rifiuto.message, /108 byte, massimo \d+/);
  assert.match(rifiuto.message, /avvio rifiutato prima di ogni effetto/);
  // I marcatori di una run di test, presenti nell'ambiente: il rifiuto resta attivo.
  assert.equal(senzaEccezione(() => conMarcatori(() => vlCellSocketRefusal(homeDi(36), OWNER, 'Cell'))).code,
    'VL_SOCKET_PATH_TOO_LONG');
  // Assenti: lo stesso.
  assert.equal(senzaEccezione(() => vlCellSocketRefusal(homeDi(36), OWNER, 'Cell')).code, 'VL_SOCKET_PATH_TOO_LONG');
  // Home di 30 byte: entra (col nome lungo su Linux e Android, col solo hash su macOS).
  assert.equal(senzaEccezione(() => vlCellSocketRefusal(homeDi(30), OWNER, 'Cell')), null);
});

test('rifiuto del lancio: i marcatori di una run di test nell\'ambiente NON lo spengono; lo spegne solo l\'eccezione iniettata dal costruttore dei test, e il nome della cartella resta calcolato per vero', (t) => {
  const lunghissima = homeDi(60);
  // Il nome non conosce rilassamenti: la cartella è il solo hash, e non entra.
  const fit = vlCellSocketFit(lunghissima, OWNER, 'Cell');
  assert.equal(fit.nome, 'hash');
  assert.equal(fit.ok, false);
  // Marcatori presenti, nessuna eccezione: il rifiuto c'è, con i numeri veri.
  const rifiuto = senzaEccezione(() => conMarcatori(() => vlCellSocketRefusal(lunghissima, OWNER, 'Cell')));
  assert.equal(rifiuto.code, 'VL_SOCKET_PATH_TOO_LONG');
  assert.equal(rifiuto.bytes, 132, 'home di 60 + 72');
  assert.equal(rifiuto.limit, socketPathLimit());
  // L'eccezione la mette il test, con una chiamata: era quella dell'harness, in coda si rimette.
  const prima = setVlSocketRefusalExceptionForTestsOnly(() => true);
  t.after(() => setVlSocketRefusalExceptionForTestsOnly(prima));
  assert.equal(vlCellSocketRefusal(lunghissima, OWNER, 'Cell'), null, 'eccezione iniettata: nessun rifiuto');
  assert.equal(vlCellSocketRefusal(homeDi(36), OWNER, 'Cell'), null);
  setVlSocketRefusalExceptionForTestsOnly(() => false);
  assert.equal(vlCellSocketRefusal(lunghissima, OWNER, 'Cell').code, 'VL_SOCKET_PATH_TOO_LONG',
    'una eccezione che risponde false non spegne niente');
  setVlSocketRefusalExceptionForTestsOnly('sì');
  assert.equal(vlCellSocketRefusal(lunghissima, OWNER, 'Cell').code, 'VL_SOCKET_PATH_TOO_LONG',
    'solo una funzione è un\'eccezione, non un valore semplicemente vero');
  // Tolta di nuovo: il rifiuto torna, identico.
  setVlSocketRefusalExceptionForTestsOnly(null);
  assert.deepEqual(vlCellSocketRefusal(lunghissima, OWNER, 'Cell'), rifiuto);
});

test('VL_SOCKET_PATH_TOO_LONG è una causa chiusa: attraversa il gate senza degradare a UNKNOWN', () => {
  assert.ok(CODES.includes('VL_SOCKET_PATH_TOO_LONG'));
  assert.equal(codeOf('VL_SOCKET_PATH_TOO_LONG'), 'VL_SOCKET_PATH_TOO_LONG');
});

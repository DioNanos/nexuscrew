'use strict';
// Assenza della root host reale: host-v1 non si crea. Uno spazio della
// catena che non e' una directory dell'utente, un link o un errore di
// lettura rifiutano. L'impronta cambia se la root compare dopo.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { qualificaAssenzaRadice, stessaImprontaRadice } = require('../lib/fleet/vl-roots.js');
const { verificaCapacitaPeerStop, preparaSondaRadice, pulisciSondaRadice } = require('../lib/fleet/vl-host-stop.js');

function spawnFinto(stdout, code) {
  const visti = [];
  const spawnImpl = (bin, args) => {
    visti.push({ bin, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from(stdout));
      child.emit('close', code);
    });
    return child;
  };
  return { spawnImpl, visti };
}

const STATO_OK = `${JSON.stringify({
  state: 'none',
  peer_identity_support: 'supported',
  capabilities: ['host_peer_identity_v1', 'host_stop_expected_v1'],
})}\n`;

function mondo() {
  const base = fs.mkdtempSync(path.join('/tmp', 'nc-s6h-abs-'));
  const cella = path.join(base, 'cella');
  fs.mkdirSync(path.join(cella, 'state'), { recursive: true, mode: 0o700 });
  fs.chmodSync(base, 0o700);
  fs.chmodSync(cella, 0o700);
  fs.chmodSync(path.join(cella, 'state'), 0o700);
  return { base, cella, root: path.join(cella, 'state', 'vl', 'host-v1') };
}

test('assenza: host-v1 non si crea e vl nasce 0700', () => {
  const w = mondo();
  try {
    const q = qualificaAssenzaRadice(w.root, w.cella);
    assert.equal(q.esito, 'assente');
    assert.equal(fs.existsSync(w.root), false);
    const st = fs.lstatSync(path.join(w.cella, 'state', 'vl'));
    assert.equal(st.isSymbolicLink(), false);
    assert.equal(st.isDirectory(), true);
    assert.equal(st.mode & 0o777, 0o700);
    assert.equal(stessaImprontaRadice(q, qualificaAssenzaRadice(w.root, w.cella)), true);
  } finally {
    fs.rmSync(w.base, { recursive: true, force: true });
  }
});

test('assenza: una root gia presente resta presente', () => {
  const w = mondo();
  try {
    fs.mkdirSync(path.join(w.cella, 'state', 'vl'), { mode: 0o700 });
    fs.mkdirSync(w.root, { mode: 0o700 });
    assert.equal(qualificaAssenzaRadice(w.root, w.cella).esito, 'presente');
  } finally {
    fs.rmSync(w.base, { recursive: true, force: true });
  }
});

test('assenza: link, file e EACCES rifiutano e non riparano', () => {
  const w = mondo();
  try {
    fs.mkdirSync(path.join(w.cella, 'state', 'vl'), { mode: 0o700 });
    fs.symlinkSync('altrove', w.root);
    assert.equal(qualificaAssenzaRadice(w.root, w.cella).code, 'link');
    assert.equal(fs.lstatSync(w.root).isSymbolicLink(), true);
    fs.unlinkSync(w.root);
    fs.writeFileSync(w.root, 'x');
    assert.equal(qualificaAssenzaRadice(w.root, w.cella).code, 'ENOTDIR');
    const e = new Error('no');
    e.code = 'EACCES';
    const via = qualificaAssenzaRadice(w.root, w.cella, { lstat: () => { throw e; } });
    assert.equal(via.esito, 'rifiutata');
    assert.equal(via.code, 'EACCES');
  } finally {
    fs.rmSync(w.base, { recursive: true, force: true });
  }
});

test('assenza: la comparsa della root rompe l impronta', () => {
  const w = mondo();
  try {
    const prima = qualificaAssenzaRadice(w.root, w.cella);
    fs.mkdirSync(w.root, { mode: 0o700 });
    const dopo = qualificaAssenzaRadice(w.root, w.cella);
    assert.equal(prima.esito, 'assente');
    assert.equal(dopo.esito, 'presente');
    assert.equal(stessaImprontaRadice(prima, dopo), false);
  } finally {
    fs.rmSync(w.base, { recursive: true, force: true });
  }
});

test('sonda: root assente usa una directory usa e getta e la ripulisce', async () => {
  const sonda = preparaSondaRadice();
  assert.equal(sonda.ok, true);
  assert.equal(sonda.dir.includes('host-v1'), false);
  assert.notEqual(path.dirname(sonda.dir), '/tmp');
  assert.equal(fs.lstatSync(path.dirname(sonda.dir)).mode & 0o777, 0o700);
  const { spawnImpl, visti } = spawnFinto(STATO_OK, 0);
  const cap = await verificaCapacitaPeerStop({
    bin: '/usr/bin/vl', env: { PATH: '/usr/bin:/bin' }, root: sonda.dir, spawnImpl,
  });
  assert.equal(cap.ok, true);
  assert.deepEqual(visti[0].args, ['host', 'status', '--json', '--server-root', sonda.dir]);
  assert.equal(pulisciSondaRadice(sonda), true);
  assert.equal(fs.existsSync(sonda.dir), false);
});

test('assenza: prefisso file, link intermedio, dangling, modo e uid', () => {
  const w = mondo();
  try {
    const stato = path.join(w.cella, 'state');
    fs.rmSync(stato, { recursive: true, force: true });
    fs.writeFileSync(stato, 'x');
    assert.equal(qualificaAssenzaRadice(w.root, w.cella).code, 'ENOTDIR');
    assert.equal(fs.existsSync(path.join(w.cella, 'state', 'vl')), false);
    fs.unlinkSync(stato);
    fs.mkdirSync(stato, { mode: 0o700 });
    const alt = path.join(w.base, 'alt');
    fs.mkdirSync(alt, { mode: 0o700 });
    const vl = path.join(stato, 'vl');
    fs.symlinkSync(alt, vl);
    assert.equal(qualificaAssenzaRadice(w.root, w.cella).code, 'link');
    assert.equal(fs.lstatSync(vl).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(alt, 'host-v1')), false);
    fs.unlinkSync(vl);
    fs.mkdirSync(vl, { mode: 0o700 });
    fs.symlinkSync('/tmp/inesistente-nc-s6h', w.root);
    assert.equal(qualificaAssenzaRadice(w.root, w.cella).code, 'link');
    fs.unlinkSync(w.root);
    fs.chmodSync(vl, 0o755);
    assert.equal(qualificaAssenzaRadice(w.root, w.cella).code, 'permessi');
    fs.chmodSync(vl, 0o700);
    const reale = fs.lstatSync;
    const estraneo = qualificaAssenzaRadice(w.root, w.cella, {
      lstat: (p) => {
        const st = reale(p);
        if (p !== vl) return st;
        return {
          isSymbolicLink: () => st.isSymbolicLink(),
          isDirectory: () => st.isDirectory(),
          uid: st.uid + 1,
          gid: st.gid,
          mode: st.mode,
          dev: st.dev,
          ino: st.ino,
        };
      },
    });
    assert.equal(estraneo.code, 'permessi');
    assert.equal((reale(vl).mode & 0o777), 0o700);
    const prima = qualificaAssenzaRadice(w.root, w.cella);
    fs.renameSync(vl, path.join(w.base, 'vl-vecchia'));
    fs.mkdirSync(vl, { mode: 0o700 });
    const dopo = qualificaAssenzaRadice(w.root, w.cella);
    assert.equal(prima.esito, 'assente');
    assert.equal(stessaImprontaRadice(prima, dopo), false);
    for (const code of ['EIO', 'ENOTDIR', 'ELOOP']) {
      const e = new Error(code);
      e.code = code;
      const q = qualificaAssenzaRadice(w.root, w.cella, { lstat: () => { throw e; } });
      assert.equal(q.esito, 'rifiutata', code);
      assert.equal(q.code, code);
    }
  } finally {
    fs.rmSync(w.base, { recursive: true, force: true });
  }
});

test('assenza: due celle distinte non si toccano', () => {
  const a = mondo();
  const b = mondo();
  try {
    const qa = qualificaAssenzaRadice(a.root, a.cella);
    const qb = qualificaAssenzaRadice(b.root, b.cella);
    assert.equal(qa.esito, 'assente');
    assert.equal(qb.esito, 'assente');
    assert.equal(fs.existsSync(a.root), false);
    assert.equal(fs.existsSync(b.root), false);
    assert.notEqual(a.root, b.root);
  } finally {
    fs.rmSync(a.base, { recursive: true, force: true });
    fs.rmSync(b.base, { recursive: true, force: true });
  }
});

test('sonda: EIO al primo stat lascia la base e non la cancella', () => {
  let n = 0;
  const prep = preparaSondaRadice({
    lstat: (p) => {
      n += 1;
      if (n === 1) { const e = new Error('io'); e.code = 'EIO'; throw e; }
      return fs.lstatSync(p);
    },
  });
  assert.equal(prep.ok, false);
  assert.equal(prep.code, 'EIO');
  assert.equal(prep.baseDev, undefined);
  assert.equal(fs.existsSync(prep.base), true);
  assert.equal(pulisciSondaRadice(prep), false);
  assert.equal(fs.existsSync(prep.base), true);
  const st = fs.lstatSync(prep.base);
  assert.equal(st.isSymbolicLink(), false);
  assert.equal(st.uid, process.getuid());
  fs.rmSync(prep.base, { recursive: true, force: true });
});

test('sonda: EIO sullo stat del figlio rimuove la base qualificata', () => {
  let n = 0;
  const prep = preparaSondaRadice({
    lstat: (p) => {
      n += 1;
      if (n === 2) { const e = new Error('io'); e.code = 'EIO'; throw e; }
      return fs.lstatSync(p);
    },
  });
  assert.equal(prep.ok, false);
  assert.equal(prep.code, 'EIO');
  assert.ok(prep.baseDev != null);
  assert.equal(fs.existsSync(prep.dir), true);
  assert.equal(pulisciSondaRadice(prep), true);
  assert.equal(fs.existsSync(prep.base), false);
});

test('sonda: rc 1 con JSON plausibile non e una capacita', async () => {
  const { spawnImpl } = spawnFinto(STATO_OK, 1);
  const cap = await verificaCapacitaPeerStop({
    bin: '/usr/bin/vl', env: {}, root: '/tmp/nc-s6h-non-usata', spawnImpl,
  });
  assert.equal(cap.ok, false);
  assert.equal(cap.motivo, 'probe');
});

test('sonda: temp non creabile, pulizia fallita, spawn, timeout, JSON e capacita', async () => {
  const manca = preparaSondaRadice({ mkdtemp: () => { const e = new Error('no'); e.code = 'ENOSPC'; throw e; } });
  assert.equal(manca.ok, false);
  const insicura = preparaSondaRadice({
    mkdtemp: () => '/tmp/nc-s6h-finta',
    lstat: () => ({ isSymbolicLink: () => false, isDirectory: () => true, uid: 0, mode: 0o40755, dev: 1, ino: 1 }),
  });
  assert.equal(insicura.ok, false);
  assert.equal(insicura.code, 'insicura');
  const vera = preparaSondaRadice();
  assert.equal(vera.ok, true);
  fs.rmSync(vera.dir, { recursive: true });
  fs.symlinkSync('/tmp', vera.dir);
  assert.equal(pulisciSondaRadice(vera), false);
  assert.equal(fs.existsSync(vera.base), true);
  fs.unlinkSync(vera.dir);
  fs.rmdirSync(vera.base);
  const rotto = spawnFinto('non-json\n', 0);
  const capRotto = await verificaCapacitaPeerStop({
    bin: '/usr/bin/vl', env: {}, root: '/tmp/x', spawnImpl: rotto.spawnImpl,
  });
  assert.equal(capRotto.motivo, 'probe');
  const senza = spawnFinto(`${JSON.stringify({ state: 'none', peer_identity_support: 'no', capabilities: [] })}\n`, 0);
  const capSenza = await verificaCapacitaPeerStop({
    bin: '/usr/bin/vl', env: {}, root: '/tmp/x', spawnImpl: senza.spawnImpl,
  });
  assert.equal(capSenza.motivo, 'support');
  const boom = () => { throw new Error('spawn'); };
  const capBoom = await verificaCapacitaPeerStop({
    bin: '/usr/bin/vl', env: {}, root: '/tmp/x', spawnImpl: boom,
  });
  assert.equal(capBoom.motivo, 'probe');
  const appeso = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => child.emit('close', null);
    return child;
  };
  const capTempo = await verificaCapacitaPeerStop({
    bin: '/usr/bin/vl', env: {}, root: '/tmp/x', budgetMs: 50, spawnImpl: appeso,
  });
  assert.equal(capTempo.motivo, 'probe');
  assert.equal(capTempo.probe.ucciso, true);
  const grosso = spawnFinto(`${'x'.repeat(65537)}\n`, 0);
  const capTaglio = await verificaCapacitaPeerStop({
    bin: '/usr/bin/vl', env: {}, root: '/tmp/x', spawnImpl: grosso.spawnImpl,
  });
  assert.equal(capTaglio.motivo, 'probe');
  assert.equal(capTaglio.probe.troncato, true);
  const parziale = spawnFinto(`${JSON.stringify({
    state: 'none', peer_identity_support: 'supported', capabilities: ['host_peer_identity_v1'],
  })}\n`, 0);
  const capParziale = await verificaCapacitaPeerStop({
    bin: '/usr/bin/vl', env: {}, root: '/tmp/x', spawnImpl: parziale.spawnImpl,
  });
  assert.equal(capParziale.motivo, 'capacita');
  const viva = preparaSondaRadice();
  assert.equal(pulisciSondaRadice(viva, { rm: () => { throw new Error('no'); } }), false);
  assert.equal(fs.existsSync(viva.dir), true);
  assert.equal(pulisciSondaRadice(viva), true);
  assert.equal(fs.existsSync(viva.dir), false);
});

// --- Regola Android della catena della root (android-chain.js) -------------
// Stesso mondo finto del test del runtime: nessun file scritto. La root sta
// nella home di Termux, sotto la radice dell'app.
const { qualificaRadiceInLettura } = require('../lib/fleet/vl-roots.js');

// La piattaforma si sostituisce sul processo reale e si ripristina in un
// finally: non e' un parametro, perche' in produzione non lo e'.
function conPiattaforma(valore, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: valore, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', desc);
  }
}

const NOSTRO_UID = 10183;
const NOSTRO_GID = 10183;
const ALTRA_APP = 10199;
const APP = '/data/data/com.termux';
const HOME_TERMUX = `${APP}/files/home`;
const CELLA = `${HOME_TERMUX}/.nexuscrew/vl-cells/proprietario/cella`;
const RADICE = `${CELLA}/state/vl/host-v1`;
const ACCETTATA = 'presente/presente';
const RIFIUTATA = 'rifiutata/permessi';

let progressivo = 0;
function voce({ uid, gid, mode }) {
  progressivo += 1;
  return {
    dev: 1, ino: progressivo, uid, gid, mode,
    isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false,
  };
}
const sistema = (mode) => voce({ uid: 1000, gid: 1000, mode });
const nostra = (mode) => voce({ uid: NOSTRO_UID, gid: NOSTRO_GID, mode });

// La catena misurata su un telefono Termux fino alla root della cella.
function mondoRadice(variazioni = {}) {
  const tabella = {
    '/': voce({ uid: 0, gid: 0, mode: 0o755 }),
    '/data': sistema(0o771),
    '/data/data': sistema(0o771),
    [APP]: nostra(0o700),
    [`${APP}/files`]: nostra(0o751),
    [HOME_TERMUX]: nostra(0o700),
    [`${HOME_TERMUX}/.nexuscrew`]: nostra(0o700),
    [`${HOME_TERMUX}/.nexuscrew/vl-cells`]: nostra(0o700),
    [`${HOME_TERMUX}/.nexuscrew/vl-cells/proprietario`]: nostra(0o700),
    [CELLA]: nostra(0o700),
    [`${CELLA}/state`]: nostra(0o700),
    [`${CELLA}/state/vl`]: nostra(0o700),
    [RADICE]: nostra(0o700),
  };
  Object.assign(tabella, variazioni);
  const deps = {
    uid: NOSTRO_UID, gid: NOSTRO_GID,
    lstat: (p) => {
      if (!(p in tabella)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      return tabella[p];
    },
    android: { fsRoot: '/', execPath: `${APP}/files/usr/bin/node`, realpath: (p) => p },
  };
  return { tabella, deps };
}

function esitoRadice(m, radice = RADICE, cella = CELLA) {
  const r = qualificaRadiceInLettura(radice, cella, m.deps);
  return `${r.esito}/${r.code}`;
}

// La regola com'era prima della regola Android: copia letterale di
// directoryFidata di vl-roots.js per le cartelle non private. E' l'oracolo
// del differenziale.
function regolaVecchia(st, uid, gid) {
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  const mode = st.mode & 0o777;
  if (st.uid !== 0 && st.uid !== uid) return false;
  const sticky = (st.mode & 0o1000) !== 0 && (st.uid === 0 || st.uid === uid);
  if ((mode & 0o022) !== 0 && !sticky) return false;
  if (st.uid === uid) return (mode & 0o100) !== 0;
  if (st.gid === gid) return (mode & 0o010) !== 0;
  return (mode & 0o001) !== 0;
}

// La regola di sistema, detta in un altro modo: l'oracolo del differenziale
// su Android (vale solo per gli antenati sopra la radice dell'app).
function regolaDiSistema(st) {
  return st.uid === 1000 && (st.mode & 0o002) === 0
    && ((st.mode & 0o020) === 0 || st.gid === 1000);
}

// Tutti i modi da 0 a 07777 per uid {root, nostro, sistema, altra app} e gid
// {nostro, sistema, altro}, applicati ai tre antenati sopra la radice
// dell'app: l'unica zona dove la regola nuova puo' agire.
const UIDS = [0, NOSTRO_UID, 1000, ALTRA_APP];
const GIDS = [NOSTRO_GID, 1000, 1040];
const CONFRONTI = 4096 * UIDS.length * GIDS.length;
function matriceRadice(piattaforma, accetta) {
  let accettate = 0;
  conPiattaforma(piattaforma, () => {
    for (let mode = 0; mode <= 0o7777; mode += 1) {
      for (const uid of UIDS) {
        for (const gid of GIDS) {
          const v = voce({ uid, gid, mode });
          const r = esitoRadice(mondoRadice({ '/': v, '/data': v, '/data/data': v }));
          const si = accetta(v);
          if (si) accettate += 1;
          if (r !== (si ? ACCETTATA : RIFIUTATA)) {
            assert.fail(`modo ${mode.toString(8)} uid ${uid} gid ${gid}: ${r}`);
          }
        }
      }
    }
  });
  return accettate;
}

test("android: la catena di Termux accetta la radice della cella", () => {
  conPiattaforma('android', () => {
    const m = mondoRadice();
    assert.equal(esitoRadice(m), ACCETTATA);
    // Anche nella forma che prepara: con tutto presente non crea nulla.
    const prepara = qualificaAssenzaRadice(RADICE, CELLA, { ...m.deps, mkdir: () => { assert.fail('mkdir'); } });
    assert.equal(prepara.esito, 'presente');
  });
});

test("android: un antenato con un uid che non e' quello dell'app rifiuta la radice", () => {
  conPiattaforma('android', () => {
    for (const uid of [1001, 2000, 9999, ALTRA_APP]) {
      for (const p of ['/data', '/data/data']) {
        const r = esitoRadice(mondoRadice({ [p]: voce({ uid, gid: 1000, mode: 0o771 }) }));
        assert.equal(r, RIFIUTATA, `${p} uid ${uid}`);
      }
    }
  });
});

test('android: un antenato di sistema scrivibile da altri rifiuta la radice, anche con lo sticky bit', () => {
  conPiattaforma('android', () => {
    for (const mode of [0o773, 0o1777]) {
      for (const p of ['/data', '/data/data']) {
        const r = esitoRadice(mondoRadice({ [p]: sistema(mode) }));
        assert.equal(r, RIFIUTATA, `${p} modo ${mode.toString(8)}`);
      }
    }
  });
});

test("android: una cartella di sistema sotto la radice dell'app rifiuta la radice", () => {
  conPiattaforma('android', () => {
    for (const p of [`${HOME_TERMUX}/.nexuscrew`, `${CELLA}/state`]) {
      assert.equal(esitoRadice(mondoRadice({ [p]: sistema(0o700) })), RIFIUTATA, p);
    }
  });
});

test('linux: la regola resta spenta con antenato uid 1000', () => {
  // Il seam che su Android disegna il contesto, piattaforma dichiarata
  // compresa, qui non attiva nulla.
  const m = mondoRadice();
  m.deps.android.platform = 'android';
  conPiattaforma('linux', () => {
    assert.equal(esitoRadice(m), RIFIUTATA);
  });
});

test("android: le cartelle private non prendono mai la regola di sistema", () => {
  conPiattaforma('android', () => {
    // Una base della cella SOPRA la radice dell'app e di sistema: e' privata,
    // e la regola non la tocca.
    const base = '/data';
    const radice = `${base}/state/vl/host-v1`;
    const m = mondoRadice({
      [`${base}/state`]: nostra(0o700),
      [`${base}/state/vl`]: nostra(0o700),
      [radice]: nostra(0o700),
    });
    assert.equal(esitoRadice(m, radice, base), RIFIUTATA);
  });
});

test('differenziale linux sulla root: nuovo uguale a vecchio su tutti i modi, uid e gid', () => {
  const accettate = matriceRadice('linux', (v) => regolaVecchia(v, NOSTRO_UID, NOSTRO_GID));
  // La matrice e' tutta percorsa e non e' vuota da nessuna delle due parti.
  assert.equal(accettate > 0 && accettate < CONFRONTI, true);
});

test('differenziale android sulla root: nuovo uguale a vecchio o alla regola di sistema, niente di piu', () => {
  let soloSistema = 0;
  const accettate = matriceRadice('android', (v) => {
    const vecchia = regolaVecchia(v, NOSTRO_UID, NOSTRO_GID);
    const nuova = regolaDiSistema(v);
    if (!vecchia && nuova) soloSistema += 1;
    return vecchia || nuova;
  });
  assert.equal(accettate > 0 && accettate < CONFRONTI, true);
  // Le combinazioni in piu' rispetto a prima sono tutte uid 1000: meta' dei
  // modi senza o+w con gid 1000 (2048), un quarto anche senza g+w con gli
  // altri due gid (1024 ciascuno).
  assert.equal(soloSistema, 2048 + 1024 + 1024);
});

// --- Sonda di capacita' su Android: base nella cartella temporanea dell'app ---
// Qui il mondo e' vero: directory e file creati sotto la TMPDIR del test.
const osSonda = require('node:os');

// Un prefisso d'app vero sotto una radice di prova corta: la cartella
// temporanea e' nostra e 0700, il runtime e' un file vero, quindi il suo
// percorso reale si risolve davvero.
function mondoApp(t) {
  const root = fs.mkdtempSync(path.join(osSonda.tmpdir(), 'nc-root-absence-'));
  const usr = path.join(root, 'data', 'data', 'com.termux', 'files', 'usr');
  const tmp = path.join(usr, 'tmp');
  // Un test rosso puo' lasciare la cartella a modo 0000: prima si riapre.
  t.after(() => {
    try { fs.chmodSync(tmp, 0o700); } catch (_) { /* gia' rimossa o non e' una directory */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  });
  fs.mkdirSync(path.join(usr, 'bin'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmp, { mode: 0o700 });
  fs.chmodSync(tmp, 0o700);
  const node = path.join(usr, 'bin', 'node');
  fs.writeFileSync(node, '');
  return { root, usr, tmp, node, android: { fsRoot: root, execPath: node } };
}

// La stessa voce di lstat con un altro proprietario.
function conUid(st, uid) {
  const copia = Object.create(Object.getPrototypeOf(st), Object.getOwnPropertyDescriptors(st));
  copia.uid = uid;
  return copia;
}

// I seam di scrittura e di rimozione dei test con filesystem vero: rifiutano
// PRIMA di ogni effetto ogni percorso fuori dalla fixture di quel mondo,
// poi fanno la cosa vera. Una regressione che scelga la base dell'host (su
// Android '/tmp', che non e' nostro) si ferma qui, prima di scrivere.
// Dentro lo e' un percorso che: com'e' scritto sta sotto la radice della
// fixture e non e' lei; non passa per nessun link, dalla radice in giu'; e
// il suo genitore che esiste, risolto davvero, sta sotto la radice reale
// della fixture. Il solo confronto del percorso scritto non basta: un link
// intermedio porta fuori senza cambiare una virgola. Un percorso scritto con
// una componente '.' o '..' e' rifiutato prima di essere normalizzato, e
// l'operazione gira sul percorso controllato, mai su quello ricevuto. I
// percorsi rifiutati restano in `rifiutati`.
function recinto(m) {
  const rifiutati = [];
  const radice = path.resolve(String(m.root));
  // La radice reale della fixture: com'e' sul disco, coi link risolti. Se
  // non c'e', o e' lei un link, niente puo' stare dentro.
  let radiceReale = null;
  try {
    if (!fs.lstatSync(radice).isSymbolicLink()) radiceReale = fs.realpathSync(radice);
  } catch (_) { /* resta null */ }
  const sotto = (di, p) => {
    const rel = path.relative(di, p);
    return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  const dentro = (p, cosa) => {
    const rifiuta = (perche) => {
      rifiutati.push([cosa, String(p)]);
      const e = new Error(`${cosa} fuori dalla fixture (${perche}): ${p}`);
      e.code = 'FUORI_DALLA_FIXTURE';
      throw e;
    };
    // Prima di qualunque normalizzazione: un percorso scritto con una
    // componente '.' o '..' e' rifiutato com'e'. path.resolve la toglierebbe
    // sulla carta, ma chi lo esegue lo risolve attraversando i link, e la
    // componente sparita e' quella che porta fuori.
    if (String(p).split(path.sep).some((parte) => parte === '.' || parte === '..')) {
      rifiuta('componente . o ..');
    }
    const pieno = path.resolve(String(p));
    const rel = path.relative(radice, pieno);
    if (rel === '' || !sotto(radice, pieno)) rifiuta('percorso');
    // Nessun componente, dalla radice in giu', e' un link: si guardano
    // quelli che esistono, fino al primo che manca.
    let cur = radice;
    for (const parte of rel.split(path.sep)) {
      cur = path.join(cur, parte);
      let st;
      try { st = fs.lstatSync(cur); } catch (e) {
        if (e && e.code === 'ENOENT') break;
        rifiuta((e && e.code) || 'stat');
      }
      if (st.isSymbolicLink()) rifiuta(`link: ${cur}`);
    }
    // Il genitore che esiste, risolto davvero, sta sotto la radice reale.
    if (!radiceReale) rifiuta('radice della fixture non risolvibile');
    let reale = null;
    for (let at = pieno; ; at = path.dirname(at)) {
      try { reale = fs.realpathSync(at); break; } catch (e) {
        if (!e || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) rifiuta((e && e.code) || 'realpath');
      }
      if (path.dirname(at) === at) break;
    }
    if (reale === null || !sotto(radiceReale, reale)) rifiuta('destinazione reale');
    // L'operazione gira sul percorso controllato, non su quello ricevuto.
    return pieno;
  };
  return {
    rifiutati,
    mkdtemp: (p) => fs.mkdtempSync(dentro(p, 'mkdtemp')),
    mkdir: (p) => fs.mkdirSync(dentro(p, 'mkdir'), { mode: 0o700 }),
    rm: (p) => fs.rmSync(dentro(p, 'rm'), { recursive: true, force: false }),
  };
}

test('android: i seam rifiutano prima di ogni effetto un percorso fuori dalla fixture, in scrittura e in rimozione', (t) => {
  const m = mondoApp(t);
  // Un recinto che non contiene la cartella temporanea dell'app: per il
  // codice sotto prova e' come se la base scelta stesse fuori dalla fixture.
  const altra = recinto({ root: path.join(m.root, 'fuori-dal-mondo') });
  conPiattaforma('android', () => {
    const p = preparaSondaRadice({ android: m.android, ...altra });
    assert.equal(p.ok, false);
    assert.equal(p.code, 'FUORI_DALLA_FIXTURE');
    assert.deepEqual(altra.rifiutati, [['mkdtemp', path.join(m.tmp, 'nc-vl-cap-')]]);
    assert.deepEqual(fs.readdirSync(m.tmp), [], 'niente scritto');
    // Con il recinto giusto la base nasce; la pulizia con quello sbagliato
    // la rifiuta e la base resta; con quello giusto la toglie.
    const giusto = recinto(m);
    const base = preparaSondaRadice({ android: m.android, ...giusto });
    assert.equal(base.ok, true, JSON.stringify(base));
    assert.equal(pulisciSondaRadice(base, altra), false);
    assert.deepEqual(altra.rifiutati, [
      ['mkdtemp', path.join(m.tmp, 'nc-vl-cap-')],
      ['rm', base.base],
    ]);
    assert.equal(fs.lstatSync(base.base).isDirectory(), true, 'niente tolto');
    assert.equal(pulisciSondaRadice(base, giusto), true);
    assert.equal(fs.existsSync(base.base), false);
  });
});

test('android: i seam rifiutano prima di ogni effetto un percorso che passa per un link, anche se com\'e\' scritto sta dentro la fixture', (t) => {
  const m = mondoApp(t);
  // Fuori dalla fixture, ma del test: una cartella sorella della radice.
  const fuori = fs.mkdtempSync(path.join(osSonda.tmpdir(), 'nc-root-outer-'));
  t.after(() => { try { fs.rmSync(fuori, { recursive: true, force: true }); } catch (_) {} });
  const vittima = path.join(fuori, 'vittima');
  fs.mkdirSync(vittima, { mode: 0o700 });
  // Un link dentro la fixture verso fuori: per il solo confronto del
  // percorso scritto ogni percorso che ci passa sta dentro la fixture.
  const via = path.join(m.root, 'data', 'via');
  fs.symlinkSync(fuori, via);
  const r = recinto(m);
  const tentativi = [
    ['mkdtemp', () => r.mkdtemp(path.join(via, 'nc-vl-cap-'))],
    ['mkdir', () => r.mkdir(path.join(via, 'nuova'))],
    ['rm', () => r.rm(path.join(via, 'vittima'))],
  ];
  for (const [cosa, tenta] of tentativi) {
    assert.throws(tenta, (e) => !!e && e.code === 'FUORI_DALLA_FIXTURE', cosa);
  }
  assert.deepEqual(r.rifiutati.map(([cosa]) => cosa), ['mkdtemp', 'mkdir', 'rm']);
  assert.deepEqual(fs.readdirSync(fuori), ['vittima'], 'fuori dalla fixture niente e\' scritto né tolto');
  // L'ultimo pezzo del percorso, se e' un link, e' un componente anche lui.
  assert.throws(() => r.rm(via), (e) => !!e && e.code === 'FUORI_DALLA_FIXTURE');
  // Un link che resta dentro la fixture e' rifiutato lo stesso: e' un link.
  const interno = path.join(m.root, 'data', 'interno');
  fs.symlinkSync(m.tmp, interno);
  assert.throws(() => r.mkdir(path.join(interno, 'nuova')), (e) => !!e && e.code === 'FUORI_DALLA_FIXTURE');
  assert.deepEqual(fs.readdirSync(m.tmp), []);
  // Senza link, un percorso dentro la fixture resta aperto.
  const aperta = path.join(m.root, 'data', 'aperta');
  fs.mkdirSync(aperta);
  r.mkdir(path.join(aperta, 'nuova'));
  assert.equal(fs.lstatSync(path.join(aperta, 'nuova')).isDirectory(), true);
});

test('android: i seam rifiutano prima di ogni effetto un percorso scritto con una componente . o .., anche dove la normalizzazione la toglierebbe', (t) => {
  const m = mondoApp(t);
  // Fuori dalla fixture, ma del test: la stessa vittima, raggiungibile da un
  // link che sta dentro.
  const fuori = fs.mkdtempSync(path.join(osSonda.tmpdir(), 'nc-root-outer-'));
  t.after(() => { try { fs.rmSync(fuori, { recursive: true, force: true }); } catch (_) {} });
  const vittima = path.join(fuori, 'vittima');
  fs.mkdirSync(vittima, { mode: 0o700 });
  const via = path.join(m.root, 'data', 'via');
  fs.symlinkSync(fuori, via);
  const aperta = path.join(m.root, 'data', 'aperta');
  fs.mkdirSync(aperta);
  const r = recinto(m);
  // Scritti a mano, senza path.join, che levrebbe '.' e '..' subito: sulla
  // carta stanno dentro la fixture, eseguiti attraversano il link ed escono.
  const colPadre = [via, '..', path.basename(fuori), 'vittima'].join(path.sep);
  const colPunto = [aperta, '.', 'nuova'].join(path.sep);
  const tentativi = [
    ['mkdtemp', [colPadre, 'nc-vl-cap-'].join(path.sep)],
    ['mkdir', colPunto],
    ['rm', colPadre],
  ];
  for (const [cosa, p] of tentativi) {
    assert.throws(() => r[cosa](p), (e) => !!e && e.code === 'FUORI_DALLA_FIXTURE' && /componente/.test(e.message), cosa);
  }
  assert.deepEqual(r.rifiutati, tentativi);
  assert.deepEqual(fs.readdirSync(vittima), [], 'fuori dalla fixture niente e\' scritto né tolto');
  assert.deepEqual(fs.readdirSync(aperta), [], 'dentro la fixture niente e\' scritto');
  // Un nome che inizia per punto ma non e' '.' resta un nome come gli altri.
  r.mkdir(path.join(aperta, '.nascosta'));
  assert.equal(fs.lstatSync(path.join(aperta, '.nascosta')).isDirectory(), true);
});

test("android: la base della sonda nasce nella cartella temporanea dell'app e la pulizia tocca solo lei", (t) => {
  const m = mondoApp(t);
  const fratello = path.join(m.tmp, 'altronde');
  fs.mkdirSync(fratello, { mode: 0o700 });
  conPiattaforma('android', () => {
    const p = preparaSondaRadice({ android: m.android, ...recinto(m) });
    assert.equal(p.ok, true, JSON.stringify(p));
    assert.equal(path.dirname(p.base), m.tmp);
    assert.match(path.basename(p.base), /^nc-vl-cap-/);
    assert.equal(path.dirname(p.dir), p.base);
    assert.equal(fs.lstatSync(p.dir).mode & 0o777, 0o700);
    assert.equal(pulisciSondaRadice(p, recinto(m)), true);
    assert.equal(fs.existsSync(p.base), false);
    // La cartella temporanea e cio' che non e' della sonda restano.
    assert.equal(fs.statSync(m.tmp).isDirectory(), true);
    assert.deepEqual(fs.readdirSync(m.tmp), ['altronde']);
  });
});

test("android: TMPDIR e PREFIX nell'ambiente non decidono la base della sonda", (t) => {
  const m = mondoApp(t);
  const altra = path.join(m.root, 'altro-tmp');
  fs.mkdirSync(altra, { mode: 0o700 });
  const prima = { TMPDIR: process.env.TMPDIR, PREFIX: process.env.PREFIX };
  process.env.TMPDIR = altra;
  process.env.PREFIX = m.usr;
  try {
    conPiattaforma('android', () => {
      const p = preparaSondaRadice({ android: m.android, ...recinto(m) });
      assert.equal(p.ok, true, JSON.stringify(p));
      assert.equal(path.dirname(p.base), m.tmp);
      assert.equal(pulisciSondaRadice(p, recinto(m)), true);
    });
  } finally {
    process.env.TMPDIR = prima.TMPDIR;
    if (prima.PREFIX === undefined) delete process.env.PREFIX; else process.env.PREFIX = prima.PREFIX;
  }
  assert.deepEqual(fs.readdirSync(altra), []);
});

test('android: una cartella temporanea scrivibile da gruppo o da altri rifiuta la sonda', (t) => {
  const m = mondoApp(t);
  conPiattaforma('android', () => {
    for (const mode of [0o770, 0o777, 0o775, 0o771]) {
      fs.chmodSync(m.tmp, mode);
      const p = preparaSondaRadice({ android: m.android, ...recinto(m) });
      assert.equal(p.ok, false, mode.toString(8));
      assert.equal(p.code, 'insicura', mode.toString(8));
      assert.deepEqual(fs.readdirSync(m.tmp), []);
    }
    // Senza scrittura per gruppo e altri la sonda si prepara.
    fs.chmodSync(m.tmp, 0o750);
    const p = preparaSondaRadice({ android: m.android, ...recinto(m) });
    assert.equal(p.ok, true, JSON.stringify(p));
    assert.equal(pulisciSondaRadice(p, recinto(m)), true);
  });
});

test('android: una cartella temporanea non nostra rifiuta la sonda', (t) => {
  const m = mondoApp(t);
  const reale = fs.lstatSync;
  conPiattaforma('android', () => {
    // L'uid reale del processo sta fuori: su un host dove e' 1000 la cartella
    // sarebbe davvero nostra.
    for (const uid of [0, 1000, NOSTRO_UID].filter((u) => u !== process.getuid())) {
      const lstat = (p) => (p === m.tmp ? conUid(reale(p), uid) : reale(p));
      const p = preparaSondaRadice({ android: m.android, lstat, ...recinto(m) });
      assert.equal(p.ok, false, `uid ${uid}`);
      assert.equal(p.code, 'insicura', `uid ${uid}`);
      assert.deepEqual(fs.readdirSync(m.tmp), []);
    }
  });
});

test('android: un link o un file al posto della cartella temporanea rifiuta la sonda', (t) => {
  const m = mondoApp(t);
  const vera = path.join(m.root, 'vera');
  fs.mkdirSync(vera, { mode: 0o700 });
  conPiattaforma('android', () => {
    fs.rmSync(m.tmp, { recursive: true });
    fs.symlinkSync(vera, m.tmp);
    let p = preparaSondaRadice({ android: m.android, ...recinto(m) });
    assert.equal(p.ok, false);
    assert.equal(p.code, 'insicura');
    fs.unlinkSync(m.tmp);
    fs.writeFileSync(m.tmp, 'x');
    fs.chmodSync(m.tmp, 0o700);
    p = preparaSondaRadice({ android: m.android, ...recinto(m) });
    assert.equal(p.ok, false);
    assert.equal(p.code, 'insicura');
    assert.deepEqual(fs.readdirSync(vera), []);
  });
});

test('android: una cartella temporanea assente rifiuta la sonda senza crearla', (t) => {
  const m = mondoApp(t);
  conPiattaforma('android', () => {
    fs.rmdirSync(m.tmp);
    const p = preparaSondaRadice({ android: m.android, ...recinto(m) });
    assert.equal(p.ok, false);
    assert.equal(p.code, 'ENOENT');
    assert.equal(fs.existsSync(m.tmp), false);
  });
});

// La funzione com'era prima della base Android: copia letterale di
// preparaSondaRadice con '/tmp' fisso. E' l'oracolo del differenziale.
function vecchiaPrepara(deps = {}) {
  const lstat = deps.lstat || fs.lstatSync;
  const mkdtemp = deps.mkdtemp || ((p) => fs.mkdtempSync(p));
  const mkdir = deps.mkdir || ((p) => fs.mkdirSync(p, { mode: 0o700 }));
  const uid = process.getuid();
  const privata = (x) => !!x && !x.isSymbolicLink() && x.isDirectory()
    && x.uid === uid && (x.mode & 0o777) === 0o700;
  let base;
  try { base = mkdtemp(path.join('/tmp', 'nc-vl-cap-')); }
  catch (e) { return { ok: false, code: (e && e.code) || 'mkdir' }; }
  let bst;
  try { bst = lstat(base); }
  catch (e) { return { ok: false, code: (e && e.code) || 'stat', base, residuo: base }; }
  if (!privata(bst)) return { ok: false, code: 'insicura', base, dir: base };
  const dir = path.join(base, 'r');
  try { mkdir(dir, { mode: 0o700 }); }
  catch (e) { return { ok: false, code: (e && e.code) || 'mkdir', base, dir, baseDev: bst.dev, baseIno: bst.ino }; }
  let st;
  try { st = lstat(dir); }
  catch (e) { return { ok: false, code: (e && e.code) || 'stat', base, dir, baseDev: bst.dev, baseIno: bst.ino }; }
  if (!privata(st)) return { ok: false, code: 'insicura', base, dir, baseDev: bst.dev, baseIno: bst.ino };
  return { ok: true, dir, dev: st.dev, ino: st.ino, base, baseDev: bst.dev, baseIno: bst.ino };
}

// Di un esito contano l'esito, il codice e, se la sonda e' pronta, dove sta
// la base e com'e' fatta la root: i nomi casuali della mkdtemp no. Il modo si
// legge dallo stesso filesystem che la sonda ha usato, non dal disco.
function normaSonda(p, lstat) {
  return {
    ok: p.ok, code: p.code,
    cartella: p.ok ? path.dirname(p.base) : null,
    modo: p.ok ? lstat(p.dir).mode & 0o777 : null,
  };
}

// Un filesystem in memoria con le sole risposte che il differenziale deve
// distinguere: tipo, uid, modo, dev e inode. Nessuna cartella vera: 2048 giri
// per due non possono passare dal /tmp reale. Il rm finto registra ogni
// percorso e LANCIA se esce dalla base attesa, cosi' una pulizia sbagliata non
// resta silenziosa (pulisciSondaRadice cattura il lancio: la prova e' la lista).
function fsInMemoria(radice = '/tmp') {
  const nodi = new Map();
  const chiamate = { mkdtemp: [], mkdir: [], rm: [] };
  let ino = 0;
  const errore = (code, p) => { const e = new Error(`${code}: ${p}`); e.code = code; return e; };
  nodi.set(radice, { dir: true, link: false, uid: process.getuid(), mode: 0o700, dev: 1, ino: ++ino });
  return {
    nodi, chiamate,
    impostaRadice(agg) {
      const n = nodi.get(radice);
      if (agg.mode != null) n.mode = agg.mode;
      if (agg.uid != null) n.uid = agg.uid;
    },
    lstat(p) {
      const n = nodi.get(p);
      if (!n) throw errore('ENOENT', p);
      return {
        isSymbolicLink: () => n.link === true,
        isDirectory: () => n.dir === true,
        uid: n.uid, mode: n.mode, dev: n.dev, ino: n.ino,
      };
    },
    mkdtemp(prefisso) {
      const numero = ++ino;
      const p = `${prefisso}${String(numero).padStart(6, '0')}`;
      nodi.set(p, { dir: true, link: false, uid: process.getuid(), mode: 0o700, dev: 1, ino: numero });
      chiamate.mkdtemp.push(p);
      return p;
    },
    mkdir(p, opts) {
      if (nodi.has(p)) throw errore('EEXIST', p);
      nodi.set(p, { dir: true, link: false, uid: process.getuid(), mode: (opts && opts.mode) || 0o700, dev: 1, ino: ++ino });
      chiamate.mkdir.push(p);
    },
    rm(p) {
      chiamate.rm.push(p);
      if (!p.startsWith(`${radice}${path.sep}nc-vl-cap-`)) throw new Error(`rm fuori dalla base attesa: ${p}`);
      nodi.delete(p);
    },
  };
}

test('differenziale linux della sonda: nuovo uguale a vecchio su tutti i modi e uid della cartella Android', (t) => {
  const m = mondoApp(t);
  // Cio' che il /tmp vero contiene PRIMA: se il differenziale toccasse il disco,
  // il confronto dopo lo vedrebbe.
  const basiPrima = fs.readdirSync('/tmp').filter((n) => n.startsWith('nc-vl-cap-')).sort();
  const ude = fsInMemoria('/tmp');
  let confronti = 0;
  conPiattaforma('linux', () => {
    for (let mode = 0; mode <= 0o777; mode += 1) {
      for (const uid of [null, 0, 1000, NOSTRO_UID]) {
        // Il modo e l'uid della cartella che la sonda controlla: la radice finta,
        // non la cartella Android (che su linux non entra in gioco).
        ude.impostaRadice({ mode, uid: uid === null ? process.getuid() : uid });
        const deps = { lstat: ude.lstat, mkdtemp: ude.mkdtemp, mkdir: ude.mkdir };
        const nuova = preparaSondaRadice({ android: m.android, ...deps });
        const vecchia = vecchiaPrepara(deps);
        confronti += 1;
        const a = JSON.stringify(normaSonda(nuova, ude.lstat));
        const b = JSON.stringify(normaSonda(vecchia, ude.lstat));
        if (a !== b) assert.fail(`modo ${mode.toString(8)} uid ${uid}: ${a} != ${b}`);
        const pulisci = { lstat: ude.lstat, rm: ude.rm };
        if (nuova.ok) assert.equal(pulisciSondaRadice(nuova, pulisci), true);
        if (vecchia.ok) assert.equal(pulisciSondaRadice(vecchia, pulisci), true);
      }
    }
  });
  assert.equal(confronti, 512 * 4);
  // Il rm e' passato solo da basi nc-vl-cap-* dentro la radice finta.
  assert.ok(ude.chiamate.rm.length > 0, 'la pulizia deve passare dal rm finto');
  const fuori = ude.chiamate.rm.find((p) => !p.startsWith('/tmp/nc-vl-cap-'));
  assert.equal(fuori, undefined, `rm fuori dalla base attesa: ${fuori}`);
  // Il filesystem vero non e' stato toccato: nessuna base nuova, nessuna tolta.
  const basiDopo = fs.readdirSync('/tmp').filter((n) => n.startsWith('nc-vl-cap-')).sort();
  assert.deepEqual(basiDopo, basiPrima, 'il differenziale non deve creare ne togliere nulla nel /tmp vero');
  // La cartella Android non e' mai stata toccata.
  assert.deepEqual(fs.readdirSync(m.tmp), []);
});

'use strict';
// Regola Android della catena del runtime (android-chain.js, usata da
// qualifica): su Android si accetta in piu' SOLO un antenato di sistema
// strettamente sopra la radice dell'app; fuori da Android nulla cambia.
//
// Il mondo e' tutto finto (lstat, realpath, apertura e lettura): nessun file
// viene scritto. La versione dichiarata non valida ferma la qualifica subito
// dopo la catena e la sua rilettura, quindi PIN_VERSION/versione-processo
// vuol dire «catena accettata» e PIN_REREAD/catena «catena rifiutata».
const { test } = require('node:test');
const assert = require('node:assert');
const nodo = require('../lib/fleet/vl-node-runtime.js');
const catena = require('../lib/fleet/android-chain.js');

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
const EXEC = `${APP}/files/usr/bin/node`;
const ACCETTATA = 'PIN_VERSION/versione-processo';
const RIFIUTATA = 'PIN_REREAD/catena';

let progressivo = 0;
// Una voce di lstat: directory, link o file, con un'identita' sua.
function voce({ uid, gid, mode, tipo = 'dir' }) {
  progressivo += 1;
  const base = { dev: 1, ino: progressivo, uid, gid, mode, mtimeMs: 0, ctimeMs: 0, size: 0 };
  if (tipo === 'link') return { ...base, isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
  if (tipo === 'file') return { ...base, isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true };
  return { ...base, isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false };
}
const sistema = (mode) => voce({ uid: 1000, gid: 1000, mode });

// La catena misurata su un telefono Termux: `/` di root, `/data` e
// `/data/data` dell'utente di sistema (uid e gid 1000, 0771), tutto il resto
// dell'app. `variazioni` sostituiscono le voci; `allApertura` scatta quando il
// descriptor del runtime viene aperto (cioe' durante la lettura).
function mondo(variazioni = {}, nostro = { uid: NOSTRO_UID, gid: NOSTRO_GID }) {
  const tabella = {
    '/': voce({ uid: 0, gid: 0, mode: 0o755 }),
    '/data': sistema(0o771),
    '/data/data': sistema(0o771),
    [APP]: voce({ ...nostro, mode: 0o700 }),
    [`${APP}/files`]: voce({ ...nostro, mode: 0o751 }),
    [`${APP}/files/usr`]: voce({ ...nostro, mode: 0o700 }),
    [`${APP}/files/usr/bin`]: voce({ ...nostro, mode: 0o700 }),
    [EXEC]: voce({ ...nostro, mode: 0o755, tipo: 'file' }),
  };
  Object.assign(tabella, variazioni);
  let allApertura = null;
  const deps = {
    execPath: EXEC, versionsNode: 'x', uid: nostro.uid, gid: nostro.gid,
    realpath: (p) => p,
    lstat: (p) => {
      if (!(p in tabella)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      return tabella[p];
    },
    open: () => { if (allApertura) allApertura(); return 4242; },
    fstat: () => tabella[EXEC],
    read: () => 0,
    close: () => {},
  };
  return { tabella, deps, allApertura: (fn) => { allApertura = fn; } };
}

function esito(m) {
  const r = nodo.qualifica(m.deps);
  return `${r.code}/${r.motivo}`;
}

// La regola della catena com'era prima della regola Android: copia letterale
// di directoryFidata di vl-node-runtime.js. E' l'oracolo del differenziale.
function regolaVecchia(st, uid, gid) {
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  if (st.uid !== 0 && st.uid !== uid) return false;
  const mode = st.mode & 0o777;
  const sticky = (st.mode & 0o1000) !== 0;
  if (sticky && (st.uid === 0 || st.uid === uid)) return true;
  if ((mode & 0o002) !== 0) return false;
  if ((mode & 0o020) !== 0 && st.gid !== gid) return false;
  if (st.uid === uid) return (mode & 0o100) !== 0;
  return true;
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
// Nella matrice l'apertura del runtime e' negata: la qualifica si chiude
// subito dopo la catena (niente lettura) e il motivo dice com'e' andata. La
// rilettura della catena dopo la lettura la provano i test singoli.
const APERTURA_NEGATA = 'PIN_REREAD/apertura';
function esitoSenzaLettura(m) {
  m.deps.open = () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; };
  const r = nodo.qualifica(m.deps);
  return `${r.code}/${r.motivo}`;
}
function matrice(piattaforma, accetta) {
  let accettate = 0;
  conPiattaforma(piattaforma, () => {
    for (let mode = 0; mode <= 0o7777; mode += 1) {
      for (const uid of UIDS) {
        for (const gid of GIDS) {
          const v = voce({ uid, gid, mode });
          const r = esitoSenzaLettura(mondo({ '/': v, '/data': v, '/data/data': v }));
          const si = accetta(v);
          if (si) accettate += 1;
          if (r !== (si ? APERTURA_NEGATA : RIFIUTATA)) {
            assert.fail(`modo ${mode.toString(8)} uid ${uid} gid ${gid}: ${r}`);
          }
        }
      }
    }
  });
  return accettate;
}

test('android: la catena misurata su Termux si qualifica', () => {
  conPiattaforma('android', () => {
    assert.equal(esito(mondo()), ACCETTATA);
  });
});

test("android: un antenato di sistema con un uid che non e' quello dell'app rifiuta", () => {
  conPiattaforma('android', () => {
    for (const uid of [1001, 2000, 9999, ALTRA_APP]) {
      for (const p of ['/data', '/data/data']) {
        assert.equal(esito(mondo({ [p]: voce({ uid, gid: 1000, mode: 0o771 }) })), RIFIUTATA, `${p} uid ${uid}`);
      }
    }
    // Controllo: la stessa voce con l'uid di sistema passa.
    assert.equal(esito(mondo({ '/data/data': sistema(0o771) })), ACCETTATA);
  });
});

test('android: un antenato di sistema scrivibile da altri rifiuta, anche con lo sticky bit', () => {
  conPiattaforma('android', () => {
    for (const mode of [0o773, 0o1777]) {
      for (const p of ['/data', '/data/data']) {
        assert.equal(esito(mondo({ [p]: sistema(mode) })), RIFIUTATA, `${p} modo ${mode.toString(8)}`);
      }
    }
  });
});

test("android: un antenato di sistema scrivibile da un gruppo che non e' quello di sistema rifiuta", () => {
  conPiattaforma('android', () => {
    for (const gid of [NOSTRO_GID, ALTRA_APP, 0]) {
      assert.equal(esito(mondo({ '/data': voce({ uid: 1000, gid, mode: 0o771 }) })), RIFIUTATA, `gid ${gid}`);
    }
    // Controllo: scrittura di gruppo solo nel gruppo di sistema.
    assert.equal(esito(mondo({ '/data': sistema(0o770) })), ACCETTATA);
  });
});

test("android: una cartella di sistema sotto la radice dell'app rifiuta", () => {
  conPiattaforma('android', () => {
    for (const p of [`${APP}/files`, `${APP}/files/usr`, `${APP}/files/usr/bin`]) {
      assert.equal(esito(mondo({ [p]: sistema(0o751) })), RIFIUTATA, p);
    }
  });
});

test('linux: la regola resta spenta con antenato uid 1000 e processo uid 2000', () => {
  // Il seam che su Android disegna il contesto, piattaforma dichiarata
  // compresa, qui non attiva nulla.
  const m = mondo({}, { uid: 2000, gid: 2000 });
  m.deps.android = { platform: 'android', fsRoot: '/', execPath: EXEC, lstat: m.deps.lstat, realpath: m.deps.realpath };
  conPiattaforma('linux', () => {
    assert.equal(catena.contestoAndroid(m.deps.android, 2000), null);
    assert.equal(esito(m), RIFIUTATA);
  });
});

test("android: un runtime fuori dalla forma dell'app resta fuori dalla regola", () => {
  const sotto = '/data/local/tmp/alt';
  const fuori = `${sotto}/files/usr/bin/node`;
  const m = mondo({
    '/data/local': sistema(0o755),
    '/data/local/tmp': sistema(0o771),
    [sotto]: voce({ uid: NOSTRO_UID, gid: NOSTRO_GID, mode: 0o700 }),
    [`${sotto}/files`]: voce({ uid: NOSTRO_UID, gid: NOSTRO_GID, mode: 0o751 }),
    [`${sotto}/files/usr`]: voce({ uid: NOSTRO_UID, gid: NOSTRO_GID, mode: 0o700 }),
    [`${sotto}/files/usr/bin`]: voce({ uid: NOSTRO_UID, gid: NOSTRO_GID, mode: 0o700 }),
    [fuori]: voce({ uid: NOSTRO_UID, gid: NOSTRO_GID, mode: 0o755, tipo: 'file' }),
  });
  m.deps.execPath = fuori;
  // Home e prefisso presi dall'ambiente non attestano nessuna radice.
  const prima = { HOME: process.env.HOME, PREFIX: process.env.PREFIX };
  process.env.PREFIX = `${APP}/files/usr`;
  process.env.HOME = `${APP}/files/home`;
  try {
    conPiattaforma('android', () => {
      assert.equal(esito(m), RIFIUTATA);
    });
  } finally {
    process.env.HOME = prima.HOME;
    if (prima.PREFIX === undefined) delete process.env.PREFIX; else process.env.PREFIX = prima.PREFIX;
  }
});

test("android: la radice dell'app non nostra spegne la regola", () => {
  conPiattaforma('android', () => {
    for (const uid of [0, 1000, ALTRA_APP]) {
      assert.equal(esito(mondo({ [APP]: voce({ uid, gid: uid, mode: 0o700 }) })), RIFIUTATA, `uid ${uid}`);
    }
  });
});

test('android: un link nella catena di sistema rifiuta', () => {
  conPiattaforma('android', () => {
    // Modo e proprietario da cartella di sistema accettabile: rifiuta solo
    // perche' e' un link.
    for (const p of ['/data', '/data/data']) {
      const r = esito(mondo({ [p]: { ...sistema(0o771), isSymbolicLink: () => true, isDirectory: () => false } }));
      assert.equal(r, RIFIUTATA, p);
    }
  });
});

test('android: una cartella di sistema sostituita durante la lettura rifiuta', () => {
  conPiattaforma('android', () => {
    // Un altro oggetto al posto della cartella.
    let m = mondo();
    m.allApertura(() => { m.tabella['/data'] = sistema(0o771); });
    assert.equal(esito(m), RIFIUTATA, 'identita cambiata');
    // Lo stesso oggetto, diventato scrivibile da altri.
    m = mondo();
    m.allApertura(() => { m.tabella['/data'] = { ...m.tabella['/data'], mode: 0o773 }; });
    assert.equal(esito(m), RIFIUTATA, 'modo cambiato');
    // Lo stesso oggetto, cambiato di proprietario.
    m = mondo();
    m.allApertura(() => { m.tabella['/data'] = { ...m.tabella['/data'], uid: ALTRA_APP }; });
    assert.equal(esito(m), RIFIUTATA, 'proprietario cambiato');
  });
});

test('differenziale linux: nuovo uguale a vecchio su tutti i modi, uid e gid', () => {
  const accettate = matrice('linux', (v) => regolaVecchia(v, NOSTRO_UID, NOSTRO_GID));
  // La matrice e' tutta percorsa e non e' vuota da nessuna delle due parti.
  assert.equal(accettate > 0 && accettate < CONFRONTI, true);
});

test('differenziale android: nuovo uguale a vecchio o alla regola di sistema, niente di piu', () => {
  let soloSistema = 0;
  const accettate = matrice('android', (v) => {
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

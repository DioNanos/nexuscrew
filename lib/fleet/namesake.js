'use strict';
// lib/fleet/namesake.js — la diagnosi, in SOLA LETTURA, di una sessione che
// porta il nome di una cella mentre il record del lancio di questo NC e' assente.
//
// PERCHE' QUESTO MODULO ESISTE. «Assente» dice che NC non ha il record del
// lancio; non dice se una sessione con quel nome sia viva. Il rifiuto del down
// (409 IDENTITY_UNVERIFIED) diceva solo quello, e launch-state rispondeva
// classification none: l'operatore non capiva che cosa avesse davanti ne' da
// che parte uscire. Qui NC non agisce: legge tre prove e le riferisce
// a chi lo chiama — il 409 di down e restart, launch-state, e da li' la voce
// failed del boot.
//
// Le prove, nessuna delle quali ha un effetto:
//   - has-session -t =<nome>: la presenza. La legge il chiamante, con la
//     stessa chiamata con cui decide;
//   - l'id $N della sessione e il pid del suo server tmux, letti con UNA
//     connessione (display-message -p '#{pid}' ; list-sessions): id e pid
//     vengono dallo stesso server. Il nome e' un indirizzo riutilizzabile,
//     l'id no dentro lo stesso server (lib/fleet/launch-target.js);
//   - launch-targets/reconciled/: se un record in quarantena nomina quell'id
//     su quel server. «Su quel server» vale come nel riconciliatore: pid e
//     nascita uguali; il pid da solo si riusa e non prova niente
//     (lib/fleet/launch-reconcile.js).
//
// La forma e' chiusa e bounded come il resto di launch-state: enum fissati, un
// id $N e un pid. Nessun path, nessun nome di file della quarantena, nessun
// testo di record. Nessuna funzione di questo modulo lancia.

const fs = require('node:fs');
const path = require('node:path');

// Il documento che dice come uscirne.
const DOC = 'docs/NAMESAKE_WITHOUT_RECORD.md';

const CLASSIFICAZIONE = Object.freeze({
  SENZA_RECORD: 'namesake-without-record', // has-session dichiara la sessione, il record no
  NON_DICHIARATA: 'namesake-undeclared',   // has-session non dichiara niente
});

const QUARANTENA = Object.freeze({
  NOMINA: 'named',           // un record nomina quell'id su quel server
  NON_PROVATO: 'unproven',   // id e pid uguali, senza la nascita che dimostra il server
  NESSUNO: 'none',           // quarantena letta tutta: nessun record lo nomina
  ILLEGGIBILE: 'unreadable', // letta in parte, o niente
  NON_LETTA: 'not-read',     // non letta: manca l'id o il pid della sessione viva
});

const VIA = Object.freeze({
  FUORI_NC: 'stop-outside-nc',                  // NC non la puo' provare: si ferma fuori da NC
  RECORD_IN_QUARANTENA: 'record-in-quarantine', // un record la nomina: non si ferma a mano
  SCONOSCIUTA: 'unknown',                       // prove non lette
});

const RE_SESSIONE = /^\$[0-9]+$/;
const RE_RIGA_ID = /^(\$[0-9]+):(.*)$/;
const RE_PID = /^[0-9]+$/;
const TIMEOUT_MS = 2000;
const TETTO_RECORD = 16 * 1024;  // byte letti da un file della quarantena
const TETTO_QUARANTENA = 10_000; // file letti per diagnosi: la quarantena non si pota mai

// L'id $N della sessione e il pid del suo server, dalla stessa connessione.
// null quando la lettura non dichiara niente (errore, timeout, forma inattesa).
async function leggiIdEServer({ tmuxExec, tmuxBin, env, sessione, timeoutMs }) {
  const r = await tmuxExec(tmuxBin,
    ['display-message', '-p', '#{pid}', ';', 'list-sessions', '-F', '#{session_id}:#{session_name}'],
    { env, timeoutMs });
  if (!r || r.err || r.code !== 0) return null;
  const righe = String(r.stdout || '').split('\n');
  if (!RE_PID.test(righe[0] || '')) return null;
  const serverPid = Number(righe[0]);
  if (!Number.isSafeInteger(serverPid) || serverPid <= 0) return null;
  for (const riga of righe.slice(1)) {
    const m = RE_RIGA_ID.exec(riga);
    if (m && m[2] === sessione) return { sessionId: m[1], serverPid };
  }
  return null;
}

// Che cosa dice un record della quarantena della sessione viva: 'named' quando
// nomina quell'id su quel server, 'unproven' quando id e pid sono gli stessi ma
// manca (da una delle due parti) la nascita che dimostra che e' quel server,
// null quando non ne parla.
function dice(dato, sessionId, serverPid, serverStarttime) {
  if (!dato || typeof dato !== 'object') return null;
  if (dato.sessionId !== sessionId || dato.serverPid !== serverPid) return null;
  const nascita = Number.isSafeInteger(dato.serverStarttime) && dato.serverStarttime >= 0
    ? dato.serverStarttime : null;
  if (nascita === null || !Number.isSafeInteger(serverStarttime)) return 'unproven';
  return nascita === serverStarttime ? 'named' : null;
}

// I primi byte di un file: un record lunghissimo non e' un record della
// quarantena, e non si carica.
function leggiFino(fsMod, percorso) {
  const fd = fsMod.openSync(percorso, 'r');
  try {
    const buf = Buffer.alloc(TETTO_RECORD);
    const n = fsMod.readSync(fd, buf, 0, TETTO_RECORD, 0);
    return buf.toString('utf8', 0, n);
  } finally {
    fsMod.closeSync(fd);
  }
}

// La quarantena letta tutta, in sola lettura. Senza l'id o il pid della
// sessione viva non c'e' niente da cercare. Una cartella assente e' un'assenza
// provata (nessun record la nomina); ogni altro errore di lettura, un file non
// interpretabile o il tetto raggiunto non lo sono.
function leggiQuarantena({ targetRoot, sessionId, serverPid, serverStarttime, fsMod, tetto }) {
  if (typeof sessionId !== 'string' || !RE_SESSIONE.test(sessionId)
    || !Number.isSafeInteger(serverPid) || serverPid <= 0
    || typeof targetRoot !== 'string' || !targetRoot) return QUARANTENA.NON_LETTA;
  // Il modulo del record si carica qui e non in testa: il boot companion
  // (lib/fleet/boot.js) usa solo la forma di questo modulo, e resta senza
  // dipendenze della runtime.
  const { DIR, DIR_QUARANTENA } = require('./launch-target.js');
  const dir = path.join(targetRoot, DIR, DIR_QUARANTENA);
  let nomi;
  try { nomi = fsMod.readdirSync(dir).sort(); } catch (e) {
    return e && e.code === 'ENOENT' ? QUARANTENA.NESSUNO : QUARANTENA.ILLEGGIBILE;
  }
  let letti = 0;
  let illeggibili = 0;
  let nonProvato = false;
  for (const nome of nomi) {
    if (!nome.endsWith('.json')) continue;
    if (letti >= tetto) return QUARANTENA.ILLEGGIBILE;
    letti += 1;
    let dato;
    try { dato = JSON.parse(leggiFino(fsMod, path.join(dir, nome))); } catch (_) { illeggibili += 1; continue; }
    const detto = dice(dato, sessionId, serverPid, serverStarttime);
    if (detto === 'named') return QUARANTENA.NOMINA;
    if (detto === 'unproven') nonProvato = true;
  }
  // Un file non letto puo' essere quello che la nomina: non si dichiara il none.
  if (illeggibili) return QUARANTENA.ILLEGGIBILE;
  return nonProvato ? QUARANTENA.NON_PROVATO : QUARANTENA.NESSUNO;
}

function viaUscita(quarantena) {
  if (quarantena === QUARANTENA.ILLEGGIBILE || quarantena === QUARANTENA.NON_LETTA) return VIA.SCONOSCIUTA;
  if (quarantena === QUARANTENA.NESSUNO) return VIA.FUORI_NC;
  return VIA.RECORD_IN_QUARANTENA;
}

/**
 * La diagnosi dell'omonima a record assente. `presenza` e' il verdetto di
 * has-session in tre stati: 'presente', 'assente' (assenza provata), oppure
 * qualsiasi altra cosa (non dichiarabile). Mai throw.
 *   null                         assenza provata: nessuna omonima, niente da riferire
 *   { classification: …undeclared }            has-session muto
 *   { classification: 'namesake-without-record', sessionId, serverPid,
 *     quarantinedRecord, wayOut }               la sessione c'e': le prove lette
 */
async function diagnostica({
  presenza, tmuxExec, tmuxBin, env, sessione, targetRoot,
  nascitaProc = null, timeoutMs = TIMEOUT_MS, fsMod = fs, tettoQuarantena = TETTO_QUARANTENA,
} = {}) {
  if (presenza === 'assente') return null;
  if (presenza !== 'presente') return { classification: CLASSIFICAZIONE.NON_DICHIARATA };
  const senzaProve = {
    classification: CLASSIFICAZIONE.SENZA_RECORD,
    sessionId: null,
    serverPid: null,
    quarantinedRecord: QUARANTENA.NON_LETTA,
    wayOut: VIA.SCONOSCIUTA,
  };
  if (typeof tmuxExec !== 'function' || typeof sessione !== 'string' || !sessione) return senzaProve;
  let vive = null;
  try { vive = await leggiIdEServer({ tmuxExec, tmuxBin, env, sessione, timeoutMs }); } catch (_) { vive = null; }
  if (!vive) return senzaProve;
  let nascita = null;
  try { nascita = typeof nascitaProc === 'function' ? nascitaProc(vive.serverPid) : null; } catch (_) { nascita = null; }
  let quarantena = QUARANTENA.NON_LETTA;
  try {
    quarantena = leggiQuarantena({ targetRoot, ...vive, serverStarttime: nascita, fsMod, tetto: tettoQuarantena });
  } catch (_) { quarantena = QUARANTENA.ILLEGGIBILE; }
  return {
    classification: CLASSIFICAZIONE.SENZA_RECORD,
    sessionId: vive.sessionId,
    serverPid: vive.serverPid,
    quarantinedRecord: quarantena,
    wayOut: viaUscita(quarantena),
  };
}

// La coda della frase del 409: dice la via d'uscita. Vuota senza diagnosi, cosi'
// una diagnosi che non e' riuscita lascia il 409 com'era.
function codaMessaggio(d) {
  if (!d || d.classification !== CLASSIFICAZIONE.SENZA_RECORD) return '';
  const q = d.quarantinedRecord;
  if (q === QUARANTENA.NESSUNO) {
    return `. NC non la ferma per nome: per fermarla fuori da NC, prima controlla che l'id sia ancora ${d.sessionId} e poi segui ${DOC}`;
  }
  if (q === QUARANTENA.NOMINA) {
    return `. Un record in quarantena nomina questa sessione (${d.sessionId}) su questo server: NC non la ferma per nome e non va fermata a mano come a una estranea, vedi ${DOC}`;
  }
  if (q === QUARANTENA.NON_PROVATO) {
    return `. Un record in quarantena nomina l'id ${d.sessionId} di questa sessione su un server con lo stesso pid, senza la nascita che lo provi: NC non la ferma per nome, vedi ${DOC}`;
  }
  return `. NC non ha letto le prove di questa sessione e non la ferma per nome: vedi ${DOC}`;
}

// Una diagnosi ricevuta da un altro processo (launch-state letto dal boot) e'
// riferita solo se e' ben formata: enum chiusi, un id $N, un pid. Torna una
// copia con i soli campi noti, oppure null.
function bounded(valore) {
  const v = valore;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if (v.classification === CLASSIFICAZIONE.NON_DICHIARATA) return { classification: v.classification };
  if (v.classification !== CLASSIFICAZIONE.SENZA_RECORD) return null;
  const sessionId = v.sessionId === null || (typeof v.sessionId === 'string' && RE_SESSIONE.test(v.sessionId))
    ? v.sessionId : undefined;
  const serverPid = v.serverPid === null
    || (Number.isSafeInteger(v.serverPid) && v.serverPid > 0) ? v.serverPid : undefined;
  const quarantinedRecord = Object.values(QUARANTENA).includes(v.quarantinedRecord) ? v.quarantinedRecord : undefined;
  if (sessionId === undefined || serverPid === undefined || quarantinedRecord === undefined) return null;
  if (sessionId === null && (serverPid !== null || quarantinedRecord !== QUARANTENA.NON_LETTA)) return null;
  if (sessionId !== null && serverPid === null) return null;
  return {
    classification: v.classification,
    sessionId,
    serverPid,
    quarantinedRecord,
    wayOut: viaUscita(quarantinedRecord),
  };
}

// Il frammento inglese della riga di log del boot: dice la via d'uscita.
function rigaLog(d) {
  if (!d) return '';
  if (d.classification === CLASSIFICAZIONE.NON_DICHIARATA) {
    return 'has-session gave no verdict on the namesake session: nothing was read and nothing was stopped';
  }
  if (d.sessionId === null) {
    return `namesake session without a launch record, its proofs were not read: see ${DOC}`;
  }
  const chi = `namesake session ${d.sessionId} on tmux server ${d.serverPid} without a launch record`;
  if (d.quarantinedRecord === QUARANTENA.NESSUNO) {
    return `${chi}: nothing in quarantine names it, to stop it follow ${DOC}`;
  }
  if (d.quarantinedRecord === QUARANTENA.NOMINA) {
    return `${chi}: a record in quarantine names it on this server, NC does not stop it by name, see ${DOC}`;
  }
  if (d.quarantinedRecord === QUARANTENA.NON_PROVATO) {
    return `${chi}: a record in quarantine names that id on a server with the same pid, without the start time that proves it, see ${DOC}`;
  }
  return `${chi}: the quarantine was not read in full, see ${DOC}`;
}

module.exports = {
  DOC, CLASSIFICAZIONE, QUARANTENA, VIA,
  diagnostica, bounded, codaMessaggio, rigaLog,
};

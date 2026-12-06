'use strict';
// Contesto Android della catena degli antenati del runtime (Termux).
//
// Fuori da Android il contesto è null e la regola della catena resta quella di
// sempre. Qui si accetta in più SOLO un antenato strettamente SOPRA la radice
// dell'app, di proprietà del sistema. La radice dell'app non viene mai da HOME
// o PREFIX: la attesta il percorso reale del runtime del processo. Dalla
// radice dell'app in giù non cambia nulla.

const fs = require('node:fs');
const path = require('node:path');

// Il proprietario di sistema delle cartelle sopra l'app: uid e gid 1000.
const UID_SISTEMA = 1000;
const GID_SISTEMA = 1000;
// <radice>/data/(data|user/<n>)/<pacchetto>/files/usr/bin/<nome>
const RE_RUNTIME_APP = /^(data\/(?:data|user\/\d+)\/[^/]+)\/files\/usr\/bin\/[^/]+$/;

// Il contesto Android del processo, oppure null. Vale solo con la piattaforma
// del runtime (mai una variabile d'ambiente), solo se il percorso reale del
// runtime ha la forma di un'app installata e solo se la radice dell'app è una
// cartella vera del uid del processo. `seam` è un accesso interno dei test: da
// solo, fuori da Android, non attiva nulla.
function contestoAndroid(seam, uid) {
  if (process.platform !== 'android') return null;
  try {
    const root = seam && seam.fsRoot ? path.resolve(seam.fsRoot) : path.sep;
    const realpath = (seam && seam.realpath) || fs.realpathSync;
    const lstat = (seam && seam.lstat) || fs.lstatSync;
    const eseguibile = seam && seam.execPath ? seam.execPath : process.execPath;
    const reale = path.resolve(realpath(eseguibile));
    const rel = path.relative(root, reale);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const m = RE_RUNTIME_APP.exec(rel.split(path.sep).join('/'));
    if (!m) return null;
    const appRoot = path.join(root, ...m[1].split('/'));
    const st = lstat(appRoot);
    if (!st || st.isSymbolicLink() || !st.isDirectory() || st.uid !== uid) return null;
    return { root, appRoot };
  } catch (_) {
    return null;
  }
}

// Vero solo per un antenato strettamente SOPRA la radice dell'app (un
// antenato di quella radice: mai lei stessa, mai una cartella sotto) di
// proprietà del sistema: cartella vera, uid 1000, nessuna scrittura per gli
// altri, scrittura di gruppo solo nel gruppo di sistema. Lo sticky bit non
// concede alcuno sconto.
function antenatoSistemaAndroid(st, ctx, percorso) {
  if (!ctx || typeof percorso !== 'string') return false;
  const rel = path.relative(percorso, ctx.appRoot);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  if (st.uid !== UID_SISTEMA) return false;
  const mode = st.mode & 0o777;
  if ((mode & 0o002) !== 0) return false;
  if ((mode & 0o020) !== 0 && st.gid !== GID_SISTEMA) return false;
  return true;
}

module.exports = { contestoAndroid, antenatoSistemaAndroid };

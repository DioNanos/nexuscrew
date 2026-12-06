'use strict';
// Precarico del figlio che fa da demone su un mondo di test
// (launch-crash-child.cjs); lo passa il test con --require. Il precarico
// dell'harness (tests/isolated-home.cjs) gira nel solo processo di test: un
// figlio avviato da un test non riceve ne' il suo --require ne' una chiamata
// propria, e il demone che gira lì rifiuterebbe ogni lancio di una cella vl
// sotto le home della suite (VL_SOCKET_PATH_TOO_LONG). L'eccezione si consegna
// QUI, con una chiamata di programma nel figlio, come fa l'harness nel processo
// di test: niente in lib/ legge l'ambiente o la configurazione per averla.
require('../../lib/fleet/managed.js').setVlSocketRefusalExceptionForTestsOnly(() => true);

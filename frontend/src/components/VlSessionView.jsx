import { useState } from 'react';
import { t } from '../lib/i18n.js';
import { useLang } from '../hooks/useLang.js';
import { vlHasPrompt } from '../lib/vl-node-detail.js';
import VlNodeEvents from './VlNodeEvents.jsx';
import VlPromptComposer from './VlPromptComposer.jsx';
import Icon from './Icon.jsx';
import './VlSessionView.css';

// La sessione del nodo VL nella vista larga — la sua sede
// (VL_NODES_IN_SIDEBAR, 2026-08-06): la scheda del nodo resta per accoppiare
// e comandare, la conversazione si legge qui, dove la larghezza non spezza il
// testo a metà parola. Riusa VlNodeEvents (stesso canale in sola lettura),
// non lo duplica; aggiunge il compositore di prompt solo quando il
// nodo dichiara la capacità `prompt` (stessa regola di NodeSheet).
export default function VlSessionView({ peer, token, onBack, nonCorrente = false }) {
  useLang();
  const [refreshSignal, setRefreshSignal] = useState(0);
  if (!peer) return null;
  const route = peer.route || [];
  const hasPrompt = vlHasPrompt(peer);
  // Il confine di sessione condiviso da conversazione e compositore: profilo
  // dichiarato, stato di attacco e generazione del broker.
  const sessionProfile = peer.session?.profile || '';
  const sessionAttached = peer.session?.attached === true;
  const sessionKey = `${sessionProfile}|${sessionAttached}|${peer.generation ?? ''}`;
  const composerKey = JSON.stringify([
    peer.ownerInstanceId || '', peer.nodeId || '', route,
    sessionProfile, sessionAttached, peer.generation ?? '', token || '',
  ]);
  return (
    <section className="nc-vl-session-view">
      <header className="nc-bar nc-bar-single">
        <button onClick={onBack} title={t('back')}>
          <Icon name="chevronLeft" size={18} /><span className="nc-bar-label">{t('back')}</span>
        </button>
        <span className="nc-bar-center">
          <b title={peer.label}>{peer.label}</b>
          {peer.session?.profile && <small className="nc-bar-sub">{peer.session.profile} · {t('vl-events-title')}</small>}
        </span>
        <span className="nc-bar-right" />
      </header>
      <div className="nc-vl-session-body">
        {/* Il dato che si sta leggendo non e' aggiornato: la lista che lo
            alimenta non c'e' (mobile senza poll) o e' una fotografia in cache.
            Non si nasconde e non si chiude la vista: si dice. */}
        {nonCorrente && (
          <small className="nc-set-hint nc-vl-session-stale" data-testid="vl-session-stale">
            {t('vl-session-stale')}
          </small>
        )}
        <VlNodeEvents
          token={token}
          nodeId={peer.nodeId}
          route={route}
          sessionKey={sessionKey}
          // Ultimo dato noto: con il peer non corrente il polling si sospende;
          // quando torna corrente riparte, e per una generazione nuova riparte
          // da zero perche' sessionKey e' cambiato.
          sospeso={nonCorrente}
          refreshSignal={refreshSignal}
        />
      </div>
      {hasPrompt && (
        <div className="nc-vl-session-footer">
          <VlPromptComposer
            key={composerKey}
            token={token}
            ownerInstanceId={peer.ownerInstanceId ?? null}
            nodeId={peer.nodeId}
            route={route}
            sessionProfile={sessionProfile}
            sessionAttached={sessionAttached}
            generation={peer.generation ?? null}
            online={peer.online === true}
            nonCorrente={nonCorrente}
            inflight={peer.inflight ?? null}
            lastAck={peer.lastAck ?? null}
            onSent={() => {
              if (!nonCorrente) setRefreshSignal((n) => n + 1);
            }}
          />
        </div>
      )}
    </section>
  );
}

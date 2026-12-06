import { useEffect, useRef, useState } from 'react';
import { t } from '../lib/i18n.js';
import { useLang } from '../hooks/useLang.js';
import { sendVlNodeCommand } from '../lib/api.js';
import {
  VL_COMMAND_BODY_MAX, VL_PROMPT_ACK_TIMEOUT_MS, VL_PROMPT_MAX,
  isTerminalDelivery, promptBodyByteLength, utf8ByteLength,
  vlPromptDeliveryState, vlPromptErrorKey,
} from '../lib/vl-prompt.js';

export { VL_PROMPT_ACK_TIMEOUT_MS, utf8ByteLength, promptBodyByteLength };

// Compositore per il comando `prompt` di management gia'
// esistente (`POST /api/vl-nodes/:nodeId/commands`, `kind: 'prompt'`).
export default function VlPromptComposer({
  token, ownerInstanceId = null, nodeId, route = [],
  sessionProfile = '', sessionAttached = false, generation = null,
  online = false, nonCorrente = false, inflight = null, lastAck = null,
  ackTimeoutMs = VL_PROMPT_ACK_TIMEOUT_MS, onSent,
}) {
  useLang();
  const safeRoute = Array.isArray(route) ? route : [];
  const contextKey = JSON.stringify([
    ownerInstanceId || '', nodeId || '', safeRoute,
    sessionProfile || '', sessionAttached === true, generation ?? '', token || '',
  ]);

  const [boundContext, setBoundContext] = useState(contextKey);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [errorKey, setErrorKey] = useState('');
  const [pending, setPending] = useState(null);

  const mountedRef = useRef(true);
  const contextRef = useRef(contextKey);
  const contextEpochRef = useRef(0);
  const activeAttemptRef = useRef(null);
  const attemptSeqRef = useRef(0);

  // Invalidazione SINCRONA nel render (mai in un effetto passivo): al cambio
  // di qualsiasi campo del confine (owner, nodo, route, profilo, attacco,
  // generazione, token), epoca, lock, bozza e stato vengono scartati subito.
  if (contextRef.current !== contextKey) {
    contextRef.current = contextKey;
    contextEpochRef.current += 1;
    activeAttemptRef.current = null;
  }
  if (boundContext !== contextKey) {
    setBoundContext(contextKey);
    setText('');
    setErrorKey('');
    setSending(false);
    setPending(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeAttemptRef.current = null;
    };
  }, []);

  const activePending = boundContext === contextKey ? pending : null;
  const delivery = vlPromptDeliveryState({ pending: activePending, inflight, lastAck, ackTimeoutMs });

  // Congela nel render solo gli esiti terminali definitivi (accepted, rejected,
  // ACK sintetico correlato o scadenza): un «ignoto» provvisorio da ID estraneo
  // resta aperto finche' non arriva l'ACK di questo ID o scade il timer.
  if (activePending && !activePending.terminal && isTerminalDelivery(delivery)) {
    setPending({ ...activePending, terminal: delivery });
  }

  // Scadenza di osservazione dell'ACK: se dopo `ackTimeoutMs` dal 202 non e'
  // arrivato alcun esito terminale (anche a nodo offline), passa a «ignoto»
  // definitivo senza alcun retry automatico.
  useEffect(() => {
    if (!activePending || activePending.terminal || activePending.unknown || !activePending.id) return undefined;
    if (!Number.isFinite(ackTimeoutMs) || ackTimeoutMs <= 0) return undefined;
    const remaining = Math.max(0, ackTimeoutMs - (Date.now() - activePending.submittedAt));
    const pendingId = activePending.id;
    const timer = setTimeout(() => {
      setPending((cur) => (
        cur && cur.id === pendingId && !cur.terminal
          ? { ...cur, terminal: { kind: 'unknown', key: 'vl-composer-status-unknown', terminal: true } }
          : cur
      ));
    }, remaining);
    return () => clearTimeout(timer);
  }, [activePending, ackTimeoutMs]);

  const liveText = boundContext === contextKey ? text : '';
  const liveSending = boundContext === contextKey ? sending : false;
  const liveErrorKey = boundContext === contextKey ? errorKey : '';

  const bytes = utf8ByteLength(liveText);
  const bodyBytes = liveText ? promptBodyByteLength(liveText) : 0;
  const overTextLimit = bytes > VL_PROMPT_MAX;
  const overBodyLimit = !overTextLimit && bodyBytes > VL_COMMAND_BODY_MAX;
  const overLimit = overTextLimit || overBodyLimit;
  const stale = nonCorrente === true;
  const offline = online !== true;
  const blocked = stale || offline;
  const canSend = !blocked && !liveSending && liveText.trim().length > 0 && !overLimit;

  async function submit(e) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (!canSend || activeAttemptRef.current) return;

    const payload = liveText;
    if (!payload.trim()) return;
    if (utf8ByteLength(payload) > VL_PROMPT_MAX || promptBodyByteLength(payload) > VL_COMMAND_BODY_MAX) return;

    const attempt = { id: ++attemptSeqRef.current, epoch: contextEpochRef.current };
    activeAttemptRef.current = attempt;
    const baselineAckId = lastAck?.id ?? null;
    const baselineInflightId = inflight?.id ?? null;
    const targetRoute = Array.isArray(route) ? [...route] : [];

    setSending(true);
    setErrorKey('');

    const isCurrent = () => (
      mountedRef.current
      && activeAttemptRef.current === attempt
      && contextEpochRef.current === attempt.epoch
    );

    try {
      const result = await sendVlNodeCommand(token, nodeId, 'prompt', { text: payload }, targetRoute);
      if (!isCurrent()) return;
      setText('');
      const cmdId = result && typeof result.id === 'string' && result.id ? result.id : null;
      setPending({
        id: cmdId,
        kind: 'prompt',
        unknown: !cmdId,
        submittedAt: Date.now(),
        baselineAckId,
        baselineInflightId,
        terminal: cmdId ? null : { kind: 'unknown', key: 'vl-composer-status-unknown', terminal: true },
      });
      if (typeof onSent === 'function') onSent();
    } catch (err) {
      if (!isCurrent()) return;
      setErrorKey(vlPromptErrorKey(err));
    } finally {
      if (activeAttemptRef.current === attempt) {
        activeAttemptRef.current = null;
        if (mountedRef.current && contextEpochRef.current === attempt.epoch) setSending(false);
      }
    }
  }

  function handleKeyDown(e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); submit(); }
  }

  return (
    <form className="nc-vl-composer" onSubmit={submit} data-testid="vl-composer">
      {stale && <small className="nc-set-hint nc-vl-composer-offline" data-testid="vl-composer-stale">{t('vl-composer-stale')}</small>}
      {!stale && offline && <small className="nc-set-hint nc-vl-composer-offline" data-testid="vl-composer-offline">{t('vl-composer-offline')}</small>}
      {overTextLimit && <div className="nc-vl-composer-error" role="alert" data-testid="vl-composer-over-limit">{t('vl-composer-over-limit')}</div>}
      {overBodyLimit && <div className="nc-vl-composer-error" role="alert" data-testid="vl-composer-over-body-limit">{t('vl-composer-over-body-limit')}</div>}
      {liveErrorKey && <div className="nc-vl-composer-error" role="alert" data-testid="vl-composer-error">{t(liveErrorKey)}</div>}
      {delivery && (
        <div
          className={`nc-vl-composer-status ${delivery.kind}`}
          role={delivery.kind === 'rejected' || delivery.kind === 'unknown' ? 'alert' : 'status'}
          data-testid="vl-composer-status"
          data-delivery={delivery.kind}
          data-delivery-final={delivery.terminal ? 'true' : 'false'}
        >
          {t(delivery.key)}
        </div>
      )}
      <div className="nc-vl-composer-row">
        <textarea
          className="nc-vl-composer-input" rows={2} value={liveText}
          placeholder={t('vl-prompt-placeholder')} aria-label={t('vl-prompt-placeholder')}
          disabled={blocked || liveSending}
          onChange={(e) => { setText(e.target.value); if (liveErrorKey) setErrorKey(''); }}
          onKeyDown={handleKeyDown} data-testid="vl-composer-input"
        />
        <button type="submit" className="nc-btn primary nc-vl-composer-send" disabled={!canSend} data-testid="vl-composer-send">
          {t('vl-composer-send')}
        </button>
      </div>
      <div className="nc-vl-composer-meta">
        <small className={`nc-vl-composer-counter${overLimit ? ' over' : ''}`} data-testid="vl-composer-counter">
          {`${bytes} / ${VL_PROMPT_MAX} B`}
        </small>
      </div>
    </form>
  );
}

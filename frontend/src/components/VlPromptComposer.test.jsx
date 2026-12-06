import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../lib/api.js', () => ({ sendVlNodeCommand: vi.fn() }));

import { sendVlNodeCommand } from '../lib/api.js';
import VlPromptComposer, {
  VL_PROMPT_ACK_TIMEOUT_MS,
  promptBodyByteLength,
  utf8ByteLength,
} from './VlPromptComposer.jsx';

const NODE_ID = 'e'.repeat(32);

function apiErr(status, error) {
  const err = new Error(error || `HTTP ${status}`);
  err.status = status;
  err.data = error ? { error } : {};
  return err;
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('nc_lang', 'it');
  vi.mocked(sendVlNodeCommand).mockReset();
});

describe('VlPromptComposer — invio e stato dei prompt di management', () => {
  it('invia il payload esatto senza trim con kind prompt, args.text e route e mostra stato inviato al nodo', async () => {
    vi.mocked(sendVlNodeCommand).mockResolvedValue({ id: '1'.repeat(32), status: 'submitted' });
    const onSent = vi.fn();
    render(
      <VlPromptComposer
        token="tok"
        ownerInstanceId="owner-a"
        nodeId={NODE_ID}
        route={['hub-a']}
        sessionProfile="ollama"
        sessionAttached
        generation={1}
        online
        onSent={onSent}
      />,
    );

    const input = screen.getByTestId('vl-composer-input');
    const send = screen.getByTestId('vl-composer-send');
    expect(send.textContent).toBe('Invia');
    expect(send.disabled).toBe(true);

    // Un solo payload: gli spazi esterni restano nel testo contato e spedito.
    fireEvent.change(input, { target: { value: '  ciao N900  ' } });
    expect(screen.getByTestId('vl-composer-counter').textContent).toBe('13 / 4096 B');
    expect(send.disabled).toBe(false);

    fireEvent.click(send);
    await waitFor(() => expect(sendVlNodeCommand).toHaveBeenCalledTimes(1));
    expect(sendVlNodeCommand).toHaveBeenCalledWith('tok', NODE_ID, 'prompt', { text: '  ciao N900  ' }, ['hub-a']);
    await waitFor(() => expect(input.value).toBe(''));
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Inviato al nodo, in attesa di conferma.');
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('controlla sia il limite di 4096 byte UTF-8 sia il tetto JSON di 8 KiB (4096 virgolette)', () => {
    render(<VlPromptComposer token="tok" nodeId={NODE_ID} online />);
    const input = screen.getByTestId('vl-composer-input');
    const send = screen.getByTestId('vl-composer-send');

    // 2048 caratteri 'é' = 4096 byte UTF-8 e body JSON entro 8 KiB: ammesso.
    const exact4096 = 'é'.repeat(2048);
    expect(utf8ByteLength(exact4096)).toBe(4096);
    expect(promptBodyByteLength(exact4096)).toBeLessThanOrEqual(8192);
    fireEvent.change(input, { target: { value: exact4096 } });
    expect(screen.getByTestId('vl-composer-counter').textContent).toBe('4096 / 4096 B');
    expect(screen.queryByTestId('vl-composer-over-limit')).toBeNull();
    expect(screen.queryByTestId('vl-composer-over-body-limit')).toBeNull();
    expect(send.disabled).toBe(false);

    // 1025 emoji = 2050 code unit UTF-16 ma 4100 byte UTF-8: bloccato sul tetto testo.
    const over4096 = '😀'.repeat(1025);
    expect(over4096.length).toBeLessThan(4096);
    expect(utf8ByteLength(over4096)).toBe(4100);
    fireEvent.change(input, { target: { value: over4096 } });
    expect(screen.getByTestId('vl-composer-counter').textContent).toBe('4100 / 4096 B');
    expect(screen.getByTestId('vl-composer-counter').className).toMatch(/over/);
    expect(screen.getByTestId('vl-composer-over-limit')).toBeTruthy();
    expect(send.disabled).toBe(true);
    fireEvent.submit(screen.getByTestId('vl-composer'));
    expect(sendVlNodeCommand).not.toHaveBeenCalled();

    // 4096 virgolette = 4096 byte UTF-8 ma oltre 8 KiB in JSON (escape \"): bloccato sul tetto body.
    const quotes4096 = '"'.repeat(4096);
    expect(utf8ByteLength(quotes4096)).toBe(4096);
    expect(promptBodyByteLength(quotes4096)).toBeGreaterThan(8192);
    fireEvent.change(input, { target: { value: quotes4096 } });
    expect(screen.queryByTestId('vl-composer-over-limit')).toBeNull();
    expect(screen.getByTestId('vl-composer-over-body-limit')).toBeTruthy();
    expect(screen.getByTestId('vl-composer-counter').className).toMatch(/over/);
    expect(send.disabled).toBe(true);
    fireEvent.submit(screen.getByTestId('vl-composer'));
    expect(sendVlNodeCommand).not.toHaveBeenCalled();
  });

  it('blocca due submit sincroni nello stesso render prima del re-render (lock su ref)', async () => {
    let resolveSend;
    vi.mocked(sendVlNodeCommand).mockImplementation(() => new Promise((r) => { resolveSend = r; }));
    render(<VlPromptComposer token="tok" nodeId={NODE_ID} online />);

    const input = screen.getByTestId('vl-composer-input');
    const form = screen.getByTestId('vl-composer');
    fireEvent.change(input, { target: { value: 'doppio ingresso' } });

    // Entrambi gli eventi girano prima che React applichi setSending(true):
    // solo il lock sincrono su ref puo' fermare il secondo.
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(1);

    resolveSend({ id: '3'.repeat(32), status: 'submitted' });
    await waitFor(() => expect(input.value).toBe(''));
  });

  it.each([
    ['ownerInstanceId', { ownerInstanceId: 'owner-b' }],
    ['nodeId', { nodeId: 'd'.repeat(32) }],
    ['route', { route: ['hub-b'] }],
    ['sessionProfile', { sessionProfile: 'sonnet' }],
    ['sessionAttached', { sessionAttached: false }],
    ['generation', { generation: 2 }],
    ['token', { token: 'tok-2' }],
  ])('un cambio isolato di %s invalida nel render bozza e completamento vecchio', async (_campo, delta) => {
    let resolveOld;
    vi.mocked(sendVlNodeCommand).mockImplementationOnce(() => new Promise((r) => { resolveOld = r; }));
    const onSent = vi.fn();
    const baseProps = {
      token: 'tok-1',
      ownerInstanceId: 'owner-a',
      nodeId: NODE_ID,
      route: ['hub-a'],
      sessionProfile: 'ollama',
      sessionAttached: true,
      generation: 1,
      online: true,
      onSent,
    };
    const vista = render(<VlPromptComposer {...baseProps} />);

    fireEvent.change(screen.getByTestId('vl-composer-input'), { target: { value: 'bozza vecchia' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(1);

    // Cambio di UN solo campo del confine di contesto a vista montata.
    vista.rerender(<VlPromptComposer {...baseProps} {...delta} />);
    expect(screen.getByTestId('vl-composer-input').value).toBe('');
    expect(screen.getByTestId('vl-composer-input').disabled).toBe(false);
    fireEvent.change(screen.getByTestId('vl-composer-input'), { target: { value: 'bozza nuova' } });

    // Il vecchio POST risolve tardi: non deve svuotare la nuova bozza ne' chiamare onSent.
    await act(async () => {
      resolveOld({ id: '4'.repeat(32), status: 'submitted' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('vl-composer-input').value).toBe('bozza nuova');
    expect(screen.queryByTestId('vl-composer-status')).toBeNull();
    expect(onSent).not.toHaveBeenCalled();
  });

  it('ciclo A -> B -> A a vista montata ignora il vecchio tentativo e non libera il lock del nuovo', async () => {
    let rejectFirst;
    let resolveSecond;
    vi.mocked(sendVlNodeCommand)
      .mockImplementationOnce(() => new Promise((_r, rej) => { rejectFirst = rej; }))
      .mockImplementationOnce(() => new Promise((res) => { resolveSecond = res; }));

    const propsA = {
      token: 'tok', ownerInstanceId: 'owner-a', nodeId: NODE_ID,
      route: ['hub-a'], sessionProfile: 'ollama', sessionAttached: true,
      generation: 1, online: true,
    };
    const propsB = { ...propsA, sessionProfile: 'sonnet' };

    const vista = render(<VlPromptComposer {...propsA} />);
    const input = screen.getByTestId('vl-composer-input');

    fireEvent.change(input, { target: { value: 'primo A' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(1);

    // A -> B -> A a vista montata (anche a generazione invariata, cambiando solo profilo):
    // la seconda visita ad A ha un'epoca nuova.
    vista.rerender(<VlPromptComposer {...propsB} />);
    vista.rerender(<VlPromptComposer {...propsA} />);

    fireEvent.change(input, { target: { value: 'secondo A' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('vl-composer-send').disabled).toBe(true);

    // Il vecchio tentativo su A fallisce: errore ignorato, bozza e lock del secondo A intatti.
    await act(async () => {
      rejectFirst(apiErr(409, 'command-in-flight'));
      await Promise.resolve();
    });
    expect(screen.queryByTestId('vl-composer-error')).toBeNull();
    expect(input.value).toBe('secondo A');
    expect(screen.getByTestId('vl-composer-send').disabled).toBe(true);

    // Il tentativo corrente chiude normalmente.
    await act(async () => {
      resolveSecond({ id: '5'.repeat(32), status: 'submitted' });
      await Promise.resolve();
    });
    await waitFor(() => expect(input.value).toBe(''));
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted');
  });

  it('disabilita invio su vista stale (nonCorrente) partendo da bozza valida e su nodo offline', () => {
    const vista = render(<VlPromptComposer token="tok" nodeId={NODE_ID} online nonCorrente={false} />);
    const input = screen.getByTestId('vl-composer-input');

    // Bozza valida e inviabile prima della sospensione.
    fireEvent.change(input, { target: { value: 'bozza valida pronta' } });
    expect(screen.getByTestId('vl-composer-send').disabled).toBe(false);

    // Diventa stale con online=true: la bozza resta, ma la guardia stale blocca input e submit.
    vista.rerender(<VlPromptComposer token="tok" nodeId={NODE_ID} online nonCorrente />);
    expect(screen.getByTestId('vl-composer-input').value).toBe('bozza valida pronta');
    expect(screen.getByTestId('vl-composer-stale')).toBeTruthy();
    expect(screen.getByTestId('vl-composer-input').disabled).toBe(true);
    expect(screen.getByTestId('vl-composer-send').disabled).toBe(true);
    fireEvent.submit(screen.getByTestId('vl-composer'));
    expect(sendVlNodeCommand).not.toHaveBeenCalled();

    // Nodo offline con la stessa bozza valida: guardia offline blocca input e submit.
    vista.rerender(<VlPromptComposer token="tok" nodeId={NODE_ID} online={false} nonCorrente={false} />);
    expect(screen.getByTestId('vl-composer-offline')).toBeTruthy();
    expect(screen.getByTestId('vl-composer-input').disabled).toBe(true);
    expect(screen.getByTestId('vl-composer-send').disabled).toBe(true);
    fireEvent.submit(screen.getByTestId('vl-composer'));
    expect(sendVlNodeCommand).not.toHaveBeenCalled();
  });

  it('correla lo stato per ID su lastAck: inviato, vecchio ack ignorato, inflight, confermato, rifiuto e esito ignoto', async () => {
    vi.mocked(sendVlNodeCommand)
      .mockResolvedValueOnce({ id: 'cmd-1', status: 'submitted' })
      .mockResolvedValueOnce({ id: 'cmd-2', status: 'submitted' })
      .mockResolvedValueOnce({ id: 'cmd-3', status: 'submitted' });

    const oldAck = { id: 'cmd-OLD', status: 'ok', result: {}, at: 100 };
    const vista = render(
      <VlPromptComposer token="tok" nodeId={NODE_ID} generation={1} online lastAck={oldAck} />,
    );
    const input = screen.getByTestId('vl-composer-input');

    // 1. 202 -> «inviato al nodo», ignora cmd-OLD.
    fireEvent.change(input, { target: { value: 'primo' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));

    // 2. inflight con stesso ID -> in corso.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={{ id: 'cmd-1', kind: 'prompt', status: 'submitted' }}
        lastAck={oldAck}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('inflight');

    // 3. lastAck con stesso ID ok -> confermato dal nodo.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-1', status: 'ok', result: {}, at: 200 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('accepted');

    // 4. Rifiuto del nodo in lastAck -> alert localizzato, nessun testo grezzo, nessun retry.
    fireEvent.change(input, { target: { value: 'secondo' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-2', status: 'error', result: { code: 'no-session', detail: 'raw-device-secret' }, at: 300 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('rejected');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Prompt rifiutato: nessuna sessione attiva sul nodo.');
    expect(screen.getByTestId('vl-composer-status').textContent).not.toMatch(/raw-device-secret/);
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(2);

    // 5. Esito ignoto se un altro comando sovrascrive lastAck prima del nostro ack.
    fireEvent.change(input, { target: { value: 'terzo' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-ALTRO', status: 'ok', result: {}, at: 400 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('unknown');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Esito ignoto: controlla la sessione prima di riprovare.');
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(3);
  });

  it('tratta gli ACK sintetici del broker (delivery-unknown e stale-session) come esito ignoto senza retry', async () => {
    vi.mocked(sendVlNodeCommand)
      .mockResolvedValueOnce({ id: 'cmd-du', status: 'submitted' })
      .mockResolvedValueOnce({ id: 'cmd-ss', status: 'submitted' });

    const vista = render(<VlPromptComposer token="tok" nodeId={NODE_ID} generation={1} online />);
    const input = screen.getByTestId('vl-composer-input');

    // delivery-unknown emesso dal broker quando il nodo ripolla senza ack.
    fireEvent.change(input, { target: { value: 'primo' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-du', status: 'error', result: { code: 'delivery-unknown', detail: 'device repolled without ack' }, at: 200 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('unknown');
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery-final')).toBe('true');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Esito ignoto: controlla la sessione prima di riprovare.');
    expect(screen.getByTestId('vl-composer-status').textContent).not.toMatch(/device repolled/);
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(1);

    // stale-session emesso dal broker su cambio sessionId prima dell'ack.
    fireEvent.change(input, { target: { value: 'secondo' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-ss', status: 'error', result: { code: 'stale-session', detail: 'session changed' }, at: 300 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('unknown');
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery-final')).toBe('true');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Esito ignoto: controlla la sessione prima di riprovare.');
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(2);
  });

  it('dopo la scadenza di osservazione senza ACK passa a esito ignoto anche a nodo offline con inflight appeso', async () => {
    expect(VL_PROMPT_ACK_TIMEOUT_MS).toBe(45_000);
    vi.mocked(sendVlNodeCommand).mockResolvedValueOnce({ id: 'cmd-timeout', status: 'submitted' });

    const vista = render(
      <VlPromptComposer token="tok" nodeId={NODE_ID} generation={1} online ackTimeoutMs={120} />,
    );
    fireEvent.change(screen.getByTestId('vl-composer-input'), { target: { value: 'senza ack' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));

    // Il nodo va offline mentre broker.list() mantiene ancora inflight non nullo.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online={false}
        inflight={{ id: 'cmd-timeout', kind: 'prompt', status: 'submitted' }}
        lastAck={null}
        ackTimeoutMs={120}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('inflight');

    await waitFor(
      () => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('unknown'),
      { timeout: 2000 },
    );
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Esito ignoto: controlla la sessione prima di riprovare.');
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(1);
  });

  it('preserva l esito terminale gia osservato anche se un altra UI sovrascrive lastAck', async () => {
    vi.mocked(sendVlNodeCommand)
      .mockResolvedValueOnce({ id: 'cmd-ok', status: 'submitted' })
      .mockResolvedValueOnce({ id: 'cmd-rej', status: 'submitted' });

    const vista = render(<VlPromptComposer token="tok" nodeId={NODE_ID} generation={1} online />);
    const input = screen.getByTestId('vl-composer-input');

    // Esito confermato gia' visto -> resta accepted se poi arriva l'ACK di un altro comando.
    fireEvent.change(input, { target: { value: 'primo' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-ok', status: 'ok', result: {}, at: 200 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('accepted');

    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={{ id: 'cmd-OTHER-2', kind: 'status', status: 'submitted' }}
        lastAck={{ id: 'cmd-OTHER-1', status: 'ok', result: {}, at: 300 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('accepted');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Confermato dal nodo.');

    // Esito rifiutato con codice VL reale `session-profile-unresolved` -> resta rejected dopo altro ACK.
    fireEvent.change(input, { target: { value: 'secondo' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-rej', status: 'error', result: { code: 'session-profile-unresolved' }, at: 400 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('rejected');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Prompt rifiutato: profilo non risolto sul nodo.');

    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-OTHER-3', status: 'ok', result: {}, at: 500 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('rejected');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Prompt rifiutato: profilo non risolto sul nodo.');
  });

  it('esclude inflight estraneo della baseline pre-submit ma marca ignoto un nuovo inflight estraneo successivo', async () => {
    vi.mocked(sendVlNodeCommand)
      .mockResolvedValueOnce({ id: 'cmd-MINE', status: 'submitted' })
      .mockResolvedValueOnce({ id: 'cmd-MINE-2', status: 'submitted' });

    const vista = render(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={{ id: 'cmd-PREV', kind: 'status', status: 'submitted' }}
        lastAck={{ id: 'cmd-OLDER', status: 'ok', result: {}, at: 100 }}
      />,
    );
    const input = screen.getByTestId('vl-composer-input');

    // Al submit la fotografia UI ha ancora cmd-PREV in inflight, gia' chiuso sul broker
    // prima del nostro 202: deve restare submitted, non inflight ne' unknown.
    fireEvent.change(input, { target: { value: 'primo dopo prev' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));

    // Il poll successivo porta il nostro cmd-MINE in volo e l'ACK di cmd-PREV: stato inflight.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={{ id: 'cmd-MINE', kind: 'prompt', status: 'submitted' }}
        lastAck={{ id: 'cmd-PREV', status: 'ok', result: {}, at: 150 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('inflight');

    // Un NUOVO comando estraneo (non in baseline) prende lo slot inflight: esito ignoto.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={{ id: 'cmd-NEW-FOREIGN', kind: 'status', status: 'submitted' }}
        lastAck={{ id: 'cmd-PREV', status: 'ok', result: {}, at: 150 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('unknown');

    // Secondo invio con cmd-NEW-FOREIGN nella baseline pre-submit: submitted e poi accepted al suo ACK.
    fireEvent.change(input, { target: { value: 'secondo pulito' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-MINE-2', status: 'ok', result: {}, at: 200 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('accepted');
  });

  it('ignoto provvisorio da inflight estraneo B durante POST pendente di C lascia poi chiudere accepted su lastAck C', async () => {
    let resolveC;
    vi.mocked(sendVlNodeCommand).mockImplementationOnce(() => new Promise((r) => { resolveC = r; }));

    const ackA = { id: 'cmd-A', status: 'ok', result: {}, at: 100 };
    const vista = render(
      <VlPromptComposer token="tok" nodeId={NODE_ID} generation={1} online inflight={null} lastAck={ackA} />,
    );
    fireEvent.change(screen.getByTestId('vl-composer-input'), { target: { value: 'prompt C' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(1);

    // Fotografia ritardata di un comando estraneo B in volo mentre il POST di C e' ancora pendente.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={{ id: 'cmd-B', kind: 'status', status: 'submitted' }}
        lastAck={ackA}
      />,
    );

    // Il POST di C risolve 202: l'ID estraneo B produce solo un ignoto PROVVISORIO (non congelato).
    await act(async () => {
      resolveC({ id: 'cmd-C', status: 'submitted' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('unknown');
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery-final')).toBe('false');

    // Arriva l'ACK valido per C: chiude in accepted definitivo e resta tale anche dopo altri ACK.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-C', status: 'ok', result: {}, at: 300 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('accepted');
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery-final')).toBe('true');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Confermato dal nodo.');

    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-D', status: 'ok', result: {}, at: 400 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('accepted');
  });

  it('ignoto provvisorio da lastAck estraneo B durante POST pendente di C lascia poi chiudere rejected su lastAck C', async () => {
    let resolveC;
    vi.mocked(sendVlNodeCommand).mockImplementationOnce(() => new Promise((r) => { resolveC = r; }));

    const ackA = { id: 'cmd-A', status: 'ok', result: {}, at: 100 };
    const vista = render(
      <VlPromptComposer token="tok" nodeId={NODE_ID} generation={1} online inflight={null} lastAck={ackA} />,
    );
    fireEvent.change(screen.getByTestId('vl-composer-input'), { target: { value: 'prompt C rifiutato' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(1);

    // Fotografia ritardata con lastAck di B ok mentre il POST di C e' ancora pendente.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-B', status: 'ok', result: {}, at: 200 }}
      />,
    );

    // Arriva il 202 per C: ignoto provvisorio, non congelato in terminal.
    await act(async () => {
      resolveC({ id: 'cmd-C', status: 'submitted' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('unknown');
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery-final')).toBe('false');

    // Arriva l'ACK di errore per C: chiude in rejected definitivo.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-C', status: 'error', result: { code: 'no-session' }, at: 300 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('rejected');
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery-final')).toBe('true');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Prompt rifiutato: nessuna sessione attiva sul nodo.');
  });

  it('solo l ACK della baseline senza il nostro inflight resta submitted e non conferma ne rifiuta', async () => {
    vi.mocked(sendVlNodeCommand).mockResolvedValueOnce({ id: 'cmd-C', status: 'submitted' });

    const vista = render(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={{ id: 'cmd-PREV', kind: 'status', status: 'submitted' }}
        lastAck={{ id: 'cmd-A', status: 'ok', result: {}, at: 100 }}
      />,
    );
    fireEvent.change(screen.getByTestId('vl-composer-input'), { target: { value: 'solo baseline ack' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));

    // Solo l'ACK positivo di cmd-PREV (baseline inflight), con inflight=null: non conferma C.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-PREV', status: 'ok', result: {}, at: 150 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted');
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery-final')).toBe('false');

    // Solo l'ACK di errore di cmd-PREV, con inflight=null: non rifiuta C.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-PREV', status: 'error', result: { code: 'no-session' }, at: 160 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted');
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery-final')).toBe('false');

    // Anche con il solo ACK originale cmd-A e inflight=null resta submitted.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-A', status: 'ok', result: {}, at: 100 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted');

    // L'ACK esatto di C chiude correttamente.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-C', status: 'ok', result: {}, at: 200 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('accepted');
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery-final')).toBe('true');
  });

  it('un ID estraneo senza seguito resta provvisorio e diventa ignoto definitivo alla scadenza senza retry', async () => {
    vi.mocked(sendVlNodeCommand).mockResolvedValueOnce({ id: 'cmd-D', status: 'submitted' });

    const ackA = { id: 'cmd-A', status: 'ok', result: {}, at: 100 };
    const vista = render(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null} lastAck={ackA} ackTimeoutMs={120}
      />,
    );
    fireEvent.change(screen.getByTestId('vl-composer-input'), { target: { value: 'estraneo senza seguito' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));

    // Arriva un ID estraneo senza seguito: subito ignoto provvisorio (non terminale).
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null}
        lastAck={{ id: 'cmd-ESTR', status: 'ok', result: {}, at: 200 }}
        ackTimeoutMs={120}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('unknown');
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery-final')).toBe('false');

    // Alla scadenza del timer ridotto diventa ignoto definitivo senza retry automatico.
    await waitFor(
      () => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery-final')).toBe('true'),
      { timeout: 2000 },
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('unknown');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Esito ignoto: controlla la sessione prima di riprovare.');
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(1);

    // Una volta scaduto e congelato, anche un ritorno alla baseline non cambia lo stato.
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        inflight={null} lastAck={ackA} ackTimeoutMs={120}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('unknown');
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery-final')).toBe('true');
  });

  it('usa solo proprieta proprie nella mappa dei rifiuti (chiavi di prototipo come constructor/toString)', async () => {
    vi.mocked(sendVlNodeCommand)
      .mockResolvedValueOnce({ id: 'cmd-proto-1', status: 'submitted' })
      .mockResolvedValueOnce({ id: 'cmd-proto-2', status: 'submitted' });

    const vista = render(<VlPromptComposer token="tok" nodeId={NODE_ID} generation={1} online />);
    const input = screen.getByTestId('vl-composer-input');

    fireEvent.change(input, { target: { value: 'uno' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        lastAck={{ id: 'cmd-proto-1', status: 'error', result: { code: 'constructor' }, at: 200 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('rejected');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Prompt rifiutato dal nodo.');

    fireEvent.change(input, { target: { value: 'due' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));
    vista.rerender(
      <VlPromptComposer
        token="tok" nodeId={NODE_ID} generation={1} online
        lastAck={{ id: 'cmd-proto-2', status: 'error', result: { code: 'toString' }, at: 300 }}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('rejected');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Prompt rifiutato dal nodo.');
  });

  it('traduce errori HTTP da codici noti senza testo grezzo ne codici inglesi (409, 400, 413, 5xx) e non ripete da solo', async () => {
    vi.mocked(sendVlNodeCommand)
      .mockRejectedValueOnce(apiErr(409, 'command-in-flight'))
      .mockRejectedValueOnce(apiErr(409, 'node-offline'))
      .mockRejectedValueOnce(apiErr(400, 'raw-server-validation-msg'))
      .mockRejectedValueOnce(apiErr(413, 'body too large'))
      .mockRejectedValueOnce(apiErr(502, 'bad gateway raw'));

    render(<VlPromptComposer token="tok" nodeId={NODE_ID} online />);
    const input = screen.getByTestId('vl-composer-input');
    const send = screen.getByTestId('vl-composer-send');

    fireEvent.change(input, { target: { value: 'bozza persistente' } });

    // 409 command-in-flight
    fireEvent.click(send);
    await waitFor(() => expect(screen.getByTestId('vl-composer-error').textContent).toBe('nodo occupato, riprova'));
    expect(input.value).toBe('bozza persistente');

    // 409 node-offline: localizzato senza codice inglese
    fireEvent.click(send);
    await waitFor(() => expect(screen.getByTestId('vl-composer-error').textContent).toBe('Nodo offline.'));
    expect(screen.getByTestId('vl-composer-error').textContent).not.toMatch(/node-offline/);

    // 400: localizzato senza testo grezzo del server
    fireEvent.click(send);
    await waitFor(() => expect(screen.getByTestId('vl-composer-error').textContent).toBe('Comando non valido.'));
    expect(screen.getByTestId('vl-composer-error').textContent).not.toMatch(/raw-server-validation-msg/);

    // 413: localizzato
    fireEvent.click(send);
    await waitFor(() => expect(screen.getByTestId('vl-composer-error').textContent).toBe('Richiesta troppo grande (limite 8 KiB).'));
    expect(screen.getByTestId('vl-composer-error').textContent).not.toMatch(/body too large/);

    // 5xx: esito ignoto senza testo grezzo, nessun retry automatico
    fireEvent.click(send);
    await waitFor(() => expect(screen.getByTestId('vl-composer-error').textContent).toBe('Esito ignoto: controlla la sessione prima di riprovare.'));
    expect(screen.getByTestId('vl-composer-error').textContent).not.toMatch(/bad gateway/);
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(5);
    expect(input.value).toBe('bozza persistente');
  });
});

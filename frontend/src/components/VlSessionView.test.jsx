import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../lib/api.js', () => ({ getVlNodeEvents: vi.fn(), sendVlNodeCommand: vi.fn() }));

import { getVlNodeEvents, sendVlNodeCommand } from '../lib/api.js';
import VlSessionView from './VlSessionView.jsx';
import { vlNodeToPeer } from '../lib/vl-nodes-model.js';

// Il peer arriva dalla stessa strada della produzione (vlNodeToPeer su un
// nodo nella forma di GET /api/vl-nodes), non costruito a mano.
const makePeer = (overrides = {}) => vlNodeToPeer({
  nodeId: 'f'.repeat(32),
  label: 'N900',
  pairedAt: 1700000000000,
  online: true,
  generation: 1,
  session: { attached: true, profile: 'ollama' },
  capabilities: ['status'],
  health: { state: 'running' },
  ...overrides,
});

const PEER = makePeer();
const PEER_PROMPT = makePeer({ capabilities: ['status', 'prompt'] });

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('nc_lang', 'en');
  vi.mocked(getVlNodeEvents).mockReset();
  vi.mocked(sendVlNodeCommand).mockReset();
});

describe('VlSessionView — la sessione VL nella vista larga', () => {
  it('reuses VlNodeEvents with the peer coordinates, hides composer without prompt capability, and shows identity + back', async () => {
    vi.mocked(getVlNodeEvents).mockResolvedValue({
      events: [{ seq: 1, kind: 'text', text: 'ciao dal N900' }],
      cursor: 1,
    });
    const onBack = vi.fn();
    render(<VlSessionView peer={PEER} token="token" onBack={onBack} />);
    expect(screen.getByText('N900')).toBeTruthy();
    expect(screen.getByText(/ollama/)).toBeTruthy();
    expect(screen.queryByTestId('vl-composer')).toBeNull();
    // il canale è LO STESSO componente in sola lettura, con nodeId e route
    // del peer — non un secondo fetch inventato.
    await waitFor(() => expect(getVlNodeEvents).toHaveBeenCalledWith('token', PEER.nodeId, 0, []));
    await waitFor(() => expect(screen.getByText('ciao dal N900')).toBeTruthy());
    fireEvent.click(screen.getByTitle('back'));
    expect(onBack).toHaveBeenCalled();
  });

  it('shows composer only when prompt capability is declared and disables a valid draft on stale snapshot', async () => {
    vi.mocked(getVlNodeEvents).mockResolvedValue({ events: [], cursor: 0 });
    const vista = render(<VlSessionView peer={PEER} token="token" onBack={() => {}} nonCorrente={false} />);
    expect(screen.queryByTestId('vl-composer')).toBeNull();

    // Peer corrente con prompt: prepara una bozza valida e inviabile prima della sospensione.
    vista.rerender(<VlSessionView peer={PEER_PROMPT} token="token" onBack={() => {}} nonCorrente={false} />);
    fireEvent.change(screen.getByTestId('vl-composer-input'), { target: { value: 'bozza pronta prima di stale' } });
    expect(screen.getByTestId('vl-composer-send').disabled).toBe(false);

    // Il peer diventa stale (online nella fotografia vecchia): la guardia stale blocca input e submit.
    vista.rerender(<VlSessionView peer={PEER_PROMPT} token="token" onBack={() => {}} nonCorrente />);
    expect(screen.getByTestId('vl-composer-input').value).toBe('bozza pronta prima di stale');
    expect(screen.getByTestId('vl-composer-stale')).toBeTruthy();
    expect(screen.getByTestId('vl-composer-input').disabled).toBe(true);
    expect(screen.getByTestId('vl-composer-send').disabled).toBe(true);
    fireEvent.submit(screen.getByTestId('vl-composer'));
    expect(sendVlNodeCommand).not.toHaveBeenCalled();

    // Torna corrente: invio riabilitato sulla stessa bozza valida.
    vista.rerender(<VlSessionView peer={PEER_PROMPT} token="token" onBack={() => {}} nonCorrente={false} />);
    expect(screen.queryByTestId('vl-composer-stale')).toBeNull();
    expect(screen.getByTestId('vl-composer-input').disabled).toBe(false);
    expect(screen.getByTestId('vl-composer-send').disabled).toBe(false);
  });

  it('distinguishes 202 submitted from node ack and displays reply only after node processes it', async () => {
    vi.mocked(getVlNodeEvents)
      .mockResolvedValueOnce({
        events: [
          { seq: 1, kind: 'text', text: 'stato iniziale' },
          { seq: 2, kind: 'turn_end' },
        ],
        cursor: 2,
      })
      // Subito dopo il 202 il nodo non ha ancora prodotto la risposta.
      .mockResolvedValueOnce({ events: [], cursor: 2 })
      .mockResolvedValue({
        events: [{ seq: 3, kind: 'text', text: 'risposta del N900' }],
        cursor: 3,
      });
    vi.mocked(sendVlNodeCommand).mockResolvedValue({ id: 'cmd-1', status: 'submitted' });

    const vista = render(<VlSessionView peer={PEER_PROMPT} token="token" onBack={() => {}} />);
    await waitFor(() => expect(screen.getByText('stato iniziale')).toBeTruthy());

    fireEvent.change(screen.getByTestId('vl-composer-input'), { target: { value: 'come stai?' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));

    await waitFor(() => expect(sendVlNodeCommand).toHaveBeenCalledWith(
      'token', PEER_PROMPT.nodeId, 'prompt', { text: 'come stai?' }, [],
    ));
    // Dopo il 202: stato «inviato al nodo», nessuna risposta ancora visibile.
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));
    expect(screen.queryByText('risposta del N900')).toBeNull();

    // Il peer aggiornato riporta l'ack positivo per lo stesso ID e il poll successivo porta la risposta.
    vista.rerender(
      <VlSessionView
        peer={makePeer({
          capabilities: ['status', 'prompt'],
          lastAck: { id: 'cmd-1', status: 'ok', result: {}, at: 2000 },
        })}
        token="token"
        onBack={() => {}}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('accepted');
    await waitFor(() => expect(screen.getByText('risposta del N900')).toBeTruthy(), { timeout: 4000 });
  });

  it('shows node rejection from lastAck (session-profile-unresolved) and resets draft/status on generation change', async () => {
    vi.mocked(getVlNodeEvents).mockResolvedValue({ events: [], cursor: 0 });
    vi.mocked(sendVlNodeCommand).mockResolvedValue({ id: 'cmd-rej', status: 'submitted' });

    const vista = render(<VlSessionView peer={PEER_PROMPT} token="token" onBack={() => {}} />);
    fireEvent.change(screen.getByTestId('vl-composer-input'), { target: { value: 'prova' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    await waitFor(() => expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('submitted'));

    vista.rerender(
      <VlSessionView
        peer={makePeer({
          capabilities: ['status', 'prompt'],
          lastAck: { id: 'cmd-rej', status: 'error', result: { code: 'session-profile-unresolved' }, at: 2000 },
        })}
        token="token"
        onBack={() => {}}
      />,
    );
    expect(screen.getByTestId('vl-composer-status').getAttribute('data-delivery')).toBe('rejected');
    expect(screen.getByTestId('vl-composer-status').textContent).toBe('Prompt rejected: profile unresolved on the node.');

    // Cambio generazione: bozza e stato precedente vengono azzerati.
    fireEvent.change(screen.getByTestId('vl-composer-input'), { target: { value: 'bozza gen 1' } });
    vista.rerender(
      <VlSessionView
        peer={makePeer({ generation: 2, capabilities: ['status', 'prompt'] })}
        token="token"
        onBack={() => {}}
      />,
    );
    expect(screen.getByTestId('vl-composer-input').value).toBe('');
    expect(screen.queryByTestId('vl-composer-status')).toBeNull();
  });

  it.each([
    ['session.profile', { session: { attached: true, profile: 'sonnet' } }],
    ['session.attached', { session: { attached: false, profile: 'ollama' } }],
  ])('resets composer draft and ignores stale completion when %s changes at unchanged generation', async (_campo, patch) => {
    vi.mocked(getVlNodeEvents).mockResolvedValue({ events: [], cursor: 0 });
    let resolveOld;
    vi.mocked(sendVlNodeCommand).mockImplementationOnce(() => new Promise((r) => { resolveOld = r; }));

    const vista = render(<VlSessionView peer={PEER_PROMPT} token="token" onBack={() => {}} />);
    fireEvent.change(screen.getByTestId('vl-composer-input'), { target: { value: 'bozza vecchia' } });
    fireEvent.click(screen.getByTestId('vl-composer-send'));
    expect(sendVlNodeCommand).toHaveBeenCalledTimes(1);

    // Cambia solo profilo o stato di attacco, con generation=1 invariata.
    vista.rerender(
      <VlSessionView
        peer={makePeer({ capabilities: ['status', 'prompt'], generation: 1, ...patch })}
        token="token"
        onBack={() => {}}
      />,
    );
    expect(screen.getByTestId('vl-composer-input').value).toBe('');
    fireEvent.change(screen.getByTestId('vl-composer-input'), { target: { value: 'bozza nuova' } });

    await act(async () => {
      resolveOld({ id: 'cmd-stale', status: 'submitted' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('vl-composer-input').value).toBe('bozza nuova');
    expect(screen.queryByTestId('vl-composer-status')).toBeNull();
  });

  it('disables the composer when the peer is offline', () => {
    vi.mocked(getVlNodeEvents).mockResolvedValue({ events: [], cursor: 0 });
    const offlinePeer = makePeer({ online: false, capabilities: ['status', 'prompt'] });
    render(<VlSessionView peer={offlinePeer} token="token" onBack={() => {}} />);
    expect(screen.getByTestId('vl-composer-input').disabled).toBe(true);
    expect(screen.getByTestId('vl-composer-send').disabled).toBe(true);
  });

  it('renders nothing without a peer instead of a broken frame', () => {
    const { container } = render(<VlSessionView peer={null} token="token" onBack={() => {}} />);
    expect(container.firstChild).toBeNull();
  });
});

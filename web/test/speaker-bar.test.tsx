// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { SpeakerBar } from '../src/components/SpeakerBar';
import { speakersApi, useSpeakers } from '../src/lib/speakers';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('changes the rooms only when the volume was really moved', async () => {
  const send = vi.spyOn(speakersApi, 'roomVolume').mockResolvedValue({});
  const room = (id: string, volume: number) => ({ id, name: id, createdAt: '', speakerIds: [], online: true, volume, muted: false, sessionId: 's' });
  useSpeakers.setState({
    allowed: true, refresh: async () => {}, checkAccess: async () => true,
    state: { configured: true, online: true, rooms: [room('kitchen', 20), room('attic', 60)], sessions: [{
      id: 's', streamId: 'x', roomIds: ['kitchen', 'attic'], state: 'playing', error: null, index: 0, repeat: 'off', positionSec: 0,
      track: { itemId: 'i', title: 'Song' }, durationSec: 100, queue: [],
    }] },
  });
  render(<MemoryRouter><SpeakerBar /></MemoryRouter>);
  const slider = screen.getByLabelText('Speakers volume');
  fireEvent.keyUp(slider, { key: 'Tab' });
  fireEvent.pointerUp(slider);
  expect(send).not.toHaveBeenCalled();
  fireEvent.change(slider, { target: { value: '50' } });
  fireEvent.pointerUp(slider);
  expect(send.mock.calls).toEqual([['kitchen', 50], ['attic', 50]]);
  // The next step is kept when the answer to the first one arrives in between.
  fireEvent.change(slider, { target: { value: '51' } });
  await act(async () => {});
  // With the keyboard it is sent once the steps stop.
  await waitFor(() => expect(send.mock.calls.slice(2)).toEqual([['kitchen', 51], ['attic', 51]]));
});

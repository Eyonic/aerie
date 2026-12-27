// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MediaItem } from '../src/lib/model';

const similarSongs = vi.fn<(id: string) => Promise<MediaItem[]>>();
vi.mock('../src/lib/api', async original => {
  const real = await original<typeof import('../src/lib/api')>();
  return { ...real, api: { ...real.api, media: { ...real.api.media, similarSongs: (id: string) => similarSongs(id) } } };
});

import { playSimilar } from '../src/pages/Music';
import { usePlayer, useToasts, type Track } from '../src/lib/store';

const song = (id: string): MediaItem => ({ id, type: 'Audio', name: `Song ${id}`, runtimeTicks: 1_800_000_000 });
const track = (id: string): Track => ({ id, title: id, streamUrl: `/${id}`, kind: 'music' });
const queueIds = () => usePlayer.getState().queue.map(t => t.id);
const toasts = () => useToasts.getState().toasts.map(t => t.title);
function answerLater() {
  let answer!: (songs: MediaItem[]) => void;
  similarSongs.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  return (ids: string[]) => answer(ids.map(song));
}

beforeEach(() => {
  similarSongs.mockReset();
  if (usePlayer.getState().shuffle) usePlayer.getState().toggleShuffle();
  usePlayer.getState().clear();
  useToasts.setState({ toasts: [] });
});
afterEach(() => { document.body.innerHTML = ''; });

it('plays the chosen song first and then the similar ones', async () => {
  similarSongs.mockResolvedValue(['a', 'b', 'c'].map(song));
  await playSimilar(song('a'));
  expect(queueIds()).toEqual(['a', 'b', 'c']);
  expect(usePlayer.getState()).toMatchObject({ index: 0, playing: true });
  expect(toasts()).toEqual(['Playing similar songs']);
});

it('asks once for repeated taps, and works again afterwards', async () => {
  const answer = answerLater();
  const first = playSimilar(song('a'));
  await playSimilar(song('a'));
  expect(similarSongs).toHaveBeenCalledTimes(1);
  answer(['a', 'b']);
  await first;
  similarSongs.mockResolvedValue(['a', 'c'].map(song));
  await playSimilar(song('a'));
  expect(similarSongs).toHaveBeenCalledTimes(2);
});

it('the last of two different songs wins, whichever answer comes first', async () => {
  const answerA = answerLater(), answerB = answerLater();
  const a = playSimilar(song('a')), b = playSimilar(song('b'));
  answerB(['b', 'x']); await b;
  answerA(['a', 'y']); await a;
  expect(queueIds()).toEqual(['b', 'x']);
});

it.each<[string, () => void]>([
  ['another song', () => usePlayer.getState().playQueue([track('z')], 0)],
  ['another song of the same queue', () => usePlayer.getState().playAt(2)],
  ['a song added to the queue', () => usePlayer.getState().addToQueue(track('z'))],
  ['a film', () => { document.body.append(document.createElement('video')); }],
])('does not overrule %s chosen meanwhile', async (_name, choose) => {
  usePlayer.getState().playQueue([track('p'), track('q'), track('r')], 0);
  usePlayer.setState({ duration: 180, currentTime: 20 });
  const answer = answerLater();
  const pending = playSimilar(song('a'));
  choose();
  const chosen = queueIds();
  const current = usePlayer.getState().current?.id;
  answer(['a', 'b']);
  await pending;
  expect(queueIds()).toEqual(chosen);
  expect(usePlayer.getState().current?.id).toBe(current);
  expect(toasts()).toEqual([]);
});

it('still starts when the old song simply ended meanwhile', async () => {
  usePlayer.getState().playQueue([track('p'), track('q')], 0);
  usePlayer.setState({ duration: 180, currentTime: 179.8 });
  const answer = answerLater();
  const pending = playSimilar(song('a'));
  usePlayer.getState().next();
  answer(['a', 'b']);
  await pending;
  expect(queueIds()).toEqual(['a', 'b']);
});

it('still starts when shuffle was turned on meanwhile', async () => {
  usePlayer.getState().playQueue(['p', 'q', 'r'].map(track), 2);
  usePlayer.setState({ duration: 180, currentTime: 20 });
  const answer = answerLater();
  const pending = playSimilar(song('a'));
  usePlayer.getState().toggleShuffle();
  answer(['a', 'b']);
  await pending;
  expect(queueIds()).toEqual(['a', 'b']);
});

it('lets the song that is already playing play on, without repeating what was heard', async () => {
  usePlayer.getState().playQueue([track('b'), track('a'), track('old')], 1);
  usePlayer.setState({ duration: 180, currentTime: 60 });
  const { selectionId } = usePlayer.getState();
  similarSongs.mockResolvedValue(['a', 'b', 'c'].map(song));
  await playSimilar(song('a'));
  expect(queueIds()).toEqual(['b', 'a', 'c']);
  expect(usePlayer.getState()).toMatchObject({ index: 1, currentTime: 60, selectionId, playing: true });
});

it('leaves the player alone when nothing is similar or the server fails', async () => {
  usePlayer.getState().playQueue([track('p')], 0);
  similarSongs.mockResolvedValueOnce([song('a')]);
  await playSimilar(song('a'));
  similarSongs.mockRejectedValueOnce(new Error('jellyfin_unavailable'));
  await playSimilar(song('a'));
  expect(queueIds()).toEqual(['p']);
  expect(toasts()).toEqual(['No similar songs found', 'Could not find similar songs']);
});

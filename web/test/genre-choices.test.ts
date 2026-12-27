import { expect, it } from 'vitest';
import { genreChoices, nextFoundGenres, readBrowseFilters } from '../src/lib/browse-filters';

const ALL = ['Action', 'Comedy', 'Drama'];
const page = (genres: string[][], total = genres.length) => ({ items: genres.map(g => ({ genres: g })), total });

it('a narrowed result that fits on one page only offers its own genres', () => {
  const found = nextFoundGenres(null, { favorites: true, genre: 'all' }, page([['Drama'], ['Drama', 'Comedy']]));
  expect(genreChoices(ALL, found, 'all')).toEqual(['Comedy', 'Drama']);
});

it('a result with more pages offers everything: the rest is unknown', () => {
  expect(genreChoices(ALL, nextFoundGenres(null, { favorites: true }, page([['Drama']], 80)), 'all')).toEqual(ALL);
});

it('picking a genre keeps the other choices, whatever the sort; another filter forgets them', () => {
  const found = nextFoundGenres(null, { favorites: true }, page([['Drama'], ['Comedy']]));
  const picked = nextFoundGenres(found, { q: '', favorites: true, genre: 'Drama', sort: 'title' }, page([['Drama']]));
  expect(genreChoices(ALL, picked, 'Drama')).toEqual(['Comedy', 'Drama']);
  expect(nextFoundGenres(found, { genre: 'Drama' }, page([['Drama']]))).toBeNull();
});

it('searching leaves the chips alone', () => {
  const found = nextFoundGenres(null, { favorites: true }, page([['Drama'], ['Comedy']]));
  const typed = nextFoundGenres(found, { q: 'zz', favorites: true, genre: 'all' }, page([]));
  expect(genreChoices(ALL, typed, 'all')).toEqual(['Comedy', 'Drama']);
  expect(nextFoundGenres(typed, { q: 'zz', favorites: true, genre: 'Drama' }, page([]))).toBe(found);
  // Unknown stays unknown: a search result says nothing about the rest of the list.
  expect(nextFoundGenres(null, { q: 'zz', favorites: true }, page([['Drama']]))).toBeNull();
  expect(nextFoundGenres(found, { q: 'zz' }, page([['Drama']]))).toBeNull();
});

it('the chosen genre can always be switched off', () => {
  const nothing = nextFoundGenres(null, { favorites: true }, page([]));
  expect(genreChoices(ALL, nothing, 'all')).toEqual([]);
  expect(genreChoices(ALL, nothing, 'Action')).toEqual(['Action']);
});

it('newest first is the default sort and an earlier choice in the address wins', () => {
  expect(readBrowseFilters(new URLSearchParams()).sort).toBe('recent');
  expect(readBrowseFilters(new URLSearchParams('sort=title')).sort).toBe('title');
});

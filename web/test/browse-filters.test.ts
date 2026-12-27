import { expect, it } from 'vitest';
import { DEFAULT_FILTERS, browseOpts, isFiltering, readBrowseFilters, writeBrowseFilters } from '../src/lib/browse-filters';

const PERSON = 'a'.repeat(32);

it('restores every grid filter from the URL', () => {
  const filters = readBrowseFilters(new URLSearchParams(
    `q=alien&genre=Horror&sort=title&unwatched=1&mylist=1&person=${PERSON.toUpperCase()}&personName=Sigourney+Weaver&year=1979&letter=a`));
  expect(filters).toEqual({
    ...DEFAULT_FILTERS, query: 'alien', genre: 'Horror', sort: 'title', unwatched: true, mine: true,
    person: PERSON, personName: 'Sigourney Weaver', year: '1979', letter: 'A',
  });
  expect(isFiltering(filters)).toBe(true);
  expect(browseOpts(filters)).toMatchObject({ q: 'alien', person: PERSON, year: '1979', letter: 'A', unwatched: true, favorites: true });
});

it('treats a hand-edited or stale URL as "no filter" instead of sending the server something it rejects', () => {
  const filters = readBrowseFilters(new URLSearchParams('sort=evil&person=../Users&personName=x&studio=1&year=12345&letter=AB&unwatched=yes'));
  expect(filters).toEqual(DEFAULT_FILTERS);
  expect(isFiltering(filters)).toBe(false);
  // The jump bar only exists for the title sort, so a letter elsewhere would be an invisible filter.
  expect(readBrowseFilters(new URLSearchParams('sort=rating&letter=B')).letter).toBe('');
});

it('writes only its own keys: foreign params such as ?item= survive and defaults leave no residue', () => {
  const start = new URLSearchParams(`item=${'b'.repeat(32)}&q=old&sort=title&letter=C&utm=1`);
  const next = writeBrowseFilters(start, { ...DEFAULT_FILTERS, person: PERSON, personName: 'Ada Actor' });
  expect(next.get('item')).toBe('b'.repeat(32));
  expect(next.get('utm')).toBe('1');
  expect(next.get('person')).toBe(PERSON);
  expect(next.get('personName')).toBe('Ada Actor');
  for (const gone of ['q', 'sort', 'letter', 'genre', 'unwatched', 'mylist']) expect(next.has(gone)).toBe(false);
  expect(start.get('q')).toBe('old'); // the input is not mutated
  expect(readBrowseFilters(next)).toEqual({ ...DEFAULT_FILTERS, person: PERSON, personName: 'Ada Actor' });
});

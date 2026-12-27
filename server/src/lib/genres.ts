// One genre vocabulary for the library. Jellyfin collects genres from whatever
// metadata language each item was scraped in, so a mixed library shows both
// "Actie" and "Action". Chips show one name per genre (the viewer's language
// when it is Dutch, otherwise English) and filtering by it matches every alias.

// [English, Dutch] — TMDB's movie and TV genre names.
const PAIRS: [string, string][] = [
  ['Action', 'Actie'], ['Adventure', 'Avontuur'], ['Animation', 'Animatie'], ['Comedy', 'Komedie'],
  ['Crime', 'Misdaad'], ['Documentary', 'Documentaire'], ['Drama', 'Drama'], ['Family', 'Familie'],
  ['Fantasy', 'Fantasie'], ['History', 'Geschiedenis'], ['Horror', 'Horror'], ['Music', 'Muziek'],
  ['Mystery', 'Mysterie'], ['Romance', 'Romantiek'], ['Science Fiction', 'Sciencefiction'],
  ['TV Movie', 'TV-film'], ['Thriller', 'Thriller'], ['War', 'Oorlog'], ['Western', 'Western'],
  ['Action & Adventure', 'Actie & Avontuur'], ['Kids', 'Kinderen'], ['News', 'Nieuws'],
  ['Reality', 'Reality'], ['Sci-Fi & Fantasy', 'Sciencefiction & Fantasy'], ['Soap', 'Soap'],
  ['Talk', 'Talkshow'], ['War & Politics', 'Oorlog & Politiek'],
];

const fold = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9&]+/g, '');
const byFolded = new Map<string, [string, string]>();
const spellings = new Map<[string, string], Set<string>>();
const register = (name: string, pair: [string, string]) => {
  byFolded.set(fold(name), pair);
  if (!spellings.has(pair)) spellings.set(pair, new Set());
  spellings.get(pair)!.add(name);
};
for (const pair of PAIRS) for (const name of pair) register(name, pair);
// Common spelling variants.
for (const [alias, english] of [['Science-Fiction', 'Science Fiction'], ['Sci-Fi', 'Science Fiction'], ['Romantisch', 'Romance'],
  ['Familiefilm', 'Family'], ['Tekenfilm', 'Animation'], ['Historisch', 'History']] as const) {
  register(alias, byFolded.get(fold(english))!);
}

export type GenreLanguage = 'en' | 'nl';
export function genreLanguage(preferred?: string | null): GenreLanguage {
  return /^nl\b|^dutch$|^nederlands/i.test(String(preferred || '').trim()) ? 'nl' : 'en';
}

/** Display name for a genre in the chosen language (unknown genres pass through). */
export function canonicalGenre(name: string, language: GenreLanguage = 'en'): string {
  const pair = byFolded.get(fold(name));
  return pair ? pair[language === 'nl' ? 1 : 0] : name.trim();
}

/** Every name the library may use for this genre (for an OR filter). */
export function genreAliases(name: string): string[] {
  const pair = byFolded.get(fold(name));
  return pair ? [...new Set([name.trim(), ...spellings.get(pair)!])] : [name.trim()];
}

/** One chip per genre, sorted by display name. */
export function normalizeGenreList(names: readonly string[], language: GenreLanguage = 'en', options: { sort?: boolean } = {}): string[] {
  const seen = new Map<string, string>();
  for (const name of names) {
    if (!name || !name.trim()) continue;
    const display = canonicalGenre(name, language);
    const key = fold(display);
    if (!seen.has(key)) seen.set(key, display);
  }
  const list = [...seen.values()];
  return options.sort === false ? list : list.sort((a, b) => a.localeCompare(b, language));
}

/** Jellyfin's `Genres` parameter is '|'-separated (OR). */
export function genreFilterParam(name: string): string {
  return genreAliases(String(name).slice(0, 120)).join('|');
}

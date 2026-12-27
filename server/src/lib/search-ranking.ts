// Letters NFKD leaves alone, as people type them on a plain keyboard.
const LETTERS: Record<string, string> = { ø: 'o', ß: 'ss', æ: 'ae', œ: 'oe', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i' };
// Unicode-aware: an ASCII-only filter erased every non-Latin name, so e.g. Japanese titles could never match.
// Apostrophes vanish instead of splitting the word: "dont" must find "Don't".
const norm = (v: string) => {
  let out = String(v || '');
  const ascii = !/[^\x00-\x7f]/.test(out);
  if (!ascii) out = out.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[øßæœłđðþı]/g, c => LETTERS[c]);
  return out.toLowerCase().replace(/['’‘`´]/g, '').replace(ascii ? /[^a-z0-9]+/g : /[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
};
const ARTICLE = /^(?:the|an?|de|het|een) (?=.)/;

// Edit distance in which two swapped letters ("rigns") are one mistake; gives up above `max`.
function distance(a: string, b: string, max: number) {
  if (Math.abs(a.length - b.length) > max) return Infinity;
  // One mistake cannot change both the first and the last letter; this skips most words of a large library.
  if (max === 1 && a[0] !== b[0] && a[a.length - 1] !== b[b.length - 1]) return Infinity;
  let before: number[] = [], prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i]; let low = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, before[j - 2] + 1);
      row[j] = d; if (d < low) low = d;
    }
    if (low > max) return Infinity;
    before = prev; prev = row;
  }
  return prev[b.length] <= max ? prev[b.length] : Infinity;
}

// Three letters or fewer are never a typing mistake: "it" would match "is", "in", "at"...
const allowance = (word: string) => word.length < 4 ? 0 : Math.min(3, Math.floor(word.length / 4));

/** Scores many values against one query: 1000 = the same name, 800+ = starts a word, below 640 = with typing mistakes. */
export function fuzzyScorer(query: string): (value: string) => number {
  const score = foldedScorer(norm(query));
  return value => score(norm(value));
}

function foldedScorer(q: string): (folded: string) => number {
  if (!q) return () => 0;
  const tokens = q.split(' ');
  const bare = q.replace(ARTICLE, ''), compact = q.replace(/ /g, '');
  return v => {
    if (!v) return 0;
    if (v === q) return 1000;
    if (v.replace(ARTICLE, '') === bare) return 980;
    if (v.startsWith(q)) return 900 - Math.min(80, v.length - q.length);
    if (v.includes(` ${q}`)) return 820;
    // "spiderman" and "Spider-Man", "wall e" and "WALL-E".
    if (compact.length >= 4 && v.includes(' ') !== q.includes(' ') || tokens.length > 1 && v.includes(' ')) {
      const joined = v.replace(/ /g, '');
      if (joined === compact) return 970;
      if (compact.length >= 4 && joined.startsWith(compact)) return 810;
    }
    const at = v.indexOf(q); if (at >= 0) return 750 - Math.min(100, at);
    const words = v.split(' ');
    let mistakes = 0;
    for (const token of tokens) {
      if (v.includes(token)) continue;
      const max = allowance(token); let best = Infinity;
      if (max) for (const word of words) best = Math.min(best, distance(token, word, max));
      mistakes += best;
      if (best === Infinity) break;
    }
    if (mistakes !== Infinity) return tokens.length > 1 && !mistakes ? 640 : Math.max(360, 620 - mistakes * 70);
    if (tokens.length > 1 && distance(compact, v.replace(/ /g, ''), allowance(compact)) !== Infinity) return 400;
    // Abbreviation match ("vactn" -> "vacation"). Letters scattered across the
    // whole value match almost anything, so it must stay inside one word that
    // starts the same way and is not much longer than the query.
    if (q.length < 4 || tokens.length > 1) return 0;
    for (const word of words) {
      if (word[0] !== q[0] || word.length > q.length * 2) continue;
      let qi = 0; for (const c of word) if (c === q[qi]) qi++;
      if (qi === q.length) return 350;
    }
    return 0;
  };
}

export function fuzzyScore(query: string, value: string) { return fuzzyScorer(query)(value); }

const BONUS: Record<string, number> = { Movie: 120, Series: 120, MusicArtist: 100, MusicAlbum: 40 };
const CAPS: Record<string, number> = { Movie: 12, Series: 12, MusicArtist: 3, MusicAlbum: 6, Audio: 8, Episode: 5 };

export interface RankedMedia { item: any; title: number }

// The library list is the same for every key press; fold its names once.
const foldedNames = new WeakMap<object, { name: string; credit: string }>();
function namesOf(item: any) {
  let names = foldedNames.get(item);
  if (!names) {
    names = { name: norm(item.name), credit: item.albumArtist || item.album ? norm(`${item.name} ${item.albumArtist || ''} ${item.album || ''}`) : '' };
    foldedNames.set(item, names);
  }
  return names;
}

/** Best titles first. Among equally good titles a film or series comes before an album, an album before a song.
 * `found` came from the library's own search and always counts, also when only its original title matched. */
export function rankMedia(query: string, found: any[], library: any[], options: { limit: number; caps?: boolean }): RankedMedia[] {
  const score = foldedScorer(norm(query));
  const rows = new Map<string, RankedMedia & { score: number }>();
  const artists = new Map<string, any>();
  const add = (item: any, floor: number) => {
    if (!item?.id || rows.has(item.id)) return;
    const names = namesOf(item);
    const own = score(names.name), credit = own < 800 && names.credit ? score(names.credit) - 100 : 0;
    const title = Math.max(own, credit, floor);
    if (title > 0) rows.set(item.id, { item, title, score: title + (BONUS[item.type] || 0) });
  };
  for (const item of found) add(item, 500);
  for (const item of library) {
    add(item, 0);
    // An artist has no entry of its own in the list; the albums know who made them.
    if (item.type === 'MusicAlbum' && item.artistId && item.albumArtist && !artists.has(item.artistId)) {
      artists.set(item.artistId, { id: item.artistId, type: 'MusicArtist', name: item.albumArtist, posterUrl: item.posterUrl });
    }
  }
  for (const artist of artists.values()) add(artist, 0);
  let ranked = [...rows.values()].sort((a, b) => b.score - a.score);
  // Guesses only help when there is little that really matches.
  if (ranked.filter(row => row.title >= 800).length >= 3) ranked = ranked.filter(row => row.title >= 640 || found.includes(row.item));
  if (options.caps) {
    const used: Record<string, number> = {};
    ranked = ranked.filter(row => (used[row.item.type] = (used[row.item.type] || 0) + 1) <= (CAPS[row.item.type] ?? 8));
  }
  return ranked.slice(0, options.limit);
}

/** How well a group answers the query, in steps, so a small difference in score does not make the groups jump around. */
export function groupTier(best: number): number { return best >= 950 ? 3 : best >= 800 ? 2 : best > 0 ? 1 : 0; }

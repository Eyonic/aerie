import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanTitle } from '../src/lib/media-title.js';

test('download marks leave the title of an unmatched film or album', () => {
  for (const [raw, clean] of [
    ['Mythica Stormbound (2023) [1080p] [WEBRip] [YTS.MX]', 'Mythica Stormbound'],
    ['Shark Attack 2 (2000) [REPACK] [1080p] [WEBRip] [YTS.MX]', 'Shark Attack 2'],
    ['Interstellar (2014) (2014) [1080p]', 'Interstellar'],
    ['South Park (1997) - S00E47 - Joining The Panderverse (1080p BluRay x265 10bit EAC3 5.1 Silence)', 'South Park (1997) - S00E47 - Joining The Panderverse'],
  ]) assert.equal(cleanTitle(raw, 'Movie'), clean);
  for (const [raw, clean] of [
    ['Arch Enemy - War Eternal (2014) [FLAC]', 'Arch Enemy - War Eternal'],
    ['Delain - Apocalypse & Chill (Limited Edition) [2020] Flac', 'Delain - Apocalypse & Chill (Limited Edition)'],
    ['HammerFall 2016 - Built To Last (Limited Edition) - (EAC-FLAC)', 'HammerFall 2016 - Built To Last (Limited Edition)'],
    ['HAMMERFALL [2009] [CD] No Sacrifice, No Victory [EAC-APE]', 'HAMMERFALL [2009] No Sacrifice, No Victory'],
  ]) assert.equal(cleanTitle(raw, 'MusicAlbum'), clean);
});

test('every ordinary title stays exactly as it is', () => {
  for (const [name, type] of [
    ['Charmed (2018)', 'Series'], ['[REC]', 'Movie'], ['E.T. the Extra-Terrestrial', 'Movie'], ['1917', 'Movie'],
    ['The Lord of the Rings (Extended)', 'Movie'], ['Like a Virgin [2001 Remaster]', 'MusicAlbum'], ['Planet of the Ape (ape)', 'MusicAlbum'],
    ['[1080p]', 'Movie'], ['Birthday (2019) [1080p]', 'Video'], ['Song [FLAC]', 'Audio'],
  ]) assert.equal(cleanTitle(name, type), name);
  assert.equal(cleanTitle(undefined, 'Movie'), undefined);
});

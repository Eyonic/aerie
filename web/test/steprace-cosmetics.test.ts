import { describe, expect, it } from 'vitest';
import { DEFAULT_THEME, emoteGlyph, exercisePose, frameStyle, rarityStyle, themePalette, trailStyle } from '../src/lib/steprace-cosmetics';

const FRAMES = ['frame_bronze', 'frame_silver', 'frame_gold', 'frame_neon', 'frame_fire', 'frame_ice', 'frame_leaf', 'frame_rainbow'];
const TRAILS = ['trail_spark', 'trail_fire', 'trail_rainbow', 'trail_bubbles', 'trail_stars'];
const EMOTES = ['emote_wave', 'emote_flex', 'emote_zzz', 'emote_rocket', 'emote_crown', 'emote_turtle', 'emote_coffee', 'emote_heart'];
const THEMES = ['theme_night', 'theme_forest', 'theme_beach', 'theme_neon', 'theme_snow'];

describe('cosmetic codes → styles', () => {
  it('knows every code in contract §9', () => {
    for (const code of FRAMES) expect(frameStyle(code)).toMatchObject({ known: true });
    for (const code of TRAILS) expect(trailStyle(code)?.known).toBe(true);
    for (const code of EMOTES) expect(emoteGlyph(code)).not.toBe('✨');
    for (const code of THEMES) expect(themePalette(code)).toMatchObject({ known: true, code, picture: `/art/steprace/map-${code.slice(6)}.webp` });
    expect(new Set(EMOTES.map(code => emoteGlyph(code))).size).toBe(EMOTES.length);
    expect(new Set(THEMES.map(code => themePalette(code).road)).size).toBe(THEMES.length);
  });
  it('renders nothing for "not equipped" and a neutral fallback for codes it has never seen', () => {
    expect(frameStyle(null)).toBeNull();
    expect(trailStyle(undefined)).toBeNull();
    expect(emoteGlyph('')).toBeNull();
    expect(frameStyle('frame_from_the_future')).toMatchObject({ known: false, spin: false });
    expect(frameStyle('frame_from_the_future')?.ring).toContain('gradient');
    expect(trailStyle('trail_unknown')).toMatchObject({ known: false });
    expect(trailStyle('trail_unknown')?.colors.length).toBeGreaterThan(0);
    expect(emoteGlyph('emote_unknown')).toBe('✨');
  });
  it('themes fall back to the default road, and prototype keys are not codes', () => {
    expect(themePalette(null)).toMatchObject({ code: DEFAULT_THEME, known: false });
    expect(themePalette('theme_lava')).toMatchObject({ code: DEFAULT_THEME, known: false });
    expect(themePalette('constructor')).toMatchObject({ code: DEFAULT_THEME, known: false });
    expect(frameStyle('toString')).toMatchObject({ known: false });
    expect(emoteGlyph('hasOwnProperty')).toBe('✨');
  });
  it('animated frames are exactly the conic ones', () => {
    expect(FRAMES.filter(code => frameStyle(code)?.spin)).toEqual(['frame_neon', 'frame_fire', 'frame_rainbow']);
  });
  it('unknown rarity reads as common', () => {
    expect(rarityStyle('epic').label).toBe('Epic');
    expect(rarityStyle('mythic').label).toBe('Common');
    expect(rarityStyle(null).label).toBe('Common');
  });
  it('maps exercise codes (including free-form AI ones) to a pose, generic when nothing matches', () => {
    expect(exercisePose('squats')).toBe('squat');
    expect(exercisePose('knee_pushups')).toBe('pushup');
    expect(exercisePose('wall_push_up')).toBe('pushup');
    expect(exercisePose('plank_hold')).toBe('plank');
    expect(exercisePose('calf_raises')).toBe('calf');
    expect(exercisePose('stair_climbs')).toBe('stairs');
    expect(exercisePose('stretching')).toBe('stretch');
    expect(exercisePose('ai_shadow_boxing_42')).toBe('generic');
    expect(exercisePose(null)).toBe('generic');
  });
});

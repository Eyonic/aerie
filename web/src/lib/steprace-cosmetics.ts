// Cosmetic codes (contract §9) → visuals. The server only stores codes; how a
// frame/trail/emote/theme LOOKS lives here. Every lookup has a fallback so an
// item added server-side later renders as something sane instead of crashing.
import type { ShopItem } from './steprace-api';

export interface FrameStyle { known: boolean; ring: string; spin: boolean; glow: string | null; label: string }
const FRAMES: Record<string, Omit<FrameStyle, 'known'>> = {
  frame_bronze: { ring: 'linear-gradient(135deg,#f0b27a,#8a4b1d 55%,#e8a868)', spin: false, glow: null, label: 'Bronze' },
  frame_silver: { ring: 'linear-gradient(135deg,#f8fafc,#7c8798 50%,#e2e8f0)', spin: false, glow: null, label: 'Silver' },
  frame_gold: { ring: 'linear-gradient(135deg,#fef08a,#b7791f 50%,#fde047)', spin: false, glow: 'rgba(250,204,21,0.55)', label: 'Gold' },
  frame_neon: { ring: 'conic-gradient(#22d3ee,#a855f7,#ec4899,#22d3ee)', spin: true, glow: 'rgba(168,85,247,0.65)', label: 'Neon' },
  frame_fire: { ring: 'conic-gradient(#f97316,#fde047,#ef4444,#f97316,#fde047,#f97316)', spin: true, glow: 'rgba(249,115,22,0.6)', label: 'Fire' },
  frame_ice: { ring: 'linear-gradient(160deg,#e0f2fe,#38bdf8 45%,#f0f9ff 70%,#0ea5e9)', spin: false, glow: 'rgba(56,189,248,0.5)', label: 'Ice' },
  frame_leaf: { ring: 'linear-gradient(135deg,#bbf7d0,#15803d 55%,#86efac)', spin: false, glow: null, label: 'Leaf' },
  frame_rainbow: { ring: 'conic-gradient(#ef4444,#f59e0b,#eab308,#22c55e,#06b6d4,#6366f1,#a855f7,#ef4444)', spin: true, glow: 'rgba(255,255,255,0.35)', label: 'Rainbow' },
};
const UNKNOWN_FRAME: Omit<FrameStyle, 'known'> = { ring: 'linear-gradient(135deg,#ec8e60,#c96838)', spin: false, glow: null, label: 'Frame' };
/** null/empty → no frame at all; an unknown code → a neutral brand ring. */
export function frameStyle(code: string | null | undefined): FrameStyle | null {
  if (!code) return null;
  const found = Object.prototype.hasOwnProperty.call(FRAMES, code) ? FRAMES[code] : null;
  return found ? { ...found, known: true } : { ...UNKNOWN_FRAME, known: false };
}

export interface TrailStyle { known: boolean; colors: string[]; glyph: string | null; label: string }
const TRAILS: Record<string, Omit<TrailStyle, 'known'>> = {
  trail_spark: { colors: ['#fde047', '#facc15', '#fff7ae'], glyph: null, label: 'Sparks' },
  trail_fire: { colors: ['#f97316', '#ef4444', '#fde047'], glyph: null, label: 'Fire' },
  trail_rainbow: { colors: ['#ef4444', '#f59e0b', '#22c55e', '#06b6d4', '#a855f7'], glyph: null, label: 'Rainbow' },
  trail_bubbles: { colors: ['#7dd3fc', '#bae6fd', '#e0f2fe'], glyph: 'ring', label: 'Bubbles' },
  trail_stars: { colors: ['#fde68a', '#c4b5fd', '#f9a8d4'], glyph: '★', label: 'Stars' },
};
export function trailStyle(code: string | null | undefined): TrailStyle | null {
  if (!code) return null;
  const found = Object.prototype.hasOwnProperty.call(TRAILS, code) ? TRAILS[code] : null;
  return found ? { ...found, known: true } : { colors: ['#a5b4fc', '#818cf8', '#c7d2fe'], glyph: null, label: 'Trail', known: false };
}

const EMOTES: Record<string, string> = {
  emote_wave: '👋', emote_flex: '💪', emote_zzz: '💤', emote_rocket: '🚀', emote_crown: '👑', emote_turtle: '🐢', emote_coffee: '☕', emote_heart: '❤️',
};
export function emoteGlyph(code: string | null | undefined): string | null {
  if (!code) return null;
  return Object.prototype.hasOwnProperty.call(EMOTES, code) ? EMOTES[code] : '✨';
}

export type Scenery = 'hills' | 'trees' | 'palms' | 'grid' | 'pines';
export interface ThemePalette {
  code: string; known: boolean; label: string; picture: string; sky: [string, string, string]; roadEdge: string; road: string; dash: string; progress: string;
  sceneryA: string; sceneryB: string; scenery: Scenery; mark: string; text: string; accent: string;
}
const THEMES: Record<string, Omit<ThemePalette, 'code' | 'known'>> = {
  theme_night: { picture: '/art/steprace/map-night.webp', label: 'Night', sky: ['#10172a', '#0f0f16', '#0d1512'], roadEdge: '#594331', road: '#89735b', dash: 'rgba(248,250,252,0.55)', progress: '#c96838', sceneryA: '#133024', sceneryB: '#0f2a20', scenery: 'hills', mark: '#94a3b8', text: '#cbd5e1', accent: '#fde68a' },
  theme_forest: { picture: '/art/steprace/map-forest.webp', label: 'Forest', sky: ['#0b2416', '#0d1f14', '#07140d'], roadEdge: '#59472c', road: '#a08757', dash: 'rgba(254,243,199,0.6)', progress: '#16a34a', sceneryA: '#166534', sceneryB: '#14532d', scenery: 'trees', mark: '#a7f3d0', text: '#d1fae5', accent: '#fde68a' },
  theme_beach: { picture: '/art/steprace/map-beach.webp', label: 'Beach', sky: ['#0c4a6e', '#155e75', '#a16207'], roadEdge: '#a77c49', road: '#d8b67a', dash: 'rgba(255,255,255,0.75)', progress: '#06b6d4', sceneryA: '#15803d', sceneryB: '#854d0e', scenery: 'palms', mark: '#fef3c7', text: '#fef9c3', accent: '#fff7ed' },
  theme_neon: { picture: '/art/steprace/map-neon.webp', label: 'Neon', sky: ['#1a0533', '#0a0a1f', '#03121f'], roadEdge: '#e879f9', road: '#0b0b1e', dash: 'rgba(34,211,238,0.9)', progress: '#d946ef', sceneryA: '#22d3ee', sceneryB: '#a855f7', scenery: 'grid', mark: '#67e8f9', text: '#f0abfc', accent: '#67e8f9' },
  theme_snow: { picture: '/art/steprace/map-snow.webp', label: 'Snow', sky: ['#1e3a5f', '#27466b', '#3b5b80'], roadEdge: '#718987', road: '#b2c5bd', dash: 'rgba(255,255,255,0.85)', progress: '#38bdf8', sceneryA: '#e2e8f0', sceneryB: '#14532d', scenery: 'pines', mark: '#e0f2fe', text: '#f1f5f9', accent: '#ffffff' },
};
export const DEFAULT_THEME = 'theme_night';
/** Themes change the whole road, so an unknown/absent code falls back to the default look rather than a guess. */
export function themePalette(code: string | null | undefined): ThemePalette {
  const known = !!code && Object.prototype.hasOwnProperty.call(THEMES, code);
  const key = known ? code as string : DEFAULT_THEME;
  return { ...THEMES[key], code: key, known };
}

export const RARITY: Record<ShopItem['rarity'], { label: string; text: string; border: string; bg: string }> = {
  common: { label: 'Common', text: 'text-slate-300', border: 'border-slate-400/30', bg: 'from-slate-400/10' },
  rare: { label: 'Rare', text: 'text-sky-300', border: 'border-sky-400/40', bg: 'from-sky-400/15' },
  epic: { label: 'Epic', text: 'text-fuchsia-300', border: 'border-fuchsia-400/50', bg: 'from-fuchsia-500/20' },
};
export const rarityStyle = (rarity: string | null | undefined) => RARITY[(rarity as ShopItem['rarity'])] || RARITY.common;
export const SLOT_LABEL: Record<string, string> = { frame: 'Frames', trail: 'Trails', emote: 'Emotes', theme: 'Road themes' };

// ---- exercise illustrations (stick-figure poses keyed by exercise code) ----
export type Pose = 'squat' | 'pushup' | 'lunge' | 'plank' | 'calf' | 'stairs' | 'stretch' | 'jump' | 'generic';
/** AI-written plans may use any code: match loosely on the words in it, else a generic figure. */
export function exercisePose(code: string | null | undefined): Pose {
  const text = String(code || '').toLowerCase();
  if (/squat|sit/.test(text)) return 'squat';
  if (/push|press/.test(text)) return 'pushup';
  if (/lunge/.test(text)) return 'lunge';
  if (/plank|hold|bridge/.test(text)) return 'plank';
  if (/calf|raise|heel/.test(text)) return 'calf';
  if (/stair|step|climb/.test(text)) return 'stairs';
  if (/stretch|yoga|mobility|reach/.test(text)) return 'stretch';
  if (/jump|jack|hop|knee|march/.test(text)) return 'jump';
  return 'generic';
}

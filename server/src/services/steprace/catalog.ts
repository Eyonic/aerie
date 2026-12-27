// StepRace v2 static definitions. Codes are the contract with the web/Android
// clients (cosmetics are rendered from `code` alone), so never rename one.
export type Tier = 'beginner' | 'medium' | 'expert';
export type Sex = 'male' | 'female';
export type Slot = 'frame' | 'trail' | 'emote' | 'theme';
export const TIERS: readonly Tier[] = ['beginner', 'medium', 'expert'];
export const SLOTS: readonly Slot[] = ['frame', 'trail', 'emote', 'theme'];

export const LEVEL_TITLES: readonly [number, string][] = [
  [1, 'Stroller'], [3, 'Walker'], [6, 'Pacer'], [10, 'Hiker'], [15, 'Trekker'], [20, 'Trailblazer'], [30, 'Pathfinder'], [40, 'Legend'],
];

// U+FE0F-less hearts arrive from some keyboards; both spell the same reaction.
export const REACTIONS: readonly string[] = ['❤️', '🔥', '👏', '😂', '😮', '💪'];
export function cleanReaction(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const emoji = value.trim() === '❤' ? '❤️' : value.trim();
  return REACTIONS.includes(emoji) ? emoji : null;
}

export interface ShopDef { code: string; slot: Slot; name: string; description: string; price: number; rarity: 'common' | 'rare' | 'epic'; levelRequired: number }
export const DEFAULT_THEME = 'theme_night';
const item = (code: string, slot: Slot, name: string, description: string, price: number, rarity: ShopDef['rarity'], levelRequired = 1): ShopDef =>
  ({ code, slot, name, description, price, rarity, levelRequired });
export const SHOP_ITEMS: readonly ShopDef[] = [
  item('frame_bronze', 'frame', 'Bronze ring', 'A warm bronze ring around your photo.', 100, 'common'),
  item('frame_silver', 'frame', 'Silver ring', 'Polished silver for steady walkers.', 250, 'common', 3),
  item('frame_gold', 'frame', 'Gold ring', 'Solid gold. You earned it.', 600, 'rare', 6),
  item('frame_leaf', 'frame', 'Leaf wreath', 'A fresh green wreath.', 300, 'common'),
  item('frame_ice', 'frame', 'Ice crystal', 'Frosty and sharp.', 450, 'rare', 5),
  item('frame_fire', 'frame', 'Ring of fire', 'For walkers on a hot streak.', 700, 'rare', 8),
  item('frame_neon', 'frame', 'Neon glow', 'Glows in the dark.', 900, 'epic', 10),
  item('frame_rainbow', 'frame', 'Rainbow', 'Every colour, all at once.', 1500, 'epic', 15),
  item('trail_spark', 'trail', 'Sparks', 'Little sparks behind your marker.', 200, 'common'),
  item('trail_bubbles', 'trail', 'Bubbles', 'A bubbly wake.', 300, 'common', 2),
  item('trail_stars', 'trail', 'Stardust', 'Leave stars on the road.', 500, 'rare', 5),
  item('trail_fire', 'trail', 'Fire trail', 'The road burns behind you.', 800, 'rare', 8),
  item('trail_rainbow', 'trail', 'Rainbow trail', 'A rainbow follows you.', 1400, 'epic', 12),
  item('emote_wave', 'emote', 'Wave', 'A friendly hello.', 80, 'common'),
  item('emote_coffee', 'emote', 'Coffee', 'Fuelled by caffeine.', 120, 'common'),
  item('emote_zzz', 'emote', 'Zzz', 'Rest day. Officially.', 120, 'common'),
  item('emote_turtle', 'emote', 'Turtle', 'Slow and steady.', 150, 'common'),
  item('emote_heart', 'emote', 'Heart', 'Walking with love.', 200, 'common', 2),
  item('emote_flex', 'emote', 'Flex', 'Show those calves.', 350, 'rare', 5),
  item('emote_rocket', 'emote', 'Rocket', 'Unstoppable today.', 600, 'rare', 8),
  item('emote_crown', 'emote', 'Crown', 'Royalty of the road.', 1200, 'epic', 12),
  item(DEFAULT_THEME, 'theme', 'Night road', 'The classic night road.', 0, 'common'),
  item('theme_forest', 'theme', 'Forest path', 'A quiet path between the trees.', 400, 'common', 3),
  item('theme_beach', 'theme', 'Beach walk', 'Sand, sun and sea.', 500, 'rare', 5),
  item('theme_snow', 'theme', 'Snow trail', 'Crisp winter air.', 500, 'rare', 5),
  item('theme_neon', 'theme', 'Neon city', 'Synthwave skyline.', 1000, 'epic', 10),
];
export const shopItem = (code: unknown) => SHOP_ITEMS.find(entry => entry.code === code) || null;

export interface AchievementDef { code: string; title: string; description: string; icon: string; tier: 'bronze' | 'silver' | 'gold'; target: number; xp: number; coins: number }
const REWARD = { bronze: [50, 25], silver: [150, 75], gold: [400, 200] } as const;
const medal = (code: string, title: string, description: string, icon: string, tier: AchievementDef['tier'], target: number): AchievementDef =>
  ({ code, title, description, icon, tier, target, xp: REWARD[tier][0], coins: REWARD[tier][1] });
export const ACHIEVEMENTS: readonly AchievementDef[] = [
  medal('first_10k', 'Ten thousand', 'Walk 10,000 steps in one day.', '👟', 'bronze', 10_000),
  medal('first_20k', 'Twenty thousand', 'Walk 20,000 steps in one day.', '🥾', 'silver', 20_000),
  medal('streak_7', 'Week warrior', 'Reach your goal 7 days in a row.', '🔥', 'silver', 7),
  medal('streak_30', 'Unbreakable', 'Reach your goal 30 days in a row.', '🌋', 'gold', 30),
  medal('steps_100k', 'First 100k', 'Walk 100,000 steps in total.', '🛤️', 'bronze', 100_000),
  medal('steps_1m', 'Millionaire', 'Walk 1,000,000 steps in total.', '🏆', 'gold', 1_000_000),
  medal('marathon', 'Marathon', 'Walk a marathon distance in total (42.195 km).', '🏅', 'bronze', 42_195),
  medal('first_moment', 'Say cheese', 'Share your first Moment.', '📸', 'bronze', 1),
  medal('moments_10', 'Storyteller', 'Share 10 Moments.', '🎞️', 'silver', 10),
  medal('first_gift', 'Generous', 'Send your first gift.', '🎁', 'bronze', 1),
  medal('race_podium', 'Podium', 'Finish a monthly race in the top 3.', '🥉', 'silver', 1),
  medal('race_win', 'Champion', 'Win a monthly race.', '🥇', 'gold', 1),
  medal('level_10', 'Hiker', 'Reach level 10.', '⛰️', 'silver', 10),
  medal('level_20', 'Trailblazer', 'Reach level 20.', '🧭', 'gold', 20),
  medal('early_bird', 'Early bird', 'Walk 1,000 steps before 7:00.', '🌅', 'bronze', 1000),
  medal('night_owl', 'Night owl', 'Walk 1,000 steps after 22:00.', '🦉', 'bronze', 1000),
  medal('all_daily', 'Clean sweep', 'Complete all five daily quests in one day.', '🧹', 'silver', 5),
];

// ---- quests ----
export type QuestUnit = 'steps' | 'reps' | 'seconds' | 'days' | 'count';
export interface QuestDef {
  code: string; kind: 'steps' | 'fitness' | 'social'; title: string; description: string; icon: string;
  target: number; unit: QuestUnit; xp: number; coins: number; selfReport: boolean; ai?: boolean;
}
export const STEP_TARGETS: Record<Tier, readonly number[]> = { beginner: [5000, 6000, 7000], medium: [8000, 9000, 10_000], expert: [12_000, 14_000, 15_000] };
export const NOON_TARGETS: Record<Tier, number> = { beginner: 2000, medium: 3000, expert: 5000 };
export const KM_TARGETS: Record<Tier, readonly number[]> = { beginner: [3, 4], medium: [5, 6], expert: [8, 10] };
export const BEAT_FALLBACK: Record<Tier, number> = { beginner: 3000, medium: 5000, expert: 8000 };
export const WEEK_STEPS: Record<Tier, number> = { beginner: 35_000, medium: 50_000, expert: 75_000 };
export const WEEK_KM: Record<Tier, number> = { beginner: 20, medium: 30, expert: 50 };

/** Bodyweight-only exercise library. `volume` is [sets, reps|null, seconds|null]
 *  per tier; `for` limits a variant to one sex where the style differs. */
export interface ExerciseDef {
  code: string; name: string; icon: string; tip: string; for?: Sex; tiers?: readonly Tier[];
  volume: Record<Tier, readonly [number, number | null, number | null]>;
}
const reps = (b: [number, number], m: [number, number], e: [number, number]): ExerciseDef['volume'] =>
  ({ beginner: [b[0], b[1], null], medium: [m[0], m[1], null], expert: [e[0], e[1], null] });
const secs = (b: [number, number], m: [number, number], e: [number, number]): ExerciseDef['volume'] =>
  ({ beginner: [b[0], null, b[1]], medium: [m[0], null, m[1]], expert: [e[0], null, e[1]] });
export const EXERCISES: readonly ExerciseDef[] = [
  { code: 'squats', name: 'Squats', icon: '🦵', tip: 'Feet shoulder-width, sit back as if onto a chair, knees over toes.', volume: reps([2, 8], [3, 12], [4, 20]) },
  { code: 'wall_pushups', name: 'Wall push-ups', icon: '🧱', tip: 'Hands on the wall at chest height, body straight, slow down and up.', tiers: ['beginner'], volume: reps([2, 8], [3, 12], [3, 15]) },
  { code: 'knee_pushups', name: 'Knee push-ups', icon: '💪', tip: 'Knees on the floor, straight line from knees to shoulders.', tiers: ['medium'], for: 'female', volume: reps([2, 6], [3, 10], [3, 15]) },
  { code: 'pushups_medium', name: 'Push-ups', icon: '💪', tip: 'Hands under shoulders, tight core; drop to your knees if your form breaks.', tiers: ['medium'], for: 'male', volume: reps([2, 5], [3, 8], [3, 12]) },
  { code: 'pushups', name: 'Push-ups', icon: '💪', tip: 'Chest to a fist above the floor, elbows at 45 degrees.', tiers: ['expert'], for: 'female', volume: reps([2, 5], [3, 8], [4, 12]) },
  { code: 'pushups_full', name: 'Push-ups', icon: '💪', tip: 'Chest to a fist above the floor, elbows at 45 degrees.', tiers: ['expert'], for: 'male', volume: reps([2, 5], [3, 10], [4, 18]) },
  { code: 'lunges', name: 'Alternating lunges', icon: '🚶', tip: 'Long step, back knee towards the floor, push back up through the front heel.', volume: reps([2, 6], [3, 10], [4, 16]) },
  { code: 'plank', name: 'Plank', icon: '🧘', tip: 'Elbows under shoulders, squeeze glutes, do not let your hips sag.', volume: secs([2, 20], [3, 40], [3, 75]) },
  { code: 'calf_raises', name: 'Calf raises', icon: '🦶', tip: 'Rise onto your toes, pause, lower slowly. Hold a wall for balance.', volume: reps([2, 12], [3, 18], [4, 25]) },
  { code: 'stair_climbs', name: 'Stair climbs', icon: '🪜', tip: 'One flight up and down counts as one. Use the handrail.', volume: reps([1, 4], [2, 5], [3, 6]) },
  { code: 'stretching', name: 'Full-body stretch', icon: '🤸', tip: 'Calves, hamstrings, hips and shoulders. Breathe out into each stretch, never bounce.', volume: secs([1, 180], [1, 300], [1, 420]) },
  { code: 'glute_bridge', name: 'Glute bridges', icon: '🌉', tip: 'On your back, feet flat, lift your hips and squeeze at the top.', volume: reps([2, 10], [3, 15], [4, 20]) },
  { code: 'wall_sit', name: 'Wall sit', icon: '🪑', tip: 'Back flat against the wall, thighs parallel to the floor.', volume: secs([2, 20], [3, 35], [3, 60]) },
  { code: 'chair_squats', name: 'Sit-to-stand', icon: '🪑', tip: 'Stand up from a chair without using your hands, sit down slowly.', tiers: ['beginner'], volume: reps([2, 8], [3, 12], [3, 15]) },
  { code: 'bird_dog', name: 'Bird dog', icon: '🐕', tip: 'On hands and knees, reach the opposite arm and leg, keep your back flat.', volume: reps([2, 8], [3, 12], [3, 16]) },
  { code: 'jumping_jacks', name: 'Jumping jacks', icon: '⭐', tip: 'Land softly on the balls of your feet.', tiers: ['medium', 'expert'], volume: reps([1, 10], [3, 20], [4, 35]) },
];

export const PLAN_TITLES: Record<Tier, readonly string[]> = {
  beginner: ['Gentle start', 'Easy mover', 'Wake-up routine'],
  medium: ['Steady strength', 'Walker\'s workout', 'Legs and core'],
  expert: ['Trail legs', 'Power circuit', 'Summit session'],
};

export interface ChallengeDef { code: string; title: string; description: string; target: number }
export const WEEKLY_CHALLENGES: readonly ChallengeDef[] = [
  { code: 'new_route', title: 'Walk a new route', description: 'Walk a route you have never walked before.', target: 1 },
  { code: 'walk_together', title: 'Walk together', description: 'Take a walk together with someone from the family.', target: 1 },
  { code: 'stairs_only', title: 'Stairs only', description: 'Take the stairs instead of the lift on three days.', target: 3 },
];

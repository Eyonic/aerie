// Pure quest generation: the same (user, period key, tier, sex) always yields
// the same quests, so a lazily created set can never differ between requests.
import {
  BEAT_FALLBACK, EXERCISES, KM_TARGETS, NOON_TARGETS, PLAN_TITLES, STEP_TARGETS, WEEK_KM, WEEK_STEPS, WEEKLY_CHALLENGES,
  type ChallengeDef, type ExerciseDef, type QuestDef, type Sex, type Tier,
} from './catalog.js';
import { pick, rng, seedFrom, shuffled } from './game.js';

export interface PlanExercise { code: string; name: string; sets: number; reps: number | null; seconds: number | null; tip: string; icon?: string }
export interface FitnessPlan { title: string; tier: Tier; sex: Sex | null; minutes: number; exercises: PlanExercise[]; source: 'ai' | 'catalog' }
export const PLAN_SIZE = 5;

/** Unset tier: fitness stays gentle, step targets follow the default 10k walker. */
export const fitnessTier = (tier: Tier | null): Tier => tier || 'beginner';
export const stepTier = (tier: Tier | null): Tier => tier || 'medium';
const tierIndex = (tier: Tier) => (tier === 'beginner' ? 0 : tier === 'medium' ? 1 : 2);

function eligible(def: ExerciseDef, tier: Tier, sex: Sex | null): boolean {
  if (def.tiers && !def.tiers.includes(tier)) return false;
  // Unknown sex gets the gentler variant where a style differs.
  return !def.for || def.for === (sex || 'female');
}
export function exerciseFor(def: ExerciseDef, tier: Tier): PlanExercise {
  const [sets, reps, seconds] = def.volume[tier];
  return { code: def.code, name: def.name, sets, reps, seconds, tip: def.tip, icon: def.icon };
}

/** Rough duration: ~3 s per rep, holds as timed, 30 s rest per set. */
export function planMinutes(exercises: readonly PlanExercise[]): number {
  const seconds = exercises.reduce((sum, item) => sum + item.sets * ((item.reps ? item.reps * 3 : item.seconds || 0) + 30), 0);
  return Math.max(5, Math.round(seconds / 60));
}

/** The day's shared catalog workout for a tier/sex (not per user: the family trains together). */
export function catalogPlan(dayKey: string, tier: Tier | null, sex: Sex | null): FitnessPlan {
  const level = fitnessTier(tier);
  const random = rng(seedFrom(`plan:${dayKey}:${level}:${sex || 'any'}`));
  const exercises = shuffled(EXERCISES.filter(def => eligible(def, level, sex)), random).slice(0, PLAN_SIZE).map(def => exerciseFor(def, level));
  return { title: pick(PLAN_TITLES[level], random), tier: level, sex, minutes: planMinutes(exercises), exercises, source: 'catalog' };
}

/** Rewards come from tier + volume — never from whoever wrote the exercise. */
export function fitnessQuest(exercise: PlanExercise, tier: Tier, ai = false): QuestDef {
  const timed = exercise.reps === null;
  const target = exercise.sets * (timed ? exercise.seconds || 0 : exercise.reps || 0);
  const volume = timed ? target / 2 : target;
  const amount = timed ? `${exercise.sets} × ${exercise.seconds} s` : `${exercise.sets} × ${exercise.reps}`;
  return {
    code: exercise.code, kind: 'fitness', title: `${exercise.name}: ${amount}`, description: exercise.tip, icon: exercise.icon || '🤸',
    target, unit: timed ? 'seconds' : 'reps', xp: 30 + 10 * tierIndex(tier) + Math.min(20, Math.floor(volume / 10)), coins: 10 + 5 * tierIndex(tier),
    selfReport: true, ...(ai ? { ai: true } : {}),
  };
}

const number = (value: number) => value.toLocaleString('en-US');
const SOCIAL: readonly QuestDef[] = [
  { code: 'share_moment', kind: 'social', title: 'Share a Moment', description: 'Post a photo from your walk today.', icon: '📸', target: 1, unit: 'count', xp: 25, coins: 10, selfReport: false },
  { code: 'cheer_someone', kind: 'social', title: 'Cheer someone', description: 'Send a cheer to someone in the family.', icon: '📣', target: 1, unit: 'count', xp: 25, coins: 10, selfReport: false },
  { code: 'chat_hi', kind: 'social', title: 'Say hi in the chat', description: 'Write a message in the walking chat.', icon: '💬', target: 1, unit: 'count', xp: 25, coins: 10, selfReport: false },
];

export const beatYesterday = (yesterdaySteps: number) => {
  const target = Math.min(60_000, yesterdaySteps + 1);
  return { target, description: `Walk more than yesterday: at least ${number(target)} steps.` };
};

export interface DailyContext { yesterdaySteps?: number }
export interface DailyQuests { daily: QuestDef[]; fitness: QuestDef[] }

/** 2 step quests + 1 social quest + 2 fitness quests drawn from `plan`. */
export function generateDaily(userId: number, dayKey: string, tier: Tier | null, sex: Sex | null, plan: FitnessPlan, context: DailyContext = {}): DailyQuests {
  const walk = stepTier(tier), level = fitnessTier(tier);
  const random = rng(seedFrom(`day:${userId}:${dayKey}:${walk}:${sex || 'any'}`));
  const reach = pick(STEP_TARGETS[walk], random), km = pick(KM_TARGETS[walk], random);
  const beat = beatYesterday(context.yesterdaySteps && context.yesterdaySteps > 0 ? context.yesterdaySteps : BEAT_FALLBACK[walk] - 1);
  const bonus = 10 * tierIndex(walk);
  const stepPool: QuestDef[] = [
    { code: 'steps_target', kind: 'steps', title: `Reach ${number(reach)} steps today`, description: 'Every step counts towards it.', icon: '👟', target: reach, unit: 'steps', xp: 50 + bonus, coins: 15, selfReport: false },
    { code: 'steps_before_noon', kind: 'steps', title: `${number(NOON_TARGETS[walk])} steps before noon`, description: 'Get moving early: steps walked before 12:00 count.', icon: '🌤️', target: NOON_TARGETS[walk], unit: 'steps', xp: 45 + bonus, coins: 15, selfReport: false },
    { code: 'beat_yesterday', kind: 'steps', title: 'Beat yesterday', description: beat.description, icon: '📈', target: beat.target, unit: 'steps', xp: 45 + bonus, coins: 15, selfReport: false },
    { code: 'walk_km', kind: 'steps', title: `Walk ${km} km`, description: `Cover ${km} kilometres today.`, icon: '🗺️', target: km, unit: 'count', xp: 50 + bonus, coins: 15, selfReport: false },
  ];
  const daily = [...shuffled(stepPool, random).slice(0, 2), pick(SOCIAL, random)];
  const fitness = shuffled(plan.exercises, random).slice(0, 2).map(exercise => fitnessQuest(exercise, level, plan.source === 'ai' && exercise.code.startsWith('ai_')));
  return { daily, fitness };
}

export function challengeQuest(challenge: ChallengeDef, tier: Tier, ai = false): QuestDef {
  return {
    code: challenge.code, kind: 'fitness', title: challenge.title, description: challenge.description, icon: '🧭', target: challenge.target, unit: 'count',
    xp: 120 + 30 * tierIndex(tier), coins: 40 + 10 * tierIndex(tier), selfReport: true, ...(ai ? { ai: true } : {}),
  };
}

/** Week steps always; two of the rest — one of which may be the (AI or catalog) self-reported challenge. */
export function generateWeekly(userId: number, weekKey: string, tier: Tier | null, sex: Sex | null, aiChallenges: readonly ChallengeDef[] = []): QuestDef[] {
  const walk = stepTier(tier);
  const random = rng(seedFrom(`week:${userId}:${weekKey}:${walk}:${sex || 'any'}`));
  const bonus = 40 * tierIndex(walk);
  const steps: QuestDef = { code: 'week_steps', kind: 'steps', title: `${number(WEEK_STEPS[walk])} steps this week`, description: 'Monday to Sunday, every step counts.', icon: '🗓️', target: WEEK_STEPS[walk], unit: 'steps', xp: 200 + bonus, coins: 60, selfReport: false };
  const challenge = aiChallenges.length ? challengeQuest(pick(aiChallenges, random), fitnessTier(tier), true) : challengeQuest(pick(WEEKLY_CHALLENGES, random), fitnessTier(tier));
  const pool: QuestDef[] = [
    { code: 'week_goal_days', kind: 'steps', title: 'Hit your goal 5 days', description: 'Reach your daily step goal on five days this week.', icon: '🎯', target: 5, unit: 'days', xp: 250 + bonus, coins: 80, selfReport: false },
    { code: 'week_quests', kind: 'social', title: 'Finish 8 quests', description: 'Complete eight daily quests this week.', icon: '✅', target: 8, unit: 'count', xp: 200 + bonus, coins: 70, selfReport: false },
    { code: 'week_km', kind: 'steps', title: `Walk ${WEEK_KM[walk]} km this week`, description: 'Total distance from Monday to Sunday.', icon: '🛣️', target: WEEK_KM[walk], unit: 'count', xp: 200 + bonus, coins: 60, selfReport: false },
    { code: 'week_moments', kind: 'social', title: 'Share 3 Moments', description: 'Post three Moments this week.', icon: '🎞️', target: 3, unit: 'count', xp: 150 + bonus, coins: 50, selfReport: false },
  ];
  // An AI challenge, when the pool has one, always gets its slot; otherwise it competes.
  const rest = aiChallenges.length ? [challenge, pick(pool, random)] : shuffled([challenge, ...pool], random).slice(0, 2);
  return [steps, ...rest];
}

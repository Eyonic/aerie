// AI-written fitness plans and weekly challenges. One SHARED pool per
// (period, tier, sex) — never per user — so the prompt carries no personal data
// at all: tier, sex, weekday/season and the schema. Whatever the model returns
// is untrusted: a strict validator drops anything that needs equipment or is
// unsafe for the tier, and the static catalog fills every gap and every failure.
import { db } from '../../lib/db.js';
import * as ai from '../ai.js';
import { adminPolicy } from '../policy.js';
import { TIERS, type ChallengeDef, type Sex, type Tier } from './catalog.js';
import { PLAN_SIZE, catalogPlan, planMinutes, type FitnessPlan, type PlanExercise } from './questgen.js';

export type PoolKind = 'fitness' | 'weekly';
export type PoolSex = Sex | 'any';
export const AI_TIMEOUT_MS = 12_000;
const RETRY_AFTER_FAILURE_MS = 30 * 60_000;
const MAX_CHALLENGES = 3;

// ---- validation ----

// "mat", "chair", "wall", "stairs", "towel" and "floor" are household things and fine.
const EQUIPMENT = /\b(dumb-?bells?|bar-?bells?|kettle-?bells?|weights?|weighted|machines?|treadmills?|bench(es)?|bands?|ropes?|bikes?|bicycles?|cycling|spin(ning)?|rowers?|rowing|pools?|swim\w*|gym|pull-?ups?|chin-?ups?|bars?|balls?|trx|plates?|cables?|sleds?|ellipticals?|steppers?|box(es)?|rings?|straps?|backpacks?|rucksacks?|bottles?|vests?|sandbags?|rollers?|trampolines?|skis?|skates?|equipment)\b/i;
const UNSAFE_ANY = /\b(max(imum|imal)?[- ]?(effort|reps?|out)?|failure|as many as (possible|you can)|amrap|1rm|one[- ]rep|tests?|exhaust\w*|hand-?stands?|head-?stands?|back-?flips?|muscle-?ups?|pistol|without (rest|stopping)|blindfold\w*|fasted|traffic|ice|roof)\b/i;
const UNSAFE_BEGINNER = /\b(jump\w*|hop(s|ping)?|plyo\w*|burpees?|skipping|sprints?|sprinting|explosive|tuck|bound(s|ing)?|leap\w*)\b/i;
const PUSHUP = /\bpush-?ups?\b|\bpress-?ups?\b/i;
const GENTLE_PUSHUP = /\b(wall|knee|kneeling|incline|counter)\b/i;
const NOT_ENGLISH = /\b(de|het|een|met|voor|und|der|die|das|mit|für|avec|pour|les|des|con|para|los|las|el|una|uno)\b/i;
const URL = /(https?:|www\.|\b[a-z0-9-]+\.(com|net|org|io|nl|de|app)\b)/i;

const BOUNDS: Record<Tier, { sets: [number, number]; reps: [number, number]; seconds: [number, number]; minutes: [number, number] }> = {
  beginner: { sets: [1, 3], reps: [4, 15], seconds: [10, 45], minutes: [5, 15] },
  medium: { sets: [2, 4], reps: [6, 25], seconds: [15, 90], minutes: [8, 25] },
  expert: { sets: [2, 5], reps: [8, 40], seconds: [20, 180], minutes: [10, 40] },
};
const clamp = (value: number, [min, max]: [number, number]) => Math.min(max, Math.max(min, Math.round(value)));

/** Plain English text or null: tags/markdown are stripped, links and non-Latin text reject the item. */
export function plainText(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || URL.test(value)) return null;
  const text = value.replace(/<[^>]*>/g, ' ').replace(/[‘’]/g, '\'').replace(/[“”]/g, '"').replace(/[–—]/g, '-')
    .replace(/[*_#`~|[\]{}<>\\^]/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length < 3 || text.length > max || !/^[\x20-\x7e]+$/.test(text) || !/[a-z]{3}/i.test(text) || NOT_ENGLISH.test(text)) return null;
  return text;
}

/** True when the wording needs equipment or is unsafe for the tier. */
export function forbidden(text: string, tier: Tier): boolean {
  const checked = text.replace(/\bbody[- ]weight\b/gi, 'bodyweight');
  if (EQUIPMENT.test(checked) || UNSAFE_ANY.test(checked)) return true;
  if (tier === 'beginner' && (UNSAFE_BEGINNER.test(checked) || (PUSHUP.test(checked) && !GENTLE_PUSHUP.test(checked)))) return true;
  return false;
}

export function validateExercise(raw: any, tier: Tier): PlanExercise | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const name = plainText(raw.name, 40), tip = plainText(raw.tip, 140);
  if (!name || !tip || forbidden(`${name}. ${tip}`, tier)) return null;
  const sets = Number(raw.sets), reps = Number(raw.reps), seconds = Number(raw.seconds);
  if (!Number.isFinite(sets)) return null;
  const counted = Number.isFinite(reps) && reps > 0;
  if (!counted && !(Number.isFinite(seconds) && seconds > 0)) return null;
  const code = `ai_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 32)}`;
  return { code, name, sets: clamp(sets, BOUNDS[tier].sets), reps: counted ? clamp(reps, BOUNDS[tier].reps) : null, seconds: counted ? null : clamp(seconds, BOUNDS[tier].seconds), tip };
}

/** Surviving AI exercises first; the catalog tops the plan up to its full size. */
export function validatePlan(raw: any, tier: Tier, fallback: FitnessPlan): { plan: FitnessPlan; aiCount: number } {
  const seen = new Set<string>();
  const accepted: PlanExercise[] = [];
  for (const entry of Array.isArray(raw?.exercises) ? raw.exercises.slice(0, 12) : []) {
    const exercise = validateExercise(entry, tier);
    if (!exercise || seen.has(exercise.code) || accepted.length >= PLAN_SIZE) continue;
    seen.add(exercise.code); accepted.push(exercise);
  }
  const aiCount = accepted.length;
  const taken = new Set(accepted.map(item => item.name.toLowerCase()));
  for (const exercise of fallback.exercises) if (accepted.length < PLAN_SIZE && !taken.has(exercise.name.toLowerCase())) accepted.push(exercise);
  if (!aiCount) return { plan: fallback, aiCount: 0 };
  const title = plainText(raw?.title, 60);
  return {
    plan: { ...fallback, title: title && !forbidden(title, tier) ? title : fallback.title, exercises: accepted, minutes: clamp(planMinutes(accepted), BOUNDS[tier].minutes), source: 'ai' },
    aiCount,
  };
}

export function validateChallenges(raw: any, tier: Tier): ChallengeDef[] {
  const accepted: ChallengeDef[] = [];
  for (const entry of Array.isArray(raw?.challenges) ? raw.challenges.slice(0, 8) : []) {
    const title = plainText(entry?.title, 60), description = plainText(entry?.description, 160);
    if (!title || !description || forbidden(`${title}. ${description}`, tier) || accepted.length >= MAX_CHALLENGES) continue;
    const target = Number.isFinite(Number(entry?.target)) ? clamp(Number(entry.target), [1, 7]) : 1;
    accepted.push({ code: `ai_${title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 32)}`, title, description, target });
  }
  return accepted;
}

// ---- prompt (tier, sex, weekday/season and the schema — nothing about any person) ----

const SEASONS = ['winter', 'winter', 'spring', 'spring', 'spring', 'summer', 'summer', 'summer', 'autumn', 'autumn', 'autumn', 'winter'];
const RULES = 'STRICT RULES: bodyweight only — absolutely NO tools, machines, weights, bands, bars, balls, bikes, pools or gym; a wall, a chair, stairs, the floor or a mat are the only things allowed. '
  + 'Everything must be doable at home or outdoors by an untrained family member. No maximum-effort tests, nothing "until failure". '
  + 'Plain English text only: no markdown, no HTML, no links, no emoji. Return ONLY compact JSON.';

export function buildPrompt(kind: PoolKind, periodKey: string, tier: Tier, sex: PoolSex): { system: string; user: string } {
  const date = new Date(`${periodKey}T00:00:00Z`);
  const weekday = date.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
  const who = `fitness level "${tier}"${sex === 'any' ? '' : `, ${sex}`}`;
  const gentle = tier === 'beginner' ? ' This is a BEGINNER: no jumping, hopping or plyometrics, and push-ups only against a wall or on the knees.' : '';
  if (kind === 'fitness') {
    return {
      system: `You write short daily home workouts for a family walking app. ${RULES}`,
      user: `Write today's workout (${weekday}, ${SEASONS[date.getUTCMonth()]}) for ${who}.${gentle} `
        + 'JSON schema: {"title": string (max 40 chars), "exercises": [exactly 6 of {"name": string (max 30 chars), "sets": integer, "reps": integer or null, "seconds": integer or null, "tip": string (one sentence on safe form, max 120 chars)}]}. '
        + 'Use "reps" for counted moves and "seconds" for holds or stretches — exactly one of them per exercise.',
    };
  }
  return {
    system: `You invent small weekly walking challenges for a family walking app. ${RULES}`,
    user: `Invent 3 different self-reported challenges for the week starting ${weekday} in ${SEASONS[date.getUTCMonth()]} for ${who}.${gentle} `
      + 'Examples of the spirit: "Walk a route you have never walked", "Take a walk before breakfast". They must be safe, free and need nothing but shoes. '
      + 'JSON schema: {"challenges": [{"title": string (max 50 chars), "description": string (one sentence, max 140 chars), "target": integer 1-7 (how many times this week)}]}.',
  };
}

// ---- cache + single-flight generation ----

export const poolSex = (sex: Sex | null): PoolSex => sex || 'any';
const keyOf = (kind: PoolKind, periodKey: string, tier: Tier, sex: PoolSex) => `${kind}:${periodKey}:${tier}:${sex}`;
const inFlight = new Map<string, Promise<unknown | null>>();
const failedAt = new Map<string, number>();
export function resetAiQuestState() { inFlight.clear(); failedAt.clear(); }

export function cached(kind: PoolKind, periodKey: string, tier: Tier, sex: PoolSex): any | null {
  const row = db.prepare('SELECT payload FROM step_ai_quests WHERE period_key=? AND tier=? AND sex=? AND kind=?').get(periodKey, tier, sex, kind) as any;
  if (!row) return null;
  try { return JSON.parse(row.payload); } catch { return null; }
}

function stripJson(raw: string): string {
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  return start >= 0 && end > start ? raw.slice(start, end + 1) : raw;
}

async function generate(kind: PoolKind, periodKey: string, tier: Tier, sex: PoolSex): Promise<unknown | null> {
  // The pool is a server-side job with no user attached, so the only gate is the
  // admin's global external-AI switch; when it is off the catalog is the answer.
  if (!adminPolicy().externalAiEnabled) return null;
  if (!(await ai.available({ provider: 'external' }).catch(() => false))) return null;
  const prompt = buildPrompt(kind, periodKey, tier, sex);
  const raw = await ai.instruct(prompt.system, prompt.user, 0.8, { provider: 'external', signal: AbortSignal.timeout(AI_TIMEOUT_MS), json: true, thinking: false, maxTokens: 1200 });
  const parsed = JSON.parse(stripJson(String(raw)));
  let payload: unknown;
  if (kind === 'fitness') {
    const { plan, aiCount } = validatePlan(parsed, tier, catalogPlan(periodKey, tier, sex === 'any' ? null : sex));
    if (!aiCount) return null;
    payload = { title: plan.title, minutes: plan.minutes, exercises: plan.exercises };
  } else {
    const challenges = validateChallenges(parsed, tier);
    if (!challenges.length) return null;
    payload = { challenges };
  }
  // Only VALIDATED output is ever stored, so a cache hit needs no second look.
  db.prepare('INSERT OR IGNORE INTO step_ai_quests (period_key,tier,sex,kind,payload,created_at) VALUES (?,?,?,?,?,?)')
    .run(periodKey, tier, sex, kind, JSON.stringify(payload), new Date().toISOString());
  return cached(kind, periodKey, tier, sex);
}

/** Cached pool, or one shared generation attempt; null means "use the catalog". Never throws. */
export async function ensurePool(kind: PoolKind, periodKey: string, tier: Tier, sex: PoolSex, nowMs = Date.now()): Promise<any | null> {
  const hit = cached(kind, periodKey, tier, sex);
  if (hit) return hit;
  const key = keyOf(kind, periodKey, tier, sex);
  if (nowMs - (failedAt.get(key) ?? -Infinity) < RETRY_AFTER_FAILURE_MS) return null;
  let flight = inFlight.get(key);
  if (!flight) {
    let timer: NodeJS.Timeout | undefined;
    // The race bounds the wait even when a provider ignores the abort signal.
    flight = Promise.race([
      generate(kind, periodKey, tier, sex),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), AI_TIMEOUT_MS + 500); timer.unref?.(); }),
    ]).catch(() => null).then(result => {
      clearTimeout(timer);
      if (!result) { if (failedAt.size > 200) failedAt.clear(); failedAt.set(key, nowMs); }
      inFlight.delete(key);
      return result;
    });
    inFlight.set(key, flight);
  }
  return flight;
}

export function poolPlan(periodKey: string, tier: Tier, sex: Sex | null): FitnessPlan | null {
  const payload = cached('fitness', periodKey, tier, poolSex(sex));
  if (!payload || !Array.isArray(payload.exercises)) return null;
  return { title: payload.title, tier, sex, minutes: payload.minutes, exercises: payload.exercises, source: 'ai' };
}
export function poolChallenges(weekKey: string, tier: Tier, sex: Sex | null): ChallengeDef[] {
  const payload = cached('weekly', weekKey, tier, poolSex(sex));
  return Array.isArray(payload?.challenges) ? payload.challenges : [];
}

/** Fire-and-forget warm-up for every tier/sex the family actually uses. */
export function prewarm(today: string, weekStart: string) {
  const combos = db.prepare(`SELECT DISTINCT COALESCE(p.tier,'beginner') AS tier, COALESCE(p.sex,'any') AS sex FROM users u
    LEFT JOIN step_profiles p ON p.user_id=u.id WHERE u.disabled_at IS NULL`).all() as any[];
  return Promise.all(combos.filter(combo => TIERS.includes(combo.tier)).flatMap(combo => [
    ensurePool('fitness', today, combo.tier, combo.sex), ensurePool('weekly', weekStart, combo.tier, combo.sex),
  ])).then(() => undefined, () => undefined);
}

/** Drops pools nobody can be served from any more. */
export function purgeOldPools(beforeKey: string) {
  db.prepare('DELETE FROM step_ai_quests WHERE period_key < ?').run(beforeKey);
}

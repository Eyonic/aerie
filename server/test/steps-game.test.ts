import assert from 'node:assert/strict';
import test from 'node:test';
import * as game from '../src/services/steprace/game.js';
import { SHOP_ITEMS, ACHIEVEMENTS, EXERCISES, REACTIONS, cleanReaction } from '../src/services/steprace/catalog.js';
import { catalogPlan, fitnessQuest, generateDaily, generateWeekly } from '../src/services/steprace/questgen.js';
const { nudgeCandidates } = game;

// Everything here is pure: no database, no clock, no network.

test('level curve: cumulative XP = round(200 × (n−1)^1.6), titles change at the contract levels', () => {
  assert.equal(game.xpForLevel(1), 0);
  assert.equal(game.xpForLevel(2), 200);
  assert.equal(game.xpForLevel(3), Math.round(200 * Math.pow(2, 1.6)));
  assert.deepEqual(game.levelFromXp(0), { level: 1, title: 'Stroller', xp: 0, xpIntoLevel: 0, xpForNext: 200 });
  assert.equal(game.levelFromXp(199).level, 1);
  assert.equal(game.levelFromXp(200).level, 2);
  const at = game.levelFromXp(game.xpForLevel(10) + 7);
  assert.deepEqual([at.level, at.title, at.xpIntoLevel, at.xpForNext], [10, 'Hiker', 7, game.xpForLevel(11) - game.xpForLevel(10)]);
  assert.deepEqual([1, 2, 3, 5, 6, 10, 15, 20, 29, 30, 40, 99].map(game.titleForLevel),
    ['Stroller', 'Stroller', 'Walker', 'Walker', 'Pacer', 'Hiker', 'Trekker', 'Trailblazer', 'Trailblazer', 'Pathfinder', 'Legend', 'Legend']);
  assert.equal(game.levelFromXp(-50).level, 1, 'a negative sum can never produce level 0');
});

test('day XP: 1 per 100 steps capped at 300, +50 on goal, +10 × min(streak,10)', () => {
  assert.equal(game.dayXp(0, 8000, 0), 0);
  assert.equal(game.dayXp(7999, 8000, 0), 79);
  assert.equal(game.dayXp(8000, 8000, 1), 80 + 50 + 10);
  assert.equal(game.dayXp(8000, 8000, 4), 80 + 50 + 40);
  assert.equal(game.dayXp(200_000, 8000, 25), 300 + 50 + 100, 'both caps');
  assert.deepEqual([null, 'beginner', 'medium', 'expert'].map(tier => game.defaultGoal(tier as any)), [10_000, 6000, 8000, 12_000]);
});

test('streak: consecutive goal days ending today or yesterday; gaps and misses break it; each day uses ITS goal', () => {
  const rows = [
    { day: '2026-09-01', steps: 9000, goal: 8000 }, { day: '2026-09-02', steps: 8000, goal: 8000 }, { day: '2026-09-03', steps: 100, goal: 8000 },
    { day: '2026-09-04', steps: 8000, goal: 8000 }, /* 09-05 missing */ { day: '2026-09-06', steps: 6000, goal: 6000 },
    { day: '2026-09-07', steps: 12_000, goal: 12_000 }, { day: '2026-09-08', steps: 11_999, goal: 12_000 },
  ];
  assert.deepEqual([...game.streakRuns(rows).values()], [1, 2, 0, 1, 1, 2, 0]);
  assert.deepEqual(game.streakFrom(rows, '2026-09-07'), { current: 2, best: 2, goalMetToday: true });
  assert.deepEqual(game.streakFrom(rows, '2026-09-08'), { current: 2, best: 2, goalMetToday: false }, 'today is not over: yesterday\'s run still counts');
  assert.deepEqual(game.streakFrom(rows, '2026-09-09'), { current: 0, best: 2, goalMetToday: false });
  assert.deepEqual(game.streakFrom([], '2026-09-09'), { current: 0, best: 0, goalMetToday: false });
  const ledger = game.dayXpLedger(rows);
  assert.equal(ledger.get('2026-09-02'), 80 + 50 + 20);
  assert.equal(ledger.get('2026-09-03'), 1);
  assert.deepEqual(game.dayXpLedger(rows), ledger, 'recomputing is a pure function of the rows');
});

test('sick pause: a missed or unsynced paused day keeps the streak without raising it; a met one still counts', () => {
  const day = (n: number, steps: number) => ({ day: `2026-09-0${n}`, steps, goal: 8000 });
  const paused = game.pausedDaysFrom('[{"userId":7,"from":"2026-09-03","to":"2026-09-06"},{"userId":8,"from":"2026-09-08","to":"2026-09-08"}]', 7);
  assert.deepEqual([...paused], ['2026-09-03', '2026-09-04', '2026-09-05', '2026-09-06']);
  const rows = [day(1, 8000), day(2, 8000), day(3, 100), /* 04 not synced */ day(5, 9000), day(6, 0), day(7, 8000), day(8, 10)];
  assert.deepEqual([...game.streakRuns(rows, paused).values()], [1, 2, 2, 3, 3, 4, 0]);
  assert.deepEqual(game.streakFrom(rows.slice(0, 3), '2026-09-03', paused), { current: 2, best: 2, goalMetToday: false }, 'paused is not goal met: no chest');
  assert.equal(game.streakFrom(rows.slice(0, 2), '2026-09-06', paused).current, 2, 'phone silent for the whole pause');
  assert.equal(game.streakFrom(rows.slice(0, 2), '2026-09-07', paused).current, 2, 'first day after the pause is still being walked');
  assert.equal(game.streakFrom(rows.slice(0, 2), '2026-09-08', paused).current, 0, 'a miss after the pause breaks it');
  assert.equal(game.streakFrom(rows, '2026-09-09', paused).current, 0);
  assert.equal(game.dayXpLedger(rows, paused).get('2026-09-03'), 1, 'no goal XP for a paused miss');
  for (const bad of ['', 'nope', '{}', '[null,{"userId":7,"from":"x","to":"y"}]']) assert.equal(game.pausedDaysFrom(bad, 7).size, 0);
});

test('estimates: stride from height and sex, default 0.75 m; kcal from weight, default 70 kg', () => {
  assert.equal(game.estimateDistanceM(10_000, null, null), 7500);
  assert.equal(game.estimateDistanceM(10_000, 180, 'male'), 7470);
  assert.ok(Math.abs(game.estimateDistanceM(10_000, 165, 'female') - 6814.5) <= 1);
  assert.ok(Math.abs(game.strideMeters(170, null) - 0.7038) < 1e-9);
  assert.equal(game.estimateCalories(10_000, null), 350);
  assert.equal(game.estimateCalories(10_000, 80), 400);
});

test('chest roll: bounded coins/xp, ~15 % item chance, only from the candidates handed in', () => {
  const seq = (...values: number[]) => { let index = 0; return () => values[index++ % values.length]; };
  assert.deepEqual(game.rollChest(seq(0, 0, 0.5), [{ code: 'a', rarity: 'common' }]), { coins: 10, xp: 10, itemCode: null });
  assert.deepEqual(game.rollChest(seq(0.999, 0.999, 0.1499, 0), [{ code: 'a', rarity: 'common' }, { code: 'b', rarity: 'epic' }]), { coins: 50, xp: 40, itemCode: 'a' });
  assert.equal(game.rollChest(seq(0.5, 0.5, 0.01, 0.999), [{ code: 'a', rarity: 'common' }, { code: 'b', rarity: 'epic' }]).itemCode, 'b');
  assert.equal(game.rollChest(seq(0.5, 0.5, 0.01, 0.5), []).itemCode, null, 'everything owned: never a duplicate');
  const random = game.rng(42);
  let items = 0;
  for (let round = 0; round < 4000; round += 1) {
    const roll = game.rollChest(random, [{ code: 'a', rarity: 'rare' }]);
    assert.ok(roll.coins >= 10 && roll.coins <= 50 && roll.xp >= 10 && roll.xp <= 40);
    if (roll.itemCode) items += 1;
  }
  assert.ok(items > 4000 * 0.12 && items < 4000 * 0.18, `item rate ${items / 4000}`);
});

test('catalog: the cosmetic codes of contract §9, unique achievement codes, the six reactions', () => {
  const codes = (slot: string) => SHOP_ITEMS.filter(item => item.slot === slot).map(item => item.code).sort();
  assert.deepEqual(codes('frame'), ['frame_bronze', 'frame_fire', 'frame_gold', 'frame_ice', 'frame_leaf', 'frame_neon', 'frame_rainbow', 'frame_silver']);
  assert.deepEqual(codes('trail'), ['trail_bubbles', 'trail_fire', 'trail_rainbow', 'trail_spark', 'trail_stars']);
  assert.deepEqual(codes('emote'), ['emote_coffee', 'emote_crown', 'emote_flex', 'emote_heart', 'emote_rocket', 'emote_turtle', 'emote_wave', 'emote_zzz']);
  assert.deepEqual(codes('theme'), ['theme_beach', 'theme_forest', 'theme_neon', 'theme_night', 'theme_snow']);
  assert.equal(SHOP_ITEMS.find(item => item.code === 'theme_night')!.price, 0);
  assert.equal(new Set(ACHIEVEMENTS.map(item => item.code)).size, ACHIEVEMENTS.length);
  assert.equal(REACTIONS.length, 6);
  assert.equal(cleanReaction('❤'), '❤️');
  assert.equal(cleanReaction(' 💪 '), '💪');
  for (const bad of ['👍', '', 'fire', null, 5, '🔥🔥']) assert.equal(cleanReaction(bad), null);
});

test('quest generation is deterministic per (user, period, tier, sex) and differs between users/days', () => {
  const plan = catalogPlan('2026-09-21', 'medium', 'female');
  const once = generateDaily(7, '2026-09-21', 'medium', 'female', plan, { yesterdaySteps: 6400 });
  assert.deepEqual(generateDaily(7, '2026-09-21', 'medium', 'female', plan, { yesterdaySteps: 6400 }), once);
  assert.deepEqual(catalogPlan('2026-09-21', 'medium', 'female'), plan);
  assert.deepEqual(generateWeekly(7, '2026-09-21', 'medium', 'female'), generateWeekly(7, '2026-09-21', 'medium', 'female'));
  assert.equal(once.daily.length, 3);
  assert.equal(once.fitness.length, 2);
  assert.equal(once.daily.filter(quest => quest.kind === 'steps').length, 2);
  assert.equal(once.daily.filter(quest => quest.kind === 'social').length, 1);
  assert.ok(once.fitness.every(quest => quest.selfReport && quest.kind === 'fitness' && plan.exercises.some(item => item.code === quest.code)));
  assert.ok(once.daily.every(quest => !quest.selfReport));
  const variety = new Set<string>();
  for (let user = 1; user <= 7; user += 1) for (let day = 10; day < 24; day += 1) {
    variety.add(generateDaily(user, `2026-09-${day}`, 'medium', 'female', catalogPlan(`2026-09-${day}`, 'medium', 'female')).daily.map(quest => quest.code).join());
  }
  assert.ok(variety.size > 6, 'different users/days get different sets');
  const weekly = generateWeekly(7, '2026-09-21', 'medium', 'female');
  assert.equal(weekly.length, 3);
  assert.equal(weekly[0].code, 'week_steps');
  assert.equal(new Set(weekly.map(quest => quest.code)).size, 3);
});

test('quests scale with tier, exercise volume with tier, push-up style with tier and sex', () => {
  const target = (tier: any, code: string) => {
    for (let day = 1; day < 29; day += 1) {
      const key = `2026-09-${String(day).padStart(2, '0')}`;
      const quest = generateDaily(7, key, tier, 'male', catalogPlan(key, tier, 'male')).daily.find(item => item.code === code);
      if (quest) return quest.target;
    }
    throw new Error(`no ${code}`);
  };
  assert.ok(target('beginner', 'steps_target') < target('medium', 'steps_target'));
  assert.ok(target('medium', 'steps_target') < target('expert', 'steps_target'));
  assert.deepEqual(['beginner', 'medium', 'expert'].map(tier => target(tier, 'steps_before_noon')), [2000, 3000, 5000]);
  assert.deepEqual(['beginner', 'medium', 'expert'].map(tier => generateWeekly(7, '2026-09-21', tier as any, null)[0].target), [35_000, 50_000, 75_000]);
  const beat = generateDaily(1, '2026-09-02', 'medium', null, catalogPlan('2026-09-02', 'medium', null), { yesterdaySteps: 6400 });
  for (const quest of beat.daily.filter(item => item.code === 'beat_yesterday')) assert.equal(quest.target, 6401);

  const pushups = (tier: any, sex: any) => {
    const names = new Set<string>();
    for (let day = 1; day < 29; day += 1) for (const item of catalogPlan(`2026-08-${String(day).padStart(2, '0')}`, tier, sex).exercises) if (/push-up/i.test(item.name)) names.add(item.code);
    return [...names].sort();
  };
  assert.deepEqual(pushups('beginner', 'male'), ['wall_pushups'], 'no floor push-ups for beginners');
  assert.deepEqual(pushups('medium', 'female'), ['knee_pushups']);
  assert.deepEqual(pushups('medium', 'male'), ['pushups_medium']);
  assert.deepEqual(pushups('expert', 'female'), ['pushups']);
  assert.deepEqual(pushups('expert', 'male'), ['pushups_full']);
  assert.deepEqual(pushups(null, null), ['wall_pushups'], 'an un-onboarded user trains as a beginner');
  for (let day = 1; day < 29; day += 1) {
    assert.ok(!catalogPlan(`2026-08-${String(day).padStart(2, '0')}`, 'beginner', 'male').exercises.some(item => /jump/i.test(item.name)), 'no jumping for beginners');
  }
  const squats = EXERCISES.find(item => item.code === 'squats')!;
  const volume = (tier: 'beginner' | 'medium' | 'expert') => squats.volume[tier][0] * squats.volume[tier][1]!;
  assert.ok(volume('beginner') < volume('medium') && volume('medium') < volume('expert'));
  const plank = fitnessQuest({ code: 'plank', name: 'Plank', sets: 3, reps: null, seconds: 40, tip: 't' }, 'medium');
  assert.deepEqual([plank.target, plank.unit, plank.selfReport], [120, 'seconds', true]);
  assert.ok(fitnessQuest({ code: 'x', name: 'X', sets: 5, reps: 40, seconds: null, tip: 't' }, 'expert').xp <= 70, 'volume cannot inflate the reward');
});

test('nudges: goal reminder in the evening, streak warning late, quests after noon', () => {
  const base = { day: '2026-09-21', steps: 5900, goal: 8000, streak: 0, claimable: 0 };
  assert.deepEqual(nudgeCandidates({ ...base, hour: 15 }), []);
  assert.deepEqual(nudgeCandidates({ ...base, hour: 18 }).map(item => item.id), ['2026-09-21:goal']);
  assert.match(nudgeCandidates({ ...base, hour: 18 })[0].body, /2,100 steps to your goal/);
  assert.deepEqual(nudgeCandidates({ ...base, hour: 18, steps: 1000 }), [], 'hopelessly far: no nagging');
  assert.deepEqual(nudgeCandidates({ ...base, hour: 21, streak: 5, claimable: 2 }).map(item => item.id), ['2026-09-21:streak', '2026-09-21:quests']);
  assert.deepEqual(nudgeCandidates({ ...base, hour: 21, steps: 9000, streak: 5 }), [], 'goal met: nothing to say');
});

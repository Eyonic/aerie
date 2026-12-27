import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { AERIE_MIGRATIONS } from '../src/lib/migrations.js';

// AI quest pool with a MOCKED ai module: no network, no key, no provider.
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`PRAGMA foreign_keys = ON;
  CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, display_name TEXT NOT NULL, avatar_color TEXT NOT NULL DEFAULT '#6366f1',
    avatar_version INTEGER NOT NULL DEFAULT 0, disabled_at TEXT);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO settings (key,value) VALUES ('steps_timezone','Europe/Amsterdam'),('external_ai','true');
  INSERT INTO users (id,username,display_name) VALUES (7,'ann','Ann'),(8,'bob','Bob');`);
for (const version of [12, 13]) {
  AERIE_MIGRATIONS.find(item => item.version === version)!.up({
    exec: (sql: string) => sqlite.exec(sql), prepare: (sql: string) => sqlite.prepare(sql), transaction: (fn: any) => fn,
  } as any);
}
mock.module(new URL('../src/config.js', import.meta.url).href, { namedExports: { config: { dataDir: '/nonexistent', jwtSecret: 'x' } } });
mock.module(new URL('../src/lib/db.js', import.meta.url).href, {
  namedExports: {
    db: { prepare: (sql: string) => sqlite.prepare(sql), transaction: (fn: () => unknown) => fn },
    audit: () => {},
    getSetting: (key: string, def = '') => (sqlite.prepare('SELECT value FROM settings WHERE key=?').get(key) as any)?.value ?? def,
  },
});
const calls: { system: string; user: string; opts: any }[] = [];
let respond: (call: { system: string; user: string }) => Promise<string> | string = () => '{}';
let availableResult = true;
mock.module(new URL('../src/services/ai.js', import.meta.url).href, {
  namedExports: {
    available: async () => availableResult,
    instruct: async (system: string, user: string, _temperature: number, opts: any) => { calls.push({ system, user, opts }); return respond({ system, user }); },
  },
});

const aiq = await import('../src/services/steprace/ai-quests.js');
const { catalogPlan } = await import('../src/services/steprace/questgen.js');
const quests = await import('../src/services/steprace/quests.js');
const player = await import('../src/services/steprace/me.js');

const NOW = new Date('2026-09-21T10:00:00Z');
const DAY = '2026-09-21';
const setPolicy = (value: string) => sqlite.prepare("UPDATE settings SET value=? WHERE key='external_ai'").run(value);
function reset() {
  calls.length = 0; availableResult = true; setPolicy('true'); aiq.resetAiQuestState();
  for (const table of ['step_ai_quests', 'step_quests', 'step_profiles', 'step_events']) sqlite.exec(`DELETE FROM ${table}`);
}
const ex = (name: string, extra: Record<string, unknown> = {}) => ({ name, sets: 3, reps: 12, seconds: null, tip: 'Keep your back straight and move slowly.', ...extra });
const GOOD = [ex('Slow air squats'), ex('Standing knee raises'), ex('Side leg lifts'), ex('Wall angels'), ex('Heel walks', { reps: null, seconds: 30 }), ex('Chair step-ups on stairs')];

test('validator: anything that needs equipment is rejected; household things are fine', () => {
  for (const name of ['Dumbbell curls', 'Barbell squats', 'Kettlebell swings', 'Squats with weights', 'Weighted lunges', 'Leg press machine', 'Treadmill walk',
    'Bench dips', 'Resistance band rows', 'Jump rope', 'Exercise bike sprint', 'Bicycle ride', 'Rower intervals', 'Pool laps', 'Gym circuit', 'Pull-ups',
    'Pull-up bar hangs', 'Bar hangs', 'Medicine ball slams', 'Wall ball throws', 'TRX rows', 'Backpack squats', 'Water bottle raises']) {
    assert.equal(aiq.validateExercise(ex(name), 'expert'), null, name);
  }
  assert.equal(aiq.validateExercise(ex('Squats', { tip: 'Hold a dumbbell for extra load.' }), 'expert'), null, 'the tip is checked too');
  for (const name of ['Bodyweight squats', 'Body weight squats', 'Wall sit', 'Chair dips', 'Stair climbs', 'Mat stretches', 'Floor bridges', 'Towel slides']) {
    assert.ok(aiq.validateExercise(ex(name), 'expert'), name);
  }
});

test('validator: unsafe for the tier — no jumping or floor push-ups for beginners, never max effort or "until failure"', () => {
  for (const name of ['Jumping jacks', 'Jump squats', 'Burpees', 'Plyometric lunges', 'Single leg hops', 'Push-ups', 'Diamond push-ups', 'Hill sprints']) {
    assert.equal(aiq.validateExercise(ex(name), 'beginner'), null, `beginner: ${name}`);
  }
  for (const name of ['Wall push-ups', 'Knee push-ups', 'Incline push-ups on a chair']) assert.ok(aiq.validateExercise(ex(name), 'beginner'), name);
  for (const name of ['Jumping jacks', 'Push-ups', 'Burpees']) assert.ok(aiq.validateExercise(ex(name), 'medium'), `medium: ${name}`);
  for (const [name, tip] of [['Squats until failure', 'Go.'], ['Max effort plank', 'Hold on.'], ['Push-up test', 'Count them.'], ['Squats', 'Do as many as possible in a minute.'],
    ['AMRAP lunges', 'Keep going.'], ['Handstand hold', 'Against the wall.'], ['One-rep jump', 'Explode.']]) {
    assert.equal(aiq.validateExercise(ex(name, { tip: `${tip} Keep breathing.` }), 'expert'), null, name);
  }
});

test('validator: clamps volume per tier, caps and cleans text, requires plain English, never trusts model-supplied rewards', () => {
  const wild = aiq.validateExercise({ name: 'Air squats', sets: 50, reps: 5000, seconds: 900, tip: 'Sit back and stand up tall.', xp: 99_999, coins: 99_999, code: 'frame_gold' }, 'beginner')!;
  assert.deepEqual(wild, { code: 'ai_air_squats', name: 'Air squats', sets: 3, reps: 15, seconds: null, tip: 'Sit back and stand up tall.' });
  assert.deepEqual([aiq.validateExercise(ex('Plank hold', { sets: 0, reps: null, seconds: 1 }), 'expert')!.sets, aiq.validateExercise(ex('Plank hold', { sets: 0, reps: null, seconds: 1 }), 'expert')!.seconds], [2, 20]);
  assert.equal(aiq.validateExercise(ex('Plank hold', { reps: null, seconds: 9999 }), 'medium')!.seconds, 90);
  assert.equal(aiq.validateExercise(ex('**Bold** squats', { tip: '<b>Sit</b> back and `stand` up # tall.' }), 'medium')!.name, 'Bold squats');
  assert.equal(aiq.validateExercise(ex('**Bold** squats', { tip: '<b>Sit</b> back and `stand` up # tall.' }), 'medium')!.tip, 'Sit back and stand up tall.');
  for (const bad of [ex('Squats', { tip: 'See https://example.com/squat for form.' }), ex('Squats', { tip: 'Watch www.fit.example first.' }), ex('Squats', { tip: 'More on fitsite.com today.' }),
    ex('x'.repeat(41)), ex('Squats', { tip: 'y'.repeat(141) }), ex('Kniebuigingen met de rug recht'), ex('Приседания'), ex('深蹲'), ex('Squats 💪'), ex(''), ex('Squats', { tip: 42 }),
    ex('Squats', { reps: null, seconds: null }), ex('Squats', { sets: 'many' }), null, 'squats', [ex('Squats')]]) {
    assert.equal(aiq.validateExercise(bad, 'medium'), null, JSON.stringify(bad));
  }
  const challenges = aiq.validateChallenges({ challenges: [
    { title: 'Walk a route you have never walked', description: 'Pick a street or path that is new to you.', target: 1, xp: 5000 },
    { title: 'Ride your bike to work', description: 'Leave the car at home.', target: 3 }, { title: 'Walk until failure', description: 'Keep going.', target: 1 },
    { title: 'Morning walks', description: 'Take a walk before breakfast.', target: 99 }, { title: 'A', description: 'B', target: 1 },
  ] }, 'beginner');
  assert.deepEqual(challenges, [
    { code: 'ai_walk_a_route_you_have_never_walk', title: 'Walk a route you have never walked', description: 'Pick a street or path that is new to you.', target: 1 },
    { code: 'ai_morning_walks', title: 'Morning walks', description: 'Take a walk before breakfast.', target: 7 },
  ]);
});

test('validator: survivors first, the catalog tops the plan up; nothing usable means the catalog plan as-is', () => {
  const fallback = catalogPlan(DAY, 'beginner', 'female');
  const mixed = aiq.validatePlan({ title: 'Monday *legs*', minutes: 9999, exercises: [ex('Slow air squats'), ex('Dumbbell rows'), ex('Jump squats'), ex('Slow air squats'), ex('Standing knee raises')] }, 'beginner', fallback);
  assert.equal(mixed.aiCount, 2);
  assert.deepEqual([mixed.plan.source, mixed.plan.title, mixed.plan.exercises.length], ['ai', 'Monday legs', 5]);
  assert.deepEqual(mixed.plan.exercises.slice(0, 2).map(item => item.code), ['ai_slow_air_squats', 'ai_standing_knee_raises']);
  assert.deepEqual(mixed.plan.exercises.slice(2), fallback.exercises.slice(0, 3), 'topped up from the catalog');
  assert.ok(mixed.plan.minutes >= 5 && mixed.plan.minutes <= 15, 'minutes come from the validated volume, not from the model');
  for (const junk of [{ exercises: [ex('Barbell squats'), ex('Treadmill run')] }, { exercises: 'none' }, {}, null, 'text', []]) {
    assert.deepEqual(aiq.validatePlan(junk, 'beginner', fallback), { plan: fallback, aiCount: 0 });
  }
  assert.equal(aiq.validatePlan({ title: 'Barbell day', exercises: GOOD }, 'medium', catalogPlan(DAY, 'medium', null)).plan.title, catalogPlan(DAY, 'medium', null).title, 'a forbidden title is replaced');
});

test('the prompt carries tier, sex, weekday/season and the rules — and nothing about any person', async () => {
  reset();
  sqlite.prepare("INSERT INTO step_profiles (user_id,tier,sex,height_cm,weight_kg,birth_year,updated_at) VALUES (7,'beginner','female',165,61,1985,'x')").run();
  respond = () => JSON.stringify({ title: 'Easy Monday', exercises: GOOD });
  await aiq.ensurePool('fitness', DAY, 'beginner', 'female');
  await aiq.ensurePool('weekly', DAY, 'beginner', 'female');
  assert.equal(calls.length, 2);
  for (const call of calls) {
    const text = `${call.system}\n${call.user}`;
    assert.match(text, /bodyweight only/i);
    assert.match(text, /NO tools, machines, weights/);
    assert.match(text, /beginner/);
    assert.match(text, /female/);
    assert.match(text, /Monday/);
    assert.match(text, /autumn/);
    assert.match(text, /no jumping/i);
    for (const personal of ['Ann', 'ann', '165', '61', '1985', '"7"', 'steps today']) assert.equal(text.includes(personal), false, `prompt leaks ${personal}`);
    assert.deepEqual([call.opts.provider, call.opts.json, call.opts.thinking, call.opts.signal instanceof AbortSignal], ['external', true, false, true]);
  }
});

test('single-flight + cache: concurrent first requests share ONE model call; later ones hit the DB', async () => {
  reset();
  let release!: (value: string) => void;
  respond = () => new Promise<string>(resolve => { release = resolve; });
  const flights = [aiq.ensurePool('fitness', DAY, 'medium', 'any'), aiq.ensurePool('fitness', DAY, 'medium', 'any'), aiq.ensurePool('fitness', DAY, 'medium', 'any')];
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls.length, 1);
  release(`Here you go:\n\`\`\`json\n${JSON.stringify({ title: 'Steady Monday', exercises: GOOD })}\n\`\`\``);
  const results = await Promise.all(flights);
  assert.ok(results.every(result => result && result.exercises.length === 5 && result.title === 'Steady Monday'));
  assert.equal(calls.length, 1);
  respond = () => { throw new Error('must not be called again'); };
  assert.equal((await aiq.ensurePool('fitness', DAY, 'medium', 'any')).title, 'Steady Monday');
  aiq.resetAiQuestState(); // even a restarted process reads the table, not the model
  assert.equal((await aiq.ensurePool('fitness', DAY, 'medium', 'any')).title, 'Steady Monday');
  assert.equal(calls.length, 1);
  assert.equal(Number((sqlite.prepare('SELECT COUNT(*) AS n FROM step_ai_quests').get() as any).n), 1);
  const stored = JSON.parse((sqlite.prepare('SELECT payload FROM step_ai_quests').get() as any).payload);
  assert.deepEqual(Object.keys(stored).sort(), ['exercises', 'minutes', 'title'], 'only validated fields are stored');
  // A different key is a different pool.
  respond = () => JSON.stringify({ exercises: GOOD });
  await aiq.ensurePool('fitness', DAY, 'expert', 'male');
  assert.equal(calls.length, 2);
});

test('hard fallback: a throwing model, bad JSON, all-rejected output, an unavailable provider and the admin policy all mean "catalog"', async () => {
  for (const [label, arrange] of [
    ['throws', () => { respond = () => { throw new Error('ECONNRESET'); }; }],
    ['rejects', () => { respond = () => Promise.reject(new Error('timeout')); }],
    ['bad json', () => { respond = () => 'Sure! Here is your workout: squats.'; }],
    ['all rejected', () => { respond = () => JSON.stringify({ exercises: [ex('Barbell squats'), ex('Treadmill run')] }); }],
    ['unavailable', () => { availableResult = false; respond = () => JSON.stringify({ exercises: GOOD }); }],
    ['policy', () => { setPolicy('false'); respond = () => JSON.stringify({ exercises: GOOD }); }],
  ] as [string, () => void][]) {
    reset(); arrange();
    assert.equal(await aiq.ensurePool('fitness', DAY, 'medium', 'female'), null, label);
    assert.equal(Number((sqlite.prepare('SELECT COUNT(*) AS n FROM step_ai_quests').get() as any).n), 0, `${label}: nothing unvalidated is cached`);
    if (label === 'policy' || label === 'unavailable') assert.equal(calls.length, 0, `${label}: the model is never contacted`);
    // A failure is remembered for a while: no hammering the provider on every request.
    const before = calls.length;
    respond = () => JSON.stringify({ exercises: GOOD });
    availableResult = true; setPolicy('true');
    assert.equal(await aiq.ensurePool('fitness', DAY, 'medium', 'female'), null, `${label}: backoff`);
    assert.equal(calls.length, before);
    assert.ok(await aiq.ensurePool('fitness', DAY, 'medium', 'female', Date.now() + 31 * 60_000), `${label}: retried after the backoff`);

    // …and the user-facing endpoint still answers with complete catalog quests.
    reset(); arrange();
    sqlite.prepare("INSERT INTO step_profiles (user_id,tier,sex,updated_at) VALUES (7,'medium','female','x')").run();
    const served = await quests.quests(7, NOW);
    assert.deepEqual([served.daily.length, served.fitness.quests.length, served.weekly.length, served.fitness.plan.source, served.fitness.plan.exercises.length], [3, 2, 3, 'catalog', 5], label);
    assert.ok([...served.fitness.quests, ...served.weekly].every(quest => quest.ai === false), label);
  }
});

test('GET /quests serves the AI pool: ai-flagged self-report fitness quests, source "ai", at most one AI weekly challenge, rewards from OUR code', async () => {
  reset();
  sqlite.prepare("INSERT INTO step_profiles (user_id,tier,sex,updated_at) VALUES (7,'medium','female','x'),(8,'medium','female','x')").run();
  respond = call => (/challenges/.test(call.user)
    ? JSON.stringify({ challenges: [{ title: 'Walk a route you have never walked', description: 'Pick a path that is new to you.', target: 1, xp: 100_000, coins: 100_000 },
      { title: 'Sunrise stroll', description: 'Take a walk before breakfast.', target: 3 }] })
    : JSON.stringify({ title: 'Monday mover', exercises: GOOD.map(item => ({ ...item, xp: 100_000, coins: 100_000 })) }));
  // /me and an upload come first in real life; neither may freeze a catalog set before the pool had its chance.
  player.me(7, NOW);
  player.uploadDays(7, { days: [{ day: DAY, steps: 1000 }] }, NOW);
  assert.equal(Number((sqlite.prepare('SELECT COUNT(*) AS n FROM step_quests').get() as any).n), 0);
  const [mine, theirs] = await Promise.all([quests.quests(7, NOW), quests.quests(8, NOW)]);
  assert.equal(calls.length, 2, 'one fitness + one weekly call for the whole family slice');
  assert.deepEqual([mine.fitness.plan.source, mine.fitness.plan.title, mine.fitness.plan.exercises.length, theirs.fitness.plan.title], ['ai', 'Monday mover', 5, 'Monday mover']);
  for (const quest of mine.fitness.quests) {
    assert.deepEqual([quest.ai, quest.selfReport, quest.kind, quest.period, quest.code.startsWith('ai_')], [true, true, 'fitness', 'day', true]);
    assert.ok(quest.xp <= 70 && quest.coins <= 20, 'the model cannot set rewards');
  }
  const challenge = mine.weekly.filter(quest => quest.ai);
  assert.equal(challenge.length, 1);
  assert.deepEqual([challenge[0].selfReport, challenge[0].period, challenge[0].unit, challenge[0].xp <= 180, challenge[0].coins <= 60], [true, 'week', 'count', true, true]);
  assert.equal(mine.weekly[0].code, 'week_steps');
  assert.deepEqual(await quests.quests(7, NOW), mine, 'stable, and no further model calls');
  assert.equal(calls.length, 2);
  // An AI quest is an ordinary self-report quest.
  assert.equal(quests.complete(7, mine.fitness.quests[0].id, {}, NOW).status, 'completed');
  assert.deepEqual(quests.claim(7, mine.fitness.quests[0].id, NOW).reward, { xp: mine.fitness.quests[0].xp, coins: mine.fitness.quests[0].coins });
});

import { describe, expect, it } from 'vitest';
import {
  approx, buildChatRows, downscaleSize, padHistoryDays, reconcileLatest, firstUnseenIndex, formatClock, formatDistance, mergeMessages, niceMax, orderStories, questCard, resetsIn, sortQuests, toggleReaction, xpBar,
} from '../src/lib/steprace-game';
import { friendlyError, optional, stepsImageSrc, type ChatMsg, type Moment, type MomentUser } from '../src/lib/steprace-api';
import { StepsApiError } from '../src/lib/steps-api';

describe('xpBar', () => {
  it('turns /me level numbers into a bar fraction and a "to go" label', () => {
    expect(xpBar({ level: 4, title: 'Walker', xp: 1300, xpIntoLevel: 140, xpForNext: 560 })).toMatchObject({ level: 4, title: 'Walker', fraction: 0.25, toGo: 420, label: '420 XP to next level' });
  });
  it('clamps overshoot and survives a missing / max-level payload', () => {
    expect(xpBar({ level: 2, title: 'x', xp: 0, xpIntoLevel: 900, xpForNext: 300 })).toMatchObject({ fraction: 1, toGo: 0, into: 300 });
    expect(xpBar({ level: 40, title: 'Legend', xp: 9, xpIntoLevel: 10, xpForNext: 0 })).toMatchObject({ fraction: 1, label: 'Max level' });
    expect(xpBar(null)).toMatchObject({ level: 1, title: 'Stroller', fraction: 1 });
    expect(xpBar({ xpIntoLevel: NaN as any, xpForNext: 100 }).fraction).toBe(0);
  });
});

describe('questCard', () => {
  const base = { progress: 0, target: 10, unit: 'steps' as const, selfReport: false, status: 'active' as const };
  it('server-tracked quests have no action until completed, then Claim, then nothing', () => {
    expect(questCard({ ...base, progress: 5 })).toMatchObject({ action: 'none', percent: 50, done: false });
    expect(questCard({ ...base, progress: 3, status: 'completed' })).toMatchObject({ action: 'claim', fraction: 1, done: true });
    expect(questCard({ ...base, status: 'claimed' })).toMatchObject({ action: 'none', claimed: true, fraction: 1 });
  });
  it('self-report quests pick the counter, the timer or a plain button from the unit', () => {
    expect(questCard({ ...base, selfReport: true, unit: 'reps' }).action).toBe('count');
    expect(questCard({ ...base, selfReport: true, unit: 'seconds', target: 90, progress: 30 })).toMatchObject({ action: 'timer', progressLabel: '0:30 / 1:30' });
    expect(questCard({ ...base, selfReport: true, unit: 'count' }).action).toBe('complete');
  });
  it('never divides by zero or overshoots', () => {
    expect(questCard({ ...base, target: 0, progress: 7 })).toMatchObject({ fraction: 1 });
    expect(questCard({ ...base, progress: 99999, target: 8000 }).progressLabel).toBe('8,000 / 8,000');
  });
  it('sorts claimable first and claimed last, stable', () => {
    const list = [{ id: 1, status: 'claimed' }, { id: 2, status: 'active' }, { id: 3, status: 'completed' }, { id: 4, status: 'active' }] as any[];
    expect(sortQuests(list).map(quest => quest.id)).toEqual([3, 2, 4, 1]);
  });
  it('formats clocks, reset countdowns and distances', () => {
    expect(formatClock(75)).toBe('1:15');
    expect(resetsIn('2026-01-01T12:00:00Z', Date.parse('2026-01-01T09:30:00Z'))).toBe('2 h 30 min');
    expect(resetsIn('2026-01-01T12:00:00Z', Date.parse('2026-01-02T00:00:00Z'))).toBe('');
    expect(formatDistance(640)).toBe('640 m');
    expect(formatDistance(5230)).toBe('5.2 km');
    expect(approx('5.2 km', true)).toBe('≈ 5.2 km');
    expect(approx('5.2 km', undefined)).toBe('5.2 km');
  });
});

const msg = (id: number, userId: number | null, at: string, extra: Partial<ChatMsg> = {}): ChatMsg => ({
  id, kind: userId === null ? 'system' : 'text', user: userId === null ? null : { id: userId, displayName: `U${userId}`, avatarUrl: null, avatarColor: '#fff' },
  text: `m${id}`, imageUrl: null, meta: null, createdAt: at, reactions: [], mine: false, ...extra,
});
// Local-time constructor strings (no Z) so the day boundaries hold in any test time zone.
const NOW = new Date('2026-03-10T18:00:00');

describe('buildChatRows', () => {
  it('inserts day separators with Today / Yesterday labels', () => {
    const rows = buildChatRows([msg(1, 1, '2026-03-08T10:00:00'), msg(2, 1, '2026-03-09T10:00:00'), msg(3, 2, '2026-03-10T10:00:00')], null, NOW);
    expect(rows.filter(row => row.type === 'day').map(row => (row as any).label)).toEqual(['Sun 8 Mar', 'Yesterday', 'Today']);
    expect(rows.map(row => row.type)).toEqual(['day', 'msg', 'day', 'msg', 'day', 'msg']);
  });
  it('groups a same-author run: author on the first, avatar on the last; a 5 min gap or another author breaks it', () => {
    const rows = buildChatRows([msg(1, 1, '2026-03-10T10:00:00'), msg(2, 1, '2026-03-10T10:01:00'), msg(3, 1, '2026-03-10T10:20:00'), msg(4, 2, '2026-03-10T10:20:30')], null, NOW)
      .filter(row => row.type === 'msg') as any[];
    expect(rows.map(row => [row.showAuthor, row.showAvatar])).toEqual([[true, false], [false, true], [true, true], [true, true]]);
  });
  it('places ONE unread divider before the first newer message from someone else', () => {
    const list = [msg(1, 1, '2026-03-10T10:00:00'), msg(2, 1, '2026-03-10T10:00:30'), msg(3, 9, '2026-03-10T10:01:00', { mine: true }), msg(4, 1, '2026-03-10T10:02:00'), msg(5, 1, '2026-03-10T10:02:10')];
    const rows = buildChatRows(list, 2, NOW);
    expect(rows.map(row => (row.type === 'msg' ? row.msg.id : row.type))).toEqual(['day', 1, 2, 3, 'unread', 4, 5]);
    // the run is cut at the divider: the message above closes with an avatar, the one below re-states the author
    const first = buildChatRows([msg(1, 1, '2026-03-10T10:00:00'), msg(2, 1, '2026-03-10T10:00:30')], 1, NOW).filter(row => row.type === 'msg') as any[];
    expect(first[0].showAvatar).toBe(true);
    expect(first[1].showAuthor).toBe(true);
  });
  it('shows no divider when everything is read, when only my own messages are new, or when ALL of it is new', () => {
    const list = [msg(1, 1, '2026-03-10T10:00:00'), msg(2, 9, '2026-03-10T10:01:00', { mine: true })];
    expect(buildChatRows(list, 2, NOW).some(row => row.type === 'unread')).toBe(false);
    expect(buildChatRows(list, 1, NOW).some(row => row.type === 'unread')).toBe(false);
    expect(buildChatRows(list, 0, NOW).some(row => row.type === 'unread')).toBe(false);
  });
  it('system lines never carry author/avatar and never join a run', () => {
    const rows = buildChatRows([msg(1, 1, '2026-03-10T10:00:00'), msg(2, null, '2026-03-10T10:00:10'), msg(3, 1, '2026-03-10T10:00:20')], null, NOW).filter(row => row.type === 'msg') as any[];
    expect(rows.map(row => [row.showAuthor, row.showAvatar])).toEqual([[true, true], [false, false], [true, true]]);
  });
});

describe('chat list maintenance', () => {
  it('merges pages by id (newer copy wins) and keeps optimistic messages last in write order', () => {
    const merged = mergeMessages([msg(5, 1, 'x'), msg(-200, 9, 'x'), msg(-100, 9, 'x')], [msg(3, 1, 'x'), msg(5, 1, 'x', { text: 'edited' }), msg(6, 2, 'x')]);
    expect(merged.map(item => item.id)).toEqual([3, 5, 6, -100, -200]);
    expect(merged[1].text).toBe('edited');
  });
  it('toggles a reaction optimistically and drops it at zero', () => {
    expect(toggleReaction([], '🔥')).toEqual([{ emoji: '🔥', count: 1, mine: true }]);
    expect(toggleReaction([{ emoji: '🔥', count: 2, mine: false }], '🔥')).toEqual([{ emoji: '🔥', count: 3, mine: true }]);
    expect(toggleReaction([{ emoji: '🔥', count: 1, mine: true }, { emoji: '👏', count: 1, mine: false }], '🔥')).toEqual([{ emoji: '👏', count: 1, mine: false }]);
  });
});

const moment = (id: number, userId: number, at: string, extra: Partial<Moment> = {}): Moment => ({ id, userId, imageUrl: `/api/steps/moments/${id}/image`, caption: null, sticker: null, createdAt: at, expiresAt: at, seen: false, mine: false, reactions: [], ...extra });
const story = (id: number, moments: Moment[]): MomentUser => ({ user: { id, displayName: `U${id}`, avatarUrl: null, avatarColor: '#fff' }, moments, allSeen: false });

describe('stories', () => {
  it('orders me first, then unseen, then seen; drops empty users; sorts each story oldest → newest', () => {
    const ordered = orderStories([
      story(2, [moment(20, 2, '2026-03-10T09:00:00Z', { seen: true })]),
      story(3, [moment(31, 3, '2026-03-10T11:00:00Z'), moment(30, 3, '2026-03-10T08:00:00Z', { seen: true })]),
      story(4, []),
      story(1, [moment(10, 1, '2026-03-10T07:00:00Z', { mine: true })]),
    ], 1);
    expect(ordered.map(entry => entry.user.id)).toEqual([1, 3, 2]);
    expect(ordered[1].moments.map(item => item.id)).toEqual([30, 31]);
    expect(ordered.map(entry => entry.allSeen)).toEqual([true, false, true]);
  });
  it('opens a story at its first unseen moment', () => {
    expect(firstUnseenIndex(story(3, [moment(1, 3, 'a', { seen: true }), moment(2, 3, 'b'), moment(3, 3, 'c')]))).toBe(1);
    expect(firstUnseenIndex(story(3, [moment(1, 3, 'a', { seen: true })]))).toBe(0);
  });
});

describe('server-window helpers', () => {
  it('reconcileLatest drops messages deleted inside the fetched window, refreshes reactions, keeps older + optimistic ones', () => {
    const current = [msg(1, 1, 'x'), msg(5, 1, 'x'), msg(6, 2, 'x'), msg(7, 2, 'x'), msg(-100, 9, 'x')];
    const latest = [msg(5, 1, 'x', { reactions: [{ emoji: '🔥', count: 1, mine: false }] }), msg(7, 2, 'x'), msg(8, 3, 'x')];
    const merged = reconcileLatest(current, latest);
    expect(merged.map(item => item.id)).toEqual([1, 5, 7, 8, -100]); // 6 was deleted by someone else
    expect(merged[1].reactions).toHaveLength(1);
    expect(reconcileLatest(current, []).map(item => item.id)).toEqual([-100]);
  });
  it('pads a week (Mon–Sun) and a month with empty future slots; the server only lists days through today', () => {
    const day = (value: string, steps: number) => ({ day: value, steps, distanceM: 0, calories: 0, activeMin: 0, goalMet: false });
    const week = padHistoryDays('week', [day('2026-03-09', 100), day('2026-03-10', 200)], '2026-03-10', '2026-03-09');
    expect(week.map(item => item.day)).toEqual(['2026-03-09', '2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13', '2026-03-14', '2026-03-15']);
    expect(week.map(item => item.steps)).toEqual([100, 200, 0, 0, 0, 0, 0]);
    expect(week.map(item => !!item.future)).toEqual([false, false, true, true, true, true, true]);
    const month = padHistoryDays('month', [day('2026-02-01', 1), day('2026-02-03', 3)], '2026-02-03');
    expect(month).toHaveLength(28);
    expect(month[1]).toMatchObject({ day: '2026-02-02', steps: 0 }); // a gap is a zero, not a missing bar
    expect(month[1].future).toBeUndefined();
    expect(month[27]).toMatchObject({ day: '2026-02-28', future: true });
    expect(padHistoryDays('week', [], 'garbage')).toEqual([]);
    // another family member's week without a weekStart hint starts at their first listed day
    expect(padHistoryDays('week', [day('2026-03-09', 5)], '2026-03-10')[0].day).toBe('2026-03-09');
  });
});

describe('downscaleSize', () => {
  it('caps the longest edge at 1600 and keeps the aspect ratio', () => {
    expect(downscaleSize(4000, 3000)).toEqual({ width: 1600, height: 1200, scaled: true });
    expect(downscaleSize(3000, 4000)).toEqual({ width: 1200, height: 1600, scaled: true });
    expect(downscaleSize(8000, 100, 1600)).toEqual({ width: 1600, height: 20, scaled: true });
  });
  it('never upscales and never returns a zero edge', () => {
    expect(downscaleSize(1600, 900)).toEqual({ width: 1600, height: 900, scaled: false });
    expect(downscaleSize(640, 480)).toEqual({ width: 640, height: 480, scaled: false });
    expect(downscaleSize(20000, 3)).toEqual({ width: 1600, height: 1, scaled: true });
    expect(downscaleSize(0, NaN)).toEqual({ width: 1, height: 1, scaled: false });
  });
});

describe('chart + api helpers', () => {
  it('niceMax rounds up to a friendly axis ceiling', () => {
    expect(niceMax(0)).toBe(1000);
    expect(niceMax(8400)).toBe(10000);
    expect(niceMax(10500)).toBe(20000);
    expect(niceMax(21000)).toBe(25000);
  });
  it('adds ?st= to any /api/steps image in token mode only, and never to foreign URLs', () => {
    expect(stepsImageSrc('/api/steps/moments/4/image', 'tok')).toBe('/api/steps/moments/4/image?st=tok');
    expect(stepsImageSrc('/api/steps/avatar/2?v=3', 'tok')).toBe('/api/steps/avatar/2?v=3&st=tok');
    expect(stepsImageSrc('/api/steps/chat/9/image', null)).toBe('/api/steps/chat/9/image');
    expect(stepsImageSrc('https://evil.example/x.png', 'tok')).toBe('https://evil.example/x.png');
    expect(stepsImageSrc(null, 'tok')).toBeNull();
  });
  it('optional() swallows "endpoint missing" (404/500) but not auth errors', async () => {
    await expect(optional(Promise.reject(new StepsApiError(404, 'not_found')))).resolves.toBeNull();
    await expect(optional(Promise.reject(new StepsApiError(500, 'boom')))).resolves.toBeNull();
    await expect(optional(Promise.reject(new StepsApiError(401, 'unauthorized')))).rejects.toBeInstanceOf(StepsApiError);
    expect(friendlyError(new StepsApiError(402, 'not_enough_coins'))).toMatch(/coins/);
    expect(friendlyError(new StepsApiError(409, 'chest_locked'))).toMatch(/goal/);
    expect(friendlyError(new StepsApiError(409, 'already_opened'))).toMatch(/tomorrow/);
    expect(friendlyError(new StepsApiError(429, 'cheer_limit'))).toMatch(/cheers/);
    expect(friendlyError(new StepsApiError(400, 'invalid_goal'))).toMatch(/isn’t allowed/);
    expect(friendlyError(new StepsApiError(413, 'whatever'))).toMatch(/too large/);
    expect(friendlyError(new Error('x'), 'fallback')).toBe('fallback');
  });
});

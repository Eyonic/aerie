// Pure view-model maths for the StepRace game layer (no React, no DOM) so the
// rules that decide what a card/bar/list shows are unit-testable.
import type { ChatMsg, HistoryDay, LevelInfo, MomentUser, Quest } from './steprace-api';

const clamp01 = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

// ---- level / XP ----
export interface XpBar { level: number; title: string; fraction: number; into: number; span: number; toGo: number; label: string }
/** `xpForNext` is the size of the current level; a max-level / malformed payload (0) renders as a full bar. */
export function xpBar(level: Partial<LevelInfo> | null | undefined): XpBar {
  const into = Math.max(0, Math.floor(Number(level?.xpIntoLevel) || 0));
  const span = Math.max(0, Math.floor(Number(level?.xpForNext) || 0));
  const fraction = span > 0 ? clamp01(into / span) : 1;
  const toGo = span > 0 ? Math.max(0, span - into) : 0;
  return { level: Math.max(1, Math.floor(Number(level?.level) || 1)), title: level?.title || 'Stroller', fraction, into: Math.min(into, span || into), span, toGo, label: span > 0 ? `${toGo.toLocaleString('en-US')} XP to next level` : 'Max level' };
}

// ---- quests ----
export type QuestAction = 'claim' | 'complete' | 'count' | 'timer' | 'none';
export interface QuestCard { fraction: number; percent: number; action: QuestAction; done: boolean; claimed: boolean; progressLabel: string }
export function questCard(quest: Pick<Quest, 'status' | 'progress' | 'target' | 'unit' | 'selfReport'>): QuestCard {
  const target = Math.max(1, quest.target || 1);
  const progress = Math.max(0, Math.min(target, quest.progress || 0));
  const claimed = quest.status === 'claimed', done = claimed || quest.status === 'completed';
  const fraction = done ? 1 : clamp01(progress / target);
  const action: QuestAction = claimed ? 'none' : quest.status === 'completed' ? 'claim'
    : !quest.selfReport ? 'none' : quest.unit === 'seconds' ? 'timer' : quest.unit === 'reps' ? 'count' : 'complete';
  const shown = done ? target : progress;
  const progressLabel = quest.unit === 'seconds' ? `${formatClock(shown)} / ${formatClock(target)}`
    : `${shown.toLocaleString('en-US')} / ${target.toLocaleString('en-US')}${quest.unit === 'steps' ? '' : ` ${quest.unit === 'count' ? '' : quest.unit}`}`.trim();
  return { fraction, percent: Math.round(fraction * 100), action, done, claimed, progressLabel };
}
/** Claimable first, then running, claimed last — stable inside each group. */
export function sortQuests<T extends Pick<Quest, 'status'>>(quests: T[]): T[] {
  const weight = { completed: 0, active: 1, claimed: 2 } as const;
  return quests.map((quest, index) => ({ quest, index })).sort((a, b) => (weight[a.quest.status] ?? 1) - (weight[b.quest.status] ?? 1) || a.index - b.index).map(entry => entry.quest);
}
export function formatClock(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds || 0));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}
export function resetsIn(iso: string | null | undefined, now = Date.now()): string {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at) || at <= now) return '';
  const minutes = Math.ceil((at - now) / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ${minutes % 60} min` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

// ---- stats formatting ----
export function formatDistance(metres: number): string {
  const value = Math.max(0, metres || 0);
  return value < 1000 ? `${Math.round(value)} m` : `${(value / 1000).toFixed(value < 100_000 ? 1 : 0)} km`;
}
export const approx = (text: string, estimated: boolean | undefined) => (estimated ? `≈ ${text}` : text);

// ---- chat ----
export type ChatRow =
  | { type: 'day'; key: string; label: string }
  | { type: 'unread'; key: 'unread' }
  | { type: 'msg'; key: string; msg: ChatMsg; showAuthor: boolean; showAvatar: boolean };
const GROUP_GAP_MS = 5 * 60_000;
const localDayKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
export function chatDayLabel(date: Date, now = new Date()): string {
  const today = localDayKey(now), key = localDayKey(date);
  if (key === today) return 'Today';
  if (key === localDayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return 'Yesterday';
  return date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
}
/**
 * Flattens messages into render rows: a day separator when the local date
 * changes, ONE unread divider before the first message newer than `lastReadId`
 * that someone else wrote (never above your own message, never when everything
 * is read), and author/avatar only at the edges of a same-author run.
 */
export function buildChatRows(messages: ChatMsg[], lastReadId: number | null, now = new Date()): ChatRow[] {
  const rows: ChatRow[] = [];
  let previous: ChatMsg | null = null, previousDay = '', unreadPlaced = lastReadId === null;
  messages.forEach((msg, index) => {
    const at = new Date(msg.createdAt);
    const day = Number.isFinite(at.getTime()) ? localDayKey(at) : previousDay;
    if (day !== previousDay) { rows.push({ type: 'day', key: `day-${day}`, label: chatDayLabel(at, now) }); previous = null; }
    if (!unreadPlaced && msg.id > (lastReadId as number) && !msg.mine) {
      unreadPlaced = true;
      if (index > 0) { rows.push({ type: 'unread', key: 'unread' }); previous = null; }
    }
    const sameRun = (a: ChatMsg | null, b: ChatMsg | undefined) => !!a && !!b && a.kind !== 'system' && b.kind !== 'system' && a.user?.id === b.user?.id
      && Math.abs(Date.parse(b.createdAt) - Date.parse(a.createdAt)) < GROUP_GAP_MS;
    const next = messages[index + 1];
    const nextDay = next ? localDayKey(new Date(next.createdAt)) : '';
    const nextStartsUnread = !!next && !unreadPlaced && next.id > (lastReadId as number) && !next.mine;
    rows.push({
      type: 'msg', key: `m-${msg.id}`, msg,
      showAuthor: msg.kind !== 'system' && !msg.mine && !sameRun(previous, msg),
      showAvatar: msg.kind !== 'system' && !msg.mine && !(sameRun(msg, next) && nextDay === day && !nextStartsUnread),
    });
    previous = msg; previousDay = day;
  });
  return rows;
}
/** Merges a poll/older page into the list: unique by id, ascending; newer copies win (reactions change). */
export function mergeMessages(current: ChatMsg[], incoming: ChatMsg[]): ChatMsg[] {
  const byId = new Map<number, ChatMsg>();
  for (const msg of current) byId.set(msg.id, msg);
  for (const msg of incoming) byId.set(msg.id, msg);
  // Optimistic (negative-id) messages stay at the end, in the order they were written.
  const rank = (msg: ChatMsg) => (msg.id < 0 ? Number.MAX_SAFE_INTEGER / 2 - msg.id : msg.id);
  return [...byId.values()].sort((a, b) => rank(a) - rank(b));
}
/**
 * `?after=` polling never reports deletions or reaction changes, so the latest
 * page is re-fetched now and then: inside that page's id window the server is
 * the truth (missing = deleted), everything older and every optimistic message stays.
 */
export function reconcileLatest(current: ChatMsg[], latest: ChatMsg[]): ChatMsg[] {
  if (!latest.length) return current.filter(msg => msg.id < 0); // the room was emptied
  const from = Math.min(...latest.map(msg => msg.id));
  return mergeMessages(current.filter(msg => msg.id < 0 || msg.id < from), latest);
}
export function toggleReaction<T extends { emoji: string; count: number; mine: boolean }>(reactions: T[], emoji: string): { emoji: string; count: number; mine: boolean }[] {
  const found = reactions.find(reaction => reaction.emoji === emoji);
  if (!found) return [...reactions, { emoji, count: 1, mine: true }];
  return reactions.map(reaction => (reaction.emoji !== emoji ? reaction : { ...reaction, mine: !reaction.mine, count: reaction.count + (reaction.mine ? -1 : 1) })).filter(reaction => reaction.count > 0);
}

// ---- Moments ----
/** Bubble order: me first, then people with something unseen, then the rest; inside a story oldest → newest. Empty users dropped. */
export function orderStories(users: MomentUser[], meId: number | null): MomentUser[] {
  return users.filter(entry => entry.moments.length > 0)
    .map((entry, index) => ({ entry: { ...entry, moments: [...entry.moments].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)) }, index }))
    .map(item => ({ ...item, mine: item.entry.user.id === meId || item.entry.moments.some(moment => moment.mine), seen: item.entry.moments.every(moment => moment.seen || moment.mine) }))
    .sort((a, b) => Number(b.mine) - Number(a.mine) || Number(a.seen) - Number(b.seen) || a.index - b.index)
    .map(item => ({ ...item.entry, allSeen: item.seen }));
}
/** Where a viewer should start inside one person's story: the first unseen moment, else the beginning. */
export function firstUnseenIndex(story: MomentUser): number {
  const index = story.moments.findIndex(moment => !moment.seen && !moment.mine);
  return index < 0 ? 0 : index;
}
export function timeAgo(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

// ---- image downscale ----
/** Target size for the client-side downscale: longest edge ≤ max, aspect kept, never upscaled, never 0. */
export function downscaleSize(width: number, height: number, max = 1600): { width: number; height: number; scaled: boolean } {
  const w = Math.max(1, Math.floor(width || 0)), h = Math.max(1, Math.floor(height || 0));
  const longest = Math.max(w, h);
  if (longest <= max) return { width: w, height: h, scaled: false };
  const ratio = max / longest;
  return { width: Math.max(1, Math.round(w * ratio)), height: Math.max(1, Math.round(h * ratio)), scaled: true };
}

// ---- charts ----
/** A "nice" axis ceiling ≥ value (1/2/2.5/5 × 10^n) so bars never touch the top and the goal line fits. */
export function niceMax(value: number): number {
  if (!(value > 0)) return 1000;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= value) return step * power;
  return 10 * power;
}

// ---- history padding ----
const isoDay = (date: Date) => `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
/**
 * The server lists a week/month from its start THROUGH TODAY. Charts want the
 * whole period, so the remaining days are appended as empty `future` slots
 * (a Mon–Sun week, a full calendar month). Gaps inside the data are filled too.
 */
export function padHistoryDays(range: 'week' | 'month', days: HistoryDay[], today: string, weekStart?: string): (HistoryDay & { future?: boolean })[] {
  const valid = (value: string | undefined) => !!value && /^\d{4}-\d{2}-\d{2}$/.test(value);
  const anchor = valid(today) ? today : days[days.length - 1]?.day;
  if (!valid(anchor)) return days;
  const start = range === 'month' ? `${(anchor as string).slice(0, 7)}-01` : valid(weekStart) ? weekStart as string : days[0]?.day || anchor as string;
  const first = new Date(`${start}T00:00:00Z`);
  const count = range === 'week' ? 7 : new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const byDay = new Map(days.map(day => [day.day, day]));
  return Array.from({ length: count }, (_, index) => {
    const day = isoDay(new Date(first.getTime() + index * 86_400_000));
    return byDay.get(day) || { day, steps: 0, distanceM: 0, calories: 0, activeMin: 0, goalMet: false, ...(day > (anchor as string) ? { future: true } : {}) };
  });
}

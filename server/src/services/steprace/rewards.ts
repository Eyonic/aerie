// Achievements, the daily chest, the cosmetics shop and family gifts. Every
// reward is a ledger row keyed by what earned it, so nothing is granted twice.
import crypto from 'node:crypto';
import { db } from '../../lib/db.js';
import { ACHIEVEMENTS, DEFAULT_THEME, SHOP_ITEMS, SLOTS, shopItem, type Slot } from './catalog.js';
import { estimateDistanceM, rollChest, streakFrom, titleForLevel } from './game.js';
import { postSystemLine } from './chat.js';
import { previousMonth } from '../steps.js';
import {
  activeUser, addItem, clock, cleanText, dayRows, eventCount, fail, grant, levelOf, ownedCodes, pausedDays, profile, setEquipped, shopView, spend, startOfLocalDay, userCards,
  ensureProfile, type Clock, type StoredDay, type UserCard,
} from './store.js';

export const MAX_GIFT_COINS = 500;
export const MAX_CHEERS_PER_DAY = 20;
export const MAX_GIFT_MESSAGE = 140;

// ---- achievements ----

const RACE_GRACE_DAYS = 3;
/** First day that does not count for finished races. Medals are never taken back,
 *  so last month waits until every walker's phone has sent its final evening, or
 *  a few days at most. */
function racesOverBefore(at: Clock): string {
  const monthStart = `${at.today.slice(0, 7)}-01`;
  if (Number(at.today.slice(8)) > RACE_GRACE_DAYS) return monthStart;
  const lastMonth = `${previousMonth(at.today.slice(0, 7))}-01`;
  const waiting = db.prepare(`SELECT 1 FROM step_days d JOIN users u ON u.id=d.user_id AND u.disabled_at IS NULL
    GROUP BY d.user_id HAVING SUM(CASE WHEN d.day>=? AND d.day<? THEN d.steps ELSE 0 END)>0 AND MAX(d.updated_at)<? LIMIT 1`)
    .get(lastMonth, monthStart, startOfLocalDay(monthStart, at.zone).toISOString());
  return waiting ? lastMonth : monthStart;
}

/** Finished months only: a race is won when its month is over. */
function raceResults(userId: number, before: string) {
  const rows = db.prepare(`SELECT substr(d.day,1,7) AS month, d.user_id, SUM(d.steps) AS total FROM step_days d
    JOIN users u ON u.id=d.user_id AND u.disabled_at IS NULL WHERE d.day < ? GROUP BY month, d.user_id HAVING total > 0`).all(before) as any[];
  const months = new Map<string, { id: number; total: number }[]>();
  for (const row of rows) months.set(row.month, [...(months.get(row.month) || []), { id: row.user_id, total: Number(row.total) }]);
  let wins = 0, podiums = 0;
  for (const list of months.values()) {
    const place = list.sort((a, b) => b.total - a.total).findIndex(entry => entry.id === userId);
    if (place === 0) wins += 1;
    if (place >= 0 && place < 3) podiums += 1;
  }
  return { wins, podiums };
}

function progressFor(userId: number, at: Clock, days: StoredDay[]): Record<string, number> {
  const prof = profile(userId);
  let bestDay = 0, total = 0, distance = 0, early = 0, late = 0;
  for (const row of days) {
    bestDay = Math.max(bestDay, row.steps); total += row.steps;
    distance += row.distanceM ?? estimateDistanceM(row.steps, prof.heightCm, prof.sex);
    if (row.hours) {
      early = Math.max(early, row.hours.slice(0, 7).reduce((sum, value) => sum + value, 0));
      late = Math.max(late, row.hours.slice(22).reduce((sum, value) => sum + value, 0));
    }
  }
  const race = raceResults(userId, racesOverBefore(at));
  const bestStreak = streakFrom(days, at.today, pausedDays(userId)).best;
  const sweep = Number((db.prepare(`SELECT COALESCE(MAX(n),0) AS n FROM (SELECT COUNT(*) AS n FROM step_quests
    WHERE user_id=? AND period='day' AND completed_at IS NOT NULL GROUP BY period_key)`).get(userId) as any).n);
  const level = levelOf(userId).level;
  return {
    first_10k: bestDay, first_20k: bestDay, streak_7: bestStreak, streak_30: bestStreak,
    steps_100k: total, steps_1m: total, marathon: distance,
    first_moment: eventCount(userId, 'moment'), moments_10: eventCount(userId, 'moment'),
    first_gift: Number((db.prepare('SELECT COUNT(*) AS n FROM step_gifts WHERE from_user_id=?').get(userId) as any).n),
    race_podium: race.podiums, race_win: race.wins, level_10: level, level_20: level, early_bird: early, night_owl: late, all_daily: sweep,
  };
}

export function achievements(userId: number, now = new Date()) {
  const at = clock(now);
  const progress = progressFor(userId, at, dayRows(userId));
  const unlocked = new Map<string, string>((db.prepare('SELECT code,unlocked_at FROM step_achievements WHERE user_id=?').all(userId) as any[]).map(row => [row.code, row.unlocked_at]));
  return ACHIEVEMENTS.map(def => ({
    code: def.code, title: def.title, description: def.description, icon: def.icon, tier: def.tier,
    unlockedAt: unlocked.get(def.code) || null, progress: Math.min(def.target, progress[def.code] || 0), target: def.target, xp: def.xp, coins: def.coins,
  }));
}

/** Brings derived state up to date after anything that can earn XP: unlocks
 *  achievements (their XP may unlock the level ones, hence the loop) and
 *  announces each new level exactly once. Safe to call any number of times. */
export function sync(userId: number, now = new Date()) {
  const at = clock(now);
  const name = userCards().get(userId)?.displayName || 'Someone';
  const unlockedNow: string[] = [];
  for (let round = 0; round < 3; round += 1) {
    const progress = progressFor(userId, at, dayRows(userId));
    const have = new Set((db.prepare('SELECT code FROM step_achievements WHERE user_id=?').all(userId) as any[]).map(row => row.code));
    const fresh = ACHIEVEMENTS.filter(def => !have.has(def.code) && (progress[def.code] || 0) >= def.target);
    if (!fresh.length) break;
    for (const def of fresh) {
      db.prepare('INSERT OR IGNORE INTO step_achievements (user_id,code,unlocked_at) VALUES (?,?,?)').run(userId, def.code, at.iso);
      grant(userId, 'achievement', def.code, def.xp, def.coins, at.iso);
      unlockedNow.push(def.code);
      if (def.tier !== 'bronze') {
        postSystemLine('achievement', userId, `${name} unlocked ${def.title} ${def.icon}`, { code: def.code, title: def.title, icon: def.icon, tier: def.tier }, `achievement:${userId}:${def.code}`, at.iso);
      }
    }
  }
  const level = levelOf(userId).level;
  const announced = profile(userId).announcedLevel;
  if (level > announced) {
    ensureProfile(userId, at.iso);
    db.prepare('UPDATE step_profiles SET announced_level=? WHERE user_id=?').run(level, userId);
    postSystemLine('levelup', userId, `${name} reached level ${level} — ${titleForLevel(level)} ⭐`, { level, title: titleForLevel(level) }, `levelup:${userId}:${level}`, at.iso);
  }
  return { unlocked: unlockedNow, level };
}

// ---- chest ----

export function chestState(userId: number, today: string, goalMetToday: boolean) {
  const openedToday = !!db.prepare('SELECT 1 FROM step_chests WHERE user_id=? AND day=?').get(userId, today);
  return { available: goalMetToday && !openedToday, openedToday };
}

export function openChest(userId: number, now = new Date(), random: () => number = Math.random) {
  const at = clock(now);
  const met = streakFrom(dayRows(userId, at.today, at.today), at.today).goalMetToday;
  if (!chestState(userId, at.today, met).available) throw fail(409, 'chest_locked');
  const owned = ownedCodes(userId);
  const roll = rollChest(random, SHOP_ITEMS.filter(def => def.price > 0 && !owned.has(def.code)));
  db.transaction(() => {
    db.prepare('INSERT INTO step_chests (user_id,day,coins,xp,item_code,opened_at) VALUES (?,?,?,?,?,?)').run(userId, at.today, roll.coins, roll.xp, roll.itemCode, at.iso);
    grant(userId, 'chest', at.today, roll.xp, roll.coins, at.iso);
    if (roll.itemCode) addItem(userId, roll.itemCode, 'chest', at.iso);
  })();
  sync(userId, now);
  return { coins: roll.coins, xp: roll.xp, item: roll.itemCode ? shopView(roll.itemCode, ownedCodes(userId), profile(userId).equipped) : null };
}

// ---- shop ----

export function shop(userId: number) {
  const owned = ownedCodes(userId), equipped = profile(userId).equipped;
  return SHOP_ITEMS.map(def => shopView(def.code, owned, equipped)!);
}

export function buy(userId: number, code: unknown, now = new Date()) {
  const def = shopItem(code);
  if (!def) throw fail(404, 'not_found');
  const at = clock(now);
  db.transaction(() => {
    if (ownedCodes(userId).has(def.code)) throw fail(409, 'already_owned');
    if (levelOf(userId).level < def.levelRequired) throw fail(403, 'level_required', { levelRequired: def.levelRequired });
    spend(userId, 'buy', def.code, def.price, at.iso);
    addItem(userId, def.code, 'shop', at.iso);
  })();
  return shopView(def.code, ownedCodes(userId), profile(userId).equipped)!;
}

export function equip(userId: number, body: any, now = new Date()) {
  const slot = body?.slot as Slot;
  if (typeof slot !== 'string' || !SLOTS.includes(slot)) throw fail(400, 'invalid_slot');
  const code = body?.code ?? null;
  if (code !== null) {
    const def = shopItem(code);
    if (!def) throw fail(404, 'not_found');
    if (def.slot !== slot) throw fail(400, 'invalid_slot');
    if (!ownedCodes(userId).has(def.code)) throw fail(403, 'not_owned');
  }
  // The free default theme and "nothing" are the same look; store it as nothing.
  setEquipped(userId, slot, code === DEFAULT_THEME ? null : code, clock(now));
}

// ---- gifts ----

function giftView(row: any, cards: Map<number, UserCard>, viewerId: number) {
  const viewer = { owned: ownedCodes(viewerId), equipped: profile(viewerId).equipped };
  return {
    id: row.id as string, from: cards.get(row.from_user_id) || null, to: cards.get(row.to_user_id) || null, kind: row.kind as 'coins' | 'item' | 'cheer',
    amount: row.amount ?? null, item: row.item_code ? shopView(row.item_code, viewer.owned, viewer.equipped) : null,
    message: row.message || null, createdAt: row.created_at as string, openedAt: row.opened_at || null,
  };
}

export function gifts(userId: number) {
  const cards = userCards();
  const view = (rows: any[]) => rows.map(row => giftView(row, cards, userId));
  return {
    inbox: view(db.prepare('SELECT * FROM step_gifts WHERE to_user_id=? ORDER BY created_at DESC, id DESC LIMIT 50').all(userId) as any[]),
    sent: view(db.prepare('SELECT * FROM step_gifts WHERE from_user_id=? ORDER BY created_at DESC, id DESC LIMIT 50').all(userId) as any[]),
  };
}
export const unopenedGifts = (userId: number): number =>
  Number((db.prepare('SELECT COUNT(*) AS n FROM step_gifts WHERE to_user_id=? AND opened_at IS NULL').get(userId) as any).n);

export function sendGift(userId: number, body: any, now = new Date()) {
  const at = clock(now);
  const to = activeUser(body?.toUserId);
  if (!to || to.id === userId) throw fail(400, 'invalid_recipient');
  const kind = body?.kind;
  if (kind !== 'coins' && kind !== 'item' && kind !== 'cheer') throw fail(400, 'invalid_gift');
  const message = cleanText(body?.message, MAX_GIFT_MESSAGE, 'invalid_message');
  const id = `gift_${crypto.randomUUID()}`;
  let amount: number | null = null, itemCode: string | null = null;
  db.transaction(() => {
    if (kind === 'coins') {
      if (!Number.isInteger(body.amount) || body.amount < 1 || body.amount > MAX_GIFT_COINS) throw fail(400, 'invalid_amount');
      amount = body.amount as number;
      spend(userId, 'gift_sent', id, amount, at.iso);
    } else if (kind === 'item') {
      const def = shopItem(body.itemCode);
      if (!def || def.price <= 0) throw fail(400, 'invalid_item');
      // "Never a duplicate": not something they own, nor something already wrapped for them.
      const wrapped = db.prepare("SELECT 1 FROM step_gifts WHERE to_user_id=? AND kind='item' AND item_code=? AND opened_at IS NULL").get(to.id, def.code);
      if (wrapped || ownedCodes(to.id).has(def.code)) throw fail(409, 'already_owned');
      itemCode = def.code;
      spend(userId, 'gift_sent', id, def.price, at.iso);
    } else {
      const cheers = Number((db.prepare("SELECT COUNT(*) AS n FROM step_gifts WHERE from_user_id=? AND kind='cheer' AND day=?").get(userId, at.today) as any).n);
      if (cheers >= MAX_CHEERS_PER_DAY) throw fail(429, 'cheer_limit');
    }
    db.prepare('INSERT INTO step_gifts (id,from_user_id,to_user_id,kind,amount,item_code,message,day,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, userId, to.id, kind, amount, itemCode, message, at.today, at.iso);
  })();
  if (kind !== 'cheer') {
    const from = userCards().get(userId)?.displayName || 'Someone';
    postSystemLine('gift', userId, `${from} sent ${to.displayName} a gift 🎁`, { toUserId: to.id }, `gift:${userId}:${to.id}:${at.today}`, at.iso);
  }
  sync(userId, now);
  return giftView(db.prepare('SELECT * FROM step_gifts WHERE id=?').get(id), userCards(), userId);
}

export function openGift(userId: number, id: unknown, now = new Date()) {
  const at = clock(now);
  const row = typeof id === 'string' ? db.prepare('SELECT * FROM step_gifts WHERE id=?').get(id) as any : null;
  if (!row) throw fail(404, 'not_found');
  if (row.to_user_id !== userId) throw fail(403, 'forbidden');
  if (row.opened_at) throw fail(409, 'already_opened');
  db.transaction(() => {
    db.prepare('UPDATE step_gifts SET opened_at=? WHERE id=? AND opened_at IS NULL').run(at.iso, row.id);
    if (row.kind === 'coins') grant(userId, 'gift_open', row.id, 0, row.amount, at.iso);
    // Bought it themselves in the meantime: the gift turns into its price in coins.
    if (row.kind === 'item' && !addItem(userId, row.item_code, 'gift', at.iso)) grant(userId, 'gift_open', row.id, 0, shopItem(row.item_code)?.price || 0, at.iso);
  })();
  return giftView(db.prepare('SELECT * FROM step_gifts WHERE id=?').get(row.id), userCards(), userId);
}

// Android notification poll. The server decides what is worth a nudge (at most
// two per local day, each issued once) so the app can stay dumb.
import { db } from '../../lib/db.js';
import { MAX_NUDGES_PER_DAY, nudgeCandidates } from './game.js';
import { unread } from './chat.js';
import { claimable } from './quests.js';
import { chestState, unopenedGifts } from './rewards.js';
import { clock, dayRows, localHour, pausedDays, profile, streakOf, userCards } from './store.js';

export function notify(userId: number, rawSince: unknown, now = new Date()) {
  const at = clock(now);
  const since = Number(rawSince);
  const today = dayRows(userId, at.today, at.today)[0];
  const goal = today?.goal || profile(userId).dailyGoal, walked = today?.steps || 0;
  const streak = streakOf(userId, at.today);
  const ready = claimable(userId, now);
  const issued = db.prepare('SELECT nudge,created_ms FROM step_nudges WHERE user_id=? AND day=?').all(userId, at.today) as any[];
  const known = new Map<string, number>(issued.map(row => [row.nudge, Number(row.created_ms)]));
  const candidates = nudgeCandidates({ day: at.today, hour: localHour(now, at.zone), steps: walked, goal, streak: pausedDays(userId).has(at.today) ? 0 : streak.current, claimable: ready });
  for (const nudge of candidates) {
    if (known.has(nudge.id) || known.size >= MAX_NUDGES_PER_DAY) continue;
    db.prepare('INSERT OR IGNORE INTO step_nudges (user_id,day,nudge,created_ms) VALUES (?,?,?,?)').run(userId, at.today, nudge.id, now.getTime());
    known.set(nudge.id, now.getTime());
  }
  db.prepare('DELETE FROM step_nudges WHERE user_id=? AND day<?').run(userId, at.today);
  const news = unread(userId);
  const cards = userCards();
  return {
    now: now.getTime(),
    chat: {
      unread: news.count,
      last: news.last ? { from: news.last.user_id ? cards.get(news.last.user_id)?.displayName || 'Someone' : 'StepRace', text: news.last.text || (news.last.has_image ? '📷 Photo' : '') } : null,
    },
    gifts: unopenedGifts(userId), questsClaimable: ready, chestAvailable: chestState(userId, at.today, streak.goalMetToday).available,
    goal: { steps: walked, goal, met: walked >= goal },
    // A nudge is delivered to whoever polls with a `since` older than its issue time: once per device cursor.
    nudges: candidates.filter(nudge => known.has(nudge.id) && (!Number.isFinite(since) || known.get(nudge.id)! > since)),
  };
}

// Off-app notification policy (pure, clock-injected). Everything still lands in
// the in-app bell; this decides which of those events may also reach a phone or
// desktop while Aerie is closed — and keeps that quiet: per-category opt-in,
// quiet hours with one summary afterwards, a daily cap, coalescing of bursts,
// "you're looking at Aerie right now" suppression and 24 h de-duplication.
// The DB-bound side (outbox, devices, delivery) lives in services/push.ts.

export const PUSH_CATEGORIES = ['requests', 'shares', 'jobs', 'photos', 'system', 'account'] as const;
export type PushCategory = typeof PUSH_CATEGORIES[number];
export type PushLang = 'en' | 'nl';

export interface PushPrefs {
  categories: Record<PushCategory, boolean>;
  quiet: { enabled: boolean; start: string; end: string };
  dailyCap: number;
  timeZone: string;
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** A first event waits this long so a burst (5 titles finishing together) becomes one push. */
export const GATHER_MS = 2 * MINUTE;
/** After a push in a category, further events in it fold into one follow-up at the end of this window. */
export const COALESCE_MS = 10 * MINUTE;
/** Interaction with any Aerie window this recent means the user sees it in-app; no push. */
export const ACTIVE_MS = 2 * MINUTE;
/** Same title + link inside this window is pushed once. */
export const DEDUPE_MS = DAY;
/** Memories are a "nice to know": at most one push a week even when enabled. */
export const CATEGORY_MIN_INTERVAL: Partial<Record<PushCategory, number>> = { photos: 7 * DAY };
export const DEFAULT_TIME_ZONE = 'Europe/Amsterdam';
export const MAX_DAILY_CAP = 50;

export function defaultPushPrefs(): PushPrefs {
  return {
    categories: { requests: true, shares: true, jobs: true, photos: false, system: true, account: true },
    quiet: { enabled: true, start: '22:00', end: '08:00' },
    dailyCap: 6,
    timeZone: DEFAULT_TIME_ZONE,
  };
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function validTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
}

/** Unknown keys are dropped, bad values fall back to the defaults (never throws). */
export function normalizePushPrefs(raw: any): PushPrefs {
  const base = defaultPushPrefs();
  const input = raw && typeof raw === 'object' ? raw : {};
  const categories = { ...base.categories };
  for (const key of PUSH_CATEGORIES) {
    if (typeof input.categories?.[key] === 'boolean') categories[key] = input.categories[key];
  }
  // Security alerts cannot be switched off: they are the reason to have pushes at all.
  categories.account = true;
  const quiet = { ...base.quiet };
  if (typeof input.quiet?.enabled === 'boolean') quiet.enabled = input.quiet.enabled;
  if (HHMM.test(String(input.quiet?.start ?? ''))) quiet.start = input.quiet.start;
  if (HHMM.test(String(input.quiet?.end ?? ''))) quiet.end = input.quiet.end;
  const cap = Number(input.dailyCap);
  return {
    categories, quiet,
    dailyCap: Number.isInteger(cap) && cap >= 1 && cap <= MAX_DAILY_CAP ? cap : base.dailyCap,
    timeZone: validTimeZone(input.timeZone) ? input.timeZone : base.timeZone,
  };
}

/** Strict validation for PUT /prefs: returns an error code or null. */
export function pushPrefsError(raw: any): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'invalid_prefs';
  if (raw.categories !== undefined) {
    if (!raw.categories || typeof raw.categories !== 'object') return 'invalid_categories';
    for (const [key, value] of Object.entries(raw.categories)) {
      if (!(PUSH_CATEGORIES as readonly string[]).includes(key) || typeof value !== 'boolean') return 'invalid_categories';
    }
  }
  if (raw.quiet !== undefined) {
    const q = raw.quiet;
    if (!q || typeof q !== 'object') return 'invalid_quiet_hours';
    if (q.enabled !== undefined && typeof q.enabled !== 'boolean') return 'invalid_quiet_hours';
    if (q.start !== undefined && !HHMM.test(String(q.start))) return 'invalid_quiet_hours';
    if (q.end !== undefined && !HHMM.test(String(q.end))) return 'invalid_quiet_hours';
  }
  if (raw.dailyCap !== undefined && !(Number.isInteger(raw.dailyCap) && raw.dailyCap >= 1 && raw.dailyCap <= MAX_DAILY_CAP)) return 'invalid_daily_cap';
  if (raw.timeZone !== undefined && !validTimeZone(raw.timeZone)) return 'invalid_time_zone';
  return null;
}

// ---- local time helpers (DST-safe through Intl) -----------------------------

const partsCache = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string) {
  let f = partsCache.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    partsCache.set(zone, f);
  }
  return f;
}

function localParts(now: number, zone: string) {
  const out: Record<string, string> = {};
  for (const part of formatter(zone).formatToParts(new Date(now))) out[part.type] = part.value;
  return { day: `${out.year}-${out.month}-${out.day}`, minutes: Number(out.hour) * 60 + Number(out.minute), seconds: Number(out.second) };
}

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

export function localDayKey(now: number, zone: string) { return localParts(now, zone).day; }

/** Start (epoch ms) of the local calendar day containing `now`. */
export function localDayStart(now: number, zone: string) {
  const p = localParts(now, zone);
  const approx = now - (p.minutes * 60 + p.seconds) * 1000 - (now % 1000);
  // A DST switch earlier that day shifts local midnight by an hour; correct once.
  const check = localParts(approx, zone);
  return check.day === p.day ? approx - check.minutes * MINUTE : approx + (1440 - check.minutes) * MINUTE;
}

export function inQuietHours(now: number, prefs: PushPrefs) {
  if (!prefs.quiet.enabled) return false;
  const start = toMinutes(prefs.quiet.start), end = toMinutes(prefs.quiet.end);
  if (start === end) return false;
  const m = localParts(now, prefs.timeZone).minutes;
  return start < end ? m >= start && m < end : m >= start || m < end;
}

/** Next epoch ms (> now) at which local time reads `hhmm`. */
export function nextLocalTime(now: number, hhmm: string, zone: string) {
  const target = toMinutes(hhmm);
  const p = localParts(now, zone);
  let delta = (target - p.minutes + 1440) % 1440;
  if (delta === 0) delta = 1440;
  let at = now - (p.seconds * 1000 + (now % 1000)) + delta * MINUTE;
  for (let i = 0; i < 2; i++) {
    const got = localParts(at, zone).minutes;
    if (got === target) break;
    let diff = target - got;
    if (diff > 720) diff -= 1440;
    if (diff < -720) diff += 1440;
    at += diff * MINUTE;
  }
  return at;
}

/** When the held queue (quiet hours, cap overflow) is released as one summary. */
export function nextSummaryAt(now: number, prefs: PushPrefs) {
  if (prefs.quiet.enabled && toMinutes(prefs.quiet.start) !== toMinutes(prefs.quiet.end)) {
    return nextLocalTime(now, prefs.quiet.end, prefs.timeZone);
  }
  return nextLocalTime(now, '00:00', prefs.timeZone);
}

// ---- admission (at notify() time) --------------------------------------------

export interface AdmitInput {
  userId: number;
  category: PushCategory | null;
  prefs: PushPrefs;
  isAdmin: boolean;
  push?: boolean;
  actorId?: number | null;
  duplicate: boolean;
}

export type AdmitReason = 'ok' | 'bell_only' | 'uncategorised' | 'self' | 'not_admin' | 'muted' | 'duplicate';

export function admitPush(input: AdmitInput): AdmitReason {
  if (input.push === false) return 'bell_only';
  if (!input.category) return 'uncategorised';
  if (input.actorId != null && input.actorId === input.userId) return 'self';
  if (input.category === 'system' && !input.isAdmin) return 'not_admin';
  if (!input.prefs.categories[input.category]) return 'muted';
  if (input.duplicate) return 'duplicate';
  return 'ok';
}

/** When a freshly admitted event becomes due for delivery. */
export function initialDue(now: number, category: PushCategory, lastSentInCategory: number | undefined) {
  if (category === 'account') return now;
  let due = now + GATHER_MS;
  if (lastSentInCategory != null && now - lastSentInCategory < COALESCE_MS) due = Math.max(due, lastSentInCategory + COALESCE_MS);
  return due;
}

// ---- flush (periodic, per user) ------------------------------------------------

export interface PendingPush {
  id: number;
  category: PushCategory;
  title: string;
  body: string;
  link: string | null;
  createdMs: number;
  dueMs: number;
  held: boolean;
}

export interface PushDraft {
  category: PushCategory | 'summary';
  title: string;
  body: string;
  link: string | null;
  count: number;
  kind: 'single' | 'coalesced' | 'summary';
  countsTowardCap: boolean;
  sourceIds: number[];
}

export interface FlushInput {
  now: number;
  prefs: PushPrefs;
  lang: PushLang;
  active: boolean;
  pending: PendingPush[];
  sentToday: number;
  lastSentByCategory: Partial<Record<PushCategory, number>>;
}

export interface FlushPlan {
  send: PushDraft[];
  suppressed: number[];
  dropped: number[];
  reschedule: { ids: number[]; dueMs: number }[];
}

export function planFlush(input: FlushInput): FlushPlan {
  const { now, prefs } = input;
  const plan: FlushPlan = { send: [], suppressed: [], dropped: [], reschedule: [] };
  const due = input.pending.filter(item => item.dueMs <= now);
  if (!due.length) return plan;

  // Security alerts bypass every rule: they must arrive now, everywhere.
  for (const item of due.filter(item => item.category === 'account')) {
    plan.send.push({ category: 'account', title: item.title, body: item.body, link: item.link, count: 1, kind: 'single', countsTowardCap: false, sourceIds: [item.id] });
  }
  let rest = due.filter(item => item.category !== 'account');
  if (!rest.length) return plan;

  if (input.active) {
    plan.suppressed.push(...rest.map(item => item.id));
    return plan;
  }

  rest = rest.filter(item => {
    const min = CATEGORY_MIN_INTERVAL[item.category];
    const last = input.lastSentByCategory[item.category];
    if (min && last != null && now - last < min) { plan.dropped.push(item.id); return false; }
    return true;
  });
  if (!rest.length) return plan;

  // Fold not-yet-due events of the same categories in: they would otherwise
  // arrive as a second push two minutes later.
  const categories = new Set(rest.map(item => item.category));
  const extra = input.pending.filter(item => item.dueMs > now && !item.held && categories.has(item.category) && item.category !== 'account');
  const batch = [...rest, ...extra];

  const held = inQuietHours(now, prefs) ? 'quiet' : input.sentToday >= prefs.dailyCap ? 'cap' : null;
  if (held) {
    plan.reschedule.push({ ids: rest.map(item => item.id), dueMs: nextSummaryAt(now, prefs) });
    return plan;
  }
  plan.send.push(compose(batch, input.lang));
  return plan;
}

// ---- wording ----------------------------------------------------------------------

const DEFAULT_LINK: Record<PushCategory, string> = {
  requests: '/requests', shares: '/', jobs: '/jobs', photos: '/photos', system: '/monitoring', account: '/settings?tab=devices',
};

const COALESCED_TITLE: Record<PushLang, Record<PushCategory, (n: number) => string>> = {
  en: {
    requests: n => `${n} new titles are ready`,
    shares: n => `${n} new things were shared with you`,
    jobs: n => `${n} of your jobs have updates`,
    photos: n => `${n} new memories`,
    system: n => `${n} system alerts`,
    account: n => `${n} account security alerts`,
  },
  nl: {
    requests: n => `${n} nieuwe titels staan klaar`,
    shares: n => `${n} nieuwe dingen met je gedeeld`,
    jobs: n => `${n} van je taken hebben updates`,
    photos: n => `${n} nieuwe herinneringen`,
    system: n => `${n} systeemmeldingen`,
    account: n => `${n} beveiligingsmeldingen`,
  },
};

const SUMMARY_PART: Record<PushLang, Record<PushCategory, (n: number) => string>> = {
  en: {
    requests: n => `${n} ${n === 1 ? 'title' : 'titles'} ready`,
    shares: n => `${n} shared with you`,
    jobs: n => `${n} job ${n === 1 ? 'update' : 'updates'}`,
    photos: n => `${n} ${n === 1 ? 'memory' : 'memories'}`,
    system: n => `${n} system ${n === 1 ? 'alert' : 'alerts'}`,
    account: n => `${n} security ${n === 1 ? 'alert' : 'alerts'}`,
  },
  nl: {
    requests: n => `${n} ${n === 1 ? 'titel' : 'titels'} klaar`,
    shares: n => `${n} met je gedeeld`,
    jobs: n => `${n} ${n === 1 ? 'taakupdate' : 'taakupdates'}`,
    photos: n => `${n} ${n === 1 ? 'herinnering' : 'herinneringen'}`,
    system: n => `${n} ${n === 1 ? 'systeemmelding' : 'systeemmeldingen'}`,
    account: n => `${n} ${n === 1 ? 'beveiligingsmelding' : 'beveiligingsmeldingen'}`,
  },
};

const SUMMARY_TITLE: Record<PushLang, (n: number) => string> = {
  en: n => `${n} updates while you were away`,
  nl: n => `${n} updates terwijl je weg was`,
};

const clip = (value: string, max: number) => value.length > max ? value.slice(0, max - 1).trimEnd() + '…' : value;

export function compose(items: PendingPush[], lang: PushLang): PushDraft {
  const sorted = [...items].sort((a, b) => a.createdMs - b.createdMs);
  const ids = sorted.map(item => item.id);
  const categories = [...new Set(sorted.map(item => item.category))];
  const heldAny = sorted.some(item => item.held);
  if (sorted.length === 1) {
    const only = sorted[0];
    return { category: only.category, title: clip(only.title, 120), body: clip(only.body || '', 240), link: only.link || DEFAULT_LINK[only.category], count: 1, kind: 'single', countsTowardCap: true, sourceIds: ids };
  }
  if (categories.length === 1 && !heldAny) {
    const category = categories[0];
    const links = new Set(sorted.map(item => item.link || ''));
    return {
      category,
      title: COALESCED_TITLE[lang][category](sorted.length),
      body: clip(sorted.map(item => item.title).join(' · '), 240),
      link: links.size === 1 ? sorted[0].link : DEFAULT_LINK[category],
      count: sorted.length, kind: 'coalesced', countsTowardCap: true, sourceIds: ids,
    };
  }
  const counts = PUSH_CATEGORIES.map(category => [category, sorted.filter(item => item.category === category).length] as const).filter(([, n]) => n > 0);
  return {
    category: categories.length === 1 ? categories[0] : 'summary',
    title: SUMMARY_TITLE[lang](sorted.length),
    body: clip(counts.map(([category, n]) => SUMMARY_PART[lang][category](n)).join(' · '), 240),
    link: categories.length === 1 ? DEFAULT_LINK[categories[0]] : '/jobs', // the Action center lists what came in
    count: sorted.length, kind: 'summary', countsTowardCap: true, sourceIds: ids,
  };
}

const TEST_TEXT: Record<PushLang, { title: string; body: string }> = {
  en: { title: 'Test notification', body: 'Notifications from Aerie reach this device.' },
  nl: { title: 'Testmelding', body: 'Meldingen van Aerie komen aan op dit apparaat.' },
};
export const testText = (lang: PushLang) => TEST_TEXT[lang];

/** Internal routes only — a push must never open another origin or a scheme. */
export function safeInternalLink(link: unknown): string | null {
  if (typeof link !== 'string' || !link || link.length > 512) return null;
  if (!link.startsWith('/') || link.startsWith('//') || /[\\\s\u0000-\u001f\u007f]/.test(link)) return null;
  return link;
}

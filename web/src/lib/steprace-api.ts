// StepRace v2 client: typed calls for the game layer (profile, quests, shop,
// gifts, Moments, chat). Same auth rules as lib/steps-api (StepToken in the
// app's WebView, the Aerie session elsewhere). An older server answers these
// paths with 404/500; `optional()` turns that into null so screens can show a
// "needs a newer server" state instead of crashing.
import { getToken } from './api';
import { bridgeToken, stepsFetch, StepsApiError, type StepUser } from './steps-api';

export type Tier = 'beginner' | 'medium' | 'expert';
export type Sex = 'male' | 'female';
export type Slot = 'frame' | 'trail' | 'emote' | 'theme';
export interface Equipped { frame: string | null; trail: string | null; emote: string | null; theme: string | null }
export interface Person { id: number; displayName: string; avatarUrl: string | null; avatarColor: string }
export interface Profile { tier: Tier | null; sex: Sex | null; heightCm: number | null; weightKg: number | null; birthYear: number | null; dailyGoal: number; onboarded: boolean }
export interface LevelInfo { level: number; title: string; xp: number; xpIntoLevel: number; xpForNext: number }
export interface Me {
  user: Person; profile: Profile; level: LevelInfo; coins: number;
  streak: { current: number; best: number; goalMetToday: boolean; protectedUntil?: string | null };
  bests: { day: { day: string; steps: number } | null; week: { weekStart: string; steps: number } | null; month: { month: string; steps: number } | null; totalSteps: number; totalKm: number };
  equipped: Equipped; chest: { available: boolean; openedToday: boolean };
  unread: { chat: number; gifts: number; questsClaimable: number };
}
/** Any field may be null to clear it; `onboarded:true` marks the first-run flow as done without choosing a tier. */
export type ProfilePatch = Partial<Pick<Profile, 'tier' | 'sex' | 'heightCm' | 'weightKg' | 'birthYear'>> & { dailyGoal?: number | null; onboarded?: true };
/** v2 servers add these to every /summary and /race user; absent on v1. */
export interface GameUserExtras { level?: number; title?: string; streak?: number; equipped?: Equipped }
export type GameUser = StepUser & GameUserExtras;

export type HistoryRange = 'week' | 'month' | 'year';
export interface HistoryDay { day: string; steps: number; distanceM: number; calories: number; activeMin: number; goalMet: boolean; estimated?: boolean }
export interface History {
  range: HistoryRange; goal: number; days: HistoryDay[]; months?: { month: string; steps: number }[]; hoursToday?: number[] | null;
  totals: { steps: number; distanceM: number; calories: number; activeMin: number; estimated?: boolean }; average: number; estimated?: boolean;
}

export type QuestStatus = 'active' | 'completed' | 'claimed';
export interface Quest {
  id: string | number; period: 'day' | 'week'; kind: 'steps' | 'fitness' | 'social'; code: string; title: string; description: string; icon: string;
  target: number; progress: number; unit: 'steps' | 'reps' | 'seconds' | 'days' | 'count'; xp: number; coins: number; status: QuestStatus; selfReport: boolean; ai?: boolean;
}
export interface Exercise { icon?: string; code: string; name: string; sets: number; reps: number | null; seconds: number | null; tip: string }
export interface FitnessPlan { title: string; tier: Tier | null; sex: Sex | null; minutes: number; exercises: Exercise[]; source?: 'ai' | 'catalog' }
export interface Quests { daily: Quest[]; weekly: Quest[]; fitness: { plan: FitnessPlan; quests: Quest[] }; resetsAt: { daily: string; weekly: string } }
export interface LevelUp { from: number; to: number; title: string }
export interface Reward { xp: number; coins: number; item?: ShopItem | null }
export interface ClaimResult { quest: Quest; reward: Reward; levelUp: LevelUp | null; me: Me }

export interface Achievement { code: string; title: string; description: string; icon: string; tier: 'bronze' | 'silver' | 'gold'; unlockedAt: string | null; progress: number; target: number; xp: number; coins: number }
export interface ShopItem { code: string; slot: Slot; name: string; description: string; price: number; rarity: 'common' | 'rare' | 'epic'; owned: boolean; equipped: boolean; levelRequired: number }
export type GiftKind = 'coins' | 'item' | 'cheer';
export interface Gift { id: number | string; from: Person; to: Person; kind: GiftKind; amount: number | null; item: ShopItem | null; message: string | null; createdAt: string; openedAt: string | null }
export interface GiftInput { toUserId: number; kind: GiftKind; amount?: number; itemCode?: string; message?: string }

export const REACTIONS = ['❤️', '🔥', '👏', '😂', '😮', '💪'] as const;
export interface Reaction { emoji: string; count: number; mine: boolean }
export type StickerKind = 'steps' | 'streak' | 'level';
export interface Moment {
  id: number | string; userId: number; imageUrl: string; caption: string | null; sticker: { kind: StickerKind; value: number } | null;
  createdAt: string; expiresAt: string; seen: boolean; mine: boolean; views?: number; viewers?: { id: number; displayName: string }[]; reactions: Reaction[];
}
export interface MomentUser { user: Person; moments: Moment[]; allSeen: boolean }
export interface ChatMsg {
  id: number; kind: 'text' | 'image' | 'system'; user: (Person & { level?: number; equipped?: Equipped }) | null; text: string | null; imageUrl: string | null;
  meta: { event?: string; [key: string]: unknown } | null; createdAt: string; reactions: Reaction[]; mine: boolean;
}
export interface ChatPage { messages: ChatMsg[]; lastReadId: number; hasMore: boolean }

/** Resolves to null when the endpoint does not exist yet (older server) or is broken; auth errors still throw. */
export async function optional<T>(promise: Promise<T>): Promise<T | null> {
  try { return await promise; } catch (error) {
    if (error instanceof StepsApiError && (error.status === 404 || error.status === 405 || error.status >= 500)) return null;
    throw error;
  }
}
/** The server has no such endpoint. A 5xx is a hiccup (restart, proxy) and must stay retryable. */
export const isMissing = (error: unknown) => error instanceof StepsApiError && (error.status === 404 || error.status === 405 || error.status === 501);

/** <img> cannot send headers: in token mode any /api/steps image URL carries ?st=. */
export function stepsImageSrc(url: string | null | undefined, stepToken: string | null = bridgeToken()): string | null {
  if (!url) return null;
  if (!stepToken || !url.startsWith('/api/steps/') || url.includes('..')) return url;
  return `${url}${url.includes('?') ? '&' : '?'}st=${encodeURIComponent(stepToken)}`;
}

/** Multipart upload with progress (fetch cannot report upload progress). Never leaves /api/steps. */
export function stepsUpload<T>(path: string, form: FormData, onProgress?: (fraction: number) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (!path.startsWith('/api/steps/') || path.includes('..')) { reject(new StepsApiError(0, 'steps_path_only')); return; }
    const request = new XMLHttpRequest();
    request.open('POST', path);
    const stepToken = bridgeToken(), session = stepToken ? null : getToken();
    if (stepToken) request.setRequestHeader('Authorization', `StepToken ${stepToken}`);
    else if (session) request.setRequestHeader('Authorization', `Bearer ${session}`);
    request.withCredentials = !stepToken;
    request.upload.onprogress = event => { if (event.lengthComputable) onProgress?.(event.loaded / event.total); };
    request.onerror = () => reject(new StepsApiError(0, 'network_error'));
    request.onabort = () => reject(new StepsApiError(0, 'aborted'));
    request.onload = () => {
      let parsed: any = null;
      try { parsed = JSON.parse(request.responseText); } catch { /* not JSON */ }
      if (request.status >= 200 && request.status < 300 && parsed) resolve(parsed as T);
      else reject(new StepsApiError(request.status, typeof parsed?.error === 'string' ? parsed.error : 'upload_failed'));
    };
    request.send(form);
  });
}

const base = '/api/steps';
const id = (value: string | number) => encodeURIComponent(String(value));
export const gameApi = {
  me: (signal?: AbortSignal) => stepsFetch<Me>(`${base}/me`, { signal }),
  saveProfile: (patch: ProfilePatch) => stepsFetch<Me>(`${base}/me`, { method: 'PUT', body: patch }),
  history: (range: HistoryRange, userId?: number, signal?: AbortSignal) => stepsFetch<History>(`${base}/history?range=${range}${userId ? `&userId=${userId}` : ''}`, { signal }),
  quests: () => stepsFetch<Quests>(`${base}/quests`),
  completeQuest: (questId: string | number, amount?: number) => stepsFetch<Quest>(`${base}/quests/${id(questId)}/complete`, { method: 'POST', body: amount === undefined ? {} : { amount } }),
  claimQuest: (questId: string | number) => stepsFetch<ClaimResult>(`${base}/quests/${id(questId)}/claim`, { method: 'POST', body: {} }),
  achievements: () => stepsFetch<Achievement[]>(`${base}/achievements`),
  openChest: () => stepsFetch<{ reward: { coins: number; xp: number; item: ShopItem | null }; me: Me; levelUp?: LevelUp | null }>(`${base}/chest/open`, { method: 'POST', body: {} }),
  shop: () => stepsFetch<ShopItem[]>(`${base}/shop`),
  buy: (code: string) => stepsFetch<{ me: Me; item: ShopItem }>(`${base}/shop/${id(code)}/buy`, { method: 'POST', body: {} }),
  equip: (slot: Slot, code: string | null) => stepsFetch<Me>(`${base}/equip`, { method: 'POST', body: { slot, code } }),
  gifts: () => stepsFetch<{ inbox: Gift[]; sent: Gift[] }>(`${base}/gifts`),
  sendGift: (gift: GiftInput) => stepsFetch<{ gift: Gift; me: Me }>(`${base}/gifts`, { method: 'POST', body: gift }),
  openGift: (giftId: string | number) => stepsFetch<{ gift: Gift; me: Me }>(`${base}/gifts/${id(giftId)}/open`, { method: 'POST', body: {} }),
  moments: () => stepsFetch<{ users: MomentUser[] }>(`${base}/moments`),
  postMoment: (image: Blob, caption: string, sticker: StickerKind | null, onProgress?: (fraction: number) => void) => {
    const form = new FormData();
    form.append('image', image, 'moment.jpg');
    if (caption.trim()) form.append('caption', caption.trim().slice(0, 200));
    if (sticker) form.append('sticker', sticker);
    return stepsUpload<Moment>(`${base}/moments`, form, onProgress);
  },
  viewMoment: (momentId: string | number) => stepsFetch<unknown>(`${base}/moments/${id(momentId)}/view`, { method: 'POST', body: {} }),
  reactMoment: (momentId: string | number, emoji: string) => stepsFetch<Moment>(`${base}/moments/${id(momentId)}/react`, { method: 'POST', body: { emoji } }),
  deleteMoment: (momentId: string | number) => stepsFetch<unknown>(`${base}/moments/${id(momentId)}`, { method: 'DELETE' }),
  chat: (query: { after?: number; before?: number; limit?: number } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (query.after !== undefined) params.set('after', String(query.after));
    if (query.before !== undefined) params.set('before', String(query.before));
    params.set('limit', String(query.limit ?? 50));
    return stepsFetch<ChatPage>(`${base}/chat?${params}`, { signal });
  },
  sendChat: (text: string) => stepsFetch<ChatMsg>(`${base}/chat`, { method: 'POST', body: { text: text.slice(0, 1000) } }),
  sendChatImage: (image: Blob, text: string, onProgress?: (fraction: number) => void) => {
    const form = new FormData();
    form.append('image', image, 'photo.jpg');
    if (text.trim()) form.append('text', text.trim().slice(0, 1000));
    return stepsUpload<ChatMsg>(`${base}/chat`, form, onProgress);
  },
  reactChat: (messageId: number, emoji: string) => stepsFetch<ChatMsg>(`${base}/chat/${id(messageId)}/react`, { method: 'POST', body: { emoji } }),
  deleteChat: (messageId: number) => stepsFetch<unknown>(`${base}/chat/${id(messageId)}`, { method: 'DELETE' }),
  readChat: (lastReadId: number) => stepsFetch<unknown>(`${base}/chat/read`, { method: 'POST', body: { lastReadId } }),
};

/** Friendly text for the error codes the contract names; everything else gets a generic line. */
export function friendlyError(error: unknown, fallback = 'Something went wrong. Try again.'): string {
  const code = error instanceof StepsApiError ? error.message : '';
  const known: Record<string, string> = {
    not_enough_coins: 'Not enough coins for that yet.', level_required: 'You need a higher level for that.', already_owned: 'You already own that.',
    not_owned: 'You don’t own that item yet.', forbidden: 'You’re not allowed to do that.', not_found: 'That isn’t there any more.',
    chest_locked: 'Reach today’s goal to unlock the chest.', already_opened: 'You already opened today’s chest. A new one waits tomorrow.',
    already_claimed: 'You already claimed that reward.', quest_not_completed: 'Finish the quest first, then claim it.', quest_expired: 'That quest has expired — new ones are ready.',
    image_too_large: 'That photo is too large.', file_too_large: 'That photo is too large.', network_error: 'No connection. Check your internet and try again.',
    cheer_limit: 'That’s all your cheers for today — more tomorrow!', chat_rate_limited: 'You’re sending messages very fast. Take a breath and try again.',
    moment_limit: 'You’ve shared the maximum number of Moments for today.', self_report_limit: 'You’ve logged the maximum number of exercises for today. Rest up!',
    rate_limited: 'Slow down a little — try again in a moment.',
  };
  if (code.startsWith('invalid_')) return 'That value isn’t allowed. Check it and try again.';
  if (known[code]) return known[code];
  if (error instanceof StepsApiError && error.status === 429) return known.rate_limited;
  if (error instanceof StepsApiError && error.status === 413) return known.image_too_large;
  if (isMissing(error)) return 'The server doesn’t support this yet.';
  return fallback;
}

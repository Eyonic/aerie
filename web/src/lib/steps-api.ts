// StepRace API access. Inside the StepRace Android app the page has no Aerie
// session: the WebView bridge hands over a narrow StepToken that only the
// /api/steps read/upload endpoints accept. Everywhere else it is a normal
// Aerie page and uses the signed-in session. Deliberately NOT built on api.ts:
// its 401 handling signs the whole SPA out, which a public page must never do.
import { getToken } from './api';

export interface StepRaceBridge {
  token?: () => string;
  status?: () => string;
  syncNow?: () => void;
  requestPermission?: () => void;
  openHealthConnect?: () => void;
  logout?: () => void;
  // v2 (all optional: older app builds lack them)
  vibrate?: (ms: number) => void;
  appVersion?: () => string;
  notificationsEnabled?: () => boolean;
  requestNotifications?: () => void;
  refreshWidget?: () => void;
}
export interface StepSource { package: string; label: string; todaySteps: number }
export interface BridgeStatus {
  permission: 'granted' | 'denied' | 'unavailable';
  lastSyncAt: number | null;
  lastError: string | null;
  syncing: boolean;
  appVersion: string;
  /** Apps writing steps into Health Connect (app 1.2.0+); [] when older or none. */
  sources: StepSource[];
  /** The one whose count was uploaded (the highest of the day). */
  stepsSource: string | null;
}
declare global {
  interface Window { StepRaceNative?: StepRaceBridge; __stepRaceSynced?: () => void }
}

export interface StepUser {
  id: number; username: string; displayName: string; avatarColor: string; avatarUrl: string | null; me: boolean;
}
export interface SummaryUser extends StepUser { today: number; week: number; month: number; lastSyncAt: string | null }
export interface StepSummary { today: string; month: string; weekStart: string; users: SummaryUser[] }
export interface DayTotal { day: string; steps: number }
export interface RaceUser extends StepUser { total: number; best: DayTotal | null; daily: DayTotal[]; reachedGoalAt: string | null }
export interface PodiumUser { id: number; displayName: string; avatarColor: string; avatarUrl: string | null; total: number }
export interface StepRaceData {
  month: string; daysInMonth: number; dayOfMonth: number | null; goal: number; users: RaceUser[];
  previous: { month: string; podium: PodiumUser[] };
}
export interface DeviceToken { id: string; deviceName: string; createdAt: string; lastUsedAt: string | null }

export class StepsApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function nativeBridge(): StepRaceBridge | null {
  return typeof window !== 'undefined' && window.StepRaceNative ? window.StepRaceNative : null;
}

/** The bridge's token, or null. A throwing or non-string bridge is treated as absent. */
export function bridgeToken(bridge: StepRaceBridge | null = nativeBridge()): string | null {
  try {
    const token = bridge?.token?.();
    return typeof token === 'string' && /^[A-Za-z0-9_-]{20,128}$/.test(token) ? token : null;
  } catch { return null; }
}

export function bridgeStatus(bridge: StepRaceBridge | null = nativeBridge()): BridgeStatus | null {
  try {
    const parsed = JSON.parse(bridge?.status?.() || 'null');
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      permission: parsed.permission === 'granted' || parsed.permission === 'unavailable' ? parsed.permission : 'denied',
      lastSyncAt: Number.isFinite(parsed.lastSyncAt) && parsed.lastSyncAt > 0 ? Number(parsed.lastSyncAt) : null,
      lastError: typeof parsed.lastError === 'string' && parsed.lastError ? parsed.lastError.slice(0, 200) : null,
      syncing: parsed.syncing === true,
      appVersion: typeof parsed.appVersion === 'string' ? parsed.appVersion.slice(0, 40) : '',
      sources: Array.isArray(parsed.sources) ? parsed.sources.slice(0, 8).map((item: any) => ({
        package: String(item?.package ?? '').slice(0, 120),
        label: String(item?.label || item?.package || 'Unknown app').slice(0, 60),
        todaySteps: Number.isFinite(item?.todaySteps) ? Math.max(0, Math.round(item.todaySteps)) : 0,
      })).filter((item: StepSource) => item.package) : [],
      stepsSource: typeof parsed.stepsSource === 'string' && parsed.stepsSource ? parsed.stepsSource.slice(0, 120) : null,
    };
  } catch { return null; }
}

type Deps = { stepToken: () => string | null; sessionToken: () => string | null; fetch: typeof fetch };

export function createStepsFetch(deps: Deps) {
  return async function stepsFetch<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
    if (!path.startsWith('/api/steps/') || path.includes('..') || path.includes('\\')) throw new StepsApiError(0, 'steps_path_only'); // the token must never travel anywhere else
    const headers: Record<string, string> = {};
    const stepToken = deps.stepToken();
    const sessionToken = stepToken ? null : deps.sessionToken();
    if (stepToken) headers.Authorization = `StepToken ${stepToken}`;
    else if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await deps.fetch(path, {
      method: init.method || 'GET', headers, signal: init.signal,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      // In token mode no cookie is wanted: the token alone identifies the phone's owner.
      credentials: stepToken ? 'omit' : 'same-origin',
    });
    if (!response.ok) {
      let code = response.statusText || 'request_failed';
      try { const parsed = await response.json(); if (typeof parsed?.error === 'string') code = parsed.error; } catch { /* no JSON body */ }
      throw new StepsApiError(response.status, code);
    }
    return await response.json() as T;
  };
}

export const stepsFetch = createStepsFetch({
  stepToken: () => bridgeToken(),
  sessionToken: () => getToken(),
  fetch: (input, init) => fetch(input, init),
});

/** <img> cannot send headers, so in token mode the avatar URL carries ?st=. */
export function avatarSrc(url: string | null | undefined, stepToken: string | null = bridgeToken()): string | null {
  if (!url) return null;
  if (!stepToken || !url.startsWith('/api/steps/avatar/')) return url;
  return `${url}${url.includes('?') ? '&' : '?'}st=${encodeURIComponent(stepToken)}`;
}

export const stepsApi = {
  summary: (signal?: AbortSignal) => stepsFetch<StepSummary>('/api/steps/summary', { signal }),
  race: (month?: string, signal?: AbortSignal) => stepsFetch<StepRaceData>(`/api/steps/race${month ? `?month=${encodeURIComponent(month)}` : ''}`, { signal }),
  deviceTokens: () => stepsFetch<DeviceToken[]>('/api/steps/device-tokens'),
  revokeDeviceToken: (id: string) => stepsFetch<{ ok: true }>(`/api/steps/device-tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

import { describe, expect, it, vi } from 'vitest';
import { avatarSrc, bridgeStatus, bridgeToken, createStepsFetch, StepsApiError } from '../src/lib/steps-api';

const TOKEN = 'A'.repeat(43);
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

describe('stepsFetch', () => {
  it('sends the StepToken header and no cookies when the native bridge supplies a token', async () => {
    const fetch = vi.fn(async () => ok({ ok: true }));
    const stepsFetch = createStepsFetch({ stepToken: () => TOKEN, sessionToken: () => 'session-jwt', fetch: fetch as any });
    await stepsFetch('/api/steps/summary');
    const [path, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe('/api/steps/summary');
    expect(init.headers).toEqual({ Authorization: `StepToken ${TOKEN}` });
    expect(init.credentials).toBe('omit');
  });

  it('falls back to the normal Aerie session without a bridge token', async () => {
    const fetch = vi.fn(async () => ok([]));
    await createStepsFetch({ stepToken: () => null, sessionToken: () => null, fetch: fetch as any })('/api/steps/device-tokens');
    expect((fetch.mock.calls[0] as any)[1]).toMatchObject({ method: 'GET', headers: {}, credentials: 'same-origin' });
    await createStepsFetch({ stepToken: () => null, sessionToken: () => 'session-jwt', fetch: fetch as any })('/api/steps/device-tokens/st_1', { method: 'DELETE' });
    expect((fetch.mock.calls[1] as any)[1]).toMatchObject({ method: 'DELETE', headers: { Authorization: 'Bearer session-jwt' }, credentials: 'same-origin' });
  });

  it('never carries the token outside /api/steps', async () => {
    const fetch = vi.fn(async () => ok({}));
    const stepsFetch = createStepsFetch({ stepToken: () => TOKEN, sessionToken: () => null, fetch: fetch as any });
    await expect(stepsFetch('/api/files/list')).rejects.toBeInstanceOf(StepsApiError);
    await expect(stepsFetch('https://evil.example/api/steps/summary')).rejects.toBeInstanceOf(StepsApiError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('serialises JSON bodies and surfaces the server error code and status', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_step_token' }), { status: 401 }));
    const stepsFetch = createStepsFetch({ stepToken: () => TOKEN, sessionToken: () => null, fetch: fetch as any });
    const failure = await stepsFetch('/api/steps/days', { method: 'PUT', body: { days: [] } }).catch(error => error);
    expect(failure).toBeInstanceOf(StepsApiError);
    expect(failure).toMatchObject({ status: 401, message: 'invalid_step_token' });
    const init = (fetch.mock.calls[0] as any)[1];
    expect(init.body).toBe('{"days":[]}');
    expect(init.headers['Content-Type']).toBe('application/json');
  });
});

describe('native bridge helpers', () => {
  it('accepts only a well-formed bridge token and survives a broken bridge', () => {
    expect(bridgeToken({ token: () => TOKEN })).toBe(TOKEN);
    expect(bridgeToken({ token: () => '' })).toBeNull();
    expect(bridgeToken({ token: () => 'has spaces and <script>' })).toBeNull();
    expect(bridgeToken({ token: () => { throw new Error('detached'); } })).toBeNull();
    expect(bridgeToken({})).toBeNull();
    expect(bridgeToken(null)).toBeNull();
  });

  it('adds ?st= to avatar URLs only in token mode and only for StepRace avatars', () => {
    expect(avatarSrc('/api/steps/avatar/7?v=3', TOKEN)).toBe(`/api/steps/avatar/7?v=3&st=${TOKEN}`);
    expect(avatarSrc('/api/steps/avatar/7', TOKEN)).toBe(`/api/steps/avatar/7?st=${TOKEN}`);
    expect(avatarSrc('/api/steps/avatar/7?v=3', null)).toBe('/api/steps/avatar/7?v=3');
    expect(avatarSrc('/api/settings/avatar/7?v=3', TOKEN)).toBe('/api/settings/avatar/7?v=3');
    expect(avatarSrc(null, TOKEN)).toBeNull();
  });

  it('normalises the bridge status JSON', () => {
    const status = JSON.stringify({ permission: 'granted', lastSyncAt: 1_790_000_000_000, lastError: null, syncing: true, appVersion: '1.0.0' });
    expect(bridgeStatus({ status: () => status })).toEqual({ permission: 'granted', lastSyncAt: 1_790_000_000_000, lastError: null, syncing: true, appVersion: '1.0.0', sources: [], stepsSource: null });
    expect(bridgeStatus({ status: () => '{"permission":"weird","lastSyncAt":"x"}' })).toMatchObject({ permission: 'denied', lastSyncAt: null, syncing: false });
    expect(bridgeStatus({ status: () => 'not json' })).toBeNull();
    // app 1.2.0+ also reports which apps write steps; only the biggest is counted
    const withSources = JSON.stringify({ permission: 'granted', syncing: false, appVersion: '1.2.0', stepsSource: 'com.sec.android.app.shealth',
      sources: [{ package: 'com.sec.android.app.shealth', label: 'Samsung Health', todaySteps: 7200.4 }, { package: 'com.nothing.health', label: 'CMF Watch', todaySteps: -5 }, { package: '', label: 'junk' }] });
    expect(bridgeStatus({ status: () => withSources })).toMatchObject({
      stepsSource: 'com.sec.android.app.shealth',
      sources: [{ package: 'com.sec.android.app.shealth', label: 'Samsung Health', todaySteps: 7200 }, { package: 'com.nothing.health', label: 'CMF Watch', todaySteps: 0 }],
    });
    expect(bridgeStatus(null)).toBeNull();
  });
});

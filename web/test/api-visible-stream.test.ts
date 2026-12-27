import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function memoryStorage(): Storage {
  const entries = new Map<string, string>();
  return {
    get length() { return entries.size; },
    clear: () => entries.clear(),
    getItem: key => entries.get(key) ?? null,
    key: index => Array.from(entries.keys())[index] ?? null,
    removeItem: key => { entries.delete(key); },
    setItem: (key, value) => { entries.set(key, String(value)); },
  };
}

class FakeEventSource {
  static opened: FakeEventSource[] = [];
  onmessage: ((message: { data: string }) => void) | null = null;
  closed = false;
  named = new Map<string, (message: { data: string }) => void>();
  constructor(public url: string) { FakeEventSource.opened.push(this); }
  addEventListener(name: string, listener: (message: { data: string }) => void) { this.named.set(name, listener); }
  push(event: string, data: unknown) { this.named.get(event)?.({ data: JSON.stringify(data) }); }
  close() { this.closed = true; }
}

describe('live streams only hold a connection while the tab is visible', () => {
  let doc: EventTarget & { visibilityState: string };
  const setVisibility = (state: 'visible' | 'hidden') => {
    doc.visibilityState = state;
    doc.dispatchEvent(new Event('visibilitychange'));
  };

  beforeEach(() => {
    vi.resetModules();
    FakeEventSource.opened = [];
    const storage = memoryStorage();
    const target = new EventTarget() as any;
    target.localStorage = storage;
    doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('window', target);
    vi.stubGlobal('document', doc);
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('location', { pathname: '/', href: '/', origin: 'https://aerie.test' });
    vi.stubGlobal('navigator', { userAgent: 'Test browser', platform: 'Test browser' });
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.doMock('../src/lib/native-device', () => ({ refreshNativeAccess: vi.fn() }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('../src/lib/native-device');
  });

  it('closes the notification stream when hidden and reopens with a catch-up when visible', async () => {
    const { api, setApiAccountScope } = await import('../src/lib/api');
    setApiAccountScope(7);
    const onEvent = vi.fn();
    const onResume = vi.fn();
    const unsubscribe = api.notifications.subscribe(onEvent, onResume);
    expect(FakeEventSource.opened.map(source => source.url)).toEqual(['/api/events/stream']);

    FakeEventSource.opened[0].push('notification', { type: 'hello' });
    FakeEventSource.opened[0].push('notification', { type: 'notification', title: 'Done' });
    FakeEventSource.opened[0].push('device-fabric', { type: 'notification', title: 'Wrong channel' });
    expect(onEvent).toHaveBeenCalledOnce();

    setVisibility('hidden');
    expect(FakeEventSource.opened[0].closed).toBe(true);
    expect(onResume).not.toHaveBeenCalled();

    setVisibility('visible');
    expect(FakeEventSource.opened).toHaveLength(2);
    expect(onResume).toHaveBeenCalledOnce();

    // A repeated "visible" event must not stack a second connection.
    setVisibility('visible');
    expect(FakeEventSource.opened).toHaveLength(2);

    unsubscribe();
    expect(FakeEventSource.opened[1].closed).toBe(true);
    setVisibility('hidden');
    setVisibility('visible');
    expect(FakeEventSource.opened).toHaveLength(2);
  });

  it('does not connect from a tab that starts hidden, and stops for good on account change', async () => {
    const { api, invalidateApiAccountScope, setApiAccountScope } = await import('../src/lib/api');
    setApiAccountScope(7);
    doc.visibilityState = 'hidden';
    api.deviceFabric.subscribe(vi.fn());
    expect(FakeEventSource.opened).toHaveLength(0);

    setVisibility('visible');
    expect(FakeEventSource.opened.map(source => source.url)).toEqual(['/api/events/stream']);

    invalidateApiAccountScope();
    expect(FakeEventSource.opened[0].closed).toBe(true);
    setVisibility('hidden');
    setVisibility('visible');
    expect(FakeEventSource.opened).toHaveLength(1);
  });

  it('shares ONE stream between notifications and device-fabric and routes events by name', async () => {
    const { api, setApiAccountScope } = await import('../src/lib/api');
    setApiAccountScope(7);
    const onNotification = vi.fn();
    const onFabric = vi.fn();
    const stopNotifications = api.notifications.subscribe(onNotification);
    const stopFabric = api.deviceFabric.subscribe(onFabric);
    expect(FakeEventSource.opened.map(source => source.url)).toEqual(['/api/events/stream']);

    const stream = FakeEventSource.opened[0];
    stream.push('notification', { type: 'notification', title: 'Done' });
    stream.push('device-fabric', { type: 'message', message: { kind: 'handoff' } });
    expect(onNotification).toHaveBeenCalledExactlyOnceWith({ type: 'notification', title: 'Done' });
    expect(onFabric).toHaveBeenCalledExactlyOnceWith({ type: 'message', message: { kind: 'handoff' } });

    // The connection lives until the LAST consumer leaves.
    stopNotifications();
    expect(stream.closed).toBe(false);
    stream.push('notification', { type: 'notification', title: 'Late' });
    expect(onNotification).toHaveBeenCalledOnce();
    stopFabric();
    expect(stream.closed).toBe(true);

    api.deviceFabric.subscribe(onFabric);
    expect(FakeEventSource.opened).toHaveLength(2);
  });

  it('a consumer that throws does not starve the other, and a new account gets a fresh stream', async () => {
    const { api, invalidateApiAccountScope, setApiAccountScope } = await import('../src/lib/api');
    setApiAccountScope(7);
    const onFabric = vi.fn();
    api.deviceFabric.subscribe(() => { throw new Error('boom'); });
    api.deviceFabric.subscribe(onFabric);
    FakeEventSource.opened[0].push('device-fabric', { type: 'ready' });
    expect(onFabric).toHaveBeenCalledOnce();

    invalidateApiAccountScope();
    expect(FakeEventSource.opened[0].closed).toBe(true);
    setApiAccountScope(8);
    const next = vi.fn();
    api.notifications.subscribe(next);
    expect(FakeEventSource.opened).toHaveLength(2);
    FakeEventSource.opened[1].push('device-fabric', { type: 'ready' });
    FakeEventSource.opened[1].push('notification', { type: 'notification', title: 'Hi' });
    expect(onFabric).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledOnce();
  });
});

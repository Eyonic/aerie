import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAssistantChat, saveAssistantChat } from '../src/lib/assistant-chat';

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

describe('assistant conversation persistence', () => {
  beforeEach(() => { vi.stubGlobal('sessionStorage', memoryStorage()); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('restores the conversation per account and clears it on a new chat', () => {
    saveAssistantChat(7, [
      { role: 'user', content: 'largest files?' },
      { role: 'assistant', content: 'Here they are', activities: [{ name: 'largest_files', done: false }] },
    ]);
    expect(loadAssistantChat(8)).toEqual([]);
    expect(loadAssistantChat(null)).toEqual([]);
    // A tool step can never still be running after a reload.
    expect(loadAssistantChat(7)).toEqual([
      { role: 'user', content: 'largest files?' },
      { role: 'assistant', content: 'Here they are', activities: [{ name: 'largest_files', done: true }] },
    ]);
    saveAssistantChat(7, []);
    expect(loadAssistantChat(7)).toEqual([]);
    expect(sessionStorage.length).toBe(0);
  });

  it('stays bounded: drops tool payloads first, then the oldest turns', () => {
    const big = 'x'.repeat(30_000);
    const messages = Array.from({ length: 20 }, (_, index) => ({
      role: index % 2 ? 'assistant' as const : 'user' as const, content: `${index}:${big}`, activities: [{ name: 'search_files', result: big, done: true }],
    }));
    saveAssistantChat(7, messages);
    const restored = loadAssistantChat(7);
    expect(restored.length).toBeGreaterThan(0);
    expect(restored.length).toBeLessThan(20);
    expect(restored.at(-1)?.content.startsWith('19:')).toBe(true);
    expect(restored.every(message => message.activities === undefined)).toBe(true);
    expect(JSON.stringify(restored).length).toBeLessThanOrEqual(200_000);
  });

  it('ignores corrupt or foreign stored data', () => {
    sessionStorage.setItem('aerie.assistant.chat.v1:user-7', '{not json');
    expect(loadAssistantChat(7)).toEqual([]);
    sessionStorage.setItem('aerie.assistant.chat.v1:user-7', JSON.stringify([{ role: 'system', content: 'x' }, { role: 'user', content: 5 }, { role: 'user', content: 'ok' }]));
    expect(loadAssistantChat(7)).toEqual([{ role: 'user', content: 'ok' }]);
  });
});

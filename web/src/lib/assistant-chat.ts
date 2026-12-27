// Keeps the current Assistant conversation across in-app navigation and reloads.
// sessionStorage on purpose: the chat is per tab and must not outlive it, and
// the key is per account so a different user in the same tab never sees it.
export type StoredChatMsg = { role: 'user' | 'assistant'; content: string; error?: boolean; activities?: any[] };

const MAX_MESSAGES = 60;
const MAX_BYTES = 200_000;
const key = (userId: number) => `aerie.assistant.chat.v1:user-${userId}`;

function storage(): Storage | null {
  try { return typeof sessionStorage === 'undefined' ? null : sessionStorage; } catch { return null; }
}

export function loadAssistantChat(userId?: number | null): StoredChatMsg[] {
  if (!userId) return [];
  try {
    const parsed = JSON.parse(storage()?.getItem(key(userId)) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map(m => ({
        role: m.role, content: m.content, ...(m.error ? { error: true } : {}),
        // A run cannot resume after a reload, so a restored tool step is never "running".
        ...(Array.isArray(m.activities) ? { activities: m.activities.map((a: any) => ({ ...a, done: true })) } : {}),
      }))
      // An answer that never started (the page closed first) is nothing to show.
      .filter(m => m.role === 'user' || m.content.trim() || m.activities?.length);
  } catch { return []; }
}

export function saveAssistantChat(userId: number | null | undefined, messages: StoredChatMsg[]): void {
  if (!userId) return;
  const store = storage();
  if (!store) return;
  try {
    if (!messages.length) return store.removeItem(key(userId));
    let kept = messages.slice(-MAX_MESSAGES);
    let json = JSON.stringify(kept);
    // Tool results can be large: drop them first, then the oldest turns.
    if (json.length > MAX_BYTES) {
      kept = kept.map(({ activities, ...rest }) => rest);
      json = JSON.stringify(kept);
    }
    while (json.length > MAX_BYTES && kept.length > 2) {
      kept = kept.slice(2);
      json = JSON.stringify(kept);
    }
    if (json.length > MAX_BYTES) return store.removeItem(key(userId));
    store.setItem(key(userId), json);
  } catch { /* quota or disabled storage: the chat just is not restored */ }
}

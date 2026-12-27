import { currentLocale } from './i18n';

export function formatBytes(bytes: number, decimals = 1): string {
  if (!bytes || bytes < 0) return '0 B';
  const k = 1024, sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(decimals))} ${sizes[i]}`;
}

// SQLite's datetime('now') yields UTC as "YYYY-MM-DD HH:MM:SS" with NO zone
// marker, which the browser would parse as LOCAL time (off by the UTC offset).
// Normalize exactly that shape to explicit ISO-8601 UTC; anything else (ISO
// strings, date-only values) passes through untouched.
export function parseUtcTs(ts: string | null | undefined): string {
  if (!ts) return '';
  const value = ts.trim();
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value) ? value.replace(' ', 'T') + 'Z' : ts;
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(parseUtcTs(iso));
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(currentLocale(), { year: 'numeric', month: 'short', day: 'numeric' });
}

export function formatRelative(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(parseUtcTs(iso)).getTime();
  if (isNaN(d)) return '—';
  const diff = Date.now() - d;
  const s = Math.round(diff / 1000);
  if (s < 60) return 'just now';
  const m = Math.round(s / 60); if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60); if (h < 24) return `${h}h ago`;
  const days = Math.round(h / 24); if (days < 7) return `${days}d ago`;
  return formatDate(iso);
}

// Server error codes for account actions → text a person can act on.
const ACCOUNT_ERRORS: Record<string, string> = {
  wrong_password: 'Your current password is incorrect.',
  password_required: 'Enter your password.',
  password_too_short: 'Passwords must be at least 12 characters long.',
  password_too_long: 'That password is too long.',
  password_invalid: 'A password cannot consist of spaces only.',
  password_unchanged: 'The new password must differ from the current one.',
  username_taken: 'That username is already in use.',
  username_length: 'Usernames must be 3–64 characters long.',
  username_invalid: 'Usernames may use letters, digits, dots, dashes and underscores, and must start with a letter or digit.',
  email_invalid: 'That email address is not valid.',
  display_name_required: 'A display name is required.',
  storage_quota_invalid: 'The storage quota must be greater than zero. Leave it blank for unlimited.',
  cannot_demote_self: 'You cannot remove your own administrator role.',
  last_admin_required: 'At least one active administrator is required.',
  ai_mode_not_permitted: 'Your administrator does not allow that AI mode for this account.',
  code_required: 'Enter a current authenticator or recovery code.',
  invalid_code: 'That code is incorrect or was already used. Wait for a new code and try again.',
  two_factor_not_enabled: 'Two-factor authentication is not enabled for this account.',
  cannot_reset_own_2fa: 'Manage your own two-factor authentication in Settings.',
  avatar_too_large: 'That image is too large (maximum 12 MB).',
  invalid_image: 'That file is not a supported image.',
};
export function accountErrorMessage(code: unknown, fallback = 'Something went wrong. Please try again.'): string {
  const key = String(code || '');
  return ACCOUNT_ERRORS[key] || (key && !/^[a-z0-9_]+$/.test(key) ? key : fallback);
}

export function formatDuration(sec: number | undefined): string {
  if (!sec || sec < 0 || !isFinite(sec)) return '0:00';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  if (h) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function ticksToTime(ticks?: number): string {
  return formatDuration((ticks || 0) / 10_000_000);
}

/** "1 book" / "3 books". `many` defaults to `one` + "s". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString(currentLocale())} ${count === 1 ? one : many}`;
}

export function initials(name: string): string {
  return name.split(/\s+/).map(w => w.match(/[\p{L}\p{N}]/u)?.[0]).filter(Boolean).slice(0, 2).join('').toUpperCase();
}

export function classNames(...c: (string | false | null | undefined)[]): string {
  return c.filter(Boolean).join(' ');
}
export const cx = classNames;

// deterministic color from a string (avatars, tags)
export function colorFor(str: string): string {
  const palette = ['#6366f1', '#ec4899', '#22d3ee', '#f59e0b', '#10b981', '#a855f7', '#ef4444', '#3b82f6'];
  let h = 0; for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) & 0xffff;
  return palette[h % palette.length];
}

export function debounce<T extends (...a: any[]) => void>(fn: T, ms: number): T {
  let t: any;
  return ((...a: any[]) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }) as T;
}

// Copy text to the clipboard with a fallback for insecure (HTTP) contexts, where
// navigator.clipboard is undefined. Returns true on success.
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fall through to legacy path */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'; ta.style.top = '0';
    document.body.appendChild(ta); ta.focus(); ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch { return false; }
}

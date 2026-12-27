// Optional off-app push for admin alerts via ntfy (https://ntfy.sh or a
// self-hosted server). Configured on the Integrations page (NTFY_URL,
// NTFY_TOPIC, optional NTFY_TOKEN). A no-op when unset; never throws unless
// asked to (the Integrations test button).
import { config } from '../config.js';
import { outboundText, validateOutboundUrl } from './outbound-http.js';

export function configured(): boolean {
  return !!config.ntfy.url && /^[A-Za-z0-9_-]{1,64}$/.test(config.ntfy.topic);
}

const PRIORITY: Record<string, string> = { error: '5', warning: '4', success: '2', info: '3' };
const TAGS: Record<string, string> = { error: 'rotating_light', warning: 'warning', success: 'white_check_mark', info: 'information_source' };

/** Header values must be single-line Latin-1; ntfy accepts RFC 2047 for UTF-8 titles. */
export function headerSafe(value: string): string {
  const line = value.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
  return /^[\x20-\x7e]*$/.test(line) ? line : `=?UTF-8?B?${Buffer.from(line, 'utf8').toString('base64')}?=`;
}

export function pushRequest(title: string, body: string, level = 'warning', link?: string): { url: string; init: { method: string; headers: Record<string, string>; body: string } } {
  const base = validateOutboundUrl(config.ntfy.url.replace(/\/+$/, '') + '/' + encodeURIComponent(config.ntfy.topic));
  const headers: Record<string, string> = {
    Title: headerSafe(title),
    Priority: PRIORITY[level] || '3',
    Tags: TAGS[level] || 'information_source',
    'Content-Type': 'text/plain; charset=utf-8',
  };
  if (config.ntfy.token) headers.Authorization = `Bearer ${config.ntfy.token}`;
  const publicUrl = config.publicUrl.replace(/\/+$/, '');
  if (link && publicUrl && link.startsWith('/')) headers.Click = `${publicUrl}${link}`;
  return { url: base.toString(), init: { method: 'POST', headers, body: body.slice(0, 4000) } };
}

export async function push(title: string, body: string, level = 'warning', options: { link?: string; throwOnError?: boolean } = {}): Promise<boolean> {
  if (!configured()) return false;
  try {
    const request = pushRequest(title, body, level, options.link);
    await outboundText(request.url, { ...request.init, timeoutMs: 8_000, maxBytes: 64 * 1024 });
    return true;
  } catch (error: any) {
    if (options.throwOnError) throw error;
    console.warn('[ntfy]', String(error?.code || error?.message || error).slice(0, 120));
    return false;
  }
}

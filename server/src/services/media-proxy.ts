import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import {
  outboundBytes,
  outboundText,
  validateOutboundUrl,
  type OutboundHttpOptions,
  type OutboundHttpResponse,
} from './outbound-http.js';
import { isClientAbort } from '../lib/client-abort.js';

function basePath(url: URL): string {
  const value = url.pathname.replace(/\/+$/, '');
  return value || '/';
}

export function mediaTarget(value: string | URL, configuredBase: string): URL {
  const target = validateOutboundUrl(value);
  const base = validateOutboundUrl(configuredBase);
  const prefix = basePath(base);
  if (target.origin !== base.origin
    || (prefix !== '/' && target.pathname !== prefix && !target.pathname.startsWith(prefix + '/'))) {
    throw Object.assign(new Error('upstream_target_denied'), { status: 502 });
  }
  return target;
}

export async function mediaText(value: string | URL, configuredBase: string,
  options: OutboundHttpOptions = {}): Promise<OutboundHttpResponse<string>> {
  return outboundText(mediaTarget(value, configuredBase), options);
}

export async function mediaBytes(value: string | URL, configuredBase: string,
  options: OutboundHttpOptions = {}): Promise<OutboundHttpResponse<Buffer>> {
  return outboundBytes(mediaTarget(value, configuredBase), options);
}

/** The first request for an embedded subtitle makes Jellyfin read the whole film
 * file, which takes far longer than a normal call for a large remux. Styled ASS
 * tracks can also become tens of megabytes of VTT. */
export const SUBTITLE_FETCH: OutboundHttpOptions = { timeoutMs: 600_000, maxBytes: 64 * 1024 * 1024, requireOk: false };

export interface OpenMediaStream { response: globalThis.Response; controller: AbortController }

/** With a `viewer`, leaving (a seek, a closed tab) also cancels a request that is
 * still waiting for its first byte, instead of holding it open until the timeout for
 * a spot somebody already skipped past. */
export async function openMediaStream(value: string | URL, configuredBase: string,
  headers: Record<string, string> = {}, headerTimeoutMs = 15_000, viewer?: Response): Promise<OpenMediaStream> {
  const target = mediaTarget(value, configuredBase);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(60_000, Math.max(1_000, headerTimeoutMs)));
  const left = () => controller.abort();
  viewer?.once('close', left);
  if (viewer?.destroyed) left();
  try {
    const response = await fetch(target, { headers, redirect: 'error', signal: controller.signal });
    return { response, controller };
  } catch (error) {
    controller.abort();
    throw error;
  } finally { clearTimeout(timer); viewer?.off('close', left); }
}

export function copyMediaHeaders(upstream: globalThis.Response, response: Response): void {
  response.status(upstream.status);
  for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
    const value = upstream.headers.get(header);
    if (value) response.setHeader(header, value);
  }
}

export async function pipeMediaBody(request: Request, response: Response, opened: OpenMediaStream,
  idleTimeoutMs = 60_000): Promise<void> {
  // Left before the first byte arrived (seek, closed tab): there is nobody to send it to.
  if (response.destroyed || response.closed) { opened.controller.abort(); await opened.response.body?.cancel().catch(() => {}); return; }
  if (!opened.response.body) { response.end(); return; }
  const readable = Readable.fromWeb(opened.response.body as any);
  let idle: NodeJS.Timeout;
  const resetIdle = () => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      // Paused: the browser has enough and stopped reading. Only a silent upstream is a fault.
      if (response.writableNeedDrain && !response.destroyed) resetIdle();
      else opened.controller.abort();
    }, idleTimeoutMs);
  };
  const watchdog = new Transform({
    transform(chunk, _encoding, callback) { resetIdle(); callback(null, chunk); },
  });
  const close = () => opened.controller.abort();
  request.once('aborted', close);
  response.once('close', close);
  resetIdle();
  try { await pipeline(readable, watchdog, response); }
  catch (error) {
    // The viewer went away (seek, closed tab): nothing to report.
    if (isClientAbort(error) && (request.destroyed || response.destroyed || !response.writable)) return;
    throw error;
  } finally {
    clearTimeout(idle!);
    request.off('aborted', close);
    response.off('close', close);
    opened.controller.abort();
  }
}

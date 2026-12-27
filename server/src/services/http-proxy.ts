// Minimal HTTPS-through-HTTP-proxy GET (CONNECT tunnel + TLS), for the few
// integrations that may need a detour — e.g. AudioBook Bay through the VPN
// container's Privoxy when the home connection cannot reach it. Node's global
// fetch has no proxy support without an extra dependency, and http.request
// never writes on a socket handed over already connected, so the request is a
// plain HTTP/1.1 "Connection: close" exchange read to the end of the stream.
import http from 'node:http';
import tls from 'node:tls';
import { OutboundHttpError, validateOutboundUrl } from './outbound-http.js';

const HEADER_SAFE = /^[^\r\n]*$/;

/** Splits a raw HTTP/1.1 response (read until close) into status and body. */
export function parseRawResponse(raw: Buffer): { status: number; headers: Record<string, string>; body: Buffer } {
  const split = raw.indexOf('\r\n\r\n');
  if (split < 0) throw new OutboundHttpError('network_error');
  const head = raw.subarray(0, split).toString('latin1').split('\r\n');
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head[0] || '')?.[1]);
  if (!status) throw new OutboundHttpError('network_error');
  const headers: Record<string, string> = {};
  for (const line of head.slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  let body = raw.subarray(split + 4);
  if (/chunked/i.test(headers['transfer-encoding'] || '')) {
    const parts: Buffer[] = [];
    let at = 0;
    while (at < body.length) {
      const eol = body.indexOf('\r\n', at);
      if (eol < 0) break;
      const size = parseInt(body.subarray(at, eol).toString('latin1').split(';')[0], 16);
      if (!Number.isFinite(size) || size <= 0) break;
      parts.push(body.subarray(eol + 2, eol + 2 + size));
      at = eol + 2 + size + 2;
    }
    body = Buffer.concat(parts);
  }
  return { status, headers, body };
}

export async function proxiedText(target: string, proxy: string, opts: {
  headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number;
} = {}): Promise<{ status: number; body: string }> {
  const url = validateOutboundUrl(target);
  const via = validateOutboundUrl(proxy);
  if (url.protocol !== 'https:' || via.protocol !== 'http:') throw new OutboundHttpError('unsupported_protocol');
  const headers = { ...opts.headers, Host: url.host, 'Accept-Encoding': 'identity', Connection: 'close' };
  if (Object.entries(headers).some(([k, v]) => !HEADER_SAFE.test(k) || !HEADER_SAFE.test(String(v)))) throw new OutboundHttpError('invalid_options');
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const maxBytes = opts.maxBytes ?? 8 * 1024 * 1024;
  const host = url.hostname;
  const port = Number(url.port || 443);

  return new Promise((resolve, reject) => {
    let settled = false;
    let secure: tls.TLSSocket | undefined;
    const timer = setTimeout(() => fail(new OutboundHttpError('timeout')), timeoutMs);
    const finish = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); secure?.destroy(); connect.destroy(); fn(); };
    const fail = (e: unknown) => finish(() => reject(e instanceof OutboundHttpError ? e : new OutboundHttpError('network_error')));

    const connect = http.request({
      host: via.hostname, port: Number(via.port || 80), method: 'CONNECT', path: `${host}:${port}`,
      headers: { Host: `${host}:${port}` },
    });
    connect.on('error', fail);
    connect.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return fail(new OutboundHttpError('network_error')); }
      secure = tls.connect({ socket, servername: host, ALPNProtocols: ['http/1.1'] }, () => {
        const lines = [`GET ${url.pathname}${url.search} HTTP/1.1`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
        secure!.write(`${lines.join('\r\n')}\r\n\r\n`);
      });
      const chunks: Buffer[] = [];
      let size = 0;
      secure.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes + 64 * 1024) return fail(new OutboundHttpError('response_too_large'));
        chunks.push(chunk);
      });
      secure.on('end', () => {
        try {
          const res = parseRawResponse(Buffer.concat(chunks));
          // Like outbound-http: redirects are refused, not followed.
          if (res.status >= 300 && res.status < 400) return fail(new OutboundHttpError('redirect_rejected'));
          if (res.body.length > maxBytes) return fail(new OutboundHttpError('response_too_large'));
          finish(() => resolve({ status: res.status, body: res.body.toString('utf8') }));
        } catch (e) { fail(e); }
      });
      secure.on('error', fail);
    });
    connect.end();
  });
}

import type { Server } from 'node:http';

type DrainableServer = Pick<Server, 'close'> & Partial<Pick<Server, 'closeIdleConnections'>>;
type StreamCloser = () => number;
type TunableServer = Pick<Server, 'requestTimeout' | 'keepAliveTimeout' | 'timeout' | 'on'>;

export interface HttpDrain {
  closedStreams: number;
  drained: Promise<void>;
}

/**
 * Node cuts off any request whose body takes longer than 5 minutes (408), which
 * a large upload over a phone connection easily does. Headers keep their own
 * 60-second limit. An upload that stops moving (phone lost its connection) is
 * still dropped after 5 minutes, so its temp file and reserved space are freed.
 */
export function tuneHttpServer(server: TunableServer, stalledUploadMs = 5 * 60_000): void {
  server.requestTimeout = 6 * 60 * 60_000;
  server.on('request', (request, response) => {
    const hasBody = request.headers['transfer-encoding'] !== undefined || Number(request.headers['content-length']) > 0;
    if (!hasBody) return;
    // Only while the body is coming in: a slow answer may stay silent for long.
    request.socket.setTimeout(stalledUploadMs);
    // An answer that was sent before the body ended already set its own idle limit.
    request.once('end', () => { if (!response.writableEnded) request.socket.setTimeout(server.timeout); });
  });
  // Longer than the usual pause between two taps, so a page does not have to
  // open new connections each time (default 5 s).
  server.keepAliveTimeout = 65_000;
}

/**
 * Stop accepting connections before ending SSE responses, then explicitly
 * reap the keep-alive sockets that became idle when those responses ended.
 */
export function beginHttpDrain(
  server: DrainableServer,
  streamClosers: readonly StreamCloser[],
  onCloseError: (error: Error) => void = () => {},
): HttpDrain {
  let resolveDrain!: () => void;
  const drained = new Promise<void>(resolve => { resolveDrain = resolve; });
  let reaper: NodeJS.Timeout | undefined;

  // This must remain first: EventSource clients may reconnect as soon as their
  // response ends, so close the listener before ending any live streams.
  server.close(error => {
    clearInterval(reaper);
    if (error) onCloseError(error);
    resolveDrain();
  });

  let closedStreams = 0;
  for (const closeStreams of streamClosers) closedStreams += closeStreams();

  // server.close() only saw the SSE sockets while they were active. res.end()
  // turns them into idle keep-alive sockets, so reap that new idle generation.
  // A response still running now becomes idle later: keep reaping until closed.
  if (typeof server.closeIdleConnections === 'function') {
    server.closeIdleConnections();
    reaper = setInterval(() => server.closeIdleConnections!(), 250);
    reaper.unref();
  }

  return { closedStreams, drained };
}

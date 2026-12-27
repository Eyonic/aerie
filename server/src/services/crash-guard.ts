// A client that hangs up mid-download can surface as an 'error' event on a
// stream nobody listens to, which Node turns into a process crash. Those are
// harmless; everything else keeps crash-and-restart semantics so a process in
// an unknown state never lingers.
const BENIGN_STREAM_ABORT = new Set(['ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_DESTROYED', 'ECONNRESET', 'EPIPE']);

export function isBenignStreamAbort(error: unknown): boolean {
  return BENIGN_STREAM_ABORT.has(String((error as { code?: unknown } | null)?.code));
}

export function installCrashGuard(
  target: Pick<NodeJS.Process, 'on'> = process,
  exit: (code: number) => void = code => process.exit(code),
  log: (...args: unknown[]) => void = console.error,
) {
  const handle = (kind: string) => (error: unknown) => {
    if (isBenignStreamAbort(error)) { log(`[${kind}] ignored stream abort`, error); return; }
    log(`[${kind}] fatal`, error);
    exit(1);
  };
  target.on('uncaughtException', handle('uncaughtException'));
  target.on('unhandledRejection', handle('unhandledRejection'));
}

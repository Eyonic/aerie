// About a minute in all: a server update takes 40 seconds.
const WAITS = [1500, 3000, 5000, 8000, 12_000, 15_000, 15_000];
const GIVE_UP_AFTER = 60_000;

/** Load something, and keep trying while the server is away (an update, lost wifi).
 * An answer that will not change, such as "not found", fails at once. */
export async function loadWithRetry<T>(load: () => Promise<T>, wanted: () => boolean, waits = WAITS): Promise<T> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    try { return await load(); }
    catch (error: any) {
      const status = Number(error?.status) || 0;
      const refused = status >= 400 && status < 500 && status !== 408 && status !== 429;
      if (refused || error?.name === 'AbortError' || attempt >= waits.length || !wanted()
        || Date.now() - started >= GIVE_UP_AFTER) throw error; // a hanging request takes 30 seconds by itself
      await new Promise(resolve => setTimeout(resolve, waits[attempt]));
      if (!wanted()) throw error;
    }
  }
}

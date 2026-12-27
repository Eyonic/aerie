package org.aerie.app;

import java.util.Locale;

/**
 * Pure (Android-free, unit-tested) presentation logic for the "Now playing"
 * home-screen widget: playback state in, what the RemoteViews should show out.
 */
final class WidgetModel {
    private WidgetModel() { }

    /** Minimum gap between progress-only widget pushes while playing. The web
     *  player reports position every ~5 s; we forward at most every 10 s. */
    static final long PROGRESS_INTERVAL_MS = 10_000;

    static final String KIND_MUSIC = "music";
    static final String KIND_AUDIOBOOK = "audiobook";
    static final String KIND_PODCAST = "podcast";

    /** Raw playback state, either live from MediaService or the persisted last item. */
    static final class State {
        String title = "";
        String subtitle = "";
        String kind = KIND_MUSIC;
        String artUrl = "";
        boolean playing;
        boolean hasQueue;
        long positionMs;
        long durationMs;
        /** True only while the WebView player session is alive and controllable. */
        boolean live;
    }

    enum Mode {
        /** Nothing was ever played (or the user signed out): "Open Aerie". */
        EMPTY,
        /** No live session: show the last played item; play relaunches + resumes. */
        LAST,
        /** A live, controllable session. */
        LIVE
    }

    /** What the widget renders. */
    static final class View {
        Mode mode;
        String title;
        String subtitle;
        boolean playing;
        /** Audiobooks/podcasts: back-15 / forward-30 instead of previous/next. */
        boolean skipButtons;
        /** Whether the transport buttons (prev/next or skip) are shown at all. */
        boolean showTransport;
        boolean prevEnabled;
        boolean nextEnabled;
        boolean showProgress;
        /** 0..PROGRESS_MAX */
        int progress;
        String elapsedText;
        String totalText;
        String playDescription;
    }

    static final int PROGRESS_MAX = 1000;

    /** Normalises the reported kind. Older web builds don't report one; their
     *  subtitle falls back to the literal "Audiobook"/"Podcast" for those. */
    static String normalizeKind(String kind, String subtitle) {
        String k = kind == null ? "" : kind.trim().toLowerCase(Locale.ROOT);
        if (KIND_AUDIOBOOK.equals(k) || KIND_PODCAST.equals(k) || KIND_MUSIC.equals(k)) return k;
        if ("Audiobook".equals(subtitle)) return KIND_AUDIOBOOK;
        if ("Podcast".equals(subtitle)) return KIND_PODCAST;
        return KIND_MUSIC;
    }

    /** Same rule as the web player and its MediaSession handlers: long-form
     *  audio gets 15 s back / 30 s forward, music gets track skipping. */
    static boolean usesSkipButtons(String kind) {
        return KIND_AUDIOBOOK.equals(kind) || KIND_PODCAST.equals(kind);
    }

    /** "m:ss" below an hour, "h:mm:ss" from an hour. Negative/unknown → "0:00". */
    static String formatTime(long ms) {
        long total = Math.max(0, ms) / 1000;
        long h = total / 3600, m = (total % 3600) / 60, s = total % 60;
        if (h > 0) return String.format(Locale.ROOT, "%d:%02d:%02d", h, m, s);
        return String.format(Locale.ROOT, "%d:%02d", m, s);
    }

    /** Compact remaining-time label for long-form audio: "2h 5m left", "12m left", "<1m left". */
    static String remainingText(long positionMs, long durationMs) {
        long left = Math.max(0, durationMs - Math.max(0, positionMs)) / 1000;
        long h = left / 3600, m = (left % 3600) / 60;
        if (h > 0) return h + "h " + m + "m left";
        if (m > 0) return m + "m left";
        return "<1m left";
    }

    static int progressPermille(long positionMs, long durationMs) {
        if (durationMs <= 0) return 0;
        double f = (double) Math.max(0, positionMs) / (double) durationMs;
        if (f >= 1d) return PROGRESS_MAX;
        return (int) Math.round(f * PROGRESS_MAX);
    }

    static View present(State s) {
        View v = new View();
        if (s == null || s.title == null || s.title.trim().isEmpty()) {
            v.mode = Mode.EMPTY;
            v.title = "Open Aerie";
            v.subtitle = "Music and audiobooks";
            v.playing = false;
            v.showTransport = false;
            v.showProgress = false;
            v.elapsedText = "";
            v.totalText = "";
            v.playDescription = "Open Aerie";
            return v;
        }
        String kind = normalizeKind(s.kind, s.subtitle);
        v.mode = s.live ? Mode.LIVE : Mode.LAST;
        v.title = s.title.trim();
        v.subtitle = s.subtitle == null ? "" : s.subtitle.trim();
        v.playing = s.live && s.playing;
        v.skipButtons = usesSkipButtons(kind);
        v.showTransport = true;
        // Without a live session there is nothing to skip within: only Play
        // (relaunch + resume) is actionable; the rest is shown dimmed.
        v.prevEnabled = s.live && (v.skipButtons || s.hasQueue);
        v.nextEnabled = s.live && (v.skipButtons || s.hasQueue);
        long pos = Math.max(0, s.positionMs);
        long dur = Math.max(0, s.durationMs);
        if (dur > 0 && pos > dur) pos = dur;
        v.showProgress = dur > 0;
        v.progress = progressPermille(pos, dur);
        v.elapsedText = v.showProgress ? formatTime(pos) : "";
        v.totalText = !v.showProgress ? ""
                : v.skipButtons ? remainingText(pos, dur) : formatTime(dur);
        v.playDescription = v.mode == Mode.LAST ? "Resume " + v.title : v.playing ? "Pause" : "Play";
        return v;
    }

    /** Everything except progress — a change here forces an immediate push. */
    static String structuralKey(View v, String artToken) {
        return v.mode + "\u0001" + v.title + "\u0001" + v.subtitle + "\u0001" + v.playing
                + "\u0001" + v.skipButtons + "\u0001" + v.showTransport + "\u0001" + v.prevEnabled
                + "\u0001" + v.nextEnabled + "\u0001" + v.showProgress + "\u0001" + (artToken == null ? "" : artToken);
    }

    enum Push { NONE, FULL }

    /** Throttle: push at once on any structural change; otherwise refresh the
     *  progress at most every PROGRESS_INTERVAL_MS, and only while playing — a
     *  paused or idle widget never updates on a timer. */
    static Push decide(String previousKey, String key, boolean playing, long sinceLastPushMs) {
        if (previousKey == null || !previousKey.equals(key)) return Push.FULL;
        if (playing && sinceLastPushMs >= PROGRESS_INTERVAL_MS) return Push.FULL;
        return Push.NONE;
    }

    /** Target for a relative seek, clamped to [0, duration] (duration ≤ 0 = unknown). */
    static long seekTarget(long positionMs, long durationMs, long deltaMs) {
        long t = Math.max(0, positionMs + deltaMs);
        if (durationMs > 0) t = Math.min(t, durationMs);
        return t;
    }
}

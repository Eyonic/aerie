package org.aerie.steprace;

import android.content.Context;
import android.os.Build;
import android.os.SystemClock;

import org.json.JSONArray;
import org.json.JSONObject;

import java.time.LocalDate;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Read Health Connect → PUT /api/steps/days → remember lastSyncAt/lastError,
 * then cache rank/goal/streak for the home-screen widget and repaint it.
 * One sync at a time, process-wide.
 */
final class StepSync {
    /** App start / resume: throttled to once per minute. */
    static final int REASON_FOREGROUND = 0;
    /** Bridge syncNow() or a fresh permission grant: never throttled. */
    static final int REASON_MANUAL = 1;
    /** Periodic JobScheduler run: silent when background reads are not allowed. */
    static final int REASON_BACKGROUND = 2;

    interface Listener {
        /** Called on a background thread after every finished sync attempt. */
        void onSyncFinished();
    }

    private static final long FOREGROUND_THROTTLE_MS = 60_000L;
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor();
    private static final AtomicBoolean RUNNING = new AtomicBoolean(false);
    private static final AtomicBoolean RERUN = new AtomicBoolean(false);
    private static volatile long lastAttemptAt = 0L;
    private static volatile String recentBase;
    private static volatile long recentBaseAt;
    private static volatile Listener listener;

    private StepSync() { }

    static boolean isSyncing() {
        return RUNNING.get();
    }

    static void setListener(Listener l) {
        listener = l;
    }

    static void clearListener(Listener l) {
        if (listener == l) listener = null;
    }

    /**
     * Start a sync unless one is running (or, for REASON_FOREGROUND, one was
     * attempted within the last minute). {@code onDone} always runs exactly
     * once, on a background thread or inline when nothing was started.
     */
    static void request(Context context, final int reason, final Runnable onDone) {
        final Context app = context.getApplicationContext();
        long now = SystemClock.elapsedRealtime();
        if (reason == REASON_FOREGROUND && lastAttemptAt != 0L
                && now - lastAttemptAt < FOREGROUND_THROTTLE_MS) {
            if (onDone != null) onDone.run();
            return;
        }
        if (!RUNNING.compareAndSet(false, true)) {
            // A manual request during a running sync re-reads once it finishes,
            // so a just-granted permission is never lost.
            if (reason == REASON_MANUAL) RERUN.set(true);
            if (onDone != null) onDone.run();
            return;
        }
        lastAttemptAt = now;
        EXECUTOR.execute(new Runnable() {
            @Override public void run() {
                try {
                    boolean background = reason == REASON_BACKGROUND;
                    do {
                        try {
                            syncOnce(app, background);
                        } catch (Throwable t) {
                            if (!background) Prefs.setError(app, "Sync failed: " + t.getClass().getSimpleName());
                        }
                        background = false;
                    } while (RERUN.getAndSet(false));
                } finally {
                    RUNNING.set(false);
                    Listener l = listener;
                    if (l != null) {
                        try { l.onSyncFinished(); } catch (Throwable ignored) { }
                    }
                    if (onDone != null) {
                        try { onDone.run(); } catch (Throwable ignored) { }
                    }
                }
            }
        });
    }

    private static void syncOnce(Context app, boolean background) {
        try {
            uploadAndCache(app, background);
        } finally {
            // Whatever happened, the widget shows the newest cached values.
            StepWidgetProvider.refresh(app);
        }
    }

    /** A server address verified during the last minute, or null. */
    static String recentBase() {
        String base = recentBase;
        if (base == null || SystemClock.elapsedRealtime() - recentBaseAt > 60_000L) return null;
        return base;
    }

    private static void uploadAndCache(Context app, boolean background) {
        String token = Prefs.token(app);
        if (token == null) return;
        List<String> bases = Prefs.baseUrls(app);
        if (bases.isEmpty()) return;

        // null = nothing to upload this time (no permission, read failed…).
        String payload = readPayload(app, background);

        String base = ServerProbe.firstHealthy(bases);
        recentBase = base;
        recentBaseAt = SystemClock.elapsedRealtime();
        if (base == null) {
            if (payload != null && !background) Prefs.setError(app, "Could not reach your Aerie server");
            return;
        }

        if (payload != null && !upload(app, base, token, payload, background)) return;
        refreshGameCache(app, base, token, payload == null);
    }

    /** Health Connect → request body, or null when there is nothing to send. */
    private static String readPayload(Context app, boolean background) {
        if (!HealthReader.available(app)) {
            if (!background) Prefs.setError(app, "Health Connect is not available on this device");
            return null;
        }
        // Not granted yet: status() already reports permission:"denied".
        if (!HealthReader.hasReadPermission(app)) return null;
        // Android 15+: without the background permission a closed-app read can
        // only fail, so end quietly. (Android 14 has no such permission; the
        // attempt below simply fails with a security error and is ignored.)
        if (background && Build.VERSION.SDK_INT >= 35 && !HealthReader.hasBackgroundPermission(app)) return null;

        HealthReader.StepTotals totals;
        try {
            totals = HealthReader.readDailyTotals(app, StepMath.WINDOW_DAYS);
        } catch (HealthReader.ReadException e) {
            if (!background) Prefs.setError(app, e.getMessage());
            return null;
        }

        String todayKey = StepMath.dayKey(LocalDate.now());
        LinkedHashMap<String, Long> days = StepMath.selectDays(totals.days, todayKey);
        Prefs.setWidgetSteps(app, todayKey, StepMath.clampSteps(totals.days.get(todayKey)));
        // Diagnostics for the page: which apps write steps, and which one won.
        Prefs.setStepSources(app, totals.sourcesJson, totals.winner);

        // Optional v2 fields. Steps are the only required data: anything that
        // goes wrong here just leaves the field out of the upload.
        Map<String, StepMath.DayExtras> extras = null;
        long[] hours = null;
        try {
            extras = HealthReader.readExtras(app, StepMath.WINDOW_DAYS);
            // Same single source as the day total, so the chart adds up to the tile.
            hours = HealthReader.readTodayHours(app, totals.winner);
        } catch (Throwable ignored) {
            // Upload the steps alone.
        }

        String device = (Build.MANUFACTURER + " " + Build.MODEL).trim();
        return StepMath.buildPayload(days, extras, todayKey, hours, device);
    }

    /** @return false when the sync must stop here (failed, or the token was revoked). */
    private static boolean upload(Context app, String base, String token, String payload, boolean background) {
        Http.Response response;
        try {
            response = Http.request("PUT", base + "/api/steps/days", "StepToken " + token, payload, 8000, 20000);
        } catch (Exception e) {
            if (!background) Prefs.setError(app, "Upload failed: could not reach your Aerie server");
            return false;
        }

        if (response.code >= 200 && response.code < 300) {
            Prefs.setSynced(app, System.currentTimeMillis());
            return true;
        }
        if (response.code == 401) {
            // Token revoked (or account disabled): forget it; the next time the
            // app is opened it returns to the setup screen.
            Prefs.clearToken(app);
            StepSyncJobService.cancel(app);
            return false;
        }
        String detail = "";
        try {
            detail = new JSONObject(response.body).optString("error", "");
        } catch (Exception ignored) {
            // Non-JSON error body.
        }
        Prefs.setError(app, "Server rejected the upload (HTTP " + response.code
                + (detail.isEmpty() ? "" : ": " + detail) + ")");
        return false;
    }

    /**
     * Cache what the home-screen widget shows: today's family rank (from
     * {@code /summary}) and the goal + streak (from {@code /me}). Best-effort;
     * an older server without {@code /me} just keeps the defaults.
     */
    private static void refreshGameCache(Context app, String base, String token, boolean useServerSteps) {
        try {
            Http.Response r = Http.request("GET", base + "/api/steps/summary", "StepToken " + token, null, 8000, 15000);
            if (r.code == 200) {
                JSONObject summary = new JSONObject(r.body);
                JSONArray users = summary.optJSONArray("users");
                if (users != null) {
                    long[] all = new long[users.length()];
                    JSONObject me = null;
                    for (int i = 0; i < users.length(); i++) {
                        JSONObject user = users.optJSONObject(i);
                        all[i] = user == null ? 0L : user.optLong("today", 0L);
                        if (user != null && user.optBoolean("me", false)) me = user;
                    }
                    if (me != null) {
                        String todayKey = StepMath.dayKey(LocalDate.now());
                        long mine = me.optLong("today", 0L);
                        // No local reading (permission missing, background limits):
                        // the server's number is the best we have — if its "today"
                        // is the phone's today.
                        if (useServerSteps && todayKey.equals(summary.optString("today", ""))) {
                            Prefs.setWidgetSteps(app, todayKey, mine);
                        }
                        if (todayKey.equals(Prefs.widgetDay(app))) {
                            Prefs.setWidgetRank(app, StepMath.rankOf(mine, all), all.length);
                        }
                        if (me.has("streak")) Prefs.setWidgetStreak(app, me.optInt("streak", 0));
                    }
                }
            }
        } catch (Exception ignored) {
            // Keep the previous cache.
        }
        try {
            Http.Response r = Http.request("GET", base + "/api/steps/me", "StepToken " + token, null, 8000, 15000);
            if (r.code == 200) {
                JSONObject me = new JSONObject(r.body);
                JSONObject profile = me.optJSONObject("profile");
                if (profile != null) Prefs.setWidgetGoal(app, profile.optLong("dailyGoal", 0L));
                JSONObject streak = me.optJSONObject("streak");
                if (streak != null) Prefs.setWidgetStreak(app, streak.optInt("current", 0));
            }
        } catch (Exception ignored) {
            // Keep the previous cache.
        }
    }
}

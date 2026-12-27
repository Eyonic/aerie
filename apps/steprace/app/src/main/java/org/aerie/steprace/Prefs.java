package org.aerie.steprace;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;

import java.util.ArrayList;
import java.util.List;

/**
 * Private app storage. Credentials-wise it holds ONLY the step token, the
 * server base URLs and the username — never the password or a session.
 */
final class Prefs {
    private static final String FILE = "steprace";
    private static final String KEY_BASES = "baseUrls";
    private static final String KEY_TOKEN = "stepToken";
    private static final String KEY_USER = "username";
    private static final String KEY_LAST_SYNC = "lastSyncAt";
    private static final String KEY_LAST_ERROR = "lastError";
    private static final String KEY_ASKED = "askedPermission";
    // v1.1
    private static final String KEY_ASKED_EXTRAS = "askedExtraHealth";
    private static final String KEY_ASKED_NOTIFY = "askedNotifications";
    private static final String KEY_NOTIFY_SINCE = "lastNotifyMs";
    private static final String KEY_CHAT_UNREAD = "lastChatUnread";
    private static final String KEY_GIFTS = "lastGifts";
    private static final String KEY_NUDGES = "seenNudges";
    private static final String KEY_CAPTURE = "pendingCapture";
    // v1.2: which apps write steps into Health Connect (status() diagnostics).
    private static final String KEY_SOURCES = "stepSources";
    private static final String KEY_SOURCE_WINNER = "stepSourceWinner";
    private static final String KEY_W_DAY = "widgetDay";
    private static final String KEY_W_STEPS = "widgetSteps";
    private static final String KEY_W_GOAL = "widgetGoal";
    private static final String KEY_W_STREAK = "widgetStreak";
    private static final String KEY_W_RANK = "widgetRank";
    private static final String KEY_W_RANK_OF = "widgetRankOf";

    private Prefs() { }

    private static SharedPreferences sp(Context context) {
        return context.getApplicationContext().getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    static void saveLogin(Context context, List<String> bases, String token, String username) {
        JSONArray array = new JSONArray();
        for (String base : bases) array.put(base);
        sp(context).edit()
                .putString(KEY_BASES, array.toString())
                .putString(KEY_TOKEN, token)
                .putString(KEY_USER, username)
                .remove(KEY_LAST_SYNC)
                .remove(KEY_LAST_ERROR)
                .apply();
    }

    static List<String> baseUrls(Context context) {
        List<String> out = new ArrayList<>();
        String raw = sp(context).getString(KEY_BASES, null);
        if (raw == null) return out;
        try {
            JSONArray array = new JSONArray(raw);
            for (int i = 0; i < array.length(); i++) {
                String base = StepMath.normalizeBase(array.optString(i, ""));
                if (base != null && !out.contains(base)) out.add(base);
            }
        } catch (Exception ignored) {
            // Corrupt value: behave as "not configured".
        }
        return out;
    }

    /** The step token, or null when the app is not connected. */
    static String token(Context context) {
        String token = sp(context).getString(KEY_TOKEN, null);
        return token == null || token.isEmpty() ? null : token;
    }

    static String username(Context context) {
        return sp(context).getString(KEY_USER, "");
    }

    /** Token revoked by the server: forget it, keep the addresses for re-setup. */
    static void clearToken(Context context) {
        sp(context).edit().remove(KEY_TOKEN).remove(KEY_LAST_SYNC).remove(KEY_LAST_ERROR)
                .remove(KEY_NOTIFY_SINCE).remove(KEY_CHAT_UNREAD).remove(KEY_GIFTS).remove(KEY_NUDGES)
                .remove(KEY_W_DAY).remove(KEY_W_STEPS).remove(KEY_W_GOAL).remove(KEY_W_STREAK)
                .remove(KEY_W_RANK).remove(KEY_W_RANK_OF)
                .remove(KEY_SOURCES).remove(KEY_SOURCE_WINNER)
                .apply();
    }

    static void clearAll(Context context) {
        sp(context).edit().clear().apply();
    }

    static long lastSyncAt(Context context) {
        return sp(context).getLong(KEY_LAST_SYNC, 0L);
    }

    static String lastError(Context context) {
        return sp(context).getString(KEY_LAST_ERROR, null);
    }

    static void setSynced(Context context, long when) {
        sp(context).edit().putLong(KEY_LAST_SYNC, when).remove(KEY_LAST_ERROR).apply();
    }

    static void setError(Context context, String message) {
        sp(context).edit().putString(KEY_LAST_ERROR, message).apply();
    }

    static boolean askedPermission(Context context) {
        return sp(context).getBoolean(KEY_ASKED, false);
    }

    static void setAskedPermission(Context context) {
        sp(context).edit().putBoolean(KEY_ASKED, true).apply();
    }

    // ------------------------------------------------------------ v1.1 --

    static boolean askedExtraHealth(Context context) {
        return sp(context).getBoolean(KEY_ASKED_EXTRAS, false);
    }

    static void setAskedExtraHealth(Context context) {
        sp(context).edit().putBoolean(KEY_ASKED_EXTRAS, true).apply();
    }

    static boolean askedNotifications(Context context) {
        return sp(context).getBoolean(KEY_ASKED_NOTIFY, false);
    }

    static void setAskedNotifications(Context context) {
        sp(context).edit().putBoolean(KEY_ASKED_NOTIFY, true).apply();
    }

    /** Server clock (ms) of the last notification poll; 0 = never polled. */
    static long lastNotifyMs(Context context) {
        return sp(context).getLong(KEY_NOTIFY_SINCE, 0L);
    }

    static int lastChatUnread(Context context) {
        return sp(context).getInt(KEY_CHAT_UNREAD, 0);
    }

    static int lastGifts(Context context) {
        return sp(context).getInt(KEY_GIFTS, 0);
    }

    static void setNotifyState(Context context, long serverNowMs, int chatUnread, int gifts) {
        sp(context).edit()
                .putLong(KEY_NOTIFY_SINCE, serverNowMs)
                .putInt(KEY_CHAT_UNREAD, chatUnread)
                .putInt(KEY_GIFTS, gifts)
                .apply();
    }

    /** Ids of nudges that were already delivered (oldest first). */
    static List<String> seenNudges(Context context) {
        List<String> out = new ArrayList<>();
        String raw = sp(context).getString(KEY_NUDGES, null);
        if (raw == null) return out;
        try {
            JSONArray array = new JSONArray(raw);
            for (int i = 0; i < array.length(); i++) {
                String id = array.optString(i, "");
                if (!id.isEmpty()) out.add(id);
            }
        } catch (Exception ignored) {
            // Corrupt value: behave as "nothing delivered yet".
        }
        return out;
    }

    static void setSeenNudges(Context context, List<String> ids) {
        JSONArray array = new JSONArray();
        for (String id : ids) array.put(id);
        sp(context).edit().putString(KEY_NUDGES, array.toString()).apply();
    }

    // ------------------------------------------------------------ v1.2 --

    /** Last sync's {@code [{package,label,todaySteps}]}, or null. */
    static String stepSources(Context context) {
        return sp(context).getString(KEY_SOURCES, null);
    }

    /** Package whose total won today's max, or null when it is unknown. */
    static String stepSourceWinner(Context context) {
        return sp(context).getString(KEY_SOURCE_WINNER, null);
    }

    static void setStepSources(Context context, String json, String winner) {
        SharedPreferences.Editor editor = sp(context).edit();
        if (json == null) editor.remove(KEY_SOURCES); else editor.putString(KEY_SOURCES, json);
        if (winner == null) editor.remove(KEY_SOURCE_WINNER);
        else editor.putString(KEY_SOURCE_WINNER, winner);
        editor.apply();
    }

    /** MediaStore row handed to the camera app; survives a process death. */
    static String pendingCapture(Context context) {
        return sp(context).getString(KEY_CAPTURE, null);
    }

    static void setPendingCapture(Context context, String uri) {
        SharedPreferences.Editor editor = sp(context).edit();
        if (uri == null) editor.remove(KEY_CAPTURE); else editor.putString(KEY_CAPTURE, uri);
        editor.apply();
    }

    // Widget cache: what the home-screen widget renders (never live data).

    static String widgetDay(Context context) {
        return sp(context).getString(KEY_W_DAY, null);
    }

    static long widgetSteps(Context context) {
        return sp(context).getLong(KEY_W_STEPS, 0L);
    }

    static long widgetGoal(Context context) {
        return sp(context).getLong(KEY_W_GOAL, 0L);
    }

    static int widgetStreak(Context context) {
        return sp(context).getInt(KEY_W_STREAK, 0);
    }

    static int widgetRank(Context context) {
        return sp(context).getInt(KEY_W_RANK, 0);
    }

    static int widgetRankOf(Context context) {
        return sp(context).getInt(KEY_W_RANK_OF, 0);
    }

    /** Today's steps. A new day forgets yesterday's rank (it no longer applies). */
    static void setWidgetSteps(Context context, String dayKey, long steps) {
        SharedPreferences prefs = sp(context);
        SharedPreferences.Editor editor = prefs.edit();
        if (!dayKey.equals(prefs.getString(KEY_W_DAY, null))) {
            editor.remove(KEY_W_RANK).remove(KEY_W_RANK_OF);
        }
        editor.putString(KEY_W_DAY, dayKey).putLong(KEY_W_STEPS, Math.max(0L, steps)).apply();
    }

    static void setWidgetRank(Context context, int rank, int rankOf) {
        sp(context).edit().putInt(KEY_W_RANK, rank).putInt(KEY_W_RANK_OF, rankOf).apply();
    }

    static void setWidgetGoal(Context context, long goal) {
        if (goal > 0L) sp(context).edit().putLong(KEY_W_GOAL, goal).apply();
    }

    static void setWidgetStreak(Context context, int streak) {
        sp(context).edit().putInt(KEY_W_STREAK, Math.max(0, streak)).apply();
    }
}

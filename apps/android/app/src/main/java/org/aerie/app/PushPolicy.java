package org.aerie.app;

import java.util.Locale;

/**
 * Pure rules for off-app notification delivery (no Android types, unit-tested).
 * The server already decides WHAT is worth a push (categories, quiet hours,
 * caps, coalescing); the phone only validates, schedules politely and maps
 * categories to channels so users can mute them in Android settings too.
 */
final class PushPolicy {
    static final long BASE_INTERVAL_MS = 15L * 60 * 1000;
    static final long MAX_BACKOFF_MS = 4L * 60 * 60 * 1000;
    static final int MAX_LINK_LENGTH = 512;
    static final String GROUP = "aerie_push";
    static final String[] CATEGORIES = {"requests", "shares", "jobs", "photos", "system", "account", "general"};

    private PushPolicy() { }

    /** An internal route like "/requests" or "/files?path=x". Anything that
     *  could leave the configured server (scheme, "//host", backslash tricks,
     *  control characters) is rejected. */
    static boolean validLink(String link) {
        if (link == null || link.isEmpty() || link.length() > MAX_LINK_LENGTH) return false;
        if (link.charAt(0) != '/' || link.startsWith("//") || link.startsWith("/\\")) return false;
        for (int i = 0; i < link.length(); i++) {
            char c = link.charAt(i);
            if (c < 0x20 || c == 0x7f || c == '\\' || Character.isWhitespace(c)) return false;
        }
        // A colon before the first "/", "?" or "#" after the leading slash cannot
        // happen for a path, but keep "/javascript:..." style oddities out too.
        String lower = link.toLowerCase(Locale.ROOT);
        return !lower.startsWith("/javascript:") && !lower.startsWith("/data:");
    }

    /** Known categories map to their own channel; anything else is "general". */
    static String category(String raw) {
        String value = raw == null ? "" : raw.trim().toLowerCase(Locale.ROOT);
        for (String known : CATEGORIES) if (known.equals(value)) return known;
        return "general";
    }

    static String channelId(String category) { return "aerie_push_" + category(category); }

    static String channelName(String category) {
        switch (category(category)) {
            case "requests": return "Requests";
            case "shares": return "Shared with you";
            case "jobs": return "Your jobs";
            case "photos": return "Photos & memories";
            case "system": return "System alerts (admin)";
            case "account": return "Account security";
            default: return "General";
        }
    }

    /** Backoff after consecutive network failures: 15 min, 30, 60, 120, then 4 h cap. */
    static long backoffMs(int failures) {
        if (failures <= 0) return 0;
        int shift = Math.min(failures, 10);
        long delay = BASE_INTERVAL_MS << shift;
        return Math.min(delay, MAX_BACKOFF_MS);
    }

    static boolean shouldPoll(long now, long lastAttempt, int failures) {
        if (failures <= 0 || lastAttempt <= 0) return true;
        if (now < lastAttempt) return true; // clock moved backwards: don't stall forever
        return now >= lastAttempt + backoffMs(failures);
    }

    /** Cursor values are non-negative integers; anything else means "none yet". */
    static long parseCursor(Object raw) {
        if (raw == null) return -1;
        try {
            long value = raw instanceof Number ? ((Number) raw).longValue() : Long.parseLong(String.valueOf(raw).trim());
            return value >= 0 ? value : -1;
        } catch (NumberFormatException ignored) { return -1; }
    }

    /** Never move the cursor backwards (a stale response must not replay items). */
    static long advance(long current, long next) { return Math.max(current, next); }

    static String deviceName(String manufacturer, String model) {
        String make = manufacturer == null ? "" : manufacturer.trim();
        String name = model == null ? "" : model.trim();
        if (!make.isEmpty() && name.toLowerCase(Locale.ROOT).startsWith(make.toLowerCase(Locale.ROOT))) make = "";
        String joined = (make + " " + name).trim();
        if (joined.isEmpty()) joined = "Android phone";
        return joined.length() > 80 ? joined.substring(0, 80) : joined;
    }

    /** Stable per-item notification id derived from the server sequence number. */
    static int notificationId(long seq) { return 5000 + (int) (seq % 100_000); }

    static String clip(String value, int max) {
        if (value == null) return "";
        String trimmed = value.trim();
        return trimmed.length() > max ? trimmed.substring(0, max - 1) + "…" : trimmed;
    }
}

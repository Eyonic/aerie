package org.aerie.steprace;

import java.util.ArrayList;
import java.util.Collection;
import java.util.List;

/**
 * Pure-Java notification rules (NO Android imports) so they can be unit-tested
 * on the JVM: quiet hours, "did the unread count grow", nudge de-duplication.
 */
public final class NotifyMath {
    /** Reminders stay silent from 22:00 up to (not including) 08:00 local time. */
    public static final int QUIET_FROM_HOUR = 22;
    public static final int QUIET_UNTIL_HOUR = 8;
    /** How many delivered nudge ids are remembered (the server issues ≤ 2 a day). */
    public static final int MAX_REMEMBERED_NUDGES = 40;

    private NotifyMath() { }

    /** True when reminder notifications must not be posted at this local hour (0…23). */
    public static boolean isQuietHour(int hourOfDay) {
        return hourOfDay >= QUIET_FROM_HOUR || hourOfDay < QUIET_UNTIL_HOUR;
    }

    /**
     * A counter (unread chat messages, unopened gifts) is only worth a
     * notification when it is positive AND larger than at the previous poll —
     * the same unread message never notifies twice.
     */
    public static boolean grew(int current, int previous) {
        return current > 0 && current > previous;
    }

    /**
     * Ids from {@code incoming} that were not delivered before, in order,
     * without blanks and without duplicates inside the list itself.
     */
    public static List<String> newNudgeIds(List<String> incoming, Collection<String> seen) {
        List<String> out = new ArrayList<>();
        if (incoming == null) return out;
        for (String id : incoming) {
            if (id == null) continue;
            String key = id.trim();
            if (key.isEmpty() || out.contains(key)) continue;
            if (seen != null && seen.contains(key)) continue;
            out.add(key);
        }
        return out;
    }

    /** {@code seen} + {@code added}, de-duplicated, trimmed to the newest {@code max} ids. */
    public static List<String> remember(List<String> seen, List<String> added, int max) {
        List<String> all = new ArrayList<>();
        if (seen != null) {
            for (String id : seen) {
                if (id != null && !id.isEmpty() && !all.contains(id)) all.add(id);
            }
        }
        if (added != null) {
            for (String id : added) {
                if (id != null && !id.isEmpty() && !all.contains(id)) all.add(id);
            }
        }
        int limit = Math.max(0, max);
        if (all.size() > limit) return new ArrayList<>(all.subList(all.size() - limit, all.size()));
        return all;
    }

    /** Which page tab a nudge opens: quest nudges go to Quests, the rest to the start page. */
    public static String tabForNudge(String nudgeId) {
        if (nudgeId == null) return null;
        return nudgeId.toLowerCase(java.util.Locale.ROOT).contains("quest") ? "quests" : null;
    }

    /** Stable notification id for a nudge, outside the range of the fixed ids. */
    public static int notificationIdForNudge(String nudgeId) {
        int hash = nudgeId == null ? 0 : nudgeId.hashCode();
        return 1000 + (hash & 0x7FFF);
    }
}

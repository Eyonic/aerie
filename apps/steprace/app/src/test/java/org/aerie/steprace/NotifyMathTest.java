package org.aerie.steprace;

import org.junit.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class NotifyMathTest {
    @Test public void remindersAreSilentAtNight() {
        assertTrue(NotifyMath.isQuietHour(22));
        assertTrue(NotifyMath.isQuietHour(23));
        assertTrue(NotifyMath.isQuietHour(0));
        assertTrue(NotifyMath.isQuietHour(7));
        assertFalse(NotifyMath.isQuietHour(8));
        assertFalse(NotifyMath.isQuietHour(12));
        assertFalse(NotifyMath.isQuietHour(21));
    }

    @Test public void onlyAGrowingCounterNotifies() {
        assertTrue(NotifyMath.grew(1, 0));
        assertTrue(NotifyMath.grew(4, 3));
        // The same unread message must never notify twice.
        assertFalse(NotifyMath.grew(3, 3));
        assertFalse(NotifyMath.grew(1, 5));
        assertFalse(NotifyMath.grew(0, 0));
    }

    @Test public void nudgesAreDeliveredOnce() {
        List<String> seen = new ArrayList<>(Arrays.asList("2026-09-21:goal"));
        List<String> incoming = Arrays.asList("2026-09-21:goal", "2026-09-21:quests", null, "  ",
                "2026-09-21:quests");
        List<String> fresh = NotifyMath.newNudgeIds(incoming, seen);
        assertEquals(Collections.singletonList("2026-09-21:quests"), fresh);

        List<String> after = NotifyMath.remember(seen, fresh, NotifyMath.MAX_REMEMBERED_NUDGES);
        assertEquals(Arrays.asList("2026-09-21:goal", "2026-09-21:quests"), after);
        // Polling again with the same payload delivers nothing.
        assertTrue(NotifyMath.newNudgeIds(incoming, after).isEmpty());
        assertTrue(NotifyMath.newNudgeIds(null, after).isEmpty());
    }

    @Test public void theRememberedListStaysBounded() {
        List<String> seen = new ArrayList<>();
        for (int i = 0; i < 100; i++) seen.add("id" + i);
        List<String> trimmed = NotifyMath.remember(seen, Arrays.asList("fresh"), 3);
        assertEquals(Arrays.asList("id98", "id99", "fresh"), trimmed);
        assertEquals(Collections.emptyList(), NotifyMath.remember(seen, null, 0));
    }

    @Test public void questNudgesOpenTheQuestsTab() {
        assertEquals("quests", NotifyMath.tabForNudge("2026-09-21:quests"));
        assertNull(NotifyMath.tabForNudge("2026-09-21:streak"));
        assertNull(NotifyMath.tabForNudge(null));
    }

    @Test public void nudgeNotificationIdsArePositiveStableAndOutOfTheFixedRange() {
        int id = NotifyMath.notificationIdForNudge("2026-09-21:goal");
        assertEquals(id, NotifyMath.notificationIdForNudge("2026-09-21:goal"));
        assertTrue(id >= 1000);
        assertTrue(NotifyMath.notificationIdForNudge(null) >= 1000);
    }
}

package org.aerie.app;

import org.junit.Test;

import static org.junit.Assert.*;

public class PushPolicyTest {
    @Test public void onlyInternalRoutesAreOpened() {
        assertTrue(PushPolicy.validLink("/requests"));
        assertTrue(PushPolicy.validLink("/files?path=%2FPhotos&x=1"));
        assertTrue(PushPolicy.validLink("/"));
        assertFalse(PushPolicy.validLink(null));
        assertFalse(PushPolicy.validLink(""));
        assertFalse(PushPolicy.validLink("requests"));
        assertFalse(PushPolicy.validLink("//evil.example/x"));
        assertFalse(PushPolicy.validLink("/\\evil.example"));
        assertFalse(PushPolicy.validLink("/a\\b"));
        assertFalse(PushPolicy.validLink("https://evil.example/"));
        assertFalse(PushPolicy.validLink("javascript:alert(1)"));
        assertFalse(PushPolicy.validLink("/javascript:alert(1)"));
        assertFalse(PushPolicy.validLink("/a\nb"));
        assertFalse(PushPolicy.validLink("/a b"));
        assertFalse(PushPolicy.validLink("/a\u0000"));
        StringBuilder longLink = new StringBuilder("/");
        for (int i = 0; i < 600; i++) longLink.append('a');
        assertFalse(PushPolicy.validLink(longLink.toString()));
    }

    @Test public void categoriesMapToOneChannelEachWithGeneralFallback() {
        assertEquals("aerie_push_requests", PushPolicy.channelId("requests"));
        assertEquals("aerie_push_account", PushPolicy.channelId(" ACCOUNT "));
        assertEquals("aerie_push_general", PushPolicy.channelId("test"));
        assertEquals("aerie_push_general", PushPolicy.channelId(null));
        assertEquals("Shared with you", PushPolicy.channelName("shares"));
        assertEquals("General", PushPolicy.channelName("steprace"));
        java.util.Set<String> ids = new java.util.HashSet<>();
        for (String category : PushPolicy.CATEGORIES) ids.add(PushPolicy.channelId(category));
        assertEquals(PushPolicy.CATEGORIES.length, ids.size());
    }

    @Test public void backoffDoublesFromFifteenMinutesAndCapsAtFourHours() {
        long m = 60_000L;
        assertEquals(0, PushPolicy.backoffMs(0));
        assertEquals(30 * m, PushPolicy.backoffMs(1));
        assertEquals(60 * m, PushPolicy.backoffMs(2));
        assertEquals(120 * m, PushPolicy.backoffMs(3));
        assertEquals(240 * m, PushPolicy.backoffMs(4));
        assertEquals(240 * m, PushPolicy.backoffMs(40));
        long last = 1_000_000_000L;
        assertTrue(PushPolicy.shouldPoll(last + 1, last, 0));
        assertFalse(PushPolicy.shouldPoll(last + 29 * m, last, 1));
        assertTrue(PushPolicy.shouldPoll(last + 30 * m, last, 1));
        assertFalse(PushPolicy.shouldPoll(last + 3 * 60 * m, last, 9));
        assertTrue(PushPolicy.shouldPoll(last + 4 * 60 * m, last, 9));
        assertTrue("clock going backwards never stalls polling", PushPolicy.shouldPoll(last - m, last, 9));
    }

    @Test public void cursorsAreNonNegativeAndNeverMoveBackwards() {
        assertEquals(12, PushPolicy.parseCursor(12));
        assertEquals(12, PushPolicy.parseCursor("12"));
        assertEquals(-1, PushPolicy.parseCursor(-3));
        assertEquals(-1, PushPolicy.parseCursor("x"));
        assertEquals(-1, PushPolicy.parseCursor(null));
        assertEquals(20, PushPolicy.advance(20, 5));
        assertEquals(25, PushPolicy.advance(20, 25));
    }

    @Test public void deviceNamesAreReadableAndBounded() {
        assertEquals("samsung SM-S911B", PushPolicy.deviceName("samsung", "SM-S911B"));
        assertEquals("Pixel 8", PushPolicy.deviceName("Google", "Pixel 8").replace("Google ", ""));
        assertEquals("OnePlus 12", PushPolicy.deviceName("OnePlus", "OnePlus 12"));
        assertEquals("Android phone", PushPolicy.deviceName(null, " "));
        StringBuilder model = new StringBuilder();
        for (int i = 0; i < 100; i++) model.append('x');
        assertEquals(80, PushPolicy.deviceName("", model.toString()).length());
    }

    @Test public void textIsClippedAndIdsAreStable() {
        assertEquals("abc", PushPolicy.clip(" abc ", 10));
        assertEquals(5, PushPolicy.clip("abcdefgh", 5).length());
        assertEquals("", PushPolicy.clip(null, 5));
        assertEquals(PushPolicy.notificationId(7), PushPolicy.notificationId(7));
        assertNotEquals(PushPolicy.notificationId(7), PushPolicy.notificationId(8));
    }
}

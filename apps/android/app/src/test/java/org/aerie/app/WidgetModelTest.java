package org.aerie.app;

import org.junit.Test;

import static org.junit.Assert.*;

public class WidgetModelTest {
    private static WidgetModel.State state(String kind, boolean live, boolean playing, boolean hasQueue,
                                           long pos, long dur) {
        WidgetModel.State s = new WidgetModel.State();
        s.title = "Song";
        s.subtitle = "Artist";
        s.kind = kind;
        s.live = live;
        s.playing = playing;
        s.hasQueue = hasQueue;
        s.positionMs = pos;
        s.durationMs = dur;
        return s;
    }

    @Test public void kindNormalisationAndLegacyFallback() {
        assertEquals("audiobook", WidgetModel.normalizeKind(" AudioBook ", "x"));
        assertEquals("podcast", WidgetModel.normalizeKind("podcast", "x"));
        assertEquals("music", WidgetModel.normalizeKind("music", "Audiobook"));
        // Old web builds send no kind; their subtitle falls back to the kind label.
        assertEquals("audiobook", WidgetModel.normalizeKind("", "Audiobook"));
        assertEquals("podcast", WidgetModel.normalizeKind(null, "Podcast"));
        assertEquals("music", WidgetModel.normalizeKind(null, "Some Author"));
        assertEquals("music", WidgetModel.normalizeKind("video", null));
    }

    @Test public void skipButtonsOnlyForLongForm() {
        assertTrue(WidgetModel.usesSkipButtons("audiobook"));
        assertTrue(WidgetModel.usesSkipButtons("podcast"));
        assertFalse(WidgetModel.usesSkipButtons("music"));
        assertFalse(WidgetModel.usesSkipButtons(null));
    }

    @Test public void timeFormatting() {
        assertEquals("0:00", WidgetModel.formatTime(-5));
        assertEquals("0:00", WidgetModel.formatTime(999));
        assertEquals("0:05", WidgetModel.formatTime(5_400));
        assertEquals("3:42", WidgetModel.formatTime(222_000));
        assertEquals("59:59", WidgetModel.formatTime(3_599_000));
        assertEquals("1:00:00", WidgetModel.formatTime(3_600_000));
        assertEquals("10:02:03", WidgetModel.formatTime((10 * 3600 + 2 * 60 + 3) * 1000L));
    }

    @Test public void remainingText() {
        assertEquals("2h 5m left", WidgetModel.remainingText(0, (2 * 3600 + 5 * 60) * 1000L));
        assertEquals("12m left", WidgetModel.remainingText(60_000, 13 * 60_000L + 30_000));
        assertEquals("<1m left", WidgetModel.remainingText(100_000, 120_000));
        assertEquals("<1m left", WidgetModel.remainingText(500_000, 120_000));
    }

    @Test public void progressPermille() {
        assertEquals(0, WidgetModel.progressPermille(10, 0));
        assertEquals(0, WidgetModel.progressPermille(-10, 100));
        assertEquals(500, WidgetModel.progressPermille(50, 100));
        assertEquals(1000, WidgetModel.progressPermille(150, 100));
        assertEquals(333, WidgetModel.progressPermille(1, 3));
    }

    @Test public void emptyWhenNothingPlayed() {
        WidgetModel.View v = WidgetModel.present(null);
        assertEquals(WidgetModel.Mode.EMPTY, v.mode);
        assertEquals("Open Aerie", v.title);
        assertFalse(v.showTransport);
        assertFalse(v.showProgress);
        WidgetModel.State blank = state("music", true, true, true, 0, 0);
        blank.title = "  ";
        assertEquals(WidgetModel.Mode.EMPTY, WidgetModel.present(blank).mode);
    }

    @Test public void liveMusicUsesPrevNextGatedByQueue() {
        WidgetModel.View v = WidgetModel.present(state("music", true, true, true, 84_000, 222_000));
        assertEquals(WidgetModel.Mode.LIVE, v.mode);
        assertTrue(v.playing);
        assertFalse(v.skipButtons);
        assertTrue(v.prevEnabled);
        assertTrue(v.nextEnabled);
        assertEquals("1:24", v.elapsedText);
        assertEquals("3:42", v.totalText);
        assertEquals("Pause", v.playDescription);

        WidgetModel.View single = WidgetModel.present(state("music", true, false, false, 0, 222_000));
        assertFalse(single.prevEnabled);
        assertFalse(single.nextEnabled);
        assertEquals("Play", single.playDescription);
    }

    @Test public void liveAudiobookUsesSkipAndRemaining() {
        WidgetModel.View v = WidgetModel.present(state("audiobook", true, true, false, 3_600_000, 7_200_000));
        assertTrue(v.skipButtons);
        // Skipping works within a single chapter file, queue or not.
        assertTrue(v.prevEnabled);
        assertTrue(v.nextEnabled);
        assertEquals("1:00:00", v.elapsedText);
        assertEquals("1h 0m left", v.totalText);
        assertEquals(500, v.progress);
    }

    @Test public void lastItemIsPausedAndOnlyResumable() {
        WidgetModel.View v = WidgetModel.present(state("podcast", false, true, true, 30_000, 60_000));
        assertEquals(WidgetModel.Mode.LAST, v.mode);
        assertFalse("never show 'playing' without a live session", v.playing);
        assertTrue(v.skipButtons);
        assertFalse(v.prevEnabled);
        assertFalse(v.nextEnabled);
        assertTrue(v.showProgress);
        assertEquals("Resume Song", v.playDescription);
    }

    @Test public void positionClampedAndUnknownDurationHidesProgress() {
        WidgetModel.View over = WidgetModel.present(state("music", true, true, true, 300_000, 200_000));
        assertEquals(1000, over.progress);
        assertEquals("3:20", over.elapsedText);
        WidgetModel.View unknown = WidgetModel.present(state("music", true, true, true, 5_000, 0));
        assertFalse(unknown.showProgress);
        assertEquals("", unknown.elapsedText);
        assertEquals("", unknown.totalText);
    }

    @Test public void throttleRules() {
        WidgetModel.View a = WidgetModel.present(state("music", true, true, true, 1_000, 200_000));
        WidgetModel.View b = WidgetModel.present(state("music", true, true, true, 6_000, 200_000));
        String ka = WidgetModel.structuralKey(a, "art1");
        String kb = WidgetModel.structuralKey(b, "art1");
        assertEquals("progress alone is not structural", ka, kb);
        assertEquals(WidgetModel.Push.FULL, WidgetModel.decide(null, ka, true, 0));
        assertEquals(WidgetModel.Push.NONE, WidgetModel.decide(ka, kb, true, 5_000));
        assertEquals(WidgetModel.Push.FULL, WidgetModel.decide(ka, kb, true, 10_000));
        // Paused: never on a timer.
        WidgetModel.View paused = WidgetModel.present(state("music", true, false, true, 6_000, 200_000));
        String kp = WidgetModel.structuralKey(paused, "art1");
        assertEquals(WidgetModel.Push.FULL, WidgetModel.decide(kb, kp, false, 1));
        assertEquals(WidgetModel.Push.NONE, WidgetModel.decide(kp, kp, false, 600_000));
        // Artwork arriving is structural.
        assertNotEquals(ka, WidgetModel.structuralKey(a, "art2"));
        // Track change is structural.
        WidgetModel.State other = state("music", true, true, true, 0, 200_000);
        other.title = "Next song";
        assertNotEquals(ka, WidgetModel.structuralKey(WidgetModel.present(other), "art1"));
    }

    @Test public void seekTargetClamps() {
        assertEquals(0, WidgetModel.seekTarget(10_000, 100_000, -15_000));
        assertEquals(40_000, WidgetModel.seekTarget(10_000, 100_000, 30_000));
        assertEquals(100_000, WidgetModel.seekTarget(90_000, 100_000, 30_000));
        assertEquals(120_000, WidgetModel.seekTarget(90_000, 0, 30_000));
    }
}

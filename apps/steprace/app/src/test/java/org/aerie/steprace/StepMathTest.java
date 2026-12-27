package org.aerie.steprace;

import org.junit.Test;

import java.time.LocalDate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class StepMathTest {
    @Test public void dayKeysAreZeroPaddedIsoDates() {
        assertEquals("2026-09-05", StepMath.dayKey(2026, 9, 5));
        assertEquals("2026-01-31", StepMath.dayKey(LocalDate.of(2026, 1, 31)));
    }

    @Test public void stepsAreClampedToTheServerRange() {
        assertEquals(0L, StepMath.clampSteps(null));
        assertEquals(0L, StepMath.clampSteps(Long.valueOf(-5L)));
        assertEquals(1234L, StepMath.clampSteps(Long.valueOf(1234L)));
        assertEquals(200000L, StepMath.clampSteps(Long.valueOf(250000L)));
    }

    @Test public void zeroDaysAreDroppedExceptToday() {
        LinkedHashMap<String, Long> totals = new LinkedHashMap<>();
        totals.put("2026-09-19", null);
        totals.put("2026-09-20", Long.valueOf(1234L));
        totals.put("2026-09-21", null);
        LinkedHashMap<String, Long> picked = StepMath.selectDays(totals, "2026-09-21");
        assertEquals(2, picked.size());
        assertFalse(picked.containsKey("2026-09-19"));
        assertEquals(Long.valueOf(1234L), picked.get("2026-09-20"));
        assertEquals(Long.valueOf(0L), picked.get("2026-09-21"));
    }

    @Test public void payloadMatchesTheContract() {
        LinkedHashMap<String, Long> days = new LinkedHashMap<>();
        days.put("2026-09-20", Long.valueOf(1234L));
        days.put("2026-09-21", Long.valueOf(0L));
        assertEquals("{\"days\":[{\"day\":\"2026-09-20\",\"steps\":1234},{\"day\":\"2026-09-21\",\"steps\":0}],"
                        + "\"source\":\"health-connect\",\"device\":\"Sam\\\"sung\"}",
                StepMath.buildPayload(days, "Sam\"sung"));
    }

    @Test public void optionalValuesAreClampedOrDropped() {
        assertNull(StepMath.clampOptional(null, StepMath.MAX_DISTANCE_M));
        assertNull(StepMath.clampOptional(Double.valueOf(Double.NaN), StepMath.MAX_DISTANCE_M));
        assertNull(StepMath.clampOptional(Double.valueOf(-1d), StepMath.MAX_DISTANCE_M));
        assertEquals(Long.valueOf(5432L), StepMath.clampOptional(Double.valueOf(5431.7d), StepMath.MAX_DISTANCE_M));
        assertEquals(Long.valueOf(StepMath.MAX_DISTANCE_M),
                StepMath.clampOptional(Double.valueOf(1e9d), StepMath.MAX_DISTANCE_M));
        // Health Connect reports small calories; the contract wants kcal.
        assertEquals(Long.valueOf(420L), StepMath.kcalFromCalories(Double.valueOf(420000d)));
        assertNull(StepMath.kcalFromCalories(null));
        assertEquals(Long.valueOf(42L), StepMath.minutesFromMillis(Long.valueOf(42L * 60000L + 59999L)));
        assertEquals(Long.valueOf(1440L), StepMath.minutesFromMillis(Long.valueOf(99L * 3600L * 1000L)));
        assertNull(StepMath.minutesFromMillis(null));
    }

    @Test public void payloadCarriesTheOptionalFieldsAndTodaysHours() {
        LinkedHashMap<String, Long> days = new LinkedHashMap<>();
        days.put("2026-09-20", Long.valueOf(1234L));
        days.put("2026-09-21", Long.valueOf(500L));
        HashMap<String, StepMath.DayExtras> extras = new HashMap<>();
        StepMath.DayExtras yesterday = new StepMath.DayExtras();
        yesterday.distanceM = Long.valueOf(900L);
        yesterday.calories = Long.valueOf(48L);
        extras.put("2026-09-20", yesterday);
        StepMath.DayExtras today = new StepMath.DayExtras();
        today.activeMin = Long.valueOf(17L);
        extras.put("2026-09-21", today);
        long[] hours = new long[24];
        hours[8] = 500L;

        String payload = StepMath.buildPayload(days, extras, "2026-09-21", hours, "Nothing Phone");
        assertTrue(payload.contains("{\"day\":\"2026-09-20\",\"steps\":1234,\"distanceM\":900,\"calories\":48}"));
        // Only today carries the hourly profile, and it is always 24 values.
        assertTrue(payload.contains("\"day\":\"2026-09-21\",\"steps\":500,\"activeMin\":17,\"hours\":[0,0,0,0,0,0,0,0,500,"));
        assertFalse(payload.contains("\"day\":\"2026-09-20\",\"steps\":1234,\"distanceM\":900,\"calories\":48,\"hours\""));
        assertTrue(payload.endsWith("\"source\":\"health-connect\",\"device\":\"Nothing Phone\"}"));
    }

    @Test public void missingExtrasKeepTheV1Payload() {
        LinkedHashMap<String, Long> days = new LinkedHashMap<>();
        days.put("2026-09-21", Long.valueOf(7L));
        // No extras, and a malformed hours array is ignored rather than sent.
        assertEquals("{\"days\":[{\"day\":\"2026-09-21\",\"steps\":7}],\"source\":\"health-connect\"}",
                StepMath.buildPayload(days, new HashMap<String, StepMath.DayExtras>(), "2026-09-21",
                        new long[] {1L, 2L}, ""));
        assertEquals(StepMath.buildPayload(days, ""),
                StepMath.buildPayload(days, null, "2026-09-21", null, ""));
    }

    // --------------------------- v1.2: one source per day, never the sum --

    private static StepMath.SourceDays source(String pkg, String[] days, long[] values) {
        LinkedHashMap<String, Long> map = new LinkedHashMap<>();
        for (int i = 0; i < days.length; i++) map.put(days[i], Long.valueOf(values[i]));
        return new StepMath.SourceDays(pkg, map);
    }

    @Test public void dayTotalIsTheLargestSourceNeverTheSum() {
        // The real bug: a Galaxy S22 + a Galaxy watch + a CMF watch each wrote
        // the same walk, and the merged aggregate handed back 15k-21k "steps".
        List<StepMath.SourceDays> sources = Arrays.asList(
                source("com.sec.android.app.shealth",
                        new String[] {"2026-09-20", "2026-09-21"}, new long[] {8200L, 7200L}),
                source("com.nothing.cmf",
                        new String[] {"2026-09-20", "2026-09-21"}, new long[] {7900L, 6100L}),
                source("com.google.android.apps.fitness",
                        new String[] {"2026-09-21"}, new long[] {1500L}));
        LinkedHashMap<String, Long> merged = StepMath.maxPerDay(sources);
        assertEquals(Long.valueOf(8200L), merged.get("2026-09-20"));
        assertEquals(Long.valueOf(7200L), merged.get("2026-09-21"));
        // 7200 + 6100 + 1500 = 14800 was the inflated number users uploaded.
        assertEquals(2, merged.size());
    }

    @Test public void oneSourceKeepsExactlyTheOldNumber() {
        List<StepMath.SourceDays> one = Arrays.asList(
                source("com.sec.android.app.shealth", new String[] {"2026-09-21"}, new long[] {9111L}));
        assertEquals(Long.valueOf(9111L), StepMath.maxPerDay(one).get("2026-09-21"));
        // A day nobody wrote stays absent, so history is never overwritten with 0.
        assertNull(StepMath.maxPerDay(one).get("2026-09-20"));
        assertTrue(StepMath.maxPerDay(null).isEmpty());
        assertTrue(StepMath.maxPerDay(new ArrayList<StepMath.SourceDays>()).isEmpty());
    }

    @Test public void negativeAndMissingValuesAreIgnored() {
        LinkedHashMap<String, Long> odd = new LinkedHashMap<>();
        odd.put("2026-09-21", null);
        odd.put("2026-09-20", Long.valueOf(-5L));
        List<StepMath.SourceDays> sources = Arrays.asList(
                new StepMath.SourceDays("com.broken.app", odd),
                source("com.good.app", new String[] {"2026-09-21"}, new long[] {600L}));
        LinkedHashMap<String, Long> merged = StepMath.maxPerDay(sources);
        assertEquals(Long.valueOf(600L), merged.get("2026-09-21"));
        assertFalse(merged.containsKey("2026-09-20"));
        // A source with no map at all must not blow up.
        assertEquals(0L, new StepMath.SourceDays(null, null).on("2026-09-21"));
    }

    @Test public void theWinningSourceIsReportedAndSourcesAreOrdered() {
        List<StepMath.SourceDays> sources = Arrays.asList(
                source("com.nothing.cmf", new String[] {"2026-09-21"}, new long[] {6100L}),
                source("com.sec.android.app.shealth", new String[] {"2026-09-21"}, new long[] {7200L}));
        assertEquals("com.sec.android.app.shealth", StepMath.bestSource(sources, "2026-09-21"));
        assertEquals("com.sec.android.app.shealth",
                StepMath.orderByDay(sources, "2026-09-21").get(0).pkg);
        assertEquals("com.nothing.cmf", StepMath.orderByDay(sources, "2026-09-21").get(1).pkg);
        // Nothing that day, no sources at all, and the merged (unnamed)
        // aggregate all mean "the winner is unknown".
        assertNull(StepMath.bestSource(sources, "2026-09-19"));
        assertNull(StepMath.bestSource(null, "2026-09-21"));
        assertNull(StepMath.bestSource(Arrays.asList(
                source("", new String[] {"2026-09-21"}, new long[] {14800L})), "2026-09-21"));
    }

    @Test public void onlyActivityCaloriesAreUploaded() {
        // Active energy wins whenever it exists.
        assertEquals(Long.valueOf(430L),
                StepMath.preferredCalories(Long.valueOf(430L), Long.valueOf(1650L)));
        // Whole-day energy (basal + activity) is dropped, not sent and not
        // "corrected": the server estimates from steps + weight instead.
        assertNull(StepMath.preferredCalories(null, Long.valueOf(1650L)));
        assertNull(StepMath.preferredCalories(Long.valueOf(0L), Long.valueOf(1650L)));
        assertNull(StepMath.preferredCalories(null, null));
        assertEquals(Long.valueOf(StepMath.MAX_CALORIES),
                StepMath.preferredCalories(Long.valueOf(999999L), null));
    }

    @Test public void deepLinkTabsAreSanitized() {
        assertEquals("chat", StepMath.safeTab("#chat"));
        assertEquals("quests", StepMath.safeTab(" QUESTS "));
        assertNull(StepMath.safeTab(null));
        assertNull(StepMath.safeTab(""));
        assertNull(StepMath.safeTab("chat');alert(1"));
        assertNull(StepMath.safeTab("tab-1"));
        assertNull(StepMath.safeTab("averyverylongtabname"));
    }

    @Test public void widgetProgressAndRank() {
        assertEquals(0, StepMath.progressPermille(0L, 10000L));
        assertEquals(500, StepMath.progressPermille(5000L, 10000L));
        assertEquals(1000, StepMath.progressPermille(12000L, 10000L));
        assertEquals(0, StepMath.progressPermille(5000L, 0L));
        long[] family = {9000L, 4000L, 12000L, 4000L};
        assertEquals(3, StepMath.rankOf(4000L, family));
        assertEquals(1, StepMath.rankOf(12000L, family));
        assertEquals(1, StepMath.rankOf(0L, null));
    }

    @Test public void imageInputsAreRecognizedAndVibrationClamped() {
        assertTrue(StepMath.acceptsImages(new String[] {"image/*"}));
        assertTrue(StepMath.acceptsImages(new String[] {"video/mp4", ".JPG"}));
        assertTrue(StepMath.acceptsImages(new String[] {"image/png,image/webp"}));
        assertFalse(StepMath.acceptsImages(new String[] {"application/pdf"}));
        assertFalse(StepMath.acceptsImages(null));
        assertEquals(1L, StepMath.clampVibrationMs(0));
        assertEquals(1L, StepMath.clampVibrationMs(-40));
        assertEquals(35L, StepMath.clampVibrationMs(35));
        assertEquals(400L, StepMath.clampVibrationMs(5000));
    }

    @Test public void originsAreNormalized() {
        assertEquals("http://example.com", StepMath.originOf("HTTP://Example.COM:80/steprace?embed=1"));
        assertEquals("https://cloud.example.com", StepMath.originOf("https://cloud.example.com:443/x#y"));
        assertEquals("http://192.168.1.5:8200", StepMath.originOf("http://192.168.1.5:8200/steprace"));
        assertEquals("https://evil.example", StepMath.originOf("https://good.example.com@evil.example/"));
        assertNull(StepMath.originOf("javascript:alert(1)"));
        assertNull(StepMath.originOf("about:blank"));
        assertNull(StepMath.originOf(null));
    }

    @Test public void typedAddressesBecomeBases() {
        assertEquals("http://192.168.1.5:8200", StepMath.normalizeBase("192.168.1.5:8200/"));
        assertEquals("https://cloud.example.com", StepMath.normalizeBase("cloud.example.com"));
        assertEquals("https://cloud.example.com", StepMath.normalizeBase(" https://cloud.example.com/// "));
        assertNull(StepMath.normalizeBase("   "));
        assertNull(StepMath.normalizeBase("ftp://cloud.example.com"));
    }

    @Test public void onlyConfiguredOriginsAreTrusted() {
        List<String> bases = Arrays.asList("http://192.168.1.5:8200", "https://cloud.example.com");
        assertTrue(StepMath.originAllowed("https://cloud.example.com/steprace?embed=1", bases));
        assertTrue(StepMath.originAllowed("http://192.168.1.5:8200/steprace", bases));
        assertFalse(StepMath.originAllowed("http://192.168.1.5:8201/steprace", bases));
        assertFalse(StepMath.originAllowed("https://cloud.example.com.evil.example/", bases));
        assertFalse(StepMath.originAllowed("about:blank", bases));
        assertFalse(StepMath.originAllowed(null, bases));
    }

    @Test public void lanBasesComeFirstAndDuplicatesCollapse() {
        assertEquals(Arrays.asList("http://192.168.1.5:8200", "https://cloud.example.com"),
                StepMath.orderBases(Arrays.asList("https://cloud.example.com/", "192.168.1.5:8200",
                        "https://CLOUD.example.com", "")));
    }
}

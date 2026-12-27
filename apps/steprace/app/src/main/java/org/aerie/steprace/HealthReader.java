package org.aerie.steprace;

import android.content.Context;
import android.content.pm.PackageManager;
import android.health.connect.AggregateRecordsGroupedByDurationResponse;
import android.health.connect.AggregateRecordsGroupedByPeriodResponse;
import android.health.connect.AggregateRecordsRequest;
import android.health.connect.AggregateRecordsResponse;
import android.health.connect.HealthConnectException;
import android.health.connect.HealthConnectManager;
import android.health.connect.LocalTimeRangeFilter;
import android.health.connect.TimeInstantRangeFilter;
import android.health.connect.TimeRangeFilter;
import android.health.connect.datatypes.ActiveCaloriesBurnedRecord;
import android.health.connect.datatypes.AggregationType;
import android.health.connect.datatypes.DataOrigin;
import android.health.connect.datatypes.DistanceRecord;
import android.health.connect.datatypes.ExerciseSessionRecord;
import android.health.connect.datatypes.StepsRecord;
import android.health.connect.datatypes.units.Energy;
import android.health.connect.datatypes.units.Length;
import android.os.OutcomeReceiver;

import org.json.JSONArray;
import org.json.JSONObject;

import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.Period;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Reads daily totals (plus the optional v2 distance / calories /
 * active-minutes / hourly values) through the Android 14 FRAMEWORK Health
 * Connect API (android.health.connect — no androidx).
 *
 * <p><b>One source per day, never the sum.</b> Phones, Galaxy watches and
 * Nothing/CMF watches all write their own StepsRecord for the SAME walking,
 * and an unfiltered aggregate hands back everything they wrote added up, two
 * or three times the real number. So every read
 * first asks which packages contributed, then aggregates once per package and
 * keeps the LARGEST single package for each day. A maximum can never double
 * count, and when only one app writes steps it is exactly the old number.
 */
final class HealthReader {
    static final String PERMISSION_READ_STEPS = "android.permission.health.READ_STEPS";
    static final String PERMISSION_READ_BACKGROUND =
            "android.permission.health.READ_HEALTH_DATA_IN_BACKGROUND";
    // Optional v2 data types: never required, only ever omitted from the upload.
    static final String PERMISSION_READ_DISTANCE = "android.permission.health.READ_DISTANCE";
    static final String PERMISSION_READ_ACTIVE_CALORIES =
            "android.permission.health.READ_ACTIVE_CALORIES_BURNED";
    static final String PERMISSION_READ_EXERCISE = "android.permission.health.READ_EXERCISE";
    static final String[] OPTIONAL_PERMISSIONS = {
            PERMISSION_READ_DISTANCE, PERMISSION_READ_ACTIVE_CALORIES, PERMISSION_READ_EXERCISE,
    };

    /** How many writing apps are aggregated one by one before we stop asking. */
    static final int MAX_ORIGINS = 6;

    /** True while at least one optional data type has not been granted. */
    static boolean missingOptional(Context context) {
        for (String permission : OPTIONAL_PERMISSIONS) {
            if (!has(context, permission)) return true;
        }
        return false;
    }

    /** A failed read. {@link #security} = permission missing / not allowed now. */
    static final class ReadException extends Exception {
        final boolean security;

        ReadException(String message, boolean security) {
            super(message);
            this.security = security;
        }
    }

    /** What a step read produced: the per-day totals plus who wrote them. */
    static final class StepTotals {
        /** Day key → total, oldest first. A null value = no data that day. */
        final LinkedHashMap<String, Long> days = new LinkedHashMap<>();
        /** Package whose own total was the largest TODAY, or null if unknown. */
        String winner;
        /** {@code [{package,label,todaySteps}]} for status(), or null. */
        String sourcesJson;
    }

    private HealthReader() { }

    static HealthConnectManager manager(Context context) {
        try {
            return context.getSystemService(HealthConnectManager.class);
        } catch (RuntimeException e) {
            return null;
        }
    }

    static boolean available(Context context) {
        return manager(context) != null;
    }

    static boolean hasReadPermission(Context context) {
        return context.checkSelfPermission(PERMISSION_READ_STEPS) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean hasBackgroundPermission(Context context) {
        return context.checkSelfPermission(PERMISSION_READ_BACKGROUND) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean has(Context context, String permission) {
        return context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    /**
     * Blocking: totals for the last {@code days} local calendar days (today
     * included), oldest first — the largest single writing app per day, never
     * their sum. Must NOT be called on the main thread.
     */
    static StepTotals readDailyTotals(Context context, int days) throws ReadException {
        HealthConnectManager manager = manager(context);
        if (manager == null) throw new ReadException("Health Connect is not available on this device", false);

        LocalDate today = LocalDate.now();
        LocalDate first = today.minusDays(days - 1L);
        StepTotals out = new StepTotals();
        for (int i = 0; i < days; i++) out.days.put(StepMath.dayKey(first.plusDays(i)), null);

        List<StepMath.SourceDays> sources =
                perSource(manager, first, today, StepsRecord.STEPS_COUNT_TOTAL, 45, STEPS);
        for (Map.Entry<String, Long> e : StepMath.maxPerDay(sources).entrySet()) {
            if (out.days.containsKey(e.getKey())) out.days.put(e.getKey(), e.getValue());
        }
        String todayKey = StepMath.dayKey(today);
        out.winner = StepMath.bestSource(sources, todayKey);
        out.sourcesJson = sourcesJson(context, sources, todayKey);
        return out;
    }

    /**
     * Blocking, NEVER throws: the optional v2 per-day values for the same
     * window. Every data type is independent — a missing permission, missing
     * data or a failed read for one type only leaves that field out.
     */
    static Map<String, StepMath.DayExtras> readExtras(Context context, int days) {
        Map<String, StepMath.DayExtras> out = new HashMap<>();
        HealthConnectManager manager = manager(context);
        if (manager == null) return out;
        LocalDate today = LocalDate.now();
        LocalDate first = today.minusDays(days - 1L);

        // Distance → metres. Same rule as steps: the largest single app, because
        // a watch and a phone each measure the whole walk.
        if (has(context, PERMISSION_READ_DISTANCE)) {
            try {
                List<StepMath.SourceDays> sources =
                        perSource(manager, first, today, DistanceRecord.DISTANCE_TOTAL, 20, METRES);
                for (Map.Entry<String, Long> e : StepMath.maxPerDay(sources).entrySet()) {
                    if (e.getValue() == null || e.getValue().longValue() <= 0L) continue;
                    extrasFor(out, e.getKey()).distanceM = e.getValue();
                }
            } catch (Throwable ignored) {
                // Optional: the server estimates distance instead.
            }
        }

        // Calories → kcal. ACTIVITY energy only (see StepMath.preferredCalories):
        // TotalCaloriesBurnedRecord is whole-day energy — basal + activity, the
        // ~1,650 kcal everybody showed every single day — which is not what the
        // game means by "burned", so it is not read and not uploaded at all.
        if (has(context, PERMISSION_READ_ACTIVE_CALORIES)) {
            try {
                List<StepMath.SourceDays> sources = perSource(manager, first, today,
                        ActiveCaloriesBurnedRecord.ACTIVE_CALORIES_TOTAL, 20, KCAL);
                for (Map.Entry<String, Long> e : StepMath.maxPerDay(sources).entrySet()) {
                    Long kcal = StepMath.preferredCalories(e.getValue(), null);
                    if (kcal == null) continue;
                    extrasFor(out, e.getKey()).calories = kcal;
                }
            } catch (Throwable ignored) {
                // Optional: the server estimates calories from steps + weight.
            }
        }

        // Exercise sessions → active minutes (the aggregate is in milliseconds).
        if (has(context, PERMISSION_READ_EXERCISE)) {
            try {
                List<StepMath.SourceDays> sources = perSource(manager, first, today,
                        ExerciseSessionRecord.EXERCISE_DURATION_TOTAL, 20, MINUTES);
                for (Map.Entry<String, Long> e : StepMath.maxPerDay(sources).entrySet()) {
                    if (e.getValue() == null || e.getValue().longValue() <= 0L) continue;
                    extrasFor(out, e.getKey()).activeMin = e.getValue();
                }
            } catch (Throwable ignored) {
                // Optional.
            }
        }
        return out;
    }

    private static StepMath.DayExtras extrasFor(Map<String, StepMath.DayExtras> out, String key) {
        StepMath.DayExtras extras = out.get(key);
        if (extras == null) {
            extras = new StepMath.DayExtras();
            out.put(key, extras);
        }
        return extras;
    }

    /**
     * Blocking, NEVER throws: today's steps per local hour (always 24 values)
     * or null when they could not be read. Buckets are mapped by the local
     * hour they start in, so 23/25-hour DST days still give 24 values.
     *
     * <p>{@code packageName} is the app that won today's day total
     * ({@link StepTotals#winner}); using only its buckets is the same
     * "one source, never the sum" rule, and it makes the hourly chart add up
     * to exactly the number on the steps tile.
     */
    static long[] readTodayHours(Context context, String packageName) {
        long[] hours = hoursFrom(context, packageName);
        if (hours == null && packageName != null) return hoursFrom(context, null);
        if (hours != null && packageName != null && total(hours) <= 0L) {
            // The winner wrote a day total but no usable buckets: better the
            // merged profile than an empty chart.
            long[] merged = hoursFrom(context, null);
            if (merged != null && total(merged) > 0L) return merged;
        }
        return hours;
    }

    private static long[] hoursFrom(Context context, String packageName) {
        try {
            HealthConnectManager manager = manager(context);
            if (manager == null || !hasReadPermission(context)) return null;
            ZoneId zone = ZoneId.systemDefault();
            LocalDate today = LocalDate.now(zone);
            Instant start = today.atStartOfDay(zone).toInstant();
            Instant end = today.plusDays(1L).atStartOfDay(zone).toInstant();
            TimeInstantRangeFilter filter = new TimeInstantRangeFilter.Builder()
                    .setStartTime(start)
                    .setEndTime(end)
                    .build();
            AggregateRecordsRequest<Long> request =
                    requestFor(filter, StepsRecord.STEPS_COUNT_TOTAL, packageName);
            Waiter<List<AggregateRecordsGroupedByDurationResponse<Long>>> waiter = new Waiter<>();
            manager.aggregateGroupByDuration(request, Duration.ofHours(1), DIRECT, waiter);
            List<AggregateRecordsGroupedByDurationResponse<Long>> groups = waiter.await(20);
            if (groups == null) return null;
            long[] hours = new long[24];
            for (AggregateRecordsGroupedByDurationResponse<Long> group : groups) {
                if (group == null || group.getStartTime() == null) continue;
                Long value = group.get(StepsRecord.STEPS_COUNT_TOTAL);
                if (value == null || value.longValue() <= 0L) continue;
                java.time.ZonedDateTime local = group.getStartTime().atZone(zone);
                if (!local.toLocalDate().equals(today)) continue;
                hours[local.getHour()] += value.longValue();
            }
            return hours;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static long total(long[] values) {
        long sum = 0L;
        for (long value : values) sum += value;
        return sum;
    }

    // ------------------------------------------------------- data origins --

    /**
     * {@code [{package,label,todaySteps}]} for the bridge's status(), largest
     * first, or null when the writing apps are unknown (one source only, or
     * discovery failed — then the old merged total is what was uploaded).
     */
    private static String sourcesJson(Context context, List<StepMath.SourceDays> sources, String todayKey) {
        try {
            JSONArray array = new JSONArray();
            for (StepMath.SourceDays source : StepMath.orderByDay(sources, todayKey)) {
                if (source == null || source.pkg.isEmpty()) continue;
                JSONObject entry = new JSONObject();
                entry.put("package", source.pkg);
                entry.put("label", appLabel(context, source.pkg));
                entry.put("todaySteps", source.on(todayKey));
                array.put(entry);
            }
            return array.length() == 0 ? null : array.toString();
        } catch (Throwable ignored) {
            return null;
        }
    }

    /** An app's display name, or its package name when it is not visible to us. */
    static String appLabel(Context context, String pkg) {
        try {
            PackageManager packages = context.getPackageManager();
            CharSequence label = packages.getApplicationLabel(packages.getApplicationInfo(pkg, 0));
            String text = label == null ? "" : label.toString().trim();
            return text.isEmpty() ? pkg : text;
        } catch (Exception ignored) {
            // Not installed any more, or hidden by package visibility.
            return pkg;
        }
    }

    /**
     * Packages that contributed to {@code type} in this window, capped at
     * {@link #MAX_ORIGINS}, or empty when they cannot be discovered.
     *
     * <p>Uses the plain (ungrouped) aggregate on purpose:
     * {@code AggregateRecordsResponse.getDataOrigins(AggregationType)} is the
     * public framework accessor for the contributing origins.
     */
    private static <T> List<String> originsOf(HealthConnectManager manager, TimeRangeFilter filter,
                                              AggregationType<T> type, int timeoutSeconds) {
        List<String> out = new ArrayList<>();
        try {
            AggregateRecordsRequest<T> request = requestFor(filter, type, null);
            Waiter<AggregateRecordsResponse<T>> waiter = new Waiter<>();
            manager.aggregate(request, DIRECT, waiter);
            AggregateRecordsResponse<T> response = waiter.await(timeoutSeconds);
            if (response == null) return out;
            Set<DataOrigin> origins = response.getDataOrigins(type);
            if (origins == null) return out;
            for (DataOrigin origin : origins) {
                if (origin == null) continue;
                String pkg = origin.getPackageName();
                if (pkg == null || pkg.isEmpty() || out.contains(pkg)) continue;
                out.add(pkg);
                // A phone with a dozen writers must not make the sync crawl.
                if (out.size() >= MAX_ORIGINS) break;
            }
        } catch (Throwable ignored) {
            // Unknown origins → the caller keeps the old merged aggregate.
            out.clear();
        }
        return out;
    }

    /**
     * Per-day totals of every app that wrote {@code type}. Exactly one entry
     * (with an empty package name) means "could not split": that entry is the
     * plain merged aggregate this app has always used, so a failure anywhere
     * above degrades to the old behaviour instead of breaking the upload.
     */
    private static <T> List<StepMath.SourceDays> perSource(
            HealthConnectManager manager, LocalDate first, LocalDate today,
            AggregationType<T> type, int timeoutSeconds, ToLong<T> toLong) throws ReadException {
        List<StepMath.SourceDays> out = new ArrayList<>();
        List<String> origins = originsOf(manager, dayFilter(first, today), type, 20);
        if (origins.size() > 1) {
            boolean failed = false;
            for (String pkg : origins) {
                try {
                    out.add(new StepMath.SourceDays(pkg,
                            dayMap(aggregateByDay(manager, first, today, type, timeoutSeconds, pkg),
                                    type, toLong)));
                } catch (ReadException e) {
                    failed = true;
                } catch (RuntimeException e) {
                    failed = true;
                }
            }
            // A source we could not read might be the biggest one, and guessing
            // too low would cost someone the race: use the merged total instead.
            if (!failed) return out;
            out.clear();
        }
        String only = origins.size() == 1 ? origins.get(0) : "";
        out.add(new StepMath.SourceDays(only,
                dayMap(aggregateByDay(manager, first, today, type, timeoutSeconds, null), type, toLong)));
        return out;
    }

    // ---------------------------------------------------------- plumbing --

    private static final Executor DIRECT = new Executor() {
        @Override public void execute(Runnable command) {
            command.run();
        }
    };

    /** Aggregate value → the whole number the contract wants (or null). */
    private interface ToLong<T> {
        Long convert(T value);
    }

    private static final ToLong<Long> STEPS = new ToLong<Long>() {
        @Override public Long convert(Long value) {
            return value;
        }
    };

    private static final ToLong<Length> METRES = new ToLong<Length>() {
        @Override public Long convert(Length value) {
            return StepMath.clampOptional(Double.valueOf(value.getInMeters()), StepMath.MAX_DISTANCE_M);
        }
    };

    private static final ToLong<Energy> KCAL = new ToLong<Energy>() {
        @Override public Long convert(Energy value) {
            // Energy exposes only getInCalories() (small calories) — verified.
            return StepMath.kcalFromCalories(Double.valueOf(value.getInCalories()));
        }
    };

    private static final ToLong<Long> MINUTES = new ToLong<Long>() {
        @Override public Long convert(Long value) {
            return StepMath.minutesFromMillis(value);
        }
    };

    /** Turns the asynchronous OutcomeReceiver into a blocking call. */
    private static final class Waiter<R> implements OutcomeReceiver<R, HealthConnectException> {
        private final CountDownLatch done = new CountDownLatch(1);
        private final AtomicReference<R> result = new AtomicReference<>();
        private final AtomicReference<HealthConnectException> failure = new AtomicReference<>();

        @Override public void onResult(R value) {
            result.set(value);
            done.countDown();
        }

        @Override public void onError(HealthConnectException error) {
            failure.set(error);
            done.countDown();
        }

        R await(int seconds) throws ReadException {
            boolean finished;
            try {
                finished = done.await(seconds, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new ReadException("Health Connect read was interrupted", false);
            }
            if (!finished) throw new ReadException("Health Connect did not answer in time", false);
            HealthConnectException error = failure.get();
            if (error != null) {
                boolean security = error.getErrorCode() == HealthConnectException.ERROR_SECURITY;
                throw new ReadException(security
                        ? "Health Connect permission is missing"
                        : "Health Connect read failed: " + describe(error), security);
            }
            return result.get();
        }
    }

    private static LocalTimeRangeFilter dayFilter(LocalDate first, LocalDate today) {
        LocalDateTime start = first.atStartOfDay();
        LocalDateTime end = today.plusDays(1L).atStartOfDay();
        return new LocalTimeRangeFilter.Builder()
                .setStartTime(start)
                .setEndTime(end)
                .build();
    }

    /** One aggregation type, optionally restricted to a single writing app. */
    private static <T> AggregateRecordsRequest<T> requestFor(TimeRangeFilter filter,
                                                             AggregationType<T> type, String packageName) {
        AggregateRecordsRequest.Builder<T> builder = new AggregateRecordsRequest.Builder<T>(filter);
        builder.addAggregationType(type);
        if (packageName != null && !packageName.isEmpty()) {
            builder.addDataOriginsFilter(new DataOrigin.Builder().setPackageName(packageName).build());
        }
        return builder.build();
    }

    /** One aggregate per local calendar day, {@code first}…{@code today} inclusive. */
    private static <T> List<AggregateRecordsGroupedByPeriodResponse<T>> aggregateByDay(
            HealthConnectManager manager, LocalDate first, LocalDate today,
            AggregationType<T> type, int timeoutSeconds, String packageName) throws ReadException {
        AggregateRecordsRequest<T> request = requestFor(dayFilter(first, today), type, packageName);
        Waiter<List<AggregateRecordsGroupedByPeriodResponse<T>>> waiter = new Waiter<>();
        try {
            manager.aggregateGroupByPeriod(request, Period.ofDays(1), DIRECT, waiter);
        } catch (SecurityException e) {
            throw new ReadException("Health Connect permission is missing", true);
        } catch (RuntimeException e) {
            throw new ReadException("Health Connect read failed: " + describe(e), false);
        }
        return waiter.await(timeoutSeconds);
    }

    /** Grouped response → {@code dayKey → value}; days without data are absent. */
    private static <T> LinkedHashMap<String, Long> dayMap(
            List<AggregateRecordsGroupedByPeriodResponse<T>> groups,
            AggregationType<T> type, ToLong<T> toLong) {
        LinkedHashMap<String, Long> out = new LinkedHashMap<>();
        if (groups == null) return out;
        for (AggregateRecordsGroupedByPeriodResponse<T> group : groups) {
            if (group == null || group.getStartTime() == null) continue;
            T value = group.get(type);
            if (value == null) continue;
            Long converted = toLong.convert(value);
            if (converted == null) continue;
            out.put(StepMath.dayKey(group.getStartTime().toLocalDate()), converted);
        }
        return out;
    }

    private static String describe(Throwable t) {
        String message = t.getMessage();
        return message == null || message.isEmpty() ? t.getClass().getSimpleName() : message;
    }
}

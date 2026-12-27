package org.aerie.steprace;

import java.time.LocalDate;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Pure-Java helpers (NO Android imports) so they can be unit-tested on the
 * JVM: day keys, upload payload, server-origin checks.
 */
public final class StepMath {
    /** Server-side validation limits (see the StepRace contract). */
    public static final long MAX_STEPS = 200000L;
    public static final int MAX_DEVICE_CHARS = 80;
    /** How many local calendar days (including today) are read and uploaded. */
    public static final int WINDOW_DAYS = 35;
    /** Contract v2 §1 limits for the optional per-day fields. */
    public static final long MAX_DISTANCE_M = 300000L;
    public static final long MAX_CALORIES = 20000L;
    public static final long MAX_ACTIVE_MIN = 1440L;

    /**
     * Optional per-day values (contract v2 §1). A null field means "not
     * available" (no permission, no data, read failed) and is left out of the
     * payload so the server estimates it instead.
     */
    public static final class DayExtras {
        public Long distanceM;
        public Long calories;
        public Long activeMin;

        public boolean isEmpty() {
            return distanceM == null && calories == null && activeMin == null;
        }
    }

    /**
     * One writing app's per-day totals — a Health Connect "data origin", i.e.
     * the phone itself, a Galaxy watch, a CMF watch… An empty {@link #pkg}
     * marks the merged all-apps aggregate (used when the sources could not be
     * discovered).
     */
    public static final class SourceDays {
        public final String pkg;
        public final Map<String, Long> days;

        public SourceDays(String pkg, Map<String, Long> days) {
            this.pkg = pkg == null ? "" : pkg;
            this.days = days == null ? new LinkedHashMap<String, Long>() : days;
        }

        /** This app's value on {@code dayKey}; 0 when it wrote nothing. */
        public long on(String dayKey) {
            Long value = days.get(dayKey);
            return value == null || value.longValue() < 0L ? 0L : value.longValue();
        }
    }

    /**
     * The per-day best estimate across writing apps: the LARGEST single app,
     * NEVER their sum.
     *
     * <p>A phone, a Galaxy watch and a CMF watch all count the same walk and
     * all write it into Health Connect, so adding them up counts every step
     * two or three times.
     * Whichever device was worn the most measured the most of the day, so its
     * own total is the closest single truth — and a maximum can never be more
     * than the largest device actually recorded.
     *
     * <p>Days no app reported stay absent, so an empty Health Connect never
     * overwrites stored history with zeros.
     */
    public static LinkedHashMap<String, Long> maxPerDay(List<SourceDays> sources) {
        LinkedHashMap<String, Long> out = new LinkedHashMap<>();
        if (sources == null) return out;
        for (SourceDays source : sources) {
            if (source == null) continue;
            for (Map.Entry<String, Long> e : source.days.entrySet()) {
                if (e.getKey() == null || e.getValue() == null) continue;
                long value = e.getValue().longValue();
                if (value < 0L) continue;
                Long current = out.get(e.getKey());
                if (current == null || value > current.longValue()) {
                    out.put(e.getKey(), Long.valueOf(value));
                }
            }
        }
        return out;
    }

    /**
     * Package of the app whose own total is the largest on {@code dayKey}, or
     * null when that is unknown (no data, or a merged aggregate). Ties go to
     * the first source.
     */
    public static String bestSource(List<SourceDays> sources, String dayKey) {
        String best = null;
        long most = 0L;
        if (sources == null) return null;
        for (SourceDays source : sources) {
            if (source == null || source.pkg.isEmpty()) continue;
            long value = source.on(dayKey);
            if (value > most) {
                most = value;
                best = source.pkg;
            }
        }
        return best;
    }

    /** The sources, largest on {@code dayKey} first (for the status() report). */
    public static List<SourceDays> orderByDay(List<SourceDays> sources, final String dayKey) {
        List<SourceDays> out = new ArrayList<>();
        if (sources == null) return out;
        for (SourceDays source : sources) {
            if (source != null) out.add(source);
        }
        Collections.sort(out, new Comparator<SourceDays>() {
            @Override public int compare(SourceDays a, SourceDays b) {
                return Long.compare(b.on(dayKey), a.on(dayKey));
            }
        });
        return out;
    }

    /**
     * Which energy value may be uploaded as "calories burned": ONLY activity
     * energy.
     *
     * <p>{@code TotalCaloriesBurnedRecord} is whole-day expenditure — basal
     * metabolism plus activity — which is why every family member showed the
     * same ~1,650 kcal every single day. That is not what the game means, and
     * subtracting a basal estimate would only invent a number, so when there
     * is no activity energy the field is dropped (null) and the server
     * estimates it from steps + weight instead.
     */
    public static Long preferredCalories(Long activeKcal, Long totalKcal) {
        if (activeKcal == null || activeKcal.longValue() <= 0L) return null;
        return clampOptional(Double.valueOf(activeKcal.longValue()), MAX_CALORIES);
    }

    private StepMath() { }

    /** Local calendar date as the contract's {@code YYYY-MM-DD} key. */
    public static String dayKey(int year, int month, int day) {
        return String.format(Locale.ROOT, "%04d-%02d-%02d", year, month, day);
    }

    public static String dayKey(LocalDate date) {
        return dayKey(date.getYear(), date.getMonthValue(), date.getDayOfMonth());
    }

    /** A missing aggregate means "no steps"; the server accepts 0…200000. */
    public static long clampSteps(Long value) {
        if (value == null) return 0L;
        long v = value.longValue();
        if (v < 0L) return 0L;
        if (v > MAX_STEPS) return MAX_STEPS;
        return v;
    }

    /**
     * Decide which days are uploaded. The server REPLACES stored totals, so an
     * empty Health Connect (new phone, cleared data, watch not synced yet) must
     * never overwrite real history with zeros: zero days are dropped, except
     * today, which is always sent so the server sees a fresh sync.
     */
    public static LinkedHashMap<String, Long> selectDays(Map<String, Long> totals, String todayKey) {
        LinkedHashMap<String, Long> out = new LinkedHashMap<>();
        for (Map.Entry<String, Long> e : totals.entrySet()) {
            long steps = clampSteps(e.getValue());
            if (steps > 0L || e.getKey().equals(todayKey)) out.put(e.getKey(), Long.valueOf(steps));
        }
        return out;
    }

    /**
     * Optional value → contract range, or null when it must be omitted
     * (missing, NaN/infinite or negative). Too-large values are capped so one
     * odd reading can never make the server reject the whole upload.
     */
    public static Long clampOptional(Double value, long max) {
        if (value == null) return null;
        double v = value.doubleValue();
        if (Double.isNaN(v) || Double.isInfinite(v) || v < 0d) return null;
        long rounded = Math.round(v);
        return Long.valueOf(rounded > max ? max : rounded);
    }

    /** Health Connect reports energy in (small) calories; the contract wants kcal. */
    /** Health Connect Energy exposes only getInCalories() (small calories) — verified
     *  against the SDK: there is no kilocalorie accessor, so scale by 1000 here. */
    public static Long kcalFromCalories(Double calories) {
        if (calories == null) return null;
        return clampOptional(Double.valueOf(calories.doubleValue() / 1000d), MAX_CALORIES);
    }

    /** Exercise duration aggregate (milliseconds) → whole minutes. */
    public static Long minutesFromMillis(Long millis) {
        if (millis == null) return null;
        return clampOptional(Double.valueOf(Math.floor(millis.longValue() / 60000d)), MAX_ACTIVE_MIN);
    }

    /** Body of {@code PUT /api/steps/days} (v1 shape: steps only). */
    public static String buildPayload(Map<String, Long> days, String device) {
        return buildPayload(days, null, null, null, device);
    }

    /**
     * Body of {@code PUT /api/steps/days} with the optional v2 fields:
     * {@code extras} per day key (only for days that are uploaded anyway) and
     * {@code hours} — exactly 24 step counts — on the entry for
     * {@code todayKey}. Anything missing or malformed is simply left out.
     */
    public static String buildPayload(Map<String, Long> days, Map<String, DayExtras> extras,
                                      String todayKey, long[] hours, String device) {
        StringBuilder sb = new StringBuilder(64 + days.size() * 80);
        sb.append("{\"days\":[");
        boolean first = true;
        for (Map.Entry<String, Long> e : days.entrySet()) {
            if (!first) sb.append(',');
            first = false;
            sb.append("{\"day\":").append(jsonString(e.getKey()))
                    .append(",\"steps\":").append(clampSteps(e.getValue()));
            DayExtras x = extras == null ? null : extras.get(e.getKey());
            if (x != null) {
                appendOptional(sb, "distanceM", x.distanceM, MAX_DISTANCE_M);
                appendOptional(sb, "calories", x.calories, MAX_CALORIES);
                appendOptional(sb, "activeMin", x.activeMin, MAX_ACTIVE_MIN);
            }
            if (hours != null && hours.length == 24 && e.getKey().equals(todayKey)) {
                sb.append(",\"hours\":[");
                for (int h = 0; h < 24; h++) {
                    if (h > 0) sb.append(',');
                    sb.append(clampSteps(Long.valueOf(hours[h])));
                }
                sb.append(']');
            }
            sb.append('}');
        }
        sb.append("],\"source\":\"health-connect\"");
        String d = device == null ? "" : device.trim();
        if (d.length() > MAX_DEVICE_CHARS) d = d.substring(0, MAX_DEVICE_CHARS);
        if (!d.isEmpty()) sb.append(",\"device\":").append(jsonString(d));
        sb.append('}');
        return sb.toString();
    }

    private static void appendOptional(StringBuilder sb, String name, Long value, long max) {
        if (value == null || value.longValue() < 0L) return;
        sb.append(",\"").append(name).append("\":").append(Math.min(value.longValue(), max));
    }

    /**
     * Notification deep link → page fragment. Only short lower-case words are
     * accepted so an Intent extra can never inject anything into the URL.
     */
    public static String safeTab(String raw) {
        if (raw == null) return null;
        String t = raw.trim().toLowerCase(Locale.ROOT);
        if (t.startsWith("#")) t = t.substring(1);
        if (t.isEmpty() || t.length() > 16) return null;
        for (int i = 0; i < t.length(); i++) {
            char c = t.charAt(i);
            if (c < 'a' || c > 'z') return null;
        }
        return t;
    }

    /** Bridge vibrate(): 1…400 ms whatever the page asks for. */
    public static long clampVibrationMs(int ms) {
        if (ms < 1) return 1L;
        if (ms > 400) return 400L;
        return ms;
    }

    /**
     * True when a file input's {@code accept} list asks for images
     * ({@code image/*}, {@code image/png}, {@code .jpg} …).
     */
    public static boolean acceptsImages(String[] acceptTypes) {
        if (acceptTypes == null) return false;
        for (String raw : acceptTypes) {
            if (raw == null) continue;
            for (String part : raw.split(",")) {
                String t = part.trim().toLowerCase(Locale.ROOT);
                if (t.startsWith("image/") || t.equals(".jpg") || t.equals(".jpeg") || t.equals(".png")
                        || t.equals(".webp") || t.equals(".heic") || t.equals(".heif") || t.equals(".gif")) {
                    return true;
                }
            }
        }
        return false;
    }

    /** Widget progress bar position, 0…1000. */
    public static int progressPermille(long steps, long goal) {
        if (goal <= 0L || steps <= 0L) return 0;
        if (steps >= goal) return 1000;
        return (int) (steps * 1000L / goal);
    }

    /**
     * Competition rank of {@code mine} among today's totals: 1 + the number of
     * strictly higher totals (ties share a rank).
     */
    public static int rankOf(long mine, long[] all) {
        int rank = 1;
        if (all != null) {
            for (long other : all) {
                if (other > mine) rank++;
            }
        }
        return rank;
    }

    public static String jsonString(String s) {
        StringBuilder sb = new StringBuilder(s.length() + 2);
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"') sb.append("\\\"");
            else if (c == '\\') sb.append("\\\\");
            else if (c == '\n') sb.append("\\n");
            else if (c == '\r') sb.append("\\r");
            else if (c == '\t') sb.append("\\t");
            else if (c < 0x20) sb.append(String.format(Locale.ROOT, "\\u%04x", (int) c));
            else sb.append(c);
        }
        sb.append('"');
        return sb.toString();
    }

    /**
     * {@code scheme://host[:port]} of an http(s) URL — lower-cased, default
     * ports removed — or null for anything else (about:blank, data:, file:…).
     */
    public static String originOf(String url) {
        if (url == null) return null;
        String u = url.trim();
        int schemeEnd = u.indexOf("://");
        if (schemeEnd <= 0) return null;
        String scheme = u.substring(0, schemeEnd).toLowerCase(Locale.ROOT);
        boolean http = scheme.equals("http");
        boolean https = scheme.equals("https");
        if (!http && !https) return null;
        int start = schemeEnd + 3;
        int end = u.length();
        for (int i = start; i < u.length(); i++) {
            char c = u.charAt(i);
            if (c == '/' || c == '?' || c == '#' || c == '\\') { end = i; break; }
        }
        String authority = u.substring(start, end);
        int at = authority.lastIndexOf('@');
        if (at >= 0) authority = authority.substring(at + 1);
        if (authority.isEmpty()) return null;
        String host;
        String port = "";
        if (authority.startsWith("[")) {
            int close = authority.indexOf(']');
            if (close < 0) return null;
            host = authority.substring(0, close + 1);
            String rest = authority.substring(close + 1);
            if (rest.startsWith(":")) port = rest.substring(1);
            else if (!rest.isEmpty()) return null;
        } else {
            int colon = authority.lastIndexOf(':');
            if (colon >= 0) {
                host = authority.substring(0, colon);
                port = authority.substring(colon + 1);
            } else {
                host = authority;
            }
        }
        host = host.toLowerCase(Locale.ROOT);
        if (host.isEmpty()) return null;
        for (int i = 0; i < host.length(); i++) {
            char c = host.charAt(i);
            boolean ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
                    || c == '.' || c == '-' || c == '_' || c == '[' || c == ']' || c == ':';
            if (!ok) return null;
        }
        int p = -1;
        if (!port.isEmpty()) {
            try { p = Integer.parseInt(port); } catch (NumberFormatException e) { return null; }
            if (p < 1 || p > 65535) return null;
        }
        if ((http && p == 80) || (https && p == 443)) p = -1;
        return scheme + "://" + host + (p > 0 ? ":" + p : "");
    }

    /**
     * Turn what the user typed into a base URL without a trailing slash, or
     * null when it is not usable. Without a scheme, LAN-looking hosts get
     * http:// and everything else https://.
     */
    public static String normalizeBase(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        if (s.isEmpty()) return null;
        if (!s.contains("://")) {
            String probe = originOf("http://" + s);
            if (probe == null) return null;
            String host = probe.substring("http://".length());
            if (!host.startsWith("[")) {
                int colon = host.lastIndexOf(':');
                if (colon >= 0) host = host.substring(0, colon);
            }
            s = (looksLocal(host) ? "http://" : "https://") + s;
        }
        return originOf(s);
    }

    static boolean looksLocal(String host) {
        if (host.startsWith("[")) return true;
        if (host.equals("localhost") || host.endsWith(".local") || host.endsWith(".lan")
                || host.endsWith(".home.arpa") || host.indexOf('.') < 0) return true;
        return host.matches("\\d{1,3}(\\.\\d{1,3}){3}");
    }

    /** True when {@code url} belongs to one of the configured server bases. */
    public static boolean originAllowed(String url, Collection<String> bases) {
        String origin = originOf(url);
        if (origin == null || bases == null) return false;
        for (String base : bases) {
            if (origin.equals(originOf(base))) return true;
        }
        return false;
    }

    /** De-duplicated, order-preserving list of normalized bases; plain-http
     *  (LAN) addresses first because they are the fast path at home. */
    public static List<String> orderBases(Collection<String> candidates) {
        List<String> lan = new ArrayList<>();
        List<String> other = new ArrayList<>();
        for (String c : candidates) {
            String n = normalizeBase(c);
            if (n == null || lan.contains(n) || other.contains(n)) continue;
            if (n.startsWith("http://")) lan.add(n); else other.add(n);
        }
        lan.addAll(other);
        return lan;
    }
}

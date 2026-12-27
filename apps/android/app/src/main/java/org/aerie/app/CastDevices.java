package org.aerie.app;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Pure (Android-free, unit-tested) part of finding Cast devices: what a device
 * says about itself, which addresses may be used, and what the page gets to see.
 */
final class CastDevices {
    private CastDevices() { }

    static final int CAST_PORT = 8009;
    static final int MAX_DEVICES = 64;
    private static final int CAPABILITY_SCREEN = 1;
    private static final int CAPABILITY_GROUP = 1 << 5;
    private static final String GROUP_MODEL = "Google Cast Group";

    static final class Device {
        final String id;
        final String name;
        final String model;
        /** null = the device did not say. */
        final Boolean screen;
        final String host;
        final int port;

        Device(String id, String name, String model, Boolean screen, String host, int port) {
            this.id = id;
            this.name = name;
            this.model = model;
            this.screen = screen;
            this.host = host;
            this.port = port;
        }
    }

    // ---- mDNS ----

    /** null for a group of speakers (its leader announces it next to itself) and
     *  for an address that casting may not use. */
    static Device fromTxt(String serviceName, String host, int port, Map<String, byte[]> txt) {
        if (!localAddress(host) || port < 1 || port > 65535) return null;
        String model = text(txt, "md");
        Integer capabilities = null;
        try { capabilities = Integer.valueOf(text(txt, "ca")); } catch (NumberFormatException ignored) { }
        if (GROUP_MODEL.equals(model)
                || capabilities != null && (capabilities & CAPABILITY_GROUP) != 0) return null;
        String id = text(txt, "id");
        if (!id.matches("[A-Za-z0-9._-]{1,64}")) id = host + ":" + port;
        String name = text(txt, "fn");
        // "Chromecast-Ultra-0123456789abcdef0123456789abcdef" is what is left without it.
        if (name.isEmpty()) name = clean(serviceName).replaceAll("-[0-9a-fA-F]{32}$", "");
        return new Device(id, nameOr(name, host), model,
                capabilities == null ? null : (capabilities & CAPABILITY_SCREEN) != 0, host, port);
    }

    private static String text(Map<String, byte[]> txt, String key) {
        if (txt != null) for (Map.Entry<String, byte[]> entry : txt.entrySet()) {
            if (key.equalsIgnoreCase(entry.getKey()) && entry.getValue() != null)
                return clean(new String(entry.getValue(), StandardCharsets.UTF_8));
        }
        return "";
    }

    private static String clean(String value) {
        if (value == null) return "";
        String line = value.replaceAll("\\p{Cntrl}+", " ").trim();
        return line.length() > 100 ? line.substring(0, 100) : line;
    }

    private static String nameOr(String name, String host) {
        return name.isEmpty() ? "Cast device (" + host + ")" : name;
    }

    // ---- http://device:8008/setup/eureka_info ----

    /** The Cast port is open here. body is the answer, or null when none came:
     *  then it is still offered, only without a name. null for a group. */
    static Device fromEureka(String host, int port, String body) {
        if (!localAddress(host)) return null;
        Object info = null;
        try { if (body != null) info = new Json(body).read(); } catch (RuntimeException ignored) { }
        Object details = member(info, "device_info");
        Object model = member(details, "model_name");
        Object name = member(info, "name");
        Object screen = member(member(details, "capabilities"), "display_supported");
        String modelText = model instanceof String ? clean((String) model) : "";
        if (GROUP_MODEL.equals(modelText)) return null;
        return new Device(host + ":" + port, nameOr(name instanceof String ? clean((String) name) : "", host),
                modelText, screen instanceof Boolean ? (Boolean) screen : null, host, port);
    }

    private static Object member(Object object, String key) {
        return object instanceof Map ? ((Map<?, ?>) object).get(key) : null;
    }

    /** org.json exists only on a device, and the facts above need tests on the JVM. */
    private static final class Json {
        private final String text;
        private int at;
        private int depth;

        Json(String text) { this.text = text; }

        Object read() {
            char c = next();
            if (c == '"') return string();
            if (c == '{' || c == '[') {
                if (++depth > 32) throw new IllegalArgumentException("too deep");
                Object value = c == '{' ? object() : array();
                depth--;
                return value;
            }
            int start = at - 1;
            while (at < text.length() && ",]} \t\r\n".indexOf(text.charAt(at)) < 0) at++;
            String word = text.substring(start, at);
            if ("true".equals(word) || "false".equals(word)) return Boolean.valueOf(word);
            return "null".equals(word) ? null : Double.valueOf(word);
        }

        private char next() {
            while (Character.isWhitespace(text.charAt(at))) at++;
            return text.charAt(at++);
        }

        private void expect(char wanted) {
            if (next() != wanted) throw new IllegalArgumentException("expected " + wanted);
        }

        private boolean endsWith(char end) {
            char c = next();
            if (c != end && c != ',') throw new IllegalArgumentException("expected " + end);
            return c == end;
        }

        private Map<String, Object> object() {
            Map<String, Object> out = new HashMap<>();
            if (next() == '}') return out;
            at--;
            do {
                expect('"');
                String key = string();
                expect(':');
                out.put(key, read());
            } while (!endsWith('}'));
            return out;
        }

        private List<Object> array() {
            List<Object> out = new ArrayList<>();
            if (next() == ']') return out;
            at--;
            do out.add(read()); while (!endsWith(']'));
            return out;
        }

        private String string() {
            StringBuilder out = new StringBuilder();
            for (;;) {
                char c = text.charAt(at++);
                if (c == '"') return out.toString();
                if (c != '\\') { out.append(c); continue; }
                c = text.charAt(at++);
                int plain = "bfnrt".indexOf(c);
                if (c == 'u') {
                    out.append((char) Integer.parseInt(text.substring(at, at + 4), 16));
                    at += 4;
                } else out.append(plain < 0 ? c : "\b\f\n\r\t".charAt(plain));
            }
        }
    }

    // ---- Addresses ----

    /** IPv4 as a number, or -1. Never resolves a name. */
    static long ipv4(String value) {
        if (value == null || !value.matches("\\d{1,3}(\\.\\d{1,3}){3}")) return -1;
        long out = 0;
        for (String part : value.split("\\.")) {
            int octet = Integer.parseInt(part);
            if (octet > 255) return -1;
            out = out << 8 | octet;
        }
        return out;
    }

    private static String text(long ip) {
        return (ip >> 24 & 255) + "." + (ip >> 16 & 255) + "." + (ip >> 8 & 255) + "." + (ip & 255);
    }

    /** RFC 1918 or link-local: the page may never reach the internet or the phone itself this way. */
    static boolean localAddress(String host) {
        long ip = ipv4(host);
        return ip >= 0 && (ip >> 24 == 10
                || ip >> 20 == (172 << 4 | 1)
                || ip >> 16 == (192 << 8 | 168)
                || ip >> 16 == (169 << 8 | 254));
    }

    /** Every other address in the phone's network, without the ones in skip. A larger
     *  network is cut down to the /24 around the phone. */
    static List<String> sweepRange(String own, int prefix, Set<String> skip) {
        List<String> out = new ArrayList<>();
        if (!localAddress(own) || prefix < 0 || prefix > 30) return out;
        long ip = ipv4(own);
        int size = 1 << 32 - Math.max(24, prefix);
        long first = ip & -size;
        for (long other = first + 1; other < first + size - 1; other++)
            if (other != ip && !skip.contains(text(other))) out.add(text(other));
        return out;
    }

    // ---- The list for the page ----

    /** One device per address. What a device announced itself (mDNS) replaces what
     *  the sweep made of it. False when nothing changed. */
    static boolean add(LinkedHashMap<String, Device> byHost, Device device) {
        if (device == null) return false;
        Device before = byHost.get(device.host);
        if (before == null ? byHost.size() >= MAX_DEVICES
                : !before.id.equals(before.host + ":" + before.port) || before.id.equals(device.id)) return false;
        byHost.put(device.host, device);
        return true;
    }

    /** What the page calls a device. The bridge can be called from every frame in the page, but
     *  only the page itself gets the list; "192.168.1.20:8009" could be guessed without it. */
    static String pageId(byte[] secret, String id) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret, "HmacSHA256"));
            byte[] hash = mac.doFinal(id.getBytes(StandardCharsets.UTF_8));
            StringBuilder out = new StringBuilder();
            for (int i = 0; i < 16; i++) out.append(String.format(Locale.ROOT, "%02x", hash[i]));
            return out.toString();
        } catch (GeneralSecurityException impossible) { throw new IllegalStateException(impossible); }
    }

    static String json(boolean done, Collection<Device> devices, byte[] idSecret) {
        StringBuilder out = new StringBuilder("{\"done\":").append(done).append(",\"devices\":[");
        String separator = "";
        for (Device device : devices) {
            out.append(separator).append("{\"id\":").append(quote(pageId(idSecret, device.id)))
                    .append(",\"name\":").append(quote(device.name))
                    .append(",\"model\":").append(quote(device.model))
                    .append(",\"screen\":").append(device.screen).append('}');
            separator = ",";
        }
        return out.append("]}").toString();
    }

    /** Safe inside a script too: a device chooses its own name. */
    static String quote(String value) {
        StringBuilder out = new StringBuilder("\"");
        for (char c : value.toCharArray()) {
            if (c < 0x20 || c > 0x7e || c == '"' || c == '\\' || c == '<')
                out.append(String.format(Locale.ROOT, "\\u%04x", (int) c));
            else out.append(c);
        }
        return out.append('"').toString();
    }
}

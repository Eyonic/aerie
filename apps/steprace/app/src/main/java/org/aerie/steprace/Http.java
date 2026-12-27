package org.aerie.steprace;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Minimal blocking JSON-over-HTTP helper. Call from a background thread. */
final class Http {
    private static final int MAX_BODY_BYTES = 64 * 1024;

    static final class Response {
        final int code;
        final String body;
        final String location;

        Response(int code, String body, String location) {
            this.code = code;
            this.body = body;
            this.location = location;
        }
    }

    private Http() { }

    static Response request(String method, String url, String authorization, String jsonBody,
                            int connectTimeoutMs, int readTimeoutMs) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        try {
            c.setConnectTimeout(connectTimeoutMs);
            c.setReadTimeout(readTimeoutMs);
            // Never carry an Authorization header to wherever a redirect points.
            c.setInstanceFollowRedirects(false);
            c.setUseCaches(false);
            c.setRequestMethod(method);
            c.setRequestProperty("Accept", "application/json");
            c.setRequestProperty("User-Agent", "StepRace-Android/" + BuildConfig.VERSION_NAME);
            if (authorization != null) c.setRequestProperty("Authorization", authorization);
            if (jsonBody != null) {
                byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json");
                c.setFixedLengthStreamingMode(bytes.length);
                OutputStream os = c.getOutputStream();
                try {
                    os.write(bytes);
                } finally {
                    os.close();
                }
            }
            int code = c.getResponseCode();
            InputStream in = null;
            try {
                in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            } catch (IOException ignored) {
                // No readable body; the status code is what matters.
            }
            String body = readCapped(in);
            return new Response(code, body, c.getHeaderField("Location"));
        } finally {
            c.disconnect();
        }
    }

    private static String readCapped(InputStream in) {
        if (in == null) return "";
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        try {
            while (out.size() < MAX_BODY_BYTES) {
                int n = in.read(buf, 0, Math.min(buf.length, MAX_BODY_BYTES - out.size()));
                if (n <= 0) break;
                out.write(buf, 0, n);
            }
        } catch (IOException ignored) {
            // Use what was read.
        } finally {
            try { in.close(); } catch (IOException ignored) { }
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }
}

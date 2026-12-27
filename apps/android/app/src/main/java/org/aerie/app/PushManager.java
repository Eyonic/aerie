package org.aerie.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.service.notification.StatusBarNotification;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.TimeUnit;

/**
 * Off-app notifications without Google services: a 15-minute WorkManager job
 * asks the Aerie server for already policy-approved items (the server applies
 * categories, quiet hours, daily caps and coalescing) and posts them on one
 * Android channel per category. Existing/old notifications are never pushed:
 * the server starts a newly registered device's cursor at "now".
 */
final class PushManager {
    static final String EXTRA_LINK = "aerie_push_link";
    static final String PERIODIC_WORK = "aerie-push-poll";
    private static final String NOW_WORK = "aerie-push-now";
    private static final String PREFS = "aerie";
    static final String K_DEVICE = "push_device_id";
    static final String K_CURSOR = "push_cursor";
    static final String K_DISABLED = "push_disabled";
    static final String K_ASKED = "push_perm_asked";
    static final String K_REQUESTED = "push_perm_requested";
    static final String K_FAILS = "push_fail_count";
    static final String K_LAST = "push_last_attempt";
    private static final int SUMMARY_ID = 4999;
    private static final int TIMEOUT_MS = 10_000;
    private static final int MAX_RESPONSE = 128 * 1024;

    enum Outcome { OK, NO_TOKEN, AUTH, GONE, NETWORK, SERVER }

    /** Set from MainActivity.onResume/onPause: the web UI shows notifications itself. */
    static volatile boolean appInForeground;

    private PushManager() { }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static void schedule(Context context) {
        Context app = context.getApplicationContext();
        try {
            Constraints constraints = new Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED).build();
            PeriodicWorkRequest periodic = new PeriodicWorkRequest.Builder(PushWorker.class, 15, TimeUnit.MINUTES)
                    .setConstraints(constraints).addTag(PERIODIC_WORK).build();
            WorkManager.getInstance(app)
                    .enqueueUniquePeriodicWork(PERIODIC_WORK, ExistingPeriodicWorkPolicy.UPDATE, periodic);
        } catch (Exception ignored) { /* WorkManager unavailable: nothing to deliver with */ }
    }

    /** One immediate pass (after enabling), still subject to network constraints. */
    static void pollSoon(Context context) {
        try {
            Constraints constraints = new Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED).build();
            OneTimeWorkRequest now = new OneTimeWorkRequest.Builder(PushWorker.class)
                    .setConstraints(constraints).addTag(NOW_WORK).build();
            WorkManager.getInstance(context.getApplicationContext())
                    .enqueueUniqueWork(NOW_WORK, ExistingWorkPolicy.KEEP, now);
        } catch (Exception ignored) { }
    }

    static boolean osAllows(Context context) {
        try { return NotificationManagerCompat.from(context).areNotificationsEnabled(); }
        catch (Exception ignored) { return false; }
    }

    static boolean permissionGranted(Context context) {
        return Build.VERSION.SDK_INT < 33
                || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
    }

    /** JSON for the web Settings page and the polite in-app prompt. */
    static String statusJson(Context context, boolean canAskAgain) {
        SharedPreferences p = prefs(context);
        String permission;
        if (osAllows(context)) permission = "granted";
        else if (Build.VERSION.SDK_INT >= 33 && !permissionGranted(context)
                && (!p.getBoolean(K_REQUESTED, false) || canAskAgain)) permission = "prompt";
        else permission = "denied";
        try {
            String id = p.getString(K_DEVICE, null);
            return new JSONObject()
                    .put("supported", true)
                    .put("registered", id != null)
                    .put("deviceId", id == null ? JSONObject.NULL : id)
                    .put("permission", permission)
                    .put("asked", p.getBoolean(K_ASKED, false))
                    .put("disabled", p.getBoolean(K_DISABLED, false))
                    .toString();
        } catch (Exception ignored) { return "{\"supported\":true}"; }
    }

    static void setEnabledByUser(Context context) {
        prefs(context).edit().putBoolean(K_DISABLED, false).putBoolean(K_ASKED, true)
                .putInt(K_FAILS, 0).remove(K_LAST).apply();
    }

    static void promptDismissed(Context context) {
        prefs(context).edit().putBoolean(K_ASKED, true).apply();
    }

    static void markPermissionRequested(Context context) {
        prefs(context).edit().putBoolean(K_REQUESTED, true).putBoolean(K_ASKED, true).apply();
    }

    /** Explicit "turn off on this phone": remove the server registration too. */
    static synchronized void disable(Context context) {
        SharedPreferences p = prefs(context);
        String id = p.getString(K_DEVICE, null);
        p.edit().putBoolean(K_DISABLED, true).remove(K_DEVICE).remove(K_CURSOR).apply();
        if (id == null) return;
        for (String server : ServerEndpointResolver.candidates(context, null)) {
            String token = DeviceAuthClient.validToken(context, server);
            if (token == null || token.isEmpty()) return;
            try {
                request("DELETE", server + "/api/notifications/devices/" + URLEncoder.encode(id, "UTF-8"), token, null);
                return;
            } catch (IOException unreachable) { /* try the next origin */ }
            catch (Exception ignored) { return; }
        }
    }

    /** Must run off the UI thread. Registers when needed, fetches and posts. */
    static synchronized Outcome pollOnce(Context context) {
        SharedPreferences p = prefs(context);
        if (p.getBoolean(K_DISABLED, false)) return Outcome.OK;
        List<String> servers = ServerEndpointResolver.candidates(context, null);
        if (servers.isEmpty()) return Outcome.NO_TOKEN;
        boolean sawResponse = false;
        for (String server : servers) {
            String token = DeviceAuthClient.validToken(context, server);
            if (token == null || token.isEmpty()) return Outcome.NO_TOKEN;
            try {
                String deviceId = p.getString(K_DEVICE, null);
                if (deviceId == null) {
                    Response reg = request("POST", server + "/api/notifications/devices", token, new JSONObject()
                            .put("kind", "android")
                            .put("name", PushPolicy.deviceName(Build.MANUFACTURER, Build.MODEL)));
                    if (reg.status == 401 || reg.status == 403) return Outcome.AUTH;
                    if (reg.status < 200 || reg.status >= 300) { sawResponse = true; continue; }
                    JSONObject device = reg.json.optJSONObject("device");
                    String id = device == null ? null : device.optString("id", null);
                    long cursor = PushPolicy.parseCursor(reg.json.opt("cursor"));
                    if (id == null || !id.matches("^[A-Za-z0-9_-]{1,96}$") || cursor < 0) return Outcome.SERVER;
                    p.edit().putString(K_DEVICE, id).putLong(K_CURSOR, cursor).apply();
                    deviceId = id;
                }
                long cursor = p.getLong(K_CURSOR, 0);
                Response res = request("GET", server + "/api/notifications/push?device="
                        + URLEncoder.encode(deviceId, "UTF-8") + "&since=" + cursor, token, null);
                if (res.status == 410) {
                    // Removed in Settings: stay off until the user enables it again here.
                    p.edit().remove(K_DEVICE).remove(K_CURSOR).putBoolean(K_DISABLED, true).apply();
                    return Outcome.GONE;
                }
                if (res.status == 401 || res.status == 403) return Outcome.AUTH;
                if (res.status < 200 || res.status >= 300) { sawResponse = true; continue; }
                long next = PushPolicy.parseCursor(res.json.opt("cursor"));
                JSONArray items = res.json.optJSONArray("items");
                // Foreground: the web UI already shows these in-app; just catch up.
                if (!appInForeground && items != null && items.length() > 0 && osAllows(context)) post(context, items);
                if (next >= 0) p.edit().putLong(K_CURSOR, PushPolicy.advance(cursor, next)).apply();
                return Outcome.OK;
            } catch (IOException unreachable) {
                // This origin is unreachable from the current network; try the next.
            } catch (Exception malformed) {
                return Outcome.SERVER;
            }
        }
        return sawResponse ? Outcome.SERVER : Outcome.NETWORK;
    }

    static void ensureChannel(Context context, String category) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        String id = PushPolicy.channelId(category);
        if (manager == null || manager.getNotificationChannel(id) != null) return;
        String cat = PushPolicy.category(category);
        int importance = "account".equals(cat) || "system".equals(cat)
                ? NotificationManager.IMPORTANCE_HIGH : NotificationManager.IMPORTANCE_DEFAULT;
        NotificationChannel channel = new NotificationChannel(id, PushPolicy.channelName(cat), importance);
        channel.setShowBadge(true);
        manager.createNotificationChannel(channel);
    }

    private static void post(Context context, JSONArray items) {
        NotificationManagerCompat compat = NotificationManagerCompat.from(context);
        String lastChannel = null;
        int posted = 0;
        for (int i = 0; i < items.length() && i < 20; i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null) continue;
            long seq = item.optLong("seq", -1);
            String title = PushPolicy.clip(item.optString("title", ""), 120);
            if (seq < 0 || title.isEmpty()) continue;
            String body = PushPolicy.clip(item.isNull("body") ? "" : item.optString("body", ""), 400);
            String link = item.isNull("link") ? null : item.optString("link", null);
            if (!PushPolicy.validLink(link)) link = null;
            String category = PushPolicy.category(item.optString("category", ""));
            ensureChannel(context, category);
            String channel = PushPolicy.channelId(category);
            int id = PushPolicy.notificationId(seq);
            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, channel)
                    .setSmallIcon(R.drawable.ic_aerie_car)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                    .setAutoCancel(true)
                    .setGroup(PushPolicy.GROUP)
                    .setWhen(item.optLong("ts", System.currentTimeMillis()))
                    .setShowWhen(true)
                    .setPriority("account".equals(category) ? NotificationCompat.PRIORITY_HIGH : NotificationCompat.PRIORITY_DEFAULT)
                    .setContentIntent(openIntent(context, link, id));
            int count = item.optInt("count", 1);
            if (count > 1) builder.setNumber(count);
            try { compat.notify(id, builder.build()); posted++; lastChannel = channel; }
            catch (SecurityException revoked) { return; }
        }
        if (posted > 0) summarize(context, lastChannel);
    }

    /** Android bundles children automatically on 7+, but only a summary keeps
     *  them grouped reliably; add one when more than one of ours is showing. */
    private static void summarize(Context context, String channel) {
        if (Build.VERSION.SDK_INT < 24) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        int visible = 0;
        try {
            for (StatusBarNotification active : manager.getActiveNotifications()) {
                if (active.getId() != SUMMARY_ID && PushPolicy.GROUP.equals(active.getNotification().getGroup())) visible++;
            }
        } catch (Exception ignored) { return; }
        if (visible < 2) return;
        Notification summary = new NotificationCompat.Builder(context, channel)
                .setSmallIcon(R.drawable.ic_aerie_car)
                .setContentTitle("Aerie")
                .setContentText(visible + " notifications")
                .setStyle(new NotificationCompat.InboxStyle().setSummaryText(visible + " notifications"))
                .setGroup(PushPolicy.GROUP)
                .setGroupSummary(true)
                .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
                .setAutoCancel(true)
                .setContentIntent(openIntent(context, null, SUMMARY_ID))
                .build();
        try { NotificationManagerCompat.from(context).notify(SUMMARY_ID, summary); }
        catch (SecurityException ignored) { }
    }

    private static PendingIntent openIntent(Context context, String link, int requestCode) {
        Intent intent = new Intent(context, MainActivity.class)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (link != null) intent.putExtra(EXTRA_LINK, link);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
        return PendingIntent.getActivity(context, requestCode, intent, flags);
    }

    // ---- tiny HTTP client (no redirects, bounded responses) ----

    static final class Response {
        final int status;
        final JSONObject json;
        Response(int status, JSONObject json) { this.status = status; this.json = json; }
    }

    private static Response request(String method, String endpoint, String token, JSONObject body) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(endpoint).openConnection();
        try {
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setRequestMethod(method);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("Authorization", "Bearer " + token);
            if (body != null) {
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                connection.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream output = connection.getOutputStream()) { output.write(bytes); }
            }
            int status = connection.getResponseCode();
            InputStream input = status >= 200 && status < 300 ? connection.getInputStream() : connection.getErrorStream();
            byte[] raw = readLimited(input);
            JSONObject json;
            try { json = raw.length == 0 ? new JSONObject() : new JSONObject(new String(raw, StandardCharsets.UTF_8)); }
            catch (Exception notJson) { json = new JSONObject(); }
            return new Response(status, json);
        } finally { connection.disconnect(); }
    }

    private static byte[] readLimited(InputStream input) throws IOException {
        if (input == null) return new byte[0];
        try (InputStream in = input; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            for (int n; (n = in.read(buf)) >= 0; ) {
                if (out.size() + n > MAX_RESPONSE) throw new IOException("push_response_too_large");
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }
}

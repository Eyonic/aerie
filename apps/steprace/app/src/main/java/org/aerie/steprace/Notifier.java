package org.aerie.steprace;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.time.LocalTime;
import java.util.ArrayList;
import java.util.List;

/**
 * Contract v2 §8: {@code GET /api/steps/notify?since=<ms>} → local
 * notifications. The server decides what is worth a nudge; this class only
 * de-duplicates, respects quiet hours and never notifies while the app is on
 * screen. Blocking — call from a background thread.
 */
final class Notifier {
    static final String EXTRA_TAB = "org.aerie.steprace.TAB";

    private static final String CHANNEL_SOCIAL = "social";
    private static final String CHANNEL_REMINDERS = "reminders";
    private static final String GROUP_SOCIAL = "org.aerie.steprace.SOCIAL";
    private static final int ID_CHAT = 1;
    private static final int ID_GIFT = 2;
    private static final int ID_SOCIAL_SUMMARY = 3;
    private static final int MAX_TEXT = 300;

    private Notifier() { }

    /** POST_NOTIFICATIONS granted AND notifications not blocked in the system settings. */
    static boolean enabled(Context context) {
        try {
            if (context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) return false;
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            return manager != null && manager.areNotificationsEnabled();
        } catch (RuntimeException e) {
            return false;
        }
    }

    static void ensureChannels(Context context) {
        try {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager == null) return;
            NotificationChannel social = new NotificationChannel(CHANNEL_SOCIAL, "Chat & gifts",
                    NotificationManager.IMPORTANCE_DEFAULT);
            social.setDescription("New messages in the family walking chat and gifts you received");
            manager.createNotificationChannel(social);
            NotificationChannel reminders = new NotificationChannel(CHANNEL_REMINDERS, "Reminders",
                    NotificationManager.IMPORTANCE_DEFAULT);
            reminders.setDescription("Goal, streak and quest reminders (never between 22:00 and 08:00)");
            manager.createNotificationChannel(reminders);
        } catch (RuntimeException ignored) {
            // Channels are re-created on the next attempt.
        }
    }

    /** The user is looking at the app: whatever was posted has been seen. */
    static void cancelAll(Context context) {
        try {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager != null) manager.cancelAll();
        } catch (RuntimeException ignored) {
            // Nothing to cancel.
        }
    }

    /**
     * One poll. {@code base} = an already verified server address, or null to
     * probe the configured ones. Never throws.
     */
    static void poll(Context context, String base) {
        try {
            pollOnce(context.getApplicationContext(), base);
        } catch (Throwable ignored) {
            // Notifications are best-effort.
        }
    }

    private static void pollOnce(Context app, String knownBase) throws Exception {
        if (AppState.isForeground()) return;
        String token = Prefs.token(app);
        if (token == null || !enabled(app)) return;
        String base = knownBase;
        if (base == null) base = ServerProbe.firstHealthy(Prefs.baseUrls(app));
        if (base == null) return;

        long since = Prefs.lastNotifyMs(app);
        // First poll ever: only what happened recently, not the whole day.
        if (since <= 0L) since = System.currentTimeMillis() - 60L * 60L * 1000L;

        Http.Response response = Http.request("GET", base + "/api/steps/notify?since=" + since,
                "StepToken " + token, null, 8000, 15000);
        if (response.code != 200) return;
        JSONObject body = new JSONObject(response.body);

        JSONObject chat = body.optJSONObject("chat");
        int unread = chat == null ? 0 : Math.max(0, chat.optInt("unread", 0));
        int gifts = Math.max(0, body.optInt("gifts", 0));
        int previousUnread = Prefs.lastChatUnread(app);
        int previousGifts = Prefs.lastGifts(app);

        // The widget cache profits from the goal the server just told us.
        JSONObject goal = body.optJSONObject("goal");
        if (goal != null) Prefs.setWidgetGoal(app, goal.optLong("goal", 0L));

        List<String> incomingIds = new ArrayList<>();
        JSONArray nudges = body.optJSONArray("nudges");
        if (nudges != null) {
            for (int i = 0; i < nudges.length(); i++) {
                JSONObject nudge = nudges.optJSONObject(i);
                if (nudge != null) incomingIds.add(nudge.optString("id", ""));
            }
        }
        List<String> seen = Prefs.seenNudges(app);
        List<String> fresh = NotifyMath.newNudgeIds(incomingIds, seen);

        // The user may have opened the app while the request was running.
        if (AppState.isForeground()) return;

        ensureChannels(app);
        boolean social = false;
        if (NotifyMath.grew(unread, previousUnread)) {
            JSONObject last = chat == null ? null : chat.optJSONObject("last");
            String from = last == null ? "" : senderName(last);
            String text = last == null || last.isNull("text") ? "" : last.optString("text", "");
            if (from.isEmpty()) from = "StepRace chat";
            if (text.isEmpty()) text = unread == 1 ? "New message" : unread + " new messages";
            postSocial(app, ID_CHAT, from, text, unread, Notification.CATEGORY_MESSAGE, "chat");
            social = true;
        }
        if (NotifyMath.grew(gifts, previousGifts)) {
            postSocial(app, ID_GIFT, "You got a gift \uD83C\uDF81",
                    gifts == 1 ? "A gift is waiting for you in StepRace."
                            : gifts + " gifts are waiting for you in StepRace.",
                    gifts, Notification.CATEGORY_SOCIAL, "chat");
            social = true;
        }
        if (social) postSocialSummary(app);

        // Reminders respect the quiet hours. A nudge that arrives at night is
        // dropped, not postponed: "2,100 steps to go" is stale by morning.
        boolean quiet = NotifyMath.isQuietHour(LocalTime.now().getHour());
        List<String> toPost = new ArrayList<>(fresh);
        if (!quiet && nudges != null) {
            for (int i = 0; i < nudges.length(); i++) {
                JSONObject nudge = nudges.optJSONObject(i);
                if (nudge == null) continue;
                String id = nudge.optString("id", "").trim();
                // remove(Object): each new id is posted once, even if listed twice.
                if (!toPost.remove(id)) continue;
                String title = nudge.optString("title", "");
                String text = nudge.optString("body", "");
                if (title.isEmpty() && text.isEmpty()) continue;
                if (title.isEmpty()) title = "StepRace";
                postReminder(app, id, title, text);
            }
        }

        Prefs.setSeenNudges(app, NotifyMath.remember(seen, fresh, NotifyMath.MAX_REMEMBERED_NUDGES));
        long serverNow = body.optLong("now", 0L);
        Prefs.setNotifyState(app, serverNow > 0L ? serverNow : System.currentTimeMillis(), unread, gifts);
    }

    /** {@code last.from} is a display name; tolerate a user object as well. */
    private static String senderName(JSONObject last) {
        Object from = last.opt("from");
        if (from instanceof JSONObject) return ((JSONObject) from).optString("displayName", "");
        if (from instanceof String) return (String) from;
        return "";
    }

    private static String cap(String text) {
        String t = text == null ? "" : text.trim();
        return t.length() > MAX_TEXT ? t.substring(0, MAX_TEXT - 1) + "…" : t;
    }

    private static PendingIntent openApp(Context app, String tab, int requestCode) {
        Intent intent = new Intent(app, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP
                | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (tab != null) intent.putExtra(EXTRA_TAB, tab);
        // Extras do not make PendingIntents distinct — the request code does.
        return PendingIntent.getActivity(app, requestCode, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static void postSocial(Context app, int id, String title, String text, int count,
                                   String category, String tab) {
        NotificationManager manager = app.getSystemService(NotificationManager.class);
        if (manager == null) return;
        String body = cap(text);
        Notification.Builder builder = new Notification.Builder(app, CHANNEL_SOCIAL)
                .setSmallIcon(R.drawable.ic_stat_steprace)
                .setColor(Ui.COLOR_ACCENT)
                .setContentTitle(cap(title))
                .setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setCategory(category)
                .setGroup(GROUP_SOCIAL)
                .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
                .setAutoCancel(true)
                .setContentIntent(openApp(app, tab, 10 + id));
        if (count > 1) builder.setNumber(count);
        manager.notify(id, builder.build());
    }

    private static void postSocialSummary(Context app) {
        NotificationManager manager = app.getSystemService(NotificationManager.class);
        if (manager == null) return;
        Notification summary = new Notification.Builder(app, CHANNEL_SOCIAL)
                .setSmallIcon(R.drawable.ic_stat_steprace)
                .setColor(Ui.COLOR_ACCENT)
                .setContentTitle("StepRace")
                .setContentText("Chat & gifts")
                .setGroup(GROUP_SOCIAL)
                .setGroupSummary(true)
                .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
                .setAutoCancel(true)
                .setContentIntent(openApp(app, "chat", 10 + ID_SOCIAL_SUMMARY))
                .build();
        manager.notify(ID_SOCIAL_SUMMARY, summary);
    }

    private static void postReminder(Context app, String nudgeId, String title, String text) {
        NotificationManager manager = app.getSystemService(NotificationManager.class);
        if (manager == null) return;
        String body = cap(text);
        int id = NotifyMath.notificationIdForNudge(nudgeId);
        Notification reminder = new Notification.Builder(app, CHANNEL_REMINDERS)
                .setSmallIcon(R.drawable.ic_stat_steprace)
                .setColor(Ui.COLOR_ACCENT)
                .setContentTitle(cap(title))
                .setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setCategory(Notification.CATEGORY_REMINDER)
                .setAutoCancel(true)
                .setContentIntent(openApp(app, NotifyMath.tabForNudge(nudgeId), id))
                .build();
        manager.notify(id, reminder);
    }
}

package org.aerie.app;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.SizeF;
import android.view.View;
import android.widget.RemoteViews;

import java.util.HashMap;
import java.util.Map;

/**
 * "Now playing" home-screen widget (music + audiobooks), YouTube-Music style.
 *
 * The audio engine is the WebView, so the widget only mirrors MediaService's
 * state and routes taps back through the exact same control path as the media
 * notification. Rules worth keeping:
 *  - Live controls are broadcasts to the non-exported WidgetControlReceiver,
 *    which calls MediaService/MainActivity in-process. Nothing here ever starts
 *    a (foreground) service, so Android 12+ FGS background-start limits can't
 *    bite; MediaService promotes itself when the page reports "playing".
 *  - With no live session, Play/art are activity PendingIntents (allowed from a
 *    widget tap) carrying a per-install secret, and MainActivity asks the web
 *    player to resume its own restored queue.
 *  - Updates: immediately on structural change (track, play state, artwork),
 *    progress at most every 10 s and only while playing (piggybacks on the web
 *    player's 5 s position reports — there is no widget timer at all).
 */
public class AerieWidgetProvider extends AppWidgetProvider {

    static final String ACT_RESUME = BuildConfig.APPLICATION_ID + ".widget.RESUME";
    static final String ACT_OPEN_PLAYER = BuildConfig.APPLICATION_ID + ".widget.OPEN_PLAYER";
    static final String EXTRA_SECRET = BuildConfig.APPLICATION_ID + ".widget.SECRET";

    /** Below this height (dp) the 4×1 compact layout is used. */
    private static final int LARGE_MIN_HEIGHT_DP = 100;

    // Throttle state for live pushes (main thread only).
    private static String lastKey;
    private static long lastPushAt;
    private static long lastSaveAt;

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        renderAll(context, manager, ids, Snapshot.current(context));
    }

    @Override
    public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager, int id, Bundle options) {
        renderAll(context, manager, new int[]{id}, Snapshot.current(context));
    }

    /** What to draw: the live session if there is one, else the last played item. */
    static final class Snapshot {
        WidgetModel.State state;
        Bitmap art;
        Bitmap blur;
        String artToken;

        static Snapshot current(Context context) {
            Snapshot s = new Snapshot();
            MediaService svc = MediaService.instance;
            if (svc != null && svc.widgetLive()) {
                s.state = svc.widgetState();
                s.art = svc.widgetArt();
                s.blur = svc.widgetBlur();
            } else {
                s.state = WidgetStore.load(context);
                if (s.state != null) {
                    s.art = WidgetStore.loadArt(context, s.state.artUrl);
                    s.blur = s.art == null ? null : WidgetStore.blur(s.art);
                }
            }
            s.artToken = s.art == null ? "" : Integer.toHexString(System.identityHashCode(s.art));
            return s;
        }
    }

    /** Called by MediaService after every render (main thread). Cheap when unchanged. */
    static void onServiceRendered(MediaService svc) {
        Context context = svc.getApplicationContext();
        Snapshot snap = new Snapshot();
        snap.state = svc.widgetState();
        snap.art = svc.widgetArt();
        snap.blur = svc.widgetBlur();
        snap.artToken = snap.art == null ? "" : Integer.toHexString(System.identityHashCode(snap.art));

        WidgetModel.View view = WidgetModel.present(snap.state);
        String key = WidgetModel.structuralKey(view, snap.artToken);
        long now = SystemClock.elapsedRealtime();
        WidgetModel.Push push = WidgetModel.decide(lastKey, key, view.playing, now - lastPushAt);
        if (push == WidgetModel.Push.NONE) return;
        boolean structural = !key.equals(lastKey);
        lastKey = key;
        lastPushAt = now;

        // Persist the last item whether or not a widget exists yet, so one added
        // later (or shown after the app dies) has something to resume.
        if (structural || !view.playing || now - lastSaveAt >= 30_000) {
            WidgetStore.saveState(context, snap.state);
            lastSaveAt = now;
        }
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        int[] ids = widgetIds(context, manager);
        if (ids.length > 0) renderAll(context, manager, ids, snap);
    }

    /** Re-render from scratch (session ended, sign-out, process start). */
    static void refresh(Context context) {
        lastKey = null;
        try {
            AppWidgetManager manager = AppWidgetManager.getInstance(context);
            int[] ids = widgetIds(context, manager);
            if (ids.length > 0) renderAll(context, manager, ids, Snapshot.current(context));
        } catch (Exception ignored) { /* a widget glitch must never break playback */ }
    }

    private static int[] widgetIds(Context context, AppWidgetManager manager) {
        if (manager == null) return new int[0];
        int[] ids = manager.getAppWidgetIds(new ComponentName(context, AerieWidgetProvider.class));
        return ids == null ? new int[0] : ids;
    }

    private static void renderAll(Context context, AppWidgetManager manager, int[] ids, Snapshot snap) {
        if (manager == null || ids == null || ids.length == 0) return;
        WidgetModel.View view = WidgetModel.present(snap.state);
        for (int id : ids) {
            try {
                RemoteViews rv;
                if (Build.VERSION.SDK_INT >= 31) {
                    // Responsive: the launcher picks the layout per actual size.
                    // Both children share one bitmap cache, so the artwork is
                    // sent once.
                    Map<SizeF, RemoteViews> sized = new HashMap<>();
                    sized.put(new SizeF(110f, 40f), build(context, R.layout.widget_compact, view, snap));
                    sized.put(new SizeF(180f, LARGE_MIN_HEIGHT_DP), build(context, R.layout.widget_large, view, snap));
                    rv = new RemoteViews(sized);
                } else {
                    Bundle o = manager.getAppWidgetOptions(id);
                    int h = o == null ? 0 : o.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 0);
                    rv = build(context, h >= LARGE_MIN_HEIGHT_DP ? R.layout.widget_large : R.layout.widget_compact,
                            view, snap);
                }
                manager.updateAppWidget(id, rv);
            } catch (Exception ignored) { /* e.g. TransactionTooLarge — keep the old views */ }
        }
    }

    private static RemoteViews build(Context context, int layout, WidgetModel.View v, Snapshot snap) {
        RemoteViews rv = new RemoteViews(context.getPackageName(), layout);
        boolean large = layout == R.layout.widget_large;

        rv.setTextViewText(R.id.w_title, v.title);
        rv.setTextViewText(R.id.w_subtitle, v.subtitle);
        rv.setViewVisibility(R.id.w_subtitle, v.subtitle.isEmpty() ? View.GONE : View.VISIBLE);

        if (snap.art != null && v.mode != WidgetModel.Mode.EMPTY) rv.setImageViewBitmap(R.id.w_art, snap.art);
        else rv.setImageViewResource(R.id.w_art, R.drawable.widget_art_placeholder);

        // Artwork-tinted wash. Below 12 the launcher can't clip children to the
        // rounded background, so it would show square corners — solid there.
        if (Build.VERSION.SDK_INT >= 31 && snap.blur != null && v.mode != WidgetModel.Mode.EMPTY) {
            rv.setImageViewBitmap(R.id.w_blur, snap.blur);
            rv.setViewVisibility(R.id.w_blur, View.VISIBLE);
        } else {
            rv.setViewVisibility(R.id.w_blur, View.GONE);
        }

        // Play / pause.
        rv.setImageViewResource(R.id.w_play, v.playing ? R.drawable.ic_w_pause : R.drawable.ic_w_play);
        rv.setContentDescription(R.id.w_play, v.playDescription);

        // Transport: prev/next for music, 15/30 skip for long-form audio.
        int prevVis = v.showTransport && !v.skipButtons ? View.VISIBLE : View.GONE;
        int skipVis = v.showTransport && v.skipButtons ? View.VISIBLE : View.GONE;
        rv.setViewVisibility(R.id.w_prev, prevVis);
        rv.setViewVisibility(R.id.w_next, prevVis);
        rv.setViewVisibility(R.id.w_back, skipVis);
        rv.setViewVisibility(R.id.w_fwd, skipVis);
        dim(rv, R.id.w_prev, v.prevEnabled);
        dim(rv, R.id.w_next, v.nextEnabled);
        dim(rv, R.id.w_back_icon, v.prevEnabled);
        dim(rv, R.id.w_fwd_icon, v.nextEnabled);
        // Twin labels instead of setTextColor(): their colours stay resources the
        // launcher resolves, so Material You / night changes apply without a push.
        rv.setViewVisibility(R.id.w_back_label, v.prevEnabled ? View.VISIBLE : View.GONE);
        rv.setViewVisibility(R.id.w_back_label_dim, v.prevEnabled ? View.GONE : View.VISIBLE);
        rv.setViewVisibility(R.id.w_fwd_label, v.nextEnabled ? View.VISIBLE : View.GONE);
        rv.setViewVisibility(R.id.w_fwd_label_dim, v.nextEnabled ? View.GONE : View.VISIBLE);

        if (large) {
            rv.setViewVisibility(R.id.w_progress_block, v.showProgress ? View.VISIBLE : View.GONE);
            rv.setProgressBar(R.id.w_progress, WidgetModel.PROGRESS_MAX, v.progress, false);
            rv.setTextViewText(R.id.w_elapsed, v.elapsedText);
            rv.setTextViewText(R.id.w_total, v.totalText);
        }

        // ---- Click routing ----
        PendingIntent open = activityIntent(context, ACT_OPEN_PLAYER, 0x5101);
        rv.setOnClickPendingIntent(R.id.w_art, open);
        rv.setOnClickPendingIntent(R.id.w_text, open);
        if (v.mode == WidgetModel.Mode.LIVE) {
            rv.setOnClickPendingIntent(R.id.w_play, control(context, WidgetControlReceiver.ACT_TOGGLE));
            if (v.prevEnabled) {
                rv.setOnClickPendingIntent(R.id.w_prev, control(context, WidgetControlReceiver.ACT_PREV));
                rv.setOnClickPendingIntent(R.id.w_back, control(context, WidgetControlReceiver.ACT_BACK));
            }
            if (v.nextEnabled) {
                rv.setOnClickPendingIntent(R.id.w_next, control(context, WidgetControlReceiver.ACT_NEXT));
                rv.setOnClickPendingIntent(R.id.w_fwd, control(context, WidgetControlReceiver.ACT_FWD));
            }
        } else if (v.mode == WidgetModel.Mode.LAST) {
            rv.setOnClickPendingIntent(R.id.w_play, activityIntent(context, ACT_RESUME, 0x5102));
        } else {
            PendingIntent launch = PendingIntent.getActivity(context, 0x5103,
                    new Intent(context, MainActivity.class)
                            .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP),
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            rv.setOnClickPendingIntent(R.id.w_play, launch);
            rv.setOnClickPendingIntent(R.id.w_art, launch);
            rv.setOnClickPendingIntent(R.id.w_text, launch);
        }
        return rv;
    }

    private static void dim(RemoteViews rv, int id, boolean enabled) {
        rv.setInt(id, "setImageAlpha", enabled ? 255 : 90);
    }

    private static PendingIntent activityIntent(Context context, String action, int requestCode) {
        Intent i = new Intent(context, MainActivity.class)
                .setAction(action)
                .putExtra(EXTRA_SECRET, WidgetStore.secret(context))
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(context, requestCode, i,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static PendingIntent control(Context context, String action) {
        Intent i = new Intent(context, WidgetControlReceiver.class).setAction(action);
        return PendingIntent.getBroadcast(context, action.hashCode(), i,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
}

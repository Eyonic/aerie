package org.aerie.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Non-exported target of the widget's live transport buttons. Routes in-process
 * to the same path the media notification uses (MediaService →
 * MainActivity.dispatchMediaControl → window.__cbMediaControl). It deliberately
 * never starts a service: a broadcast from a widget tap is not a documented
 * foreground-service-start exemption on every Android release, and nothing
 * here needs one — the page reports "playing" and MediaService promotes itself
 * from its own (already running) instance.
 */
public class WidgetControlReceiver extends BroadcastReceiver {
    static final String ACT_TOGGLE = BuildConfig.APPLICATION_ID + ".widget.TOGGLE";
    static final String ACT_PREV = BuildConfig.APPLICATION_ID + ".widget.PREV";
    static final String ACT_NEXT = BuildConfig.APPLICATION_ID + ".widget.NEXT";
    static final String ACT_BACK = BuildConfig.APPLICATION_ID + ".widget.BACK15";
    static final String ACT_FWD = BuildConfig.APPLICATION_ID + ".widget.FWD30";

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (action == null) return;
        MediaService svc = MediaService.instance;
        if (svc == null || !svc.widgetLive() || !MainActivity.webAlive()) {
            // The session died without us hearing about it (e.g. the process
            // was killed and restarted for this broadcast). Redraw so the next
            // tap uses the relaunch-and-resume path instead.
            AerieWidgetProvider.refresh(context);
            return;
        }
        if (ACT_TOGGLE.equals(action)) {
            MainActivity.dispatchMediaControl(svc.widgetPlaying() ? "pause" : "play", null);
        } else if (ACT_PREV.equals(action)) {
            MainActivity.dispatchMediaControl("prev", null);
        } else if (ACT_NEXT.equals(action)) {
            MainActivity.dispatchMediaControl("next", null);
        } else if (ACT_BACK.equals(action)) {
            svc.seekRelative(-15_000);
        } else if (ACT_FWD.equals(action)) {
            svc.seekRelative(30_000);
        }
    }
}

package org.aerie.app;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

/** One small request per 15 minutes; backs off while the server is unreachable. */
public final class PushWorker extends Worker {
    public PushWorker(@NonNull Context context, @NonNull WorkerParameters parameters) {
        super(context, parameters);
    }

    @NonNull @Override public Result doWork() {
        Context context = getApplicationContext();
        SharedPreferences prefs = context.getSharedPreferences("aerie", Context.MODE_PRIVATE);
        // Nothing could be shown: don't spend battery or data asking.
        if (prefs.getBoolean(PushManager.K_DISABLED, false) || !PushManager.osAllows(context)) return Result.success();
        long now = System.currentTimeMillis();
        int fails = prefs.getInt(PushManager.K_FAILS, 0);
        if (!PushPolicy.shouldPoll(now, prefs.getLong(PushManager.K_LAST, 0), fails)) return Result.success();
        prefs.edit().putLong(PushManager.K_LAST, now).apply();
        PushManager.Outcome outcome;
        try { outcome = PushManager.pollOnce(context); }
        catch (Exception unexpected) { outcome = PushManager.Outcome.SERVER; }
        if (outcome == PushManager.Outcome.NETWORK || outcome == PushManager.Outcome.SERVER) {
            prefs.edit().putInt(PushManager.K_FAILS, Math.min(fails + 1, 20)).apply();
        } else if (fails != 0) {
            prefs.edit().putInt(PushManager.K_FAILS, 0).apply();
        }
        // Always "success": the periodic schedule (plus our own backoff) is the
        // retry policy; WorkManager retries would only add extra wake-ups.
        return Result.success();
    }
}

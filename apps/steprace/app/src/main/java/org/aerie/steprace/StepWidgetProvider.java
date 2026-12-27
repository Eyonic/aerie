package org.aerie.steprace;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.widget.RemoteViews;

import java.time.LocalDate;
import java.util.Locale;

/**
 * 2×2 home-screen widget: today's steps, progress toward the daily goal,
 * streak and today's family rank. It ONLY renders the values the last sync
 * cached in {@link Prefs} — no network, no Health Connect, nothing blocking —
 * so it is safe to run on the main thread of a broadcast.
 */
public class StepWidgetProvider extends AppWidgetProvider {
    private static final long DEFAULT_GOAL = 10000L;
    private static final int REQUEST_OPEN = 40;

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] appWidgetIds) {
        if (appWidgetIds == null || appWidgetIds.length == 0) return;
        try {
            manager.updateAppWidget(appWidgetIds, render(context));
        } catch (RuntimeException ignored) {
            // The launcher went away; the next update repaints.
        }
    }

    /** Re-render every placed widget from the cache. Cheap; callable from any thread. */
    static void refresh(Context context) {
        try {
            Context app = context.getApplicationContext();
            AppWidgetManager manager = AppWidgetManager.getInstance(app);
            if (manager == null) return;
            int[] ids = manager.getAppWidgetIds(new ComponentName(app, StepWidgetProvider.class));
            if (ids == null || ids.length == 0) return;
            manager.updateAppWidget(ids, render(app));
        } catch (RuntimeException ignored) {
            // No widget host on this device, or it is busy: purely cosmetic.
        }
    }

    static RemoteViews render(Context context) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_steps);

        Intent open = new Intent(context, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP
                | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(context, REQUEST_OPEN, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        views.setOnClickPendingIntent(android.R.id.background, tap);

        if (Prefs.token(context) == null) {
            views.setTextViewText(R.id.widget_steps, "–");
            views.setTextViewText(R.id.widget_goal, "Open StepRace to sign in");
            views.setProgressBar(R.id.widget_progress, 1000, 0, false);
            views.setTextViewText(R.id.widget_streak, "");
            views.setTextViewText(R.id.widget_rank, "");
            return views;
        }

        // Yesterday's cache must not be shown as today's steps.
        boolean fresh = StepMath.dayKey(LocalDate.now()).equals(Prefs.widgetDay(context));
        long steps = fresh ? Prefs.widgetSteps(context) : 0L;
        long goal = Prefs.widgetGoal(context);
        if (goal <= 0L) goal = DEFAULT_GOAL;
        int streak = Prefs.widgetStreak(context);
        int rank = fresh ? Prefs.widgetRank(context) : 0;
        int rankOf = fresh ? Prefs.widgetRankOf(context) : 0;

        views.setTextViewText(R.id.widget_steps, number(steps));
        views.setTextViewText(R.id.widget_goal, steps >= goal
                ? "Goal reached · " + number(goal)
                : "of " + number(goal) + " steps");
        views.setProgressBar(R.id.widget_progress, 1000, StepMath.progressPermille(steps, goal), false);
        views.setTextViewText(R.id.widget_streak, "\uD83D\uDD25 " + streak);
        views.setTextViewText(R.id.widget_rank, rank > 0
                ? "#" + rank + (rankOf > 0 ? " of " + rankOf : "")
                : "");
        return views;
    }

    private static String number(long value) {
        return String.format(Locale.getDefault(), "%,d", Long.valueOf(value));
    }
}

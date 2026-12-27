package org.aerie.steprace;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Hourly best-effort sync. Persisted across reboots (RECEIVE_BOOT_COMPLETED).
 * It simply attempts a sync; when background Health Connect reads are not
 * permitted the attempt ends quietly. Afterwards it polls the server for
 * notifications (contract v2 §8) and repaints the home-screen widget.
 */
public class StepSyncJobService extends JobService {
    private static final int JOB_ID = 7101;
    private static final long INTERVAL_MS = 60L * 60L * 1000L;
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();

    static void schedule(Context context) {
        try {
            JobScheduler scheduler = context.getSystemService(JobScheduler.class);
            if (scheduler == null) return;
            if (scheduler.getPendingJob(JOB_ID) != null) return;
            JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(context, StepSyncJobService.class))
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPeriodic(INTERVAL_MS)
                    .setPersisted(true)
                    .build();
            scheduler.schedule(job);
        } catch (RuntimeException ignored) {
            // Scheduling is best-effort; foreground syncs still work.
        }
    }

    static void cancel(Context context) {
        try {
            JobScheduler scheduler = context.getSystemService(JobScheduler.class);
            if (scheduler != null) scheduler.cancel(JOB_ID);
        } catch (RuntimeException ignored) {
            // Nothing to cancel.
        }
    }

    @Override
    public boolean onStartJob(final JobParameters params) {
        if (Prefs.token(this) == null) return false;
        final Context app = getApplicationContext();
        // When a foreground sync is already running, request() does not start a
        // second one and calls back at once; the notification poll still runs.
        StepSync.request(app, StepSync.REASON_BACKGROUND, new Runnable() {
            @Override public void run() {
                // request() may call back inline on the main thread: the poll
                // does network, so it always moves to the worker.
                try {
                    WORKER.execute(new Runnable() {
                        @Override public void run() {
                            try {
                                Notifier.poll(app, StepSync.recentBase());
                                StepWidgetProvider.refresh(app);
                            } finally {
                                finish(params);
                            }
                        }
                    });
                } catch (RuntimeException e) {
                    finish(params);
                }
            }
        });
        return true;
    }

    private void finish(JobParameters params) {
        try {
            jobFinished(params, false);
        } catch (RuntimeException ignored) {
            // Job already stopped by the system.
        }
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return false;
    }
}

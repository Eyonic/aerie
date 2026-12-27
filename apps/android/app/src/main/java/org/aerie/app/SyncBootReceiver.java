package org.aerie.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class SyncBootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent != null && (Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())
                || Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction()))) {
            SyncEngine.schedule(context);
            UpdateManager.schedule(context);
            PushManager.schedule(context);
        }
    }
}

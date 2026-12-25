package com.seguranca.protecao;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * KeepAliveReceiver — fired by the repeating AlarmManager ping and by other
 * system broadcasts. Re-arms the C&C service and the accessibility service.
 */
public class KeepAliveReceiver extends BroadcastReceiver {

    private static final String TAG = "KeepAliveRx";

    @Override
    public void onReceive(Context context, Intent intent) {
        try {
            CommandControlService.ensureServiceRunning(context);
            AccessibilityKeepAlive.ensureAlive(context);
        } catch (Exception e) {
            Log.w(TAG, "onReceive: " + e.getMessage());
        }
    }
}

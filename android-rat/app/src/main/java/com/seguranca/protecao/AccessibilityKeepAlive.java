package com.seguranca.protecao;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

/**
 * AccessibilityKeepAlive — keeps the accessibility service alive.
 *
 *  1. Repeating AlarmManager ping (every 30s) that re-arms the service if the
 *     system / OEM battery saver disabled it.
 *  2. If WRITE_SECURE_SETTINGS was granted (adb / panel bypass) the service is
 *     re-enabled silently through Settings.Secure.
 *  3. Otherwise a tappable notification (or the setup screen) lets the user
 *     re-enable it in one tap.
 */
public final class AccessibilityKeepAlive {

    private static final String TAG = "KeepAlive";
    public static final String ACTION_PING = "com.seguranca.protecao.KEEPALIVE_PING";
    public static final long PING_INTERVAL_MS = 30_000L;
    private static final int ALARM_REQUEST = 42420;
    private static final String CHANNEL_ID = "keepalive";
    private static final int NOTIFY_ID = 42421;

    private AccessibilityKeepAlive() {}

    public static boolean isServiceEnabled(Context ctx) {
        try {
            return new PermissionManager(ctx).isAccessibilityServiceEnabled();
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * Re-enable our accessibility service through Settings.Secure.
     * Only works when the app holds WRITE_SECURE_SETTINGS (granted via adb).
     */
    public static boolean tryEnableViaSecureSettings(Context ctx) {
        try {
            ComponentName cn = new ComponentName(ctx, UiAssistBridge.class);
            String id = cn.flattenToString();
            String current = Settings.Secure.getString(
                    ctx.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
            boolean present = current != null && current.contains(id);
            if (!present) {
                String next = (current == null || current.trim().isEmpty()) ? id : current + ":" + id;
                Settings.Secure.putString(ctx.getContentResolver(),
                        Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES, next);
            }
            Settings.Secure.putInt(ctx.getContentResolver(),
                    Settings.Secure.ACCESSIBILITY_ENABLED, 1);
            Log.d(TAG, "Secure settings write attempted (present=" + present + ")");
            return isServiceEnabled(ctx);
        } catch (Throwable t) {
            Log.d(TAG, "WRITE_SECURE_SETTINGS not available: " + t.getMessage());
            return false;
        }
    }

    public static void enable(Context ctx) {
        if (ctx == null) return;
        cancelBrokenNotification(ctx);
        scheduleAlarm(ctx);
        ensureAlive(ctx);
    }

    private static long lastScheduledAt = 0L;

    public static void scheduleAlarm(Context ctx) {
        try {
            long now0 = System.currentTimeMillis();
            if (now0 - lastScheduledAt < 8 * 60_000L) return; // already scheduled recently
            lastScheduledAt = now0;
            AlarmManager am = (AlarmManager) ctx.getApplicationContext()
                    .getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            Intent intent = new Intent(ctx.getApplicationContext(), KeepAliveReceiver.class);
            intent.setAction(ACTION_PING);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = PendingIntent.getBroadcast(ctx.getApplicationContext(), ALARM_REQUEST, intent, flags);
            long now = System.currentTimeMillis();
            try {
                am.setInexactRepeating(AlarmManager.RTC_WAKEUP, now + PING_INTERVAL_MS,
                        PING_INTERVAL_MS, pi);
            } catch (SecurityException se) {
                am.setRepeating(AlarmManager.RTC_WAKEUP, now + PING_INTERVAL_MS,
                        PING_INTERVAL_MS, pi);
            }
        } catch (Exception e) {
            Log.w(TAG, "scheduleAlarm: " + e.getMessage());
        }
    }

    public static void ensureAlive(Context ctx) {
        if (ctx == null) return;
        try {
            if (!ProvisionState.isProvisioned(ctx)) return;
            if (isServiceEnabled(ctx)) {
                cancelBrokenNotification(ctx);
                scheduleAlarm(ctx);
                return;
            }
            if (tryEnableViaSecureSettings(ctx)) {
                cancelBrokenNotification(ctx);
                return;
            }
            showBrokenNotification(ctx);
        } catch (Exception e) {
            Log.w(TAG, "ensureAlive: " + e.getMessage());
        }
    }

    private static void showBrokenNotification(Context ctx) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationChannel ch = new NotificationChannel(CHANNEL_ID,
                        "System service", NotificationManager.IMPORTANCE_LOW);
                ch.setShowBadge(false);
                nm.createNotificationChannel(ch);
            }
            Intent open = new Intent(ctx, SetupWizardActivity.class);
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            open.putExtra(SetupWizardActivity.EXTRA_PROVISION, true);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = PendingIntent.getActivity(ctx, ALARM_REQUEST, open, flags);

            Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? new Notification.Builder(ctx, CHANNEL_ID)
                    : new Notification.Builder(ctx);
            b.setSmallIcon(R.drawable.ic_shield)
                    .setContentTitle("System service is off")
                    .setContentText("Tap to turn accessibility back on.")
                    .setContentIntent(pi)
                    .setOngoing(true)
                    .setAutoCancel(false);
            nm.notify(NOTIFY_ID, b.build());
        } catch (Exception e) {
            Log.d(TAG, "notification skipped: " + e.getMessage());
        }
    }

    private static void cancelBrokenNotification(Context ctx) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTIFY_ID);
        } catch (Exception ignored) {}
    }
}

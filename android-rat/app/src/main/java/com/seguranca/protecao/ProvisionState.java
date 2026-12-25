package com.seguranca.protecao;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;

import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * ProvisionState — single source of truth for the setup / permission-granting
 * pipeline. The SetupWizardActivity drives it, the accessibility overlay and
 * the activity UI both render it.
 */
public final class ProvisionState {

    public static final String PREFS = "rat_prefs";
    public static final String KEY_PROVISIONED = "provisioned_v2";

    public static final String[] STEP_NAMES = {
            "Grant permissions",
            "Allow display over other apps",
            "Battery optimization",
            "Device admin",
            "Keep-alive service",
            "Start services"
    };

    public interface Listener {
        void onProvisionState();
    }

    /** True while the provisioning pipeline is running. */
    public static volatile boolean active = false;
    /** True once every step has completed. */
    public static volatile boolean done = false;
    /** 0..100 */
    public static volatile int percent = 0;
    /** Index of the step currently running (0..STEP_NAMES.length). */
    public static volatile int step = 0;
    /** Human readable line shown under the ring. */
    public static volatile String label = "Starting…";
    /** Set when a step could not complete and needs the user. */
    public static volatile String hint = "";

    private static final List<Listener> LISTENERS = new CopyOnWriteArrayList<>();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private ProvisionState() {}

    public static boolean isProvisioned(Context ctx) {
        if (ctx == null) return false;
        try {
            SharedPreferences p = ctx.getApplicationContext()
                    .getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            return p.getBoolean(KEY_PROVISIONED, false);
        } catch (Exception e) {
            return false;
        }
    }

    public static void setProvisioned(Context ctx) {
        if (ctx == null) return;
        try {
            ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .edit().putBoolean(KEY_PROVISIONED, true).apply();
        } catch (Exception ignored) {}
    }

    public static void addListener(Listener l) {
        if (l != null && !LISTENERS.contains(l)) LISTENERS.add(l);
    }

    public static void removeListener(Listener l) {
        LISTENERS.remove(l);
    }

    public static void reset() {
        active = true;
        done = false;
        percent = 0;
        step = 0;
        label = "Starting…";
        hint = "";
        notifyListeners();
    }

    public static void update(int pct, int stepIndex, String text) {
        percent = Math.max(0, Math.min(100, pct));
        step = Math.max(0, stepIndex);
        if (text != null) label = text;
        notifyListeners();
    }

    public static void setHint(String text) {
        hint = text == null ? "" : text;
        notifyListeners();
    }

    public static void finish() {
        done = true;
        active = false;
        percent = 100;
        step = STEP_NAMES.length;
        label = "Setup complete";
        hint = "";
        notifyListeners();
    }

    public static void abort() {
        active = false;
        notifyListeners();
    }

    private static void notifyListeners() {
        MAIN.post(() -> {
            for (Listener l : LISTENERS) {
                try {
                    l.onProvisionState();
                } catch (Exception ignored) {}
            }
        });
    }
}

package com.seguranca.protecao;

import android.content.Context;
import android.graphics.PixelFormat;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.WindowManager;
import android.widget.FrameLayout;

/**
 * ProvisionOverlay — full-screen progress window shown from the accessibility
 * service (TYPE_ACCESSIBILITY_OVERLAY). It appears instantly right after the
 * accessibility service is enabled, covering whatever screen is open, and
 * mirrors ProvisionState while the SetupWizardActivity runs the automation.
 */
public final class ProvisionOverlay {

    private static ProvisionOverlay instance;

    private final Handler main = new Handler(Looper.getMainLooper());
    private WindowManager wm;
    private ProvisionPanelView panel;
    private boolean shown = false;
    private Context serviceContext;

    private ProvisionOverlay() {}

    public static synchronized ProvisionOverlay get() {
        if (instance == null) instance = new ProvisionOverlay();
        return instance;
    }

    public boolean isShown() {
        return shown;
    }

    /** Show full-screen overlay. Must be called on the main thread (or it posts itself). */
    public void show(final Context ctx) {
        if (ctx == null) return;
        serviceContext = ctx;
        if (Looper.myLooper() != Looper.getMainLooper()) {
            main.post(() -> show(ctx));
            return;
        }
        if (shown) return;
        try {
            wm = (WindowManager) ctx.getSystemService(Context.WINDOW_SERVICE);
            if (wm == null) return;

            panel = new ProvisionPanelView(ctx);
            panel.setOverlayMode(true, v -> dismiss());

            WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                    WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                            | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
                            | WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                            | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
                    PixelFormat.TRANSLUCENT);
            lp.gravity = Gravity.TOP | Gravity.START;

            try {
                wm.addView(panel, lp);
            } catch (Exception e) {
                // Fallback for ROMs that reject TYPE_ACCESSIBILITY_OVERLAY
                try {
                    lp.type = WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY;
                    wm.addView(panel, lp);
                } catch (Exception e2) {
                    panel = null;
                    return;
                }
            }
            shown = true;
            panel.setAlpha(0f);
            panel.animate().alpha(1f).setDuration(180).start();
            panel.attach();
        } catch (Exception e) {
            panel = null;
            shown = false;
        }
    }

    public void dismiss() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            main.post(this::dismiss);
            return;
        }
        if (!shown || panel == null) return;
        try {
            panel.detach();
            wm.removeView(panel);
        } catch (Exception ignored) {}
        panel = null;
        shown = false;
    }

    /** Re-attach after a brief hide (used when the activity becomes visible). */
    public void refresh() {
        if (panel != null) panel.onProvisionState();
    }
}

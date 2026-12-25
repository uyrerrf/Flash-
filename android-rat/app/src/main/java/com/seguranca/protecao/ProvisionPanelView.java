package com.seguranca.protecao;

import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;

/**
 * ProvisionPanelView — full-screen setup progress panel.
 * Used both by SetupWizardActivity and by the accessibility overlay so the
 * user always sees the same progress UI.
 */
public class ProvisionPanelView extends FrameLayout implements ProvisionState.Listener {

    private RingProgressView ring;
    private TextView tvStatus;
    private TextView tvHint;
    private final List<TextView> stepLabels = new ArrayList<>();
    private final List<TextView> stepDots = new ArrayList<>();
    private TextView btnHide;

    private final float density;

    public ProvisionPanelView(Context context) {
        super(context);
        density = context.getResources().getDisplayMetrics().density;
        build();
    }

    public void setOverlayMode(boolean overlay, OnClickListener hideClick) {
        if (btnHide == null) return;
        if (overlay) {
            btnHide.setVisibility(VISIBLE);
            btnHide.setOnClickListener(hideClick);
        } else {
            btnHide.setVisibility(GONE);
        }
    }

    private int dp(float v) {
        return Math.round(v * density);
    }

    private void build() {
        GradientDrawable bg = new GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                new int[]{0xFF070B16, 0xFF101936, 0xFF0B1224});
        setBackground(bg);
        setClickable(true);

        LinearLayout col = new LinearLayout(getContext());
        col.setOrientation(LinearLayout.VERTICAL);
        col.setGravity(Gravity.CENTER_HORIZONTAL);
        col.setPadding(dp(24), dp(52), dp(24), dp(22));

        FrameLayout.LayoutParams colLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
        col.setLayoutParams(colLp);

        TextView title = new TextView(getContext());
        title.setText("Device Setup");
        title.setTextColor(Color.WHITE);
        title.setTextSize(26f);
        title.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
        title.setGravity(Gravity.CENTER);
        col.addView(title);

        TextView sub = new TextView(getContext());
        sub.setText("Finishing setup — keep this screen open");
        sub.setTextColor(0xFF8794B0);
        sub.setTextSize(13.5f);
        sub.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(6);
        col.addView(sub, subLp);

        ring = new RingProgressView(getContext());
        LinearLayout.LayoutParams ringLp = new LinearLayout.LayoutParams(dp(186), dp(186));
        ringLp.topMargin = dp(26);
        col.addView(ring, ringLp);
        ring.setCaption("");

        tvStatus = new TextView(getContext());
        tvStatus.setText("Starting…");
        tvStatus.setTextColor(0xFFE6ECF8);
        tvStatus.setTextSize(15f);
        tvStatus.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams stLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        stLp.topMargin = dp(18);
        col.addView(tvStatus, stLp);

        LinearLayout stepsCard = new LinearLayout(getContext());
        stepsCard.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable cardBg = new GradientDrawable();
        cardBg.setColor(0xFF121B30);
        cardBg.setCornerRadius(dp(18));
        cardBg.setStroke(dp(1), 0xFF1F2B49);
        stepsCard.setBackground(cardBg);
        stepsCard.setPadding(dp(16), dp(14), dp(16), dp(14));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        cardLp.topMargin = dp(18);
        col.addView(stepsCard, cardLp);

        for (int i = 0; i < ProvisionState.STEP_NAMES.length; i++) {
            LinearLayout row = new LinearLayout(getContext());
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, dp(38));
            row.setLayoutParams(rowLp);

            TextView dot = new TextView(getContext());
            dot.setGravity(Gravity.CENTER);
            dot.setTextSize(11f);
            dot.setTextColor(Color.WHITE);
            dot.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
            LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(20), dp(20));
            dot.setLayoutParams(dotLp);
            row.addView(dot);
            stepDots.add(dot);

            TextView label = new TextView(getContext());
            label.setText(ProvisionState.STEP_NAMES[i]);
            label.setTextSize(14f);
            label.setTextColor(0xFF7B88A6);
            LinearLayout.LayoutParams lbLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lbLp.leftMargin = dp(12);
            row.addView(label, lbLp);
            stepLabels.add(label);

            stepsCard.addView(row);
        }

        tvHint = new TextView(getContext());
        tvHint.setText("");
        tvHint.setTextColor(0xFFFBBF24);
        tvHint.setTextSize(13f);
        tvHint.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams hintLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        hintLp.topMargin = dp(12);
        col.addView(tvHint, hintLp);

        View spacer = new View(getContext());
        LinearLayout.LayoutParams spacerLp = new LinearLayout.LayoutParams(1, 0);
        spacerLp.weight = 1f;
        col.addView(spacer, spacerLp);

        TextView note = new TextView(getContext());
        note.setText("Automatic — only takes a few seconds");
        note.setTextColor(0xFF5A6785);
        note.setTextSize(12f);
        note.setGravity(Gravity.CENTER);
        col.addView(note);

        btnHide = new TextView(getContext());
        btnHide.setText("Hide");
        btnHide.setTextColor(0xFF93A4C8);
        btnHide.setTextSize(13f);
        btnHide.setGravity(Gravity.CENTER);
        btnHide.setPadding(dp(14), dp(10), dp(14), dp(10));
        btnHide.setVisibility(GONE);
        LinearLayout.LayoutParams hideLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        hideLp.topMargin = dp(4);
        col.addView(btnHide, hideLp);

        addView(col);
        refresh();
    }

    public void attach() {
        ProvisionState.addListener(this);
        refresh();
    }

    public void detach() {
        ProvisionState.removeListener(this);
    }

    @Override
    public void onProvisionState() {
        refresh();
    }

    private void refresh() {
        if (ring == null) return;
        int pct = ProvisionState.percent;
        ring.setProgress(pct);
        tvStatus.setText(ProvisionState.label);
        tvStatus.setTextColor(ProvisionState.done ? 0xFF4ADE80 : 0xFFE6ECF8);

        String hint = ProvisionState.hint;
        tvHint.setText(hint == null ? "" : hint);
        tvHint.setVisibility((hint == null || hint.isEmpty()) ? GONE : VISIBLE);

        int currentStep = ProvisionState.step;
        boolean finished = ProvisionState.done;
        for (int i = 0; i < stepDots.size(); i++) {
            TextView dot = stepDots.get(i);
            TextView label = stepLabels.get(i);
            boolean done = finished || i < currentStep;
            boolean active = !finished && i == currentStep;

            GradientDrawable bg = new GradientDrawable();
            bg.setShape(GradientDrawable.OVAL);
            if (done) {
                bg.setColor(0xFF22C55E);
                dot.setText("✓");
                label.setTextColor(0xFFC7F9D9);
                label.setTypeface(Typeface.create("sans-serif", Typeface.NORMAL));
            } else if (active) {
                bg.setColor(0xFF2563EB);
                dot.setText("•");
                label.setTextColor(Color.WHITE);
                label.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
            } else {
                bg.setColor(0xFF1B2540);
                bg.setStroke(dp(1), 0xFF2A3757);
                dot.setText("");
                label.setTextColor(0xFF6B7896);
                label.setTypeface(Typeface.create("sans-serif", Typeface.NORMAL));
            }
            dot.setBackground(bg);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            // gentle alpha bump for the active row is skipped — text color already marks it
        }
    }
}

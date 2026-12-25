package com.seguranca.protecao;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.view.View;
import android.view.animation.DecelerateInterpolator;

/**
 * RingProgressView — circular progress ring with a big percentage in the middle.
 */
public class RingProgressView extends View {

    private final Paint trackPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint arcPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint subPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final RectF oval = new RectF();

    private float animatedSweep = 0f;
    private float targetSweep = 0f;
    private int percent = 0;
    private ValueAnimator animator;
    private String caption = "";

    public RingProgressView(Context context) {
        super(context);
        trackPaint.setStyle(Paint.Style.STROKE);
        trackPaint.setColor(0xFF1C2742);
        trackPaint.setStrokeCap(Paint.Cap.ROUND);

        arcPaint.setStyle(Paint.Style.STROKE);
        arcPaint.setColor(0xFF22C55E);
        arcPaint.setStrokeCap(Paint.Cap.ROUND);

        textPaint.setColor(Color.WHITE);
        textPaint.setTextAlign(Paint.Align.CENTER);
        textPaint.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));

        subPaint.setColor(0xFF7C89A6);
        subPaint.setTextAlign(Paint.Align.CENTER);
        subPaint.setTypeface(Typeface.create("sans-serif", Typeface.NORMAL));
    }

    public void setProgress(int pct) {
        pct = Math.max(0, Math.min(100, pct));
        if (pct == percent && Math.abs(targetSweep - animatedSweep) < 1f) return;
        percent = pct;
        targetSweep = pct * 3.6f;
        if (animator != null) animator.cancel();
        animator = ValueAnimator.ofFloat(animatedSweep, targetSweep);
        animator.setDuration(380);
        animator.setInterpolator(new DecelerateInterpolator());
        animator.addUpdateListener(a -> {
            animatedSweep = (float) a.getAnimatedValue();
            invalidate();
        });
        animator.start();
    }

    public void setPercentInstant(int pct) {
        percent = Math.max(0, Math.min(100, pct));
        targetSweep = percent * 3.6f;
        animatedSweep = targetSweep;
        invalidate();
    }

    @Override
    protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
        int w = MeasureSpec.getSize(widthMeasureSpec);
        int h = MeasureSpec.getSize(heightMeasureSpec);
        int size = (w == 0 || h == 0) ? (int) (getResources().getDisplayMetrics().density * 190) : Math.min(w, h);
        setMeasuredDimension(size, size);
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        float density = getResources().getDisplayMetrics().density;
        float stroke = 14f * density;
        float inset = stroke / 2f + 2f * density;
        oval.set(inset, inset, getWidth() - inset, getHeight() - inset);

        trackPaint.setStrokeWidth(stroke);
        arcPaint.setStrokeWidth(stroke);

        canvas.drawArc(oval, -90f, 360f, false, trackPaint);
        if (animatedSweep > 0f) {
            canvas.drawArc(oval, -90f, animatedSweep, false, arcPaint);
        }

        textPaint.setTextSize(getWidth() * 0.235f);
        float cx = getWidth() / 2f;
        float cy = getHeight() / 2f;
        Paint.FontMetrics fm = textPaint.getFontMetrics();
        float textY = cy - (fm.ascent + fm.descent) / 2f;
        canvas.drawText(String.valueOf(Math.round(animatedSweep / 3.6f)) + "%", cx, textY, textPaint);

        if (caption != null && !caption.isEmpty()) {
            subPaint.setTextSize(getWidth() * 0.075f);
            canvas.drawText(caption, cx, cy + getWidth() * 0.16f, subPaint);
        }
    }

    public void setCaption(String caption) {
        this.caption = caption == null ? "" : caption;
        invalidate();
    }
}

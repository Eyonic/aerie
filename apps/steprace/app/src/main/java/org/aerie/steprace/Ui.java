package org.aerie.steprace;

import android.content.Context;
import android.graphics.Insets;
import android.os.Build;
import android.view.View;
import android.view.WindowInsets;

/** Small view helpers shared by the activities. */
final class Ui {
    static final int COLOR_BG = 0xFF0B0B12;
    static final int COLOR_SURFACE = 0xFF161622;
    static final int COLOR_ACCENT = 0xFF7C6CFF;
    static final int COLOR_TEXT = 0xFFF2F2F7;
    static final int COLOR_TEXT_DIM = 0xFF9A9AB0;
    static final int COLOR_ERROR = 0xFFFF6B81;

    private Ui() { }

    static int dp(Context context, int value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }

    /**
     * Android 15 enforces edge-to-edge for targetSdk 35: pad the root so
     * nothing sits under the status/navigation bars or a cutout. On Android 14
     * the decor still fits system windows by itself, so padding there would
     * double-inset.
     */
    static void applySafeInsets(final View content, final boolean includeIme,
                                final int basePaddingPx) {
        content.setPadding(basePaddingPx, basePaddingPx, basePaddingPx, basePaddingPx);
        if (Build.VERSION.SDK_INT < 35) return;
        content.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override public WindowInsets onApplyWindowInsets(View view, WindowInsets windowInsets) {
                int types = WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout();
                if (includeIme) types |= WindowInsets.Type.ime();
                Insets safe = windowInsets.getInsets(types);
                view.setPadding(basePaddingPx + safe.left, basePaddingPx + safe.top,
                        basePaddingPx + safe.right, basePaddingPx + safe.bottom);
                // These edges are consumed natively; hand zeros to children (the
                // WebView) so CSS env(safe-area-*) cannot apply them twice.
                return new WindowInsets.Builder(windowInsets)
                        .setInsets(types, Insets.NONE)
                        .build();
            }
        });
        content.requestApplyInsets();
    }
}

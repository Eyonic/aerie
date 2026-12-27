package org.aerie.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.BitmapShader;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Shader;

import java.io.File;
import java.io.FileOutputStream;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * App-private persistence for the widget: the last played item (minimal
 * metadata + a small artwork thumbnail) so the widget can show it while the
 * app is not running, plus the per-install secret that authenticates the
 * widget's launch intents to the exported MainActivity.
 */
final class WidgetStore {
    private WidgetStore() { }

    private static final String PREFS = "aerie_widget";
    private static final String ART_FILE = "widget-last-art.png";
    /** RemoteViews travel over binder (~1 MB transaction limit, shared by every
     *  bitmap in the update). 256 px ≈ 256 KB ARGB covers a ~96 dp tile at xxhdpi. */
    static final int THUMB_PX = 256;
    /** Tiny on purpose: stretched to the widget it becomes a soft colour wash. */
    static final int BLUR_PX = 12;

    // One ordered writer so "clear art" and "save new art" never race.
    private static final ExecutorService IO = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "aerie-widget-io");
        t.setDaemon(true);
        return t;
    });

    private static SharedPreferences prefs(Context c) {
        return c.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static void saveState(Context c, WidgetModel.State s) {
        if (s == null || s.title == null || s.title.trim().isEmpty()) return;
        prefs(c).edit()
                .putString("title", s.title)
                .putString("subtitle", s.subtitle == null ? "" : s.subtitle)
                .putString("kind", s.kind == null ? "" : s.kind)
                .putString("art_url", s.artUrl == null ? "" : s.artUrl)
                .putBoolean("has_queue", s.hasQueue)
                .putLong("position", Math.max(0, s.positionMs))
                .putLong("duration", Math.max(0, s.durationMs))
                .apply();
    }

    /** The persisted last item (never live), or null when nothing was played. */
    static WidgetModel.State load(Context c) {
        SharedPreferences p = prefs(c);
        String title = p.getString("title", "");
        if (title == null || title.isEmpty()) return null;
        WidgetModel.State s = new WidgetModel.State();
        s.title = title;
        s.subtitle = p.getString("subtitle", "");
        s.kind = WidgetModel.normalizeKind(p.getString("kind", ""), s.subtitle);
        s.artUrl = p.getString("art_url", "");
        s.hasQueue = p.getBoolean("has_queue", false);
        s.positionMs = p.getLong("position", 0);
        s.durationMs = p.getLong("duration", 0);
        s.playing = false;
        s.live = false;
        return s;
    }

    /** Persist (or, with a null thumb, forget) the artwork for artUrl. Async. */
    static void saveArt(Context c, String artUrl, Bitmap thumb) {
        final Context app = c.getApplicationContext();
        final String url = artUrl == null ? "" : artUrl;
        IO.execute(() -> {
            File f = new File(app.getFilesDir(), ART_FILE);
            if (thumb == null) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
                prefs(app).edit().putString("thumb_url", "").apply();
                return;
            }
            File tmp = new File(app.getFilesDir(), ART_FILE + ".tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                thumb.compress(Bitmap.CompressFormat.PNG, 100, out);
                out.getFD().sync();
            } catch (Exception e) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
                return;
            }
            if (tmp.renameTo(f)) prefs(app).edit().putString("thumb_url", url).apply();
        });
    }

    /** The persisted thumbnail if it belongs to artUrl, else null. */
    static Bitmap loadArt(Context c, String artUrl) {
        if (artUrl == null || artUrl.isEmpty()) return null;
        if (!artUrl.equals(prefs(c).getString("thumb_url", ""))) return null;
        File f = new File(c.getApplicationContext().getFilesDir(), ART_FILE);
        if (!f.isFile()) return null;
        try { return BitmapFactory.decodeFile(f.getAbsolutePath()); }
        catch (Throwable t) { return null; }
    }

    /** Sign-out / server change: forget the last item (it belongs to that account). */
    static void clear(Context c) {
        final Context app = c.getApplicationContext();
        String secret = prefs(app).getString("secret", null);
        SharedPreferences.Editor e = prefs(app).edit().clear();
        if (secret != null) e.putString("secret", secret);
        e.apply();
        saveArt(app, "", null);
    }

    // ---- Launch-intent authentication ----

    static synchronized String secret(Context c) {
        SharedPreferences p = prefs(c);
        String s = p.getString("secret", null);
        if (s != null && s.length() == 32) return s;
        byte[] b = new byte[16];
        new SecureRandom().nextBytes(b);
        StringBuilder hex = new StringBuilder(32);
        for (byte x : b) hex.append(String.format(java.util.Locale.ROOT, "%02x", x & 0xff));
        s = hex.toString();
        p.edit().putString("secret", s).apply();  // in-memory at once; disk async
        return s;
    }

    static boolean validSecret(Context c, String candidate) {
        if (candidate == null) return false;
        String s = prefs(c).getString("secret", null);
        if (s == null) return false;
        return MessageDigest.isEqual(s.getBytes(), candidate.getBytes());
    }

    // ---- Artwork shaping (runs on the artwork download thread) ----

    /** Center-cropped, ≤THUMB_PX square with rounded corners. */
    static Bitmap thumb(Bitmap src) {
        if (src == null || src.getWidth() <= 0 || src.getHeight() <= 0) return null;
        Bitmap square = squareCrop(src, THUMB_PX);
        int size = square.getWidth();
        Bitmap out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(out);
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        paint.setShader(new BitmapShader(square, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP));
        float r = size * 0.10f;
        canvas.drawRoundRect(new RectF(0, 0, size, size), r, r, paint);
        if (square != src) square.recycle();
        return out;
    }

    /** A tiny downscale; ImageView scaling turns it into a blurred colour wash. */
    static Bitmap blur(Bitmap src) {
        if (src == null || src.getWidth() <= 0 || src.getHeight() <= 0) return null;
        Bitmap square = squareCrop(src, Math.max(BLUR_PX * 4, 48));
        Bitmap tiny = Bitmap.createScaledBitmap(square, BLUR_PX, BLUR_PX, true);
        if (square != src && square != tiny) square.recycle();
        return tiny;
    }

    private static Bitmap squareCrop(Bitmap src, int maxPx) {
        int w = src.getWidth(), h = src.getHeight();
        int side = Math.min(w, h);
        Bitmap cropped = (w == h) ? src
                : Bitmap.createBitmap(src, (w - side) / 2, (h - side) / 2, side, side);
        if (side <= maxPx) return cropped;
        Bitmap scaled = Bitmap.createScaledBitmap(cropped, maxPx, maxPx, true);
        if (cropped != src && cropped != scaled) cropped.recycle();
        return scaled;
    }
}

package org.aerie.steprace;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Parcelable;
import android.os.SystemClock;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Full-screen WebView on {@code <activeBase>/steprace?embed=1} plus the
 * {@code StepRaceNative} bridge. Active base = first reachable of the
 * configured LAN/public addresses (verified /api/health probe).
 */
public class MainActivity extends Activity implements StepSync.Listener {
    private static final int REQUEST_HEALTH = 71;
    private static final int REQUEST_CAMERA = 72;
    private static final int REQUEST_NOTIFICATIONS = 73;
    private static final int REQUEST_FILE_CHOOSER = 81;
    private static final String BRIDGE_NAME = "StepRaceNative";
    private static final String PAGE_PATH = "/steprace?embed=1";
    private static final int MAX_AUTO_RELOADS = 2;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();

    private FrameLayout root;
    private WebView web;
    private LinearLayout panel;
    private TextView panelText;
    private Button retryButton;
    private Button signOutButton;

    /** Main-frame URL. Written on the UI thread, read on the JavaBridge thread. */
    private volatile String pageUrl;
    /** Configured server bases; the bridge only answers pages from these origins. */
    private volatile List<String> bases = Collections.emptyList();

    private String activeBase;
    private boolean pageLoaded;
    private boolean pageFailed;
    private boolean probing;
    private boolean destroyed;
    private boolean leaving;
    private int autoReloads;
    private boolean permissionRequestFromUser;
    private long permissionRequestedAt;
    /** Android handles ONE permission request at a time; a second is dropped. */
    private boolean permissionInFlight;
    private boolean resumed;

    /** The page's pending {@code <input type=file>}. MUST be answered exactly once. */
    private ValueCallback<Uri[]> fileCallback;
    private boolean fileChooserImages;
    private boolean fileChooserMultiple;
    private Intent fileChooserFallback;
    /** MediaStore row handed to the camera app for the current chooser. */
    private Uri cameraUri;

    /** Notification deep link ("chat", "quests") waiting for the page. */
    private String pendingTab;
    /** The tab that went into the URL of the load in progress. */
    private String loadingTab;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (Prefs.token(this) == null) {
            goSetup();
            return;
        }
        bases = Prefs.baseUrls(this);
        takeTab(getIntent());
        cleanUpOrphanCapture();
        buildUi();
        StepSync.setListener(this);
        StepSyncJobService.schedule(this);
        Notifier.ensureChannels(this);
    }

    /** singleTop: a notification / widget tap while the app is already open. */
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        takeTab(intent);
        applyTabIfLoaded();
    }

    @Override
    protected void onStart() {
        super.onStart();
        // The job never notifies while the app is on screen.
        AppState.setForeground(true);
    }

    @Override
    protected void onStop() {
        AppState.setForeground(false);
        super.onStop();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (leaving || root == null) return;
        if (Prefs.token(this) == null) {
            goSetup();
            return;
        }
        resumed = true;
        bases = Prefs.baseUrls(this);
        if (web != null) web.onResume();
        Notifier.cancelAll(this);
        connect();
        askPermissionOnFirstRun();
        postAskNotifications();
        StepSync.request(this, StepSync.REASON_FOREGROUND, null);
    }

    @Override
    protected void onPause() {
        resumed = false;
        if (web != null) web.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        // Never leave the page's file input dangling.
        finishFileChooser(null);
        StepSync.clearListener(this);
        io.shutdown();
        destroyWebView();
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (web != null && web.getVisibility() == View.VISIBLE && web.canGoBack()) {
            web.goBack();
            return;
        }
        super.onBackPressed();
    }

    // ---------------------------------------------------------------- UI --

    private void buildUi() {
        root = new FrameLayout(this);
        root.setBackgroundColor(Ui.COLOR_BG);

        panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setGravity(Gravity.CENTER);
        int pad = Ui.dp(this, 32);
        panel.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("StepRace");
        title.setTextColor(Ui.COLOR_TEXT);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 24);
        title.setGravity(Gravity.CENTER);
        panel.addView(title);

        panelText = new TextView(this);
        panelText.setTextColor(Ui.COLOR_TEXT_DIM);
        panelText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        panelText.setGravity(Gravity.CENTER);
        panelText.setPadding(0, Ui.dp(this, 12), 0, Ui.dp(this, 20));
        panel.addView(panelText);

        retryButton = new Button(this);
        retryButton.setText("Try again");
        retryButton.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                autoReloads = 0;
                pageFailed = true;
                showPanel("Connecting…", false);
                connect();
            }
        });
        panel.addView(retryButton, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        signOutButton = new Button(this);
        signOutButton.setText("Sign out / change server");
        signOutButton.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                doLogout();
            }
        });
        LinearLayout.LayoutParams signOutParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        signOutParams.topMargin = Ui.dp(this, 8);
        panel.addView(signOutButton, signOutParams);

        createWebView();
        root.addView(panel, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        setContentView(root);
        Ui.applySafeInsets(root, false, 0);
        showPanel("Connecting…", false);
    }

    private void showPanel(String text, boolean withButtons) {
        if (panel == null) return;
        panelText.setText(text);
        retryButton.setVisibility(withButtons ? View.VISIBLE : View.GONE);
        signOutButton.setVisibility(withButtons ? View.VISIBLE : View.GONE);
        panel.setVisibility(View.VISIBLE);
        if (web != null) web.setVisibility(View.INVISIBLE);
    }

    private void showWeb() {
        if (panel != null) panel.setVisibility(View.GONE);
        if (web != null) web.setVisibility(View.VISIBLE);
    }

    private void createWebView() {
        web = new WebView(this);
        web.setBackgroundColor(Ui.COLOR_BG);
        web.setVisibility(View.INVISIBLE);
        // Index 0: the native panel (added once) always stays on top.
        root.addView(web, 0, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSupportMultipleWindows(false);
        settings.setUserAgentString(settings.getUserAgentString()
                + " StepRaceAndroid/" + BuildConfig.VERSION_NAME);

        // A game UI: no stretch/glow overscroll when the page hits its edges.
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);

        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
        web.addJavascriptInterface(new Bridge(getApplicationContext()), BRIDGE_NAME);
    }

    private void destroyWebView() {
        WebView old = web;
        web = null;
        pageUrl = null;
        pageLoaded = false;
        // The page that asked for a file is gone; release its callback.
        finishFileChooser(null);
        if (old == null) return;
        try {
            if (old.getParent() instanceof ViewGroup) ((ViewGroup) old.getParent()).removeView(old);
            old.stopLoading();
            old.removeJavascriptInterface(BRIDGE_NAME);
            old.destroy();
        } catch (RuntimeException ignored) {
            // The renderer may already be gone.
        }
    }

    // ------------------------------------------------------ connectivity --

    /** Probe the configured bases off-thread, then (re)load if needed. */
    private void connect() {
        if (probing || destroyed || leaving) return;
        probing = true;
        final List<String> candidates = new ArrayList<>(bases);
        io.execute(new Runnable() {
            @Override public void run() {
                final String best = ServerProbe.firstHealthy(candidates);
                main.post(new Runnable() {
                    @Override public void run() {
                        onProbed(best);
                    }
                });
            }
        });
    }

    private void onProbed(String best) {
        probing = false;
        if (destroyed || leaving || root == null) return;
        if (best == null) {
            // Keep a page that is already working; otherwise offer a retry.
            if (!pageLoaded || pageFailed) {
                showPanel("Can't reach your Aerie server.\nCheck your connection and try again.", true);
            }
            return;
        }
        boolean baseChanged = !best.equals(activeBase);
        if (baseChanged || pageFailed || !pageLoaded) {
            activeBase = best;
            loadPage();
        } else {
            applyTabIfLoaded();
        }
    }

    private void loadPage() {
        if (activeBase == null) return;
        if (web == null) createWebView();
        pageFailed = false;
        pageLoaded = false;
        // A notification deep link rides along as the fragment (#chat, #quests);
        // it stays pending until the page really finished loading.
        String tab = pendingTab;
        loadingTab = tab;
        web.loadUrl(activeBase + PAGE_PATH + (tab == null ? "" : "#" + tab));
    }

    // --------------------------------------------------------- deep link --

    private void takeTab(Intent intent) {
        if (intent == null) return;
        String tab;
        try {
            tab = StepMath.safeTab(intent.getStringExtra(Notifier.EXTRA_TAB));
            // Consume it: a later re-delivery of this Intent must not jump again.
            intent.removeExtra(Notifier.EXTRA_TAB);
        } catch (RuntimeException e) {
            return;
        }
        if (tab != null) pendingTab = tab;
    }

    /** Page already showing: switch tab in place (no reload). */
    private void applyTabIfLoaded() {
        String tab = pendingTab;
        if (tab == null || web == null || !pageLoaded || pageFailed) return;
        if (!StepMath.originAllowed(pageUrl, bases)) return;
        pendingTab = null;
        // tab is [a-z]{1,16} (StepMath.safeTab), so it is safe inside the script.
        web.evaluateJavascript("(function(t){try{"
                + "if(typeof window.__stepRaceOpenTab==='function'){window.__stepRaceOpenTab(t);return;}"
                + "if(location.hash==='#'+t){window.dispatchEvent(new HashChangeEvent('hashchange'));}"
                + "else{location.hash='#'+t;}"
                + "}catch(e){}})('" + tab + "')", null);
    }

    private void onMainFrameFailed() {
        pageFailed = true;
        pageLoaded = false;
        if (autoReloads < MAX_AUTO_RELOADS) {
            autoReloads++;
            showPanel("Reconnecting…", false);
            // The active address may have stopped working (left the house):
            // re-probe, which reloads from whichever address answers now.
            connect();
        } else {
            showPanel("Couldn't load StepRace from your Aerie server.", true);
        }
    }

    private final class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (!request.isForMainFrame()) return false;
            Uri uri = request.getUrl();
            String url = uri == null ? "" : uri.toString();
            if (StepMath.originAllowed(url, bases)) return false;
            openExternally(uri);
            return true;
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            if (view == web) pageUrl = url;
        }

        @Override
        public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
            if (view == web) pageUrl = url;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (view != web) return;
            pageUrl = url;
            if (pageFailed) return;
            pageLoaded = true;
            autoReloads = 0;
            showWeb();
            if (pendingTab != null && pendingTab.equals(loadingTab)) {
                // Delivered through the URL fragment of this load.
                pendingTab = null;
            } else {
                // Tapped while this load was already on its way.
                applyTabIfLoaded();
            }
            loadingTab = null;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (view != web || request == null || !request.isForMainFrame()) return;
            onMainFrameFailed();
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            // The default behaviour kills the whole app. Drop the dead WebView
            // and rebuild it instead.
            if (view == web) {
                destroyWebView();
                if (!destroyed && !leaving && root != null) {
                    createWebView();
                    showPanel("Reloading…", false);
                    if (activeBase != null) loadPage(); else connect();
                }
            } else {
                try {
                    if (view.getParent() instanceof ViewGroup) ((ViewGroup) view.getParent()).removeView(view);
                    view.destroy();
                } catch (RuntimeException ignored) {
                    // Already gone.
                }
            }
            return true;
        }
    }

    private void openExternally(Uri uri) {
        if (uri == null) return;
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(java.util.Locale.ROOT);
        boolean allowed = scheme.equals("http") || scheme.equals("https")
                || scheme.equals("mailto") || scheme.equals("tel");
        if (!allowed) return;
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (RuntimeException e) {
            Toast.makeText(this, "No app can open this link", Toast.LENGTH_SHORT).show();
        }
    }

    // -------------------------------------------------------- permissions --

    /**
     * Asked automatically once: the Steps permission on a fresh install, and
     * (also once, e.g. on the first start after updating from 1.0) the
     * optional distance / calories / exercise types. All in ONE Health Connect
     * screen. Later requests only happen from the page's button.
     */
    private void askPermissionOnFirstRun() {
        if (permissionInFlight || !HealthReader.available(this)) return;
        boolean askSteps = !Prefs.askedPermission(this) && !HealthReader.hasReadPermission(this);
        boolean askExtras = !Prefs.askedExtraHealth(this) && HealthReader.missingOptional(this);
        if (!askSteps && !askExtras) return;
        if (askSteps) Prefs.setAskedPermission(this);
        Prefs.setAskedExtraHealth(this);
        requestHealthPermission(false);
    }

    private void requestHealthPermission(boolean fromUser) {
        if (destroyed || leaving) return;
        if (!HealthReader.available(this)) {
            Toast.makeText(this, "Health Connect is not available on this device", Toast.LENGTH_LONG).show();
            return;
        }
        List<String> needed = new ArrayList<>();
        if (!HealthReader.hasReadPermission(this)) needed.add(HealthReader.PERMISSION_READ_STEPS);
        // Optional data types ride along in the same Health Connect screen.
        // Declining them changes nothing for the step upload.
        for (String optional : HealthReader.OPTIONAL_PERMISSIONS) {
            if (!HealthReader.has(this, optional)) needed.add(optional);
        }
        // Background reads exist from Android 15 only.
        if (Build.VERSION.SDK_INT >= 35 && !HealthReader.hasBackgroundPermission(this)) {
            needed.add(HealthReader.PERMISSION_READ_BACKGROUND);
        }
        if (needed.isEmpty()) {
            StepSync.request(this, StepSync.REASON_MANUAL, null);
            return;
        }
        if (permissionInFlight) return;
        permissionInFlight = true;
        permissionRequestFromUser = fromUser;
        permissionRequestedAt = SystemClock.elapsedRealtime();
        try {
            requestPermissions(needed.toArray(new String[0]), REQUEST_HEALTH);
        } catch (RuntimeException e) {
            permissionInFlight = false;
            openHealthConnect();
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQUEST_HEALTH && requestCode != REQUEST_CAMERA
                && requestCode != REQUEST_NOTIFICATIONS) return;
        permissionInFlight = false;
        boolean instant = SystemClock.elapsedRealtime() - permissionRequestedAt < 700L;
        boolean answered = grantResults != null && grantResults.length > 0;

        if (requestCode == REQUEST_CAMERA) {
            // Denied → the chooser simply comes without the camera.
            if (fileCallback != null) launchFileChooser(hasCameraPermission());
            return;
        }

        if (requestCode == REQUEST_NOTIFICATIONS) {
            if (Notifier.enabled(this)) {
                Notifier.ensureChannels(this);
            } else if (permissionRequestFromUser && instant && answered) {
                // Denied twice before: Android no longer shows the dialog.
                openNotificationSettings();
            }
            notifyPage();
            return;
        }

        if (HealthReader.hasReadPermission(this)) {
            StepSync.request(this, StepSync.REASON_MANUAL, null);
            postAskNotifications();
            return;
        }
        // Android answers instantly (no dialog) once a permission was denied
        // twice. When the user explicitly asked, take them to Health Connect.
        if (permissionRequestFromUser && instant && answered) {
            openHealthConnect();
        }
        notifyPage();
    }

    // ------------------------------------------------------ notifications --

    private void postAskNotifications() {
        main.post(new Runnable() {
            @Override public void run() {
                maybeAskNotifications();
            }
        });
    }

    /**
     * POST_NOTIFICATIONS is asked automatically ONCE, and only after the first
     * successful sync (so it never competes with the Health Connect screen on
     * a fresh install). Later requests come from the page (bridge).
     */
    private void maybeAskNotifications() {
        if (destroyed || leaving || !resumed || permissionInFlight) return;
        if (Prefs.askedNotifications(this) || Prefs.lastSyncAt(this) <= 0L) return;
        Prefs.setAskedNotifications(this);
        requestNotificationPermission(false);
    }

    private void requestNotificationPermission(boolean fromUser) {
        if (destroyed || leaving) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            Notifier.ensureChannels(this);
            // Granted, but switched off in the system settings.
            if (fromUser && !Notifier.enabled(this)) openNotificationSettings();
            notifyPage();
            return;
        }
        if (permissionInFlight) return;
        permissionInFlight = true;
        permissionRequestFromUser = fromUser;
        permissionRequestedAt = SystemClock.elapsedRealtime();
        try {
            requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, REQUEST_NOTIFICATIONS);
        } catch (RuntimeException e) {
            permissionInFlight = false;
            if (fromUser) openNotificationSettings();
        }
    }

    private void openNotificationSettings() {
        if (destroyed || leaving) return;
        try {
            Intent settings = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
            settings.putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
            startActivity(settings);
        } catch (RuntimeException e) {
            Toast.makeText(this, "Open Settings → Apps → StepRace → Notifications", Toast.LENGTH_LONG).show();
        }
    }

    // ------------------------------------------------- camera + gallery --

    /**
     * {@code <input type="file">}. Images (Moments, chat photos) get a chooser
     * with the CAMERA on top of the gallery picker. Contract with WebView: the
     * callback is answered exactly once — null = cancelled — or every later
     * file input on the page stays dead.
     */
    private final class Chrome extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                         FileChooserParams params) {
            if (view != web || destroyed || leaving || callback == null) return false;
            // A previous request that never came back must not block this one.
            finishFileChooser(null);
            discardCapture();

            boolean capture = false;
            String[] accept = null;
            int mode = FileChooserParams.MODE_OPEN;
            Intent fallback = null;
            if (params != null) {
                try {
                    capture = params.isCaptureEnabled();
                    accept = params.getAcceptTypes();
                    mode = params.getMode();
                    fallback = params.createIntent();
                } catch (RuntimeException ignored) {
                    // Use the defaults.
                }
            }
            fileCallback = callback;
            fileChooserImages = capture || StepMath.acceptsImages(accept);
            fileChooserMultiple = mode == FileChooserParams.MODE_OPEN_MULTIPLE;
            fileChooserFallback = fallback;

            boolean cameraWanted = fileChooserImages && hasCamera();
            if (cameraWanted && !hasCameraPermission() && !permissionInFlight) {
                // CAMERA is declared in the manifest, so ACTION_IMAGE_CAPTURE
                // needs the grant. Ask right now; the result launches the chooser.
                permissionInFlight = true;
                permissionRequestFromUser = true;
                permissionRequestedAt = SystemClock.elapsedRealtime();
                try {
                    requestPermissions(new String[] {Manifest.permission.CAMERA}, REQUEST_CAMERA);
                    return true;
                } catch (RuntimeException e) {
                    permissionInFlight = false;
                }
            }
            launchFileChooser(cameraWanted && hasCameraPermission());
            return true;
        }
    }

    private boolean hasCamera() {
        try {
            return getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY);
        } catch (RuntimeException e) {
            return false;
        }
    }

    private boolean hasCameraPermission() {
        return checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
    }

    private void launchFileChooser(boolean withCamera) {
        if (fileCallback == null) return;
        if (destroyed || leaving) {
            finishFileChooser(null);
            return;
        }
        try {
            Intent picker;
            if (fileChooserImages || fileChooserFallback == null) {
                picker = new Intent(Intent.ACTION_GET_CONTENT);
                picker.addCategory(Intent.CATEGORY_OPENABLE);
                picker.setType(fileChooserImages ? "image/*" : "*/*");
                if (fileChooserMultiple) picker.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            } else {
                picker = fileChooserFallback;
            }
            Intent chooser = Intent.createChooser(picker, fileChooserImages ? "Add a photo" : "Choose a file");

            if (withCamera && fileChooserImages) {
                Uri output = createCaptureUri();
                if (output != null) {
                    cameraUri = output;
                    Prefs.setPendingCapture(this, output.toString());
                    Intent camera = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                    camera.putExtra(MediaStore.EXTRA_OUTPUT, output);
                    // Let the camera app write into OUR MediaStore row.
                    camera.setClipData(ClipData.newRawUri("", output));
                    camera.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                            | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Parcelable[] {camera});
                }
            }
            startActivityForResult(chooser, REQUEST_FILE_CHOOSER);
        } catch (RuntimeException e) {
            discardCapture();
            finishFileChooser(null);
            Toast.makeText(this, "No app can pick a photo", Toast.LENGTH_SHORT).show();
        }
    }

    /** An (empty) image row in Pictures/StepRace for the camera to fill. No FileProvider needed. */
    private Uri createCaptureUri() {
        try {
            String stamp = new SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(new Date());
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, "StepRace_" + stamp + ".jpg");
            values.put(MediaStore.MediaColumns.MIME_TYPE, "image/jpeg");
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, "Pictures/StepRace");
            return getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
        } catch (RuntimeException e) {
            return null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_FILE_CHOOSER) return;
        Uri camera = cameraUri;
        Uri[] result = null;
        if (resultCode == RESULT_OK) {
            if (camera != null && captureHasContent(camera)) {
                // The camera wrote into our row (its result Intent is often empty).
                result = new Uri[] {camera};
                cameraUri = null;
                Prefs.setPendingCapture(this, null);
            } else {
                result = data == null ? null : pickedUris(data);
            }
        }
        // Cancelled, or a gallery photo was picked: remove the unused empty row.
        discardCapture();
        finishFileChooser(result);
    }

    private static Uri[] pickedUris(Intent data) {
        LinkedHashSet<Uri> uris = new LinkedHashSet<>();
        try {
            ClipData clip = data.getClipData();
            if (clip != null) {
                for (int i = 0; i < clip.getItemCount(); i++) {
                    ClipData.Item item = clip.getItemAt(i);
                    if (item != null && item.getUri() != null) uris.add(item.getUri());
                }
            }
            if (data.getData() != null) uris.add(data.getData());
        } catch (RuntimeException ignored) {
            // Treat as cancelled.
        }
        return uris.isEmpty() ? null : uris.toArray(new Uri[0]);
    }

    private boolean captureHasContent(Uri uri) {
        InputStream in = null;
        try {
            in = getContentResolver().openInputStream(uri);
            return in != null && in.read() >= 0;
        } catch (Exception e) {
            return false;
        } finally {
            if (in != null) {
                try { in.close(); } catch (Exception ignored) { }
            }
        }
    }

    /** Delete the MediaStore row of a capture that did not happen. */
    private void discardCapture() {
        Uri uri = cameraUri;
        cameraUri = null;
        if (uri == null) return;
        Prefs.setPendingCapture(this, null);
        try {
            getContentResolver().delete(uri, null, null);
        } catch (RuntimeException ignored) {
            // Already gone.
        }
    }

    /** The process died while the camera was open: drop the row if it stayed empty. */
    private void cleanUpOrphanCapture() {
        String pending = Prefs.pendingCapture(this);
        if (pending == null) return;
        Prefs.setPendingCapture(this, null);
        try {
            Uri uri = Uri.parse(pending);
            if (!captureHasContent(uri)) getContentResolver().delete(uri, null, null);
        } catch (RuntimeException ignored) {
            // Nothing to clean.
        }
    }

    /** Answer the page's file input — exactly once. */
    private void finishFileChooser(Uri[] result) {
        ValueCallback<Uri[]> callback = fileCallback;
        fileCallback = null;
        fileChooserFallback = null;
        if (callback == null) return;
        try {
            callback.onReceiveValue(result);
        } catch (RuntimeException ignored) {
            // The WebView is gone.
        }
    }

    private void openHealthConnect() {
        if (destroyed || leaving) return;
        try {
            // HealthConnectManager.ACTION_MANAGE_HEALTH_PERMISSIONS
            Intent manage = new Intent("android.health.connect.action.MANAGE_HEALTH_PERMISSIONS");
            manage.putExtra(Intent.EXTRA_PACKAGE_NAME, getPackageName());
            startActivity(manage);
            return;
        } catch (RuntimeException ignored) {
            // Fall through to the Health Connect home screen.
        }
        try {
            startActivity(new Intent("android.health.connect.action.HEALTH_HOME_SETTINGS"));
        } catch (RuntimeException e) {
            Toast.makeText(this, "Open Settings → Health Connect to manage permissions", Toast.LENGTH_LONG).show();
        }
    }

    // --------------------------------------------------------------- sync --

    /** StepSync.Listener — background thread. */
    @Override
    public void onSyncFinished() {
        main.post(new Runnable() {
            @Override public void run() {
                if (destroyed || leaving) return;
                if (Prefs.token(MainActivity.this) == null) {
                    // The server revoked the token (HTTP 401).
                    Toast.makeText(MainActivity.this, "This phone was signed out of StepRace", Toast.LENGTH_LONG).show();
                    goSetup();
                    return;
                }
                notifyPage();
                // First successful sync → the one automatic notification prompt.
                maybeAskNotifications();
            }
        });
    }

    private void notifyPage() {
        if (web == null || !pageLoaded) return;
        if (!StepMath.originAllowed(pageUrl, bases)) return;
        web.evaluateJavascript("window.__stepRaceSynced && window.__stepRaceSynced()", null);
    }

    private void doLogout() {
        if (leaving) return;
        StepSyncJobService.cancel(this);
        Prefs.clearAll(this);
        try {
            WebStorage.getInstance().deleteAllData();
            CookieManager.getInstance().removeAllCookies(null);
        } catch (RuntimeException ignored) {
            // WebView provider unavailable: nothing to clear.
        }
        goSetup();
    }

    private void goSetup() {
        if (leaving) return;
        leaving = true;
        startActivity(new Intent(this, SetupActivity.class));
        finish();
    }

    private String statusJson(Context app) {
        try {
            JSONObject o = new JSONObject();
            String permission;
            if (!HealthReader.available(app)) permission = "unavailable";
            else permission = HealthReader.hasReadPermission(app) ? "granted" : "denied";
            o.put("permission", permission);
            long lastSync = Prefs.lastSyncAt(app);
            o.put("lastSyncAt", lastSync > 0L ? (Object) Long.valueOf(lastSync) : JSONObject.NULL);
            String lastError = Prefs.lastError(app);
            o.put("lastError", lastError == null ? JSONObject.NULL : (Object) lastError);
            o.put("syncing", StepSync.isSyncing());
            o.put("appVersion", BuildConfig.VERSION_NAME);
            o.put("backgroundSync", Build.VERSION.SDK_INT >= 35 && HealthReader.hasBackgroundPermission(app));
            o.put("username", Prefs.username(app));
            // v1.1 additions (older pages ignore unknown fields).
            o.put("notifications", Notifier.enabled(app));
            o.put("extraData", !HealthReader.missingOptional(app));
            // v1.2: the apps that write steps into Health Connect, as seen by
            // the last sync. The uploaded day total is the LARGEST of them —
            // never their sum — and "stepsSource" is the one that won today.
            o.put("sources", sourcesArray(app));
            String winner = Prefs.stepSourceWinner(app);
            o.put("stepsSource", winner == null ? JSONObject.NULL : (Object) winner);
            return o.toString();
        } catch (Exception e) {
            return "{}";
        }
    }

    /** Cached by the last sync; an empty array simply means "not known yet". */
    private static JSONArray sourcesArray(Context app) {
        try {
            String cached = Prefs.stepSources(app);
            if (cached != null) return new JSONArray(cached);
        } catch (Exception ignored) {
            // Corrupt cache: report no sources rather than breaking status().
        }
        return new JSONArray();
    }

    /**
     * window.StepRaceNative. Methods run on WebView's JavaBridge thread, so
     * they never touch the WebView; every call first checks that the current
     * main-frame page belongs to a configured server origin.
     */
    private final class Bridge {
        private final Context app;

        Bridge(Context app) {
            this.app = app;
        }

        private boolean trusted() {
            return !destroyed && !leaving && StepMath.originAllowed(pageUrl, bases);
        }

        @JavascriptInterface
        public String token() {
            if (!trusted()) return "";
            String token = Prefs.token(app);
            return token == null ? "" : token;
        }

        @JavascriptInterface
        public String status() {
            if (!trusted()) return "{}";
            return statusJson(app);
        }

        @JavascriptInterface
        public void syncNow() {
            if (!trusted()) return;
            StepSync.request(app, StepSync.REASON_MANUAL, null);
        }

        @JavascriptInterface
        public void requestPermission() {
            if (!trusted()) return;
            main.post(new Runnable() {
                @Override public void run() {
                    requestHealthPermission(true);
                }
            });
        }

        @JavascriptInterface
        public void openHealthConnect() {
            if (!trusted()) return;
            main.post(new Runnable() {
                @Override public void run() {
                    MainActivity.this.openHealthConnect();
                }
            });
        }

        @JavascriptInterface
        public void logout() {
            if (!trusted()) return;
            main.post(new Runnable() {
                @Override public void run() {
                    doLogout();
                }
            });
        }

        // ------------------------------------------------ bridge v2 (§10) --

        /** Short haptic tick for celebrations; clamped to 1…400 ms. */
        @JavascriptInterface
        public void vibrate(int ms) {
            if (!trusted()) return;
            try {
                VibratorManager manager = app.getSystemService(VibratorManager.class);
                Vibrator vibrator = manager == null ? null : manager.getDefaultVibrator();
                if (vibrator == null || !vibrator.hasVibrator()) return;
                vibrator.vibrate(VibrationEffect.createOneShot(StepMath.clampVibrationMs(ms),
                        VibrationEffect.DEFAULT_AMPLITUDE));
            } catch (RuntimeException ignored) {
                // No vibrator / not allowed right now: purely cosmetic.
            }
        }

        @JavascriptInterface
        public String appVersion() {
            if (!trusted()) return "";
            return BuildConfig.VERSION_NAME;
        }

        @JavascriptInterface
        public boolean notificationsEnabled() {
            if (!trusted()) return false;
            return Notifier.enabled(app);
        }

        @JavascriptInterface
        public void requestNotifications() {
            if (!trusted()) return;
            main.post(new Runnable() {
                @Override public void run() {
                    requestNotificationPermission(true);
                }
            });
        }

        /** Repaint the home-screen widget now; a (throttled) sync refreshes its cache. */
        @JavascriptInterface
        public void refreshWidget() {
            if (!trusted()) return;
            StepWidgetProvider.refresh(app);
            StepSync.request(app, StepSync.REASON_FOREGROUND, null);
        }
    }
}

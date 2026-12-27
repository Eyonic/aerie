package org.aerie.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.Socket;
import java.net.URL;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Cast devices on the network of the phone itself, for a page that comes from a
 * server somewhere else. Finds them and carries bytes; the Cast protocol is in the
 * page (web/src/lib/cast-v2.ts), so that part can be repaired without a new app.
 *
 * Needs no permission up to targetSdk 36. Android asks one for the local network
 * (ACCESS_LOCAL_NETWORK) from apps that target 37.
 */
final class CastBridge {
    /** Runs a script in the page if that is still ours. UI thread. */
    interface Page { void run(String script); }

    private static final int SWEEP_AFTER_MS = 2_500;
    private static final int SEARCH_MS = 6_000;
    /** For a device that was found at the last moment and is still being asked its name. */
    private static final int SEARCH_LIMIT_MS = 8_000;
    private static final int RESOLVE_MS = 2_500;
    private static final int RESOLVE_AGAIN_MS = 300;

    /** By the id the page knows. castOpen gets that and never an address. */
    private static final Map<String, CastDevices.Device> KNOWN = Collections.synchronizedMap(
            new LinkedHashMap<String, CastDevices.Device>() {
                @Override protected boolean removeEldestEntry(Map.Entry<String, CastDevices.Device> eldest) {
                    return size() > 2 * CastDevices.MAX_DEVICES;
                }
            });

    private final Context app;
    private final Page page;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final CastLines lines;
    private final byte[] idSecret;
    private Search search; // UI thread only
    private boolean destroyed; // UI thread only

    CastBridge(Context context, Page page) {
        this.app = context.getApplicationContext();
        this.page = page;
        this.idSecret = idSecret(app.getSharedPreferences("aerie", Context.MODE_PRIVATE));
        this.lines = new CastLines(main::post, bytes -> Base64.encodeToString(bytes, Base64.NO_WRAP),
                (number, event, value) -> page.run("window.__aerieCastSocket && window.__aerieCastSocket("
                        + number + ",'" + event + "'," + CastDevices.quote(value) + ")"));
    }

    /** Kept, so that a device has the same id after a restart of the app. */
    private static byte[] idSecret(SharedPreferences prefs) {
        try {
            byte[] kept = Base64.decode(prefs.getString("cast_id_secret", ""), Base64.DEFAULT);
            if (kept.length == 32) return kept;
        } catch (IllegalArgumentException ignored) { }
        byte[] made = new byte[32];
        new SecureRandom().nextBytes(made);
        prefs.edit().putString("cast_id_secret", Base64.encodeToString(made, Base64.NO_WRAP)).apply();
        return made;
    }

    /** The Wi-Fi itself, also while mobile data or a VPN is the default route. */
    private Network localNetwork() {
        ConnectivityManager manager = app.getSystemService(ConnectivityManager.class);
        if (manager == null) return null;
        Network active = manager.getActiveNetwork();
        Network best = null;
        int bestScore = 0;
        for (Network network : manager.getAllNetworks()) {
            NetworkCapabilities can = manager.getNetworkCapabilities(network);
            // A VPN over Wi-Fi reports the Wi-Fi transport as well.
            if (can == null || can.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue;
            int score = can.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ? 2
                    : can.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ? 1 : 0;
            if (score > 0 && network.equals(active)) score = 3;
            if (score > bestScore) { best = network; bestScore = score; }
        }
        return best;
    }

    // ---- Search ----

    void discover() {
        main.post(() -> {
            if (destroyed) return;
            if (search != null) { search.report(false); return; }
            search = new Search(localNetwork());
            search.start();
        });
    }

    /** All of it on the UI thread; only the sweep has threads of its own. */
    private final class Search {
        private final Network network;
        private final LinkedHashMap<String, CastDevices.Device> found = new LinkedHashMap<>();
        private final ArrayDeque<NsdServiceInfo> unresolved = new ArrayDeque<>();
        private NsdManager nsd;
        private NsdManager.DiscoveryListener listener;
        private Object resolving;
        private CastSweep sweep;
        private boolean swept;
        private boolean over;

        Search(Network network) { this.network = network; }

        void start() {
            if (network == null) { finish(); return; }
            main.postDelayed(this::startSweep, SWEEP_AFTER_MS);
            main.postDelayed(() -> { if (sweep == null || swept) finish(); else sweep.stop(); }, SEARCH_MS);
            main.postDelayed(this::finish, SEARCH_LIMIT_MS);
            listen();
        }

        private void listen() {
            listener = new NsdManager.DiscoveryListener() {
                @Override public void onServiceFound(NsdServiceInfo service) {
                    main.post(() -> {
                        if (over || unresolved.size() >= CastDevices.MAX_DEVICES) return;
                        unresolved.add(service);
                        resolveNext();
                    });
                }
                @Override public void onStartDiscoveryFailed(String type, int error) { main.post(Search.this::startSweep); }
                @Override public void onDiscoveryStarted(String type) { }
                @Override public void onDiscoveryStopped(String type) { }
                @Override public void onServiceLost(NsdServiceInfo service) { }
                @Override public void onStopDiscoveryFailed(String type, int error) { }
            };
            try {
                nsd = app.getSystemService(NsdManager.class);
                String type = "_googlecast._tcp";
                if (Build.VERSION.SDK_INT >= 33)
                    nsd.discoverServices(type, NsdManager.PROTOCOL_DNS_SD, network, main::post, listener);
                else nsd.discoverServices(type, NsdManager.PROTOCOL_DNS_SD, listener);
            } catch (RuntimeException problem) {
                nsd = null;
                startSweep();
            }
        }

        /** Android looks up one service at a time and refuses a second. */
        @SuppressWarnings("deprecation")
        private void resolveNext() {
            if (over || resolving != null || unresolved.isEmpty()) return;
            NsdServiceInfo service = unresolved.remove();
            NsdManager.ResolveListener answer = new NsdManager.ResolveListener() {
                @Override public void onServiceResolved(NsdServiceInfo resolved) {
                    main.post(() -> { if (!over) add(announced(resolved)); next(this, 0); });
                }
                @Override public void onResolveFailed(NsdServiceInfo failed, int error) {
                    main.post(() -> {
                        boolean busy = error == NsdManager.FAILURE_ALREADY_ACTIVE;
                        if (busy && resolving == this) unresolved.add(service);
                        next(this, busy ? RESOLVE_AGAIN_MS : 0);
                    });
                }
            };
            resolving = answer;
            // Some versions never answer for a device that has just left.
            main.postDelayed(() -> {
                if (resolving != answer) return;
                if (Build.VERSION.SDK_INT >= 34) try { nsd.stopServiceResolution(answer); } catch (RuntimeException ignored) { }
                next(answer, 0);
            }, RESOLVE_MS);
            try { nsd.resolveService(service, answer); }
            catch (RuntimeException problem) { next(answer, 0); }
        }

        private void next(Object answer, long delay) {
            if (resolving != answer) return;
            if (delay > 0) { main.postDelayed(() -> next(answer, 0), delay); return; }
            resolving = null;
            resolveNext();
        }

        /** Also when mDNS found something: that says nothing about the devices whose
         *  announcement did not arrive, and may even be one that has left. */
        private void startSweep() {
            if (over || sweep != null) return;
            sweep = new CastSweep(new CastSweep.Net() {
                @Override public Socket socket() throws IOException { return network.getSocketFactory().createSocket(); }
                @Override public HttpURLConnection http(URL url) throws IOException {
                    return (HttpURLConnection) network.openConnection(url, java.net.Proxy.NO_PROXY);
                }
            });
            sweep.start(neighbours(), new CastSweep.Listener() {
                @Override public void found(CastDevices.Device device) { main.post(() -> add(device)); }
                @Override public void finished() {
                    main.post(() -> { swept = true; if (sweep.stopped()) finish(); });
                }
            });
        }

        private List<String> neighbours() {
            ConnectivityManager manager = app.getSystemService(ConnectivityManager.class);
            LinkProperties link = manager == null ? null : manager.getLinkProperties(network);
            if (link != null) for (LinkAddress address : link.getLinkAddresses()) {
                if (!(address.getAddress() instanceof Inet4Address)) continue;
                List<String> range = CastDevices.sweepRange(
                        address.getAddress().getHostAddress(), address.getPrefixLength(), found.keySet());
                if (!range.isEmpty()) return range;
            }
            return Collections.emptyList();
        }

        private void add(CastDevices.Device device) {
            if (over || !CastDevices.add(found, device)) return;
            KNOWN.put(CastDevices.pageId(idSecret, device.id), device);
            report(false);
        }

        void report(boolean done) {
            page.run("window.__aerieCastDevices && window.__aerieCastDevices("
                    + CastDevices.json(done, found.values(), idSecret) + ")");
        }

        private void finish() {
            if (over) return;
            end();
            search = null;
            report(true);
        }

        void end() {
            over = true;
            if (sweep != null) sweep.stop();
            if (nsd != null) try { nsd.stopServiceDiscovery(listener); } catch (RuntimeException ignored) { }
        }
    }

    @SuppressWarnings("deprecation")
    private static CastDevices.Device announced(NsdServiceInfo service) {
        List<InetAddress> addresses = Build.VERSION.SDK_INT >= 34 ? service.getHostAddresses()
                : Collections.singletonList(service.getHost());
        for (InetAddress address : addresses) {
            if (address instanceof Inet4Address) return CastDevices.fromTxt(service.getServiceName(),
                    address.getHostAddress(), service.getPort(), service.getAttributes());
        }
        return null;
    }

    // ---- Connections ----

    int open(String deviceId) {
        CastDevices.Device device = deviceId == null ? null : KNOWN.get(deviceId);
        if (device == null || !CastDevices.localAddress(device.host)) return -1;
        return lines.open(() -> {
            Network network = localNetwork();
            if (network == null) throw new IOException("no Wi-Fi");
            return network.getSocketFactory().createSocket();
        }, device.host, device.port);
    }

    boolean send(int number, String base64) {
        if (base64 == null || base64.length() > CastConnection.MAX_WAITING * 3 / 2) return false;
        try {
            byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
            return bytes.length > 0 && lines.send(number, bytes);
        } catch (IllegalArgumentException ignored) { return false; }
    }

    void close(int number) { lines.close(number); }

    /** A new page: nothing in it understands the connections of the one before. */
    void closeAll() { lines.closeAll(); }

    /** UI thread. */
    void destroy() {
        destroyed = true;
        lines.destroy();
        if (search != null) search.end();
        search = null;
        main.removeCallbacksAndMessages(null);
    }
}

package org.aerie.app;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/** Looks for Cast devices by trying addresses, for networks that drop multicast. No Android classes, so tests can run it. */
final class CastSweep {
    /** The phone's Wi-Fi, or a pretend one. */
    interface Net {
        Socket socket() throws IOException;
        HttpURLConnection http(URL url) throws IOException;
    }

    /** Called from the sweep's own threads. */
    interface Listener {
        void found(CastDevices.Device device);
        /** Last call, also after stop(). */
        void finished();
    }

    private static final int WORKERS = 64;
    private static final int CONNECT_MS = 700;
    private static final int INFO_MS = 2_000;
    private static final int INFO_BYTES = 64 * 1024;

    private final Net net;
    private final int castPort;
    private final int infoPort;
    private volatile boolean stopped;

    CastSweep(Net net) { this(net, CastDevices.CAST_PORT, 8008); }

    CastSweep(Net net, int castPort, int infoPort) {
        this.net = net;
        this.castPort = castPort;
        this.infoPort = infoPort;
    }

    /** No new addresses after this; what is under way ends by its own time limit. */
    void stop() { stopped = true; }

    boolean stopped() { return stopped; }

    void start(List<String> hosts, Listener listener) {
        if (hosts.isEmpty()) { listener.finished(); return; }
        AtomicInteger left = new AtomicInteger(hosts.size());
        ExecutorService pool = Executors.newFixedThreadPool(Math.min(WORKERS, hosts.size()), task -> {
            Thread thread = new Thread(task, "aerie-cast-sweep");
            thread.setDaemon(true);
            return thread;
        });
        for (String host : hosts) pool.execute(() -> {
            try {
                if (!stopped && open(host)) {
                    CastDevices.Device device = CastDevices.fromEureka(host, castPort, info(host));
                    if (device != null) listener.found(device);
                }
            } finally {
                if (left.decrementAndGet() == 0) listener.finished();
            }
        });
        pool.shutdown();
    }

    private boolean open(String host) {
        try (Socket socket = net.socket()) {
            socket.connect(new InetSocketAddress(host, castPort), CONNECT_MS);
            return true;
        } catch (IOException | RuntimeException ignored) { return false; }
    }

    private String info(String host) {
        HttpURLConnection connection = null;
        try {
            long until = System.nanoTime() + INFO_MS * 1_000_000L;
            connection = net.http(new URL("http://" + host + ":" + infoPort
                    + "/setup/eureka_info?params=name,device_info"));
            connection.setConnectTimeout(INFO_MS);
            connection.setReadTimeout(INFO_MS);
            connection.setInstanceFollowRedirects(false);
            if (connection.getResponseCode() != 200) return null;
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            byte[] part = new byte[4096];
            try (InputStream in = connection.getInputStream()) {
                for (int n; (n = in.read(part)) > 0; ) {
                    body.write(part, 0, n);
                    if (body.size() > INFO_BYTES || System.nanoTime() > until) return null;
                }
            }
            return new String(body.toByteArray(), StandardCharsets.UTF_8);
        } catch (IOException | RuntimeException ignored) {
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }
}

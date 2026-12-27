package org.aerie.app;

import org.junit.Test;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/** The sweep against a pretend 192.168.77.x: every address leads to a server on loopback or nowhere. */
public final class CastSweepTest {
    private static final class PretendNet implements CastSweep.Net, AutoCloseable {
        final Set<String> tried = ConcurrentHashMap.newKeySet();
        final Set<String> openHosts;
        final ServerSocket info = new ServerSocket(0, 50, InetAddress.getLoopbackAddress());
        final AtomicInteger castPort = new AtomicInteger();

        PretendNet(Set<String> openHosts, String answer) throws IOException {
            this.openHosts = openHosts;
            Thread server = new Thread(() -> {
                while (!info.isClosed()) try (Socket client = info.accept()) {
                    BufferedReader in = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
                    for (String line = in.readLine(); line != null && !line.isEmpty(); ) line = in.readLine();
                    client.getOutputStream().write(answer.getBytes(StandardCharsets.UTF_8));
                } catch (IOException ignored) { }
            });
            server.setDaemon(true);
            server.start();
        }

        @Override public Socket socket() {
            return new Socket() {
                @Override public void connect(SocketAddress address, int timeout) throws IOException {
                    InetSocketAddress target = (InetSocketAddress) address;
                    tried.add(target.getHostString());
                    castPort.set(target.getPort());
                    if (!openHosts.contains(target.getHostString())) throw new ConnectException("refused");
                }
            };
        }

        @Override public HttpURLConnection http(URL url) throws IOException {
            assertEquals(8008, url.getPort());
            assertEquals("/setup/eureka_info?params=name,device_info", url.getFile());
            return (HttpURLConnection) new URL("http", "127.0.0.1", info.getLocalPort(), url.getFile()).openConnection();
        }

        @Override public void close() throws IOException { info.close(); }
    }

    private static Map<String, CastDevices.Device> sweep(PretendNet net, List<String> hosts, boolean stopFirst) throws Exception {
        Map<String, CastDevices.Device> found = new ConcurrentHashMap<>();
        CountDownLatch finished = new CountDownLatch(1);
        CastSweep sweep = new CastSweep(net);
        if (stopFirst) sweep.stop();
        sweep.start(hosts, new CastSweep.Listener() {
            @Override public void found(CastDevices.Device device) { found.put(device.host, device); }
            @Override public void finished() { finished.countDown(); }
        });
        assertTrue(finished.await(10, TimeUnit.SECONDS));
        return new TreeMap<>(found);
    }

    private static String http(String status, String body) {
        return "HTTP/1.1 " + status + "\r\nContent-Length: " + body.length() + "\r\nConnection: close\r\n\r\n" + body;
    }

    @Test public void findsTheDeviceAmongAWholeNetwork() throws Exception {
        String body = "{\"name\":\"Woonkamer\",\"device_info\":{\"model_name\":\"Chromecast\",\"capabilities\":{\"display_supported\":true}}}";
        try (PretendNet net = new PretendNet(Set.of("192.168.77.9"), http("200 OK", body))) {
            Map<String, CastDevices.Device> found = sweep(net, CastDevices.sweepRange("192.168.77.20", 24, Set.of()), false);
            assertEquals(Set.of("192.168.77.9"), found.keySet());
            CastDevices.Device tv = found.get("192.168.77.9");
            assertEquals("Woonkamer", tv.name);
            assertEquals(Boolean.TRUE, tv.screen);
            assertEquals("192.168.77.9:8009", tv.id);
            assertEquals(8009, net.castPort.get());
            assertEquals(253, net.tried.size());
        }
    }

    @Test public void keepsADeviceThatDoesNotIntroduceItself() throws Exception {
        String huge = String.join("", java.util.Collections.nCopies(100_000, " ")) + "{\"name\":\"x\"}";
        for (String answer : new String[]{http("404 Not Found", ""), http("200 OK", huge), "", "HTTP/1.1 302 Found\r\nLocation: http://example.invalid/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"}) {
            try (PretendNet net = new PretendNet(Set.of("192.168.77.9"), answer)) {
                CastDevices.Device device = sweep(net, List.of("192.168.77.8", "192.168.77.9"), false).get("192.168.77.9");
                assertEquals("Cast device (192.168.77.9)", device.name);
                assertNull(device.screen);
            }
        }
    }

    @Test public void finishesWhenStoppedOrWithNothingToTry() throws Exception {
        try (PretendNet net = new PretendNet(Set.of("192.168.77.9"), "")) {
            assertTrue(sweep(net, CastDevices.sweepRange("192.168.77.20", 24, Set.of()), true).isEmpty());
            assertTrue(sweep(net, List.of(), false).isEmpty());
            assertTrue(net.tried.isEmpty());
        }
    }
}

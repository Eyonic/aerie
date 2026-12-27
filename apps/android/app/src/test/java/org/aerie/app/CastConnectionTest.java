package org.aerie.app;

import org.junit.AfterClass;
import org.junit.BeforeClass;
import org.junit.Test;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLServerSocket;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/** Real TLS on loopback against a self-signed certificate, as a Cast device has. */
public final class CastConnectionTest {
    private static SSLContext device;
    private static File keys;

    @BeforeClass public static void certificate() throws Exception {
        keys = File.createTempFile("aerie-cast-test", ".p12");
        assertTrue(keys.delete());
        Process keytool = new ProcessBuilder(System.getProperty("java.home") + "/bin/keytool", "-genkeypair",
                "-keystore", keys.getPath(), "-storetype", "PKCS12", "-storepass", "pretend", "-alias", "device",
                "-keyalg", "RSA", "-keysize", "2048", "-dname", "CN=pretend device").inheritIO().start();
        assertEquals(0, keytool.waitFor());
        KeyStore store = KeyStore.getInstance("PKCS12");
        try (InputStream in = new FileInputStream(keys)) { store.load(in, "pretend".toCharArray()); }
        KeyManagerFactory managers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        managers.init(store, "pretend".toCharArray());
        device = SSLContext.getInstance("TLS");
        device.init(managers.getKeyManagers(), null, null);
    }

    @AfterClass public static void cleanUp() { assertTrue(keys.delete()); }

    private interface Talk { void with(Socket client) throws Exception; }

    private static SSLServerSocket device(Talk talk) throws IOException {
        SSLServerSocket server = (SSLServerSocket) device.getServerSocketFactory()
                .createServerSocket(0, 5, InetAddress.getLoopbackAddress());
        Thread thread = new Thread(() -> {
            try (Socket client = server.accept()) { talk.with(client); } catch (Exception ignored) { }
        });
        thread.setDaemon(true);
        thread.start();
        return server;
    }

    private static final class Events implements CastConnection.Listener {
        final BlockingQueue<String> order = new LinkedBlockingQueue<>();
        final ByteArrayOutputStream received = new ByteArrayOutputStream();
        @Override public void open() { order.add("open"); }
        @Override public void data(byte[] bytes) { synchronized (received) { received.write(bytes, 0, bytes.length); } order.add("data"); }
        @Override public void close(String reason) { order.add("close " + reason); }
        String next() throws InterruptedException { return order.poll(12, TimeUnit.SECONDS); }
        String afterData() throws InterruptedException {
            String event = next();
            while ("data".equals(event)) event = next();
            return event;
        }
    }

    private static CastConnection connect(ServerSocket server, Events events) {
        CastConnection connection = new CastConnection(Socket::new, "127.0.0.1", server.getLocalPort(), events);
        connection.start();
        return connection;
    }

    private static byte[] pattern(int size) {
        byte[] out = new byte[size];
        for (int i = 0; i < size; i++) out[i] = (byte) (i * 31 + (i >> 8));
        return out;
    }

    @Test public void carriesBytesBothWaysInOrder() throws Exception {
        byte[] sent = pattern(900_000);
        Events events = new Events();
        try (SSLServerSocket server = device(client -> {
            byte[] all = new byte[sent.length];
            int at = 0;
            while (at < all.length) at += client.getInputStream().read(all, at, all.length - at);
            client.getOutputStream().write(all);
            client.getOutputStream().flush();
        })) {
            CastConnection connection = connect(server, events);
            // Also before the handshake is done.
            for (int at = 0; at < sent.length; at += 90_000) assertTrue(connection.send(Arrays.copyOfRange(sent, at, at + 90_000)));
            assertEquals("open", events.next());
            assertEquals("close ended", events.afterData());
            assertArrayEquals(sent, events.received.toByteArray());
            assertFalse(connection.send(new byte[1]));
            assertNull(events.order.poll(300, TimeUnit.MILLISECONDS));
        }
    }

    @Test public void closeStillSendsTheLastMessage() throws Exception {
        BlockingQueue<Integer> arrived = new LinkedBlockingQueue<>();
        Events events = new Events();
        try (SSLServerSocket server = device(client -> {
            int total = 0;
            try { for (int n; (n = client.getInputStream().read(new byte[8192])) > 0; ) total += n; }
            catch (IOException ignored) { /* cut off without a TLS goodbye */ }
            arrived.add(total);
        })) {
            CastConnection connection = connect(server, events);
            assertEquals("open", events.next());
            assertTrue(connection.send(pattern(50_000)));
            connection.close();
            connection.close();
            assertFalse(connection.send(new byte[1]));
            assertEquals("close closed", events.next());
            assertEquals(Integer.valueOf(50_000), arrived.poll(5, TimeUnit.SECONDS));
            assertNull(events.order.poll(300, TimeUnit.MILLISECONDS));
        }
    }

    @Test public void aDeviceThatStopsReadingFillsTheQueueAndCanBeClosed() throws Exception {
        Events events = new Events();
        try (SSLServerSocket server = device(client -> { client.getInputStream().read(); Thread.sleep(20_000); })) {
            CastConnection connection = connect(server, events);
            assertEquals("open", events.next());
            assertFalse(connection.send(new byte[CastConnection.MAX_WAITING + 1]));
            int accepted = 0;
            while (accepted < 500 && connection.send(new byte[256 * 1024])) { accepted++; Thread.sleep(5); }
            assertTrue("accepted " + accepted, accepted >= 4 && accepted < 500);
            long start = System.nanoTime();
            connection.close();
            assertTrue("close() may not block", System.nanoTime() - start < 200_000_000L);
            assertEquals("close closed", events.next());
            assertTrue(System.nanoTime() - start < 4_000_000_000L);
        }
    }

    @Test public void reportsADeviceThatIsNotThere() throws Exception {
        int port;
        try (ServerSocket gone = new ServerSocket(0, 1, InetAddress.getLoopbackAddress())) { port = gone.getLocalPort(); }
        Events events = new Events();
        new CastConnection(Socket::new, "127.0.0.1", port, events).start();
        assertEquals("close unreachable", events.next());
        Events noWifi = new Events();
        new CastConnection(() -> { throw new IOException("no Wi-Fi"); }, "127.0.0.1", port, noWifi).start();
        assertEquals("close unreachable", noWifi.next());
    }

    @Test public void givesUpOnASilentHandshakeAndCanBeClosedDuringIt() throws Exception {
        try (ServerSocket silent = new ServerSocket(0, 5, InetAddress.getLoopbackAddress())) {
            Events slow = new Events(), closed = new Events();
            long start = System.nanoTime();
            connect(silent, slow);
            CastConnection other = connect(silent, closed);
            Thread.sleep(200);
            other.close();
            assertEquals("close closed", closed.next());
            assertTrue(System.nanoTime() - start < 2_000_000_000L);
            assertEquals("close timeout", slow.next());
            long took = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
            assertTrue("took " + took, took >= 7_500 && took < 10_000);
            assertEquals(List.of(), List.copyOf(slow.order));
        }
    }
}

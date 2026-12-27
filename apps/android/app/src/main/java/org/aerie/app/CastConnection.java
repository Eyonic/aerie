package org.aerie.app;

import android.annotation.SuppressLint;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * One TLS connection to a Cast device. It only carries bytes; the page speaks the
 * Cast protocol. All network work, closing included, happens on its own two threads.
 */
final class CastConnection {
    interface Sockets { Socket create() throws IOException; }

    /** open, then data in order, then exactly one close. Called from one thread at a time. */
    interface Listener {
        void open();
        void data(byte[] bytes);
        void close(String reason);
    }

    static final int MAX_WAITING = 1024 * 1024;
    private static final int READY_MS = 8_000;
    /** The last message is often "stop": give it a moment before the line goes. */
    private static final int LINGER_MS = 1_000;

    private static final ScheduledExecutorService CLOCK = Executors.newSingleThreadScheduledExecutor(task -> {
        Thread thread = new Thread(task, "aerie-cast-clock");
        thread.setDaemon(true);
        return thread;
    });

    private final Sockets sockets;
    private final String host;
    private final int port;
    private final Listener listener;

    private final Object lock = new Object();
    private final ArrayDeque<byte[]> waiting = new ArrayDeque<>();
    private int waitingBytes;
    private boolean ready;
    private boolean closing;
    /** Why it ended; the first reason counts. */
    private String reason;
    private Socket raw;

    CastConnection(Sockets sockets, String host, int port, Listener listener) {
        this.sockets = sockets;
        this.host = host;
        this.port = port;
        this.listener = listener;
    }

    void start() { new Thread(this::run, "aerie-cast-read").start(); }

    /** False when it is closed or too much is waiting already. */
    boolean send(byte[] bytes) {
        synchronized (lock) {
            if (closing || bytes.length > MAX_WAITING - waitingBytes) return false;
            waiting.add(bytes);
            waitingBytes += bytes.length;
            lock.notifyAll();
            return true;
        }
    }

    /** Sends what is waiting, then closes. Never blocks. */
    void close() {
        synchronized (lock) {
            if (closing) return;
            closing = true;
            if (reason == null) reason = "closed";
            lock.notifyAll();
            // Closing can block as well, so not even this may run on the caller's thread.
            CLOCK.schedule(() -> cut("closed"), ready ? LINGER_MS : 0, TimeUnit.MILLISECONDS);
        }
    }

    /** Breaks off whatever the two threads are waiting for. */
    private void cut(String why) {
        Socket socket;
        synchronized (lock) {
            closing = true;
            if (reason == null) reason = why;
            socket = raw;
            lock.notifyAll();
        }
        if (socket == null) return;
        try {
            // Closing the socket under TLS does not wake every Android version; this does.
            // The reading thread closes it then.
            if (!socket.isConnected()) socket.close();
            else { socket.shutdownInput(); socket.shutdownOutput(); }
        } catch (IOException ignored) { }
    }

    private void run() {
        ScheduledFuture<?> limit =
                CLOCK.schedule(() -> cut("timeout"), READY_MS, TimeUnit.MILLISECONDS);
        SSLSocket tls = null;
        try {
            Socket socket = sockets.create();
            synchronized (lock) {
                raw = socket;
                if (closing) throw new IOException("closed");
            }
            socket.connect(new InetSocketAddress(host, port), READY_MS);
            socket.setTcpNoDelay(true);
            tls = (SSLSocket) selfSigned().getSocketFactory().createSocket(socket, host, port, true);
            tls.startHandshake();
            InputStream in = tls.getInputStream();
            OutputStream out = tls.getOutputStream();
            synchronized (lock) {
                if (closing) throw new IOException("closed");
                ready = true;
                limit.cancel(false);
            }
            listener.open();
            new Thread(() -> write(out), "aerie-cast-write").start();
            byte[] part = new byte[16 * 1024];
            for (int n; (n = in.read(part)) >= 0; ) if (n > 0) listener.data(Arrays.copyOf(part, n));
            cut("ended");
        } catch (Exception problem) {
            cut(problem instanceof SocketTimeoutException ? "timeout" : ready ? "lost" : "unreachable");
        } finally {
            limit.cancel(false);
            cut("lost");
            try { if (tls != null) tls.close(); } catch (IOException | RuntimeException ignored) { }
            try { if (raw != null) raw.close(); } catch (IOException ignored) { }
            listener.close(reason);
        }
    }

    private void write(OutputStream out) {
        try {
            for (;;) {
                byte[] next;
                synchronized (lock) {
                    while (waiting.isEmpty() && !closing) lock.wait();
                    next = waiting.peek();
                }
                if (next == null) break;
                out.write(next);
                out.flush();
                synchronized (lock) {
                    waiting.remove();
                    waitingBytes -= next.length;
                }
            }
            cut("closed");
        } catch (Exception ignored) { cut("lost"); }
    }

    /** Cast devices sign their own certificate, so there is nothing to compare it with.
     *  Used for these connections only, which never carry Aerie's session. */
    @SuppressLint("CustomX509TrustManager")
    private static SSLContext selfSigned() throws GeneralSecurityException {
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(null, new TrustManager[]{new X509TrustManager() {
            @SuppressLint("TrustAllX509TrustManager")
            @Override public void checkClientTrusted(X509Certificate[] chain, String type) { }
            @SuppressLint("TrustAllX509TrustManager")
            @Override public void checkServerTrusted(X509Certificate[] chain, String type) { }
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        }}, new SecureRandom());
        return context;
    }
}

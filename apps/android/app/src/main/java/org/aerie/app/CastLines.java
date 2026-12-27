package org.aerie.app;

import java.security.SecureRandom;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Executor;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;

/** The connections the page has open, by number. No Android classes, so tests can run it. */
final class CastLines {
    /** On the UI thread. */
    interface Page { void tell(int number, String event, String value); }

    static final int MAX_OPEN = 4;
    private static final SecureRandom RANDOM = new SecureRandom();

    private final Executor ui;
    private final Function<byte[], String> base64;
    private final Page page;
    /** Holds a device back that sends faster than the page can take. */
    private final Semaphore room = new Semaphore(64);
    private final Map<Integer, Line> lines = new LinkedHashMap<>();
    private volatile boolean destroyed;

    CastLines(Executor ui, Function<byte[], String> base64, Page page) {
        this.ui = ui;
        this.base64 = base64;
        this.page = page;
    }

    private final class Line implements CastConnection.Listener {
        final int number;
        final CastConnection connection;
        /** The page that opened it is probably gone: only its end is still worth telling. */
        volatile boolean left;

        Line(int number, CastConnection.Sockets sockets, String host, int port) {
            this.number = number;
            connection = new CastConnection(sockets, host, port, this);
        }

        @Override public void open() { tell("open", ""); }

        @Override public void data(byte[] bytes) { tell("data", base64.apply(bytes)); }

        @Override public void close(String reason) {
            synchronized (lines) { lines.remove(number, this); }
            tell("close", reason);
        }

        private boolean pointless(String event) { return destroyed || left && !"close".equals(event); }

        private void tell(String event, String value) {
            boolean counted = false;
            try { while (!pointless(event) && !(counted = room.tryAcquire(1, TimeUnit.SECONDS))) { } }
            catch (InterruptedException ignored) { return; }
            if (!counted) return;
            ui.execute(() -> {
                room.release();
                if (!pointless(event)) page.tell(number, event, value);
            });
        }
    }

    /** A number above 0, or -1 when too many are open. */
    int open(CastConnection.Sockets sockets, String host, int port) {
        Line line;
        synchronized (lines) {
            if (destroyed || lines.size() >= MAX_OPEN) return -1;
            // Every frame in the page can call the bridge, also one that is locked up in a
            // sandbox. It must not be able to guess a connection of the page itself.
            int number;
            do number = 1 + RANDOM.nextInt(Integer.MAX_VALUE); while (lines.containsKey(number));
            line = new Line(number, sockets, host, port);
            lines.put(number, line);
        }
        line.connection.start();
        return line.number;
    }

    boolean send(int number, byte[] bytes) {
        Line line;
        synchronized (lines) { line = lines.get(number); }
        return line != null && line.connection.send(bytes);
    }

    void close(int number) {
        Line line;
        // Out of the list at once: the page may open the next one right away.
        synchronized (lines) { line = lines.remove(number); }
        if (line != null) line.connection.close();
    }

    /** For a new page. Android tells of it a moment after its scripts started, so one of
     *  these may be the new page's own: that is why each still reports its end. */
    void closeAll() {
        synchronized (lines) {
            for (Line line : lines.values()) { line.left = true; line.connection.close(); }
            lines.clear();
        }
    }

    void destroy() {
        synchronized (lines) { destroyed = true; }
        closeAll();
    }
}

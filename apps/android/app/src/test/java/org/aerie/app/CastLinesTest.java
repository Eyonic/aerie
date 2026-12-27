package org.aerie.app;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.Base64;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/** Against a server on loopback that accepts and then says nothing: enough for everything but the bytes. */
public final class CastLinesTest {
    private final BlockingQueue<String> told = new LinkedBlockingQueue<>();
    private ExecutorService ui;
    private ServerSocket silent;
    private CastLines lines;

    @Before public void start() throws IOException {
        ui = Executors.newSingleThreadExecutor();
        silent = new ServerSocket(0, 50, InetAddress.getLoopbackAddress());
        lines = new CastLines(ui, Base64.getEncoder()::encodeToString,
                (number, event, value) -> told.add(number + " " + event + " " + value));
    }

    @After public void stop() throws IOException {
        lines.destroy();
        silent.close();
        ui.shutdown();
    }

    private int open() { return lines.open(Socket::new, "127.0.0.1", silent.getLocalPort()); }

    @Test public void numbersCannotBeGuessed() {
        Set<Integer> numbers = new HashSet<>();
        int small = 0;
        for (int i = 0; i < 40; i++) {
            int number = open();
            assertTrue("" + number, number > 0);
            numbers.add(number);
            if (number < 1_000_000) small++;
            lines.close(number);
        }
        assertEquals(40, numbers.size());
        assertTrue("counting: " + numbers, small < 5);
    }

    @Test public void anotherNumberReachesNothing() throws Exception {
        int number = open();
        for (int other : new int[]{0, 1, 2, -1, number + 1, number - 1}) {
            assertFalse(lines.send(other, new byte[1]));
            lines.close(other);
        }
        assertTrue(lines.send(number, new byte[1]));
        assertNull(told.poll(300, TimeUnit.MILLISECONDS));
    }

    @Test public void aNewPageHearsTheEndOfWhatItOpenedTooEarly() throws Exception {
        Set<String> expected = new HashSet<>();
        for (int i = 0; i < CastLines.MAX_OPEN; i++) expected.add(open() + " close closed");
        assertEquals(-1, open());
        lines.closeAll();
        // Room for the new page at once.
        int next = open();
        assertTrue(next > 0);
        Set<String> heard = new HashSet<>();
        for (int i = 0; i < CastLines.MAX_OPEN; i++) heard.add(told.poll(5, TimeUnit.SECONDS));
        assertEquals(expected, heard);
        assertNull(told.poll(300, TimeUnit.MILLISECONDS));
        assertTrue(lines.send(next, new byte[1]));
    }

    @Test public void nothingIsToldAfterDestroy() throws Exception {
        open();
        lines.destroy();
        assertEquals(-1, open());
        assertNull(told.poll(500, TimeUnit.MILLISECONDS));
    }
}

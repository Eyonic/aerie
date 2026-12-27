package org.aerie.app;

import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public final class CastDevicesTest {
    private static final String ID = "0123456789abcdef0123456789abcdef";

    private static Map<String, byte[]> txt(String... pairs) {
        Map<String, byte[]> out = new HashMap<>();
        for (int i = 0; i < pairs.length; i += 2)
            out.put(pairs[i], pairs[i + 1] == null ? null : pairs[i + 1].getBytes(StandardCharsets.UTF_8));
        return out;
    }

    private static CastDevices.Device announced(String... pairs) {
        return CastDevices.fromTxt("Chromecast-" + ID, "192.168.77.5", 8009, txt(pairs));
    }

    @Test public void txtGivesNameModelAndScreen() {
        CastDevices.Device tv = announced("id", ID, "fn", "Zolder \u00e9\u00e9n", "md", "Chromecast Ultra", "ca", "4101");
        assertEquals(ID, tv.id);
        assertEquals("Zolder \u00e9\u00e9n", tv.name);
        assertEquals("Chromecast Ultra", tv.model);
        assertEquals(Boolean.TRUE, tv.screen);
        assertEquals("192.168.77.5", tv.host);
        assertEquals(Boolean.FALSE, announced("id", ID, "fn", "Mini", "md", "Google Home Mini", "ca", "2052").screen);
    }

    @Test public void groupsAreSkipped() {
        assertNull(announced("id", ID, "fn", "Everywhere", "md", "Google Cast Group", "ca", "2052"));
        assertNull(announced("id", ID, "fn", "Everywhere", "md", "Other", "ca", "2084"));
    }

    @Test public void missingOrBrokenTxtStillGivesADevice() {
        CastDevices.Device bare = CastDevices.fromTxt("Chromecast-" + ID, "192.168.77.5", 8010, null);
        assertEquals("192.168.77.5:8010", bare.id);
        assertEquals("Chromecast", bare.name);
        assertNull(bare.screen);
        CastDevices.Device odd = announced("id", "a b');alert(1)//", "fn", null, "ca", "yes");
        assertEquals("192.168.77.5:8009", odd.id);
        assertNull(odd.screen);
        assertEquals("Cast device (192.168.77.5)",
                CastDevices.fromTxt(null, "192.168.77.5", 8009, txt("fn", " \n ")).name);
        assertEquals(100, announced("fn", String.join("", Collections.nCopies(300, "x"))).name.length());
    }

    @Test public void announcedAddressOutsideTheHomeIsRefused() {
        assertNull(CastDevices.fromTxt("x", "8.8.8.8", 8009, null));
        assertNull(CastDevices.fromTxt("x", "127.0.0.1", 8009, null));
        assertNull(CastDevices.fromTxt("x", "192.168.77.5", 0, null));
        assertNull(CastDevices.fromTxt("x", "192.168.77.5", 65536, null));
    }

    @Test public void eurekaGivesNameModelAndScreen() {
        CastDevices.Device tv = CastDevices.fromEureka("10.0.0.7", 8009, "{\"device_info\": {\"4k_blocked\":0,"
                + "\"capabilities\":{\"aux_in_supported\":false,\"display_supported\":true,\"list\":[1,-2.5e3,{}, []]},"
                + "\"name\":\"not this one\",\"model_name\":\"Chromecast\",\"nothing\":null},\n"
                + "\"name\" : \"TV \\\"boven\\\" \\u00e9\\\\ \\/\"}\r\n");
        assertEquals("10.0.0.7:8009", tv.id);
        assertEquals("TV \"boven\" \u00e9\\ /", tv.name);
        assertEquals("Chromecast", tv.model);
        assertEquals(Boolean.TRUE, tv.screen);
        assertNull(CastDevices.fromEureka("10.0.0.7", 8009,
                "{\"name\":\"All\",\"device_info\":{\"model_name\":\"Google Cast Group\"}}"));
    }

    @Test public void brokenEurekaKeepsTheDeviceWithoutAName() {
        String deep = String.join("", Collections.nCopies(20_000, "["));
        for (String body : new String[]{null, "", "{", "[]", "\"x\"", "{\"name\":", "{\"name\":5}", "<html>",
                "{\"name\":\"\\u12\"}", "{\"device_info\":\"x\"}", deep}) {
            CastDevices.Device device = CastDevices.fromEureka("10.0.0.7", 8009, body);
            assertNotNull(body, device);
            assertEquals("Cast device (10.0.0.7)", device.name);
            assertNull(device.screen);
        }
    }

    @Test public void onlyPrivateIpv4IsLocal() {
        for (String yes : new String[]{"10.0.0.1", "10.255.255.254", "172.16.0.1", "172.31.255.1", "192.168.0.2", "169.254.3.4"})
            assertTrue(yes, CastDevices.localAddress(yes));
        for (String no : new String[]{null, "", "11.0.0.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "169.253.0.1",
                "127.0.0.1", "0.0.0.0", "100.64.0.1", "255.255.255.255", "192.168.1.256", "192.168.1", "192.168.1.1.1",
                "fe80::1", "::ffff:192.168.1.1", "chromecast.local", "192.168.1.1 ", "0xc0.168.1.1", "1921.68.1.1"})
            assertFalse(String.valueOf(no), CastDevices.localAddress(no));
    }

    @Test public void sweepStaysInThePhonesNetworkAndUnderASlash24() {
        List<String> home = CastDevices.sweepRange("192.168.77.20", 24, Set.of());
        assertEquals(253, home.size());
        assertEquals("192.168.77.1", home.get(0));
        assertEquals("192.168.77.254", home.get(252));
        assertFalse(home.contains("192.168.77.20"));
        List<String> large = CastDevices.sweepRange("10.4.200.9", 8, Set.of());
        assertEquals(253, large.size());
        assertTrue(large.contains("10.4.200.1"));
        assertFalse(large.contains("10.4.201.1"));
        assertEquals(List.of("172.20.10.1", "172.20.10.3", "172.20.10.4", "172.20.10.5", "172.20.10.6"),
                CastDevices.sweepRange("172.20.10.2", 29, Set.of()));
        assertEquals(List.of("10.0.0.1"), CastDevices.sweepRange("10.0.0.2", 30, Set.of()));
        assertTrue(CastDevices.sweepRange("10.0.0.2", 31, Set.of()).isEmpty());
        assertTrue(CastDevices.sweepRange("10.0.0.2", 32, Set.of()).isEmpty());
        assertTrue(CastDevices.sweepRange("10.0.0.2", -1, Set.of()).isEmpty());
        assertTrue(CastDevices.sweepRange("93.184.216.34", 24, Set.of()).isEmpty());
    }

    @Test public void sweepSkipsOnlyWhatIsAlreadyFound() {
        List<String> rest = CastDevices.sweepRange("192.168.77.20", 24, Set.of("192.168.77.5", "10.0.0.1"));
        assertEquals(252, rest.size());
        assertFalse(rest.contains("192.168.77.5"));
        assertTrue(rest.contains("192.168.77.6"));
    }

    @Test public void thePageGetsAnIdThatCannotBeGuessed() {
        byte[] secret = new byte[32], other = new byte[32];
        other[0] = 1;
        String id = CastDevices.pageId(secret, "192.168.77.5:8009");
        assertTrue(id, id.matches("[0-9a-f]{32}"));
        assertEquals(id, CastDevices.pageId(secret, "192.168.77.5:8009"));
        assertNotEquals(id, CastDevices.pageId(other, "192.168.77.5:8009"));
        assertNotEquals(id, CastDevices.pageId(secret, "192.168.77.6:8009"));
        String list = CastDevices.json(true, List.of(CastDevices.fromEureka("192.168.77.5", 8009, "{\"name\":\"TV\"}")), secret);
        assertTrue(list, list.contains(id));
        assertFalse(list, list.contains("192.168.77.5"));
    }

    @Test public void oneDevicePerAddressAndTheAnnouncementWins() {
        LinkedHashMap<String, CastDevices.Device> found = new LinkedHashMap<>();
        CastDevices.Device swept = CastDevices.fromEureka("192.168.77.5", 8009, null);
        CastDevices.Device named = announced("id", ID, "fn", "TV", "ca", "5");
        assertTrue(CastDevices.add(found, swept));
        assertFalse(CastDevices.add(found, swept));
        assertTrue(CastDevices.add(found, named));
        assertFalse(CastDevices.add(found, swept));
        assertFalse(CastDevices.add(found, null));
        assertEquals(1, found.size());
        assertEquals(ID, found.get("192.168.77.5").id);
        for (int i = 1; i < 200; i++) CastDevices.add(found, CastDevices.fromEureka("10.0.0." + i, 8009, null));
        assertEquals(CastDevices.MAX_DEVICES, found.size());
    }

    @Test public void jsonForThePageCannotBreakOutOfTheScript() {
        byte[] secret = new byte[32];
        assertEquals("{\"done\":true,\"devices\":[]}", CastDevices.json(true, Collections.emptyList(), secret));
        assertEquals("{\"done\":false,\"devices\":[{\"id\":\"" + CastDevices.pageId(secret, ID) + "\",\"name\":\"TV\",\"model\":\"\",\"screen\":null}]}",
                CastDevices.json(false, List.of(announced("id", ID, "fn", "TV")), secret));
        assertEquals("\"\\u0022\\u005c\\u003c/script>\\u2028\\u000a\\u00e9\"",
                CastDevices.quote("\"\\</script>\u2028\n\u00e9"));
    }
}

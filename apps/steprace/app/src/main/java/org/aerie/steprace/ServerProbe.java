package org.aerie.steprace;

import org.json.JSONObject;

import java.util.List;

/**
 * GET /api/health probe. A host only counts as "our server" when the JSON
 * carries the Aerie marker ({@code "compat":"CloudBox"} / name "Aerie") — a
 * captive portal answering 200 must never receive credentials or the token.
 */
final class ServerProbe {
    static final int OK = 0;
    static final int UNREACHABLE = 1;
    static final int NOT_AERIE = 2;

    static final class Result {
        final int state;
        final String base;
        String publicUrl;
        String lanUrl;
        String redirect;

        Result(int state, String base) {
            this.state = state;
            this.base = base;
        }
    }

    private ServerProbe() { }

    static Result probe(String base) {
        Http.Response r;
        try {
            r = Http.request("GET", base + "/api/health", null, null, 2500, 3000);
        } catch (Exception e) {
            return new Result(UNREACHABLE, base);
        }
        if (r.code >= 300 && r.code < 400) {
            Result redirected = new Result(NOT_AERIE, base);
            redirected.redirect = StepMath.normalizeBase(r.location);
            return redirected;
        }
        JSONObject health;
        try {
            health = new JSONObject(r.body);
        } catch (Exception e) {
            return new Result(NOT_AERIE, base);
        }
        String name = health.optString("name", "");
        String compat = health.optString("compat", "");
        boolean ours = "CloudBox".equals(compat) || "Aerie".equals(name) || "CloudBox".equals(name);
        if (!ours) return new Result(NOT_AERIE, base);
        // Our server, but not ready (e.g. 503 database_unavailable).
        if (r.code != 200 || !health.optBoolean("ok", false)) return new Result(UNREACHABLE, base);
        Result ok = new Result(OK, base);
        ok.publicUrl = advertised(health, "publicUrl");
        ok.lanUrl = advertised(health, "lanUrl");
        return ok;
    }

    /** Operator-configured failover address from a VERIFIED health reply. */
    private static String advertised(JSONObject health, String key) {
        if (health.isNull(key)) return null;
        Object value = health.opt(key);
        if (!(value instanceof String)) return null;
        String text = ((String) value).trim();
        // Only explicit http(s) URLs are learned; never guess a scheme here.
        if (!text.startsWith("http://") && !text.startsWith("https://")) return null;
        return StepMath.normalizeBase(text);
    }

    /** First base (in the given order) that is a healthy Aerie server, or null. */
    static String firstHealthy(List<String> bases) {
        for (String base : bases) {
            if (probe(base).state == OK) return base;
        }
        return null;
    }
}

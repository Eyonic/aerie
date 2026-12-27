package org.aerie.steprace;

import android.app.Activity;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.util.TypedValue;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * First-run screen: server + Aerie credentials → device step token.
 * login → POST /api/steps/device-tokens → logout. Only the step token, the
 * base URLs and the username are kept; the password and session are dropped.
 */
public class SetupActivity extends Activity {
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();

    private EditText serverInput;
    private EditText altServerInput;
    private EditText userInput;
    private EditText passwordInput;
    private EditText codeInput;
    private TextView codeLabel;
    private Button connectButton;
    private ProgressBar progress;
    private TextView message;
    private boolean busy;
    private boolean destroyed;

    /** Outcome of the background connect flow. */
    private static final class Outcome {
        boolean success;
        boolean needsCode;
        String error;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        buildUi();

        List<String> saved = Prefs.baseUrls(this);
        String first;
        String second;
        if (!saved.isEmpty()) {
            first = saved.get(0);
            second = saved.size() > 1 ? saved.get(1) : "";
        } else {
            String lan = BuildConfig.LAN_URL == null ? "" : BuildConfig.LAN_URL.trim();
            String pub = BuildConfig.DEFAULT_URL == null ? "" : BuildConfig.DEFAULT_URL.trim();
            first = lan.isEmpty() ? pub : lan;
            second = lan.isEmpty() ? "" : pub;
        }
        serverInput.setText(first);
        altServerInput.setText(second);
        userInput.setText(Prefs.username(this));
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        io.shutdown();
        super.onDestroy();
    }

    private void buildUi() {
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Ui.COLOR_BG);
        scroll.setFillViewport(true);

        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(column, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView title = new TextView(this);
        title.setText("StepRace");
        title.setTextColor(Ui.COLOR_TEXT);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 28);
        column.addView(title);

        TextView subtitle = new TextView(this);
        subtitle.setText("Connect to your Aerie server to join the family step race.");
        subtitle.setTextColor(Ui.COLOR_TEXT_DIM);
        subtitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        subtitle.setPadding(0, Ui.dp(this, 6), 0, Ui.dp(this, 18));
        column.addView(subtitle);

        column.addView(label("Server address"));
        serverInput = input("http://192.168.1.10:8200 or https://aerie.example.com",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        column.addView(serverInput);

        column.addView(label("Second address (optional, e.g. the public one)"));
        altServerInput = input("https://aerie.example.com",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        column.addView(altServerInput);

        column.addView(label("Username"));
        userInput = input("", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        userInput.setAutofillHints(View.AUTOFILL_HINT_USERNAME);
        column.addView(userInput);

        column.addView(label("Password"));
        passwordInput = input("", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        passwordInput.setAutofillHints(View.AUTOFILL_HINT_PASSWORD);
        column.addView(passwordInput);

        codeLabel = label("Two-factor code");
        codeLabel.setVisibility(View.GONE);
        column.addView(codeLabel);
        codeInput = input("123456", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        codeInput.setVisibility(View.GONE);
        column.addView(codeInput);

        connectButton = new Button(this);
        connectButton.setText("Connect");
        connectButton.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                connect();
            }
        });
        LinearLayout.LayoutParams buttonParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        buttonParams.topMargin = Ui.dp(this, 20);
        column.addView(connectButton, buttonParams);

        progress = new ProgressBar(this);
        progress.setIndeterminate(true);
        progress.setVisibility(View.GONE);
        LinearLayout.LayoutParams progressParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        progressParams.topMargin = Ui.dp(this, 16);
        column.addView(progress, progressParams);

        message = new TextView(this);
        message.setTextColor(Ui.COLOR_ERROR);
        message.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        message.setPadding(0, Ui.dp(this, 16), 0, 0);
        column.addView(message);

        TextView privacy = new TextView(this);
        privacy.setText("Your password is used once to create a step-upload token and is never stored. "
                + "StepRace sends only daily step totals to your own server.");
        privacy.setTextColor(Ui.COLOR_TEXT_DIM);
        privacy.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        privacy.setPadding(0, Ui.dp(this, 24), 0, 0);
        column.addView(privacy);

        setContentView(scroll);
        Ui.applySafeInsets(scroll, true, Ui.dp(this, 24));
    }

    private TextView label(String text) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextColor(Ui.COLOR_TEXT_DIM);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        view.setPadding(0, Ui.dp(this, 12), 0, 0);
        return view;
    }

    private EditText input(String hint, int inputType) {
        EditText view = new EditText(this);
        view.setHint(hint);
        view.setInputType(inputType);
        view.setSingleLine(true);
        view.setTextColor(Ui.COLOR_TEXT);
        view.setHintTextColor(0xFF5C5C70);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        return view;
    }

    private void setBusy(boolean value) {
        busy = value;
        connectButton.setEnabled(!value);
        progress.setVisibility(value ? View.VISIBLE : View.GONE);
    }

    private void connect() {
        if (busy) return;
        final List<String> typed = new ArrayList<>();
        typed.add(serverInput.getText().toString());
        typed.add(altServerInput.getText().toString());
        final List<String> candidates = StepMath.orderBases(typed);
        final String username = userInput.getText().toString().trim();
        final String password = passwordInput.getText().toString();
        final String code = codeInput.getVisibility() == View.VISIBLE
                ? codeInput.getText().toString().trim() : "";

        if (candidates.isEmpty()) {
            message.setText("Enter the address of your Aerie server, for example http://192.168.1.10:8200");
            return;
        }
        if (username.isEmpty() || password.isEmpty()) {
            message.setText("Enter your Aerie username and password.");
            return;
        }
        message.setText("");
        setBusy(true);
        io.execute(new Runnable() {
            @Override public void run() {
                final Outcome outcome = runFlow(candidates, username, password, code);
                main.post(new Runnable() {
                    @Override public void run() {
                        finishFlow(outcome);
                    }
                });
            }
        });
    }

    private void finishFlow(Outcome outcome) {
        if (destroyed) return;
        setBusy(false);
        if (outcome.success) {
            passwordInput.setText("");
            StepSyncJobService.schedule(this);
            startActivity(new Intent(this, MainActivity.class));
            finish();
            return;
        }
        if (outcome.needsCode) {
            codeLabel.setVisibility(View.VISIBLE);
            codeInput.setVisibility(View.VISIBLE);
            codeInput.requestFocus();
        }
        message.setText(outcome.error == null ? "Something went wrong. Try again." : outcome.error);
    }

    /** Background thread. Never throws. */
    private Outcome runFlow(List<String> candidates, String username, String password, String code) {
        Outcome outcome = new Outcome();
        try {
            // 1. Find the server: first candidate that is a healthy Aerie server.
            ServerProbe.Result server = null;
            boolean sawForeign = false;
            String redirect = null;
            for (String base : candidates) {
                ServerProbe.Result r = ServerProbe.probe(base);
                if (r.state == ServerProbe.OK) { server = r; break; }
                if (r.state == ServerProbe.NOT_AERIE) {
                    sawForeign = true;
                    if (r.redirect != null) redirect = r.redirect;
                }
            }
            if (server == null) {
                if (redirect != null) {
                    outcome.error = "That address redirects to " + redirect + ". Enter that address instead.";
                } else if (sawForeign) {
                    outcome.error = "Something answered at that address, but it is not an Aerie server. Check the address and port.";
                } else {
                    outcome.error = "Could not reach the server. Check the address and that this phone is on the right network.";
                }
                return outcome;
            }
            String base = server.base;
            String deviceName = (Build.MANUFACTURER + " " + Build.MODEL).trim();
            if (deviceName.length() > StepMath.MAX_DEVICE_CHARS) {
                deviceName = deviceName.substring(0, StepMath.MAX_DEVICE_CHARS);
            }

            // 2. Log in (normal Aerie session, used only for the next request).
            JSONObject login = new JSONObject();
            login.put("username", username);
            login.put("password", password);
            if (!code.isEmpty()) login.put("code", code);
            login.put("deviceName", "StepRace setup (" + deviceName + ")");
            login.put("deviceType", "android");
            Http.Response loginResponse = Http.request("POST", base + "/api/auth/login", null,
                    login.toString(), 6000, 15000);
            JSONObject loginJson = parse(loginResponse.body);
            if (loginResponse.code == 401) {
                outcome.needsCode = !code.isEmpty();
                outcome.error = code.isEmpty()
                        ? "Wrong username or password."
                        : "Wrong username, password or two-factor code.";
                return outcome;
            }
            if (loginResponse.code == 429) {
                int wait = loginJson.optInt("retryAfterSeconds", 0);
                outcome.error = wait > 0
                        ? "Too many sign-in attempts. Try again in " + wait + " seconds."
                        : "Too many sign-in attempts. Try again in a moment.";
                return outcome;
            }
            if (loginResponse.code == 200 && loginJson.optBoolean("needs2fa", false)) {
                outcome.needsCode = true;
                outcome.error = code.isEmpty()
                        ? "This account uses two-factor sign-in. Enter your code and tap Connect again."
                        : "That two-factor code was not accepted. Try again.";
                return outcome;
            }
            String session = loginJson.optString("token", "");
            if (loginResponse.code != 200 || session.isEmpty()) {
                outcome.error = "Sign-in failed (HTTP " + loginResponse.code + describeError(loginJson) + ").";
                return outcome;
            }

            // 3. Create the device step token, then ALWAYS drop the session.
            Http.Response tokenResponse = null;
            Exception tokenFailure = null;
            try {
                JSONObject body = new JSONObject();
                body.put("deviceName", deviceName);
                tokenResponse = Http.request("POST", base + "/api/steps/device-tokens",
                        "Bearer " + session, body.toString(), 6000, 15000);
            } catch (Exception e) {
                tokenFailure = e;
            }
            try {
                Http.request("POST", base + "/api/auth/logout", "Bearer " + session, "{}", 6000, 10000);
            } catch (Exception ignored) {
                // Best effort: the session is forgotten locally either way.
            }
            if (tokenFailure != null || tokenResponse == null) {
                outcome.error = "Signed in, but the connection dropped while registering this phone. Try again.";
                return outcome;
            }
            JSONObject tokenJson = parse(tokenResponse.body);
            String stepToken = tokenJson.optString("token", "");
            if (tokenResponse.code == 404) {
                outcome.error = "This Aerie server does not support StepRace yet. Update the server first.";
                return outcome;
            }
            if ((tokenResponse.code != 201 && tokenResponse.code != 200) || stepToken.isEmpty()) {
                outcome.error = "Could not register this phone (HTTP " + tokenResponse.code
                        + describeError(tokenJson) + ").";
                return outcome;
            }

            // 4. Remember the server addresses (typed + operator-advertised).
            List<String> all = new ArrayList<>(candidates);
            if (server.lanUrl != null) all.add(server.lanUrl);
            if (server.publicUrl != null) all.add(server.publicUrl);
            JSONObject user = loginJson.optJSONObject("user");
            String savedName = user == null ? username : user.optString("username", username);
            Prefs.saveLogin(this, StepMath.orderBases(all), stepToken, savedName);
            outcome.success = true;
            return outcome;
        } catch (Exception e) {
            outcome.error = "Could not reach the server. Check the address and your connection.";
            return outcome;
        }
    }

    private static JSONObject parse(String body) {
        try {
            return new JSONObject(body);
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private static String describeError(JSONObject json) {
        String error = json.optString("error", "");
        return error.isEmpty() ? "" : ": " + error;
    }
}

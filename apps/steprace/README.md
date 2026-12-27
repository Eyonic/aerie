# StepRace (Android)

A small companion app for the Aerie family step competition. It reads your
**daily activity** from **Health Connect** and uploads it to your own Aerie
server, then shows the whole StepRace game (`<server>/steprace?embed=1`) in a
full-screen WebView — the UI itself is the web page; the app adds what a browser
cannot do: Health Connect, the camera, notifications and a home-screen widget.

- Package `org.aerie.steprace`, Android 14+ (minSdk 34, targetSdk 35).
- Plain Java, no androidx, no Kotlin, no third-party libraries. Health Connect
  is accessed through the Android 14 **framework** API (`android.health.connect`).
- Current version **1.2.0** (versionCode 3); needs Aerie server **1.12.0+**
  (v1.0.0 keeps working against it — the extra fields are optional).

## How steps are counted

**A day's total is the largest single app, never the sum of all of them.**

Several apps write `StepsRecord` into Health Connect at the same time: the
phone itself, a Samsung Galaxy watch, a Nothing/CMF watch, Google Fit… They are
all measuring the *same* walking. An aggregate without a data-origin filter
hands back everything they wrote added together, which counts every step two or
three times. Health Connect's own de-duplication only drops records that *overlap*,
which does not save you from two devices that each log the whole day in their
own rhythm.

So every read now:

1. runs one plain aggregate and asks it which packages contributed
   (`AggregateRecordsResponse.getDataOrigins(...)`);
2. runs one aggregate **per package** (at most 6, so a phone with many writers
   stays fast), using `addDataOriginsFilter(DataOrigin…setPackageName(pkg))`;
3. keeps, for each day, the **maximum** of those per-app totals.

Whichever device you actually wore measured the most of that day, so its own
total is the closest single truth — and a maximum can never double count. With
only one writing app the number is exactly what it always was. If the origins
cannot be discovered, or one of the per-app reads fails, the app falls back to
the old merged aggregate rather than risk reporting too few steps.

**Distance** and today's **hourly chart** follow the same rule (the chart uses
the buckets of the app that won the day, so it adds up to the number on the
tile), and `status().sources` shows you the whole picture — see *Native bridge*.

**Calories** are *activity* calories (`ActiveCaloriesBurnedRecord`). Whole-day
energy (`TotalCaloriesBurnedRecord` = basal + activity) is not read at all: it
was the reason everyone saw the same ~1,650 kcal every single day. When no app
provides activity calories the field is simply left out and the server
estimates it from your steps and weight, which is much closer to "burned by
walking".

## How steps get into Health Connect

StepRace never talks to a watch. It reads what other apps write into Health
Connect.

- **Samsung Galaxy Watch / Samsung phones:** Samsung Health → Settings →
  *Health Connect* → allow Samsung Health to **write Steps**, and turn the sync on.
- **Nothing / CMF watches:** CMF Watch app (or Nothing X) → Profile / Settings →
  *Health Connect* (third-party data sharing) → enable syncing **Steps**.
- Any other app that writes steps to Health Connect (Google Fit, Fitbit, …)
  works the same way.

Check it in Settings → Health Connect → *Data and access* → Activity → Steps.

## First run

1. Enter the server address (LAN `http://…:8200` and/or the public `https://…`),
   your Aerie username and password (plus the two-factor code if asked).
2. The app logs in, creates a **device step token**
   (`POST /api/steps/device-tokens`), logs the session out again and stores only
   `{baseUrls, stepToken, username}` in private app storage. The password and the
   session are never stored. The token can only upload/read step data and can be
   revoked from Aerie; a revoked token sends the app back to this screen.
3. Grant the Health Connect permissions in the one screen the app opens:
   **Steps** (required), plus the optional **Distance**, **Active calories
   burned** and **Exercise** — each of those only saves the server from
   estimating the value, and denying them changes nothing else. On Android 15+
   the same screen offers *background access*, needed for the hourly sync while
   the app is closed.
4. After the first successful sync the app asks once for **notifications**
   (chat, gifts, reminders). The **camera** permission is only requested the
   first time you take a photo for a Moment or a chat message; deny it and the
   photo picker simply opens the gallery instead.

## Sync

- Reads the last 35 local days as per-day **aggregates**
  (`aggregateGroupByPeriod`, `StepsRecord.STEPS_COUNT_TOTAL`) — once per writing
  app, keeping the largest per day (see *How steps are counted*) — then
  `PUT /api/steps/days` with `Authorization: StepToken …`.
- When their permission was granted, each day additionally carries `distanceM`
  (`DistanceRecord.DISTANCE_TOTAL`), `calories`
  (`ActiveCaloriesBurnedRecord.ACTIVE_CALORIES_TOTAL` — activity energy only,
  omitted when no app provides it) and `activeMin`
  (`ExerciseSessionRecord.EXERCISE_DURATION_TOTAL`), and today also carries
  `hours` — 24 hourly step buckets from `aggregateGroupByDuration`. Steps are
  the only required type: a missing permission or a failing read for any extra
  simply omits that field, and the server estimates it from your profile.
- Triggers: app start/resume (at most once a minute), the page's *Sync now*
  button, and an hourly `JobScheduler` job (needs network, survives reboots).
  On Android 14 background reads are not allowed by the system, so the hourly job
  ends quietly there — open the app to sync.
- Days with **no data** are not uploaded (except today, sent as 0) because the
  server replaces stored values; an empty Health Connect on a new phone must not
  wipe history.
- The server address fails over between the configured LAN/public addresses
  using a verified `/api/health` probe (`"compat":"CloudBox"` marker).
- After every sync the app caches today's steps, goal, streak and family rank
  (`/api/steps/summary` + `/api/steps/me`) for the widget and repaints it.

## Notifications

The hourly job also calls `GET /api/steps/notify?since=<lastPoll>` and posts
what the server reports, in two channels: **Chat & gifts** (a chat message —
title = sender, text = message — and received gifts, grouped) and **Reminders**
(the server's `nudges[]`, e.g. "2,100 steps to your goal"). Rules: never while
the app is on screen, a chat/gift notification only when the unread count *grew*
since the last poll, each nudge id only once (remembered across restarts), and
no reminder between **22:00 and 08:00** local. Tapping a notification opens the
app on the right tab (`#chat` / `#quests`).

## Home-screen widget

A resizable 2×2 widget shows today's steps, a progress bar toward your goal,
your streak and your rank in today's family list, and opens the app when tapped.
It renders **only** the values cached by the last sync — it never touches the
network or Health Connect — and is repainted by the hourly job, by every sync
and by the page through `StepRaceNative.refreshWidget()`.

## Native bridge

v1: `token()`, `status()`, `syncNow()`, `requestPermission()`,
`openHealthConnect()`, `logout()` — unchanged.
v1.1 adds `vibrate(ms)` (clamped to 1…400 ms), `appVersion()`,
`notificationsEnabled()`, `requestNotifications()` and `refreshWidget()`.
Every call is answered only when the WebView's current main-frame page belongs
to a configured server origin. `status()` gained `notifications` and
`extraData` booleans in v1.1.

v1.2 adds two diagnostic fields to `status()` (every older field is unchanged,
and no bridge method changed):

```json
"sources": [{"package": "com.sec.android.app.shealth", "label": "Samsung Health", "todaySteps": 7200},
            {"package": "com.nothing.cmf", "label": "CMF Watch", "todaySteps": 6100}],
"stepsSource": "com.sec.android.app.shealth"
```

`sources` is every app that wrote steps in the window with its own total for
today, largest first; `stepsSource` is the one whose total was uploaded. They
come from the last sync's cache, so `status()` never blocks on Health Connect.
An empty array means "not synced yet", a single source or origins that could
not be discovered (then the merged aggregate was uploaded). `label` falls back
to the package name when Android's package visibility hides the app from us.

The page's `<input type="file" accept="image/*" capture="environment">` opens a
chooser with the camera next to the gallery picker. The photo is written to a
`MediaStore` row in `Pictures/StepRace` (no FileProvider — that is androidx),
and the row is deleted again when the capture is cancelled.

## Build

On a machine with Docker, from `apps/`:

```sh
AERIE_DEFAULT_URL=https://cloud.example.com \
AERIE_LAN_URL=http://192.0.2.10:8200 \
./build-steprace.sh
```

Both variables are optional (they only pre-fill the setup screen). Output:
`steprace/app/build/outputs/apk/release/StepRace-<versionName>.apk` plus
`.sha256` / `.release.json` sidecars and `certificate-sha256.txt` (the sidecar
carries `minServerVersion` `1.12.0`).

The first build generates the signing keystore in `steprace/.signing/`
(override with `STEPRACE_SIGNING_DIR`; passwords via `STEPRACE_STORE_PASSWORD`,
`STEPRACE_KEY_ALIAS`, `STEPRACE_KEY_PASSWORD`). **Back it up** — updates must be
signed with the same key. Unit tests (`StepMathTest`, `NotifyMathTest`) run
first; set
`STEPRACE_STRICT_TESTS=1` to make a test failure abort the build.

## Privacy

StepRace reads your step count from Health Connect — and, only if you allow
them, your daily distance, calories and exercise minutes — and sends those daily
totals (plus today's steps per hour) to your own Aerie server. It requests no
other health data type, has no analytics, ads or third-party services, excludes
its data from Android backups, and the same statement is shown from Health
Connect's permission screen
(`PermissionsRationaleActivity`). Revoke access any time in Health Connect, or
sign out in the app (which deletes the token from the phone).

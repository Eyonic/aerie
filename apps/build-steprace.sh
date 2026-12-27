#!/usr/bin/env bash
# Build the StepRace Android app (apps/steprace) as a signed release APK.
#
# Usage:
#   ./build-steprace.sh                                        # generic build, user types the server on first run
#   AERIE_DEFAULT_URL=https://cloud.example.com \
#   AERIE_LAN_URL=http://192.0.2.10:8200 ./build-steprace.sh   # bake in your server(s) as defaults
#
# Run from the apps/ directory (or anywhere — the script cd's there). Requires
# Docker. The artifact lands in
# steprace/app/build/outputs/apk/release/StepRace-<versionName>.apk.
set -euo pipefail

cd "$(dirname "$0")"

VERSION_NAME="$(sed -n 's/^[[:space:]]*versionName[[:space:]]*"\([^"]*\)".*/\1/p' steprace/app/build.gradle | head -n 1)"
VERSION_CODE="$(sed -n 's/^[[:space:]]*versionCode[[:space:]]*\([0-9][0-9]*\).*/\1/p' steprace/app/build.gradle | head -n 1)"
if [ -z "$VERSION_NAME" ] || [ -z "$VERSION_CODE" ]; then
  echo "Could not read versionName/versionCode from steprace/app/build.gradle" >&2
  exit 1
fi

# StepRace has its OWN update identity, kept outside the disposable build
# container. It is generated on the first build; back this directory up —
# losing it means existing installs can no longer be upgraded in place.
SIGNING_DIR="${STEPRACE_SIGNING_DIR:-$PWD/steprace/.signing}"
mkdir -p "$SIGNING_DIR"
chmod 700 "$SIGNING_DIR"

STORE_PASSWORD="${STEPRACE_STORE_PASSWORD:-android}"

docker run --rm \
  -e AERIE_DEFAULT_URL \
  -e AERIE_LAN_URL \
  -e STEPRACE_VERSION_NAME="$VERSION_NAME" \
  -e STEPRACE_VERSION_CODE="$VERSION_CODE" \
  -e STEPRACE_STRICT_TESTS="${STEPRACE_STRICT_TESTS:-0}" \
  -e STEPRACE_RELEASE_STORE_FILE=/signing/steprace-release.keystore \
  -e STEPRACE_RELEASE_STORE_PASSWORD="$STORE_PASSWORD" \
  -e STEPRACE_RELEASE_KEY_ALIAS="${STEPRACE_KEY_ALIAS:-steprace}" \
  -e STEPRACE_RELEASE_KEY_PASSWORD="${STEPRACE_KEY_PASSWORD:-$STORE_PASSWORD}" \
  -v "$PWD/steprace:/project" \
  -v "$SIGNING_DIR:/signing" \
  -w /project \
  gradle:8.11.1-jdk17 \
  bash -c '
    set -euo pipefail
    export ANDROID_HOME=/opt/android-sdk
    export ANDROID_SDK_ROOT="$ANDROID_HOME"

    # The gradle image ships without the Android SDK — install the command-line
    # tools, then the platform/build-tools the project needs (compileSdk 36).
    command -v unzip >/dev/null 2>&1 || { apt-get update && apt-get install -y --no-install-recommends unzip; }
    mkdir -p "$ANDROID_HOME/cmdline-tools"
    curl -fsSL -o /tmp/cmdline-tools.zip \
      https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
    unzip -q /tmp/cmdline-tools.zip -d "$ANDROID_HOME/cmdline-tools"
    mv "$ANDROID_HOME/cmdline-tools/cmdline-tools" "$ANDROID_HOME/cmdline-tools/latest"
    SDKMANAGER="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"

    ( yes || true ) | "$SDKMANAGER" --licenses > /dev/null
    "$SDKMANAGER" "platform-tools" "platforms;android-36" "build-tools;35.0.0" > /dev/null

    if [ ! -f "$STEPRACE_RELEASE_STORE_FILE" ]; then
      keytool -genkeypair -v \
        -keystore "$STEPRACE_RELEASE_STORE_FILE" \
        -storepass "$STEPRACE_RELEASE_STORE_PASSWORD" \
        -alias "$STEPRACE_RELEASE_KEY_ALIAS" \
        -keypass "$STEPRACE_RELEASE_KEY_PASSWORD" \
        -keyalg RSA -keysize 2048 -validity 10000 \
        -dname "CN=StepRace Local Update, OU=Self Hosted, O=Aerie, C=NL" > /dev/null
      chmod 600 "$STEPRACE_RELEASE_STORE_FILE"
    fi

    # Pure-JVM unit tests (StepMath). A test failure is reported loudly but only
    # blocks the APK when STEPRACE_STRICT_TESTS=1.
    if ! gradle --no-daemon testDebugUnitTest \
      -PaerieDefaultUrl="${AERIE_DEFAULT_URL:-}" \
      -PaerieLanUrl="${AERIE_LAN_URL:-}"; then
      echo "WARNING: StepRace unit tests FAILED (see output above)." >&2
      if [ "${STEPRACE_STRICT_TESTS:-0}" = "1" ]; then exit 1; fi
    fi

    gradle --no-daemon assembleRelease \
      -PaerieDefaultUrl="${AERIE_DEFAULT_URL:-}" \
      -PaerieLanUrl="${AERIE_LAN_URL:-}"

    OUT=/project/app/build/outputs/apk/release
    APK="$OUT/StepRace-$STEPRACE_VERSION_NAME.apk"
    test -f "$OUT/app-release.apk"
    cp -f "$OUT/app-release.apk" "$APK"

    APKSIGNER="$ANDROID_HOME/build-tools/35.0.0/apksigner"
    "$APKSIGNER" verify --verbose "$APK"
    "$APKSIGNER" verify --print-certs "$APK" \
      | awk -F": " "/certificate SHA-256 digest/{print \$2; exit}" \
      > "$OUT/certificate-sha256.txt"
    test -s "$OUT/certificate-sha256.txt"

    # Release sidecar (same fields as the Aerie app catalogue metadata; the
    # shared write-release-sidecars.mjs only knows the main Aerie app).
    CERT="$(tr -d ":[:space:]" < "$OUT/certificate-sha256.txt" | tr "A-F" "a-f")"
    SHA="$(sha256sum "$APK" | cut -d" " -f1)"
    SIZE="$(stat -c %s "$APK")"
    NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf "%s  %s\n" "$SHA" "StepRace-$STEPRACE_VERSION_NAME.apk" > "$APK.sha256"
    # Same sidecar shape the Aerie downloads catalog reads for its own APKs.
    printf "{\n  \"schemaVersion\": 1,\n  \"release\": {\n    \"version\": \"%s\",\n    \"build\": %s,\n    \"certificateSha256\": \"%s\",\n    \"sha256\": \"%s\",\n    \"minServerVersion\": \"1.12.0\",\n    \"publishedAt\": \"%s\",\n    \"notes\": \"Fixes inflated step counts: when several apps write steps into Health Connect (phone + Galaxy watch + CMF watch) the day total is now the LARGEST single source instead of all of them added together, which double or triple counted the same walking. Distance and the hourly chart use the same rule, so the tiles agree. Calories are now ACTIVITY calories only - whole-day energy (the identical ~1650 kcal everybody got) is no longer uploaded, so the server estimates from steps and weight instead. status() gained a sources list showing which apps write steps and which one counted today.\"\n  }\n}\n" \
      "$STEPRACE_VERSION_NAME" "$STEPRACE_VERSION_CODE" "$CERT" "$SHA" "$NOW" > "$APK.release.json"
  '

echo "APK: $PWD/steprace/app/build/outputs/apk/release/StepRace-$VERSION_NAME.apk"
echo "Metadata: $PWD/steprace/app/build/outputs/apk/release/StepRace-$VERSION_NAME.apk.release.json"

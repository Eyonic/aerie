#!/usr/bin/env bash
# Install / update the Storytold "Craft" web apps that Aerie's Creative Studio
# hosts (sandboxed) at /craft/<app>/. Downloads each pinned release zip from
# GitHub, verifies its SHA-256, unpacks it under $APPDIR/data/craft and rewrites
# craft/apps.json, which Aerie re-reads on the fly (no restart needed).
#
#   bash deploy/craft-apps.sh                 # uses APPDIR from deploy/deploy.conf
#   APPDIR=/mnt/user/appdata/aerie bash deploy/craft-apps.sh
#
# To update an app: bump its version + sha256 below (the sha256 of the
# <app>-web-<version>.zip release asset) and run the script again. Old versions
# are removed after the new manifest is in place.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -z "${APPDIR:-}" ] && [ -f "$HERE/deploy.conf" ]; then
  # shellcheck disable=SC1091
  . "$HERE/deploy.conf"
fi
: "${APPDIR:?set APPDIR (the Aerie appdata folder that holds data/)}"

# id  version  sha256 of <id>-web-<version>.zip
APPS=(
  "photocraft  0.10.0 b121472d1cdc2f24530b8239c4f32843afdbc1da994244e98a2ce4835b410590"
  "vectorcraft 0.13.1 27e1b97af96614bffba50276e86a773481d80814716af5ae5864f4156c7b2d33"
  "filmcraft   0.9.0  b70680378d7ba5837126923b4a92591221356ec5b261a0f8d9b8952623996304"
  "soundcraft  0.8.0  5a0c17150350d6059627f129d0c969a333a6191160d8a4a3f47943a68284bc5c"
  "pdfcraft    0.9.0  eb465508b0623be27b07ef5145c0670c71ddd7791b4541721358b59c7e0a722e"
)

CRAFT="$APPDIR/data/craft"
mkdir -p "$CRAFT"
WORK="$(mktemp -d "$CRAFT/.install-XXXXXX")"
trap 'rm -rf -- "${WORK:?}"' EXIT

entries=()
keep=()
for line in "${APPS[@]}"; do
  read -r id version sha <<<"$line"
  dir="$id-$version"
  keep+=("$dir")
  entries+=("{\"id\":\"$id\",\"version\":\"$version\",\"dir\":\"$dir\"}")
  if [ -f "$CRAFT/$dir/index.html" ]; then
    echo "ok        $id $version (already installed)"
    continue
  fi
  zip="$WORK/$id.zip"
  url="https://github.com/storytold/$id/releases/download/v$version/$id-web-$version.zip"
  echo "download  $id $version"
  curl -fsSL --retry 3 -o "$zip" "$url"
  echo "$sha  $zip" | sha256sum -c --quiet - || { echo "sha256 mismatch for $id $version — refusing to install" >&2; exit 1; }
  unzip -q "$zip" -d "$WORK/$id"
  root="$WORK/$id/$id-web-$version"
  [ -f "$root/index.html" ] || { echo "$id: unexpected zip layout (no $id-web-$version/index.html)" >&2; exit 1; }
  # Dotfiles (.htaccess) are host samples, not part of the site.
  find "$root" -maxdepth 1 -name '.*' -type f -delete
  chmod -R a+rX "$root"
  mv "$root" "$CRAFT/$dir"
  echo "installed $id $version"
done

manifest="$CRAFT/apps.json.tmp"
( IFS=,; printf '{"apps":[%s]}\n' "${entries[*]}" ) > "$manifest"
mv "$manifest" "$CRAFT/apps.json"

# Drop superseded versions only after the manifest points at the new ones.
for existing in "$CRAFT"/*/; do
  name="$(basename "$existing")"
  case " ${keep[*]} " in *" $name "*) ;; *) echo "remove    $name"; rm -rf -- "${CRAFT:?}/${name:?}" ;; esac
done
echo "Craft apps ready in $CRAFT"

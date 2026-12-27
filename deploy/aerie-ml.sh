#!/usr/bin/env bash
# Create or update `aerie-ml`: the self-hosted machine-learning service behind
# Photos content search ("strand", "hond", "birthday cake") and face grouping.
# It is Immich's ML server (ONNX CLIP + InsightFace models),
# pinned to an exact release. Runs ON the Docker host; safe to re-run — the
# container is only replaced when the image tag or settings changed.
#
#   bash deploy/aerie-ml.sh cpu        # CPU image (default; ongoing indexing + search)
#   bash deploy/aerie-ml.sh gpu        # -cuda image on the NVIDIA GPU (first full index)
#   bash deploy/aerie-ml.sh watch      # stay in gpu mode until Aerie reports the
#                                      # initial index complete, then switch to cpu
#   HOST_IP=192.168.0.10 ML_CPUS=6 bash deploy/aerie-ml.sh cpu
#
# Both modes run the same release and the same models with the same cache, so
# vectors are interchangeable (verified: cosine > 0.999 between modes) and
# Aerie's ML_URL never changes. GPU memory is only held while models are
# loaded: they unload after ML_MODEL_TTL seconds idle.
#
# Then set ML_URL=http://<HOST_IP>:3003 in Aerie (Integrations page or env).
#
# SECURITY: the ML API has no authentication. It is published on the LAN IP
# only (not 0.0.0.0, never through the reverse proxy); only Aerie should call
# it. It never sees files by path — Aerie uploads downscaled previews/text.
#
# To update: bump ML_TAG below (check the release notes for API changes in
# server/src/services/photo-ai.ts — the /predict "entries" schema), re-run.
# Models are downloaded on first use into $ML_CACHE (several hundred MB each).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$HERE/deploy.conf" ]; then
  # shellcheck disable=SC1091
  . "$HERE/deploy.conf"
fi
: "${HOST_IP:?set HOST_IP (LAN IP the ML port is published on)}"

MODE="${1:-cpu}"
case "$MODE" in cpu|gpu|watch) ;; *) echo "usage: $0 cpu|gpu|watch" >&2; exit 2 ;; esac

ML_TAG="${ML_TAG:-v3.3.3}"
ML_NAME="${ML_NAME:-aerie-ml}"
APPDIR="${APPDIR:-/mnt/user/appdata/aerie}"
# Written by Aerie (services/photo-ai.ts) whenever its indexer goes idle.
STATUS_FILE="${ML_STATUS_FILE:-$APPDIR/data/photo-ai-status.json}"

if [ "$MODE" = watch ]; then
  bash "$0" gpu
  echo "waiting for Aerie to report the initial photo index complete ($STATUS_FILE)…"
  until [ -f "$STATUS_FILE" ] && grep -q '"initialComplete": *true' "$STATUS_FILE"; do sleep 300; done
  echo "initial index complete — switching $ML_NAME to cpu"
  exec bash "$0" cpu
fi

if [ "$MODE" = gpu ]; then
  ML_IMAGE="ghcr.io/immich-app/immich-machine-learning:${ML_TAG}-cuda"
  GPU_ARGS=(--runtime nvidia --gpus all -e NVIDIA_VISIBLE_DEVICES=all)
else
  ML_IMAGE="ghcr.io/immich-app/immich-machine-learning:${ML_TAG}"
  GPU_ARGS=()
fi
ML_PORT="${ML_PORT:-3003}"
ML_CACHE="${ML_CACHE:-/mnt/user/appdata/aerie-ml/cache}"
# CPU budget: indexing must never starve Aerie or the other apps on the host.
ML_CPUS="${ML_CPUS:-8}"
ML_MEMORY="${ML_MEMORY:-8g}"
# Idle models are unloaded after this many seconds (frees several GB of RAM).
ML_MODEL_TTL="${ML_MODEL_TTL:-600}"
# Two requests at a time, each using half the CPU budget.
ML_THREADS="${ML_THREADS:-$(( ML_CPUS > 1 ? ML_CPUS / 2 : 1 ))}"

command -v docker >/dev/null 2>&1 || { echo "docker not found" >&2; exit 1; }
mkdir -p "$ML_CACHE"
chown -R 99:100 "$ML_CACHE"

docker pull "$ML_IMAGE" >/dev/null

# The settings fingerprint decides whether the running container is current.
FINGERPRINT="$(printf '%s|' "$MODE" "$ML_IMAGE" "$HOST_IP" "$ML_PORT" "$ML_CACHE" "$ML_CPUS" "$ML_MEMORY" "$ML_MODEL_TTL" "$ML_THREADS" | sha256sum | cut -c1-16)"
CURRENT="$(docker inspect -f '{{ index .Config.Labels "aerie.ml.fingerprint" }}' "$ML_NAME" 2>/dev/null || true)"
if [ "$CURRENT" = "$FINGERPRINT" ] && [ "$(docker inspect -f '{{.State.Running}}' "$ML_NAME" 2>/dev/null)" = "true" ]; then
  echo "$ML_NAME is up to date ($ML_IMAGE)"
  exit 0
fi

docker rm -f "$ML_NAME" >/dev/null 2>&1 || true
docker run -d --name "$ML_NAME" \
  --restart unless-stopped \
  --label "aerie.ml.fingerprint=$FINGERPRINT" \
  --user 99:100 \
  --cap-drop ALL --security-opt no-new-privileges:true --pids-limit 512 \
  --read-only --tmpfs /tmp:rw,nosuid,nodev,size=512m,mode=1777 \
  --cpus "$ML_CPUS" --memory "$ML_MEMORY" \
  "${GPU_ARGS[@]}" \
  -e MACHINE_LEARNING_MODEL_TTL="$ML_MODEL_TTL" \
  -e MACHINE_LEARNING_REQUEST_THREADS=2 \
  -e MACHINE_LEARNING_MODEL_INTRA_OP_THREADS="$ML_THREADS" \
  -e MACHINE_LEARNING_MODEL_INTER_OP_THREADS=1 \
  -e MACHINE_LEARNING_WORKERS=1 \
  -e HOME=/tmp \
  -p "$HOST_IP:$ML_PORT:3003" \
  -v "$ML_CACHE:/cache" \
  "$ML_IMAGE" >/dev/null

for _ in $(seq 1 60); do
  if curl -fsS "http://$HOST_IP:$ML_PORT/ping" 2>/dev/null | grep -q pong; then
    echo "$ML_NAME ready on http://$HOST_IP:$ML_PORT ($MODE: $ML_IMAGE, ${ML_CPUS} CPUs)"
    exit 0
  fi
  sleep 2
done
echo "$ML_NAME did not answer /ping within 120s — see: docker logs $ML_NAME" >&2
exit 1

#!/usr/bin/env bash
# Starts the image the way people run it: alone, on the data of version 1.8.0 and back again, under
# PK95 Core, and as the demo without any network. Needs Docker, curl, jq and, for the demo, sudo.
# Usage: scripts/smoke-image.sh IMAGE
set -euo pipefail

image=$1
old=ghcr.io/philippkuhlmann/pk95-uptime:1.8.0
name=pk95uptime-smoke
volume=pk95uptime-smoke
base=http://127.0.0.1:13001
jar=$(mktemp)
password="probe-$(date +%s)-passwort"

clean() { docker rm -f "$name" >/dev/null 2>&1 || true; }
finish() {
  local status=$?
  if [[ $status != 0 ]]; then
    echo "FAILED"
    docker logs "$name" 2>&1 | grep -v Setup-Token || true
  fi
  clean
  docker volume rm "$volume" >/dev/null 2>&1 || true
  rm -f "$jar"
}
trap finish EXIT

# start IMAGE [docker run options]: waits until Docker calls the container healthy.
start() {
  local run=$1 state=
  shift
  clean
  docker run -d --name "$name" --health-interval 1s "$@" "$run" >/dev/null
  for _ in $(seq 1 60); do
    state=$(docker inspect -f '{{.State.Health.Status}}' "$name")
    [[ $state == healthy ]] && return
    sleep 1
  done
  echo "$run is $state"
  return 1
}
stop() {
  docker stop -t 20 "$name" >/dev/null
  local code
  code=$(docker inspect -f '{{.State.ExitCode}}' "$name")
  [[ $code == 0 ]] || { echo "stopped with exit code $code"; return 1; }
}
alone=(-p 127.0.0.1:13001:3001 -v "$volume:/data" --cap-drop ALL --cap-add NET_RAW --sysctl "net.ipv4.ping_group_range=0 2147483647")

# call METHOD PATH [JSON]
call() {
  local token
  token=$(curl -fsS -b "$jar" -c "$jar" "$base/api/auth/state" | jq -r .csrfToken)
  curl -fsS -b "$jar" -c "$jar" -X "$1" -H 'Content-Type: application/json' -H "X-CSRF-Token: $token" ${3:+-d "$3"} "$base$2"
}
login() { call POST /api/auth/login "$(jq -n --arg p "$password" '{username: "admin", password: $p}')" >/dev/null; }
setup() {
  local token
  token=$(docker logs "$name" 2>&1 | sed -n 's/.*Setup-Token für die Ersteinrichtung: //p' | tr -d '\r')
  call POST /api/auth/setup "$(jq -n --arg t "$token" --arg p "$password" '{setupToken: $t, username: "admin", password: $p}')" >/dev/null
}
monitor() {
  call POST /api/monitors "$(jq -n --arg n "$1" '{name: $n, intervalSeconds: 60, timeoutSeconds: 5, retries: 0, retryIntervalSeconds: 5, channelIds: [], config: {type: "ping", host: "127.0.0.1"}}')" >/dev/null
}
names() { call GET /api/monitors | jq -r '[.[].name] | sort | join(" ")'; }
expect() { [[ $2 == "$3" ]] || { echo "$1: got '$2', want '$3'"; return 1; }; }

echo "== data of $old"
docker volume rm "$volume" >/dev/null 2>&1 || true
start "$old" "${alone[@]}"
setup
monitor alt
stop

echo "== taken over by this image"
start "$image" "${alone[@]}"
expect "session" "$(curl -fsS -b "$jar" "$base/api/auth/state" | jq -r .username)" admin
: > "$jar"
login
expect "monitors" "$(names)" alt
monitor neu
result=$(call POST /api/monitors/test '{"timeoutSeconds": 5, "config": {"type": "ping", "host": "127.0.0.1"}}')
expect "ping ($result)" "$(jq -r .status <<<"$result")" up
curl -fsS "$base/login" | grep -q '<div id="root">'
expect "owner" "$(docker exec "$name" stat -c %u:%g:%a /data/uptime.db)" 1000:1000:600
stop

echo "== and back to $old"
start "$old" "${alone[@]}"
login
expect "monitors" "$(names)" "alt neu"
stop
docker rm "$name" >/dev/null
docker volume rm "$volume" >/dev/null

echo "== a new volume"
start "$image" "${alone[@]}"
: > "$jar"
setup
expect "monitors" "$(names)" ""
stop

echo "== under PK95 Core"
token=$(head -c 24 /dev/urandom | base64 | tr -d '+/=')$(date +%s)xxxxxxxx
start "$image" -p 127.0.0.1:13001:3001 -p 127.0.0.1:13002:3002 --sysctl "net.ipv4.ping_group_range=0 65535" \
  -e PK95_CORE_MODE=1 -e PK95_CORE_URL=http://127.0.0.1:9 -e PK95_CORE_TOKEN="$token" -e PUBLIC_PORT=3002
expect "manifest" "$(curl -fsS -H "Authorization: Bearer $token" "$base/core/manifest" | jq -r .id)" uptime
result=$(curl -fsS -H "Authorization: Bearer $token" -H 'Content-Type: application/json' -d '{"timeoutSeconds": 5, "config": {"type": "ping", "host": "127.0.0.1"}}' "$base/api/monitors/test")
expect "ping ($result)" "$(jq -r .status <<<"$result")" up
curl -fsS http://127.0.0.1:13002/status | grep -q '<div id="root">'
expect "public port" "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:13002/api/health)" 404
stop

echo "== the demo, without any network"
start "$image" --network none -e PK95_DEMO=1
pid=$(docker inspect -f '{{.State.Pid}}' "$name")
title=$(sudo nsenter -t "$pid" -n curl -fsS http://127.0.0.1:3001/api/public/status/muster-gmbh | jq -r .title)
expect "demo" "$title" "Muster GmbH – Systemstatus"
expect "/data" "$(docker exec "$name" ls -A /data)" ""
stop
echo "OK"

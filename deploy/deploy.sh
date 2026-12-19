#!/usr/bin/env bash
# Installs or updates PK95 Uptime on a server without Docker, from this machine.
# The current commit is built here and only the result is sent over SSH, so the server needs neither
# Go nor Node.js nor access to GitHub. This machine needs both.
#
#   deploy/deploy.sh root@server --url https://status.example.com   first installation
#   deploy/deploy.sh root@server                                    update
#   deploy/deploy.sh root@server --dry-run                          build and compare, change nothing
set -euo pipefail

usage() {
  echo "Aufruf: deploy/deploy.sh root@server [--url https://status.example.com] [--dry-run]" >&2
  exit 2
}

[[ $# -ge 1 ]] || usage
target=$1
shift
url=""
dry_run=0
while [[ $# -gt 0 ]]; do
  case $1 in
    --url)
      [[ $# -ge 2 ]] || usage
      url=$2
      shift 2
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    *) usage ;;
  esac
done
if [[ -n $url && ! $url =~ ^https?://[A-Za-z0-9.:-]+$ ]]; then
  echo "Die Adresse muss so aussehen: https://status.example.com" >&2
  exit 2
fi

cd "$(git rev-parse --show-toplevel)"
# Only the commit is sent, so uncommitted work would silently be left out.
if [[ -n $(git status --porcelain) ]]; then
  echo "Es gibt nicht committete Änderungen. Bitte erst committen." >&2
  exit 1
fi
for tool in go npm; do
  command -v "$tool" >/dev/null || { echo "$tool fehlt auf diesem Rechner." >&2; exit 1; }
done
commit=$(git rev-parse --short HEAD)
staging=/opt/pk95uptime.new

case $(ssh -o BatchMode=yes "$target" uname -m) in
  x86_64) arch=amd64 ;;
  aarch64) arch=arm64 ;;
  *) echo "Die Architektur des Servers wird nicht unterstützt." >&2; exit 1 ;;
esac

umask 022
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
echo "Baue $commit für linux/$arch ..."
mkdir "$build/src" "$build/out"
git archive --format=tar HEAD | tar -x -C "$build/src"
(
  cd "$build/src"
  npm ci --no-audit --no-fund --loglevel=error
  npm run build --silent
  CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -trimpath -ldflags "-s -w" -o "$build/out/pk95uptime" .
  cp -R deploy "$build/out/deploy"
)
echo "$commit" > "$build/out/.deployed"

echo "Übertrage $commit nach $target ..."
COPYFILE_DISABLE=1 tar --format ustar -c -C "$build/out" . | ssh -o BatchMode=yes "$target" \
  "rm -rf $staging && mkdir -p $staging && tar -x --no-same-owner -C $staging"
ssh -o BatchMode=yes "$target" bash "$staging/deploy/remote-install.sh" "$commit" "$dry_run" "$url"

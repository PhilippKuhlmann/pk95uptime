#!/usr/bin/env bash
# Installs or updates PK95 Uptime on a server without Docker, from this machine.
# The server needs no access to GitHub: the current commit is sent over SSH.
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
commit=$(git rev-parse --short HEAD)
staging=/opt/pk95-uptime.new

echo "Übertrage $commit nach $target ..."
git archive --format=tar HEAD | ssh -o BatchMode=yes "$target" \
  "rm -rf $staging && mkdir -p $staging && tar -x -C $staging"
ssh -o BatchMode=yes "$target" bash "$staging/deploy/remote-install.sh" "$commit" "$dry_run" "$url"

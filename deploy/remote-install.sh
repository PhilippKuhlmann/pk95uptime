#!/usr/bin/env bash
# Runs on the server as root, started by deploy.sh from the unpacked commit in /opt/uptime.new.
# Node gets its own directory, so that other applications on the server keep their version.
set -euo pipefail

commit=$1
dry_run=$2
url=${3:-}

node_version=v26.8.2
app=/opt/uptime
staging=/opt/uptime.new
previous=/opt/uptime.prev
node_dir=/opt/uptime-node
unit=/etc/systemd/system/uptime.service
env_file=/etc/uptime.env

for tool in curl tar xz sha256sum; do
  command -v "$tool" >/dev/null || { echo "$tool fehlt auf dem Server." >&2; exit 1; }
done
command -v ping >/dev/null || echo "Hinweis: ping fehlt, Ping-Monitore schlagen fehl (Paket iputils-ping)."

if [[ ! -f $env_file && -z $url && $dry_run != 1 ]]; then
  rm -rf "$staging"
  echo "Erste Installation: Bitte --url https://deine-domain angeben." >&2
  exit 2
fi

node_is_current() {
  [[ -x $node_dir/bin/node && $($node_dir/bin/node --version) == "$node_version" ]]
}

install_node() {
  node_is_current && return
  local arch
  case $(uname -m) in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *) echo "Architektur $(uname -m) wird nicht unterstützt." >&2; exit 1 ;;
  esac
  local tmp file=node-$node_version-linux-$arch.tar.xz
  tmp=$(mktemp -d)
  echo "Installiere Node $node_version ..."
  curl -fsSL -o "$tmp/$file" "https://nodejs.org/dist/$node_version/$file"
  curl -fsSL -o "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/$node_version/SHASUMS256.txt"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c --quiet -)
  mkdir -p "$tmp/node"
  tar -xJf "$tmp/$file" -C "$tmp/node" --strip-components=1
  rm -rf "$node_dir"
  mv "$tmp/node" "$node_dir"
  rm -rf "$tmp"
}

# A dry run changes nothing on the server, so it cannot install Node either.
if [[ $dry_run == 1 ]] && ! node_is_current; then
  rm -rf "$staging"
  echo "Probelauf nicht möglich: Node $node_version ist noch nicht installiert." >&2
  exit 1
fi
install_node
export PATH=$node_dir/bin:$PATH

echo "Baue $commit ..."
cd "$staging"
npm ci --no-audit --no-fund --loglevel=error
npm run build --silent
npm prune --omit=dev --no-audit --no-fund --loglevel=error
echo "$commit" > .deployed

if [[ $dry_run == 1 ]]; then
  echo "Probelauf: Build erfolgreich."
  if [[ -f $env_file ]]; then echo "$env_file vorhanden."; else echo "$env_file würde angelegt."; fi
  if [[ -f $unit ]]; then
    if diff -u "$unit" deploy/uptime.service; then echo "Dienstdatei unverändert."; fi
  else
    echo "Dienstdatei würde angelegt."
  fi
  cd /
  rm -rf "$staging"
  echo "Probelauf beendet, nichts geändert."
  exit 0
fi

id uptime >/dev/null 2>&1 || useradd --system --home-dir /var/lib/uptime --no-create-home --shell /usr/sbin/nologin uptime

if [[ ! -f $env_file ]]; then
  sed "s#^PUBLIC_URL=.*#PUBLIC_URL=$url#" deploy/uptime.env.example > "$env_file"
  chmod 644 "$env_file"
fi
port=$(sed -n 's/^PORT=//p' "$env_file")
port=${port:-3001}

old_unit=$(mktemp)
had_unit=0
if [[ -f $unit ]]; then
  cp "$unit" "$old_unit"
  had_unit=1
fi

healthy() {
  local _
  for _ in $(seq 1 20); do
    curl -fs --max-time 2 "http://127.0.0.1:$port/api/health" >/dev/null && return 0
    sleep 1
  done
  return 1
}

cd /
cp "$staging/deploy/uptime.service" "$unit"
systemctl daemon-reload
rm -rf "$previous"
if [[ -d $app ]]; then mv "$app" "$previous"; fi
mv "$staging" "$app"
systemctl enable uptime --quiet
systemctl restart uptime

if healthy; then
  rm -f "$old_unit"
  echo "Version $commit läuft."
  exit 0
fi

echo "Der Dienst antwortet nicht. Letzte Meldungen:" >&2
journalctl -u uptime -n 15 --no-pager -o cat | grep -v Setup-Token >&2 || true
if [[ -d $previous ]]; then
  # The database may already be migrated. Migrations only add, so the old version normally still runs.
  echo "Stelle die vorige Version wieder her ..." >&2
  rm -rf "$app"
  mv "$previous" "$app"
  if [[ $had_unit == 1 ]]; then cp "$old_unit" "$unit"; fi
  systemctl daemon-reload
  systemctl restart uptime
  if healthy; then echo "Vorige Version läuft wieder." >&2; else echo "Auch die vorige Version antwortet nicht." >&2; fi
fi
rm -f "$old_unit"
exit 1

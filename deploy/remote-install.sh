#!/usr/bin/env bash
# Runs on the server as root, started by deploy.sh from the unpacked commit in /opt/pk95uptime.new.
# Node gets its own directory, so that other applications on the server keep their version.
set -euo pipefail

commit=$1
dry_run=$2
url=${3:-}

node_version=v26.8.2
service=pk95uptime
app=/opt/pk95uptime
staging=/opt/pk95uptime.new
previous=/opt/pk95uptime.prev
node_dir=/opt/pk95uptime-node
unit=/etc/systemd/system/pk95uptime.service
env_file=/etc/pk95uptime.env
data_dir=/var/lib/pk95uptime

# Installations up to version 1.3 used the bare name "uptime". They move over once: settings and
# data are copied, the old service is stopped and only removed once the new one answers. If the new
# one does not answer, the old one starts again with its untouched files.
old_service=uptime
old_unit=/etc/systemd/system/uptime.service
old_app=/opt/uptime
old_node_dir=/opt/uptime-node
old_env_file=/etc/uptime.env
old_data_dir=/var/lib/uptime
legacy=0
if [[ -f $old_unit && ! -f $unit ]]; then legacy=1; fi
had_node_dir=0
if [[ -e $node_dir ]]; then had_node_dir=1; fi

for tool in curl tar xz sha256sum; do
  command -v "$tool" >/dev/null || { echo "$tool fehlt auf dem Server." >&2; exit 1; }
done
command -v ping >/dev/null || echo "Hinweis: ping fehlt, Ping-Monitore schlagen fehl (Paket iputils-ping)."

if [[ ! -f $env_file && ! ( $legacy == 1 && -f $old_env_file ) && -z $url && $dry_run != 1 ]]; then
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

if [[ $legacy == 1 && ! -e $node_dir && -d $old_node_dir ]]; then
  # A dry run builds with the old Node; the real run copies it, the old service keeps its own.
  if [[ $dry_run == 1 ]]; then node_dir=$old_node_dir; else cp -a "$old_node_dir" "$node_dir"; fi
fi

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
  if [[ $legacy == 1 ]]; then
    echo "Der Dienst $old_service würde auf $service umgestellt: Einstellungen nach $env_file, Daten nach $data_dir."
  fi
  if [[ -f $env_file ]]; then echo "$env_file vorhanden."; else echo "$env_file würde angelegt."; fi
  if [[ -f $unit ]]; then
    if diff -u "$unit" deploy/pk95uptime.service; then echo "Dienstdatei unverändert."; fi
  else
    echo "Dienstdatei würde angelegt."
  fi
  cd /
  rm -rf "$staging"
  echo "Probelauf beendet, nichts geändert."
  exit 0
fi

id "$service" >/dev/null 2>&1 || useradd --system --home-dir "$data_dir" --no-create-home --shell /usr/sbin/nologin "$service"

copied_env=0
if [[ ! -f $env_file ]]; then
  if [[ $legacy == 1 && -f $old_env_file ]]; then
    cp -p "$old_env_file" "$env_file"
    copied_env=1
  else
    sed -e "s#^PUBLIC_URL=.*#PUBLIC_URL=$url#" -e "s#^PK95_UI_URL=.*#PK95_UI_URL=$url#" deploy/pk95uptime.env.example > "$env_file"
    chmod 644 "$env_file"
  fi
fi
port=$(sed -n 's/^PORT=//p' "$env_file")
port=${port:-3001}

unit_backup=$(mktemp)
had_unit=0
if [[ -f $unit ]]; then
  cp "$unit" "$unit_backup"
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
cp "$staging/deploy/pk95uptime.service" "$unit"
systemctl daemon-reload
copied_data=0
if [[ $legacy == 1 ]]; then
  # Stopped first, so the copy of the database is consistent.
  systemctl stop "$old_service"
  systemctl disable "$old_service" --quiet
  if [[ -d $old_data_dir && ! -e $data_dir ]]; then
    cp -a "$old_data_dir" "$data_dir"
    copied_data=1
  fi
  if [[ -d $data_dir ]]; then chown -R "$service:$service" "$data_dir"; fi
fi
rm -rf "$previous"
if [[ -d $app ]]; then mv "$app" "$previous"; fi
mv "$staging" "$app"
systemctl enable "$service" --quiet
systemctl restart "$service"

if healthy; then
  rm -f "$unit_backup"
  if [[ $legacy == 1 ]]; then
    rm -f "$old_unit"
    systemctl daemon-reload
    rm -rf "$old_app" "$old_app.prev" "$old_node_dir" "$old_data_dir"
    rm -f "$old_env_file"
    if [[ $(getent passwd "$old_service" | cut -d: -f6) == "$old_data_dir" ]]; then userdel "$old_service" || true; fi
    echo "Umgestellt: Dienst $service, Einstellungen $env_file, Daten $data_dir."
  fi
  echo "Version $commit läuft."
  exit 0
fi

echo "Der Dienst antwortet nicht. Letzte Meldungen:" >&2
journalctl -u "$service" -n 15 --no-pager -o cat | grep -v Setup-Token >&2 || true
if [[ $legacy == 1 ]]; then
  echo "Stelle den bisherigen Dienst $old_service wieder her ..." >&2
  systemctl stop "$service" || true
  systemctl disable "$service" --quiet || true
  rm -f "$unit"
  rm -rf "$app"
  if [[ $had_node_dir == 0 ]]; then rm -rf "$node_dir"; fi
  if [[ $copied_data == 1 ]]; then rm -rf "$data_dir"; fi
  if [[ $copied_env == 1 ]]; then rm -f "$env_file"; fi
  systemctl daemon-reload
  systemctl enable "$old_service" --quiet
  systemctl start "$old_service"
  if healthy; then echo "Der bisherige Dienst läuft wieder." >&2; else echo "Auch der bisherige Dienst antwortet nicht." >&2; fi
  rm -f "$unit_backup"
  exit 1
fi
if [[ -d $previous ]]; then
  # The database may already be migrated. Migrations only add, so the old version normally still runs.
  echo "Stelle die vorige Version wieder her ..." >&2
  rm -rf "$app"
  mv "$previous" "$app"
  if [[ $had_unit == 1 ]]; then cp "$unit_backup" "$unit"; fi
  systemctl daemon-reload
  systemctl restart "$service"
  if healthy; then echo "Vorige Version läuft wieder." >&2; else echo "Auch die vorige Version antwortet nicht." >&2; fi
fi
rm -f "$unit_backup"
exit 1

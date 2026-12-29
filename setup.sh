#!/usr/bin/env bash
# Install or update Agent Universe as a systemd service (Debian, Ubuntu, Raspberry Pi OS and others).
set -Eeuo pipefail

usage() {
  cat <<'USAGE'
Usage: sudo bash setup.sh [--port PORT]

Installs Agent Universe as agent-universe.service and enables it at boot.
Updates keep /etc/agent-universe.env and the stored host colours.
--port applies to the first installation. To change the port of an existing
installation, edit AU_PORT in /etc/agent-universe.env.
Default port: 8090. Requires a Linux system with systemd and Python 3.9 or newer.
USAGE
}

port=8090
while (($#)); do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --port)
      [[ $# -ge 2 ]] || { echo '--port needs a value.' >&2; exit 2; }
      port=$2; shift 2 ;;
    --port=*) port=${1#--port=}; shift ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done
if [[ ! "$port" =~ ^[0-9]{1,5}$ ]] || ((10#$port < 1024 || 10#$port > 65535)); then
  echo 'The port must be an integer between 1024 and 65535.' >&2; exit 2
fi
port=$((10#$port))
source_dir=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
for file in server.py web/index.html; do
  [[ -s "$source_dir/$file" && -f "$source_dir/$file" ]] || {
    echo "Missing file: $source_dir/$file. Copy the whole project folder including web/ first." >&2; exit 1;
  }
done
[[ "$(uname -s)" == Linux && -d /run/systemd/system ]] || {
  echo 'This script needs a Linux system that was booted with systemd.' >&2; exit 1;
}
if ((EUID != 0)); then
  echo 'Run the script with: sudo bash setup.sh' >&2; exit 1
fi
command -v systemctl >/dev/null || { echo 'systemctl is required.' >&2; exit 1; }
if ! command -v python3 >/dev/null; then
  command -v apt-get >/dev/null || { echo 'Install Python 3.9 or newer first.' >&2; exit 1; }
  apt-get update
  apt-get install -y --no-install-recommends python3
fi
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else "Python 3.9 or newer is required. Please update your system.")'
# Check the Python source before replacing the installed files.
python3 - "$source_dir/server.py" <<'PY'
import pathlib, sys
source = pathlib.Path(sys.argv[1])
compile(source.read_text(encoding='utf-8'), str(source), 'exec')
PY

service=agent-universe.service
account=agent-universe
app_dir=/opt/agent-universe
state_dir=/var/lib/agent-universe
config=/etc/agent-universe.env
unit=/etc/systemd/system/$service
if ! getent group "$account" >/dev/null; then
  groupadd --system "$account"
fi
if ! id -u "$account" >/dev/null 2>&1; then
  useradd --system --gid "$account" --home-dir "$state_dir" \
    --no-create-home --shell /usr/sbin/nologin "$account"
fi
install -d -o root -g root -m 0755 "$app_dir"
install -d -o "$account" -g "$account" -m 0700 "$state_dir"
if [[ ! -e "$config" ]]; then
  (umask 077; cat > "$config" <<CONFIG
# Agent Universe configuration. Restart the service after changes:
#   sudo systemctl restart agent-universe
AU_HOST=0.0.0.0
AU_PORT=$port
AU_DATA_FILE=$state_dir/hosts.json
# Optional shared token for POST /api/events. Reporters send it as
# "Authorization: Bearer <token>" or in the X-Agent-Universe-Token header.
# AU_TOKEN=replace-with-a-long-random-token
# Seconds without an update until a session disappears (0 = never, default 6 hours).
# AU_SESSION_TTL=21600
# Additional allowed origins (CORS) and host names, separated by commas.
# Local IP addresses, plain names and .local, .lan, .home.arpa and .internal already work.
# AU_ALLOWED_ORIGINS=
# AU_ALLOWED_HOSTS=
# Maximum number of dashboards connected at the same time.
# AU_MAX_CLIENTS=64
# Log level: debug, info or warning.
# AU_LOG_LEVEL=info
CONFIG
  )
else
  echo "Keeping the existing configuration: $config"
fi
chown root:root "$config"
chmod 0600 "$config"

# Read the last value of a variable from the configuration (without quotes).
config_value() {
  sed -nE "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*[\"']?([^\"'[:space:]]*)[\"']?[[:space:]]*\$/\1/p" "$config" | tail -n 1
}
configured_port=$(config_value AU_PORT)
configured_port=${configured_port:-$(config_value PORT)}
configured_port=${configured_port:-8090}
if [[ ! "$configured_port" =~ ^[0-9]{1,5}$ ]] || ((10#$configured_port < 1024 || 10#$configured_port > 65535)); then
  echo "AU_PORT in $config must be an integer between 1024 and 65535." >&2; exit 1
fi
configured_port=$((10#$configured_port))

# Check whether another program uses the port. Our own running version does not count.
if command -v ss >/dev/null; then
  listeners=$(ss -ltnpH "( sport = :$configured_port )" 2>/dev/null || true)
  own_pid=$(systemctl show --property MainPID --value "$service" 2>/dev/null || true)
  if [[ -n "$listeners" ]] && ! { [[ "${own_pid:-0}" != 0 ]] && grep -q "pid=$own_pid," <<<"$listeners"; }; then
    echo "Port $configured_port is already used by another program:" >&2
    sed 's/^/  /' <<<"$listeners" >&2
    echo "Choose a free port with AU_PORT in $config and run this script again." >&2
    exit 1
  fi
else
  echo 'Note: ss is not installed, skipping the port check.' >&2
fi

# Stage the new version completely before stopping the service.
stage=$(mktemp -d "$app_dir/.update.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
install -o root -g root -m 0644 "$source_dir/server.py" "$stage/server.py"
while IFS= read -r -d '' directory; do
  install -d -o root -g root -m 0755 "$stage/$directory"
done < <(cd "$source_dir" && find web -name '.*' -prune -o -type d -print0)
while IFS= read -r -d '' file; do
  install -o root -g root -m 0644 "$source_dir/$file" "$stage/$file"
done < <(cd "$source_dir" && find web -name '.*' -prune -o -type f -print0)
links=$(cd "$source_dir" && find web -name '.*' -prune -o -type l -print | wc -l)
if ((links > 0)); then
  echo "Note: $links symbolic link(s) in web/ were not installed." >&2
fi

# Stop the service, swap the application files and remove leftovers of older versions.
if systemctl is-active --quiet "$service"; then
  systemctl stop "$service"
fi
mv -f -- "$stage/server.py" "$app_dir/server.py"
rm -rf -- "$app_dir/web"
mv -- "$stage/web" "$app_dir/web"
find "$app_dir" -mindepth 1 -maxdepth 1 ! -name server.py ! -name web -exec rm -rf -- {} +

cat > "$unit" <<'UNIT'
[Unit]
Description=Agent Universe – dashboard broker for coding-agent sessions
After=network.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=agent-universe
Group=agent-universe
WorkingDirectory=/opt/agent-universe
Environment=PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 AU_DATA_FILE=/var/lib/agent-universe/hosts.json
EnvironmentFile=/etc/agent-universe.env
ExecStart=/usr/bin/python3 /opt/agent-universe/server.py
Restart=on-failure
RestartSec=3
TimeoutStopSec=15
UMask=0077
StateDirectory=agent-universe
StateDirectoryMode=0700
MemoryMax=128M
TasksMax=32
NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
CapabilityBoundingSet=
LockPersonality=true

[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 "$unit"
systemctl daemon-reload
systemctl enable "$service"
systemctl restart "$service"
# Wait briefly so that startup errors are detected.
sleep 2
if ! systemctl is-active --quiet "$service"; then
  echo 'The service could not be started. Last log entries:' >&2
  journalctl -u "$service" -n 25 --no-pager >&2
  exit 1
fi

address=$(config_value AU_HOST)
if [[ -z "$address" || "$address" == 0.0.0.0 || "$address" == :: ]]; then
  address=$(hostname -I 2>/dev/null | awk '{print $1}')
fi
address=${address:-SERVER-IP}
if [[ "$address" == *:* ]]; then
  address="[$address]"
fi
base_url="http://$address:$configured_port"
echo
echo 'Agent Universe is running and starts automatically at boot.'
echo "Dashboard:     $base_url/"
echo "POST endpoint: $base_url/api/events"
echo "Example:       curl -X POST $base_url/api/events -d '{\"hostId\":\"machine_1\",\"sessionId\":\"tab_1\",\"status\":\"working\"}'"
if [[ -n "$(config_value AU_TOKEN)" ]]; then
  echo "               Send the token from $config as a header: Authorization: Bearer <token>"
fi
echo "Configuration: $config"
echo "Host colours:  $state_dir/hosts.json"
echo "Log:           sudo journalctl -u $service -f"

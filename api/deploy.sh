#!/usr/bin/env bash
# Run as the dedicated unprivileged account, in a newly extracted release.
set -euo pipefail
umask 077
root="$HOME/.local/share/chart-api"
unit="$HOME/.config/systemd/user/chart-api.service"
release="$(pwd -P)"
[[ "$(dirname "$release")" == "$root/releases" && -f server.py && -f chart-api.service ]]
[[ -r "$HOME/.config/chart-api.env" ]]
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
exec 9>"$root/deploy.lock"
flock -w 30 9
python3 -m venv .venv
.venv/bin/python -m pip install --disable-pip-version-check -r requirements.txt
.venv/bin/python -m unittest discover -v
mkdir -p "$(dirname "$unit")"
previous="$(readlink "$root/current" || true)"
select_release() {
  ln -sfn "$1" "$root/.new"
  mv -Tf "$root/.new" "$root/current"
  install -m 600 "$1/chart-api.service" "$unit"
  systemctl --user daemon-reload
}
rollback() {
  trap - ERR
  set +e
  if [[ -n "$previous" && ( -f "$previous/.read-only" || -f "$previous/.guarded" ) ]]; then
    echo "Readiness failed. Restoring the previous release." >&2
    select_release "$previous"
    systemctl --user restart chart-api.service
  elif [[ -n "$previous" ]]; then
    echo "No verified rollback available. Leaving the new release stopped." >&2
    systemctl --user stop chart-api.service
  else
    systemctl --user disable --now chart-api.service
    rm -f "$root/current" "$unit"
    systemctl --user daemon-reload
  fi
  exit 1
}
set -E
trap rollback ERR
: > "$release/.guarded"
: > "$release/.readiness"
select_release "$release"
systemctl --user enable chart-api.service
systemctl --user restart chart-api.service
for _ in {1..40}; do
  pid="$(systemctl --user show chart-api.service -p MainPID --value)"
  if systemctl --user is-active --quiet chart-api.service && \
     [[ "$(readlink -f "/proc/$pid/cwd")" == "$release" ]] && \
     curl --fail --silent --max-time 2 http://127.0.0.1:8789/readyz | \
       .venv/bin/python -c 'import json, sys
body = sys.stdin.buffer.read()
if not body:
    sys.exit(1)
status = json.loads(body)
if status.get("deskVersion") != 2 or str(status.get("pid")) != sys.argv[1]:
    sys.exit(1)
if status.get("ready") is not True or not (status.get("readOnly") is True or status.get("tradeGuarded") is True):
    sys.exit(1)
print("Position ticket service verified. Quote present:", status.get("quote") is True)' "$pid"; then
    trap - ERR
    rm -f "$release/.readiness"
    echo "Gate sync ready. Running API route restrictions verified."
    exit 0
  fi
  sleep 2
done
echo "Readiness timed out. Service state and sanitized failure category:" >&2
systemctl --user show chart-api.service -p ActiveState -p SubState -p ExecMainStatus >&2 || true
grep -E '^[a-zA-Z0-9_ .:]{1,120}$' "$release/.readiness" >&2 || true
rm -f "$release/.readiness" || true
rollback

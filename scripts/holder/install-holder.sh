#!/bin/bash
# Installs the CloudCLI process holder as a systemd user service.
#
#   install-holder.sh NODE [--start]
#
# NODE is the node binary the holder runs on. The holder script is copied to
# ~/.local/share/cloudcli/holder/ under a name with its version, so a release
# switch never changes the file a running holder was started from. The unit
# runs outside cloudcli.service, so restarting CloudCLI leaves the held chats
# running. Restarting the holder itself ends every held chat, so with --start
# this script restarts it only when the running holder is another version and
# holds nothing.
#
# Environment, for a test copy (the defaults are the live setup):
#   CLOUDCLI_HOLDER_UNIT        holder unit name (cloudcli-holder)
#   CLOUDCLI_UNIT               CloudCLI unit the holder starts before (cloudcli)
#   CLOUDCLI_SYSTEMD_USER_DIR   where the unit file goes ($HOME/.config/systemd/user)
#   CLOUDCLI_HOLDER_SOCKET      socket path ($XDG_RUNTIME_DIR/cloudcli-holder/holder.sock)
#   CLOUDCLI_HOLDER_MEMORY_MAX  MemoryMax= for the unit (none)
set -euo pipefail

node="${1:-}"
[[ -x "$node" ]] || { echo "Usage: install-holder.sh NODE [--start]" >&2; exit 2; }
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
version="$(sed -n "s/^const HOLDER_VERSION = '\(.*\)';$/\1/p" "$here/cloudcli-holder.mjs")"
[[ -n "$version" ]] || { echo 'Cannot read HOLDER_VERSION' >&2; exit 1; }

dest="$HOME/.local/share/cloudcli/holder"
script="$dest/cloudcli-holder-$version.mjs"
holder_unit="${CLOUDCLI_HOLDER_UNIT:-cloudcli-holder}.service"
unit="${CLOUDCLI_SYSTEMD_USER_DIR:-$HOME/.config/systemd/user}/$holder_unit"
socket="${CLOUDCLI_HOLDER_SOCKET:-${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/cloudcli-holder/holder.sock}"
memory_max="${CLOUDCLI_HOLDER_MEMORY_MAX:+MemoryMax=$CLOUDCLI_HOLDER_MEMORY_MAX}"

mkdir -p "$dest" "$(dirname "$unit")"
if [[ -f "$script" ]] && ! cmp -s "$here/cloudcli-holder.mjs" "$script"; then
  echo "$script exists with other contents; bump HOLDER_VERSION." >&2
  exit 1
fi
install -m 0644 "$here/cloudcli-holder.mjs" "$script"

cat > "$unit.new" <<EOF
[Unit]
Description=CloudCLI process holder (Claude chats that outlive a CloudCLI restart)
Before=${CLOUDCLI_UNIT:-cloudcli}.service

[Service]
Type=simple
ExecStart=$node $script $socket
Restart=on-failure
RestartSec=3
# One CLI killed for memory must not stop the others.
OOMPolicy=continue
TimeoutStopSec=15
$memory_max

[Install]
WantedBy=default.target
EOF

mv "$unit.new" "$unit"
systemctl --user daemon-reload
systemctl --user enable "$holder_unit" >/dev/null

# "VERSION COUNT" from the running holder: its version and its live processes.
running_holder() {
  "$node" -e '
    const s = require("net").connect(process.argv[1]); let b = "";
    setTimeout(() => process.exit(1), 3000).unref();
    s.on("connect", () => s.write(JSON.stringify({ op: "list", v: 1 }) + "\n"));
    s.on("data", (d) => { b += d; if (!b.includes("\n")) return; s.destroy();
      const a = JSON.parse(b.slice(1, b.indexOf("\n")));
      if (a.t !== "list" || !Array.isArray(a.processes)) return;
      console.log(a.holder ?? "?", a.processes.filter((p) => !p.exited).length); });
    s.on("error", () => process.exit(1));' "$socket" 2>/dev/null || true
}

if [[ "${2:-}" == --start ]]; then
  if systemctl --user is-active --quiet "$holder_unit"; then
    read -r running held <<< "$(running_holder)" || true
    if [[ "${running:-}" != "$version" ]]; then
      if [[ -z "${running:-}" || "${held:-}" != 0 ]]; then
        echo "The running holder (${running:-unreadable}) has ${held:-unknown} chat process(es); not restarting it." >&2
        echo "Run this again with --start when CloudCLI is idle." >&2
        exit 1
      fi
      systemctl --user restart "$holder_unit"
    fi
  else
    systemctl --user start "$holder_unit"
  fi
fi

echo "Holder $version installed: $script"
echo "To turn the takeover on, add to ~/.config/cloudcli/cloudcli.env and restart CloudCLI:"
echo "  CLOUDCLI_HOLDER_SOCKET=$socket"

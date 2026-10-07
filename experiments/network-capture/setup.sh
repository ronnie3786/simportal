#!/bin/bash
set -euo pipefail
state_dir="${SIMPORTAL_NETWORK_STATE:-$HOME/.simportal/network-poc}"
umask 077
mkdir -p "$state_dir"
chmod 700 "$state_dir"
if command -v uv >/dev/null 2>&1; then
  uv_bin="$(command -v uv)"
elif [ -x "$HOME/.local/bin/uv" ]; then
  uv_bin="$HOME/.local/bin/uv"
else
  printf '%s\n' 'Install uv first: brew install uv' >&2
  exit 1
fi
"$uv_bin" venv --python 3.12 --allow-existing "$state_dir/venv"
"$uv_bin" pip install --python "$state_dir/venv/bin/python" 'mitmproxy==12.2.3' 'mitmproxy-rs==0.12.11' 'mitmproxy-macos==0.12.11'
printf '%s\n' 'Setup complete. No system proxy or host certificate trust was changed.'

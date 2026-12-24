#!/bin/bash
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
base="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)" || exit 1
exec python3 -X utf8 "$base/launch_recovery.py"

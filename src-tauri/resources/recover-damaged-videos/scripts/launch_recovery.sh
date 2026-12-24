#!/usr/bin/env bash
set -uo pipefail
base="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
if ! command -v zenity >/dev/null; then
  exec python3 -X utf8 "$base/launch_recovery.py"
fi
folder=$(zenity --file-selection --directory --title='一键恢复损坏视频 · 选择录制文件夹') || exit 0
log=$(mktemp) || exit 1
trap 'rm -f -- "$log"' EXIT
python3 -u "$base/recover_videos.py" "$folder" 2>&1 | tee "$log" | zenity --progress --pulsate --no-cancel --auto-close --title='正在检查并恢复视频' --text='正在扫描所选文件夹…'
status=("${PIPESTATUS[@]}")
if (( status[0] != 0 )); then
  zenity --error --title='视频恢复未能启动或完成' --text="$(tail -n 4 "$log")"
  exit "${status[0]}"
fi
zenity --info --title='视频恢复完成' --text="$(tail -n 2 "$log")" --ok-label='打开结果文件夹'
if [[ -d "$folder/视频恢复结果" ]]; then
  gio open "$folder/视频恢复结果" >/dev/null 2>&1 || true
fi

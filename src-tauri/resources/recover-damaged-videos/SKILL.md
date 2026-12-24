---
name: recover-damaged-videos
description: 跨平台批量扫描用户提供的 MP4、MOV、M4V，恢复缺少 moov 索引的连续 H.264 视频；有同段原始帧数时用尾部黑屏补齐。适用于录制中断、两端都打不开、需要一键恢复同目录视频的任务。
---

用 `scripts/recover_videos.py` 处理用户明确提供的本机目录或单文件。它递归扫描，完整解码检查，正常文件直接跳过，制作通过验证的恢复副本。原件只读。输出目录默认叫「视频恢复结果」，CSV 区分正常、恢复、补黑和未恢复。

```bash
python3 scripts/recover_videos.py "/已授权的录制目录"
python3 scripts/recover_videos.py "/已授权的原片.mp4" --expected-frames 5818 --fps 30
```

第二条的数字是用法示例，不能套到别的文件。原始帧数取单段录像清单、同一录制的相机状态日志、可靠的同名 `文件名.mp4.recovery.json`，或用户明确给出的该段帧数。仅凭文件大小、同场景其他相机或固定分段时长不能确定缺帧数；没有依据就输出可解码部分并在报告说明。无法从码流确定帧率时，可以传用户确认的 `--fps` 或单独注明估算的 `--fallback-fps`。原始时间戳不能从损坏索引恢复。为防元数据异常默认最多补 600 秒，可在确认依据后用 `--max-pad-seconds` 调整。

同名 JSON 适用于从采集目录单独取出的片段：`schema` 为 `delta.video-recovery.reference.v1`，必须含 `expected_frames`、`source_bytes`、`source_sha256`。仅在该文件与确认过的原片一致时使用，禁止用不相干的日志生成依据。

部署时复制整个 `recover-damaged-videos` 目录到目标 Codex 的 skills 目录。独立使用时解压到任意目录即可。三个系统均需 Python 3.11+（推荐 64 位），并将 `ffmpeg`、`ffprobe` 放入 PATH。补黑需 FFmpeg 提供 `libx264` 编码器。

| 环境 | 入口 |
| --- | --- |
| Windows | 双击 `scripts/launch_recovery.cmd`。命令行可用 `py -3 scripts/recover_videos.py "D:\录制目录"`。 |
| macOS | 双击 `scripts/launch_recovery.command`。解压后若未保留执行权限，先在终端运行 `chmod +x scripts/launch_recovery.command`。 |
| Linux | 运行 `scripts/launch_recovery.sh`。Ubuntu 已有的应用菜单入口可继续使用。 |
| 无桌面的服务器 | 直接运行 `scripts/recover_videos.py`，无需 GUI 组件。可用 `--output` 指向可写的结果目录。 |

Windows 和 macOS 图形入口使用 Python 的 Tk，可用 `python -m tkinter` 或 `python3 -m tkinter` 检查。Linux 图形入口优先使用 Zenity，缺少 Zenity 时使用 Tk。可直接运行 `scripts/launch_recovery.py` 打开 Tk 界面。

当前支持无索引、单媒体区、连续单切片 H.264；其他损坏类型在报告单列。输出为恢复的原视频轨，不尝试还原缺失的音频或任何原始内容。黑帧是用户请求的占位，不能把补黑的片段当作真实采集画面或自动判 QC 通过。未经明确授权不要把恢复副本覆盖或上传到原归档。

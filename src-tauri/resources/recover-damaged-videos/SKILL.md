---
name: recover-damaged-videos
description: 跨平台批量扫描用户提供的 MP4、MOV、M4V，恢复缺少 moov 索引的连续 H.264 视频。只输出已解码的原始画面，不生成黑屏填充帧。适用于录制中断、视频无法播放、需要批量恢复同目录视频的任务。
---

用 `scripts/recover_videos.py` 处理用户明确提供的本机目录或单文件。它递归扫描，完整解码检查，正常文件直接跳过，制作通过逐帧解码验证的恢复副本。原件只读。FFprobe 单文件探测有 60 秒上限，FFmpeg 单次处理有 30 分钟上限，坏文件或超时会记入 CSV 并继续后续文件。新结果保存在「视频恢复结果-仅原始画面」，旧版「视频恢复结果」记录保留且不会扫描或复用。CSV 记录规则版本、可解码帧数、实际输出时长和有依据的帧数差值，旧兼容字段「黑屏帧数」固定为 0。

多个窗口同时处理同一录制目录时，各进程可以独立写 CSV；通过内容校验复用已生成的同字节新规则恢复件，不会重复创建结果副本。不同扩展名的同名输入会有不同目标名，过长名称会缩短并加路径摘要。输出原子发布，不覆盖已有内容；批量扫描会跳过旧、新恢复结果目录和隐藏目录。

```bash
python3 scripts/recover_videos.py "/已授权的录制目录"
python3 scripts/recover_videos.py "/已授权的原片.mp4" --expected-frames 5818 --fps 30
```

第二条的数字是用法示例，不能套到别的文件。原始帧数取单段录像清单、同一录制的相机状态日志、可靠的同名 `文件名.mp4.recovery.json`，或用户明确给出的该段帧数。仅凭文件大小、同场景其他相机或固定分段时长不能确定缺帧数；没有依据就输出可解码部分并在报告说明。帧数依据大于恢复帧数时，在报告列出差值，输出只包含可解码画面。无法从码流确定帧率时，可以传用户确认的 `--fps` 或单独注明估算的 `--fallback-fps`。原始时间戳不能从损坏索引恢复。

当受损分段以 H.264 IDR 开头而 SPS/PPS 随索引丢失时，单文件模式可传 `--reference-video`，使用确认属于同次录制、同一路相机、同一编码配置的正常分段。只取参考段的解码参数，恢复时逐帧验证目标文件。参考段不能用于推定原始帧数。

同名 JSON 适用于从采集目录单独取出的片段：`schema` 为 `delta.video-recovery.reference.v1`，必须含 `expected_frames`、`source_bytes`、`source_sha256`。仅在该文件与确认过的原片一致时使用，禁止用不相干的日志生成依据。

部署时复制整个 `recover-damaged-videos` 目录到目标 Codex 的 skills 目录。独立使用时解压到任意目录即可。三个系统均需 Python 3.11+（推荐 64 位），并将 `ffmpeg`、`ffprobe` 放入 PATH。

| 环境 | 入口 |
| --- | --- |
| Windows | 双击 `scripts/launch_recovery.cmd`。命令行可用 `py -3 scripts/recover_videos.py "D:\录制目录"`。 |
| macOS | 双击 `scripts/launch_recovery.command`。解压后若未保留执行权限，先在终端运行 `chmod +x scripts/launch_recovery.command`。 |
| Linux | 运行 `scripts/launch_recovery.sh`。Ubuntu 已有的应用菜单入口可继续使用。 |
| 无桌面的服务器 | 直接运行 `scripts/recover_videos.py`，无需 GUI 组件。可用 `--output` 指向可写的结果目录。 |

Windows 和 macOS 图形入口使用 Python 的 Tk，可用 `python -m tkinter` 或 `python3 -m tkinter` 检查。Linux 图形入口优先使用 Zenity，缺少 Zenity 时使用 Tk。可直接运行 `scripts/launch_recovery.py` 打开 Tk 界面。

当前支持无索引、单媒体区、连续单切片 H.264；其他损坏类型在报告单列。输出时长按实际通过验证的帧数和帧率计算。原始时间戳和缺失帧无法从损坏索引还原。恢复副本与原件分开保存，不覆盖原片。

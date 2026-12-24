#!/usr/bin/env python3
"""Regression checks for the local, read-only damaged-video recovery flow."""

from pathlib import Path
import csv
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
RECOVERY_SCRIPT = ROOT / "src-tauri/resources/recover-damaged-videos/scripts/recover_videos.py"
FFMPEG = os.environ.get("DOHC_TEST_FFMPEG", shutil.which("ffmpeg") or "ffmpeg")
RECOVERY_COMMAND = (
    [os.environ["DOHC_RECOVERY"]]
    if os.environ.get("DOHC_RECOVERY")
    else [sys.executable, str(RECOVERY_SCRIPT)]
)


def capture(command: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def write_without_moov(source: Path, output: Path) -> None:
    boxes: list[bytes] = []
    with source.open("rb") as stream:
        while header := stream.read(8):
            if len(header) != 8:
                raise AssertionError("truncated MP4 box header in generated fixture")
            size = int.from_bytes(header[:4], "big")
            box_type = header[4:]
            if size == 1:
                extended = stream.read(8)
                size = int.from_bytes(extended, "big")
                header += extended
            elif size == 0:
                size = source.stat().st_size - stream.tell() + 8
            body = stream.read(size - len(header))
            if len(body) != size - len(header):
                raise AssertionError("truncated MP4 box in generated fixture")
            if box_type in (b"ftyp", b"mdat"):
                boxes.append(header + body)
            if stream.tell() >= source.stat().st_size:
                break
    if not any(box[4:8] == b"mdat" for box in boxes):
        raise AssertionError("generated MP4 has no media data box")
    output.write_bytes(b"".join(boxes))


class VideoRecoveryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        version = capture([FFMPEG, "-version"])
        encoders = capture([FFMPEG, "-hide_banner", "-encoders"])
        if version.returncode or "libx264" not in encoders.stdout + encoders.stderr:
            raise unittest.SkipTest("test FFmpeg must provide libx264 to generate a tiny H.264 fixture")

    def test_recovers_missing_index_without_modifying_sources(self) -> None:
        with tempfile.TemporaryDirectory(prefix="dohc-video-recovery-test-") as temporary:
            root = Path(temporary) / "recording"
            camera = root / "cam0"
            camera.mkdir(parents=True)
            healthy = camera / "cam0-0001.mp4"
            full = Path(temporary) / "full.mp4"
            damaged = camera / "cam0-0000.mp4"
            created = capture([
                FFMPEG,
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=320x180:rate=30",
                "-frames:v",
                "12",
                "-c:v",
                "libx264",
                "-threads",
                "1",
                "-x264-params",
                "bframes=0:repeat-headers=1",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                "-y",
                str(full),
            ])
            self.assertEqual(created.returncode, 0, created.stderr)
            shutil.copy2(full, healthy)
            write_without_moov(full, damaged)
            before = {healthy: sha256(healthy), damaged: sha256(damaged)}

            result = capture([
                *RECOVERY_COMMAND,
                str(root),
                "--fallback-fps",
                "30",
            ])
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("处理 2 个视频", result.stdout)
            self.assertEqual({path: sha256(path) for path in before}, before)

            output = root / "视频恢复结果"
            recovered = output / "cam0" / "cam0-0000-恢复.mp4"
            report_text = "\n".join(report.read_text(encoding="utf-8-sig") for report in output.glob("恢复报告-*.csv"))
            self.assertTrue(recovered.is_file(), result.stdout + "\n" + report_text)
            inspected = capture([FFMPEG, "-nostdin", "-v", "error", "-i", str(recovered), "-f", "null", "-"])
            self.assertEqual(inspected.returncode, 0, inspected.stderr)
            reports = list(output.glob("恢复报告-*.csv"))
            self.assertEqual(len(reports), 1)
            with reports[0].open(encoding="utf-8-sig", newline="") as stream:
                rows = list(csv.DictReader(stream))
            self.assertEqual(len(rows), 2)
            self.assertIn("正常，已跳过", {row["结果"] for row in rows})
            self.assertIn("已恢复可播放画面", {row["结果"] for row in rows})


if __name__ == "__main__":
    unittest.main(verbosity=2)

#!/usr/bin/env python3
"""Regression checks for the local, read-only damaged-video recovery flow."""

from pathlib import Path
import csv
from fractions import Fraction
import hashlib
import importlib.util
import io
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
RECOVERY_SCRIPT = ROOT / "src-tauri/resources/recover-damaged-videos/scripts/recover_videos.py"
FFMPEG = (
    os.environ.get("DOHC_TEST_FFMPEG")
    or os.environ.get("DOHC_FFMPEG")
    or shutil.which("ffmpeg")
    or "ffmpeg"
)
RECOVERY_COMMAND = (
    [os.environ["DOHC_RECOVERY"]]
    if os.environ.get("DOHC_RECOVERY")
    else [sys.executable, str(RECOVERY_SCRIPT)]
)
SCRIPT_MODULE = importlib.util.spec_from_file_location("video_recovery", RECOVERY_SCRIPT)
video_recovery = importlib.util.module_from_spec(SCRIPT_MODULE)
assert SCRIPT_MODULE and SCRIPT_MODULE.loader
SCRIPT_MODULE.loader.exec_module(video_recovery)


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
        if version.returncode:
            raise unittest.SkipTest("test FFmpeg is unavailable")

    def test_recovers_missing_index_without_modifying_sources(self) -> None:
        with tempfile.TemporaryDirectory(prefix="dohc-video-recovery-test-") as temporary:
            root = Path(temporary) / "recording"
            camera = root / "cam0"
            camera.mkdir(parents=True)
            healthy = camera / "cam0-0001.mp4"
            damaged = camera / "cam0-0000.mp4"
            fixture_root = ROOT / "scripts/fixtures/video-recovery"
            shutil.copy2(fixture_root / "healthy.mp4", healthy)
            shutil.copy2(fixture_root / "missing-moov.mp4", damaged)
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

            output = root / "视频恢复结果-仅原始画面"
            recovered = output / "cam0" / "cam0-0000-恢复.mp4"
            report_text = "\n".join(report.read_text(encoding="utf-8-sig") for report in output.glob("恢复报告-*.csv"))
            self.assertTrue(recovered.is_file(), result.stdout + "\n" + report_text)
            checked = Path(temporary) / "checked.mp4"
            inspected = capture([FFMPEG, "-nostdin", "-v", "error", "-i", str(recovered), "-c:v", "mpeg4", "-f", "mp4", "-y", str(checked)])
            self.assertEqual(inspected.returncode, 0, inspected.stderr)
            reports = list(output.glob("恢复报告-*.csv"))
            self.assertEqual(len(reports), 1)
            with reports[0].open(encoding="utf-8-sig", newline="") as stream:
                rows = list(csv.DictReader(stream))
            self.assertEqual(len(rows), 2)
            self.assertIn("正常，已跳过", {row["结果"] for row in rows})
            self.assertIn("已恢复可解码画面", {row["结果"] for row in rows})
            recovered_row = next(row for row in rows if row["结果"] == "已恢复可解码画面")
            self.assertEqual(recovered_row["恢复规则版本"], "2")
            self.assertEqual(recovered_row["黑屏帧数"], "0")
            self.assertEqual(recovered_row["有效画面帧数"], recovered_row["输出总帧数"])
            expected_duration = int(recovered_row["有效画面帧数"]) / float(Fraction(recovered_row["帧率"]))
            self.assertAlmostEqual(float(recovered_row["输出时长秒"]), expected_duration, places=5)

    def test_same_stem_extensions_get_distinct_outputs_and_never_add_black_frames(self) -> None:
        with tempfile.TemporaryDirectory(prefix="dohc-video-recovery-collisions-") as temporary:
            root = Path(temporary) / "recording"
            root.mkdir()
            fixture = ROOT / "scripts/fixtures/video-recovery/missing-moov.mp4"
            for name in ("long clip.mp4", "long clip.mov"):
                shutil.copy2(fixture, root / name)
            result = capture([*RECOVERY_COMMAND, str(root), "--fallback-fps", "30"])
            self.assertEqual(result.returncode, 0, result.stderr)
            output = root / "视频恢复结果-仅原始画面"
            recovered = sorted(path for path in output.rglob("*.mp4") if "恢复" in path.name)
            self.assertEqual(len(recovered), 2)
            self.assertNotEqual(recovered[0].name, recovered[1].name)
            with next(output.glob("恢复报告-*.csv")).open(encoding="utf-8-sig", newline="") as stream:
                rows = list(csv.DictReader(stream))
            self.assertEqual(len(rows), 2)
            for row in rows:
                self.assertEqual(row["恢复规则版本"], "2")
                self.assertEqual(row["黑屏帧数"], "0")
                self.assertEqual(row["有效画面帧数"], row["输出总帧数"])
                if row["原始帧数依据"]:
                    self.assertEqual(int(row["原始帧数依据"]) - int(row["有效画面帧数"]), int(row["帧数依据差值"]))

    def test_long_filename_uses_a_bounded_unique_output_name(self) -> None:
        with tempfile.TemporaryDirectory(prefix="dohc-video-recovery-long-") as temporary:
            root = Path(temporary) / "recording"
            root.mkdir()
            source = root / ("录像" * 32 + "x" * 55 + ".mp4")
            shutil.copy2(ROOT / "scripts/fixtures/video-recovery/missing-moov.mp4", source)
            result = capture([*RECOVERY_COMMAND, str(source), "--fallback-fps", "30"])
            self.assertEqual(result.returncode, 0, result.stderr)
            outputs = list((root / "视频恢复结果-仅原始画面").glob("*.mp4"))
            self.assertEqual(len(outputs), 1)
            component_length = len(outputs[0].name.encode("utf-16-le")) // 2 if os.name == "nt" else len(os.fsencode(outputs[0].name))
            self.assertLessEqual(component_length, 240)

    def test_existing_output_is_preserved_when_recovery_runs_again(self) -> None:
        with tempfile.TemporaryDirectory(prefix="dohc-video-recovery-existing-") as temporary:
            root = Path(temporary) / "recording"
            root.mkdir()
            source = root / "camera.mp4"
            shutil.copy2(ROOT / "scripts/fixtures/video-recovery/missing-moov.mp4", source)
            legacy_output = root / "视频恢复结果"
            legacy_output.mkdir()
            old_output = legacy_output / "camera-恢复.mp4"
            old_output.write_bytes(b"historical output remains untouched")
            result = capture([*RECOVERY_COMMAND, str(source), "--expected-frames", "10000", "--fallback-fps", "30"])
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(old_output.read_bytes(), b"historical output remains untouched")
            output = root / "视频恢复结果-仅原始画面"
            self.assertEqual(len(list(output.glob("camera-恢复*.mp4"))), 1)
            with next(output.glob("恢复报告-*.csv")).open(encoding="utf-8-sig", newline="") as stream:
                row = next(csv.DictReader(stream))
            self.assertEqual(row["黑屏帧数"], "0")
            self.assertEqual(row["有效画面帧数"], row["输出总帧数"])
            self.assertEqual(row["原始帧数依据"], "10000")
            self.assertEqual(row["恢复规则版本"], "2")
            self.assertEqual(int(row["帧数依据差值"]), 10000 - int(row["有效画面帧数"]))

    def test_concurrent_runs_reuse_same_verified_output(self) -> None:
        with tempfile.TemporaryDirectory(prefix="dohc-video-recovery-concurrent-") as temporary:
            root = Path(temporary) / "recording"
            root.mkdir()
            source = root / "camera.mp4"
            shutil.copy2(ROOT / "scripts/fixtures/video-recovery/missing-moov.mp4", source)
            processes = [
                subprocess.Popen([*RECOVERY_COMMAND, str(root), "--fallback-fps", "30"],
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                for _ in range(2)
            ]
            results = [process.communicate(timeout=60) + (process.returncode,) for process in processes]
            self.assertEqual([result[2] for result in results], [0, 0], str(results))
            outputs = list((root / "视频恢复结果-仅原始画面").glob("camera-恢复*.mp4"))
            self.assertEqual(len(outputs), 1)
            for recovered in outputs:
                checked = root / (recovered.stem + "-checked.mp4")
                result = capture([FFMPEG, "-nostdin", "-v", "error", "-i", str(recovered), "-c:v", "mpeg4", "-f", "mp4", "-y", str(checked)])
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_probe_timeout_is_bounded_and_reportable(self) -> None:
        started = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired):
            video_recovery.command([sys.executable, "-c", "import time; time.sleep(5)"], timeout=0.1)
        self.assertLess(time.monotonic() - started, 2)

    def test_probe_timeout_is_reported_and_later_files_continue(self) -> None:
        with tempfile.TemporaryDirectory(prefix="dohc-video-recovery-probe-timeout-") as temporary:
            root = Path(temporary) / "recording"
            root.mkdir()
            fixture = ROOT / "scripts/fixtures/video-recovery/healthy.mp4"
            shutil.copy2(fixture, root / "a-stalled.mp4")
            shutil.copy2(fixture, root / "z-healthy.mp4")
            original_command = video_recovery.command

            def timeout_first_probe(command, *, cwd=None, timeout=1800):
                is_probe = "-show_streams" in command or ("-i" in command and command[0] == video_recovery.FFMPEG)
                if Path(command[-1]).name == "a-stalled.mp4" and is_probe:
                    raise subprocess.TimeoutExpired(command, timeout)
                return original_command(command, cwd=cwd, timeout=timeout)

            previous_argv = sys.argv
            sys.argv = [str(RECOVERY_SCRIPT), str(root)]
            try:
                with patch.object(video_recovery, "command", side_effect=timeout_first_probe), redirect_stdout(io.StringIO()):
                    self.assertEqual(video_recovery.main(), 0)
            finally:
                sys.argv = previous_argv

            output = root / "视频恢复结果-仅原始画面"
            with next(output.glob("恢复报告-*.csv")).open(encoding="utf-8-sig", newline="") as stream:
                rows = {Path(row["文件"]).name: row for row in csv.DictReader(stream)}
            self.assertIn("超时", rows["a-stalled.mp4"]["说明"])
            self.assertEqual(rows["z-healthy.mp4"]["结果"], "正常，已跳过")


if __name__ == "__main__":
    if "--fallback-fps" in sys.argv:
        sys.argv.remove("--fallback-fps")
        sys.argv.remove("30")
        RECOVERY_COMMAND += ["--fallback-fps", "30"]
    unittest.main(verbosity=2)

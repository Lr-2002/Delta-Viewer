#!/usr/bin/env python3
"""Build the self-contained recovery CLI bundled with D1 Manager."""

from pathlib import Path
import os
import sysconfig
import shutil
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "src-tauri/resources/recover-damaged-videos/scripts/recover_videos.py"
RESOURCE_BIN = ROOT / "src-tauri/resources/bin"
EXECUTABLE_NAME = "dohc-video-recovery.exe" if os.name == "nt" else "dohc-video-recovery"
LICENSE_PATH = ROOT / "src-tauri/resources/licenses/Video-Recovery.txt"


def main() -> int:
    if sys.version_info < (3, 10):
        raise SystemExit("Python 3.10 or later is required to build the recovery component.")
    if not SCRIPT.is_file():
        raise SystemExit(f"Recovery source is missing: {SCRIPT}")

    RESOURCE_BIN.mkdir(parents=True, exist_ok=True)
    license_sources = [
        Path(sys.base_prefix) / "LICENSE.txt",
        Path(sys.base_prefix) / "LICENSE",
        Path(sys.base_prefix) / "Resources/English.lproj/License.rtf",
        Path(sys.base_prefix) / "Resources/LICENSE.txt",
        Path(sysconfig.get_paths()["stdlib"]) / "LICENSE.txt",
        Path(sysconfig.get_paths()["stdlib"]).parent / "LICENSE.txt",
    ]
    python_license = next((path for path in license_sources if path.is_file()), None)
    if python_license is None:
        raise SystemExit("Could not locate the Python runtime license for the bundled tool.")
    site_packages = Path(sys.prefix) / ("Lib/site-packages" if os.name == "nt" else "lib")
    if os.name != "nt":
        site_packages = site_packages / f"python{sys.version_info.major}.{sys.version_info.minor}/site-packages"
    license_candidates = [
        ("Python runtime (PSF license)", python_license),
        ("PyInstaller bootloader (GPL with bootloader exception)", site_packages / "pyinstaller-6.22.3.dist-info/licenses/COPYING.txt"),
        ("PyInstaller hooks", site_packages / "pyinstaller_hooks_contrib-2026.11.dist-info/licenses/LICENSE"),
        ("altgraph", site_packages / "altgraph-0.17.5.dist-info/LICENSE"),
        ("packaging", site_packages / "packaging-26.4.dist-info/licenses/LICENSE"),
        ("setuptools", site_packages / "setuptools-84.2.1.dist-info/licenses/LICENSE"),
    ]
    if sys.platform == "darwin":
        license_candidates.append(("macholib", site_packages / "macholib-1.16.4.dist-info/LICENSE"))
    if os.name == "nt":
        license_candidates.extend([
            ("pefile", site_packages / "pefile-2024.8.26.dist-info/LICENSE"),
            ("pywin32-ctypes", site_packages / "pywin32_ctypes-0.2.3.dist-info/LICENSE.txt"),
        ])
    missing = [label for label, path in license_candidates if not path.is_file()]
    if missing:
        raise SystemExit("Bundled runtime licenses are missing: " + ", ".join(missing))
    LICENSE_PATH.parent.mkdir(parents=True, exist_ok=True)
    license_text = [
        "D1 Manager video recovery runtime license notices",
        "Build dependencies are pinned in requirements-video-recovery-build.txt.",
        "The recovery script is distributed as source in this repository.",
    ]
    for label, license_file in license_candidates:
        license_text.extend(["", f"===== {label} =====", license_file.read_text(encoding="utf-8", errors="replace").rstrip()])
    temporary_license = LICENSE_PATH.with_name(LICENSE_PATH.name + ".partial")
    temporary_license.write_text("\n".join(license_text) + "\n", encoding="utf-8")
    os.replace(temporary_license, LICENSE_PATH)
    with tempfile.TemporaryDirectory(prefix="dohc-video-recovery-build-") as workspace:
        temporary = Path(workspace)
        dist = temporary / "dist"
        command = [
            sys.executable,
            "-m",
            "PyInstaller",
            "--noconfirm",
            "--clean",
            "--onefile",
            "--console",
            "--noupx",
            "--name",
            "dohc-video-recovery",
            "--distpath",
            str(dist),
            "--workpath",
            str(temporary / "work"),
            "--specpath",
            str(temporary / "spec"),
            str(SCRIPT),
        ]
        subprocess.run(command, cwd=ROOT, check=True)
        built = dist / EXECUTABLE_NAME
        if not built.is_file() or built.stat().st_size == 0:
            raise SystemExit("PyInstaller did not produce the recovery executable.")
        check = subprocess.run(
            [str(built), "--help"],
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
        if check.returncode != 0 or "--expected-frames" not in check.stdout:
            raise SystemExit("The frozen recovery executable failed its CLI smoke test.")
        destination = RESOURCE_BIN / EXECUTABLE_NAME
        temporary_destination = destination.with_name(destination.name + ".partial")
        shutil.copy2(built, temporary_destination)
        os.replace(temporary_destination, destination)
    print(f"Staged self-contained video recovery tool at {RESOURCE_BIN / EXECUTABLE_NAME}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

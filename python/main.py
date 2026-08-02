#!/usr/bin/env python3
"""Download and run ShadowQUIC using the sq.yaml next to this file."""

from __future__ import annotations

import argparse
import os
import platform
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import NoReturn
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parent
DEFAULT_CONFIG = ROOT / "sq.yaml"
RELEASE_VERSION = "v0.3.3"
DOWNLOAD_BASE_URL = "https://github.com/spongebob888/shadowquic/releases/download"

_child: subprocess.Popen[bytes] | None = None
_shutting_down = False


def log(message: str, level: str = "INFO") -> None:
    print(f"[{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}] [{level}] {message}", flush=True)


def fail(message: str) -> NoReturn:
    raise RuntimeError(message)


def release_asset() -> str:
    system = platform.system().lower()
    machine = platform.machine().lower()
    machines = {
        "x86_64": "x86_64",
        "amd64": "x86_64",
        "aarch64": "aarch64",
        "arm64": "aarch64",
        "armv7l": "armv7",
        "armv7": "armv7",
        "i686": "i686",
        "i386": "i686",
        "riscv64": "riscv64gc",
    }
    suffix = {"linux": "linux", "darwin": "darwin", "windows": "windows"}.get(system)
    arch = machines.get(machine)
    if suffix is None or arch is None:
        fail(f"Unsupported platform/architecture: {system}/{machine}")
    asset = f"{arch}-{suffix}"
    if system == "windows":
        asset += ".exe"
    log(f"Platform: {system}, architecture: {machine}, release asset: {asset}")
    return asset


def download(url: str) -> bytes:
    request = Request(url, headers={"User-Agent": "shadowquic-run/python"})
    try:
        with urlopen(request, timeout=30) as response:
            return response.read()
    except (HTTPError, URLError, TimeoutError, OSError) as error:
        raise RuntimeError(f"Download failed: {url}: {error}") from error


def open_memfd(name: str, data: bytes, mode: int) -> int:
    if not sys.platform.startswith("linux") or not hasattr(os, "memfd_create"):
        fail("in-memory execution requires Linux memfd_create")
    fd = os.memfd_create(name, 0)
    try:
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            view = view[written:]
        os.fchmod(fd, mode)
        os.lseek(fd, 0, os.SEEK_SET)
        return fd
    except Exception:
        os.close(fd)
        raise


def load_binary(asset: str, source: Path | None, *, force: bool, download_if_missing: bool, binary_url: str) -> int:
    if source is not None and source.is_file() and not force:
        log(f"Loading existing ShadowQUIC binary into memory: {source}")
        data = source.read_bytes()
    else:
        if not download_if_missing and not force:
            location = source if source is not None else "release download"
            fail(f"ShadowQUIC binary not found: {location}")
        url = binary_url or f"{DOWNLOAD_BASE_URL}/{RELEASE_VERSION}/shadowquic-{asset}"
        log(f"Downloading ShadowQUIC into memory from {url}")
        data = download(url)
    return open_memfd("shadowquic", data, 0o755)


def shutdown(reason: str, exit_code: int = 0) -> int:
    global _shutting_down
    if _shutting_down:
        return exit_code
    _shutting_down = True
    log(f"{reason}: shutting down")
    if _child is not None and _child.poll() is None:
        _child.terminate()
        try:
            _child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            _child.kill()
            _child.wait()
    return exit_code


def handle_signal(signum: int, _frame: object) -> None:
    name = signal.Signals(signum).name
    raise KeyboardInterrupt(name)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run ShadowQUIC from the local sq.yaml")
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG, help="ShadowQUIC YAML file")
    parser.add_argument(
        "--binary",
        type=Path,
        default=None,
        help="Load an existing binary; otherwise download it into memory",
    )
    parser.add_argument("--binary-url", default="", help="Optional direct download URL")
    parser.add_argument("--release-version", default=RELEASE_VERSION)
    parser.add_argument("--force-download", action="store_true")
    parser.add_argument("--no-download", action="store_true")
    return parser.parse_args()


def main() -> int:
    global _child
    args = parse_args()
    config = args.config if args.config.is_absolute() else ROOT / args.config
    if not config.is_file():
        fail(f"ShadowQUIC config not found: {config}")

    binary_fd: int | None = None
    config_fd: int | None = None
    try:
        source = None if args.binary is None else (args.binary if args.binary.is_absolute() else ROOT / args.binary)
        asset = release_asset()
        url = args.binary_url or f"{DOWNLOAD_BASE_URL}/{args.release_version}/shadowquic-{asset}"
        binary_fd = load_binary(
            asset,
            source,
            force=args.force_download,
            download_if_missing=not args.no_download,
            binary_url=url,
        )
        config_fd = open_memfd("shadowquic-config", config.read_bytes(), 0o400)
        binary_path = f"/proc/self/fd/{binary_fd}"
        config_path = f"/proc/self/fd/{config_fd}"
        log("Starting ShadowQUIC server from memory")
        _child = subprocess.Popen(
            [binary_path, "-c", config_path], cwd=ROOT, pass_fds=(binary_fd, config_fd)
        )
        try:
            return_code = _child.wait()
        except KeyboardInterrupt as error:
            return shutdown(str(error) or "interrupt", 130)

        level = "INFO" if return_code == 0 else "ERROR"
        log(f"ShadowQUIC exited with code={return_code}", level)
        return shutdown("ShadowQUIC exit", return_code)
    finally:
        for fd in (binary_fd, config_fd):
            if fd is not None:
                os.close(fd)


if __name__ == "__main__":
    signal.signal(signal.SIGINT, handle_signal)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, handle_signal)
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(shutdown("interrupt", 130))
    except Exception as error:
        log(str(error), "ERROR")
        sys.exit(shutdown("startup failure", 1))

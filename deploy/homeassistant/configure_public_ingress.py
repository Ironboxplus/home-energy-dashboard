#!/usr/bin/env python3
"""Atomically configure Home Assistant 2026.8 storage for the FRP ingress.

Run only while the Home Assistant container is stopped. The script creates
timestamped sibling backups before replacing either JSON file and never reads
or prints authentication storage.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import tempfile
from datetime import datetime, timezone


PUBLIC_URL = "https://ha.example.com"
INTERNAL_URL = "http://10.100.100.88:8123"
TRUSTED_PROXIES = ["10.100.100.88", "172.18.0.0/16"]


def _load(path: Path) -> dict:
    with path.open("r", encoding="utf-8") as stream:
        value = json.load(stream)
    if not isinstance(value, dict):
        raise ValueError(f"{path} does not contain a JSON object")
    return value


def _atomic_write(path: Path, value: dict) -> None:
    stat = path.stat()
    with tempfile.NamedTemporaryFile(
        "w", encoding="utf-8", dir=path.parent, delete=False
    ) as stream:
        json.dump(value, stream, ensure_ascii=False, separators=(",", ":"))
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
        temporary = Path(stream.name)
    os.chmod(temporary, stat.st_mode)
    os.chown(temporary, stat.st_uid, stat.st_gid)
    os.replace(temporary, path)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--storage-dir",
        type=Path,
        default=Path("/srv/homeassistant/config/.storage"),
    )
    args = parser.parse_args()

    http_path = args.storage_dir / "http"
    core_path = args.storage_dir / "core.config"
    http_data = _load(http_path)
    core_data = _load(core_path)

    if http_data.get("key") != "http" or http_data.get("version") != 2:
        raise RuntimeError("unsupported Home Assistant HTTP storage schema")
    stable = http_data.get("data", {}).get("stable")
    if not isinstance(stable, dict):
        raise RuntimeError("Home Assistant HTTP stable configuration is missing")
    if http_data["data"].get("pending") is not None:
        raise RuntimeError("refusing to overwrite a pending HTTP configuration")

    stable["use_x_forwarded_for"] = True
    stable["trusted_proxies"] = TRUSTED_PROXIES
    stable["ip_ban_enabled"] = True
    stable["login_attempts_threshold"] = 5

    core_values = core_data.get("data")
    if not isinstance(core_values, dict):
        raise RuntimeError("Home Assistant core configuration is missing")
    core_values["external_url"] = PUBLIC_URL
    core_values["internal_url"] = INTERNAL_URL

    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    for path in (http_path, core_path):
        backup = path.with_name(f"{path.name}.before-public-ingress-{stamp}")
        shutil.copy2(path, backup)
        print(f"backup={backup}")

    _atomic_write(http_path, http_data)
    _atomic_write(core_path, core_data)
    print(
        "configured "
        f"external_url={PUBLIC_URL} internal_url={INTERNAL_URL} "
        f"trusted_proxies={','.join(TRUSTED_PROXIES)} "
        "login_attempts_threshold=5"
    )


if __name__ == "__main__":
    main()

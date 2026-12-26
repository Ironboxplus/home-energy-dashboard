#!/usr/bin/env python3
"""Make Xiaomi Miot 1.1.4 retry transient cloud failures during HA startup."""
import argparse
import ast
from datetime import datetime, timezone
import json
from pathlib import Path
import shutil


def patched_source(source: str) -> str:
    marker = "Xiaomi cloud is temporarily unreachable; retrying setup"
    if marker in source:
        return source
    anchor = "    elif config_entry.data.get(CONF_USERNAME):\n        await async_setup_xiaomi_cloud(hass, config_entry)\n"
    if source.count(anchor) != 1:
        raise ValueError("Unrecognized Xiaomi Miot setup function; refusing to patch")
    source = source.replace("import logging\n", "import logging\nimport aiohttp\nfrom homeassistant.exceptions import ConfigEntryNotReady\n", 1)
    source = source.replace(anchor, "    elif config_entry.data.get(CONF_USERNAME):\n        try:\n            await async_setup_xiaomi_cloud(hass, config_entry)\n        except (aiohttp.ClientConnectionError, asyncio.TimeoutError) as exc:\n            raise ConfigEntryNotReady(\n                '" + marker + "'\n            ) from exc\n", 1)
    ast.parse(source)
    return source


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    directory = args.directory.resolve()
    version = json.loads((directory / "manifest.json").read_text())["version"]
    if version != "1.1.4":
        raise ValueError("Only the inspected Xiaomi Miot 1.1.4 baseline is supported")
    path = directory / "__init__.py"
    original = path.read_text()
    result = patched_source(original)
    if result == original:
        print("Startup retry already installed")
        return
    backup = path.with_name("__init__.py.before-startup-retry-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ"))
    shutil.copy2(path, backup)
    path.write_text(result)
    print(json.dumps({"version": version, "backup": str(backup), "retry_patch": "installed"}))


if __name__ == "__main__":
    main()

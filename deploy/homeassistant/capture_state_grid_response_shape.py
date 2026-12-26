"""Capture a redacted State Grid response shape from an existing HA entry.

This diagnostic intentionally never writes request payloads, credentials, login
sessions, account identifiers, addresses, device profiles, or raw responses. It
keeps response keys, container sizes, safe status fields, and the field/type
shape required to diagnose an upstream contract change.
"""

from __future__ import annotations

import argparse
import asyncio
import calendar
import json
import os
import re
import time
from collections.abc import Mapping
from datetime import date, datetime
from pathlib import Path
from typing import Any

from aiohttp import ClientSession
from homeassistant.const import CONF_PASSWORD, CONF_USERNAME

from custom_components.state_grid.api import (
    ACCOUNT_BALANCE_PATH,
    DAILY_USAGE_PATH,
    MONTHLY_BILLS_PATH,
    StateGridApiError,
    StateGridAppApi,
    build_account_balance_payload,
    build_daily_usage_payload,
    build_monthly_bills_payload,
)
from custom_components.state_grid.const import (
    CONF_LOGIN_SESSION,
    CONF_SYNTHETIC_DEVICE,
)
from custom_components.state_grid.models import LoginSession
from custom_components.state_grid.proxy import proxy_url_from_environment
from custom_components.state_grid.synthetic_device import build_device_profile


SAFE_SCALAR_KEYS = {
    "code",
    "message",
    "resultCode",
    "resultMessage",
    "rtnCode",
    "rtnMsg",
    "returnCode",
    "returnMsg",
    "totalPq",
    "yearPq",
    "yearAmt",
    "day",
    "dayElePq",
    "thisAmt",
    "thisVPq",
    "thisNPq",
    "thisPPq",
    "thisTPq",
    "ym",
    "month",
    "monthPq",
    "monthEleNum",
    "monthAmt",
    "monthEleCost",
    "pq",
    "amt",
    "begDate",
    "endDate",
}

SENSITIVE_KEY_PARTS = {
    "account",
    "acct",
    "address",
    "appguid",
    "consno",
    "credential",
    "device",
    "encrypt",
    "id",
    "key",
    "mobile",
    "name",
    "org",
    "password",
    "phone",
    "secret",
    "token",
    "user",
}


def _is_sensitive_key(key: str) -> bool:
    normalized = "".join(character for character in key.lower() if character.isalnum())
    return any(part in normalized for part in SENSITIVE_KEY_PARTS)


def _scalar_summary(key: str, value: Any) -> Any:
    if _is_sensitive_key(key):
        return {"type": type(value).__name__, "redacted": True}
    if key in SAFE_SCALAR_KEYS and isinstance(value, (str, int, float, bool)):
        text = str(value)
        return value if len(text) <= 240 else {"type": type(value).__name__, "length": len(text)}
    if value is None:
        return None
    if isinstance(value, str):
        return {"type": "str", "length": len(value), "empty": value == ""}
    if isinstance(value, (int, float, bool)):
        return {"type": type(value).__name__}
    return {"type": type(value).__name__}


def _safe_message(value: str) -> str:
    """Keep a diagnostic message while removing identifier-like runs."""
    text = re.sub(r"\b\d{6,}\b", "<redacted-number>", value)
    return re.sub(r"\b[A-Za-z0-9_-]{24,}\b", "<redacted-id>", text)[:240]


def summarize(value: Any, *, key: str = "", depth: int = 0) -> Any:
    if depth > 8:
        return {"type": type(value).__name__, "truncated": True}
    if isinstance(value, Mapping):
        return {
            "type": "object",
            "keys": sorted(str(item) for item in value),
            "fields": {
                str(item): summarize(field, key=str(item), depth=depth + 1)
                for item, field in value.items()
            },
        }
    if isinstance(value, list):
        sample_indexes = sorted({0, len(value) - 1}) if value else []
        return {
            "type": "array",
            "length": len(value),
            "item_key_sets": sorted(
                {
                    tuple(sorted(str(item) for item in member))
                    for member in value
                    if isinstance(member, Mapping)
                }
            ),
            "samples": [
                {"index": index, "value": summarize(value[index], key=key, depth=depth + 1)}
                for index in sample_indexes
            ],
        }
    return _scalar_summary(key, value)


def load_entry(config_dir: Path) -> Mapping[str, Any]:
    storage = json.loads((config_dir / ".storage" / "core.config_entries").read_text(encoding="utf-8"))
    entries = [
        entry
        for entry in storage.get("data", {}).get("entries", [])
        if entry.get("domain") == "state_grid"
    ]
    if len(entries) != 1:
        raise RuntimeError(f"expected exactly one state_grid entry, found {len(entries)}")
    return entries[0]


def month_period(base: date, offset: int) -> tuple[date, date]:
    month_index = base.year * 12 + base.month - 1 - offset
    year, month_zero = divmod(month_index, 12)
    month = month_zero + 1
    return date(year, month, 1), date(year, month, calendar.monthrange(year, month)[1])


async def capture(
    config_dir: Path,
    selected_probes: set[str] | None,
    cons_no_variant: str,
) -> dict[str, Any]:
    entry = load_entry(config_dir)
    data = entry["data"]
    profile, _updated = build_device_profile(data[CONF_SYNTHETIC_DEVICE])
    login_session = LoginSession.from_dict(data.get(CONF_LOGIN_SESSION))
    if login_session is None:
        raise RuntimeError("state_grid entry has no saved login session")

    today = datetime.now().astimezone().date()
    current_start, current_end = month_period(today, 0)
    previous_start, previous_end = month_period(today, 1)

    async with ClientSession() as http:
        api = StateGridAppApi(
            http,
            username=str(data[CONF_USERNAME]),
            password=str(data.get(CONF_PASSWORD, "")),
            profile=profile,
            login_session=login_session,
            proxy_url=proxy_url_from_environment(),
        )
        if not api.accounts:
            raise RuntimeError("saved login session has no bound power account")
        account = api.accounts[0]
        probes = [
            (
                "daily_current_month",
                DAILY_USAGE_PATH,
                build_daily_usage_payload(account, current_start, current_end),
                {"start": current_start.isoformat(), "end": current_end.isoformat()},
            ),
            (
                "daily_previous_month",
                DAILY_USAGE_PATH,
                build_daily_usage_payload(account, previous_start, previous_end),
                {"start": previous_start.isoformat(), "end": previous_end.isoformat()},
            ),
            (
                "monthly_current_year",
                MONTHLY_BILLS_PATH,
                build_monthly_bills_payload(account, today.year),
                {"year": today.year},
            ),
            (
                "account_balance_control",
                ACCOUNT_BALANCE_PATH,
                build_account_balance_payload(account, login_session.user_id),
                {},
            ),
        ]

        if cons_no_variant == "display_as_cons_no":
            for _name, _path, payload, _period in probes:
                request_data = payload.get("data")
                if isinstance(request_data, dict) and "consNo" in request_data:
                    request_data["consNo"] = account.cons_no_src
        elif cons_no_variant == "capital_src":
            for _name, _path, payload, _period in probes:
                request_data = payload.get("data")
                if isinstance(request_data, dict) and "consNosrc" in request_data:
                    request_data["consNoSrc"] = request_data.pop("consNosrc")

        responses: dict[str, Any] = {}
        for name, path, payload, period in probes:
            if selected_probes is not None and name not in selected_probes:
                continue
            started = time.perf_counter()
            try:
                # Call the transport once, then retain both the decrypted outer
                # shape and the integration's normalized `data` view. Calling
                # `_async_authenticated_data` first would discard a changed
                # outer wrapper before the diagnostic could see it.
                raw_response = await api._post(path, payload, authenticated=True)
                normalized_response = api._raise_for_error(raw_response)
                responses[name] = {
                    "ok": True,
                    "elapsed_ms": round((time.perf_counter() - started) * 1000),
                    "period": period,
                    "raw_response": summarize(raw_response),
                    "normalized_response": summarize(normalized_response),
                }
            except Exception as error:  # The capture must record one safe outcome per probe.
                item: dict[str, Any] = {
                    "ok": False,
                    "elapsed_ms": round((time.perf_counter() - started) * 1000),
                    "period": period,
                    "error_type": type(error).__name__,
                }
                if isinstance(error, StateGridApiError):
                    item.update(
                        {
                            "error_code": error.code,
                            "error_source": error.source,
                            "error_message": _safe_message(error.message),
                        }
                    )
                responses[name] = item

    return {
        "schema_version": 1,
        "captured_at": datetime.now().astimezone().isoformat(),
        "privacy": "redacted shape only; no request payloads, credentials, identifiers, addresses, device profile, or raw response",
        "transport": {
            "proxy_configured": proxy_url_from_environment() is not None,
            "base_host": "csc-service.sgcc.com.cn:28630",
            "probe_count": len(responses),
            "cons_no_variant": cons_no_variant,
        },
        "session": {
            "saved_session_present": True,
            "bound_account_count": len(api.accounts),
        },
        "responses": responses,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config-dir", type=Path, default=Path("/config"))
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--only",
        help="Comma-separated probe names; omit to capture all four once",
    )
    parser.add_argument(
        "--cons-no-variant",
        choices=("default", "display_as_cons_no", "capital_src"),
        default="default",
        help="One explicit request-shape experiment; values are never written",
    )
    args = parser.parse_args()

    selected = (
        {item.strip() for item in args.only.split(",") if item.strip()}
        if args.only
        else None
    )
    result = asyncio.run(capture(args.config_dir, selected, args.cons_no_variant))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.chmod(args.output, 0o600)
    print(
        json.dumps(
            {
                "captured_at": result["captured_at"],
                "output": str(args.output),
                "probe_status": {
                    name: {"ok": value["ok"], "elapsed_ms": value["elapsed_ms"]}
                    for name, value in result["responses"].items()
                },
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()

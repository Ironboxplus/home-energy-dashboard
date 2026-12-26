#!/usr/bin/env python3
"""Import pre-Home-Assistant energy history into the recorder's statistics table.

Home Assistant keeps three unrelated stores: `states` (every state change, purged
after `purge_keep_days`), `statistics` (hourly aggregates, kept forever, built
automatically for any entity carrying a `state_class`), and entity *attributes*,
which nothing charts. Our long history is stuck in that third store:

  * `button.cuco_v3_1a80_info` carries `power_cost_daily_history`, a comma-joined
    "YYYY-MM-DD=<kWh>" string covering the whole life of the big inverter. It is
    produced by the `micloud_statistics` customize block in configuration.yaml.
  * `sensor...previous_settled_month_usage` carries `monthly_bill_history`, the
    settled State Grid bills.
  * `sensor...previous_daily_usage` carries `daily_history`, the per-day State
    Grid readings for the current billing window.

None of that can ever reach the statistics table on its own. `state_class` is the
*automatic* path and it only works for a live sensor Home Assistant was watching
at the time -- this machine's recorder only starts 2026-08-30. So we use the
*manual* path, `recorder/import_statistics`, which writes rows with arbitrary
timestamps and does not consult `state_class` at all.

The rows land under external statistic ids (`<source>:<slug>`), a namespace of
their own that touches no existing data. To undo everything this script does,
call `recorder/clear_statistics` with the four ids in SERIES below.

Re-running is safe and is the intended way to top up: import_statistics upserts
on (statistic_id, start), so already-imported days are rewritten with identical
values and new days are appended.

Usage (inside the HA container, which already has homeassistant + aiohttp):

    HA_TOKEN=... python3 import_history_statistics.py [--dry-run]

The token is only ever read from the environment. Do not pass it on the command
line and do not record where it lives.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import aiohttp

WS_URL = "http://127.0.0.1:8123/api/websocket"
TZ = ZoneInfo("Asia/Shanghai")

# Every Xiaomi plug whose `micloud_statistics` customize in configuration.yaml
# publishes a daily energy series, mapped to the *sensor* that carries it live.
# The attribute is a comma-joined "YYYY-MM-DD=<kWh>" string and lives on the
# device's `info` button, which is the entity the integration attaches
# cloud-derived attributes to. A device missing from `states` is skipped rather
# than treated as an error: the customize only lands after a full restart, and
# the cloud poll that fills it runs on its own interval.
#
# The history is imported under the daily-energy sensor's OWN statistic id, not
# under an external `xiaomi_miot:` one. That is what makes this script a one-off
# backfill instead of a job needing a timer: those sensors carry state_class
# total_increasing, so from the moment they exist the recorder compiles their
# statistics by itself. One continuous series per device, and nothing polls the
# integration that is already polling the cloud.
#
# It does NOT, however, continue from the row this import leaves behind. The
# recorder resumes its running total from `statistics_short_term`
# (components/sensor/recorder.py:621), and import_statistics writes only the
# long-term table -- so its first live bucket starts the sum at 0 and its
# `change` comes out as minus the entire imported total: one huge negative bar.
# The seam has to be closed afterwards with `recorder/adjust_sum_statistics`,
# which offsets both tables (recorder/statistics.py:3038 and :3046) and so
# survives the next compile. See check_seam() below.
XIAOMI_PLUGS = {
    "button.cuco_v3_1a80_info": "sensor.da_ni_bian_qi_jin_ri_yong_dian",
    "button.wiing_v9icm_4f40_info": "sensor.re_shui_qi_jin_ri_yong_dian",
    "button.wiing_v9icm_1b24_info": "sensor.xiao_ni_bian_qi_jin_ri_yong_dian",
}

GRID_MONTHLY_SOURCE = (
    "sensor.99_fb4a0d76b45f41d99cc7c7df556edcfe_02_osg_uc_2608310014_002_4851"
    "_previous_settled_month_usage"
)
GRID_DAILY_SOURCE = (
    "sensor.99_fb4a0d76b45f41d99cc7c7df556edcfe_02_osg_uc_2608310014_002_4851"
    "_previous_daily_usage"
)

# Reading tolerance. Every source value has at most two decimals, and the sums we
# build are plain additions of those, so anything above float noise is a real
# mismatch rather than a rounding artefact.
EPSILON = 0.0005


class Series:
    """One statistic: its identity plus its (bucket_end, value) points.

    Two shapes, told apart by the statistic id itself, which is exactly how
    websocket_api.py:619 routes the import:

    * `domain:object_id` -- an external statistic, owned entirely by this script.
      `source` must equal the part before the colon.
    * a plain entity id -- the statistic of a live sensor. `source` must be
      "recorder", and the recorder keeps compiling the series after this import,
      picking up from the last row left here.
    """

    def __init__(self, statistic_id: str, name: str, unit: str, unit_class: str | None):
        self.statistic_id = statistic_id
        self.live = ":" not in statistic_id
        self.source = "recorder" if self.live else statistic_id.partition(":")[0]
        self.name = None if self.live else name
        self.unit = unit
        self.unit_class = unit_class
        self.points: list[tuple[datetime, float]] = []

    def metadata(self) -> dict:
        return {
            "has_mean": False,
            "mean_type": 0,  # StatisticMeanType.NONE
            "has_sum": True,
            "name": self.name,
            "source": self.source,
            "statistic_id": self.statistic_id,
            "unit_class": self.unit_class,
            "unit_of_measurement": self.unit,
        }

    def rows(self) -> list[dict]:
        """Build the cumulative rows to hand to import_statistics.

        A statistics row stores a *cumulative* `sum`; the chart cards and the
        energy dashboard both display `change`, i.e. this row's sum minus the
        previous row's. So a per-period reading becomes a running total.

        `start` must be aligned to the top of an hour. Each reading is placed at
        23:00 local time of the last day it covers -- inside its own calendar
        day/month, so a `period: day`/`period: month` bucket picks it up as that
        bucket's final sum, which makes `change` come out as exactly the reading.

        One synthetic row is prepended one hour before the first reading, with
        sum=0. It is not a fabricated measurement: it is the origin of the
        accumulator, and without it the first bucket has no predecessor to
        subtract from and its `change` cannot be computed.

        `state` differs between the two shapes, and getting it wrong silently
        double-counts. For an external statistic nothing else ever writes to the
        series, so `state` may mirror the running total. For a live sensor the
        recorder resumes from the last row: it reads that row's `state`, compares
        it to what the sensor reports next, and adds the difference (or the whole
        new value, if it dropped, which is a total_increasing reset). So the last
        row's `state` has to be what the sensor actually read that day -- its own
        daily figure -- not the cumulative total. Feeding it the total would make
        the recorder see a huge drop and add today's reading on top of a history
        that already contains it.
        """
        if not self.points:
            return []
        ordered = sorted(self.points)
        rows = [{"start": _iso(ordered[0][0] - timedelta(hours=1)), "sum": 0.0, "state": 0.0}]
        total = 0.0
        for when, value in ordered:
            total = round(total + value, 3)
            rows.append({"start": _iso(when), "sum": total, "state": value if self.live else total})
        return rows


def _iso(when: datetime) -> str:
    return when.astimezone(TZ).isoformat()


def _bucket_end(day: str) -> datetime:
    """23:00 local on the given YYYY-MM-DD."""
    return datetime.strptime(day, "%Y-%m-%d").replace(hour=23, tzinfo=TZ)


def build_series(states: dict[str, dict]) -> list[Series]:
    everything: list[Series] = []

    # Today belongs to the recorder, not to this import. The live sensor is
    # already publishing today's figure and the recorder will compile it on the
    # hour; writing it here as well would put the same kilowatt-hours into the
    # series twice.
    today = datetime.now(TZ).strftime("%Y-%m-%d")

    for entity_id, statistic_id in XIAOMI_PLUGS.items():
        raw = (states.get(entity_id) or {}).get("attributes", {}).get(
            "power_cost_daily_history"
        )
        if not raw:
            print(f"  skipping {entity_id}: no power_cost_daily_history yet")
            continue
        plug = Series(statistic_id, None, "kWh", "energy")
        for pair in raw.split(","):
            day, _, value = pair.partition("=")
            if not value or day == today:
                continue
            plug.points.append((_bucket_end(day), float(value)))
        everything.append(plug)

    grid_month_kwh = Series("state_grid:monthly_usage", "国网每月用电", "kWh", "energy")
    grid_month_cny = Series("state_grid:monthly_charge", "国网每月电费", "CNY", None)
    grid_day_kwh = Series("state_grid:daily_usage", "国网每日用电", "kWh", "energy")

    for row in states[GRID_MONTHLY_SOURCE]["attributes"]["monthly_bill_history"]:
        # The bill's own end_date, not a computed month end: a State Grid billing
        # month does not always finish on the calendar month's last day.
        when = _bucket_end(row["end_date"])
        if row.get("usage") is not None:
            grid_month_kwh.points.append((when, float(row["usage"])))
        if row.get("charge") is not None:
            grid_month_cny.points.append((when, float(row["charge"])))

    for row in states[GRID_DAILY_SOURCE]["attributes"]["daily_history"]:
        # Days the bill has not settled yet carry usage=null. They are unknown,
        # not zero, and must not be imported as zero -- a 0 kWh bar would read as
        # "used no electricity that day".
        if row.get("usage") is None:
            continue
        grid_day_kwh.points.append((_bucket_end(row["day"]), float(row["usage"])))

    return everything + [grid_month_kwh, grid_month_cny, grid_day_kwh]


class Client:
    def __init__(self, ws: aiohttp.ClientWebSocketResponse):
        self._ws = ws
        self._id = 0

    async def call(self, payload: dict) -> dict:
        self._id += 1
        payload = {**payload, "id": self._id}
        await self._ws.send_json(payload)
        while True:
            message = await self._ws.receive_json()
            if message.get("id") != self._id:
                continue  # stray event from an unrelated subscription
            if not message.get("success"):
                raise SystemExit(
                    f"WS call failed: {payload['type']}\n"
                    f"{json.dumps(message.get('error'), ensure_ascii=False)}"
                )
            return message.get("result")


async def verify(client: Client, series: Series, period: str) -> tuple[int, list[str]]:
    """Read the imported rows back and compare each bucket's change to its source."""
    expected = {}
    for when, value in series.points:
        key = when.strftime("%Y-%m") if period == "month" else when.strftime("%Y-%m-%d")
        expected[key] = round(expected.get(key, 0.0) + value, 3)

    first = min(when for when, _ in series.points) - timedelta(days=40)
    result = await client.call(
        {
            "type": "recorder/statistics_during_period",
            "start_time": _iso(first),
            "statistic_ids": [series.statistic_id],
            "period": period,
            "types": ["change"],
        }
    )

    got = {}
    for bucket in result.get(series.statistic_id, []):
        when = datetime.fromtimestamp(bucket["start"] / 1000, TZ)
        key = when.strftime("%Y-%m") if period == "month" else when.strftime("%Y-%m-%d")
        if bucket.get("change") is not None:
            got[key] = bucket["change"]

    problems = []
    for key, want in sorted(expected.items()):
        if key not in got:
            problems.append(f"{key}: missing from statistics (expected {want})")
        elif abs(got[key] - want) > EPSILON:
            problems.append(f"{key}: expected {want}, statistics say {got[key]}")
    return len(expected), problems


async def check_seam(client: Client, series: Series) -> list[str]:
    """Report the negative bar where the recorder takes over from this import.

    Only live series can have one; an external statistic has no second writer.
    See the module docstring for why it happens. The repair is a single constant
    offset applied from the recorder's first row onward:

        K = <imported total> + <cloud figure for the seam day>
            - <recorder's sum at that day's last row>

    The middle term is why this cannot just negate the bad bucket: the recorder
    only sees the seam day from whenever it took over, so its zero point is the
    state at that moment and everything earlier that day is in neither source.
    """
    if not series.live or not series.points:
        return []
    last_imported = max(when for when, _ in series.points)
    result = await client.call(
        {
            "type": "recorder/statistics_during_period",
            "start_time": _iso(last_imported),
            "statistic_ids": [series.statistic_id],
            "period": "day",
            "types": ["change"],
        }
    )
    return [
        f"{datetime.fromtimestamp(b['start'] / 1000, TZ):%Y-%m-%d}: {b['change']}"
        for b in result.get(series.statistic_id, [])
        if (b.get("change") or 0.0) < -EPSILON
    ]


async def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="parse and print what would be imported, write nothing",
    )
    args = parser.parse_args()

    token = os.environ.get("HA_TOKEN")
    if not token:
        print("HA_TOKEN is not set", file=sys.stderr)
        return 2

    async with aiohttp.ClientSession() as session:
        async with session.ws_connect(WS_URL) as ws:
            await ws.receive_json()
            await ws.send_json({"type": "auth", "access_token": token})
            auth = await ws.receive_json()
            if auth.get("type") != "auth_ok":
                print("authentication rejected", file=sys.stderr)
                return 2

            client = Client(ws)
            states = {s["entity_id"]: s for s in await client.call({"type": "get_states"})}
            everything = build_series(states)

            for series in everything:
                rows = series.rows()
                # Sorted, not source order: the inverter's attribute lists days
                # newest-first, which would print the span backwards.
                days = sorted(when for when, _ in series.points)
                span = f"{days[0]:%Y-%m-%d} .. {days[-1]:%Y-%m-%d}" if days else "empty"
                print(
                    f"{series.statistic_id:42s} {len(series.points):4d} points  "
                    f"{span}  total={rows[-1]['sum'] if rows else 0} {series.unit}"
                )
                if args.dry_run or not rows:
                    continue
                await client.call(
                    {
                        "type": "recorder/import_statistics",
                        "metadata": series.metadata(),
                        "stats": rows,
                    }
                )

            if args.dry_run:
                print("\ndry run: nothing written")
                return 0

            # import_statistics only queues the work; the recorder writes it on
            # its own thread. Poll rather than sleep a fixed amount.
            print("\nverifying...")
            failures = 0
            for series in everything:
                period = "month" if "monthly" in series.statistic_id else "day"
                for attempt in range(20):
                    count, problems = await verify(client, series, period)
                    if not problems:
                        break
                    await asyncio.sleep(1)
                if problems:
                    failures += 1
                    print(f"  FAIL {series.statistic_id}: {len(problems)} mismatched")
                    for line in problems[:10]:
                        print(f"        {line}")
                    if len(problems) > 10:
                        print(f"        ... and {len(problems) - 10} more")
                else:
                    print(f"  ok   {series.statistic_id}: {count}/{count} buckets match")

            for series in everything:
                negative = await check_seam(client, series)
                if negative:
                    failures += 1
                    print(
                        f"  SEAM {series.statistic_id}: the recorder restarted its "
                        "running total at zero; close it with "
                        "recorder/adjust_sum_statistics"
                    )
                    for line in negative:
                        print(f"        {line}")
            return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))

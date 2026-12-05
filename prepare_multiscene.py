"""Assemble the Chengdu multi-date training data with separate time and area holdouts."""

import argparse
from collections import Counter, defaultdict
from datetime import datetime, timedelta
import hashlib
import json
from pathlib import Path
from statistics import median


WEATHER_FIELDS = ("temperature_2m", "relative_humidity_2m", "wind_speed_10m", "shortwave_radiation")
VALIDATION_DATE = "2021-06-04"
TEST_DATE = "2021-08-23"
EXCLUDED_DATES = {"2020-07-19": "Flagged cold cluster remained after scene QA and cloud buffering"}
ANCHOR_MIN_N, ANCHOR_MAX_N = 33928, 33946
TEST_MAX_N = 33900
BUFFER = 3


def read(path):
    return json.loads(path.read_text(encoding="utf8"))


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def weather_at(hourly, indices, timestamp):
    hour = timestamp.replace(minute=0, second=0, microsecond=0)
    left = indices[hour.strftime("%Y-%m-%dT%H:%M")]
    right = indices[(hour + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M")]
    part = (timestamp - hour).total_seconds() / 3600
    values = [round(hourly[k][left] * (1 - part) + hourly[k][right] * part, 3) for k in WEATHER_FIELDS[:3]]
    # Radiation for the preceding hour is stamped at the end of that hour.
    return values + [hourly[WEATHER_FIELDS[3]][right]]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--scenes", type=Path, required=True)
    parser.add_argument("--era5", type=Path, action="append", default=[])
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--validation-date", action="append", help="Reserve the whole date for validation")
    parser.add_argument("--test-date", action="append", help="Reserve the whole date for testing")
    parser.add_argument("--min-date-cells", type=int, default=0)
    args = parser.parse_args()
    validation_dates = set(args.validation_date or [VALIDATION_DATE])
    test_dates = set(args.test_date or [TEST_DATE])
    if validation_dates & test_dates:
        parser.error("Validation and test dates must be disjoint")
    archives = [read(path) for path in args.era5]
    weather = archives[0] if archives else None
    for archive in archives:
        if archive.get("utc_offset_seconds") != 0 or any(archive[key] != weather[key] for key in ("latitude", "longitude", "hourly_units")):
            raise ValueError("Weather archives must share UTC, coordinates and units")
    hourly = {field: [value for archive in archives for value in archive["hourly"][field]] for field in ("time", *WEATHER_FIELDS)}
    indices = {time: i for i, time in enumerate(hourly["time"])}
    if len(indices) != len(hourly["time"]):
        raise ValueError("Weather archives have overlapping hours")
    by_date = defaultdict(dict)
    manifest_scenes = {}
    excluded_dates = dict(EXCLUDED_DATES)
    features = None
    for manifest in sorted(args.scenes.glob("*/manifest.json")):
        m = read(manifest)
        features = m["features"] if features is None else features
        if features != m["features"]:
            raise ValueError("Scene feature schemas differ")
        date = m["observed_utc"][:10]
        if date in EXCLUDED_DATES and "thermal_quality_limits" not in m:
            continue
        if "thermal_quality_limits" in m:
            excluded_dates.pop(date, None)
        source = manifest.parent / "all.jsonl"
        if digest(source) != m["split_sha256"]["all"]:
            raise ValueError(f"Scene data hash mismatch: {source}")
        condition = weather_at(hourly, indices, datetime.fromisoformat(m["observed_utc"].replace("Z", "+00:00"))) if weather else []
        manifest_scenes[m["scene"]] = {"observed_utc": m["observed_utc"], "weather": condition,
                                       "source_sha256": m["sources"], "scene_rows_sha256": digest(source)}
        if "thermal_quality_limits" in m:
            manifest_scenes[m["scene"]]["thermal_quality_limits"] = m["thermal_quality_limits"]
        for line in source.read_text(encoding="utf8").splitlines():
            row = json.loads(line)
            previous = by_date[date].get(row["grid_id"])
            if previous and previous["valid_thermal_fraction"] >= row["valid_thermal_fraction"]:
                continue
            row.update(date=date, scene_id=m["scene"], weather=condition)
            by_date[date][row["grid_id"]] = row

    out = {k: [] for k in ("train", "validation", "test")}
    anchors = {}
    reference_rows = []
    for date, by_grid in sorted(by_date.items()):
        reference = [row for row in by_grid.values() if ANCHOR_MIN_N <= row["n_cell"] <= ANCHOR_MAX_N]
        if args.min_date_cells and (len(by_grid) < args.min_date_cells or len(reference) < 30):
            excluded_dates[date] = f"Insufficient usable coverage: {len(by_grid)} grids, {len(reference)} references"
            continue
        if len(reference) < 30:
            raise ValueError(f"Date {date} lacks 30 QA-passing reference observations")
        anchor = round(median(r["lst_c"] for r in reference), 3)
        anchors[date] = {"lst_c": anchor, "count": len(reference),
                         "grid_ids": sorted(r["grid_id"] for r in reference)}
        reference_rows.extend(dict(row, anchor_lst_c=anchor) for row in sorted(reference, key=lambda r: r["grid_id"]))
        for row in sorted(by_grid.values(), key=lambda r: r["grid_id"]):
            north = row["n_cell"]
            if ANCHOR_MIN_N - BUFFER <= north <= ANCHOR_MAX_N + BUFFER or TEST_MAX_N < north <= TEST_MAX_N + BUFFER:
                continue
            if date in test_dates:
                split, group = "test", "unseen_date"
            elif north <= TEST_MAX_N:
                if date in validation_dates:
                    continue
                split, group = "test", "unseen_area"
            elif date in validation_dates:
                split, group = "validation", "unseen_validation_date"
            else:
                split, group = "train", "training"
            out[split].append(dict(row, anchor_lst_c=anchor, group=group))

    if not out["train"] or not out["validation"] or {r["group"] for r in out["test"]} != {"unseen_area", "unseen_date"}:
        raise ValueError("All spatial and temporal splits must be populated")
    if validation_dates != {r["date"] for r in out["validation"]} or test_dates != {
        r["date"] for r in out["test"] if r["group"] == "unseen_date"
    }:
        raise ValueError("Every requested holdout date must contribute usable samples")
    assert not (test_dates & {r["date"] for r in out["train"] + out["validation"]})
    assert not ({r["grid_id"] for r in out["train"]} & {r["grid_id"] for r in out["test"] if r["group"] == "unseen_area"})
    args.output.mkdir(parents=True, exist_ok=True)
    for split, rows in out.items():
        (args.output / f"{split}.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf8")
    reference_path = args.output / "reference.jsonl"
    reference_path.write_text("".join(json.dumps(row) + "\n" for row in reference_rows), encoding="utf8")
    version = "v3" if args.validation_date or args.test_date else "v2"
    metadata = {"schema": f"chengdu-observed-lst-multiscene-{version}", "scene": "multi-date Chengdu Landsat overpasses",
                "features": features, "weather_fields": list(WEATHER_FIELDS) if weather else [],
                "counts": {k: len(v) for k, v in out.items()},
                "counts_by_date": {k: dict(Counter(row["date"] for row in v)) for k, v in out.items()},
                "test_counts": dict(Counter(row["group"] for row in out["test"])),
                "reference_anchors": anchors, "reference_n_range": [ANCHOR_MIN_N, ANCHOR_MAX_N],
                "reference_rows_sha256": digest(reference_path),
                "area_test_max_n": TEST_MAX_N, "buffer_cells": BUFFER,
                "excluded_dates": excluded_dates, "validation_dates": sorted(validation_dates), "test_dates": sorted(test_dates),
                "sources": manifest_scenes, "split_sha256": {k: digest(args.output / f"{k}.jsonl") for k in out}}
    if weather:
        weather_digests = {path.name: digest(path) for path in args.era5}
        metadata["weather_units"] = {k: weather["hourly_units"][k] for k in WEATHER_FIELDS}
        metadata["weather_source"] = {"provider": "Open-Meteo ERA5", "latitude": weather["latitude"],
                                      "longitude": weather["longitude"], "response_sha256": next(iter(weather_digests.values())) if len(weather_digests) == 1 else weather_digests}
    if version == "v2":
        metadata.update(validation_date=VALIDATION_DATE, test_date=TEST_DATE)
    (args.output / "manifest.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf8")
    print(json.dumps({k: metadata[k] for k in ("counts_by_date", "test_counts")}, indent=2))


if __name__ == "__main__":
    main()

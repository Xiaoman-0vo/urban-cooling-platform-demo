"""Measure high-temperature bias and recall on the unseen-date evaluation split."""

import argparse
from collections import defaultdict
import hashlib
import json
import math
from pathlib import Path
from statistics import mean


def hotspot_metrics(rows):
    by_date = defaultdict(list)
    seen = set()
    for row in rows:
        if row.get("group") != "unseen_date":
            continue
        key = (row["date"], row["grid_id"])
        if key in seen:
            raise ValueError(f"Duplicate test grid for {key}")
        seen.add(key)
        if not all(math.isfinite(row[field]) for field in ("observed_lst_c", "predicted_lst_c")):
            raise ValueError(f"Nonfinite test temperature for {key}")
        by_date[row["date"]].append(row)
    if not by_date:
        raise ValueError("No unseen-date predictions")

    daily = {}
    all_errors = []
    all_hits = 0
    for date, samples in sorted(by_date.items()):
        count = (len(samples) + 9) // 10
        observed = sorted(samples, key=lambda row: (-row["observed_lst_c"], row["grid_id"]))[:count]
        predicted = sorted(samples, key=lambda row: (-row["predicted_lst_c"], row["grid_id"]))[:count]
        predicted_ids = {row["grid_id"] for row in predicted}
        hits = sum(row["grid_id"] in predicted_ids for row in observed)
        errors = [row["predicted_lst_c"] - row["observed_lst_c"] for row in observed]
        daily[date] = {"n_grids": len(samples), **summarize(errors, hits)}
        all_errors.extend(errors)
        all_hits += hits
    return {"split": "unseen_date", "daily_top_fraction": 0.10, "ranking_tie_break": "grid_id",
            "pooled": {"n_grids": len(seen), **summarize(all_errors, all_hits)}, "by_date": daily}


def summarize(errors, hits):
    return {"n_hotspots": len(errors), "hotspots_found": hits, "recall": hits / len(errors),
            "bias_c": mean(errors), "mae_c": mean(map(abs, errors))}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("predictions", type=Path, nargs="+")
    args = parser.parse_args()
    reports = []
    for path in args.predictions:
        data = path.read_bytes()
        reports.append({"predictions": path.as_posix(), "sha256": hashlib.sha256(data).hexdigest(),
                        **hotspot_metrics(json.loads(data))})
    print(json.dumps(reports, indent=2, allow_nan=False))

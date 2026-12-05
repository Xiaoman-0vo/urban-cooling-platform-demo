"""V3 同日校准梯度提升树：独立单格推理入口。

无需 UrbanCool 平台，也无需 GPU。只依赖 numpy / scikit-learn / joblib。
模型与冻结数据在加载前逐件核对 SHA-256，核对失败即拒绝推理。
"""

import argparse
import hashlib
import io
import json
import sys
from pathlib import Path
from statistics import median

ROOT = Path(__file__).resolve().parents[1]

MODEL_SHA256 = "9a2c5db870c913f24215aee390864ca2ddaa22002c7428408d6e20e2db375ad2"
MANIFEST_SHA256 = "1ad57cb859bcfa30e9e329d030ed7dbddaad8ed45e62868bbe648b8143a93e54"
MODEL_VERSION = "V3 同日校准梯度提升树"


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def verified_bytes(path, expected, label):
    payload = Path(path).read_bytes()
    actual = hashlib.sha256(payload).hexdigest()
    if actual != expected:
        raise SystemExit(f"{label} 校验失败：期望 {expected}，实际 {actual}（文件 {path}）")
    return payload


def load_artifact(experiment):
    data = experiment / "data-v3"
    manifest_bytes = verified_bytes(data / "manifest.json", MANIFEST_SHA256, "数据清单 manifest.json")
    manifest = json.loads(manifest_bytes)
    model_bytes = verified_bytes(experiment / "tabular-v3" / "model.joblib", MODEL_SHA256, "模型 model.joblib")

    import joblib

    artifact = joblib.load(io.BytesIO(model_bytes))
    if artifact["schema"] != manifest["schema"]:
        raise SystemExit("模型与数据集的 schema 不一致，拒绝推理。")
    if artifact["feature_order"] != manifest["features"]:
        raise SystemExit("模型特征顺序与数据清单不一致，拒绝推理。")
    return manifest, artifact


def reference_rows(experiment, manifest, date):
    data = experiment / "data-v3"
    raw = verified_bytes(data / "reference.jsonl", manifest["reference_rows_sha256"], "同日参考带 reference.jsonl")
    rows = [json.loads(line) for line in raw.splitlines()]
    rows = [row for row in rows if row["date"] == date]
    expected = set(manifest["reference_anchors"][date]["grid_ids"])
    if {row["grid_id"] for row in rows} != expected:
        raise SystemExit("同日参考带网格集合与 manifest 不一致，拒绝推理。")
    return rows


def target_row(experiment, manifest, grid_id, date):
    data = experiment / "data-v3"
    raw = verified_bytes(data / "test.jsonl", manifest["split_sha256"]["test"], "留出集 test.jsonl")
    for line in raw.splitlines():
        row = json.loads(line)
        if row["grid_id"] == grid_id and row["date"] == date and row["group"] == "unseen_date":
            return row
    return None


def available_dates(manifest):
    return sorted(manifest["test_dates"])


def estimate(experiment, grid_id, date):
    manifest, artifact = load_artifact(experiment)
    if date not in manifest["test_dates"]:
        return {"status": "no_data", "grid_id": grid_id, "date": date,
                "reason": "该日期不在 V3 三个留出测试日期内", "test_dates": available_dates(manifest)}
    target = target_row(experiment, manifest, grid_id, date)
    if target is None:
        return {"status": "no_data", "grid_id": grid_id, "date": date,
                "reason": "该网格在该日期没有通过质量校验的留出样本"}

    reference = reference_rows(experiment, manifest, date)
    sys.path.insert(0, str(experiment))
    from fit_tabular_v2 import predict_grid

    features = {key: target[key] for key in ("grid_id", "date", "center", "neighbor_mean")}
    value = predict_grid(artifact, features, reference)
    anchor = round(median(item["lst_c"] for item in reference), 3)
    scene = manifest["sources"][target["scene_id"]]
    return {
        "status": "estimated",
        "grid_id": grid_id,
        "date": date,
        "scene_id": target["scene_id"],
        "observed_utc": scene["observed_utc"],
        "estimated_lst_c": round(value, 3),
        "observed_lst_c": target["lst_c"],
        "estimated_minus_observed_c": round(value - target["lst_c"], 3),
        "same_day_reference_median_c": anchor,
        "reference_grid_count": len(reference),
        "model_version": MODEL_VERSION,
        "model_sha256": MODEL_SHA256,
        "dataset_sha256": MANIFEST_SHA256,
    }


def main():
    parser = argparse.ArgumentParser(description="V3 地表温度独立推理（CPU）")
    parser.add_argument("--grid", help="网格编号，例如 E4105_N33911")
    parser.add_argument("--date", help="日期，例如 2022-09-28")
    parser.add_argument("--experiment", type=Path, default=ROOT, help="实验目录（默认本包根目录）")
    parser.add_argument("--list", action="store_true", help="列出可查询的日期与示例网格")
    args = parser.parse_args()

    experiment = args.experiment.resolve()
    manifest, _ = load_artifact(experiment)
    if args.list:
        data = experiment / "data-v3"
        raw = verified_bytes(data / "test.jsonl", manifest["split_sha256"]["test"], "留出集 test.jsonl")
        rows = [json.loads(line) for line in raw.splitlines() if json.loads(line)["group"] == "unseen_date"]
        summary = {}
        for row in rows:
            summary.setdefault(row["date"], []).append(row["grid_id"])
        print(json.dumps({"test_dates": {date: {"rows": len(grids), "sample_grids": sorted(grids)[:3]}
                                         for date, grids in sorted(summary.items())}},
                         ensure_ascii=False, indent=2))
        return

    if not args.grid or not args.date:
        parser.error("请同时提供 --grid 与 --date；或使用 --list 查看可查询范围")
    result = estimate(experiment, args.grid.strip().upper(), args.date.strip())
    print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
    if result["status"] != "estimated":
        sys.exit(3)


if __name__ == "__main__":
    main()

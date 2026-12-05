"""校验独立运行包的完整性，并复现文档中的实测指标。

默认（quick）核对全部文件哈希、模型/数据一致性，并复算一个样例网格。
加 --full 时回放全部 6,955 条未见日期留出记录，逐个日期核对 MAE。
"""

import argparse
import hashlib
import json
import platform
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))

import estimate as v3  # noqa: E402

EXPECTED = {
    "sample": {"grid_id": "E4105_N33911", "date": "2022-09-28", "estimated_lst_c": 32.039,
               "observed_lst_c": 33.92},
    "by_date_mae_c": {"2022-05-30": 1.115, "2022-08-10": 1.137, "2022-09-28": 0.932},
    "by_date_rows": {"2022-05-30": 1647, "2022-08-10": 1807, "2022-09-28": 3501},
    "pooled_mae_c": 1.029,
}
MAE_TOLERANCE = 0.002


def read_checksums(path):
    entries = []
    for line in path.read_text(encoding="utf8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(None, 1)
        if len(parts) != 2:
            raise ValueError(f"无法解析校验行：{line!r}")
        entries.append((parts[0].lower(), parts[1].strip()))
    if not entries:
        raise ValueError("CHECKSUMS.sha256 为空")
    return entries


def check_checksums():
    entries = read_checksums(ROOT / "CHECKSUMS.sha256")
    checked = []
    for expected, relative in entries:
        path = ROOT / relative
        if not path.is_file():
            raise SystemExit(f"缺少文件：{relative}")
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
        if actual != expected:
            raise SystemExit(f"哈希不一致：{relative}\n  期望 {expected}\n  实际 {actual}")
        checked.append(relative)
    return checked


def check_contract(experiment):
    manifest, artifact = v3.load_artifact(experiment)
    if artifact.get("with_weather"):
        raise SystemExit("模型意外要求气象输入，与 V3 冻结输入合同不符。")
    if manifest["schema"] != "chengdu-observed-lst-multiscene-v3":
        raise SystemExit(f"数据集 schema 不符：{manifest['schema']}")
    if sorted(manifest["test_dates"]) != sorted(EXPECTED["by_date_mae_c"]):
        raise SystemExit("测试日期与文档不一致")
    return manifest, artifact


def check_sample(experiment):
    result = v3.estimate(experiment, EXPECTED["sample"]["grid_id"], EXPECTED["sample"]["date"])
    if result.get("status") != "estimated":
        raise SystemExit(f"样例网格不可用：{result}")
    for key in ("estimated_lst_c", "observed_lst_c"):
        if abs(result[key] - EXPECTED["sample"][key]) > 0.001:
            raise SystemExit(f"样例 {key} 不符：{result[key]} != {EXPECTED['sample'][key]}")
    return result


def replay(experiment, manifest, artifact):
    data = experiment / "data-v3"
    raw_test = v3.verified_bytes(data / "test.jsonl", manifest["split_sha256"]["test"], "留出集 test.jsonl")
    raw_reference = v3.verified_bytes(data / "reference.jsonl", manifest["reference_rows_sha256"], "参考带 reference.jsonl")
    reference = {}
    for line in raw_reference.splitlines():
        row = json.loads(line)
        reference.setdefault(row["date"], []).append(row)
    rows = [json.loads(line) for line in raw_test.splitlines()]
    rows = [row for row in rows if row["group"] == "unseen_date"]

    sys.path.insert(0, str(experiment))
    from fit_tabular_v2 import predict_grid

    started = time.time()
    per_date = {}
    for index, row in enumerate(rows, 1):
        features = {key: row[key] for key in ("grid_id", "date", "center", "neighbor_mean")}
        predicted = predict_grid(artifact, features, reference[row["date"]])
        per_date.setdefault(row["date"], []).append(abs(predicted - row["lst_c"]))
        if index % 1000 == 0:
            print(f"  回放 {index}/{len(rows)} …", file=sys.stderr)
    seconds = round(time.time() - started, 1)

    report = {"rows": len(rows), "seconds": seconds, "by_date": {}}
    all_errors = []
    for date, errors in sorted(per_date.items()):
        mae = sum(errors) / len(errors)
        expected = EXPECTED["by_date_mae_c"][date]
        if abs(mae - expected) > MAE_TOLERANCE:
            raise SystemExit(f"{date} 回放 MAE 不符：{mae:.4f} != {expected}")
        if len(errors) != EXPECTED["by_date_rows"][date]:
            raise SystemExit(f"{date} 记录数不符：{len(errors)}")
        all_errors.extend(errors)
        report["by_date"][date] = {"rows": len(errors), "mae_c": round(mae, 4), "expected_mae_c": expected}
    pooled = sum(all_errors) / len(all_errors)
    if abs(pooled - EXPECTED["pooled_mae_c"]) > MAE_TOLERANCE:
        raise SystemExit(f"合并 MAE 不符：{pooled:.4f} != {EXPECTED['pooled_mae_c']}")
    report["pooled_mae_c"] = round(pooled, 4)
    report["expected_pooled_mae_c"] = EXPECTED["pooled_mae_c"]
    return report


def main():
    parser = argparse.ArgumentParser(description="校验 UrbanCool V3 独立运行包")
    parser.add_argument("--full", action="store_true", help="回放全部 6,955 条留出记录（较慢）")
    parser.add_argument("--experiment", type=Path, default=ROOT)
    parser.add_argument("--json", action="store_true", help="只输出 JSON 结果")
    args = parser.parse_args()
    experiment = args.experiment.resolve()

    checked = check_checksums()
    manifest, artifact = check_contract(experiment)
    sample = check_sample(experiment)
    result = {
        "ok": True,
        "mode": "full" if args.full else "quick",
        "checked_files": len(checked),
        "sample": sample,
        "environment": {"python": platform.python_version(), "platform": platform.platform()},
    }
    try:
        import sklearn

        result["environment"]["scikit-learn"] = sklearn.__version__
    except Exception:
        pass
    if args.full:
        result["replay"] = replay(experiment, manifest, artifact)

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
    else:
        print(f"[OK] 已校验 {len(checked)} 个文件的 SHA-256")
        print(f"[OK] 模型 schema、特征顺序与数据清单一致（{manifest['schema']}）")
        print(f"[OK] 样例 {sample['grid_id']} {sample['date']}：估计 {sample['estimated_lst_c']}℃，"
              f"观测 {sample['observed_lst_c']}℃")
        if args.full:
            for date, item in result["replay"]["by_date"].items():
                print(f"[OK] {date}：{item['rows']} 条，MAE {item['mae_c']}℃（文档 {item['expected_mae_c']}℃）")
            print(f"[OK] 合并 MAE {result['replay']['pooled_mae_c']}℃（文档 {result['replay']['expected_pooled_mae_c']}℃）")
        else:
            print("[提示] 加 --full 可回放全部留出记录并核对三个日期的 MAE。")


if __name__ == "__main__":
    main()

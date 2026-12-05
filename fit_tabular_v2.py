"""Select a compact land-surface-temperature regressor without inspecting the tests."""

import argparse
from collections import defaultdict
import hashlib
import json
from pathlib import Path
from statistics import median

import joblib
import numpy as np
import sklearn
from sklearn.base import clone
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.impute import SimpleImputer
from sklearn.linear_model import Ridge
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from hotspot_metrics import hotspot_metrics
from prepare_multiscene import ANCHOR_MAX_N, ANCHOR_MIN_N


def matrix(rows, with_weather):
    values = [row["center"] + row["neighbor_mean"] + (row["weather"] if with_weather else []) for row in rows]
    return np.asarray(values, dtype=float)


def measure(y, predicted):
    error = predicted - y
    return {"n": len(y), "mae_c": float(np.abs(error).mean()), "rmse_c": float(np.sqrt(np.mean(error ** 2))),
            "bias_c": float(error.mean()), "r2": float(1 - np.sum(error ** 2) / np.sum((y - y.mean()) ** 2))}


def mean_date_mae(y, predicted, dates):
    return float(np.mean([np.abs(predicted[dates == date] - y[dates == date]).mean() for date in sorted(set(dates))]))


def calibration_values(model, preprocess, reference, target, use_weather, penalty):
    if penalty == "none":
        return 0
    observed = np.asarray([row["lst_c"] - row["anchor_lst_c"] for row in reference])
    x = matrix(reference, use_weather)
    residual = observed - model.predict(x)
    if penalty == "intercept":
        return float(np.median(residual))
    adjustment = Ridge(alpha=len(reference) * int(penalty)).fit(preprocess.transform(x), residual)
    return adjustment.predict(preprocess.transform(target))


def predict_grid(artifact, row, reference):
    """Predict one grid given same-date reference observations from the reserved area."""
    ids = {item["grid_id"] for item in reference}
    if len(ids) != len(reference) or len(ids) < 30 or row["grid_id"] in ids:
        raise ValueError("Provide at least 30 distinct reference grids, excluding the target")
    if any(item["date"] != row["date"] for item in reference):
        raise ValueError("All reference observations must match the target date")
    if any(not ANCHOR_MIN_N <= item["n_cell"] <= ANCHOR_MAX_N for item in reference):
        raise ValueError("Reference observations must come from the reserved band")
    anchor = round(median(item["lst_c"] for item in reference), 3)
    reference = [dict(item, anchor_lst_c=anchor) for item in reference]
    with_weather = artifact["with_weather"]
    x = matrix([row], with_weather)
    model = artifact["model"]
    correction = calibration_values(model, artifact["calibration_preprocess"], reference, x,
                                    with_weather, artifact["calibration"])
    return float((model.predict(x) + correction + anchor)[0])


def fit(data, output, use_calibration):
    metadata = json.loads((data / "manifest.json").read_text(encoding="utf8"))

    def load(split):
        raw = (data / f"{split}.jsonl").read_bytes()
        if hashlib.sha256(raw).hexdigest() != metadata["split_sha256"][split]:
            raise ValueError(f"Dataset hash mismatch: {split}")
        return [json.loads(line) for line in raw.splitlines()]

    train, validation = load("train"), load("validation")
    y_train = np.asarray([row["lst_c"] - row["anchor_lst_c"] for row in train])
    y_val = np.asarray([row["lst_c"] - row["anchor_lst_c"] for row in validation])
    dates = np.asarray([row["date"] for row in train])
    validation_dates = np.asarray([row["date"] for row in validation])
    ridge = make_pipeline(SimpleImputer(strategy="median", add_indicator=True), StandardScaler(), Ridge(alpha=10))
    tree = HistGradientBoostingRegressor(loss="absolute_error", learning_rate=.07, max_iter=140, max_leaf_nodes=15,
                                         min_samples_leaf=30, l2_regularization=1, random_state=24017)
    weather_options = (False, True) if metadata["weather_fields"] else (False,)
    variants = {f"{name}_{'weather' if use_weather else 'land'}": (model, use_weather)
                for name, model in (("ridge", ridge), ("boosted_tree", tree)) for use_weather in weather_options}
    selection = {}
    for name, (model, use_weather) in variants.items():
        x, val = matrix(train, use_weather), matrix(validation, use_weather)
        by_date = {}
        for date in sorted(set(dates)):
            held = dates == date
            fold = clone(model).fit(x[~held], y_train[~held])
            by_date[date] = measure(y_train[held], fold.predict(x[held]))["mae_c"]
        fitted = clone(model).fit(x, y_train)
        val_mae = mean_date_mae(y_val, fitted.predict(val), validation_dates)
        score = (sum(by_date.values()) / len(by_date) + val_mae) / 2
        selection[name] = {"hold_one_training_date_out_mae": by_date, "validation_mae_c": val_mae, "score": score}

    winner = min(selection, key=lambda k: selection[k]["score"])
    prototype, use_weather = variants[winner]
    x_train, x_val = matrix(train, use_weather), matrix(validation, use_weather)
    model = clone(prototype).fit(x_train, y_train)
    preprocess = make_pipeline(SimpleImputer(strategy="median"), StandardScaler()).fit(x_train)
    reference_by_date = defaultdict(list)
    calibration_selection = {}
    penalty = "none"
    if use_calibration:
        reference_raw = (data / "reference.jsonl").read_bytes()
        if hashlib.sha256(reference_raw).hexdigest() != metadata["reference_rows_sha256"]:
            raise ValueError("Reference observations do not match the manifest")
        for line in reference_raw.splitlines():
            row = json.loads(line)
            reference_by_date[row["date"]].append(row)
        candidates = ("none", "intercept", "1", "4", "16")
        fold_errors = {k: [] for k in candidates}
        for date in sorted(set(dates)):
            held = dates == date
            fold = clone(prototype).fit(x_train[~held], y_train[~held])
            fold_preprocess = clone(preprocess).fit(x_train[~held])
            target = x_train[held]
            predicted = fold.predict(target)
            for k in candidates:
                adjustment = calibration_values(fold, fold_preprocess, reference_by_date[date], target, use_weather, k)
                fold_errors[k].append(measure(y_train[held], predicted + adjustment)["mae_c"])
        for k in candidates:
            predicted = model.predict(x_val)
            for date in sorted(set(validation_dates)):
                held = validation_dates == date
                predicted[held] += calibration_values(model, preprocess, reference_by_date[date], x_val[held], use_weather, k)
            val_mae = mean_date_mae(y_val, predicted, validation_dates)
            date_mae = float(np.mean(fold_errors[k]))
            calibration_selection[k] = {"validation_mae_c": val_mae, "date_cv_mae_c": date_mae, "score": (date_mae + val_mae) / 2}
        penalty = min(calibration_selection, key=lambda k: calibration_selection[k]["score"])

    test = load("test")
    targets = np.asarray([row["lst_c"] for row in test])
    anchors = np.asarray([row["anchor_lst_c"] for row in test])
    x_test = matrix(test, use_weather)
    values = model.predict(x_test) + anchors
    test_dates = np.asarray([row["date"] for row in test])
    if penalty != "none":
        for date in sorted(set(test_dates)):
            mask = test_dates == date
            values[mask] += calibration_values(model, preprocess, reference_by_date[date], x_test[mask], use_weather, penalty)
    weather_only = None
    if metadata["weather_fields"]:
        weather_only = np.asarray([row["weather"][0] for row in test]) + np.mean([row["lst_c"] - row["weather"][0] for row in train])
    groups = np.asarray([row["group"] for row in test])
    metrics = {"selected": winner, "validation": selection, "dataset": metadata["schema"],
               "calibration": penalty, "calibration_validation": calibration_selection,
               "sklearn_version": sklearn.__version__, "test": {}}
    metrics["test_dates"] = {}
    for group in sorted(set(groups)):
        mask = groups == group
        metrics["test"][group] = {"model": measure(targets[mask], values[mask]),
                                  "reference_median": measure(targets[mask], anchors[mask])}
        if weather_only is not None:
            metrics["test"][group]["air_plus_train_mean"] = measure(targets[mask], weather_only[mask])
        metrics["test"][group]["mean_date_mae_c"] = mean_date_mae(targets[mask], values[mask], test_dates[mask])
        if group == "unseen_date":
            for date in sorted(set(test_dates[mask])):
                held = mask & (test_dates == date)
                metrics["test_dates"][date] = {"model": measure(targets[held], values[held]),
                                               "reference_median": measure(targets[held], anchors[held])}
    output.mkdir(parents=True, exist_ok=False)
    joblib.dump({"model": model, "with_weather": use_weather, "feature_order": metadata["features"],
                 "calibration": penalty, "calibration_preprocess": preprocess,
                 "weather_fields": metadata["weather_fields"], "schema": metadata["schema"]}, output / "model.joblib")
    results = [{"date": row["date"], "grid_id": row["grid_id"], "group": row["group"], "observed_lst_c": row["lst_c"],
                "predicted_lst_c": round(float(value), 3)} for row, value in zip(test, values)]
    if "unseen_date" in groups:
        metrics["hotspots"] = hotspot_metrics(results)
    (output / "metrics.json").write_text(json.dumps(metrics, indent=2) + "\n", encoding="utf8")
    (output / "test_predictions.json").write_text(json.dumps(results, indent=2) + "\n", encoding="utf8")
    print(json.dumps({"selected": winner, "test": metrics["test"]}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--calibrate", action="store_true", help="Select a same-day reference correction on the validation dates")
    args = parser.parse_args()
    fit(args.data, args.output, args.calibrate)

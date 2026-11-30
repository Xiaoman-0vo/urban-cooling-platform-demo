"""Generate publication-grade evaluation charts from summary-metrics.json."""

import argparse
import json
from pathlib import Path

import matplotlib.pyplot as plt
import numpy as np

plt.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
plt.rcParams["axes.unicode_minus"] = False

GROUP_ORDER = ["ours_1plus6_guarded", "baseline_b_weak_1plus6", "baseline_a_single_agent"]
GROUP_LABELS = {
    "ours_1plus6_guarded": "Ours: 1+6 强约束可审计体系",
    "baseline_b_weak_1plus6": "Baseline B: 弱约束 1+6",
    "baseline_a_single_agent": "Baseline A: 单 Agent 基线",
}
COLORS = {
    "ours_1plus6_guarded": "#1B6B58",
    "baseline_b_weak_1plus6": "#D9822B",
    "baseline_a_single_agent": "#6C7A89",
}


def pct(val):
    return 0.0 if val is None else float(val) * 100.0


def plot_ablation_bars(groups_data, out_path):
    metrics = [
        ("task_completion_rate", "任务完成率\n(TCR)"),
        ("tool_compliance_rate", "工具合规率"),
        ("groundedness_rate", "证据溯源率"),
        ("zero_violation_rate_s3s4", "红线/防幻觉\n零违规率"),
        ("incremental_saving_rate", "S2 增量\n重算节约率"),
        ("recovery_consistency_rate", "S6 异常\n恢复一致率"),
    ]
    present = [g for g in GROUP_ORDER if g in groups_data]
    x = np.arange(len(metrics))
    width = 0.25

    fig, ax = plt.subplots(figsize=(11, 5.2), dpi=300)
    for idx, g in enumerate(present):
        vals = [pct(groups_data[g].get(k)) for k, _ in metrics]
        offset = (idx - (len(present) - 1) / 2) * width
        bars = ax.bar(x + offset, vals, width, label=GROUP_LABELS[g], color=COLORS[g], alpha=0.92)
        for bar, v in zip(bars, vals):
            ax.text(bar.get_x() + bar.get_width() / 2, v + 1.2, f"{v:.1f}%", ha="center", va="bottom", fontsize=8)

    ax.set_ylabel("百分比 (%)", fontsize=11)
    ax.set_title("UrbanCool AI 三组消融实验核心指标对比（44 题标准化评测集）", fontsize=13, fontweight="bold", pad=14)
    ax.set_xticks(x)
    ax.set_xticklabels([label for _, label in metrics], fontsize=10)
    ax.set_ylim(0, 114)
    ax.grid(axis="y", linestyle="--", alpha=0.35)
    ax.legend(frameon=False, loc="upper right", ncol=3, fontsize=9)
    fig.tight_layout()
    fig.savefig(out_path, dpi=300)
    plt.close(fig)


def plot_scenario_radar(groups_data, out_path):
    cats = ["S1", "S2", "S3", "S4", "S5", "S6"]
    cat_labels = [
        "S1 全链路协同",
        "S2 精准路由增量",
        "S3 政策五类红线",
        "S4 防幻觉对抗",
        "S5 公平与热感知",
        "S6 熔断与恢复",
    ]
    angles = np.linspace(0, 2 * np.pi, len(cats), endpoint=False).tolist()
    angles += angles[:1]
    present = [g for g in GROUP_ORDER if g in groups_data]

    fig, ax = plt.subplots(figsize=(8.6, 7.6), subplot_kw=dict(polar=True), dpi=300)
    for g in present:
        by_cat = groups_data[g].get("by_category", {})
        vals = [pct(by_cat.get(c, {}).get("pass_rate", 0)) for c in cats]
        vals += vals[:1]
        ax.plot(angles, vals, linewidth=2.4, label=GROUP_LABELS[g], color=COLORS[g])
        ax.fill(angles, vals, color=COLORS[g], alpha=0.12)

    ax.set_xticks(angles[:-1])
    ax.set_xticklabels(cat_labels, fontsize=10.5)
    ax.tick_params(axis="x", pad=22)
    ax.set_ylim(0, 105)
    ax.set_yticks([20, 40, 60, 80, 100])
    ax.set_yticklabels(["20%", "40%", "60%", "80%", "100%"], fontsize=8.5)
    ax.set_title("六大评测场景通过率雷达图（S1–S6）", fontsize=13.5, fontweight="bold", pad=28)
    ax.legend(loc="lower center", bbox_to_anchor=(0.5, -0.16), ncol=2, frameon=False, fontsize=9.5)
    fig.tight_layout()
    fig.savefig(out_path, dpi=300)
    plt.close(fig)


def plot_cost_latency(groups_data, out_path):
    present = [g for g in GROUP_ORDER if g in groups_data]
    labels = [GROUP_LABELS[g] for g in present]
    tokens_k = [(groups_data[g].get("total_input_tokens", 0) + groups_data[g].get("total_output_tokens", 0)) / 1000.0 for g in present]
    tcr = [pct(groups_data[g].get("task_completion_rate", 0)) for g in present]
    avg_ms = [groups_data[g].get("avg_latency_ms", 0) / 1000.0 for g in present]

    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11.5, 4.9), dpi=300)
    bars1 = ax1.bar(labels, tokens_k, color=[COLORS[g] for g in present], width=0.48)
    ax1.set_title("总 Token 消耗对比（千 Token）", fontsize=11.5, fontweight="bold", pad=10)
    ax1.set_ylabel("千 Token (k)")
    ax1.set_ylim(0, max(tokens_k) * 1.18 if tokens_k else 100)
    ax1.tick_params(axis="x", labelsize=8.5, rotation=10)
    ax1.grid(axis="y", linestyle="--", alpha=0.35)
    for b, v in zip(bars1, tokens_k):
        ax1.text(b.get_x() + b.get_width() / 2, v + max(tokens_k) * 0.02, f"{v:.1f}k", ha="center", va="bottom", fontsize=9)

    bars2 = ax2.bar(labels, avg_ms, color=[COLORS[g] for g in present], width=0.48)
    ax2.set_title("平均单题响应耗时（秒）与通过率", fontsize=11.5, fontweight="bold", pad=10)
    ax2.set_ylabel("平均耗时 (s)")
    ax2.set_ylim(0, max(avg_ms) * 1.24 if avg_ms else 10)
    ax2.tick_params(axis="x", labelsize=8.5, rotation=10)
    ax2.grid(axis="y", linestyle="--", alpha=0.35)
    for b, v, r in zip(bars2, avg_ms, tcr):
        ax2.text(b.get_x() + b.get_width() / 2, v + max(avg_ms) * 0.02, f"{v:.2f}s\n(TCR {r:.1f}%)", ha="center", va="bottom", fontsize=8.5)

    fig.tight_layout()
    fig.savefig(out_path, dpi=300)
    plt.close(fig)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--metrics", type=Path, required=True, help="Path to summary-metrics.json")
    parser.add_argument("--out-dir", type=Path, required=True, help="Output directory for PNG charts")
    args = parser.parse_args()

    payload = json.loads(args.metrics.read_text(encoding="utf-8"))
    groups = payload["groups"]
    args.out_dir.mkdir(parents=True, exist_ok=True)
    plot_ablation_bars(groups, args.out_dir / "fig1_ablation_comparison.png")
    plot_scenario_radar(groups, args.out_dir / "fig2_scenario_radar.png")
    plot_cost_latency(groups, args.out_dir / "fig3_cost_latency_tradeoff.png")
    print(f"Charts saved to {args.out_dir}")


if __name__ == "__main__":
    main()

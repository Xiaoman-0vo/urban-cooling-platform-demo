# UrbanCool V3 地表温度独立运行包

成都 100 米网格历史地表温度模型（V3 同日校准梯度提升树）的**冻结权重、留出数据与推理工具**。只依赖 Python 与三个常用科学计算库，CPU 即可运行，不需要 UrbanCool 平台、GPU、外网或任何 API Key。

> 适用范围：包内已登记网格在 3 个留出日期的**历史地表温度估计**。它不提供实时温度、天气预报、改造方案降温量，也不能外推到包外网格。

## 1. 包里有什么

| 文件 | 大小 | 说明 |
| --- | ---: | --- |
| `tabular-v3/model.joblib` | 280 KB | V3 冻结模型（`HistGradientBoostingRegressor` + 同日参考带校准） |
| `tabular-v3/metrics.json` | 4 KB | 训练/验证/测试指标、校准选型与逐日期结果 |
| `tabular-v3/ridge_metrics.json` | 1 KB | 岭回归对照指标 |
| `data-v3/manifest.json` | 392 KB | 数据合同、划分哈希、来源与参考带清单 |
| `data-v3/test.jsonl` | 4.65 MB | 留出记录；可查询范围是其中 `group=unseen_date` 的 6,955 条 |
| `data-v3/reference.jsonl` | 4.78 MB | 同日参考带观测；每次推理必须提供同日期参考格 |
| `fit_tabular_v2.py` | 10 KB | `predict_grid()` 推理实现，也是工作台调用的入口 |
| `hotspot_metrics.py` | 2 KB | 热点召回率计算（推理不依赖，保留以便复核） |
| `prepare_multiscene.py` | 9 KB | 仅提供参考带网格范围常量，推理不读取原始影像 |
| `tools/estimate.py` | — | 独立命令行推理，带哈希门控 |
| `tools/verify.py` | — | 包完整性与实测指标校验 |
| `CHECKSUMS.sha256` | — | 全部随包文件的 SHA-256 |
| `.gitattributes` | — | 强制 LF 换行，保证各平台哈希一致 |
| `docs/MODEL_CARD.md` | — | 模型、指标与边界说明 |
| `docs/VERIFICATION.json` | — | 本机实测记录（机器可读） |

`.env.example`、`.gitignore` 仅作部署模板与防误提交，不含任何凭据。

## 2. 快速开始

### 2.1 获取代码

```bash
git clone -b release/v3-standalone-20261205 --depth 1 \
  https://github.com/Xiaoman-0vo/urban-cooling-platform-demo.git urbancool-v3
cd urbancool-v3
```

GitHub HTTPS 连不上时改用 SSH：

```bash
git clone -b release/v3-standalone-20261205 --depth 1 \
  git@github.com:Xiaoman-0vo/urban-cooling-platform-demo.git urbancool-v3
```

也可以在仓库页面把分支切到 `release/v3-standalone-20261205`，再用 **Code → Download ZIP**。

### 2.2 安装 Python 依赖

实测环境是 **Python 3.10.11**。建议使用虚拟环境，避免影响本机其他项目。

Windows（PowerShell 或 CMD）：

```bat
py -3.10 -m venv .venv
.venv\Scripts\activate
python -m pip install -U pip
pip install -r requirements.txt
```

macOS / Linux：

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -U pip
pip install -r requirements.txt
```

`requirements.txt` 固定了实测版本：`numpy==2.2.6`、`scikit-learn==1.7.2`、`joblib==1.5.2`。模型由 scikit-learn 1.7.2 序列化，换大版本可能出现反序列化告警，**不建议**随意升级。

### 2.3 先校验，再推理

```bash
python tools/verify.py
```

期望输出包含：

```text
[OK] 已校验 N 个文件的 SHA-256
[OK] 模型 schema、特征顺序与数据清单一致（chengdu-observed-lst-multiscene-v3）
[OK] 样例 E4105_N33911 2022-09-28：估计 32.039℃，观测 33.92℃
```

完整回放 6,955 条留出记录并核对三个日期的 MAE（约 3 分钟）：

```bash
python tools/verify.py --full
```

### 2.4 查询某个网格

先看可查询范围：

```bash
python tools/estimate.py --list
```

再查样例：

```bash
python tools/estimate.py --grid E4105_N33911 --date 2022-09-28
```

输出（节选）：

```json
{
  "status": "estimated",
  "grid_id": "E4105_N33911",
  "date": "2022-09-28",
  "estimated_lst_c": 32.039,
  "observed_lst_c": 33.92,
  "same_day_reference_median_c": 34.021,
  "reference_grid_count": 1558
}
```

`estimated_lst_c` 是模型估计，`observed_lst_c` 是同日 Landsat 观测，两者都保留，便于判断偏差。**不要把估计值当作实测值。**

## 3. 接入 UrbanCool 工作台（可选）

工作台通过两个环境变量调用本包，不需要改工作台代码。

1. 把本包放到工作台目录同级，并命名为 `finetune-temperature-deepseek`（工作台启动器会自动发现）；或放在任意位置，用绝对路径显式配置。
2. 在工作台的 `.env.local` 中写入（**不要提交这个文件**）：

   ```dotenv
   URBANCOOL_LST_ROOT=D:\path\to\urbancool-v3
   URBANCOOL_LST_PYTHON=D:\path\to\urbancool-v3\.venv\Scripts\python.exe
   ```

   macOS / Linux 示例：

   ```dotenv
   URBANCOOL_LST_ROOT=/Users/you/urbancool-v3
   URBANCOOL_LST_PYTHON=/Users/you/urbancool-v3/.venv/bin/python
   ```

3. 重启工作台（`npm start` 或双击「启动工作台.cmd」）。控制台出现「本地 V3 温度模型已就绪」即接通。
4. 在 AI 规划助手里问：`估计 E4105_N33911 在 2022-09-28 的历史地表温度`。

注意：

- `URBANCOOL_LST_PYTHON` 必须指向**装好依赖的那个** Python，不要只写 `python` 碰运气。
- Windows 路径建议用绝对路径；路径中带空格时不要加引号（变量值本身不需要引号）。
- 工作台只读调用本包，不会改写权重或数据。

## 4. 校验结果与实测指标

本包在 2026-12-05 于 Windows 11 + Python 3.10.11 + scikit-learn 1.7.2 上完成全量回放：

| 项目 | 结果 | 文档值 |
| --- | ---: | ---: |
| 样例 E4105_N33911 / 2022-09-28 | 32.039℃ | 32.039℃ |
| 同日 Landsat 观测 | 33.920℃ | 33.920℃ |
| 2022-05-30，1,647 条 MAE | 1.115℃ | 1.115℃ |
| 2022-08-10，1,807 条 MAE | 1.137℃ | 1.137℃ |
| 2022-09-28，3,501 条 MAE | 0.932℃ | 0.932℃ |
| 6,955 条合并 MAE | 1.029℃ | 1.029℃ |

同口径下，岭回归合并 MAE 为 1.224℃，直接使用同日参考带中位数为 1.481℃；V3 的热点召回率为 41.6%（697 个观测热点找回 290 个）。这些数字只说明**有同日参考观测时的历史温度估计精度**，不是改造降温效果。

## 5. 安全边界：什么留在本机

本包**不包含**以下内容，也已在 `.gitignore` 中排除：

- `DEEPSEEK_API_KEY`、`QWEN_API_KEY`、MaaS API Key 等任何密钥；
- 账户库（`.runtime/accounts/workspace.sqlite`）与数据库加密文件 `.key`；
- `.env`、`.env.local`、本机模型端点、代理、绝对路径配置；
- 工作台源码、`node_modules`、研究原始影像与服务器训练环境。

`data-v3/manifest.json` 里的 `..\.tmp-work\...` 等相对路径是**来源追溯记录**，不是启动依赖；不要为了“看起来干净”去改它，改了会导致平台哈希门控失败。

同学的 `.env.local`、账户库和 API Key 各自留在各自机器上，不通过本仓库传递。

## 6. 边界与已知限制

- **只能查包内已有的网格和日期。** 范围是 `data-v3/test.jsonl` 中 `group=unseen_date` 的 6,955 条记录，覆盖 2022-05-30、2022-08-10、2022-09-28 三天；其他网格/日期返回 `no_data`。
- **必须使用同日参考带。** 参考格来自留出片区以外的独立条带，推理时按日期从 `reference.jsonl` 取；不能用其他日期代替。
- **不是实时或预报。** 输入是 2020 年土地覆盖特征与同日 Landsat 地表温度，输出是对历史时刻的估计。
- **不计算改造降温。** A/B 方案温差需要另行定义覆盖变化与验证；不要用本包的估计差值宣称实际降温。
- **单条推理约 25 ms**（CPU，含 1,500 余个参考格的校准），内存占用小于 1 GB。

## 7. 复现训练（不随包提供）

训练需要 CUDA、PyTorch、Transformers、PEFT 与 DeepSeek-R1-Distill-Qwen-1.5B 底座，不在本包内。完整的训练、数据构建与 V2/V3 实验记录见原实验目录的 `README.md`；本包只保留推理所需的 7 件冻结文件，未修改权重或数据。

## 8. 来源

- 土地覆盖：UBGG（Zenodo 8352777）
- 地表温度：Landsat Collection 2 Surface Temperature（USGS）
- 建筑高度：CNBH 2020
- 参考带与质量筛选口径：`data-v3/manifest.json`

## 9. 常见问题

| 现象 | 处理 |
| --- | --- |
| `哈希不一致` / `校验失败` | 文件下载不完整或被改动；重新 clone 或重新下载，不要手工修改 `manifest.json` |
| `no_data` | 网格或日期不在留出集；用 `--list` 查看可用范围 |
| `ModuleNotFoundError: sklearn` | 当前 Python 不是装依赖的那个；重新激活 `.venv` 或用 `URBANCOOL_LST_PYTHON` 指向正确解释器 |
| `joblib` 反序列化告警 | 安装 `scikit-learn==1.7.2`，不要用更新的 1.8+ |
| Windows 控制台中文乱码 | `chcp 65001`，或改用 PowerShell 7 / Windows Terminal |
| 推理很慢 | 正常现象：单条约 25 ms，`--full` 约 3 分钟；不要用 `--full` 做日常查询 |

## 10. 版本

- 分支：`release/v3-standalone-20261205`
- 冻结日期：2026-12-05
- 模型 SHA-256：`9a2c5db870c913f24215aee390864ca2ddaa22002c7428408d6e20e2db375ad2`
- 数据清单 SHA-256：`1ad57cb859bcfa30e9e329d030ed7dbddaad8ed45e62868bbe648b8143a93e54`

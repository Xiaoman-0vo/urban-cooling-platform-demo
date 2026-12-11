# 研究区地表温度观测（2022-09-28）

首页研究区的温度色块来自 V3 运行包（`release/v3-standalone-20261205`，提交 `658da54`）里 2022-09-28 的 Landsat 观测行：同日检验行 3,501 个，加同日参考带 1,558 个，共 5,059 个 100 米网格。景次为 Landsat 9 `LC09_L2SP_129039_20220928_02_T1`，UTC 03:33:44 过境，即北京时间 11:33。V3 的质量条件是：地表温度不确定度不超过 4 K，离云 1 km 以上，每格有效热像元不少于 80%。

`observed_lst_v3_20220928.json` 由 `scripts/prepare-observed-lst.mjs` 生成。脚本先用 V3 包的 `CHECKSUMS.sha256` 和脚本里固定的哈希核对三个源文件，再确认 `macro_nodes.geojson` 与 V3 记录的网格文件哈希一致，然后逐行复制四个值：`lst_c`、`valid_thermal_fraction`、不透水面比例（`center[1]`，UBGG 类 1）、树木/灌木比例（`center[2]`，UBGG 类 2）。文件里没有模型输出，没有插值，也没有补值。文件哈希写在 `src/observed-lst.js`，页面载入时核对，不一致就不显示温度。

研究区 5,871 个完整网格中有 812 个没有当天数据：

- 699 个位于 V3 为检验模型留出的三条缓冲带上（北向编号 33901–33903、33925–33927、33947–33949）。V3 包的所有日期都没有这些行，并不是卫星没有拍到。
- 另 113 个当天在包里没有记录，包里没有写明原因。

这些网格在地图上保持灰色空白。

## 使用边界

- 这是地面和屋顶的表面温度，不是气温，也不是人体热舒适。
- 只有一景早秋上午的观测。其他日期、季节和时刻的分布会不同。
- UBGG 分类与 2022 年地表的时间对齐尚未核验。
- 片区筛选按使用者填写的三个阈值过滤，可再加一个居住人口下限（WorldPop 2022 模型估算，见 [POPULATION_DATA_SOURCES.md](POPULATION_DATA_SOURCES.md)）。不合成评分，也不代表降温效果、暴露或公平性结论。02/03/04 的结果尚未接入，这里也不联算。

## 重新生成

```
git fetch origin release/v3-standalone-20261205
mkdir v3-source && git archive 658da54bb31e26670552770e0eb996814fdc9bb9 CHECKSUMS.sha256 data-v3 | tar -x -C v3-source
node scripts/prepare-observed-lst.mjs --source-dir v3-source
```

如果重新生成后哈希变化，须同时更新 `src/observed-lst.js` 中的 `OBSERVED_LST_SHA256` 和版本号，并写明原因。本地克隆里有该提交时，`npm test` 会逐字节复现此文件；没有时这项检查跳过。

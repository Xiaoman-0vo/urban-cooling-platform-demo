# 研究区居住人口估算（WorldPop 2022）

首页研究区的“居住人口”专题来自 WorldPop Global2 的受约束人口估算：R2025A v1，2022 年，中国，3 角秒像元（研究区内约 80 × 92 米）。像元值是估算的常住人数，WorldPop 用随机森林分区建模把普查人口分到像元上，只分给被识别为建成区（settlement）的像元，并调整到国家人口估计。

- 文件：`chn_pop_2022_CN_100m_R2025A_v1.tif`
- 下载地址：<https://data.worldpop.org/GIS/Population/Global_2015_2030/R2025A/2022/CHN/v1/100m/constrained/chn_pop_2022_CN_100m_R2025A_v1.tif>
- 字节数：927,765,329；SHA-256：`4bbca922fc1973ced8763dd5282e8b3d792e1b93b27a5015f62a75f116cfba57`
- 服务器记录：Last-Modified `Wed, 16 Jul 2025 22:02:46 GMT`，ETag `"374c9351-63a130d882273"`
- 许可：CC BY 4.0
- 引用：Bondarenko M., Priyatikanto R., Tejedor-Garavito N., Zhang W., McKeen T., Cunningham A., Woods T., Hilton J., Cihan D., Nosatiuk B., Brinkhoff T., Tatem A., Sorichetta A. 2025. Constrained estimates of 2015-2030 total number of people per grid square at a resolution of 3 arc (approximately 100m at the equator) R2025A version v1. Global Demographic Data Project - Funded by The Bill and Melinda Gates Foundation (INV-045237). WorldPop - School of Geography and Environmental Science, University of Southampton. DOI: [10.5258/SOTON/WP00839](https://doi.org/10.5258/SOTON/WP00839)

原始栅格约 0.9 GB，不放进仓库。

## 派生文件

`population_worldpop_2022_100m.json`（版本 `population-worldpop-r2025a-2022-v1`）由 `scripts/prepare-population.mjs` 生成，覆盖研究区全部 5,871 个完整网格，每格一行：网格编号、估算居住人数（保留一位小数）、网格内在 WorldPop 中有值的面积占比（整数百分比）。

做法：

1. 核对栅格的字节数和 SHA-256，再核对 `macro_nodes.geojson` 与地表温度图层用的是同一份网格（SHA-256 `cf2e7722…`），并确认每个完整网格正是其编号对应的 UTM 48N 100 米正方形。
2. 只读取覆盖研究区的一块栅格窗口：第 27,434–27,527 行、第 36,621–36,736 列，共 10,904 个像元，其中只有 10 个无值。
3. 把每个像元的四角投影到 UTM 48N，与每个 100 米网格求重叠面积，按面积比例分配像元人数。这样每个像元的人数在各网格之间守恒。
4. 没有值的像元（受约束产品里未识别为建成区的地方）不分配人口。这是产品本身的编码方式，不是补零。

文件同时记录了三项自检：

- 每个网格都被像元完整铺满，面积误差小于百万分之一平方米；
- 没有像元分出去的人数超过它本身（最大分配比例为 1）；
- 改用每格 400 个点抽样复算，总数 1,650,844 人，与按面积分配的 1,650,879 人相差 35 人；单格最大差 8.2 人，平均差 0.5 人。

另外，按“像元中心落在哪格，就把整个像元归给哪格”的粗算法，总数为 1,644,977 人，单格差的中位数是 81.6 人，90 分位是 156.7 人。可见单格数值对分配方法很敏感，地图应当用来比较片区。

研究区估算合计 1,650,875 人（约 165 万）。分布很集中：每格中位数 282.2 人，5% 分位 140 人，95% 分位 416 人，最少 8 人，最多 456.1 人，没有网格不足 1 人。这些数字没有与普查或街道统计核对。

读取器另做过一次整幅核对：把整幅中国栅格的 12,816 个瓦片全部解码，算出的有效像元比例（4.92%）、最小值（0）、最大值（2002.783）、平均值（8.69543619877）和标准差（22.9080330973），与文件里 GDAL 写入的统计值一致。这一步耗时约 70 秒，没有放进常规测试。

## 地图分级

页面按每格估算人数分六级：少于 150、150–200、200–250、250–300、300–350、350 及以上。中间四级每级 50 人，覆盖数值的主体；两端各留一个开放级。各级网格数依次为 366、394、937、2,053、1,124、997。颜色是同一色相的六级蓝色，在深色底图上由深到浅表示由少到多，已按有序色阶检查明度单调、相邻级差和与底色的对比。

## 使用边界

- 这是模型估算的常住（夜间）人口，不是普查或实测，也不代表白天在这里上班、上学或路过的人。
- 单个网格不精确，适合比较片区，不适合落到具体楼栋或小区。
- 二环内几乎每个像元都有值，公园、广场、河道所在的网格也分到了人口，不会是 0。
- 与 2022-09-28 的地表温度观测同年，不是同一时刻。页面把两者并列显示，可以在片区筛选里加一个居住人口下限，并显示符合条件网格的估算人口合计；没有合成评分，也不代表暴露、脆弱性或降温收益。
- 没有接入智能体的公平分析。`analyze_spatial_equity` 仍返回 `unavailable_missing_population_layer`：人口分母要按 04 研究线的独立合同接入，这份展示用派生文件不是那份合同。
- 科研状态未改变：文件里 `scientifically_adopted` 为 `false`。

## 重新生成

```
curl -O https://data.worldpop.org/GIS/Population/Global_2015_2030/R2025A/2022/CHN/v1/100m/constrained/chn_pop_2022_CN_100m_R2025A_v1.tif
node scripts/prepare-population.mjs --source chn_pop_2022_CN_100m_R2025A_v1.tif
```

WorldPop 服务器不支持断点续传，下载中断就要从头开始。脚本只用 Node 和仓库已有的 `proj4`，不需要 GDAL。如果重新生成后哈希变化，须同时更新 `src/population.js` 中的 `POPULATION_SHA256` 和版本号，并写明原因。

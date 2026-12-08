---
title: "8829：稀疏抓拍全线清洗、交替联合优化与几何诊断全解析"
date: 2026-11-09
updated: 2026-12-08
summary: "先把 8829 现存的三条结果线彻底拆开，再深入拆解稀疏平台抓拍清洗与 24 段隔离状态机、p13 几何与外观交替联合优化（E 步闭式解与 M 步 Adam 梯度推导 + 数值验算）、p14 两频段图割融合，并用 7 张真实诊断图讲透清晰度与几何验收的边界。"
tags: ["实习", "路面拼接", "联合优化", "交替优化", "图割融合"]
series: "internship"
order: 11
shortTitle: "8829：稀疏抓拍与路面优化"
---

## 0. 先把 8829 当前真实存在的三条结果线彻底拆开

读 8829（`snap1012`）的代码和页面之前，必须先建立一条铁律：**8829 端口背后并存着三条完全不同状态的结果线，绝对不能把它们混写成“已经清洗并验收通过的新版全线地图”。**

与 [8828 连续录像底图](/notes/internship-8828/)（6.25 fps 连续前摄，帧间距仅 ~1.5–2.5 m）不同，8829 消费的是 1012 平台抓拍表 `paoche2.csv`（1280×720 稀疏前后摄抓拍，标称每 ~4 m 才拍一张，重叠极其稀疏，且夹杂着大量重复图像、时间倒退与未验证的 3 Hz 取帧时钟抖动）。也与 [8827 三维高斯分支](/notes/internship-8827/)不同，8829 的全线主产物是**投在路面上的二维正射纹理金字塔**，而不是全线稠密点云或三维高斯场景。

根据 2026-11-09 代码快照与 2026-11-27 服务器只读复核，当前与 8829 直接相关的三条结果线（及 8831 原始对照线）的真实状态如下表所示：

| 结果线 | 对应入口 / 路径 | 当前核实的真实产物与规模 | 验收状态与不可混淆的边界 |
|---|---|---|---|
| **结果线 1：8829 首页 `/`** | `site/index.html` → `releases/20261023-194508/` | 展示输入质量诊断（**2,516** 个诊断候选位置）及 L23 出口局部实验（6 张照片渲染与 8 点留一交点验证） | 发布清单明确标记 **`experimental=true` / `geometry_accepted=false`**；不是在线接收照片重建的服务，局部清晰样例不代表全线通过几何验收 |
| **结果线 2：8829 历史全线查看器** | `viewer_full_route_1015045141.html` → `site/index.json` | build `1015045141`，**2,205 个浏览站点**，累计路程 **11,745.0 m**，由 **24 个计算分段**（12 个 `L` 段 + 12 个 `F` 段）合并发布，含 **804 块** L0 瓦片 | 历史已发布的旧全线纹理；索引中 `tiles=[]`、`tiles1=[]`，**当前没有发布全线点云瓦片**，页面隐藏了高斯与病害控件 |
| **结果线 3：10 月 28 日清理隔离重跑** | 独立目录 `snap1012_clean_20261028_v2/`（`run_clean_pipeline.py`） | 对 6,794 行清洗后保留 5,204 张管线可用图、24 段重跑至 `p20` 后，在 `p14x_L00` 崩溃退出（`status.json` 为 **`failed`**） | 分段修正 `chunkfix_NS.json` 尾部 `L09–L23` 出现 **`NaN`**，导致渲染端整数转换失败；**未产生 `verification.json`，绝不能宣称 8829 已切换为清理版** |
| **对照线：8831 原始基线** | `site_raw/index.json`（build `1016091819`） | **2,944 个站点**，累计 **11,728.9 m**，850 块 L0 瓦片；直接拿每行原始 GPS + 平台原始标定投影 | 暴露原始输入错位与重影的零优化对照；详拆见 [8831 原始投影对照](/notes/internship-8831/) |

记住这个区分后，整张流程图就清晰了：左侧主线负责把 24 段稀疏抓拍一路拼成历史全线查看器，右下支路负责隔离清洗与重跑，底部诊断支路负责 L23 留一交叉验证与首页发布。

![8829 数据到验证的流程](/notes/internship/figures/8829.png)

*8829 从原始平台表与前后摄抓拍出发，经质量/重复清理、24 段分段位姿估计（COLMAP SfM + GPS 相似对齐，不足时回退 GPS+VO）、后摄平移配准、p13 几何与外观交替联合优化、p14 两频段图割渲染、p20 段间线性对齐与 p17 全线合并，最终发布为五级路面金字塔。本文只读核验已有产物与源码，未在线重跑训练或覆盖站点。*

---

## 1. 为什么稀疏抓拍必须先清洗、再切 24 段隔离重跑？

在连续行车录像（8828）里，相邻两帧只隔 0.16 s，就算偶尔有一两帧模糊，视觉跟踪也能跨过去。但平台抓拍完全是另一回事：**相邻有效帧动辄相隔 3~5 m，重叠加叠本来就非常薄弱；如果还混进“画面一模一样、GPS 坐标却跑了 4 米”的假新帧，SfM 和联合优化就会直接被矛盾约束撕裂。**

### 1.1 真实反例：row 404 与 row 406，画面相同却相距 4.39 m

来看 L01 段里的贯穿样本 **前摄 `ch2/r00404.jpg`** 与紧随其后的 **`ch2/r00406.jpg`**（`paoche2.csv` 共 6,794 行，零基行号）：

| 核查字段 | row 404 | row 406 | 物理矛盾揭示了什么 |
|---|---:|---:|---|
| 表格时刻（相对当日 16:45:00） | `65.839 s` | `66.100 s` | 两行相隔 `0.261 s` |
| 记录车速与 GPS 移动距离 | 约 `55 km/h` | 坐标变化 **`4.389 m`** | $55/3.6 \times 0.261 = 3.988\text{ m}$，定位确实往前走了 |
| Q01 解码状态与清晰度 `lap` | `ok=1`, `326.32846` | `ok=1`, `326.32846` | 清晰度小数点后五位完全一致 |
| 去 OSD 后的逐像素比对 | 差异包围框仅在顶部 `(368,0)–(1079,32)` | **`y >= 33` 全部 RGB 最大像素差 = `0`** | **根本就是同一张曝光底片，只是顶部时间戳水印被重印了！** |
| Q04 重复判定 | `dup=false` | `dup=true, dupof=404` | 单靠文件 SHA-1/SHA-256 哈希去重会漏掉这种“改了水印的重复图” |

如果不把 row 406 踢出图像重建队列，下游优化器就会收到一条不可能同时满足的指令：“这两张一模一样的路面照片，分别是在相距 4.39 m 的两个位置拍的！”结果要么让 COLMAP 局部三角化崩盘，要么在路面正射图上把同一条白线硬生生铺成两道重影。

### 1.2 `prepare_clean_inputs.py`：把“删图”和“删导航点”拆开

旧主线靠 `q01_qc.py`（检查能否解码、计算 64×36 缩略图与拉普拉斯方差）和 `q04_dups.py`（前 2 s 内缩略图平均绝对差 `< 2` 判 `dup`，31 邻域上传延时偏差 `> 40 s` 判 `minority`）做近似筛查。后来的清洗分支由 [prepare_clean_inputs.py](/notes/internship/code/8829-prepare_clean_inputs.py.html#L14) 统一编排两步精准检查：

1. **时间倒退与空间反跳隔离**（`clean_time_regressions.py`）：检查行序时间倒退、相同时刻位置差 `> 1 m` 以及直行短间隔（`≤ 2 s`, 车速 `≥ 10 km/h`, 航向差 `≤ 20°`）时的反向跳动，输出导航保留掩膜 `time_mask.npz`（`gps_keep`），**绝不直接篡改原始 CSV**。
2. **去 OSD 主体精确去重**（`clean_duplicate_images.py`）：切掉图像顶部 48 行水印区，对主体像素计算精确 SHA-256，按设备/通道/尺寸分组挑选唯一代表帧，输出 `duplicate_mask.npz`。

[prepare_clean_inputs.py 第 20–59 行](/notes/internship/code/8829-prepare_clean_inputs.py.html#L20) 体现了极好的数据卫生工程设计：
- **强制目录隔离**（`L20–L21`）：拒绝把输出写进源码根目录或其子目录，避免污染线上旧产物；
- **图像掩膜与导航掩膜分离**（`L36–L52`）：row 406 虽然是重复图像不能参与视觉重建，但它那一刻的 GPS 坐标依然是有价值的轨迹采样点！因此 `row_manifest.csv` 同时记录原行号、`image_selected`（5,279）、`pipeline_image_eligible`（5,204，进一步叠加旧版 `q04_dups` 并集判据）与 `navigation_kept`（6,625）；
- **只复用无几何耦合的逐图特征**（`L43–L58`）：只拷贝逐图 SAM 3 路面/车辆/本车阴影分割（`work/seg`）并登记尚缺分割的 253 行，同时明确声明强制重算全部两视图、SfM、GPS 对齐、后摄配准与联合优化，并在 `input_summary.json` 中显式写出警示——清洗并未验证既有曝光时钟假设（`r02c_stale.npy`）或保证跨段接缝精度。

### 1.3 `run_clean_pipeline.py`：24 段切分、自动回退状态机与 NaN 崩溃复盘

为了防止整条 11.7 km 路线在一个 COLMAP 会话里飘移发散，8829 将全表 6,794 行切分为固定的 **24 个重叠行区间** `[lo, hi)`（典型窗口 320 个混合前后摄行、步长 280 行、相邻段重叠 40 行，供后续 `p20` 用共视相机中心拼接）。[run_clean_pipeline.py](/notes/internship/code/8829-run_clean_pipeline.py.html#L22) 把整条重建链封装成了一个可审计、可断点续跑的隔离状态机：

1. **环境与输入哈希冻结**（`L32–L56`）：强制要求在冻结的 `build/` 副本中执行，检查输出盘空闲空间 `≥ 15 GiB`（`shutil.disk_usage`）、用 `fcntl.flock` 加独占文件锁防止双进程写冲突、要求显式传 GPU UUID（而非易漂移的数字卡号），并把 CSV SHA-256、所有 `.py` 文件 SHA-256 和命令行参数写入 `run_manifest.json`——续跑时只要任何源码或输入变了一个字节，直接抛错拒绝混用旧缓存。
2. **断点续跑状态机**（`L66–L84`）：每完成一步写一份 `<key>.done.json`（含完整命令与耗时），并原子更新 `status.json`。
3. **段内几何重建与自动回退**（`L112–L135`）：每段先跑 `p02_sfm.py`（纯前摄 COLMAP，8,192 SIFT、固定内参）和 `p19_galign.py`（500 次两点 RANSAC 相似变换对齐局部 ENU，`lead = 0.34 s`，输出 `gal_poses.npz`）。随后 [第 120–123 行](/notes/internship/code/8829-run_clean_pipeline.py.html#L120) 检查注册率：若 $N_{\text{gal}} < \max(12,\; 0.5\,N_{\text{frames}})$，则自动回退至 `p18_gpsvo.py`（GPS 低频轨迹 + 两视图 VO 高频姿态）。注意这条明确规则属于新版清理驱动，历史上全线的 12 个 `L` 段（SfM）与 12 个 `F` 段（GPS+VO 备用）另有当时调度脚本，不能倒推套用同一条精确阈值。之后依次执行 `p05`（前摄初投影）→ `p09`（后摄相对前摄水平配准 `rear_shift.npz`）→ `p13`（联合优化）→ `p14`（段内渲染 `v7`）。
4. **全线拼装与 10 月 28 日真实失败解剖**（`L146–L165`）：24 段跑完后，先由 `p20_chunkfix.py --mode lin` 求解每段沿轨线性平移修正 $\mathbf c(u) = (1-u)\mathbf c_0 + u\mathbf c_1$ 写入 `chunkfix_NS.json`，再对全部 24 段重跑 `p14_render.py --xform chunkfix_NS.json` 输出 `v7x`，最后经 `p17` 合并、`p11` 发布和 `verify_clean_run.py` 验收。

在 10 月 28 日隔离重跑中，所有 24 段的 `p13/p14` 都跑完了，却在 `p14x_L00` 骤然报错终止：

```text
# p14_render.py 第 227 行崩溃栈
tiles.add((int(math.floor((e+de)/20)), ...))
ValueError: cannot convert float NaN to integer
RuntimeError: p14x_L00 failed
```

复核 `work/line/chunkfix_NS.json` 与 `p20` 日志发现：**`L09` 至 `L23` 的段间修正向量 `c0/c1` 已经是 `[nan, nan]`！** 也就是说，`p14_render.py` 只是受害消费端——上游 `p20_chunkfix.py` 在落盘 `chunkfix_NS.json` 时没有做全量 `np.isfinite` 断言，而 `run_clean_pipeline.py` 的 `.done.json` 只检查“进程返回码为 0 且输出文件存在”，让藏着 NaN 的 JSON 顺利过关并把整条下游流水线击穿。这是一个教科书级别的工程教训：**流水线各阶段交接必须检查数值有限性与合理范围，不能只看文件是否存在。**

---

## 2. 核心算法深挖：p13_joint.py 几何与表面外观交替联合优化

搞清了输入与分段框架，现在进入 8829 最硬核的算法核心——[p13_joint.py](/notes/internship/code/8829-p13_joint.py.html#L1)。

稀疏抓拍的根本困境是：即使经过 COLMAP（`p02`）和 GPS 相似对齐（`p19`）与后摄初配（`p09`），相邻前摄与后摄投到同一块路面网格时，依然存在 **分米级的几何残差** 和 **剧烈的曝光/眩光/本车阴影差异**。`p13_joint.py` 借鉴了 RoGS（路面高斯）的思想，但在**纹理空间做逆向可微取样**：把一整段路面建成一个统一的二维网格表面，同时联合求解相机位姿修正、路面高度（可选）、后摄相对偏移、非刚性像素形变（可选）与逐帧光度参数。

> **先核对历史全线的真实运行开关**：`p13_joint.py` 源码默认 `--iters 30 --hres 0.25`，但全线实跑（见 [run_clean_pipeline.py 第 130–132 行](/notes/internship/code/8829-run_clean_pipeline.py.html#L130) 与 L01 实存 `joint_NS.npz`）实际传参为：`--iters 16 --hres 2.0 --no_height --zbase contact --zb_prior roll --zb_ridge 4 --nonrigid 6x4 --lam_nr 0.3`。即实际全线用 16 轮外层迭代（每轮 15 步 Adam）、在 0.04 m 纹理网格上运行（L01 共约 624 万有效纹素、196 个视图 = 106 前摄 + 90 后摄），**关闭了高度场自由更新（锁死在车轮着地点岭回归平面 `contact` 上），而开启了每张照片的 `6×4` 低阶像素形变网格**。理解算法时必须同时掌握“完整公式长什么样”与“实际线上打开了哪些开关”。

### 2.1 前向成像模型与逆向反照率估计（`observe`）

路面被表示为一个在局部 ENU 走廊（轨迹两侧 `9.5 m` 内）上的细纹理网格 $\mathbf X = (E, N, z(E, N))^T$（步长 `0.04 m`），每个有效网格像素（纹素，texel）带有一个待恢复的统一三通道表面反照率（真实路面颜色）$T(\mathbf X) \in \mathbb R^3$。

当第 $k$ 张照片以当前位姿与内参将路面点 $\mathbf X$ 投影到图像坐标 $(u, v) = \pi_k(\mathbf X)$ 时，照片实际记录的颜色 $I_k(u,v)$ 与统一路面反照率 $T(\mathbf X)$ 之间满足仿射光度前向模型（[p13_joint.py 第 6 行](/notes/internship/code/8829-p13_joint.py.html#L6)）：

$$
\hat I_{k,c}(u,v) = a_{k,c}\,V_{\text{cam}}(u,v)\,\exp\!\bigl(s_{k,c}\,M_{\text{shad}}(u,v)\bigr)\,T_c(\mathbf X) + 10\,b_{k,c}(u,v).
$$

各项物理含义一目了然：
- $a_{k,c} = \exp(\text{loga}_{k,c})$：第 $k$ 张照片第 $c$ 通道的乘性曝光增益（指数参数化天然保证 $a_{k,c} > 0$）；
- $10\,b_{k,c}$：每张照片的加性亮度偏置（建模逆光眩光雾，源码乘以 `10` 是为了把优化变量 `bb` 缩放到与其余参数相近的数量级；开启 `--glare_grid` 时再叠一个 3×3 空间变化场 `bgrid`）；
- $V_{\text{cam}}(u,v) = \exp(\text{vig}_{\text{cam}}(u,v))$：前后摄各自一套 `5×9` 控制网格双线性插值得到的镜头暗角场；
- $\exp(s_{k,c}\,M_{\text{shad}}(u,v))$：专治后摄画面里的**本车阴影**——$M_{\text{shad}}$ 是 SAM 3 阴影掩膜（标签 3）经 $\sigma = 6\text{ px}$ 高斯羽化后的软阴影图，优化器学习每张照片的提亮系数 $s_{k,c}$ 把阴影下的路面还原到与阳光区一致的亮度。

若先暂且忽略暗角和阴影（$V=1, s=0$），令有效总增益 $g_k = a_k\,V_{\text{cam}}\,\exp(s_k M_{\text{shad}})$、总偏置 $\tilde b_k = 10\,b_k$，前向模型就是最标准的逐帧仿射曝光关系：

$$
\hat I_k(u,v) = a_k\,T\bigl(\pi_k^{-1}(u,v)\bigr) + \tilde b_k
\quad\Longleftrightarrow\quad
\widetilde C_k(\mathbf X) = \frac{I_k\bigl(\pi_k(\mathbf X)\bigr) - \tilde b_k}{g_k(\mathbf X)}.
$$

右式 $\widetilde C_k(\mathbf X)$ 就是 [p13_joint.py 第 429 行](/notes/internship/code/8829-p13_joint.py.html#L429) 的 `pred = (I - 10.0 * add) / gain`：把第 $k$ 张照片双线性采样出来的原始像素色 $I_k$，扣除眩光偏置并除以综合增益，反演成该视图对路面真实反照率 $T(\mathbf X)$ 的一次独立观测估计。

### 2.2 E 步：闭式更新路面纹理 `update_T` 的严格推导

为什么不把 624 万个纹素（约 1,872 万个浮点数）全部丢进 Adam 和位姿一起做一阶梯度下降？因为只要把相机位姿、高度和光度参数 $(a_k, b_k, V, s_k)$ 暂时固定住，每个路面网格点 $\mathbf X$ 的最优纹理 $T(\mathbf X)$ 之间完全解耦，存在**一步到位的闭式解析解**！

这里有一个非常值得在课堂上讲透的细节——**在“原始图像空间”求最小二乘，和在“反照率空间（纹理空间）”求最小二乘，闭式解的权重差了一个 $a_k^2$ 因子**。

**视角 A（原始图像空间加权最小二乘）**：如果直接最小化观测颜色与前向渲染颜色之差 $\sum_k w_k\,\|I_k(\pi_k(\mathbf X)) - (a_k T(\mathbf X) + \tilde b_k)\|_2^2$，对 $T(\mathbf X)$ 求偏导并令其为零：

$$
\frac{\partial}{\partial T}\sum_{k} w_k\bigl\|I_k - (a_k T + \tilde b_k)\bigr\|_2^2
= -2\sum_{k} w_k a_k\bigl(I_k - \tilde b_k - a_k T\bigr) = 0.
$$

解得带正则分母 $\varepsilon$ 的闭式解为：

$$
T_{\text{img}}^*(\mathbf X)
= \frac{\sum_{k} w_k(\mathbf X)\,a_k\bigl(I_k(\pi_k(\mathbf X)) - \tilde b_k\bigr)}{\sum_{k} w_k(\mathbf X)\,a_k^2 + \varepsilon}
= \frac{\sum_{k} \bigl(w_k a_k^2\bigr)\,\widetilde C_k(\mathbf X)}{\sum_{k} w_k a_k^2 + \varepsilon}.
$$

注意此时过曝亮帧（$a_k$ 很大）会被额外乘上 $a_k^2$ 权重，反而压过曝光正常的帧！

**视角 B（反照率空间加权最小二乘——`p13_joint.py` 的真实实现）**：为了避免曝光增益扭曲视图权重，并使 E 步与 M 步的残差定义 $\mathbf r_k = \widetilde C_k(\mathbf X) - T(\mathbf X)$ 保持一致，源码直接在反照率空间最小化加权平方误差：

$$
E_{\text{tex}}\bigl(T(\mathbf X)\bigr) = \sum_{k \in \mathcal V(\mathbf X)} w_k(\mathbf X)\,\mathbb 1_k(\mathbf X)\,\bigl\|\widetilde C_k(\mathbf X) - T(\mathbf X)\bigr\|_2^2,
$$

其中距离权重 $w_k(\mathbf X) = (3 / d_k(\mathbf X))^2$（$d_k$ 为三维相机斜距，距离 3 m 时权重 1.0，距离 6 m 时降为 0.25，距离 12 m 时仅 0.0625），$\mathbb 1_k(\mathbf X) \in \{0, 1\}$ 是投影点落在图内有效非 OSD 区的指示函数。对 $T(\mathbf X)$ 求偏导置零：

$$
-2\sum_{k} w_k(\mathbf X)\,\mathbb 1_k(\mathbf X)\,\bigl(\widetilde C_k(\mathbf X) - T(\mathbf X)\bigr) = 0
\quad\Longrightarrow\quad
T^*(\mathbf X) = \frac{\sum_{k} w_k(\mathbf X)\,\mathbb 1_k(\mathbf X)\,\widetilde C_k(\mathbf X)}{\max\!\Bigl(\sum_{k} w_k(\mathbf X)\,\mathbb 1_k(\mathbf X),\;\varepsilon\Bigr)},
$$

其中防除零下界 $\varepsilon = 10^{-6}$。

现在把推导结果与 [p13_joint.py 第 434–443 行](/notes/internship/code/8829-p13_joint.py.html#L434) 逐行对照，你会发现每一个张量运算都严丝合缝：
- `acc = torch.zeros((NT, 3))`、`ws = torch.zeros(NT)`：初始化分子累加器 $\sum w_k \mathbb 1_k \widetilde C_k$ 与分母累加器 $\sum w_k \mathbb 1_k$；
- `pred, ok = observe(vi, ii)`：计算当前视图的 $\widetilde C_k$ 和有效掩膜 $\mathbb 1_k$；
- `ww = w * ok`：组合距离权重与有效指示；
- `acc.index_add_(0, ii, pred * ww[:, None])`、`ws.index_add_(0, ii, ww)`：按纹素索引散射累加；
- `return acc / ws.clamp_min(1e-6)[:, None], ws`：用 $\max(\sum ww, 10^{-6})$ 完成闭式更新，且整段包在 `torch.no_grad()` 中，不占一字节反向传播显存！

### 2.3 M 步：固定纹理 T，通过可微采样 `grid_sample` 做 Adam 更新

E 步更新完公共纹理 $T$ 后，[p13_joint.py 第 482–526 行](/notes/internship/code/8829-p13_joint.py.html#L482) 把 $T$ 视为常量目标，对所有几何与外观参数连续执行 `steps = 15` 步 Adam 优化。

为兼顾显存与收敛速度，代码按视图逐张前向并立即 `l.backward()` 累积梯度（而非把 196 张图的计算图同时堆在显存里），每步按 `--sub 0.3` 随机抽样 30% 纹素并用 `w / args.sub` 做无偏重要性缩放。数据项采用 Charbonnier 鲁棒光度损失（[第 494 行](/notes/internship/code/8829-p13_joint.py.html#L494)）：

$$
\mathcal L_{\text{photo}}
= \frac{1}{W_{\text{tot}}}\sum_{k=1}^{N_V}\sum_{p \in \mathcal S_k} w_{k,p}\,\mathbb 1_{k,p}
\sum_{c \in \{R,G,B\}}\Bigl(\sqrt{\bigl(\widetilde C_{k,c}(p) - T_c(p)\bigr)^2 + 4} - 2\Bigr).
$$

在 0~255 灰度尺度下，当残差 $|r| \ll 2$ 时 $\sqrt{r^2+4}-2 \approx \frac{1}{4}r^2$（二阶光滑，便于精确收敛）；当 $|r| \gg 2$（比如漏检的车辆边缘或强反光）时近似退化为线性 $|r| - 2$，梯度被截断在 $\pm 1$ 以内，避免离群像素拉飞整张位姿。

**梯度到底是怎么从颜色误差流回相机位姿 $(\boldsymbol\omega_k, \boldsymbol\delta_k)$ 的？** 链式法则完整路径如下：

$$
\frac{\partial \mathcal L_{\text{photo}}}{\partial (\boldsymbol\omega_k, \boldsymbol\delta_k)}
= \underbrace{\frac{\partial \mathcal L_{\text{photo}}}{\partial \widetilde C_k}}_{\text{Charbonnier 残差}}
\cdot \underbrace{\frac{1}{g_k}}_{\text{曝光反演}}
\cdot \underbrace{\nabla_{(u,v)} I_k(u,v)}_{\texttt{grid\_sample}\text{ 双线性空间梯度}}
\cdot \underbrace{\frac{\partial (u,v)}{\partial \mathbf X_c}}_{\text{畸变+针孔雅可比}}
\cdot \underbrace{\frac{\partial \mathbf X_c}{\partial (\boldsymbol\omega_k, \boldsymbol\delta_k)}}_{\text{SO(3) 刚体位姿导数}}.
$$

这里藏着两个至关重要的几何与数值细节：

**第一，为什么 `grid_sample` 的图像空间梯度决定了收敛半径？** 如果一张图上的白漆标线宽 15 cm、边缘锐利，而初值错位超过了 20 cm，那么投影点落在均匀黑沥青上，$\nabla_{(u,v)} I_k \approx \mathbf 0$，梯度直接消失！这也是为什么 [p13_joint.py 第 46、291 行](/notes/internship/code/8829-p13_joint.py.html#L46) 在取样前默认对原图做 `--blur 1.0` 高斯模糊（而在标线对齐模式下甚至设 `--mark_blur 4.0`）：刻意把边缘抹宽，就是为了扩大 $\nabla_{(u,v)} I_k \neq \mathbf 0$ 的**吸引盆（basin of attraction）**。

**第二，为什么必须固定曝光规范（Gauge Fixing）与多种正则项？** 观察前向方程 $a_k T$：如果把所有照片的增益 $a_k$ 乘以 2、同时把公共纹理 $T$ 除以 2，前向颜色完全不变！同理，把暗角中心乘常数也会与 $a_k$ 共线。因此 [第 521 行](/notes/internship/code/8829-p13_joint.py.html#L521) 加入了规范锚定正则：

$$
\mathcal R_{\text{expo}} = 10\,\Bigl\|\frac{1}{N_F}\sum_{f=1}^{N_F}\log \mathbf a_f\Bigr\|_2^2 + 0.1\,\overline{b^2} + \sum_{\text{cam}} \text{vig}_{\text{cam}}(2, 4)^2,
$$

强行把所有前摄平均对数增益钉在 0（即几何均值增益为 1），把 `5×9` 暗角网格正中心 `(2, 4)` 钉在 0（即中心暗角因子为 1）。此外，M 步还叠加了位姿先验正则（`rot_reg = 1e3` 压制大旋转、`delta` 和 `rear_d` 幅度惩罚）、高度拉普拉斯平滑与初值先验（开启高度优化时）以及 `nonrigid` 6×4 网格控制点平滑项。

#### 必须单列讲透的几何陷阱：绕世界原点旋转 vs 绕相机中心旋转（`--rot_world`）

在 `w2c` 矩阵表达 $\mathbf X_c = R_0 \mathbf X_w + \mathbf t_0$ 下，给旋转左乘一个微小扰动 $S = \exp([\boldsymbol\omega]_\times)$ 时，有两种看似只差几个字符的写法（[p13_joint.py 第 383 行](/notes/internship/code/8829-p13_joint.py.html#L383)）。

**旧写法（`--rot_world`，绕世界原点旋转）**：$R' = S R_0$，$\mathbf t' = \mathbf t_0 + \boldsymbol\delta$。此时新的相机世界中心变为：

$$
\mathbf C' = -(R')^T \mathbf t' = -R_0^T S^T (\mathbf t_0 + \boldsymbol\delta) \neq -R_0^T \mathbf t_0 = \mathbf C_0.
$$

当路段离 ENU 原点有 $1300\text{ m}$（例如本项目中距离原点 1.3 km 的试验段）时，哪怕旋转角只有极小的 $\|\boldsymbol\omega\| = 10^{-4}\text{ rad}$（`0.0057°`），也会把整台相机甩出约 $1300 \times 10^{-4} = \mathbf{0.13\text{ m}}$！旋转与平移严重病态耦合，Adam 步长根本没法调。

**正确默认写法（绕相机中心旋转）**：令 $\mathbf t' = S\mathbf t_0 + \boldsymbol\delta$。代入相机中心公式立即看到神奇的抵消：

$$
\mathbf C' = -(S R_0)^T (S \mathbf t_0 + \boldsymbol\delta) = -R_0^T S^T S \mathbf t_0 - R_0^T S^T \boldsymbol\delta = \mathbf C_0 - R_0^T S^T \boldsymbol\delta.
$$

只要 $\boldsymbol\delta = \mathbf 0$，无论怎么转 $\boldsymbol\omega$，相机中心 $\mathbf C'$ 纹丝不动！而在 [第 450–456 行](/notes/internship/code/8829-p13_joint.py.html#L450) 读取历史 checkpoint 时，代码还专门做了两种约定之间的无损平移换算 `delta_new = (S @ t0 + delta_old) - t0`（或反向），保证接续优化不发生跳变。

### 2.4 数值例题验算：看懂 1 轮交替如何收敛，以及 0.80 m 大错位为何陷入局部极小

为了把 E 步和 M 步的交替动力学变成肉眼可见的数字，我们用独立 Python 脚本构建一个与 `p13_joint.py` 同尺度（`0.04 m` 纹理网格、Charbonnier 损失 $\sqrt{r^2+4}-2$、距离权重 $w=(3/d)^2$、每轮 15 步 Adam）的一维标线剖面实验：

- **真值路面反照率**：$T_{\text{true}}(x) = 80 + 120\exp\!\bigl(-\frac{x^2}{2\times 0.14^2}\bigr)$（灰沥青 80，中心白标线峰值 200）；
- **参考帧 0**（固定，距相机 $d_0 = 3\text{ m}$，权重 $w_0 = 1.0$）：$I_0(x) = T_{\text{true}}(x)$；
- **待优化帧 1**（距相机 $d_1 = 6\text{ m}$，权重 $w_1 = (3/6)^2 = 0.25$）：存在**增亮曝光** $a_1 = 1.25$、**加性眩光** $10 b_1 = +15$，以及 **0.20 m 初始位置错位**（相当于 5 个纹理格）：$I_1(u) = 1.25\,T_{\text{true}}(u - 0.20) + 15$。初始参数设为 $\Delta x = 0, a = 1.0, 10 b = 0$。

运行完全一致的 E/M 交替优化，各轮精确数值如下：

| 迭代阶段 | 标线中心纹理 $T(0)$（真值 200） | 帧 1 估计 $\widetilde C_1(0)$ | 位置修正 $\Delta x$（真值 `0.2000 m`） | 曝光增益 $a$（真值 `1.2500`） | 偏置 $10b$（真值 `15.00`） | Charbonnier 损失 |
|---|---:|---:|---:|---:|---:|---:|
| Iter 1 E 步（初态） | `193.81` | `169.07` | `0.0000 m` | `1.0000` | `0.00` | `16.301` |
| **Iter 1 M 步后** | — | — | **`0.1199 m`** | **`1.2346`** | **`11.12`** | — |
| Iter 2 E 步 | `197.45` | `187.27` | `0.1199 m` | `1.2346` | `11.12` | `4.200` |
| Iter 5 E 步 | `200.03` | `200.15` | `0.2011 m` | `1.2595` | `12.74` | `0.041` |
| Iter 10 E 步 | `199.98` | `199.89` | `0.2000 m` | `1.2519` | `14.76` | `0.000` |

**只用 1 轮交替**，M 步就把 0.20 m 的错位一口气收敛掉了 60%（`0 → 0.1199 m`），曝光增益从 `1.00` 拉到 `1.2346`，损失从 `16.301` 暴跌至 `4.200`；到第 5 轮位置误差已小于 `1.1 mm`，第 10 轮位姿、增益、偏置与标线中心反照率全部精确复原（如果把两帧改为等权 $w_0 = w_1 = 1.0$，第 1 轮 E 步 $T(0)$ 会被错位帧拖低到 `184.53`，M 步单轮拉回 `0.1025 m`，但第 10 轮同样精确收敛至 `0.2000 m`）。

现在把同一个脚本的初始错位从 `0.20 m` 改成 **`0.80 m`**（超过白线宽度，模拟稀疏抓拍的大基线/大 GPS 跳变），看看会发生什么：

- **大错位失败对照（真值 `0.80 m`）**：在第 1 轮 E 步，由于两张照片的白线完全没有重叠，加权平均生成出来的公共纹理 $T^{(1)}$ 长出了**两个半亮的鬼影峰**（一个在 `0 m`，一个就在帧 1 自己所在的 `0.80 m`！）。随后进入 M 步，帧 1 看见 $T^{(1)}$ 在自己当前位置附近就有一个“回声峰”，根本找不到把白线往 `0 m` 拉的有效梯度；加上边界和曝光项的耦合，跑完 15 轮后位置不仅没收敛到 `+0.80 m`，反而反向漂到了 **`−0.2861 m`**！

这个极简对照实验直接揭示了 `p13_joint.py` 在真实稀疏抓拍上的三大脆弱点：
1. **局部极小与重影自锁**：一旦上游 SfM 或 GPS+VO 给出的初值误差超过路面标线的特征宽度，E 步的加权平均就会“记录下错位本身”，形成双峰回声，梯度优化彻底失效。
2. **高自由度形变吸收几何错误**：L01 真实优化中，16 轮训练损失从 `26.063` 降到 `11.469`，同批训练图上的前后摄标线残差中位数压到 `6.0 cm`（p90 `24.3 cm`）。但不要忘记，这次优化打开了 `--nonrigid 6x4`（每张图 48 个自由像素位移控制点）和逐帧曝光场！二维像素橡皮泥完全可以靠拉扯图像把错位的标线“硬拽到一起”，让训练损失变得极低，却并未真正修好三维相机位姿。
3. **数值发散与 NaN 传播**：在弱覆盖区或强过曝/阴影边缘，如果增益项 `exp(loga) * V * exp(shad * S)` 失去有效正则约束，或分段外推产生非有限值，除数过小或无效采样会在反向传播与下游 `p20`/`p14` 中引发不可逆的 NaN 崩溃。

---

## 3. p14_render.py 多频段融合与视角选择：清晰度与接缝的权衡

`p13_joint.py` 输出的是优化好的参数集 `joint_NS.npz`（4 cm 训练网格），真正生成最终 **2 cm/px** 高清路面瓦片的是 [p14_render.py](/notes/internship/code/8829-p14_render.py.html#L1)。

拿到多张经过去曝光还原的照片后，如何把它们合成一张既清楚、又没有明暗拼接斑块的地面图？最朴素的办法是单频段距离加权平均（`--bands 1`），但它有一个死结：
- **权重平缓（如幂次 1~2）**：不同照片之间的明暗色调过渡很顺滑，但远处的模糊像素和残余 5~10 cm 错位会被全部混进来，把白色标线糊成重影；
- **权重极陡（如幂次 6~8）或每像素硬挑一张（Winner-Takes-All）**：每一小块都只来自最近、最清楚的那张照片，标线锐利无比，但两张照片交界处会暴露出刺眼的亮度阶跃和几何断茬！

### 3.1 `p14_render.py` 的两频段分解 + α-扩展图割挑图

为了打破这个两难，实际全线调用开启了 `--bands 2 --lowpow 1 --pow 6 --sigma 8 --low_shadow 0.02 --low_rear 0.15 --low_nomarks 18 --seam --feather_m 1.0 --margin_px 100`（[p14_render.py 第 308–414 行](/notes/internship/code/8829-p14_render.py.html#L308)）：

1. **高低频分离**（`L310–L356`）：每张照片先在 `2 cm` 瓦片（四周多算 `margin_px = 100` 即 2 m 边缘，消除块边界割裂）上做掩膜内归一化高斯模糊（$\sigma = 8\text{ px} = 16\text{ cm}$），拆出代表大尺度光照/沥青基调的**低频图 $L_k$** 与代表标线锐边/颗粒细节的**高频图 $H_k = \widetilde C_k - L_k$**。
2. **白漆不进低频（`--low_nomarks 18`）**（`L318–L347`）：在算单帧低频 $L_k$ 之前，先把比 50 cm 局部背景亮 18 灰度以上的细长条纹（通过 61 px 形态学开运算把宽大迎光亮斑排除在外，只扣宽度 ≤ 45 cm 的白漆标线）从低频掩膜里挖空！这样**标线的全部能量都被迫进入高频层**，由下游图割只挑唯一一张照片画出来，彻底杜绝了“高频只画一条线，低频却混出一团灰白重影光晕”的顽疾。
3. **低频宽权平滑融合**（`L357–L358`）：低频权重用极平缓的 $(3/d)^1$，并把后摄阴影区权重压到 `0.02`、后摄整体压到 `0.15`，让整条路的明暗色彩主要由宽视野前摄平稳接管。
4. **高频 $\alpha$-扩展图割选源（`seam_select`，[L136–L200](/notes/internship/code/8829-p14_render.py.html#L136)）**：在 4 cm 网格上建立多标签马尔可夫随机场（MRF），用 `PyMaxflow` 迭代 2 轮 $\alpha$-expansion 最小化下列能量函数：

$$
E(\mathbf l) = \sum_{p} \underbrace{\Bigl[\kappa\bigl(\log w_{\max}(p) - \log w_{l_p}(p)\bigr) + \lambda_{\text{shad}} S_{l_p}(p)\Bigr]}_{\text{数据项 }D(p, l_p)\text{：偏好近处高分辨率、避开本车阴影}}
\;+\;
\sum_{(p,q)\in \mathcal E}\mathbb 1[l_p \neq l_q]\underbrace{\Bigl(\|H_{l_p}(p) - H_{l_q}(p)\|_1 + \|H_{l_p}(q) - H_{l_q}(q)\|_1 + c_0\Bigr)}_{\text{接缝项：把切换线藏进高频差异最小的平滑沥青区}}.
$$

图割算出最优标签图后，再上采样回 2 cm，对每张照片的独热掩膜做 $\sigma = 1.5\text{ px}$ 高斯羽化，与宽权低频重新相加（$C = L_{\text{blend}} + H_{\text{seam}}$），最后裁回 1000×1000 写出 RGBA PNG。

### 3.2 与 L23 局部诊断的“最佳原始分辨来源”有何区别？

8829 首页 L23 局部实验使用的诊断渲染脚本 `render_L23_reference_road_plane.py` 则刻意**关闭了图割平滑与色调混合**，直接对比两个极端策略：
- **等权融合（`equal_weight_blend`）**：把所有覆盖同一平面格子的照片像素直接算术平均——任何几何错位都会诚实地暴露成双影；
- **最佳原始分辨来源（`best_resolved_source`）**：对每个地面格子，计算“路面平面坐标（米）→ 原图像素坐标（px）”的 $2\times 2$ 局部雅可比矩阵 $J_{\text{plane}\to\text{img}}$，选取使其**最小奇异值 $\sigma_{\min}(J)$ 最大**（等价于每原图像素在地面上的最大拉伸足迹最小！）的那一张照片直接填色。

物理上，选 $\max \sigma_{\min}(J)$ 衡量的是**纯几何条件下的真实光学分辨能力**，完全不借助颜色美化、低频混合或图割藏缝。它像一面照妖镜：哪里原片分辨率够、哪里切换源就跳色、哪里标线跨接缝错开半格，全都原形毕露。

---

## 4. 逐图精读 7 张真实诊断图：怎样判断“拼得清楚”还是“几何真对”？

下面这 7 张全部来自 8829 首页 `releases/20261023-194508/` 的真实诊断输出（样本已明确从 L01 row 404 切换至 **L23 出口黄方格禁停区**：row `6711, 6714, 6716, 6718, 6722, 6724`）。把 7 张图按诊断链条排成一课，就能学会如何在实际项目中阅读几何验算证据。

### 4.1 先看原始输入：稀疏步长、动态遮挡与透视压缩

![8829 现有原始网格照片组](/notes/internship/media/8829-raw_grid_rows.jpg)

*图 1：L23 出口连续三张真实前摄抓拍原图（左上红字分别为行号 `6718`、`6722`、`6724`）。请重点观察三个决定重建上限的物理事实：（1）采样极其稀疏——`6718` 还在白箭头后方、`6722` 已经一头扎进黄方格禁停区、`6724` 又推进了数米；（2）动态遮挡明显——左侧一辆深灰色轿车在 `6718` 和 `6722` 中挡住了大片黄方格与斑马线，到 `6724` 才驶离；（3）强烈的透视缩短——远处的交叉黄线在原图里被压成扁平细线，纵向像素密度远不如横向。*

### 4.2 再看覆盖与真实分辨率账本：2.5 cm 输出网格 ≠ 处处都有 2.5 cm 原图信息

![已有局部覆盖比较](/notes/internship/media/8829-coverage_comparison.jpg)

*图 2：同一训练拟合平面（采样步长 `0.025 m`，局部范围 $x \in [-4, 4]\text{ m}, y \in [-8, 18]\text{ m}$）上的覆盖对比。左栏仅用前 4 张局部照片（`6711/6714/6716/6718`），上方黄方格因距离过远明显模糊拉毛，且左上角因灰车遮挡留出一大块白色空洞；右栏叠加了后两张既有位姿照片（`6722/6724`，注意其位姿保持 `poses_unchanged=true` 未重优化），上方黄方格瞬间变得锋利清晰，但同时在弧形边界处暴露出清晰的亮度跳变与黄线接缝小台阶。*

查阅该实验对应的真实 manifest 统计数字，最能破除“高分辨率网格 = 高分辨率图像”的错觉：6 张图总覆盖面积 `147.09 m²`，至少双视图重叠面积 `114.24 m²`，最佳来源每原始像素的地面足迹中位数为 `3.94 cm`（p90 达 `9.35 cm`），**真正达到 `≤ 2.5 cm / 原始像素` 的区域仅有 `27.11 m²`**（不到总面积的五分之一！）。把输出瓦片插值成 2 cm 或 2.5 cm 不会凭空生出光学细节。

### 4.3 核心视觉对比：等权混合 vs 最佳来源选择

![相同局部实验的等权融合结果](/notes/internship/media/8829-equal_weight_blend.jpg)

![现有局部实验的一张较清楚来源结果](/notes/internship/media/8829-best_resolved_source.jpg)

*图 3（上：`equal_weight_blend`）与图 4（下：`best_resolved_source`）使用**完全相同的 6 张照片与完全相同的候选几何**，唯一差别是像素合成规则！*

把两张图放在一起细看，就能体会工程评测最核心的一课：
- 在**等权融合图**里，中部黄方格交叉区和白色导向箭头边缘出现了肉眼可见的**柔化重影与双线残影**——这是因为多帧之间的残余几何误差加上远近分辨率差异被直接平均掉了，虽然弧形曝光过渡略柔和一些，但错误藏不住；
- 在**最佳来源选择图**里，每一块区域的黄线和沥青颗粒都陡然变得锐利清晰，几乎没有双影——但这**并不是因为几何变准了**！只是每个像素硬挑了一张最近原图，于是原本被平均成重影的误差，立刻转化成了**弧形切缝两侧的明暗阶跃和黄线错茬**（仔细看中上部最粗那道弧形接缝处，斜向黄线在过缝时有一小截错位）。

结论振聋发聩：**图像看起来更锐利，绝不等于几何已经修准；单靠“换挑图策略”或“加图割羽化”，可以把几何错位藏起来，却从未消除它。**

### 4.4 独立几何体检：8 个黄方格交点的标注核查与留一交叉验证

既然训练损失和拼图清晰度都不能证明几何正确，唯一有说服力的办法就是在**未参与拟合的对应点**上做留出评测。L23 诊断在 `row 6722` 与 `row 6724` 共见的黄方格禁停区手工标注了 8 个网格交点（`#0` 至 `#7`）：

![已保存的对应点审查图](/notes/internship/media/8829-correspondence_review.jpg)

*图 5：`row 6722`（上）与 `row 6724`（下）上 8 个黄方格交点 `#0–#7` 的全局空间分布。交点横跨近、中、远三段透视深度，左右覆盖整条车道宽度，便于同时检验平面倾角与相机位姿误差。*

![8829 留出交点中心切片核查](/notes/internship/media/8829-center_patch_review.jpg)

*图 6：16 格 `center_patch_review` 逐点放大切片（上两行 `6722 #0–#7`，下两行 `6724 #0–#7`，红十字 `+` 为标注坐标）。把每个标注点单独放大出来接受审查，是极其严谨的科研习惯：可以看到近处点（如 `6724 #0, #1, #5`）两条宽黄漆交叉中心较清晰，而远处大斜视点（如 `6722 #3, #4, #7`）黄线被压扁、边缘发灰，人工点选本身存在约 `±2 px` 的读数不确定性——且寻点时曾参考既有投影辅助，因此报告诚实地声明这并非完全盲测。*

在这 8 个交点上执行 **留一交叉验证（Leave-One-Out, LOO）**：每次只用 7 个点拟合模型、拿剩下的第 8 个点测去畸变目标图上的像素重投影误差，循环 8 折，比较四种几何自由度方案：

![已保存的留出交点诊断](/notes/internship/media/8829-heldout_intersections.jpg)

*图 7：四种几何模型在 8 个留出交点上的误差向量图（红圈为标注位置，青色 `+` 为留一预测位置，白色短线为预测误差）。*

将图 7 顶栏与实验结果表汇总如下：

| 模型假设 | 优化的自由度 | 留一误差中位数（px） | 留一误差 P90（px） | 从误差向量图读出的物理结论 |
|---|---|---:|---:|---|
| `existing_pose_plane` | 无新增拟合（现有位姿 + 平面） | `8.3547` | `12.2787` | 全部 8 个青色 `+` 系统性偏向右上方，证实当前几何存在系统残差 |
| `plane_only` | 固定位姿，只重新拟合道路平面 | `5.0290` | `9.0403` | 中位误差降约 40%，说明局部路面平面法向/高度确实存在偏差 |
| **`pose_only_regularized`** | 固定平面，带正则只微调相机位姿 | **`3.3091`** | `9.3140` | 留一中位数最佳，内区各点白线明显收短，提示相对位姿误差占比更大 |
| `direct_H` | 无物理约束，直接拟合 8 自由度单应矩阵 $H$ | `6.6477` | **`23.5432`** | **看右下角 `#1` 点！** 留出边界点 `#1` 时预测直接飞偏左侧 **`52.6 px`**，是无约束二维形变过拟合外推崩溃的典型教科书案例 |

把图 7 的 `direct_H` 和前文 `p13_joint.py` 里的 `--nonrigid 6x4` 联系起来，整篇 8829 的主线就彻底贯通了：**自由度越不受三维刚体物理约束，在训练点上拟合得越漂亮，在留出区或边界外推时崩得就越惨。** 也正因为这次诊断仅覆盖 L23 一对图片、留一误差仍达 3.3–9.3 px 且上游清理重跑遭遇 NaN 失败，发布清单才始终如实保留 `publishable=false`、`experimental=true` 和 `geometry_accepted=false`。把“问题尚未闭环”清清楚楚地摆在首页，比用一张精修局部图宣布全线验收，含金量高得多。

<details>
<summary>思考题：既然 `p13` 的训练损失从 26.06 降到 11.47，为什么仍不能凭它宣布 8829 几何验收通过？</summary>

原因有三：（1）该损失是参与拟合的同一批训练视图之间的内部光度残差，不是独立留出对应或外部测绘真值；（2）全线开启了逐帧曝光、暗角、阴影以及每张图 6×4 的非刚性像素形变网格，外观和二维形变可以共同吸收真正的三维位姿误差；（3）24 段合并时还经过 `p20` 的段间线性形变和 `p14` 的图割隐藏接缝，局部单段训练损失无法涵盖跨段几何跳变。

</details>

---

## 源码课：从公式回到真实文件

下面是可离线阅读的带行号代码快照（采集于 2026-11-09）。阅读参数默认值时，务必同时对照本文第 1、2 节核实过的线上真实调用参数。

| 文件 | 原路径 / 快照 | 长度 | 核心职责 |
|---|---|---|---|
| [prepare_clean_inputs.py](/notes/internship/code/8829-prepare_clean_inputs.py.html) | `/home/yjl/crack/snap1012/build/prepare_clean_inputs.py` | 64 行 | 隔离清洗编排、`image_keep`/`gps_keep` 分离、`row_manifest.csv` 审计记录 |
| [run_clean_pipeline.py](/notes/internship/code/8829-run_clean_pipeline.py.html) | `/home/yjl/crack/snap1012/build/run_clean_pipeline.py` | 168 行 | 24 段隔离状态机、SHA-256 冻结、SfM→GPS+VO 自动回退、`.done.json` 续跑 |
| [p13_joint.py](/notes/internship/code/8829-p13_joint.py.html) | `/home/yjl/crack/snap1012/build/p13_joint.py` | 619 行 | 逆向采样 `observe`、闭式 E 步 `update_T`、M 步 Charbonnier+Adam、旋转中心约定 |
| [p14_render.py](/notes/internship/code/8829-p14_render.py.html) | `/home/yjl/crack/snap1012/build/p14_render.py` | 425 行 | 两频段低频去标线融合、4 cm $\alpha$-扩展图割 `seam_select`、段修正反变换 `xf_inv` |

### 片段一：隔离清洗与 `image_keep` / `gps_keep` 解耦

原文件定位：[prepare_clean_inputs.py 第 32–59 行](/notes/internship/code/8829-prepare_clean_inputs.py.html#L32)。去重掩膜只关掉重复行的图像开关 `photo["ok"]`，而把时间倒退过滤结果单独保存为 `gps_keep`，避免把有价值的导航坐标误删。

```python
    dup = np.load(clean / "duplicate_mask.npz")
    time = np.load(clean / "time_mask.npz")
    photo = {k: v.copy() for k, v in np.load(source / "work/q01_photo.npz", allow_pickle=True).items()}
    old = {k: v.copy() for k, v in np.load(source / "work/q04_dups.npz").items()}
    photo["ok"] = np.where(dup["keep"], photo["ok"], 0)
    np.savez_compressed(work / "q01_photo.npz", **photo)
    # 保留旧版近似去重作为独立补充判据
    old["dup"] |= dup["duplicate"]
    np.savez_compressed(work / "q04_dups.npz", **old)
    rows = read_rows(a.csv)
    eligible = dup["keep"] & ~old["dup"] & (photo["ok"] == 1)
    # 只复用逐图分割, 绝不复用旧位姿或联合优化模型
    shutil.copytree(source / "work/seg", work / "seg", dirs_exist_ok=True)
    missing = [i for i, r in enumerate(rows) if eligible[i] and not (work / f"seg/ch{r['channel']}/r{i:05d}.png").is_file()]
    (clean / "missing_seg_rows.txt").write_text("".join(f"{i} {rows[i]['channel']}\n" for i in missing))
```

### 片段二：24 段单段重建与 SfM 不足自动回退

原文件定位：[run_clean_pipeline.py 第 112–135 行](/notes/internship/code/8829-run_clean_pipeline.py.html#L112)。注意第 120 行的回退判据，以及第 130–132 行实际传给 `p13_joint.py` 的参数组合（`--no_height --zbase contact --nonrigid 6x4`）。

```python
            def reconstruct(chunk, worker):
                tag, lo, hi = chunk; lo, hi = int(lo), int(hi); out = work / tag
                update('segments', tag, dict(state='sfm', rows=[lo, hi]))
                step('p02_' + tag, pg, 'p02_sfm.py', ['--rows', lo, hi, '--tag', tag, '--only', 'front', '--noprior'], output=out / 'frames.json')
                step('p19_' + tag, pg, 'p19_galign.py', [tag], output=out / 'gal_poses.npz')
                gal = np.load(out / 'gal_poses.npz'); count = len(gal['names']); gal.close()
                frames = json.loads((out / 'frames.json').read_text())['frames']
                model = 'gal'
                if count < max(12, .5 * len(frames)):
                    motion.result()
                    step('p18_' + tag, pg, 'p18_gpsvo.py', [tag, lo, hi], output=out / 'aligned_poses.npz')
                    model = 'aligned'
                segmentation.result()
                update('segments', tag, dict(state='rear_registration', model=model, sfm_registered=count, source_fronts=len(frames)))
                step('p05_' + tag, pg, 'p05_ortho.py', [tag, '--model', model, '--name', 'v2f', '--cams', 'front', '--seg', work / 'seg', '--pow', 8, '--frange', '4.5,14'], output=out / 'ortho_v2f/index.json')
                step('p09_' + tag, pg, 'p09_rearreg.py', [tag, 'v2f', model], output=out / 'rear_shift.npz')
                with gpu_locks[worker]:
                    update('segments', tag, dict(state='joint_optimization', model=model))
                    step('p13_' + tag, pt, 'p13_joint.py', [tag, 'NS', '--model', model, '--iters', 16, '--hres', 2.0,
                         '--no_height', '--zbase', 'contact', '--zb_prior', 'roll', '--zb_ridge', 4,
                         '--nonrigid', '6x4', '--lam_nr', .3], gpu=args.gpus[worker], output=out / 'joint_NS.npz')
                    step('p14_' + tag, pt, 'p14_render.py', [tag, 'NS', 'v7', *render_args], gpu=args.gpus[worker], output=out / 'ortho_v7/index.json')
```

### 片段三：可微投影 `observe`、E 步闭式 `update_T` 与 M 步交替循环

原文件定位：[p13_joint.py 第 380–385 行](/notes/internship/code/8829-p13_joint.py.html#L380)、[第 417–443 行](/notes/internship/code/8829-p13_joint.py.html#L417) 与 [第 480–496 行](/notes/internship/code/8829-p13_joint.py.html#L480)。把第 383 行的相机中心旋转公式、第 429 行的曝光反演、第 442 行的闭式加权平均和第 494 行的 Charbonnier 损失逐句对照第 2 节的公式即可完全打通。

```python
def observe(vi, ii):
    r, ch, fi = views[vi]
    u, v = project(vi, ii)
    g = torch.stack([(u + 0.5) / IMG_W * 2 - 1, (v + 0.5) / IMG_H * 2 - 1], -1)[None, :, None, :]
    I = Fnn.grid_sample(imgs[vi][None].float(), g, mode="bilinear", align_corners=False)[0, :, :, 0].T     # N×3
    V = torch.exp(Fnn.grid_sample(vig[0 if ch == 2 else 1][None], g, mode="bilinear", align_corners=True)[0, 0, :, 0])
    S = Fnn.grid_sample(shadows[vi][None].float(), g, mode="bilinear", align_corners=False)[0, 0, :, 0]
    gain = torch.exp(loga[vi])[None] * V[:, None] * torch.exp(shad[vi][None] * S[:, None])
    add = bb[vi][None]
    if args.glare_grid:
        add = add + Fnn.grid_sample(bgrid[vi][None], g, mode="bilinear", padding_mode="border", align_corners=True)[0, :, :, 0].T
    pred = (I - 10.0 * add) / gain       # bb 以 10 个灰度为单位
    valid = (u > 1) & (u < IMG_W - 2) & (v > OSD_ROWS + 3) & (v < IMG_H - 2)
    return pred, valid


def update_T():
    with torch.no_grad():
        acc = torch.zeros((NT, 3), device=dev); ws = torch.zeros(NT, device=dev)
        for vi in range(NV):
            ii, w = samp[vi]
            pred, ok = observe(vi, ii)
            ww = w * ok
            acc.index_add_(0, ii, pred * ww[:, None]); ws.index_add_(0, ii, ww)
        return acc / ws.clamp_min(1e-6)[:, None], ws


# 外层 E/M 交替循环核心（第 480-496 行）
for it in range(args.iters):
    T, ws = update_T()
    for st in range(args.steps):
        opt.zero_grad()
        tot = 0.0
        for vi in range(NV):                      # 逐张反传, 避免显存溢出
            ii, w = samp[vi]
            if args.sub < 1:
                ks = torch.rand(len(ii), device=dev) < args.sub
                ii, w = ii[ks], w[ks] / args.sub
            pred, ok = observe(vi, ii)
            res = pred - T[ii]
            l = ((torch.sqrt(res * res + 4.0) - 2.0).sum(1) * w * ok).sum() / WTOT
            l.backward(); tot += float(l)
```

### 片段四：4 cm 图割挑图与段修正 NaN 崩溃点

原文件定位：[p14_render.py 第 147–184 行](/notes/internship/code/8829-p14_render.py.html#L147) 与 [第 223–228 行](/notes/internship/code/8829-p14_render.py.html#L223)。上半段展示了清晰度数据项 `D` 与 $\alpha$-扩展子模图割构造；下半段第 227 行就是 10 月 28 日隔离重跑遇到 `chunkfix_NS.json` 中 `NaN` 时的真实抛出位置。

```python
    # seam_select 核心数据项与平滑边权重（第 147-175 行节选）
    D = torch.where(VAL, args.seam_k * (LW.max(0).values[None] - LW) + args.seam_shadow * SH, torch.full_like(LW, BIG))
    lab = D.argmin(0)
    # ... 针对每个候选标签 a 构造二元图割能量 ...
    for (p_, q_, wE) in ((pR, qR, wR), (pD, qD, wD)):
        lp, lq = lab[p_], lab[q_]
        A = (S(lp, lq, p_) + S(lp, lq, q_)) * (lp != lq) + args.seam_c0 * (lp != lq)
        B = (S(lp, aa[p_], p_) + S(lp, aa[p_], q_)) * (lp != a) + args.seam_c0 * (lp != a)
        C = (S(aa[p_], lq, p_) + S(aa[p_], lq, q_)) * (lq != a) + args.seam_c0 * (lq != a)
        u.index_add_(0, p_, C - A); u.index_add_(0, q_, -C)
        wE[p_] = (B + C - A).clamp_min(0)

# 段修正坐标枚举瓦片：一旦 xf_fwd 返回 NaN, 第 227 行即抛出 ValueError
for e, n in dtree.data:
    e, n = xf_fwd(e, n)
    for de in (-args.lat, 0, args.lat):
        for dn in (-args.lat, 0, args.lat):
            tiles.add((int(math.floor((e + de) / 20)), int(math.floor((n + dn) / 20))))
```

[返回专栏总览](/notes/internship-00-overview/) · [上一篇：8828 1012 独立底图](/notes/internship-8828/) · [下一篇：8831 原始投影对照](/notes/internship-8831/) · [下载可编辑图解](/notes/internship/editable-diagrams.zip)

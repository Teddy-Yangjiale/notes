---
title: "8824：交通标志在三维空间中的位置，是怎样算出来的？"
date: 2026-11-09
updated: 2026-12-08
summary: "从 0907 资产检测框与 P0 米制位姿出发，完整拆解 8824 四阶段流水线与 8834 隔离实跑验收；辨析 R_cw 旋转方向、地面求交的坡度/高度敏感性、悬空多视三角化正交投影正规方程、前向极点退化与条件数、Huber IRLS 抗坏框迭代，并严密复盘 2026-10-08 时钟与高度审计边界。"
tags: ["实习", "资产定位", "三角化", "Huber IRLS", "几何核验"]
series: "internship"
order: 6
shortTitle: "8824：道路资产三维定位"
---

## 0. 先把“2D 检测”与“3D 定位”分开，再看 8824 的真实边界

目标检测器（TSR，Traffic Sign Recognition）能在一张 1920×1080 照片里画出一个矩形框，告诉你“这里有一块人行横道标志”或“这里有一个路面箭头”，但它输出的只是**二维像素坐标**。8824（`/home/yjl/asset8824`，与 8820/8821/8822 使用的 0924 裂缝数据无关，本分支使用 **0907** 采集路线）要回答下一个更难的问题：**这块标志在真实三维道路坐标系（米制 ENU 与 WGS-84 经纬度）中究竟挂在什么位置？**

![8824 资产盘点总览的真实界面截图](/notes/internship/media/8824_overview.jpg)

*图 0-1：8824 资产盘点三维查看器总览。顶栏汇总了当前台账规模：`0907 · 路线 2.26 km · 帧 1101 · 资产 92（入库 81，需复核 10）· 点云 7.4M 点`。左栏是资产列表、中央是点云与三维资产标记、右栏是对应原始照片与定位核验指标。*

### 0.1 为什么要推翻旧台账重算？

在 8824 之前，项目已有一份 2026-09-08 生成的旧资产台账（`assets_final.parquet`）。之所以必须全部重算，原因见 [README.md 第 8 行](/notes/internship/code/8824-README.md.html#L8)：
- 当时的上游 SfM 位姿出现高达 **749×** 的尺度漂移，无法直接做多视三角化；
- 旧台账被迫对 51 个离地资产改用“**国标尺寸先验 + 抓拍 GPS**”（查国标牌面尺寸，按检测框像素高度反推距离），对 41 个贴地资产用“IPM + 抓拍 GPS”；
- 事后查明那份抓拍 GPS 存在严重冻结（**38.5%** 的相邻记录经纬度完全重复，与真实位移相关性仅 `+0.338`，而速度列相关性达 `+0.902`），叠加尺寸先验选错，导致旧台账 81 个入库资产里高达 **41 个（51%）需人工复核**，经验散布达 **1.48 m**。

随着上游 **P0** 模块（`/home/yjl/p0_pose`）通过“RTS 速度/GNSS 卡尔曼平滑 + 150 m 分窗增量 SfM + 路面落差众数尺度估计 + 31 窗 Sim(3) 位姿图融合”产出了局部米制 ENU 相机位姿，8824 终于可以彻底抛弃容易出错的国标尺寸表，直接用**多视几何**把 92 条资产轨迹放进三维空间。

### 0.2 四阶段流水线、上游数据契约与 8834 隔离实跑验收

8824 本身是一条清晰、轻量的 CPU 四阶段定位与发布流水线（图 0-2），建立在若干上游只读产物之上：

![8824 端到端数据流与四阶段流水线](/notes/internship/figures/8824.png)

*图 0-2：8824 四阶段主流程与上游依赖。注意 P2 平面扫描深度图仅用于生成环境点云和 `a2` 的近邻支持检查；**`a1_locate.py` 定位资产时并不读取深度图**。*

| 阶段 / 上游对象 | 核心文件与真实规模（独立复核实证） | 职责与输出契约 |
|---|---|---|
| 上游感知与跟踪 | 0907 帧 **1101 张**（1920×1080）；`proposals.parquet` **1398 条**；`tracks_v2.parquet` **92 条**（含 891 条逐帧观测） | 提供跨帧资产编号 `track_id` 与每帧检测框；`a1` **不使用**其中的旧 `pos_x/y/z` 坐标 |
| 上游 P0 / P1 / P2 | `poses_p0.jsonl`（1101 帧米制 `R, t, C`）；`mvs_cloud.npz` **4,208,501 点**；`road_cloud_hi.npz` **9,548,338 点** | 提供每帧米制位姿与两套环境/路面三维点云 |
| **s01 · `a1_locate.py`** | 8834 实跑耗时 **1.0 s** $\to$ `outputs/assets3d.parquet`（**92 / 92 全部定位，0 跳过**） | 离地 51 个做 Huber 多视三角化；贴地 30 个 + 立地 11 个做射线—路面求交 |
| **s02 · `a2_verify.py`** | 8834 实跑耗时 **2.01 s** $\to$ 覆写 `assets3d.parquet` 并生成 `verify.json` | 4 维核验与 3/2/1 质量分级：**37 / 45 / 10**；入库 **81**，需复核 **10（12%）** |
| **s03 · `a3_tiles.py`** | 8834 实跑耗时 **2.01 s** $\to$ **145 块** 40 m 瓦片，合计 **7,390,985 点**（约 111 MB） | 合并全量 MVS 点与路面高精点每 3 取 1，丢弃 $<60$ 点的碎片瓦片 |
| **s04 · `a4_site.py`** | 8834 实跑耗时 **0.5 s** $\to$ `site/data.json`（约 0.2 MB） | 挑选最佳展示照片，打包台账、保留观测框、相机外参与路线供 3D/2D 网页读取 |

在控制台 **8834** 的历史隔离实跑验收记录（`run-20261124-563d7324da`，2026-11-24 在独立工作目录与 Landlock ABI 8 写入沙箱中顺序执行 `a1 → a4`，总计约 5.5 秒）中，生成的 `data.json` 与 `tiles.json` 与当前 8824 线上部署文件**逐字节完全一致**。

但我们必须把**证据边界**划清：**这只闭合了“已有检测候选 + tracks + P0 位姿 + 点云 $\to$ 定位/核验/瓦片/台账”的后半段**；上游“从最原始视频抽帧去畸变”以及“批量生成 1101 帧 TSR JSONL 与 1398 条 proposals”的当次批处理命令并未闭合在 8834 配方内（`a1–a4` 几秒跑完绝不意味着整套原始视频三维重建只需要几秒）。

---

## 1. 坐标系、内参阶段与 `R_cw` 方向避坑指南

读 8824 几何代码前，有两个最容易踩的“符号与参数坑”，必须先立规矩。

### 1.1 两套不能混用的相机内参

0907 数据链路里存在两份长得很像的内参：
- **原始畸变标定**（`calibration_0907.json`）：$f_x \approx 1222.76\text{ px}$、$f_y \approx 1217.53\text{ px}$，带有径向与切向畸变系数；
- **下游去畸变针孔内参 $K$**（8824 `config.py` 与 P0/P1/P2 实际使用，对应已去畸变的 1920×1080 图像）：

$$
K =
\begin{bmatrix}
993.874652 & 0 & 971.661549 \\
0 & 1143.848092 & 533.772726 \\
0 & 0 & 1
\end{bmatrix}.
$$

由于去畸变重投影改变了有效焦距与纵横比（注意 $f_x \approx 993.87$ 与 $f_y \approx 1143.85$ 相差约 15%），后续所有反投影射线与像素重投影都必须使用去畸变后的这套 $K$，**绝不能把原始 `calibration_0907.json` 里的 `1222.76` 直接代进来**。

### 1.2 `R_cw` 到底是谁乘谁？读源码必做的两步自检

不同代码分支对旋转矩阵变量名的习惯并不统一：在 8826 笔记里常见 `c2w`（camera-to-world），而在 8824 的 [geom.py 第 40–95 行](/notes/internship/code/8824-geom.py.html#L40) 中，参数名写的是 `R_cw`，它表示 **world-to-camera（世界系 $\to$ 相机系）**。世界系采用局部米制 ENU（东、北、上），相机系采用标准视觉约定（$x$ 向右、$y$ 向下、$z$ 向前），相机光心在世界系中的坐标记为 $\mathbf C \in \mathbb R^3$。

检验矩阵方向**永远不要靠背名字，而要看代码里实际的乘法**：

**① 重投影 `reproject()`（[geom.py 第 90 行](/notes/internship/code/8824-geom.py.html#L90)）**：把世界点 $\mathbf X$ 变到相机系：

$$
\mathbf X_c = R_{cw}(\mathbf X - \mathbf C), \qquad
\begin{bmatrix} u \\ v \end{bmatrix} = \frac{1}{X_{c,z}} \begin{bmatrix} f_x X_{c,x} + c_x X_{c,z} \\ f_y X_{c,y} + c_y X_{c,z} \end{bmatrix}.
$$

只有当 $R_{cw}$ 是 world $\to$ camera 时，右乘世界差分向量 $(\mathbf X - \mathbf C)$ 才能落入相机系（且 $\mathbf t = -R_{cw}\mathbf C$）。

**② 反投影生成世界射线 `ray()`（[geom.py 第 40–44 行](/notes/internship/code/8824-geom.py.html#L40)）**：先用 $K^{-1}$ 把像素变成相机系方向 $\mathbf r_c = K^{-1}[u, v, 1]^T$，再用**转置** $R_{cw}^T$（camera $\to$ world）旋回世界系并单位化：

$$
\mathbf r_c = K^{-1}\begin{bmatrix} u \\ v \\ 1 \end{bmatrix}, \qquad
\mathbf d = \frac{R_{cw}^T \mathbf r_c}{\|R_{cw}^T \mathbf r_c\|_2}, \qquad
\mathbf X(\lambda) = \mathbf C + \lambda \mathbf d \quad (\lambda > 0).
$$

**快速自检口诀：** 把由 `ray()` 构造的线上任意点 $\mathbf X = \mathbf C + \lambda R_{cw}^T \mathbf r_c$ 代回 `reproject()`，得到 $\mathbf X_c = R_{cw}(\lambda R_{cw}^T \mathbf r_c) = \lambda \mathbf r_c$，正交矩阵 $R_{cw} R_{cw}^T = I$ 恰好抵消，像素重投影误差恒为 0！只要乘反了方向，重投影立刻飞出画面。

### 1.3 不同类型资产如何从检测框取锚点像素？

`a1_locate.py`（[第 18–37 行](/notes/internship/code/8824-a1_locate.py.html#L18)）按语义类别把 92 条轨迹分进三种几何形态，再调用 `anchor_uv()`（[geom.py 第 27–37 行](/notes/internship/code/8824-geom.py.html#L27)）从检测框 $(x_0, y_0, x_1, y_1)$ 中提取代表像素 $(u, v)$：

| 几何形态 `kind` | 包含类别与 0907 数量 | 锚点 $(u, v)$ | 几何分支与物理依据 |
|---|---:|---|---|
| `flat`（贴地） | 路面标线/箭头（**30 个**） | 框中心 $\big(\frac{x_0+x_1}{2},\; \frac{y_0+y_1}{2}\big)$ | 标线平铺在地面，中心即路面代表点 $\to$ 射线求交 |
| `standing`（立地） | 锥桶、施工牌等地面设施（**11 个**） | 框底边中点 $\big(\frac{x_0+x_1}{2},\; y_1\big)$ | 物体立在地面，**底边**才接触路面 $\to$ 射线求交 |
| `off`（悬空） | 交通标志 39、信号灯 11、电子眼 1（**51 个**） | 框中心 $\big(\frac{x_0+x_1}{2},\; \frac{y_0+y_1}{2}\big)$ | 悬空离地无平面高度先验 $\to$ 多视三角化 |

这里隐含一个常被忽略的精度上限：**检测框中心并不是严格固定的物理角点**。一旦部分遮挡、透视变形或检测器抖动导致框的大小伸缩，每帧取出来的中心像素就会在物理牌面上轻微游走，这也是框级三角化精度天花板的重要来源。

---

## 2. 地面与立地资产：单射线求交、MAD 筛点与坡度/高度误差推导

### 2.1 局部水平路面求交与 MAD 稳健聚合

对 `flat` 与 `standing` 两类共 41 个资产，只要一条朝下的世界射线，就能与假定的局部水平路面求交（`ground_intersect()`，[geom.py 第 47–54 行](/notes/internship/code/8824-geom.py.html#L47)）。每一帧的局部路面高程取相机高度减去固定常数 $h = \texttt{CAM\_HEIGHT\_M} = 1.60\text{ m}$：

$$
z_{\text{road},i} = C_{iz} - h, \qquad
t_i = \frac{z_{\text{road},i} - C_{iz}}{d_{iz}} = \frac{-h}{d_{iz}}, \qquad
\mathbf X_i = \mathbf C_i + t_i \mathbf d_i.
$$

代码执行三道几何拦截：
1. 拒绝水平或朝上射线：$d_{iz} \ge -10^{-9}$ 返回 `None`；
2. 拒绝交点在相机身后：$t_i \le 0$ 返回 `None`；
3. 拒绝极远擦地观测（[a1_locate.py 第 63 行](/notes/internship/code/8824-a1_locate.py.html#L63)）：沿射线距离 $t_i > \texttt{MAX\_RANGE\_M} = 60\text{ m}$ 直接舍弃。

同一个标线在连续多帧中得到交点集合 $\{\mathbf X_1, \dots, \mathbf X_m\}$（至少 `MIN_OBS = 2` 个）。为了防止某一帧远距误检框拉偏均值，`a1_locate.py`（[第 68–79 行](/notes/internship/code/8824-a1_locate.py.html#L68)）采用**中位数预筛 + MAD 门限**：

$$
\mathbf m = \operatorname{median}_i(\mathbf X_i), \qquad
\text{dev}_i = \|\mathbf X_i - \mathbf m\|_2, \qquad
\text{MAD} = \operatorname{median}_i(\text{dev}_i),
$$

保留满足 $\text{dev}_i < \max(3\cdot\text{MAD},\; 0.5\text{ m})$ 的内点集合 $\mathcal I$，对其求算术平均得到最终位置 $\bar{\mathbf X} = \frac{1}{|\mathcal I|}\sum_{i\in\mathcal I}\mathbf X_i$。

### 2.2 `scatter_m` 的真实数学定义与实测标线 `s0907_t0014` 验算

看清 `a1_locate.py` 第 75–76 行的实际代码，能避免一个极具迷惑性的统计口径混淆：

```python
"scatter_m": float(np.linalg.norm(P[ok] - Xf, axis=1).std()),
"spread_m": float(dev.max()),
```

**划重点：** `scatter_m` 计算的是**保留交点到均值的距离标量 $r_i = \|\mathbf X_i - \bar{\mathbf X}\|_2$ 的标准差 $\operatorname{std}(r_i)$**，而**不是**三维均方根距离 $\text{RMS} = \sqrt{\frac{1}{n}\sum r_i^2}$！如果所有落点均匀落在一个半径 0.5 m 的圆环上，每个点的 $r_i$ 都等于 0.5 m，它们的 $\text{RMS} = 0.50\text{ m}$，但 $\operatorname{std}(r_i) = \mathbf{0.00\text{ m}}$！

我们直接代入真实标线资产 **`s0907_t0014`**（3 帧观测：`CH05_006629 / 6630 / 6631`，细类为 `null`）的保存射线数据验算：

| 观测帧 | 锚点像素 $(u, v)$ | 相机中心 $C_z$ (m) | 射线垂向 $d_z$ | 射线距 $t_i$ (m) | 地面交点 $\mathbf X_i = (E, N, Z)$ (m) | 离均值距 $r_i$ (m) |
|---|---|---:|---:|---:|---|---:|
| `CH05_006629` | `(954.5, 879.0)` | 8.3407 | −0.19593 | 8.1662 | `(-3.1274, 106.6658, 6.7407)` | 0.1098 |
| `CH05_006630` | `(944.5, 903.5)` | 8.3405 | −0.21487 | 7.4462 | `(-3.1327, 106.6158, 6.7405)` | 0.0596 |
| `CH05_006631` | `(922.5, 949.5)` | 8.3407 | −0.24973 | 6.4068 | `(-3.1543, 106.3878, 6.7407)` | 0.1695 |

对这 3 个交点复算全部统计量（与保存台账差仅 $1.42\times 10^{-14}\text{ m}$）：
- 逐坐标中位数 $\mathbf m = (-3.1327, 106.6158, 6.7407)\text{ m}$，$\text{MAD} = 0.0502\text{ m}$，筛选阈值 $\max(3\times 0.0502, 0.5) = 0.500\text{ m}$，全部 3 帧保留；
- 最终均值 $\bar{\mathbf X} = (-3.1381, 106.5564, 6.7406)\text{ m}$；
- `spread_m = dev.max()` $= \mathbf{0.2291\text{ m}}$；
- 三维到中心均方根距离 $\text{RMS} = \sqrt{(0.1098^2 + 0.0596^2 + 0.1695^2)/3} = \mathbf{0.1216\text{ m}}$；
- 而页面上打印的 `scatter_m` $= \operatorname{std}([0.1098, 0.0596, 0.1695]) = \mathbf{0.0449\text{ m}}$——**比真实 RMS 小了 2.7 倍！**

因此写工程报告时绝不能把 `scatter_m` 改口写成“定位 RMSE”。

![8824 标线资产的真实查看器截图](/notes/internship/media/8824_mark.jpg)

*图 2-1：标线资产 `arrow_ur`（`s0907_t0027`，3 级）的 8824 真实界面。右侧面板显示 `射线 × 路面`，`10 / 13` 帧采用（有 3 帧被 MAD 门限或 60 m 距离门筛掉），中位观测距离 `19.3 m`，`多帧散布 0.257 m`，`最近 MVS 点 0.11 m`。*

### 2.3 相机高度偏差与路面纵坡引起的沿路距离误差推导

单射线地面求交为什么极度害怕上坡和高度标定错误？推导两条闭式公式就一清二楚：

**1. 相机高度偏差 $\Delta h$**：设真实安装高度为 $h$，代码采用 $h_{\text{est}} = h + \Delta h$，平地上前距 $y$ 的真实下倾角满足 $\tan\phi = h / y$，则估算距离为：

$$
\hat{y} = \frac{h + \Delta h}{\tan\phi} = y\left(1 + \frac{\Delta h}{h}\right)
\quad\Longrightarrow\quad
\frac{\Delta y}{y} = \frac{\Delta h}{h}.
$$

若真实高度为 $1.50\text{ m}$ 而代码硬编码 $1.60\text{ m}$（相对偏差 $+6.67\%$）：在 $y = 10\text{ m}$ 处多算 **$+0.667\text{ m}$**，在 $y = 15\text{ m}$ 处多算 **$+1.000\text{ m}$**，在 $y = 20\text{ m}$ 处多算 **$+1.333\text{ m}$**。

**2. 路面纵坡 $\alpha$（上坡 $\alpha > 0$，下坡 $\alpha < 0$）**：设车下路面高程为 0，相机在 $(0, h)$，前方水平距离 $y$ 处的真实路面高程为 $z = y\tan\alpha$。相机看向该地面点的真实射线斜率为 $\tan\phi = \frac{h - y\tan\alpha}{y} = \frac{h}{y} - \tan\alpha$。若代码仍按水平路面 $z=0$ 求交，得到的估算距离为：

$$
\hat{y} = \frac{h}{\tan\phi} = \frac{h}{\frac{h}{y} - \tan\alpha} = \frac{y}{1 - \frac{y}{h}\tan\alpha}.
$$

注意分母中的 $1 - \frac{y}{h}\tan\alpha$！由于车辆相机很低（$h = 1.60\text{ m}$），在 $y = 20\text{ m}$ 处倍率 $y/h = 12.5$，哪怕极缓的城市道路纵坡也会剧烈放大距离误差：

| 纵坡角 $\alpha$（固定 $h = 1.60\text{ m}$） | 真实距离 $y = 15.0\text{ m}$ 的估算值与误差 | 真实距离 $y = 20.0\text{ m}$ 的估算值与误差 |
|---|---:|---:|
| 上坡 $+2.0^\circ$（约 3.5% 坡度） | `22.301 m` (**`+7.301 m`**) | `35.493 m` (**`+15.493 m`**) |
| 上坡 $+3.0^\circ$（约 5.2% 坡度） | `29.488 m` (**`+14.488 m`**) | `57.987 m` (**`+37.987 m`**) |
| 下坡 $-2.0^\circ$ | `11.300 m` (`−3.700 m`) | `13.923 m` (`−6.077 m`) |
| 下坡 $-3.0^\circ$ | `10.058 m` (`−4.942 m`) | `12.084 m` (`−7.916 m`) |

仅仅 $2^\circ$ 的轻微上坡，就能把 20 m 外的标线推远整整 **15.5 米**！而且随着车开近，$y$ 减小、误差迅速衰减，这也会在 `a1` 中表现为远帧和近帧的交点大幅散开。

---

## 3. 悬空资产多视三角化：正交投影矩阵与 3×3 正规方程推导

交通标志、信号灯与电子眼悬在半空，没有“贴在路面”的平面约束，因此必须借助车辆移动后在多个位置拍摄到的多条视线进行**多视三角化**。

![多视三角化几何示意](/notes/internship/figures/triangulation.png)

*图 3-1：多视三角化原理图。理想无噪时多条射线交于一点；存在检测框误差与位姿噪声时，三维空间里的异面直线通常互不相交，必须寻找“到所有射线垂直距离平方和最小”的最佳三维点 $\mathbf X^\star$。*

### 3.1 从点到直线垂直距离到 3×3 正规方程的完整证明

设第 $i$ 帧观测给出世界射线：起点为相机中心 $\mathbf o_i = \mathbf C_i \in \mathbb R^3$，单位方向向量为 $\mathbf d_i \in \mathbb R^3$（满足 $\mathbf d_i^T \mathbf d_i = 1$），非负权重为 $w_i > 0$。

对任意候选三维点 $\mathbf X \in \mathbb R^3$，记从相机中心指向该点的向量为 $\mathbf v_i = \mathbf X - \mathbf o_i$。把 $\mathbf v_i$ 正交分解为“沿射线方向的分量”和“垂直于射线的分量”：

$$
\mathbf v_{i,\parallel} = (\mathbf d_i^T \mathbf v_i)\mathbf d_i = (\mathbf d_i \mathbf d_i^T)\mathbf v_i,
\qquad
\mathbf v_{i,\perp} = \mathbf v_i - \mathbf v_{i,\parallel} = (I - \mathbf d_i \mathbf d_i^T)(\mathbf X - \mathbf o_i).
$$

定义第 $i$ 条射线的**正交投影矩阵** $P_i \in \mathbb R^{3\times 3}$：

$$
P_i = I - \mathbf d_i \mathbf d_i^T.
$$

它具备两条核心代数性质——**对称性**与**幂等性**：

$$
P_i^T = (I - \mathbf d_i \mathbf d_i^T)^T = I - \mathbf d_i \mathbf d_i^T = P_i,
$$

$$
P_i^2 = (I - \mathbf d_i \mathbf d_i^T)(I - \mathbf d_i \mathbf d_i^T) = I - 2\mathbf d_i \mathbf d_i^T + \mathbf d_i\underbrace{(\mathbf d_i^T \mathbf d_i)}_{=1}\mathbf d_i^T = I - \mathbf d_i \mathbf d_i^T = P_i.
$$

因此，三维点 $\mathbf X$ 到第 $i$ 条射线的垂直欧氏距离平方可以简洁地化为二次型：

$$
\|P_i(\mathbf X - \mathbf o_i)\|_2^2 = (\mathbf X - \mathbf o_i)^T P_i^T P_i (\mathbf X - \mathbf o_i) = (\mathbf X - \mathbf o_i)^T P_i (\mathbf X - \mathbf o_i).
$$

对全部 $N$ 条观测射线加权求和，建立三角化目标函数：

$$
E(\mathbf X) = \sum_{i=1}^N w_i \|P_i(\mathbf X - \mathbf o_i)\|_2^2 = \sum_{i=1}^N w_i (\mathbf X - \mathbf o_i)^T P_i (\mathbf X - \mathbf o_i).
$$

因为 $P_i$ 对称，对向量 $\mathbf X$ 求梯度并令其等于零向量（$\nabla_{\mathbf X}(\mathbf z^T P_i \mathbf z) = 2P_i \mathbf z$）：

$$
\nabla_{\mathbf X} E(\mathbf X) = 2\sum_{i=1}^N w_i P_i(\mathbf X - \mathbf o_i) = \mathbf 0.
$$

把含 $\mathbf X$ 的项留在左边、常数项移到右边，即得到闭式 **$3\times 3$ 线性正规方程**：

$$
A\mathbf X = \mathbf b,
\qquad
A = \sum_{i=1}^N w_i P_i = \sum_{i=1}^N w_i (I - \mathbf d_i \mathbf d_i^T),
\qquad
\mathbf b = \sum_{i=1}^N w_i P_i \mathbf o_i.
$$

顺手证明海森矩阵 $2A$ 的**半正定性**与可解充要条件：对任意非零向量 $\mathbf u \in \mathbb R^3$，

$$
\mathbf u^T A \mathbf u = \sum_{i=1}^N w_i \big(\|\mathbf u\|_2^2 - (\mathbf u^T \mathbf d_i)^2\big) = \sum_{i=1}^N w_i \|\mathbf u \times \mathbf d_i\|_2^2 \ge 0.
$$

由此立即可见：**矩阵 $A$ 奇异（不可逆），当且仅当存在某个方向 $\mathbf u$ 与所有射线 $\mathbf d_i$ 全部平行！** 换句话说，只要存在至少两条不平行的射线，$A$ 就是严格对称正定的，正规方程存在唯一全局极小解 $\mathbf X^\star = A^{-1}\mathbf b$。这逐行对应 `geom.triangulate()`（[geom.py 第 57–76 行](/notes/internship/code/8824-geom.py.html#L57)）。

### 3.2 真实路牌 `s0907_t0000` 的 12 帧全量数值验算

以 0907 路线的首块交通标志 **`s0907_t0000`**（`sign_blue_s_crossing`，人行横道蓝牌，连续 12 帧 `CH05_006547 → CH05_006558`，车辆沿北向行驶约 11.6 m）为例，把 12 帧真实相机中心 $\mathbf C_i$ 和单位射线 $\mathbf d_i$ 代入上述正规方程，累计得到的 $3\times 3$ 对称正定矩阵 $A$ 的三个特征值为：

$$
\lambda_1 = 12.0000, \qquad \lambda_2 = 11.8886, \qquad \lambda_3 = 0.1114.
$$

由此算得全部几何指标：
- 条件数 $\kappa(A) = \lambda_1 / \lambda_3 = \mathbf{107.70}$；最大射线两两夹角 $\theta_{\max} = \mathbf{17.669^\circ}$；
- 求解 $A\mathbf X = \mathbf b$ 得 $\mathbf X = (9.8551,\; 20.2084,\; 9.7882)^T\text{ m}$（与服务器保存结果相差仅 $1.15\times 10^{-13}\text{ m}$）；
- 反投回全部 12 张照片，最大单帧误差 `3.94 px`（末帧 `006557`），全部落在 8 px 以内，12/12 帧权重均为 `1.0`，重投影 $\text{RMS} = \mathbf{1.700\text{ px}}$，离路面高度 **`3.38 m`**，距离最近 MVS 点云仅 **`0.058 m`**，评定为 **3 级**。

![8824 交通标志多视三角化的真实界面](/notes/internship/media/8824_sign.jpg)

*图 3-2：交通标志 `sign_white_n_nomotor`（`s0907_t0020`，3 级）的 8824 界面。右侧可见 `19 / 19 帧采用`，中位距离 `19.1 m`，重投影 RMS `2.47 px`，最大射线夹角高达 `35.5°`，离路面高度 `4.36 m`，最近 MVS 点仅 `0.07 m`。注意中央三维视图中相邻的两个橙色圆点——真实路段中常见同杆双牌或细类抖动拆分出的成对轨迹。*

---

## 4. 前向行驶的极点退化：为什么“车开了 20 米，深度仍错 10 倍”？

刚才 `s0907_t0000` 之所以解得那么稳，是因为它挂在车道右侧，车开过 11.6 m 时视线扫过了 $17.67^\circ$。但在车载前视场景中，经常遇到挂在**车辆正前方龙门架或正前方路口**的标志牌。哪怕车径直朝它开了整整 20 米、拍了 30 张照片，三角化依然可能彻底崩坏——这就是计算机视觉中著名的**前向运动极点退化（epipole degeneracy / Focus of Expansion degeneracy）**。

### 4.1 特征值如何量化极点退化？

回到上一节的二次型 $\mathbf u^T A \mathbf u = \sum_{i=1}^N w_i \|\mathbf u \times \mathbf d_i\|_2^2$。设全部 $N$ 条射线都紧紧挤在平均视线方向 $\bar{\mathbf d}$ 周围，每条射线与 $\bar{\mathbf d}$ 的夹角 $\theta_i$ 都很小（单位：弧度）。考察矩阵 $A$ 在三个主方向上的特征值（假定 $w_i = 1$）：
- 沿**垂直于** $\bar{\mathbf d}$ 的两个方向 $\mathbf u_\perp$：$\|\mathbf u_\perp \times \mathbf d_i\|^2 \approx 1$，因此两个大特征值 $\lambda_1 \approx \lambda_2 \approx N$——说明物体在“左右、上下”两个方向被锁得死死的；
- 沿**平行于** $\bar{\mathbf d}$ 的深度方向 $\mathbf u_\parallel = \bar{\mathbf d}$：$\|\bar{\mathbf d} \times \mathbf d_i\|^2 = \sin^2\theta_i \approx \theta_i^2$，因此最小特征值萎缩为：

$$
\lambda_3 = \lambda_{\min}(A) \approx \sum_{i=1}^N \theta_i^2 \approx N\,\overline{\theta^2}.
$$

从而矩阵 $A$ 的条件数 $\kappa(A) = \lambda_{\max} / \lambda_{\min}$ 随射线夹角的**平方反比**急剧暴涨：

$$
\kappa(A) = \frac{\lambda_1}{\lambda_3} \approx \frac{1}{\overline{\theta^2}}.
$$

当求解 $A\mathbf X = \mathbf b$ 遇到极小特征值 $\lambda_3$ 时，右端项（像素观测误差）沿视线方向的微小扰动会被 $A^{-1}$ 中的 $1/\lambda_3$ 剧烈放大，全部砸在**沿射线深度**上！这也可以用经典双目深度敏感度近似公式直观理解（设焦距 $f$、目标深度 $Z$、垂直于视线的**有效横向基线** $B_{\text{eff}}$）：

$$
d = \frac{f B_{\text{eff}}}{Z} \quad\Longrightarrow\quad |\Delta Z| \approx \frac{Z^2}{f B_{\text{eff}}}|\Delta d|.
$$

**手算对比：** 取 $Z = 30\text{ m}$、$f = 1200\text{ px}$、$|\Delta d| = 1\text{ px}$：
- 若有效横向基线 $B_{\text{eff}} = 1.0\text{ m}$，1 像素误差造成 $|\Delta Z| \approx \frac{900}{1200\times 1.0} = \mathbf{0.75\text{ m}}$；
- 若目标几乎在车正前方，尽管车开了 20 米，有效横向基线只有 $B_{\text{eff}} = 0.1\text{ m}$，1 像素误差立刻放大 10 倍，变成 **$\mathbf{7.50\text{ m}}$**！

### 4.2 数值对比实验：同样开 20 米，路侧牌 vs 极点附近牌

用 8824 真实的去畸变内参 $K$（$f_x = 993.87\text{ px}$），让车辆沿北向 $+Y$ 匀速行驶 **20 米**，在 $y = 0, 5, 10, 15, 20\text{ m}$（高度 $1.6\text{ m}$）处等距拍 5 帧。对比两个同在 $Y = 40\text{ m}$ 处的悬空目标，并在首尾帧各施加 $\pm 0.5\text{ px}$（总计 **1 px** 水平视差扰动）：

| 目标位置 $(E, N, Z)$ (m) | 最大射线夹角 $\theta_{\max}$ | $A$ 的三个特征值 $[\lambda_1, \lambda_2, \lambda_3]$ | 条件数 $\kappa(A)$ | 1 px 扰动引起的三维误差 $(\Delta E, \Delta N, \Delta Z)$ | 深度误差 $\lvert\Delta N\rvert$ |
|---|---:|---|---:|---|---:|
| 路侧标志 `(6.0, 40.0, 4.5)` | `8.970°` | `[5.0000, 4.9846, 0.0154]` | **`324.9`** | `(+0.028, +0.123, +0.013) m` | **`0.123 m`** |
| 极点附近 `(0.5, 40.0, 2.0)` | **`0.917°`** | `[5.0000, 4.9998, 0.00016]` | **`31038.8`** | `(+0.021, +1.091, +0.015) m` | **`1.091 m`** |

请细品这组 Python 验算结果：
- 两个目标都在同一条行驶 20 米的轨迹正前方 40 米处，横向与垂向误差都仅 1～2 厘米；
- 但因为第二个目标贴近行进极点，最大射线夹角从 $8.97^\circ$ 缩水到 $0.92^\circ$（约 $1/10$），最小特征值暴跌近百倍（$0.0154 \to 0.00016$），条件数 $\kappa(A)$ 飙升 **95 倍**（$324.9 \to 31038.8$），同样的 1 像素框抖动把深度误差直接放大近 **9 倍**（$0.123\text{ m} \to 1.091\text{ m}$）！

**源码门限说明：** `geom.triangulate()`（[geom.py 第 70–72 行](/notes/internship/code/8824-geom.py.html#L70)）仅把 `cond > 1e12` 作为数值奇异硬拒绝门；`a1_locate.py` 中的 `MIN_TRI_ANGLE = 1.5°` 只是末端打印统计，并未在 `a1` 丢弃资产。真正拦截小夹角退化资产的是下一阶段 `a2_verify.py` 的质量分级：最大夹角 $> 8^\circ$ 才可能评 3 级，$> 3^\circ$ 才可能评 2 级，$\le 3^\circ$ 一律降为 1 级并打上 `needs_review = True`。

---

## 5. Huber IRLS 抗坏框：公式推导、混合目标真相与 4 轮手算演示

普通最小二乘对异常值极度敏感：只要 5 帧观测里混进 1 帧因为遮挡、反光或关联错误导致偏移 25 px 的坏框，平方残差 $25^2 = 625$ 会瞬间压倒其余 4 帧正常观测，把三维点拽偏。

### 5.1 Huber 损失函数与 IRLS 迭代重加权公式

Huber 稳健损失函数在残差较小时表现为二次损失（保留最小二乘的统计效率），超过阈值 $\delta$ 后切换为线性损失（限制异常点的梯度影响）：

$$
\rho_\delta(e) =
\begin{cases}
\dfrac{1}{2}e^2, & |e| \le \delta, \\[8pt]
\delta\!\left(|e| - \dfrac{1}{2}\delta\right), & |e| > \delta.
\end{cases}
$$

将其转化为**迭代重加权最小二乘（IRLS，Iteratively Reweighted Least Squares）**形式：令目标梯度 $\rho'_\delta(e) = w(e)\cdot e$，直接解出每轮观测的权重函数：

$$
w_i = \frac{\rho'_\delta(e_i)}{e_i} =
\begin{cases}
1, & e_i \le \delta, \\[6pt]
\dfrac{\delta}{e_i}, & e_i > \delta.
\end{cases}
$$

在 `robust_triangulate()`（[geom.py 第 97–126 行](/notes/internship/code/8824-geom.py.html#L97)）中，默认阈值为 $\delta = \texttt{huber\_px} = 8.0\text{ px}$，最多迭代 `max_iter = 8` 轮，当权重变化满足 `np.allclose(nw, w, atol=1e-3)` 时提前收敛退出。

> **一个必须讲透的算法实现真相：** `robust_triangulate()` **并不是**每轮都在像素平面上用高斯—牛顿法直接最小化非线性重投影误差 $\sum \rho_\delta(\|\pi(K R_{cw}(\mathbf X - \mathbf C)) - \mathbf u_i\|)$。它的实际做法是**混合目标近似**：每轮先以像素重投影残差 $e_i$ 按 Huber 公式算权重 $w_i$，再把 $w_i$ 喂进 `triangulate(O, D, w)` 解一个**三维点到射线欧氏距离**的 3×3 闭式线性方程！
>
> 这样做的好处是无需非线性求雅可比、每轮只需解一次 $3\times 3$ 矩阵、绝对无初值发散风险；但也有一个细微几何性质：在三维欧氏目标里，远处帧（40 m）1 像素偏差对应的空间垂直距离是近处帧（10 m）的 4 倍，因此在权重均为 1 时，远处帧相对近处帧具有天然略大的空间杠杆。

### 5.2 逐轮手算演示：含 1 个 25 px 坏框的 5 帧观测如何收敛，以及 `w > 0.3` 隐蔽临界点

设路牌真实三维位置 $\mathbf X_{\text{gt}} = (6.0,\; 35.0,\; 4.5)^T\text{ m}$，车辆沿 $+Y$ 在 $y = 0, 5, 10, 15, 20\text{ m}$ 拍下 5 帧（采用真实 8824 内参 $K$）。其中第 1、2、4、5 帧带正常亚像素框抖动（约 $\pm 0.5\text{ px}$），而**第 3 帧遭遇误检/遮挡，水平偏移高达 `+25.0 px`**。

严格按照 `geom.py` 第 107–126 行执行 IRLS，每轮迭代数值如下（Python 精确验算）：

| 迭代轮次 | 求解三维点 $\hat{\mathbf X}$ (m) | 三维误差 $\|\hat{\mathbf X} - \mathbf X_{\text{gt}}\|$ | 各帧像素重投影残差 $[e_1, e_2, e_3, e_4, e_5]$ (px) | 本轮更新权重 $[w_1, w_2, w_3, w_4, w_5]$ |
|---|---|---:|---|---|
| **第 1 轮**（初权全 1） | `(6.131, 35.015, 4.500)` | `0.132 m` | `[3.08, 4.79, 19.93, 5.91, 9.01]` | `[1.000, 1.000, 0.401, 1.000, 0.888]` |
| **第 2 轮** | `(6.063, 35.010, 4.499)` | `0.064 m` | `[1.23, 2.59, 22.59, 2.60, 4.63]` | `[1.000, 1.000, 0.354, 1.000, 1.000]` |
| **第 3 轮** | `(6.062, 35.036, 4.502)` | `0.071 m` | `[1.07, 2.40, 22.89, 2.16, 3.90]` | `[1.000, 1.000, 0.350, 1.000, 1.000]` |
| **第 4 轮**（收敛退出） | `(6.061, 35.036, 4.502)` | **`0.071 m`** | `[1.05, 2.38, 22.91, 2.13, 3.86]` | `[1.000, 1.000, 0.349, 1.000, 1.000]` |

请仔细观察这份迭代记录里的**两个绝佳教学细节**：

**① 正常帧如何被“救回来”**：第 1 轮等权求解时，坏帧 #3 把三维点整体拉偏了 `0.132 m`，连累最靠近路牌的正常帧 #5 重投影误差飙到 `9.01 px`（一度超过 8 px 被降权到 `0.888`）；但从第 2 轮起，随着坏帧 #3 被压到 `0.401 → 0.354`，三维点迅速弹回真值附近，正常帧 #5 残差立刻回落到 `4.63 → 3.86 px`，权重重新恢复满额 `1.000`！整个过程仅 4 轮就将三维定位误差砍掉将近一半。

**② 源码第 122 行 `used = w > 0.3` 的隐蔽临界点**：注意上面 25 px 坏框收敛后的最终权重是 $w_3 = 8.0 / 22.91 = \mathbf{0.349} > 0.3$！因为 `used = w > 0.3` 对应的精确像素剔除门槛其实是：

$$
\frac{\delta}{e_i} \le 0.3 \quad\Longleftrightarrow\quad e_i \ge \frac{8.0}{0.3} \approx \mathbf{26.67\text{ px}}.
$$

也就是说，这个 25 px 的坏框在优化过程中虽然已被显著降权、没把坐标拽歪（3D 误差仅 `0.071 m`），却**刚好卡在 26.67 px 门槛以下**，仍然被 `used` 收录进了最终 `rms_px` 计算，把 `rms_px` 从正常 4 帧的 `2.5 px` 直接撑爆到了 **`10.50 px`**（进而触发 `a2` 降为 1 级需复核）！作为对照，只要把同一坏框的偏差加大到 **30 px**，第 4 轮收敛时其残差为 `27.94 px`、权重降至 **`0.286 <= 0.3`**，`used` 就会干脆地将它剔除（`n_used = 4`），三维误差进一步压到 **`0.055 m`**，`rms_px` 也干净地落回 **`2.63 px`**！

---

## 6. `a2_verify.py` 的四维核验、分级规则与“共享上游”的独立性边界

`a1_locate.py` 产出全部 92 个三维坐标后，[a2_verify.py](/notes/internship/code/8824-a2_verify.py.html) 读取 `assets3d.parquet`，用四类检查进行交叉核验、评定质量等级，并**覆写回同一个 Parquet 文件**同时输出 `verify.json`。

### 6.1 四维核验真实统计（来自 8834 `s02.log` 与 `verify.json` 实证）

| 核验维度 | `a2_verify.py` 实际计算方法 | 0907 全部 92 资产真实指标 | 读指标必须知道的边界 |
|---|---|---|---|
| ① 离路面高度 vs 国标挂高 | 对比 `height_above_road_m` 与 `EXPECT` 区间：标志 `[1.8, 7.5]`、信号灯 `[3.0, 7.0]`、电子眼 `[3.0, 8.0]` | 信号灯 **11/11**（中位 6.43 m）；标志 **37/39**（中位 3.49 m，2 块蓝底指路牌约 8 m 疑为门架）；电子眼 **1/1**（5.98 m） | 高度超界**只打印告警，不进入 `needs_review`**；且国标多指下缘高度，而 `a1` 算的是框中心 |
| ② P2 MVS 点云近邻支持 | 对 420.8 万 MVS 点建 `cKDTree`，查最近点距离 `mvs_dist_m` | 0.5 m 内 **85/92（92.4%）**；1.0 m 内 **90/92**；1.5 m 内 **92/92（100%）**；中位距离 0.07～0.15 m | 变量叫 `MVS_SNAP_R=1.5`，但代码**只查距离、绝不吸附改写坐标** |
| ③ 与旧台账位移 | 按局部 ENU 换算系数算与旧台账水平位移 | 中位 **5.60 m**，P90 **14.65 m**；最大离轨距离从 48.6 m 降至 24.4 m | 位移大只证明“结果变了”，本身不证明新坐标更接近测绘真值 |
| ④ 几何自洽 | 统计离地 `rms_px`/`max_angle_deg` 与贴地 `scatter_m` | 离地 RMS 中位 **2.27 px**（P90 9.30 px），夹角中位 **17.4°**（最小 2.2°）；贴地散布中位 **0.206 m** | `scatter_m` 是半径标准差而非 RMS；局部自洽排除不了系统时延 |

![8824 信号灯多视三角化的真实界面](/notes/internship/media/8824_light.jpg)

*图 6-1：悬臂信号灯 `trafficlight`（`s0907_t0011`，3 级）的 8824 界面。尽管中位观测距离远达 `43.3 m`，但得益于连续 `43 / 43` 帧长基线追踪，最大射线夹角仍达 `16°`，重投影 RMS 仅 `1.55 px`，解算离路面高度 `5.91 m`（落在 GB 14886 悬臂式 5.5–7.0 m 区间内），最近 MVS 点云仅 `0.16 m`。*

### 6.2 质量分级规则与当前台账分布

[a2_verify.py 第 90–101 行](/notes/internship/code/8824-a2_verify.py.html#L90) 给出的分级规则与 0907 实跑结果如下：

| 质量等级 | 贴地/立地分支 (`ground_ray`) 判据 | 悬空分支 (`triangulate`) 判据 | 0907 实得数量 |
|---|---|---|---:|
| **3 级（优）** | `scatter_m < 0.3 m` 且 `n_used >= 4` | `rms_px < 4` 且 `max_angle_deg > 8°` 且 `n_used >= 4` | **37** |
| **2 级（良）** | `scatter_m < 0.8 m` | `rms_px < 10` 且 `max_angle_deg > 3°` | **45** |
| **1 级（需复核）** | 其余情况 | 其余情况 | **10** |

最终复核标记定义为 `needs_review = (grade <= 1) | (mvs_dist_m > 1.5)`。在全部 92 条资产中，剔除不入库的临时/动态类后，**正式入库资产 81 个，其中需复核 10 个（12%）**——相比旧台账的 41/81（51%）大幅下降。

### 6.3 戳破“完全独立核验”的常见错觉

阅读 `a2_verify.py` 文件头注释时，你会看到“四条互不相关”“P2 产物与资产定位完全独立”的措辞。从严谨取证的角度，**这句话超出代码真正能保证的范围**：
1. **共享上游系统误差**：P2 平面扫描深度点云与 `a1` 资产三角化虽然算法不同（一个是 7×7 ZNCC 逐像素逆深度扫描，一个是检测框中心最小二乘），但它们**共同消费完全同一份 P0 相机位姿 `poses_p0.jsonl` 与同一套内参 $K$**！如果 P0 轨迹整体向前或向后漂了 20 米，点云和资产会手拉手一起漂 20 米，两者之间的 `mvs_dist_m` 依然可以只有 `0.07 m`！
2. **竖直方向缺乏分辨力**：2026-10-08 审计实测表明，把全部资产坐标故意沿竖直方向上下硬挪 **1.5 m**，仍有 **57%** 的资产能在 1.5 m 半径内摸到 MVS 点云——因为标志牌下方有立柱、背后有树木或建筑立面，点云近邻对水平位置敏感，对高程却很不敏感。

---

## 7. 2026-10-08 时钟审计、高度争议与重复轨迹复盘

2026-10-08 的只读深度审计（`run/b1_audit.py` … `b8_figs.py`，产物位于 `outputs/audit.json` 与 `preview_*`，摘要见 [README.md 第 100–113 行](/notes/internship/code/8824-README.md.html#L100)）彻底改写了对 8824 绝对精度的早期判断。这一段非常值得每一位工程新人细读——它展示了**“内部残差极漂亮，却藏着 20 米全局系统偏移”**在真实项目中是如何被揪出来的。

### 7.1 +1.7 s 录像—定位时延：为什么局部像极了真值，绝对位置却落后 20 米？

审计脚本把从视频视觉里程计反推的车速曲线、转向率曲线分别与 GPS 速度、航向变化做互相关，并用位姿图代价做时间偏移扫描，三条完全独立的线索指向同一个数字：
- 车速互相关最优时差：**`+1.65 s`**；
- 转向率互相关最优时差：**`+1.75 s`**；
- 位姿图总代价最小时差：**`+1.80 s`**。

综合确认录像时间戳与定位记录之间存在约 **`+1.7 s`** 的系统时延。在 0907 路线中位车速 **44 km/h**（$44 / 3.6 = 12.222\text{ m/s}$）下，这短短 1.7 秒的时钟不同步直接转化为巨大的沿路绝对坐标偏移：

$$
\Delta s = v \cdot \tau = \frac{44}{3.6} \times 1.7 \approx \mathbf{20.78\text{ m}} \approx 20.8\text{ m}.
$$

这一发现瞬间解释了旧报告里两件原本牵强归因的现象：
- 早期把 P0 的 `2.74 m` GPS 残差归咎于“城市峡谷慢变多路径”，实际上主要是加减速路段上 1.7 s 时延拉出来的速度积分差；
- 早期把新旧台账 `5.60 m` 位移归因于“0.56 s 抓拍超前”，现在必须放在 1.7 s 系统时延的框架下重新审视。

关键几何规律也由此凸显：**全局时间平移 $\tau$ 几乎不改变相邻帧之间的相对几何，因此重投影 RMS（2.27 px）、挂高、MVS 点云贴合度（0.07 m）和资产总数全部看起来完美无瑕，却掩盖了整条路线所有资产集体滞后约 20 米的绝对位置错误。**

### 7.2 相机高度争议（1.60 m vs ~1.50 m）

当前全部 8824 代码仍采用固定常量 `CAM_HEIGHT_M = 1.60 m`。但审计汇总的多种几何反演方法却倾向于 **~1.50 m**：
- 稀疏点路面落差众数：`1.479 m`；车道正中点拟合：`1.499 m`；自由平面拟合：`1.497 m`；同台车在 0903 路线标定值：`1.475 m`。
- 然而矛盾点在于，路面箭头的多帧地面求交离散度反而在 `1.55–1.60 m` 处达到最小。由于缺乏现场卷尺物理实测，高度基准的 6.7% 争议至今尚未定论。

### 7.3 细类抖动导致的重复轨迹与浏览器展示层去重

上游跟踪器 `geometry_tracker_v2.py` 在构造跨帧几何边时有一条严格门限：只要两帧都解析出了非空细类 `leaf` 且类别不同，就拒绝连边。然而远处的标志框往往只有 **27×41 px**（例如 `CH05_006547` 的首帧观测），细分类模型在不同距离间非常容易跳变，于是**同一块物理标志牌会被硬生生劈成两条独立 track**，随后被 `a1` 三角化成紧挨着的两个资产！

审计查出 39 块交通标志中存在 **3 对重复**，同时全部 1398 个检测候选里只用上了 891 个，散落的孤立框里还能拼出 9 组潜在漏记资产（标志 7、信号灯 1、标线 1）。

针对这 3 对人工图片核对确认的重复记录，二维地图前端 `map2d/quality.js` 在**浏览器内存副本**里做了签名校验展示合并：
- `t0001 + t0003` $\to$ 合并为 `s0907_t0001`（非机动车道标牌，原细类跳变）；
- `t0036 + t0035` $\to$ 合并为 `s0907_t0036`（注意儿童标志，原窄桥/左弯细类误判）；
- `t0091 + t0093` $\to$ 合并为 `s0907_t0091`（49 t 限重牌，原限速 40 误判）。

于是二维网页显示为 **92 $\to$ 89 个档案（入库 81 $\to$ 78）**，并额外标出 **8 对待核对候选**；但**服务器底层 Parquet 与三维查看器台账仍原封不动保持 92 / 81**，展示层合并并没有反写修正上游跟踪器。

### 7.4 严格区分：当前线上结果 vs `preview_*` 预演

审计中专门跑了一次固定参数预演（$\tau = 1.7\text{ s},\; h = 1.50\text{ m}$，结果仅写入 `outputs/preview_*`）：GPS 定位残差从 **`2.57 m` 骤降至 `0.59 m`**，资产沿路前移中位数 **`20.045 m`**。

> **严守事实边界：** 上述改进数字仅存在于只读预演文件 `outputs/preview_*` 中，**尚未应用到 8824 线上服务**。正式修复需要确认现场实测高度并在隔离目录重跑完整 `P0 → P1 → P2 → a1–a4`（约 20～30 分钟）再做独立验收，本文绝不把预演数字写成当前线上已达成的精度。

---

## 8. 走完最后两棒：`a3` 点云瓦片、`a4` 台账发布与全链路追查指南

如果把 `a1`、`a2` 看作几何计算核心，那么 `a3_tiles.py` 与 `a4_site.py` 就是把计算产物压成浏览器能秒开的轻量化二进制与 JSON 契约：

- **`a3_tiles.py`（40 m 方格二进制瓦片）**：将 P2 全量 4,208,501 个 MVS 点与 P1 路面高精子集（9,548,338 点每 3 点取 1 点，约 318 万点）拼接（源合计 7,391,281 点），按世界平面 $X, Y$ 的 **40 m × 40 m** 规则网格切分，丢弃点数少于 60 的零散块（共剔除 296 点），最终产出 **145 块瓦片、7,390,985 点**（总计约 111 MB）。每块 `.bin` 文件采用紧凑小端布局：`int32 n` + `float32 xyz[3n]` + `uint8 rgb[3n]`，严格占据 $4 + 15n$ 字节。为保持 `float32` 数值精度，每点的 $X, Y$ 会先减去瓦片中心坐标（$Z$ 保持原值）。例如抽查瓦片 `32_4.bin`（1504 字节 = $4 + 15\times 100$，共 100 点），首点局部坐标 `[-12.324951, 19.725006, -4.125]` 加上瓦片中心 `[1300, 180, 0]` 即可准确还原为世界坐标 `[1287.675049, 199.725006, -4.125] m`。
- **`a4_site.py`（台账打包与“最佳观测照片”选取）**：将 `a2` 覆写后的 `assets3d.parquet` 导出为 `site/data.json`，其中每个资产的 `p` 保存保留 2 位小数的 `[east_m, north_m, z_m]`，`ll` 保存 `[lon, lat]`（Leaflet 二维页加载时会交换为 `[lat, lon]`），`obs` 保留全部内点观测帧号与像素框。页面自动选出的“最佳照片”按打分公式 $\text{score} = \text{框面积} / (1 + |d - 12\text{ m}|)$ 挑出（如 `s0907_t0000` 选中末帧 `CH05_006558`）——请注意这只是前端显示偏好，不是额外几何门限；同时 3D 查看器默认打开第 0 条保留观测，2D 地图默认优先打开 `best` 观测，两页默认显示的照片并不一定相同。此外，`data.json` 中的 `route` 轨迹来自 `frames.parquet` 平滑 GNSS/杆臂位置（每 3 行取 1），而非 P0 相机中心 `C`，页面底部的 `meta.cloud` 也是硬编码统计，核查点数必须以真实 NPZ 与瓦片索引为准。

新读者如果想亲手顺着代码把任意一条资产从头追到尾，只需固定一个 `track_id`（例如 `s0907_t0000`），按以下五步做只读核查：
1. 在 `tracks_v2.parquet` 与 `proposals.parquet` 查出全部原始观测帧号与像素框，确认细类是否发生跳变；
2. 在 `a1_locate.py`（[第 24–108 行](/notes/internship/code/8824-a1_locate.py.html#L24)）核对所进几何分支、锚点像素、射线方向、MAD 剔除或 Huber 最终权重；
3. 在 `a2_verify.py` 检查挂高区间、最近 MVS 点距、分级边界与 `needs_review` 触发项；
4. 在 `a4` 输出的 `data.json` 中核对 `p`、`obs`、`best` 与经纬度换算；
5. 若发现某条资产位置存疑，应直接基于其原始位姿与检测框重画只读射线诊断图，切忌仅凭三维点云里“看着贴近某根柱子”下绝对精度结论。

<details>
<summary>课堂思考 1：为什么检测框的细类抖动会改变三维资产的总数量？</summary>

`a1_locate.py` 的循环对象是上游生成的 `tracks_v2`，它本身不做跨轨迹身份合并，每条 track 机械产出一条 `asset_id`。如果上游跟踪器因为远处 27×41 px 小图细分类跳变把同一块牌切成了两段 track，下游三角化求解器无从知晓它们是同一物体，只能各自求交出两个位置相差几十厘米的三维资产。

</details>

<details>
<summary>课堂思考 2：既然 MVS 点云与资产距离中位数只有 0.07～0.15 m，为什么还不能宣布绝对精度达到 10 cm？</summary>

因为 P2 点云与 `a1` 资产使用的是同一套 P0 位姿和同一套去畸变内参 $K$。两者贴近证明的是“检测框多视三角化”与“逐像素平面扫描”在当前位姿系下的**内部几何自洽**；一旦 P0 位姿本身存在 1.7 s 时延造成的 20 m 全局滞后，两套三维结果会同步偏移 20 m，内部距离依然可以小于 10 cm。

</details>

---

## 源码课：从公式回到真实文件

下面是可离线阅读的带行号源码快照（采集于 2026-11-09，经 SHA-256 核验与服务器当前运行版本一致）。注意 `README.md` 早期段落与文末 2026-10-08 审计段落存在前后结论修订，请结合正文边界一起阅读。

| 文件 | 原路径 / 快照 | 长度 | 核心职责 |
|---|---|---:|---|
| [geom.py](/notes/internship/code/8824-geom.py.html) | `/home/yjl/asset8824/a/geom.py` | 131 行 | 锚点提取、反投影射线、路面求交、最小二乘与 Huber IRLS 三角化、WGS-84 换算 |
| [a1_locate.py](/notes/internship/code/8824-a1_locate.py.html) | `/home/yjl/asset8824/run/a1_locate.py` | 132 行 | 读取轨迹/候选/位姿，分流贴地求交与离地三角化，输出 `assets3d.parquet` |
| [a2_verify.py](/notes/internship/code/8824-a2_verify.py.html) | `/home/yjl/asset8824/run/a2_verify.py` | 118 行 | 挂高检查、MVS 点云 `cKDTree` 距离、旧台账位移、质量分级并覆写台账 |
| [README.md](/notes/internship/code/8824-README.md.html) | `/home/yjl/asset8824/README.md` | 113 行 | 8824 演进记录、核验汇总与 2026-10-08 只读审计结论 |

### 片段 1：`ray()` 的 `R_cw.T` 方向与 `ground_intersect()` 求交拦截

注意 `ray()` 里明确使用 `R_cw.T @ r` 将相机方向旋回世界系；`ground_intersect()` 拒绝 `d[2] >= -1e-9` 与 `t <= 0`。

原文件定位：[geom.py 第 40 行](/notes/internship/code/8824-geom.py.html#L40)（节选）。

```python
def ray(K_inv, R_cw, C, u, v):
    """像素 -> (原点, 单位方向) 的世界系射线。R_cw 为 world->cam。"""
    r = K_inv @ np.array([u, v, 1.0])
    d = R_cw.T @ r
    return C, d / np.linalg.norm(d)


def ground_intersect(C, d, z_road):
    """射线与水平路面 z = z_road 求交。返回 (点, 沿射线距离) 或 None。"""
    if d[2] >= -1e-9:
        return None
    t = (z_road - C[2]) / d[2]
    if t <= 0:
        return None
    return C + t * d, t
```

### 片段 2：正交投影正规方程 `triangulate()` 与最大射线夹角

逐句对应第 3 节推导的 $P_i = I - \mathbf d_i \mathbf d_i^T$、$A = \sum w_i P_i$、$\mathbf b = \sum w_i P_i \mathbf o_i$ 以及条件数退化检查。

原文件定位：[geom.py 第 57 行](/notes/internship/code/8824-geom.py.html#L57)（节选）。

```python
def triangulate(origins, dirs, weights=None):
    """最小二乘多视三角化：min Σ wᵢ‖(I − dᵢdᵢᵀ)(X − oᵢ)‖²。

    返回 (X, 残差RMS, 条件数)。条件数大 = 几何退化（前向运动的极点附近）。
    """
    O = np.asarray(origins, float)
    D = np.asarray(dirs, float)
    w = np.ones(len(O)) if weights is None else np.asarray(weights, float)
    A = np.zeros((3, 3)); b = np.zeros(3)
    for oi, di, wi in zip(O, D, w):
        P = np.eye(3) - np.outer(di, di)
        A += wi * P
        b += wi * (P @ oi)
    cond = float(np.linalg.cond(A))
    if not np.isfinite(cond) or cond > 1e12:
        return None, np.inf, cond
    X = np.linalg.solve(A, b)
    res = np.array([np.linalg.norm((np.eye(3) - np.outer(d, d)) @ (X - o))
                    for o, d in zip(O, D)])
    return X, float(np.sqrt((res ** 2).mean())), cond
```

### 片段 3：`robust_triangulate()` 的混合目标 Huber IRLS 循环

注意第 110 行解三维点到射线线性系统、第 115–118 行用二维重投影像素误差更新 Huber 权重、第 122 行用 `w > 0.3`（对应 $e_i < 26.67\text{ px}$）筛选最终统计内点。

原文件定位：[geom.py 第 97 行](/notes/internship/code/8824-geom.py.html#L97)（节选）。

```python
def robust_triangulate(obs, K, huber_px=8.0, max_iter=8):
    """带 Huber 重加权的三角化。obs = [(R_cw, C, u, v)]。

    返回 dict：X / rms_px / cond / max_angle / n_used / 每次观测的重投影残差。
    """
    K_inv = np.linalg.inv(K)
    O, D = [], []
    for R_cw, C, u, v in obs:
        o, d = ray(K_inv, R_cw, C, u, v)
        O.append(o); D.append(d)
    w = np.ones(len(obs))
    X = None
    for _ in range(max_iter):
        X, _, cond = triangulate(O, D, w)
        if X is None:
            return None
        err = []
        for (R_cw, C, u, v) in obs:
            pr = reproject(X, K, R_cw, C)
            err.append(np.hypot(pr[0] - u, pr[1] - v) if pr else 1e6)
        err = np.array(err)
        nw = np.where(err <= huber_px, 1.0, huber_px / np.maximum(err, 1e-6))
        if np.allclose(nw, w, atol=1e-3):
            w = nw; break
        w = nw
    used = w > 0.3
    return {"X": X, "err_px": err, "w": w, "cond": cond,
            "rms_px": float(np.sqrt((err[used] ** 2).mean())) if used.any() else float("inf"),
            "max_angle": max_pair_angle(np.asarray(D)[used]) if used.sum() >= 2 else 0.0,
            "n_used": int(used.sum())}
```

### 片段 4：`a2_verify.py` 的质量分级与 `needs_review` 逻辑

注意第 101 行仅把 `grade <= 1` 与 `mvs_dist_m > C.MVS_SNAP_R` 并入 `needs_review`，高度超界并不在此列，且 `a2` 会覆写回同一份 `assets3d.parquet`。

原文件定位：[a2_verify.py 第 90 行](/notes/internship/code/8824-a2_verify.py.html#L90)（节选）。

```python
def grade(r):
    if r.method == "ground_ray":
        if r.scatter_m is not None and r.scatter_m < 0.3 and r.n_used >= 4: return 3
        if r.scatter_m is not None and r.scatter_m < 0.8: return 2
        return 1
    if r.rms_px is None: return 0
    if r.rms_px < 4 and r.max_angle_deg > 8 and r.n_used >= 4: return 3
    if r.rms_px < 10 and r.max_angle_deg > 3: return 2
    return 1

df["grade"] = df.apply(grade, axis=1)
df["needs_review"] = (df.grade <= 1) | (df.mvs_dist_m > C.MVS_SNAP_R)
df.to_parquet(C.OUT / "assets3d.parquet")
```

[返回专栏总览](/notes/internship-00-overview/) · [下载可编辑图解](/notes/internship/editable-diagrams.zip)

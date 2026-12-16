---
title: "8824：单目前视道路资产盘点与 TSR 二维地图全流程"
date: 2026-11-09
updated: 2026-12-16
summary: "从 0907 单目前视 1080p 录像与抓拍定位日志出发，完整拆解去畸变与消失点外参核准、TSR 检测与几何跟踪、P0 子图 Sim(3) 米制位姿（尺度漂移 749× → 4.66%）、P1 路面解析与 P2 自研平面扫描 MVS、双几何资产重定位（需复核率 51% → 12%）、只读深度审计，以及 /map2d/ 卫星地图工作台与局部三维联动。"
tags: ["实习", "资产定位", "TSR", "三角化", "Huber IRLS", "MVS"]
series: "internship"
order: 6
shortTitle: "8824：道路资产盘点与 TSR 二维地图"
---

> **在线作品集展示页与实机 Demo 视频**：想先看 1 分钟实机操作效果（三底图切换、近景螺旋错开、实景多帧巡检、`25 m` 局部三维点云旋转与一物一档重复核查），请直接访问 [**8824 TSR 二维地图作品集展示页 →**](/notes/demo/8824-tsr-map/)。
>
> **报告范围**：按数据流的时间先后顺序，完整拆解 0907 车载单目前视 1080p 行车录像与抓拍定位日志，如何经过镜头去畸变与消失点外参核准、TSR 目标检测与几何多帧跟踪、P0 分窗 SfM + RTS 卡尔曼融合 + Sim(3) 位姿图米制恢复、P1 解析路面点云与 P2 自研平面扫描 MVS、双几何分治资产重定位与四维独立核验、`4 + 15N` 字节瓦片化与只读深度审计，最终在端口 8824 发布为「卫星二维地图工作台（`/map2d/`）+ 全量三维点云查看器（`/`）」双视图线上系统。  
> **核查基准**：服务器 `xs` 上的真实生产源码（`/home/yjl/3dgs`、`/home/yjl/p0_pose`、`/home/yjl/asset8824`）、离线审计报告与线上实拍产物。

---

## 序

做 8824 这套道路资产盘点系统，卡脖子的地方主要有两个：

1. **硬件条件极简**：只有一颗向前看的普通单目摄像头，没有激光雷达，也没有全景相机；车尾后摄朝下拍路面，根本拍不到路牌和信号灯。
2. **资产形态各异**：要盘点的东西不在同一个平面上——标线完全贴在地上，立杆标志脚底着地、牌面悬空，信号灯和龙门架更是整块吊在半空。

针对这两个硬骨头，我们没有硬套现成工具，而是从头设计了三套贴合现场的办法：

- **先稳住车的轨迹和真实尺子**：单目视频长距离一拼就容易“越走越偏、比例失真”。我们把整条路切成 31 段重叠小窗口，段内先算准相对形状，再靠“车前最近那一小块路面到镜头的固定高度”把每段拉回真实米制尺寸，同时结合车速把跳动的 GPS 轨迹修平顺，最后只调整 31 段之间的拼接关系。原本高达 **749 倍**的尺度漂移，一下子被压回了 **4.66%**。
- **路面和空中分开建、分开算位置**：平坦的沥青路面缺少纹理，直接按相机高度几何投影反算最快也最准；悬在空中的牌子、灯和杆件，则用自研的多帧视觉匹配去还原立体点云。定资产位置时同样“看人下菜碟”——贴地的标线和锥桶直接往地面投影求交点，悬空的牌子和信号灯用多张不同角度的照片交叉定位。这样彻底甩掉了过去“靠猜牌子国标大小来反推距离”的老办法，入库资产里需要人工复核的比例从 **51%** 降到了 **12%**。
- **做一张能随时看清真相的二维地图**：在 `/map2d/` 工作台里，我们把资产直接落到卫星地图上，挤在一起的图标会自动错开并用细线指回真实位置；碰到离得很近的两条记录，不靠距离远近“一刀切”合并，而是拉出同一帧照片里的画面框逐一对照，避免把同杆并排的两块不同牌子误合成一块；点开任意一个资产，后台还会按需裁出它周边几十米的三维点云实时加载——既有二维地图的轻快总览，又能随时切进真实的三维现场核对细节。

---

## 第 0 章：8824 TSR 资产盘点全貌与统一坐标系约定

### 0.1 端到端架构总览

经过从旧台账到 P0/P1/P2 再到 8824 双视图服务的完整迭代，系统收敛为 **“消失点核准路面外参 + RTS 速度/位置融合修轨迹 + 子图 Sim(3) 锁米制骨架 + P1/P2 互补建底图 + 离地/贴地分治重定位 + 证据驱动一物一档核查”** 的六阶段流水线：

![8824 TSR 道路资产盘点与二维地图六阶段系统架构与数据流图（Session 0907）](/notes/internship/8824-tsr-guide/fig01_tsr_pipeline_overview.jpg)

各阶段在服务器 `xs` 上跨三个严格只读衔接的工程目录执行（上游产物绝不原地覆写）：

| 阶段 | 代码路径 | 核心输入 | 核心输出 | 耗时 / 规模 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 抽帧与去畸变** | `3dgs/data/0907/` | `front.h264` (4.83 GB)、`gps_window.parquet`、`calibration_0907.json` | `frames/` (1,101 帧 1080p)、`undistorted_K.json` | 1,101 帧 / 818 MB |
| **2. TSR 检测与跟踪** | `3dgs/roadgs/tracking/geometry_tracker_v2.py` | `frames/`、`tsr_detections.jsonl` | `proposals.parquet` (1,398 框)、`tracks_v2.parquet` (92 条) | 用上 891 框 |
| **3. P0 米制 ENU 位姿** | `p0_pose/run/s1–s5`、`p0/{gpsfuse,scale,graph}.py` | 1,101 帧、`gps_window.parquet`、`sfm_a.db` | `poses_p0.jsonl` (1,101 帧 ENU)、`frames.parquet` | 31 窗 / 217 参数 / 10 s |
| **4. P1 路面 + P2 MVS** | `p0_pose/run/p1_*`、`p0/mvs.py`、`p2_*` | `poses_p0.jsonl`、1,101 帧、2,328 动态框掩膜 | `road_cloud_hi.npz` (955 万 @5 cm)、`mvs_cloud.npz` (420 万 @15 cm) | P2 4 卡并行 166 s |
| **5. 重定位与瓦片化** | `asset8824/a/geom.py`、`run/a1–a4` | `poses_p0.jsonl`、`tracks_v2`、`mvs_cloud`、`road_cloud_hi` | `assets3d.parquet` (92 条)、145 瓦片 (111 MB)、`data.json` (205 KB) | 全流程约 2.5 min |
| **6. 审计与 8824 服务** | `asset8824/run/b1–b8`、`site/serve.py`、`map2d/*` | `data.json`、`tile/*.bin`、直读 `3dgs/data/0907/frames` | 端口 8824（`/` 原三维 + `/map2d/` 二维地图，89 档案） | 常驻只读服务 |

### 0.2 五套坐标系与严格解析变换

| 坐标系名称 | 坐标轴定义 | 单位 | 出现环节 |
| :--- | :--- | :--- | :--- |
| **去畸变图像像素系** | $(u, v)$：$u$ 向右（`0..1919`），$v$ 向下（`0..1079`） | 像素（`px`） | `frames/*.jpg`、`proposals.parquet`、SVG 检测框 |
| **OpenCV / COLMAP 相机系** | $(X_c, Y_c, Z_c)$：$X_c$ 向右、$Y_c$ 向下、$Z_c$ 沿光轴向前 | 米（`m`） | `undistorted_K.json`、P0 位姿 $\mathbf{R}_{cw}$、P2 平面扫描 |
| **局部东北天（ENU）** | $(E, N, Z)$：$E$ 向东、$N$ 向北、$Z$ 向上（高程轴） | 米（`m`） | `poses_p0.jsonl`、`assets3d.parquet`、`tiles.json`、`data.json` |
| **地理经纬度（WGS-84）** | $(\lambda, \varphi)$（经度、纬度） | 度（`°`） | `enu_origin.json`、`data.json` 的 `ll`、Leaflet 卫星地图 |
| **Three.js 局部查看器系** | $(X_v, Y_v, Z_v) = (E - E_a,\; Z - Z_a,\; -(N - N_a))$（右手 Y-up） | 米（`m`） | `/map2d/scene.js` 局部点云与 `/` 全量点云渲染 |

各坐标系间的解析变换关系在 `a/geom.py`、`map2d/app.js` 与 `map2d/scene.js` 中逐位一致：

1. **像素 $(u, v) \to$ 世界 ENU 单位射线 $(\mathbf{C}, \mathbf{d})$**（$\mathbf{R}_{cw}$ 为 $\text{world}\to\text{cam}$ 正交旋转矩阵，$\mathbf{C}$ 为世界系相机光心）：
   $$\mathbf{r}_c = \mathbf{K}^{-1}\begin{bmatrix} u \\ v \\ 1 \end{bmatrix}, \qquad \mathbf{d} = \frac{\mathbf{R}_{cw}^\top \mathbf{r}_c}{\|\mathbf{R}_{cw}^\top \mathbf{r}_c\|_2}$$
2. **局部 ENU $(E, N) \to$ WGS-84 $(\lambda, \varphi)$**（原点锁定于 `enu_origin.json`：$\lambda_0 = 113.95925178^\circ,\; \varphi_0 = 22.59502964^\circ,\; \varphi_{\mathrm{ref}} = 22.59212542^\circ$）：
   $$\lambda = \lambda_0 + \frac{E}{111320.0 \cos\varphi_{\mathrm{ref}}}, \qquad \varphi = \varphi_0 + \frac{N}{110540.0}$$
3. **局部 ENU 相对坐标 $\to$ Three.js 右手 Y-up 系**（`scene.js` L77，$\det = +1$ 严格保右手性）：
   $$\begin{bmatrix} X_v \\ Y_v \\ Z_v \end{bmatrix} = \begin{bmatrix} 1 & 0 & 0 \\ 0 & 0 & 1 \\ 0 & -1 & 0 \end{bmatrix}\begin{bmatrix} \Delta E \\ \Delta N \\ \Delta Z \end{bmatrix} = \begin{bmatrix} \Delta E \\ \Delta Z \\ -\Delta N \end{bmatrix}$$

---

## 第 1 章：原始采集输入、去畸变与消失点外参核准

### 1.1 0907 原始数据资产规格

原厂镜头内参为 $f_x = 1222.7606,\; f_y = 1217.5291,\; c_x = 969.9684,\; c_y = 534.1460$，径向与切向畸变系数 $k_1 = -0.294202,\; k_2 = 0.099985,\; p_1 = 0.000374,\; p_2 = -0.000388,\; k_3 = 0$。抽帧后经 OpenCV `getOptimalNewCameraMatrix(..., alpha=0)` 裁剪黑边重映射至无畸变针孔模型（`undistorted_K.json`），后续 P0/P1/P2 与 `asset8824` 全部统一使用该无畸变内参矩阵：

$$\mathbf{K} = \begin{bmatrix} 993.8747 & 0 & 971.6615 \\ 0 & 1143.8481 & 533.7727 \\ 0 & 0 & 1 \end{bmatrix}$$

![去畸变后的 0907 前视真实帧 CH05_006586](/notes/internship/8824-tsr-guide/01_undist_CH05_006586.jpg)

*图 1-1：去畸变后的 0907 前视主摄实拍帧（`CH05_006586.jpg`，1920×1080）。画面顶部大型蓝底门架道路指引标志为贯穿本文全链路的主示例资产 `s0907_t0002`（33 帧观测、3 级高置信）。*

### 1.2 关键外参修正：原厂俯仰角与实测路面仰角的 `1.52°` 偏差

- **原厂标定局限**：`calibration_0907.json` 给出 `pitch = +3.735°`（相对**车体**），但车辆装载姿态会改变车体相对**路面**的仰角。
- **消失点总体最小二乘（TLS）实测**：对 `1,030 / 1,101` 帧的平行车道线做 TLS 直线拟合求消失点（$v_{\mathrm{vp}} = 639.0\text{ px}$），测得相机相对路面的**生效上仰角**为 $\theta_{\mathrm{eff}} = +5.256^\circ \pm 0.048^\circ$，与原厂相差 **`1.52°`**（同期实测偏航角 `-1.28°` 与原厂 `-1.327°` 仅差 `0.047°`）。
- **相机高度核定**：原标定写 `1.6795 m`（反算车道宽偏大至 `4.08 m`），核定采用 `h = 1.60 m`（对应实测车道宽 `3.899 m`，MAD `0.211 m`）。

---

## 第 2 章：TSR 感知检测、几何多帧跟踪与旧台账失败复盘

### 2.1 目标检测与几何关联图跟踪（`geometry_tracker_v2.py`）

对 1,101 帧运行 TSR 感知模型，输出 `1,398` 个候选检测框 `proposals.parquet`，覆盖 5 个资产大类：交通标志 `traffic_sign`（658）、路面标线 `road_marking`（306）、临时设施 `vehicle_dynamic`（217）、交通信号灯 `traffic_light`（213）、电子眼 `camera`（4）。

![0907 路线单帧 TSR 目标检测实图](/notes/internship/8824-tsr-guide/02_tsr_det_example.jpg)

*图 2-1：0907 路线单帧 TSR 感知检测示例（`det_example.jpg`），同步检出悬臂交通标志、信号灯与路面箭头标线。*

`/home/yjl/3dgs/roadgs/tracking/geometry_tracker_v2.py` 在候选帧对间对同类检测框中心 $\mathbf{x}_1, \mathbf{x}_2$ 计算基础矩阵 $\mathbf{F}$ 下的 **Sampson 一阶极线距离**：

$$d_{\mathrm{Sampson}}^2(\mathbf{x}_1, \mathbf{x}_2) = \frac{(\mathbf{x}_2^\top \mathbf{F} \mathbf{x}_1)^2}{(\mathbf{F}\mathbf{x}_1)_1^2 + (\mathbf{F}\mathbf{x}_1)_2^2 + (\mathbf{F}^\top\mathbf{x}_2)_1^2 + (\mathbf{F}^\top\mathbf{x}_2)_2^2}$$

通过极线门后执行 DLT 三角化与重投影一致性检验，连通分量输出 `tracks_v2.parquet`，从 1,398 个提案框中聚合出 **92 条多帧轨迹**（用上 891 框）。

| 交通标志多帧跟踪观测序列 | 路面箭头标线多帧跟踪观测序列 |
| :---: | :---: |
| ![交通标志多帧跟踪](/notes/internship/8824-tsr-guide/03_track_sign.jpg) | ![路面箭头标线多帧跟踪](/notes/internship/8824-tsr-guide/04_track_arrow.jpg) |

*图 2-2：多帧跟踪关联实拍序列。左为交通标志由远及近连续帧关联，右为路面箭头标线连续帧关联。*

### 2.2 为何推翻 2026-09-08 旧台账

旧台账（`assets_final.parquet`）因无先验全局 SfM 尺度漂移 **`749×`**，被迫对 51 个离地资产用“国标尺寸先验反推距离 + 抓拍 GPS”；叠加抓拍日志 `38.5%` 位置重复，导致 81 条入库资产中 **`41` 条（`51%`）需人工复核**，贴地类经验散布达 `1.48 m`，极端资产漂离轨迹 `48.6 m`。

---

## 第 3 章：P0 米制 ENU 位姿恢复（尺度漂移 `749× → 4.66%`）

`/home/yjl/p0_pose/` 通过 6 步管线（`s1` → `s1b` → `s2` → `s3` → `s4` → `s5`）恢复 1,101 帧米制 ENU 位姿。整条 8824 管线的四大核心几何与系统机理总览如下：

![8824 TSR 管线四大核心几何与系统机理](/notes/internship/8824-tsr-guide/fig02_tsr_core_mechanisms.jpg)

### 3.1 S1 分窗与 S1b RTS 卡尔曼参考轨迹融合（`p0/gpsfuse.py`）

先按累计里程切为 `32` 个重叠窗口（窗长 `150 m`、步进 `75 m`）。实测发现 `Result_49.csv` 抓拍日志中 `38.5%` 的相邻记录位置完全重复，导致位置差分与 SfM 相关系数仅 `+0.338`，而**速度列积分**与 SfM 相关达 **`+0.902`**（总里程仅差 `0.4%`）。因此 `p0/gpsfuse.py` 以车速 $v_k$ 与航向 $\psi_k = \frac{\pi}{2} - \mathrm{angle}_k$ 作运动预测、原始位置 $\mathbf{z}_k = [E_k, N_k]^\top$ 作量测，执行前向卡尔曼 + Rauch-Tung-Striebel (RTS) 后向平滑：

$$\mathbf{x}_k = \mathbf{x}_{k-1} + v_k \Delta t_k \begin{bmatrix} \cos\psi_k \\ \sin\psi_k \end{bmatrix} + \mathbf{w}_k, \qquad \mathbf{Q}_k = \mathbf{B}(\psi_k)\,\operatorname{diag}\!\left((\sigma_v \Delta s_k)^2,\; (\sigma_\psi \Delta s_k)^2\right)\mathbf{B}(\psi_k)^\top, \qquad \mathbf{z}_k = \mathbf{x}_k + \mathbf{n}_k$$

```python
# /home/yjl/p0_pose/p0/gpsfuse.py (L46-L65)
for k in range(n):
    if k > 0:
        x = x + u[k]
        c, s = np.cos(psi[k]), np.sin(psi[k])
        B = np.array([[c, -s], [s, c]])
        P = P + B @ np.diag([q_along[k], q_lat[k]]) @ B.T
    xp[k], Pp[k] = x, P
    K = P @ np.linalg.inv(P + R)
    x = x + K @ (z[k] - x); P = (np.eye(2) - K) @ P
    xf[k], Pf[k] = x, P

xs = xf.copy(); Ps = Pf.copy()
for k in range(n - 2, -1, -1):
    Ck = Pf[k] @ np.linalg.inv(Pp[k + 1])
    xs[k] = xf[k] + Ck @ (xs[k + 1] - xp[k + 1])
    Ps[k] = Pf[k] + Ck @ (Ps[k + 1] - Pp[k + 1]) @ Ck.T
```

融合后参考轨迹与 SfM 的位移相关性从 `+0.338` 跃升至 **`+0.906`**。

### 3.2 S2 分窗 SfM、S3 路面众数定尺与 S4 子图 Sim(3) 位姿图

1. **S2 修复 `pycolmap` 副本 Bug**：`o.get_mapper()` 返回副本导致 `init_min_tri_angle = 1.5` 静默失效（默认 `16°` 使 32 窗全败）；改为直接设 `o.mapper.init_min_tri_angle = 2.0` 与 `init_max_forward_motion = 1.0` 后，**`31 / 32` 窗 100% 帧注册**（重投影 `0.97–1.16 px`）。
2. **S3 直方图众数替代中位数（`p0/scale.py`）**：由生效上仰角 $\theta = 5.256^\circ$ 得相机系“下”方向 $\mathbf{d}_{\mathrm{cam}} = (0, \cos\theta, -\sin\theta)^\top$，旋回子窗系 $\mathbf{d}_{w,i} = \mathbf{R}_i^\top\mathbf{d}_{\mathrm{cam}}$（离散仅 `0.18°`）。原中位数被路侧污染偏移 `11–36%`；改为仅取图像最底 `22%`（$v > 842$，车前 4–10 m 路面）求**直方图众数** $h_{\mathrm{sfm}}$（峰内占比 `88–92%`），定尺 $s_k = 1.60 / h_{\mathrm{sfm},k}$。
3. **S4 子图 Sim(3) 位姿图（`p0/graph.py`）**：仅优化 31 窗 × 7 自由度 = **`217` 个参数**（不拆散窗内 `~1.0 px` 相对几何），`10 s` 收敛：

$$\min_{\{\mathcal{T}_k\}_{k=1}^{31}} \sum_{(a,b)\in\mathcal{O}} \left( \left\|\frac{\mathbf{P}_a - \mathbf{P}_b}{0.20}\right\|_2^2 + \left\|\frac{\operatorname{Log}(\mathbf{R}_a^\top \mathbf{R}_b)}{0.30^\circ}\right\|_2^2 \right) + \sum_{k=1}^{31} \left( \left\|\frac{\mathbf{R}_k \mathbf{d}_k - (0,0,-1)^\top}{0.5^\circ}\right\|_2^2 + \left(\frac{s_k h_{\mathrm{sfm},k} - 1.60}{0.03 \times 1.60}\right)^2 + \sum_{i\in W_k} \left\|\frac{\mathbf{P}_{k,i}^{xy} - \mathbf{g}_i}{1.0}\right\|_2^2 \right)$$

| 验收指标 | 基线无先验全局 SfM | P0 子图 Sim(3) |
| :--- | :---: | :---: |
| 坐标系 | 任意无尺度 | **米制 ENU**（1,101 帧） |
| 分段尺度最大偏离 1 | **`749.46`** | **`0.0466` (`4.66%`)** |
| 总里程 vs 参考轨迹 | — | **`−0.11%`** |
| 可信车速段（35–45 km/h）一致度 | — | **`0.08%`**（尺度比 `1.0008`） |
| 窗间接缝中位 | — | `0.509 m` |

---

## 第 4 章：P1 路面解析重建与 P2 自研平面扫描 MVS

P1 与 P2 互补分工：无纹理沥青路面交给 P1 解析反投影；离地标志、信号灯、杆件与龙门架交给 P2 自研平面扫描 MVS。

### 4.1 P1 路面解析点云与标线漆宽实测（`p1_ground.py` … `p1_final.py`）

P0 位姿图已把局部路面摆正为 $z = C_{z,i} - 1.60$。掩膜 `2,328` 个动态目标框（膨胀 `10 px`）后逐像素求射线-平面交点，由纵向分辨率预算 $\Delta D \approx D^2 / (f_y h)$（$D=8\text{ m}$ 时 $\Delta D=3.5\text{ cm}$）截取 `D < 8 m` 形成 **`955` 万体素**（`@5 cm`）高精子集。在世界系 BEV 上直接量测 100 条车道虚线最小外接矩形短边：实测漆宽中位 **`21.0 cm`**（相对国标 15 cm 展宽 **`+6.0 cm`**），反推位姿姿态误差 $\sigma_\theta \approx \mathbf{0.09^\circ}$。

![P1 拉直路带曲线坐标正射图 bev_curvi_600](/notes/internship/8824-tsr-guide/05_p1_bev_curvi_600.png)

*图 4-1：P1 拉直路带正射图（`bev_curvi_600.png`，`5 cm/px`）。白色虚线标线锐利；约 `2.3 m` 周期明暗条纹来自逐帧自动曝光差异，路外锯齿来自高于路面的路缘破坏平面假设。*

### 4.2 P2 自研纯 PyTorch 平面扫描 MVS（`p0/mvs.py`）

因 `pycolmap 4.1.1` 为 `without CUDA` 版本，用 ~300 行纯 PyTorch 自研平面扫描 MVS：按里程选 `8` 源帧、96 层逆深度 $[3, 60]\text{ m}$、单应 $\mathbf{H}_{r\to s}(d) = \mathbf{K}(\mathbf{R}_{sr} + \mathbf{t}_{sr}\mathbf{e}_3^\top / d)\mathbf{K}^{-1}$，以 `7×7` ZNCC 取最优 `k=3` 帧均值抗自动曝光与遮挡。修复原 `eps = 1e-4` 压低低方差路面相关 10 倍的 Bug，改为 `eps = 1e-9` + 显式纹理门 `min_std = 0.012`。4 卡 `166 s` 算完 `1,091` 帧深度图，经 `≥ 3` 帧体素多视一致性剔除 `59%` 虚假体素，产出 **`420` 万个 `15 cm` 体素**（`83%` 位于路面以上），相对 COLMAP 三角化真值中位误差 **`4.56%`**（高置信组 `3.37%`）。

---

## 第 5 章：资产三维重定位、四条独立核验与瓦片化（`asset8824`）

### 5.1 两类几何分治定位（`a/geom.py` + `run/a1_locate.py`）

- **离地类（51 个：标志 39、信号灯 11、电子眼 1）—— Huber 重加权多视三角化**：
  $$\min_{\mathbf{X}\in\mathbb{R}^3} \sum_{i=1}^{m} w_i \left\|(\mathbf{I} - \mathbf{d}_i\mathbf{d}_i^\top)(\mathbf{X} - \mathbf{o}_i)\right\|_2^2 \iff \left(\sum_{i=1}^m w_i \mathbf{P}_i\right)\mathbf{X} = \sum_{i=1}^m w_i \mathbf{P}_i \mathbf{o}_i$$
  最多 8 轮 IRLS 按重投影残差 $e_i$ 更新 Huber 权重（$\delta = 8.0\text{ px}$），同步检查条件数 $\kappa(\mathbf{A}) \le 10^{12}$ 与最大射线夹角 $\alpha_{\max}$。
- **贴地/立地面类（41 个：标线 30、临时设施 11）—— 射线-路面求交 + MAD 滤波**：射线与 $z = C_{z,i} - 1.60$ 求交（剔除 $t > 60\text{ m}$），再以 $r_i < \max(3\cdot\mathrm{MAD},\; 0.5\text{ m})$ 剔除异常交点取均值。

```python
# /home/yjl/asset8824/a/geom.py (L99-L118)
w = np.ones(len(obs))
for _ in range(max_iter):
    X, _, cond = triangulate(O, D, w)
    if X is None: return None
    err = np.array([
        np.hypot(pr[0] - u, pr[1] - v) if (pr := reproject(X, K, R_cw, C)) else 1e6
        for (R_cw, C, u, v) in obs
    ])
    nw = np.where(err <= huber_px, 1.0, huber_px / np.maximum(err, 1e-6))
    if np.allclose(nw, w, atol=1e-3):
        w = nw; break
    w = nw
```

### 5.2 四条独立核验与瓦片导出（`a2_verify.py` / `a3_tiles.py` / `a4_site.py`）

| 核验维度 | 独立证据来源 | 实测结果 |
| :--- | :--- | :--- |
| **① 国标挂高核验** | 定位高度 vs GB 14886 / GB 5768 | 信号灯中位 **`6.43 m`**（**`11/11`** 落入 `5.5–7 m`）；标志中位 **`3.49 m`**（`37/39` 落入 `1.8–7.5 m`）；电子眼 `5.98 m`（`1/1`） |
| **② MVS 点云支持** | P2 平面扫描点云（独立于框三角化） | `0.5 m` 内 **`85/92 (92.4%)`**；`1.0 m` 内 **`97.8%`**；`1.5 m` 内 **`100%`**；最近点距中位 `0.07–0.15 m` |
| **③ 与旧台账位移** | 对比 09-08 旧台账 | 位移中位 **`5.60 m`**（沿路 `4.26 m` vs 横向 `2.45 m`）；最大离轨迹距 `48.6 m → 24.4 m` |
| **④ 几何自洽性** | 重投影 RMS / 夹角 / 贴地散布 | 离地 RMS 中位 **`2.27 px`**、最大夹角中位 **`17.4°`**；贴地散布 **`1.48 m → 0.206 m`** |

质量分级产出 3 级 `37` 条、2 级 `45` 条、1 级 `10` 条，**81 条入库资产需复核率由 `51%` 降至 `12%`**。随后 `a3_tiles.py` 合并 `420 万` MVS + `318 万` 抽稀路面点（共 **`7,390,985` 点**）切分为 `145` 块 `40 m` 紧凑二进制瓦片（每块 $4 + 15N$ 字节，共 `111 MB`）；`a4_site.py` 按 $S = \mathrm{area} / (1 + |d - 12|)$ 挑选最佳实景帧，导出 `205 KB` 的 `site/data.json`。

---

## 第 6 章：只读深度审计（`run/b1`–`b8` 暴露的 5 个真实问题）

1. **录像与定位存在 `+1.7 s` 时间同步偏移**：车速互相关 `+1.65 s`（$r: 0.968 \to 0.991$）、转向率 `+1.75 s`、位姿图代价最小在 `+1.8 s`。按 44 km/h 换算，当前线上资产绝对坐标滞后真实位置约 `20 m`（相对几何与个数不受影响）；离线预演（$\tau=1.7\text{ s},\; h=1.50\text{ m}$）表明重跑 P0→P2→a1–a4 后定位残差可从 **`2.57 m` 降至 `0.59 m`**。
2. **相机高度 `10 cm` 争议**：流程用 `1.60 m`，多路几何实测指向 `~1.50 m`，箭头散布在 `1.55–1.60 m` 最小，需现场复测。
3. **3 对标志因细类跳变断裂重复 vs 同杆异牌**：叶子级类别门把 `t0001+t0003`、`t0035+t0036`、`t0091+t0093` 拆成两串；但同杆并排悬挂的 `t0020/t0022`、`t0091/t0092` 距离同样极近，绝不能按距离盲合。
4. **落单提案框**：1,398 框用上 891 个，剩余 `507` 个落单框含标志 7 组、信号灯 1 组、标线 1 组漏记候选。
5. **MVS 竖直盲区**：沿 $z$ 轴挪动 `1.5 m` 仍有 `57%` 通过 MVS 支持检验，高度需与国标挂高联合校验。

| 重复断裂案例（`t0091 + t0093` 同一块 49t 限重牌） | 同杆异牌反例（`t0091` 49t 限重牌 vs `t0092` 14t 轴重牌） |
| :---: | :---: |
| ![重复合并案例 t0091+t0093](/notes/internship/8824-tsr-guide/06_audit_dup_0091_0093.jpg) | ![同杆异牌反例 t0091 vs t0092](/notes/internship/8824-tsr-guide/07_audit_samepole_0091_0092.jpg) |

*图 6-1：审计证据对照实图。左图两段轨迹相距 `0.32 m`、观测帧互补且实拍为同一块 49t 限重牌；右图两块标牌上下同杆悬挂、同帧检测框分离，系统严格保留为独立档案。*

---

## 第 7 章：8824 双视图服务与 TSR 二维地图工作台（最终成果）

后端 `serve.py` + `map2d_api.py` 零拷贝直读 `3dgs/data/0907/frames`（省 `818 MB`），提供按宽缩放实景图（LRU `128`）、外扩 `20%` 目标特写（LRU `256`）以及局部半径 `25/40/80 m` 瓦片裁剪 + `≤ 200,000` 点固定种子抽稀 + `gzip` 传输。

前端 `site/map2d/` 零构建原生实现：支持 Esri 卫星 / OSM 街道 / 离线网格三底图；20+ 国标 SVG 图标；缩放 `< 18.5` 自动聚合，`≥ 18.5` 螺旋错开并绘引导线指向真实经纬度；`quality.js` 以签名校验非破坏性合并 3 组确认重复标志（`92 → 89` 档案，保留全部 `840` 条观测）并用同帧检测框 IoU 分级 `8` 对待核对 / `25` 对同帧分离资产对；`scene.js` 懒加载 Three.js 渲染局部点云并标注金色资产位置与青色相机视线。

![8824 TSR 二维地图工作台卫星影像全线总览](/notes/internship/8824-tsr-guide/08_map2d_overview_satellite.png)

*图 7-1：`/map2d/` 卫星影像全线总览（2.26 km 路线、89 条规范资产档案、自动聚合簇与主案例 `s0907_t0002` 聚焦卡片）。*

![全图层开启近景展开与近邻自动错开](/notes/internship/8824-tsr-guide/09_map2d_all_layers_zoomed.png)

*图 7-2：近景展开效果 —— 国标 SVG 图标、近邻自动错开引导线、防碰撞中文标签与复核角标。*

![主案例 s0907_t0002 实景与检测详情工作台](/notes/internship/8824-tsr-guide/10_map2d_asset_detail_photo.png)

*图 7-3：主案例大型蓝底道路指引标志（`s0907_t0002`）实景与检测详情 —— 高清原图、SVG 黄色检测框、目标特写及 33 帧观测胶片条。*

| 主案例 `s0907_t0002` 周边 25 m 局部三维点云 | 人行横道标志 `s0907_t0000` 周边 25 m 局部三维点云 |
| :---: | :---: |
| ![s0907_t0002 25m 局部三维](/notes/internship/8824-tsr-guide/11_map2d_s0907_t0002_3d.png) | ![s0907_t0000 25m 局部三维](/notes/internship/8824-tsr-guide/12_map2d_s0907_t0000_3d.png) |

*图 7-4：「周边三维」25 m 近景（各满载 200,000 点）。左图清晰可见蓝色门架大牌面、横梁、车道线与观测视线；右图清晰可见白色斑马线、黄色网状线、蓝色人行横道标志立杆与青色相机视线。*

![资产重复核查工作台与 3 组照片核对合并记录](/notes/internship/8824-tsr-guide/13_map2d_quality_review.png)

*图 7-5：「资产重复核查」工作台 —— 顶部汇总 89 档案 / 840 观测 / 8 对待核对，展开区留痕 3 组照片核对合并依据，下方左右特写对照待核对邻近资产对。*

| OpenStreetMap 街道底图模式 | 原 8824 全量三维点云查看器（`/` 入口） |
| :---: | :---: |
| ![OSM 街道底图模式](/notes/internship/8824-tsr-guide/14_map2d_basemap_street.png) | ![原 8824 三维查看器](/notes/internship/8824-tsr-guide/15_viewer3d_overview.png) |

*图 7-6：多底图与双视图互通。左为 OSM 街道底图；右为原 `/` 全量三维查看器（展示 `s0907_t0002` 底层重投影 RMS `2.77 px`、夹角 `19.5°`、最近 MVS 距 `0.07 m` 等几何核验量）。*

---

## 第 8 章：量化成果总账与后续工程演进

| 环节 | 核心量化成果 | 相对基线 / 旧方案改善 |
| :--- | :--- | :--- |
| **P0 米制位姿** | 1,101 帧米制 ENU，分段尺度最大偏离 `4.66%`，可信车速段一致度 `0.08%` | 尺度漂移 **`749× → 4.66%`**；参考轨迹相关性 `+0.338 → +0.906` |
| **P1 + P2 点云** | P1 高精路面 `955 万` 体素（@5 cm，标线展宽 `+6.0 cm`）；P2 离地 MVS `420 万` 体素（@15 cm，误差 `4.56%`） | 多视一致性剔除 `59%` 虚假体素；P1/P2 互补覆盖路面与离地资产 |
| **资产重定位** | `92` 条定位记录 → 前端签名合并为 `89` 档案（`78` 入库 + `11` 临时设施，`840` 观测） | 正式入库需复核率 **`51% → 12%`**；贴地散布 `1.48 m → 0.206 m`；MVS `1.5 m` 支持 **`100%`** |
| **8824 线上服务** | 双视图只读服务（`/map2d/` + `/`），145 瓦片（111 MB），`data.json` 205 KB | 零拷贝直读省 `818 MB`；单资产局部 3D 裁剪 `≤200k` 点 + gzip |

后续优先项：① 应用 `+1.7 s` 时间同步校正并重跑全链路（约 20–30 min，残差 `2.57 m → 0.59 m`）；② 现场复测相机真实安装高度（1.60 m vs ~1.50 m）；③ 放宽跟踪器叶子级类别门并回收 507 落单框中的有效漏记；④ 将 `serve.py` 迁入 `systemd` 托管。

> 👉 查看完整视频演示与功能章节跳转：[8824 TSR 二维地图作品集展示页 →](/notes/demo/8824-tsr-map/)

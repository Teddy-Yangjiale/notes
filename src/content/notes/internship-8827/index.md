---
title: "8827：车载单目长直走廊三维高斯（3DGS）重建与渲染全流程"
date: 2026-11-09
updated: 2026-12-16
summary: "完整拆解 7,992.6 m 单目道路走廊的 3DGS 全链路：非对称分块与 g10 一致性归因、手写稀疏 LM + 舒尔补 6-DoF 束平差（重投影 -72%）、8826 540p SH0 28 B 路面尾排导出、8827 1080p SH3 三源初始化与单前视清晰度上限证伪，以及 8832 四模式浏览器渲染与 float16 2.00 m ULP 量化断崖实验。"
tags: ["实习", "3D Gaussian Splatting", "单前摄重建", "BA", "WebGPU"]
series: "internship"
order: 9
shortTitle: "8827：3DGS 高斯重建与渲染"
---

> **交互视频展示**：想先直接观看 8826 自定义 WebGL2 3DGS 实时漫游、三路像素锁死同步对比与 8832 `float16` vs WebGPU `RayGS` 拖动滑杆，请进入 [端口 8826 交互演示与作品集展示页](/notes/road-8826-demo/)；观看 8827 城市 4K 深度网格街景漫游与 Spark 3DGS 实机录屏请进入 [端口 8827 作品展示页](/notes/showcase/8827/)。上游标定射线环境点云与轨迹构建全流程见上一篇 [8826：车载单目道路三维点云重建全流程](/notes/internship-8826/)。

## 第 0 章：大场景单目走廊 3DGS 全貌与三端口分工

### 0.1 端到端流水线总览

离散点云虽然几何刚性强，但放大看存在空洞与离散颗粒感；为了把 8 km 城市道路重建为照片级连续三维表面，项目引入了 **3D Gaussian Splatting（3DGS）**。但在**单目前视、长直前进、多车干扰、公里级跨度**的真实车载场景下，直接套用开源 3DGS 管线会在 4 个环节全面失效：
1. **2D 平面轨迹位姿抖动**：车高恒定 `1.475 m`、零俯仰/横滚抖动的 2D 轨迹在像面上存在 `2~6.5 px` 帧间错位，直接训练 3DGS 必然整体发糊；
2. **前向走廊极点退化与针状拉丝**：视线近似平行于运动方向，近处路面与远处高楼缺乏横向视差，高斯容易沿视线拉成细长针片或飘成半透明浮片；
3. **行车自动曝光与动态车遮挡**：相邻帧自动曝光跳变会诱导 3DGS 在相机前长出“调光浮膜”；行驶车辆与树叶缝隙天空会污染几何表面；
4. **公里级坐标的浏览器 `float16` 精度断崖**：大坐标直接送入 WebGL 半精度压缩打包器，会把厘米级高斯强行吸附到 `2.0 m` 粗网格线上，导致路面撕裂成条纹。

整个 3DGS 工程体系正是围绕破解这 4 个痛点逐步构建起来的，全流程分为 6 个阶段：

![大场景单目走廊 3DGS 重建与渲染六阶段全流程架构图（端口 8826 与 8827）](/notes/internship/gaussian-guide/fig01_gs_pipeline_overview.webp)

三套端口在 3DGS 链路中的上下游数据分工如下：

| 阶段 / 分支 | 核心脚本与端口 | 核心输入 $\to$ 输出 | 解决的关键工程问题 |
| :--- | :--- | :--- | :--- |
| **Stage 1：分块与归因** | `g01_chunks` / `c00_chunks` / `g10_consistency` | `track0903.npz` $\to$ 51 块（8826）/ 35 块（8827）+ `consistency.json` | 单前视非对称窗口 `-45/+10 m` 与 `-70/+30 m`；定量定位 `1.98 px` 位姿抖动 |
| **Stage 2：6-DoF 束平差** | `g11_ba.py`（8826 & 8827 共享） | 去车 RootSIFT + 轨迹先验 $\to$ `work/gs/ba/*.npz` | 纯 NumPy 舒尔补消元 + `400 m` 远景旋转锁，51 块重投影误差 `-72%` |
| **Branch A：8826 轻量化 3DGS** | `g02_train` $\to$ `g04_pick` $\to$ `g03_index` | 540p + SH0 + MCMC 900k $\to$ `28 B/gs` `.bin`（452.7 MB） | 路面尾排零拷贝跳过、+1.35 dB PSNR、自研 WebGL2 EWA + Worker $O(N)$ 排序 |
| **Branch B：8827 1080p 3DGS** | `e03_depth` $\to$ `e04_train` $\to$ `e05_export` | 1080p + SH3 + DA3 三源初始化 $\to$ SuperSplat PLY（1.70 GB） | 米制 `noise_lr` 调优、ENU 原样导出免 Wigner-D 旋转、证伪单前视清晰度上限 |
| **Branch C：8832 渲染精度对比** | `radix8832`（软链 8827 `g1_00`） | 同一 `58.22 MB` 压缩 PLY $\to$ 4 模式同视口受控基准 | 定位 Spark `float16` `2.00 m` ULP 断崖，验证 WebGPU `RayGS` 60 FPS 锐度优势 |

### 0.2 坐标与球谐约定速查

- **8826 离线训练与导出**：训练在块内局部坐标进行，导出 `site2/gs/*.bin` 时转为 Three.js 右手查看器系 $(X_v, Y_v, Z_v) = (E, U, -N)$；因采用 **0 阶球谐（SH0，与视角无关纯 RGB）**，坐标旋转不改变颜色系数。
- **8827 离线训练与导出**：训练时减去该块相机水平均值原点 `ORG = [mean(E), mean(N), 0.0]`（高度 $U$ 不减，保持 $z=0$ 为路面）；落盘 `params.npz` 与 `scene.compressed.ply` 时加回 `ORG` 并**保持原始 ENU 坐标不旋转**，原因在于 8827 启用了 **3 阶球谐（SH3，每通道 15 个高阶方向基，共 45 个 `f_rest` 系数）**——若离线旋转点云坐标系必须同步乘以 Wigner-D 旋转矩阵，而保留原始 ENU 仅需前端设置 `mesh.rotation.x = -Math.PI / 2` 即可由着色器在局部 ENU 系中正确求值球谐。

---

## 第 1 章：非对称走廊分块与帧间一致性定量归因（`g01` / `g10`）

### 1.1 非对称里程分块与停车帧剔除（`g01_chunks.py` / `c00_chunks.py`）

单张 GPU 无法把 8 km 全线一次性塞进显存训练，必须沿路切块。但单目前视相机只看车前方——对于一段核心路面 $[s_0, s_1]$，真正拍到核心区前半段地物的相机，实际上位于车辆**尚未驶入核心区之前**的几十米内；而车辆驶过 $s_1$ 后，车前摄已经背对核心区、只能拍到很少的尾部边缘。

因此系统放弃对称切块，改用**前长后短的非对称缓冲窗口**：
- **端口 8826（`gs/g01_chunks.py`）**：将 5 个无隧道可用段（`7,992.6 m`）按核心段长约 **`160 m`** 切为 **`51` 块**；每块向后（车来方向）前伸 **`45 m`**、向前（车去方向）后伸 **`10 m`**，并按相邻帧距 `MIN_STEP = 0.6 m` 过滤红绿灯停车静止帧，全线共 `5,962` 帧相机实例（每块约 70~180 帧）。
- **端口 8827（`c00_chunks.py`）**：将同一 5 段按核心段长 `≤ 240 m` 切为 **`35` 块**（`g0_00..g4_02`），前伸 **`70 m`**、后伸 **`30 m`**（每块训练帧 99~414 张）。

### 1.2 第一版 3DGS 为何发糊？`g10_consistency.py` 双项定量归因

最初用 8826 的 2D 平面轨迹 `track0903.npz`（`z ≡ 1.475 m`，固定外参角）直接训练第一版 3DGS（`site2/gs_track/`），结果全线 51 块留出帧线性校色 PSNR 中位数仅有 **`20.47 dB`**——肉眼观察相当于 `960×540` 原图整体糊掉 `3~4 px`，指示牌文字和护栏立柱发虚。

在决定是否投入开发 6-DoF 束平差之前，`viewer8826/gs/g10_consistency.py` 抽取全线 `173` 帧稠密点图执行了两组互检实验（结果落盘为 `work/gs/consistency.json`）：
1. **重投影位移 vs 双向 LK 光流（检验位姿误差，`A → A+2`）**：将有深度点的角点按 2D 轨迹位姿投射到两帧后的画面，与双向金字塔 LK 光流（前/后闭环误差 `< 0.7 px`）实测像素位移对比，以静态路面点残差的中位向量作为整帧位姿投影偏移 `pose_shift_px`；
2. **相邻点图深度互检（检验深度源噪声，`A → A+5`）**：将帧 $A$ 经定标的三维点反投至 5 帧后的 `ABot-Recon` 点图 $C$，统计同一物理表面的相对深度差 $|\hat{z}_A - z_C| / z_C$。

**实测定量归因结论（`960×540` 像素基准）**：

| 误差来源 | 中位数（P50） | P75 分位 | P90 分位 | 物理含义 |
| :--- | ---: | ---: | ---: | :--- |
| **2D 轨迹帧间位姿投影偏移** | **`1.984 px`**（`0.186°`） | `3.574 px` | **`6.536 px`**（`0.613°`） | 车辆真实悬架俯仰、横滚、路拱起伏打破了“平面+恒高”假设，每两帧像面就漂移 2~6.5 像素 |
| **ABot-Recon 相邻 5 帧深度差（路侧）** | **`5.8%`** | — | `17.7%` | **`15 m` 以内近景中位跳变高达 `8.2%`**；静态路面因结构简单仅 `2.9%` |

这一诊断直接锁定了第一优先级瓶颈：**位姿每两帧 2~6.5 像素的俯仰/横滚/起伏抖动，超出了 3DGS 亚像素多视一致性的容忍极限**，必须先在每个分块内恢复完整的 6-DoF 相机位姿。

---

## 第 2 章：手写稀疏 LM + 舒尔补 6-DoF 束平差（`g11_ba.py`）

为了兼顾**单目走廊不漂尺**（不能丢掉 2D 轨迹已锁定的米制里程）与**亚像素多视对齐**（放开每帧俯仰、横滚、航向与厘米级起伏），项目在 `viewer8826/gs/g11_ba.py`（带行号离线源码见 [g11_ba.py](/notes/internship/8826-lesson/code/g11_ba.py.html)）中实现了一套纯 NumPy 向量化的稀疏 Levenberg-Marquardt + 舒尔补（Schur Complement）6-DoF 束平差器。其核心矩阵消元原理与其他 3DGS 核心机制总览如下：

![走廊 3DGS 四大核心算法机理：舒尔补 6-DoF BA、前向走廊正则与 MCMC、28 字节路面尾排与 ENU 球谐、浏览器 EWA 与 float16 ULP 断崖](/notes/internship/gaussian-guide/fig02_gs_ba_and_training_mechanism.webp)

### 2.1 特征追踪、Sampson 预筛与远景 `400 m` 纯旋转罗盘（L48–L81, L154–L192）

1. **去车去引擎盖 RootSIFT**：在去畸变 `960×540` 图上遮罩底部引擎盖（`row ≥ 512`）及重度膨胀后的 `SAM 3` 动态车辆掩膜（`grow=15, down=14`），提取最多 `5,000` 个 **RootSIFT**（L1 归一化后逐元素开方）。
2. **多步长匹配 + Sampson 极线预筛 + MAGSAC**：对帧间隔 $d \in \{1, 2, 3, 5\}$ 且轨迹距 `< 16 m` 的帧对，依次过 Lowe 比值检验（`0.8`）、互最近邻、基于轨迹初值的 **Sampson 一阶极线距离预筛（`< 8 px`）** 与 `cv2.findEssentialMat(..., USAC_MAGSAC)` 外点剔除。
3. **并查集建轨 + `400 m` 远景旋转锁**：通过路径压缩并查集将跨帧匹配串为 3D 点轨迹（保留观测数 `≥ 3`，超长轨迹均匀抽稀至最多 8 观测），用首尾帧三角化得到初始 3D 点 $\mathbf{X}_0$。对视差过小、三角化深度落出 `[1, 400] m` 的远景建筑不直接丢弃，而是将其初始化在沿视线 **`400 m`** 处作为**“纯旋转罗盘”**参与优化，极大稳住了单目走廊的姿态角。

### 2.2 带双层轨迹先验的联合目标函数与舒尔补解析推导（L86–L151）

固定已标定内参 $K$，同时优化块内全部 $n$ 帧相机的 6-DoF 增量（相机系小旋转矢量 $\boldsymbol{\omega}_i \in \mathbb{R}^3$、车体系三维平移改正 $\mathbf{d}_i \in \mathbb{R}^3$）与 $m$ 个三维地标点 $\mathbf{X}_j \in \mathbb{R}^3$：

$$\min_{\{R_i, \mathbf{t}_i\}, \{\mathbf{X}_j\}} \sum_{(i,j)\in\mathcal{O}} \rho_{\text{Huber}}\!\left(\left\|\pi\!\left(K R_i^\top(\mathbf{X}_j - \mathbf{t}_i)\right) - \mathbf{u}_{ij}\right\|_2;\; 1.5\right) + \frac{1}{2}\sum_{i=0}^{n-1}\left(\left\|\frac{\mathbf{d}_i}{\boldsymbol{\sigma}_t}\right\|_2^2 + \left\|\frac{\boldsymbol{\omega}_i}{\boldsymbol{\sigma}_r}\right\|_2^2\right) + \frac{1}{2}\sum_{i=0}^{n-2}\left\|\frac{\Delta\mathbf{v}_i}{\boldsymbol{\sigma}_{\text{rel},i}}\right\|_2^2$$

三类约束各司其职：Huber 重投影项（$\delta = 1.5\text{ px}$）拉齐全块亚像素一致性；绝对先验 $\boldsymbol{\sigma}_t = (0.05,\; 0.10,\; 0.03)\text{ m}$、$\boldsymbol{\sigma}_r = 1.0^\circ$ 将整块锚定在 `track0903.npz` 上；相邻帧相对位移先验 $\boldsymbol{\sigma}_{\text{rel}}$ 取横向 `3 cm`、纵向 `3 cm + 2% 步长`、高程 `1.5 cm`，既放开悬架俯仰与起伏，又锁死单目相邻帧的米制尺度。

**手写舒尔补消元**：实测 `scipy.optimize.least_squares` 在 ~1 万个 3D 点配 ~100 个相机时几乎不更新相机位姿。由于不同 3D 点之间互不相连，LM 正规方程右下块 $V = V_p + \lambda D_p = \operatorname{blkdiag}(V_1, \dots, V_m)$ 是 $m$ 个独立的 $3\times 3$ 矩阵，可向量化一步批量求逆得 $V^{-1}$，将上万维方程压缩为 `6n × 6n`（如 `600 × 600`）稠密相机系统：

$$\Big(H_c + \lambda D_c - W V^{-1} W^\top\Big)\Delta\mathbf{c} = -\mathbf{g}_c + W V^{-1}\mathbf{g}_x, \qquad \Delta\mathbf{x} = -V^{-1}\bigl(\mathbf{g}_x + W^\top \Delta\mathbf{c}\bigr)$$

求出增量后在 $SO(3)$ 流形上正交更新 $R_i \leftarrow R_i \exp([\delta\boldsymbol{\omega}_i]_\times)$、$\mathbf{t}_i \leftarrow \mathbf{t}_i + V_i\,\delta\mathbf{d}_i$，跑两轮（中间踢除重投影 `≥ 4.0 px` 外点）：

```python
# viewer8826/gs/g11_ba.py (L114-L146)
Jp = np.zeros((no, 2, 3)); Jp[:, 0, 0] = FX / z; Jp[:, 0, 2] = -FX * Xc[:, 0] / z ** 2
Jp[:, 1, 1] = FY / z; Jp[:, 1, 2] = -FY * Xc[:, 1] / z ** 2
Rt = R[OC].transpose(0, 2, 1); Jx = Jp @ Rt; JxW = Jx * wt[:, None, None]
Vp = np.zeros((m, 3, 3)); np.add.at(Vp, OP, np.einsum("kij,kil->kjl", JxW, Jx))
Jc = np.concatenate([Jp @ skew(Xc), -Jp @ (Rt @ V[OC])], axis=2); JcW = Jc * wt[:, None, None]
Wk = np.einsum("kij,kil->kjl", JcW, Jx)

Vinv = np.linalg.inv(Vp + lam * Vp * np.eye(3)[None] + 1e-9 * np.eye(3)[None])
Y = np.einsum("kij,kjl->kil", Wk, Vinv[OP])
Sm = H + lam * np.diag(np.diag(H))
np.add.at(Sm, (6 * OC[PK][:, None, None] + ar6[None, :, None], 6 * OC[PL][:, None, None] + ar6[None, None, :]),
          -np.einsum("pij,plj->pil", Y[PK], Wk[PL]))
rhs = -g.copy(); np.add.at(rhs, 6 * OC[:, None] + ar6[None, :], np.einsum("kij,kj->ki", Y, gx[OP]))
dc = np.linalg.solve(Sm, rhs).reshape(n, 6)
tmp = gx.copy(); np.add.at(tmp, OP, np.einsum("kij,ki->kj", Wk, dc[OC])); dx = -np.einsum("pij,pj->pi", Vinv, tmp)
Rn = R @ Rot.from_rotvec(dc[:, :3]).as_matrix(); Tn = T + np.einsum("nij,nj->ni", V, dc[:, 3:])
```

### 2.3 全线 51 块实测平差收益（`work/gs/ba_stats.json`）

- **重投影精度跃迁**：全线 51 块（`5,962` 帧相机实例）重投影误差中位数 / P90 从 **`0.939 / 2.890 px`** 压低至 **`0.259 / 0.768 px`（下降 `72%`）**；典型块 `s1_08`（73 帧、`10,718` 点，耗时 `96 s`）从 `1.273 px` 压至 **`0.207 px`**；
- **恢复出的真实车体姿态起伏**（全线中位 / P95）：俯仰 `0.15° / 0.56°`、航向 `0.28° / 1.38°`、侧倾 `0.24° / 1.79°`、高程 `1.1 cm / 7.4 cm`；
- **下游复用**：`work/gs/ba/*.npz` 既驱动 8826 全部 3DGS 训练，也被 8827 `e02_poses.py` 继承为全线 6-DoF 街景位姿底座。

---

## 第 3 章：端口 8826 轻量路侧 3DGS 训练、择优与 28 字节尾排导出

### 3.1 3DGS 可微光栅化与 `RGB+ED` 前向模型

每个三维高斯由中心 $\boldsymbol{\mu}_i \in \mathbb{R}^3$、由四元数 $\mathbf{q}_i$ 与对数尺度 $\log\mathbf{s}_i$ 决定的正定协方差 $\Sigma_i = R(\mathbf{q}_i)\operatorname{diag}(\mathbf{s}_i^2)R(\mathbf{q}_i)^\top$、不透明度 $\alpha_i = \sigma(o_i)$ 与颜色/球谐系数参数化。通过 `gsplat 1.5.3`（RTX 5090 `sm_120`）经 EWA 雅可比投射 $\Sigma_{2D} = J R_{\text{w2c}}\Sigma R_{\text{w2c}}^\top J^\top + 0.3 I$ 并有序 Alpha 混合，同时输出颜色 $C(\mathbf{p})$ 与期望深度 $D_{\text{ED}}(\mathbf{p})$：

$$C(\mathbf{p}) = \sum_{i=1}^K c_i\,\alpha_i T_i, \qquad D_{\text{ED}}(\mathbf{p}) = \frac{\sum_{i=1}^K z_i\,\alpha_i T_i}{\sum_{i=1}^K \alpha_i T_i}, \qquad T_i = \prod_{j=1}^{i-1}(1 - \alpha_j)$$

### 3.2 `g02_train.py` 面向单前视走廊的 6 项定制优化

1. **平差离群帧保护门限（`--ba_guard 1/2`）**：筛除单帧修正超限（旋转 `> 3°` 或高程 `> 15 cm`）或相对 9 帧滑动中值突跳的离群帧，借用 `±6` 帧内最近好帧的刚体改正量兜底；
2. **跨帧可见性过滤的稀疏深度监督**：将前后 `ABot-Recon` 定标点云（`1.5~80 m`）反投影至每一训练帧，经 `5×5` 最小深度可见性过滤（`pz < 1.15 * zmin`）消除遮挡生成稀疏深度真值，并用树叶缝隙高亮低饱和规则将天空与 `80 m` 外远景压入 `far` 透明区；
3. **`8 cm` 静态点云初始化 + 逐帧 6 参数曝光仿射**：从 8826 细点云抽稀至 `8 cm` 体素（上限 `60 万` 点）冷启动；为每帧学习 $C_{\text{exp}} = C_{\text{raw}}\odot\exp(\mathbf{e}_{f,0:3}) + \mathbf{e}_{f,3:6}$，吸收自动曝光变化、杜绝调光浮片；
4. **MCMC 固定预算重采样 + 三轴形状正则**：采用 `MCMCStrategy(cap_max=900000)` 淘汰 $\alpha < 0.005$ 死高斯并重采样；加入形状正则 $\mathcal{L}_{\text{shape}}$（惩罚 $s_{\max}/s_{\text{mid}} > 4$、$s_{\max}/s_{\min} > 8$、$s_{\max} > 0.6\text{ m}$）：
   $$\mathcal{L} = 0.8\,\mathcal{L}_1 + 0.2\,(1 - \text{SSIM}) + \lambda_d\,\mathcal{L}_{\text{depth}} + 0.3\,\mathcal{L}_{\text{far}} + \lambda_s\,\mathcal{L}_{\text{shape}} + 0.01\bar{\sigma} + 0.01\bar{s}$$
5. **三版择优策略（`g04_pick.py`）**：按留出帧线性校色 PSNR 在 `_ba` / `_ba1` / `track` 三版中逐块择优——最终 51 块中 **`32` 块选中 `_ba`、`19` 块选中 `_ba1`、`0` 块退回 `track`**。

### 3.3 全线 51 块量化收益与视觉实证

全线 51 块留出帧校色 PSNR 中位数由 `gs_track` 的 **`20.47 dB` 跃升至 `21.78 dB`（中位净增 `+1.35 dB`，最高 `+3.30 dB` 位于 `s2_03`，`39/51` 块 `≥ +1.0 dB`，`0` 块退化）**，SSIM 升至 **`0.744`**。

![全线 51 块 3DGS 在 Track 轨迹位姿 vs 舒尔补 6-DoF BA 位姿下的留出帧校色 PSNR 定量对比](/notes/internship/gaussian-guide/02_8826_ba_psnr_51chunks.webp)

![留出帧实拍微观对照：真值 GT vs 平面轨迹 Track-3DGS vs 6-DoF BA-3DGS（附箭头与指示牌局部放大）](/notes/internship/gaussian-guide/01_8826_gs_ba_qualitative.webp)

### 3.4 `28 B/gs` 路面尾排二进制编码与 4K 线上实拍

全线 51 块 **`16,167,020` 个高斯**采用 **`28 B/gs`** 无头二进制布局（总磁盘仅 **`452.7 MB`**，较常规 PLY 压缩近 9 倍）：`float32[3]` 坐标（12 B）+ `float16[6]` 对称协方差上三角（12 B）+ `uint8[4]` RGBA（4 B）。将满足 `|U| < 0.15 m` 且落在正射覆盖内的 **`n_road` 个贴路面高斯（全线 `2,390,468` 个，占 `14.8%`）排在每块 `.bin` 文件末尾**，默认开启 `2 cm` 正射底图时浏览器只读前 `n - nr` 个路侧高斯——**零拷贝直接跳过贴地高斯**。

下图 `s1_08_ba1` 留出帧与抬高俯视新视角测试直接印证了这一策略的必要性：沿车行平视（上 3 行）自然清晰，但一旦抬高 `5 m` 俯看（下 4 行），掠射角拟合出的贴地路面高斯立刻出现明显条状波纹：

![8826 块 s1_08_ba1 留出帧（上 3 行）与抬高/横移新视角（下 4 行）评估样张（实证俯视下路面高斯波纹）](/notes/internship/gaussian-guide/06_8826_s1_08_novel_sheet.webp)

下面三组 **`3840×2160` 4K 线上真实浏览器渲染图** 展示了 8826 `3DGS` 叠加 `2 cm` 正射底图在三类典型城市场景下的真实表现（可与 [8826 点云报告](/notes/internship-8826/) 同场景直接对照，或在 [作品集展示页](/notes/road-8826-demo/) 拖动对比滑杆）：

![8826 3DGS 高架立交与龙门架场景 4K 浏览器实拍四联图（与点云报告 drive_a 同视点对照）](/notes/internship/gaussian-guide/03_8826_drive_a_gs_atlas.webp)

![8826 3DGS 笔直林荫大道场景 4K 浏览器实拍四联图（树冠体量连续、标线锐利）](/notes/internship/gaussian-guide/04_8826_drive_b_gs_atlas.webp)

![8826 3DGS 多车弯道场景 4K 浏览器实拍四联图（与点云报告 drive_c 同视点对照）](/notes/internship/gaussian-guide/05_8826_drive_c_gs_atlas.webp)

---

## 第 4 章：端口 8827 升级版 1080p 三阶球谐 3DGS 与清晰度上限证伪

### 4.1 相比 8826 的五项架构升级（`e03_depth.py` → `e04_train.py` → `e05_export.py`）

1. **位姿引导 `DA3` 稠密深度 + 路面平面解析校准（[e03_depth.py](/notes/internship/code/8827-e03_depth.py.html)）**：以 8 帧滑窗（步长 4）调用 `DepthAnything3`，利用 `SAM 3` 路面像素与 $z_w = 0$ 解析射线深度 $d_{\text{plane}}(u,v) = -c_z / d_{w,z}$ 求整组中位比倒数 $g_{\text{fix}}$ 校准米制尺度，产出 `5,242` 帧 `420×756 float16` 深度图（帧间偏差降至路面 `1.0~1.4%`、非路面 `1.5~2.2%`）。
2. **三源混合初始化 + 可学习 `192×768` 等距柱状天空贴图（[e04_train.py](/notes/internship/code/8827-e04_train.py.html)）**：`150 万` 8826 静态点云（`< 150 m`）+ `30 万` `DA3` 远景钉住点（`60~400 m` 锚定高楼天际线）+ 保留车辆变体可选 `20 万` 动态点，配 `192×768` 可微天空球 $C_{\text{comp}} = C_{\text{gs}} + (1 - \alpha)\,C_{\text{sky}}(\mathbf{d})$：

![8827 全线 35 块平均合成的 768×192 等距柱状全局天空贴图](/notes/internship/gaussian-guide/10_8827_global_sky.webp)

3. **抗锯齿光栅化 + 逆深度域路面混合监督 + SH3 渐进升阶**：开启 `rasterize_mode="antialiased"`，SH 阶数每 `1,500` 步升 1 阶至 `sh_deg = 3`；**路面像素直接用解析平面深度 $d_{\text{plane}}$ 替代 DA3**，并在逆深度（$1/d$）域做加权 L1 监督。
4. **米制场景 `MCMCStrategy.noise_lr` 调优**：`180 万` 高斯预算、全 1080p 训练 `10,000` 步。真实米制场景位置学习率放大 5 倍后，将 `noise_lr` 从默认 `5e5` 降至 **`5e4`**，根除第 1,500 步后 PSNR 倒退。

```python
# city8827/build/e04_train.py (L107-L115) — 1080p SH3 3DGS 完整训练损失
out, alpha, info = render(c2w, sh_deg); rgb = out[..., :3]; edep = out[..., 3]
e = expo[frow[f]]; rgb = rgb * torch.exp(e[:3]) + e[3:]                         # 逐帧 6 参数可学习曝光仿射
comp = rgb + (1 - alpha) * sky_color(c2w); comp = comp.permute(2, 0, 1)
vm = valid[None].expand(3, -1, -1)
l1 = (comp - img).abs()[vm].mean(); ls = 1 - ssim(comp * valid[None], img * valid[None]).mean()
inv_r = 1.0 / edep.clamp_min(0.3); inv_t = 1.0 / dep.clamp_min(0.3)
ld = ((inv_r - inv_t).abs() * wdep).sum() / wdep.sum().clamp_min(1.0)           # 逆深度域混合监督（路面用解析平面）
a = alpha[..., 0]; lsky = (a[sky & valid] ** 2).mean(); lcov = ((1 - a)[valid & ~sky]).mean() * 0.2
sc = torch.exp(Pm["scales"]); smax, smin = sc.max(1).values, sc.min(1).values
lshape = F.relu(smax / smin.clamp_min(1e-4) - 8.0).mean() * 0.01 + F.relu(smax - 0.5).mean()
lreg = 0.01 * torch.sigmoid(Pm["opacities"]).mean() + 0.01 * sc.mean()
loss = 0.8 * l1 + 0.2 * ls + A.w_depth * ld + A.w_sky * lsky + lcov + A.w_shape * lshape + lreg
```

5. **保留 ENU 原样导出 SuperSplat 压缩 PLY（[e05_export.py](/notes/internship/code/8827-e05_export.py.html)）**：落盘为 **`61.3 B/gs`**（全线 35 块合计 **`27,771,312` 个高斯、`1,702.2 MB`**）。保留 ENU 原样避免旋转 45 维 SH3 系数的 Wigner-D 矩阵变换，前端仅需 `mesh.rotation.x = -Math.PI / 2`。

### 4.2 实拍检验：去车模型 vs 保留车辆模型与新视角外推

![8827 块 g1_00 1080p 3DGS 留出帧真实原片（左）与 gsplat CUDA 渲染（右）对照](/notes/internship/gaussian-guide/07_8827_g1_00_holdout.webp)

![8827 块 g1_00 1080p 3DGS 离轴新视角外推实测图](/notes/internship/gaussian-guide/08_8827_g1_00_novel.webp)

![8827 保留车辆变体 g3_00 留出帧对照（静止黄车清晰 vs 行驶黑车鬼影拖尾）](/notes/internship/gaussian-guide/09_8827_kv_g3_00_holdout.webp)

### 4.3 证伪单前视 3DGS 清晰度上限（为何 8827 主线转向 Depth-Mesh）

尽管 8827 把分辨率拉到 1080p、球谐升到 SH3、深度换成 DA3、高斯翻倍到 `180 万`/块，全线 35 块留出帧线性校色 PSNR 中位数仍停留在 **`18.93 dB`**；即便跑了 **3 倍算力极限实验 `exp30k_g0_01`（`30,000` 步、`300 万` 高斯上限）**，PSNR 依然止步于 **`20.07 dB`**。物理根因在于单目前视直线行驶时的**极点退化**（视线与运动矢量近乎共线，树叶与沥青缺乏横向三角化视差），因此 8827 诚实地将 3DGS 保留为实验分支，默认街景主画面演进为 Mapillary 式 **4K Depth-Mesh**。

---

## 第 5 章：浏览器端 GPU 渲染架构与端口 8832 四模式精度实验

### 5.1 端口 8826 自研 WebGL2 实例化 3DGS 渲染器（`site2/index.html` L1081–L1229）

不依赖任何第三方 3DGS 引擎，纯手写 150 行 JS + GLSL3 实现：
1. **百米格相对原点防抖**：加载最多 `350 万` 在场高斯时，按就近百米格 `(ox, oz)` 做相对平移减法消除千米坐标 `float32` 抖动，打包进 4 张宽 `2048` 的 `DataTexture`；
2. **后台 Web Worker 严格 $O(N)$ 16-bit 计数排序**：相机位移 `> 0.12 m` 或视线点积 `< 0.99995` 时触发，执行 **65,536 桶 16-bit 计数排序（严格 $O(N)$）**，Transferable `ArrayBuffer` 零拷贝回传；
3. **GLSL3 顶点着色器解析求 $2\times 2$ 特征值**：由对称协方差 $V$ 与投影雅可比 $J$ 得 $\Sigma_{2D} = \begin{bmatrix}a & b \\ b & c\end{bmatrix} = (J R_{mv}) V (J R_{mv})^\top + 0.3 I$，闭式求主轴特征值：
   $$\lambda_{1,2} = \frac{a+c}{2} \pm \sqrt{\max\!\left(\left(\frac{a-c}{2}\right)^2 + b^2,\; 0.1\right)}$$
   展开 `[-2, 2]²` 实例化四边形并按 `exp(-dot(vP, vP)) * alpha` 预乘混合。

### 5.2 端口 8832 受控对照实验：揭开 IEEE-754 `float16` 2.00 米量化断崖

为了剥离 8827 线上 Spark 3DGS 路面撕裂究竟源于模型还是渲染器，端口 **8832（`radix8832`）** 软链挂载同一份 `g1_00/scene.compressed.ply`（`950,059` 高斯，`58.22 MB`），在统一离轴内参投影与 `960×540` 视口下横向对比 4 种渲染模式：

1. **磁盘层精度极高**：SuperSplat 每 256 个高斯共享 `float32` 包围盒、`11-10-11` 位局部量化，中位磁盘量化步长仅 **`2.39 mm × 3.56 mm × 1.19 mm`**；
2. **Spark 默认 `packedSplats` 的 `float16` 断崖**：`g1_00` 中位坐标在 **`E = -844.05 m, N = -2866.27 m`**。`toHalf()` 直接把大坐标塞进尾数 $p=10$ 位的 `float16`，按 $\operatorname{ULP}(v) = 2^{\lfloor\log_2 |v|\rfloor - p}$ 算出：东向 $\operatorname{ULP}_{16} = \mathbf{0.50\text{ m}}$，北向 $\operatorname{ULP}_{16} = \mathbf{2.00\text{ m}}$——把 95 万个厘米级高斯瞬间坍缩吸附到 `0.5 m × 2.0 m` 粗网格线上；
3. **切换到 `float32`（`extSplats`）与 WebGPU `RayGS`**：在 $N = -2866.27\text{ m}$ 处 $\operatorname{ULP}_{32} = \mathbf{0.244\text{ mm}}$（分辨率提升 **$8,192\times$**）；而 Radix `RayGS` 进一步用三维解析光线-椭球求交 $D(\mathbf{u}) = \frac{\|\mathbf{z}\|^2 c^2}{c^2 + \|\mathbf{z}\|^2}$ 替代 EWA 仿射近似，配合 WebGPU Compute 32-bit 基数排序实现 **60 FPS（P95 `16.8 ms`）** 与最锐利的掠射角标线边缘。

![g1_00 轨迹几何、IEEE-754 float16 2.00 m 量化断崖与 10,000 步上游训练收敛三联图](/notes/internship/gaussian-guide/12_8832_precision_cliff.webp)

![8832 四模式浏览器 3DGS 渲染实测对照：Spark packed(f16) vs Spark ext(f32) vs Radix EWA vs Radix RayGS（含局部放大与 P95 耗时）](/notes/internship/gaussian-guide/11_8832_four_modes_render.webp)

| 对比维度 | Spark · 默认 (`packed`) | Spark · 高精度 (`ext`) | Radix · `EWA` | Radix · `RayGS` |
| :--- | :--- | :--- | :--- | :--- |
| **图形后端与排序路径** | WebGL2 + CPU WASM Worker 排序 | WebGL2 + CPU WASM Worker 排序 | WebGPU + GPU Compute 32-bit 基数排序 | 同左（零 CPU 回读） |
| **GPU 显存布局** | `16 B/splat` (`float16` 中心) | `32 B/splat` (`float32` 中心) | `32 B/splat` (`float32` 中心) | `32 B/splat` (`float32` 中心) |
| **`N = -2866 m` 处 ULP 步长** | **`2.00 m`（严重撕裂）** | **`0.244 mm`**（提升 8,192×） | **`0.244 mm`** | **`0.244 mm`** |
| **投影与光栅化内核** | 2D EWA 仿射近似（GLSL3） | 2D EWA 仿射近似（GLSL3） | 2D EWA（TSL → WGSL） | **3D 解析光线-椭球求交** |
| **实测浏览器帧间隔 P95** | **`33.4 ms`** | **`16.8 ms`** | **`16.8 ms`** | **`16.8 ms`**（边缘最锐利） |

---

## 第 6 章：三套 3DGS 方案总账、已定位代码缺陷与演进建议

### 6.1 端口 8826 / 8827 / 8832 全维度技术总账

| 维度 | 端口 8826（`viewer8826/gs`） | 端口 8827（`city8827` 3DGS 分支） | 端口 8832（`radix8832`） |
| :--- | :--- | :--- | :--- |
| **核心定位** | 轻量化路侧立体 3DGS（与 2 cm 正射路面互补） | 全 1080p 视角相关全景 3DGS + 清晰度上限验证 | 同模型 4 模式渲染内核与浮点精度受控实验室 |
| **分块与总规模** | 51 块（160 m 核心，-45/+10 m），**`1,616.7 万`** 高斯 | 35 块（240 m 核心，-70/+30 m），**`2,777.1 万`** 高斯 | 零拷贝软链 8827 `g1_00` 单块（**`95.0 万`** 高斯） |
| **训练分辨率与球谐** | `960×540`，**SH0**，MCMC `90 万`/块，8,000 步 | `1920×1080`，**SH3**，MCMC `180 万`/块，10,000 步 | 无独立训练（直接消费 `g1_00/scene.compressed.ply`） |
| **位姿与深度先验** | `g11_ba` 舒尔补 6-DoF BA + ABot 跨帧 `5×5` 稀疏深度 | 复用 8826 BA 位姿 + `DA3` 滑窗深度 + 路面解析逆深度 | 33 个 `g1_00` 平顺弯道节点（`3528–3560`） |
| **留出帧校色 PSNR** | Track `20.47` → BA **`21.78 dB`（`+1.35 dB`）**，SSIM `0.744` | 全线 35 块中位 **`18.93 dB`**（3× 算力 `20.07 dB`） | 离线 CUDA 上限 `17.64 dB`（仅对照渲染器退化量） |
| **磁盘格式与体量** | 自研 **`28 B/gs` 路面尾排 `.bin`**，全线 **`452.7 MB`** | SuperSplat 压缩 PLY（ENU 原样），**`61.3 B/gs`**，**`1.70 GB`** | 单块 `58.22 MB`（SHA-256 严格锁定） |
| **浏览器渲染架构** | 自研 WebGL2 EWA + 百米原点防抖 + Worker `O(N)` 排序 | `@sparkjsdev/spark` WebGL2 + SDF 球体擦除 | Spark `packed/ext` + WebGPU Radix `EWA/RayGS` |

### 6.2 代码审计已定位的 5 项真实工程缺陷与演进方向

1. **8827 主站线上 3DGS 仍处于 `float16` 精度坍塌状态**：`city8827/site/app.js` L479 仍用默认 `packedSplats` 加载千米级全局 ENU PLY；在 `e05_export.py` 改为导出减去块原点 `ORG` 的局部 PLY 并在前端设 `mesh.position.set(ORG_x, 0, -ORG_y)` 即可兼得 `16 B/splat` 显存与亚毫米精度。
2. **`g1_00` 极少数远方飞点撑爆 chunk 压缩包围盒**：`Z ∈ [-874, +1039] m` 低透明飞点将极个别 chunk 包围盒撑大到 `2.5 km`，导出前加入高程硬裁剪即可根除。
3. **8826 离线 `pick.json` 含裸 `NaN` & IndexedDB 淘汰未校验 `&g=`**：`s0_01` 训练抽检异常写入非标准 `NaN`；前端 `pfPlan()` L778 清理旧缓存只检查 `v` 参数未检查高斯构建号 `g`。
4. **下一代演进路线**：路面改用 `2DGS` / `PGSR` 面元与法向一致性消除抬高俯视波纹；前端迁移至局部原点导出 + WebGPU `RayGS`；硬件升级为多目刚体同步采集并引入 `StreetGaussians` 式动态车辆刚体解耦，彻底突破单目前视 `20 dB` 极点退化天花板。

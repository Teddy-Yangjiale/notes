---
title: "8826：车载单目道路三维点云重建全流程（代码、算法与 4K 实拍）"
date: 2026-11-10
updated: 2026-12-16
summary: "从 0903 1080p 行车录像与黑匣子定位出发，完整拆解坏帧对齐、SAM 3 去车、条带 VO + 两视 MAGSAC 位姿图、ABot-Recon 初代 8813 复盘、2 cm/px 正射底图、t04_cloud 标定射线重投 + 路面逐帧定标 + 6 道过滤与 11 B 切片，直达 4K WebGL 实时渲染。"
tags: ["实习", "道路重建", "三维点云", "ABot-Recon", "相机位姿"]
series: "internship"
order: 8
shortTitle: "8826：三维点云全流程"
---

> **交互视频展示**：想先直观查看端口 8826 的实拍效果（原片 / 点云 / 3DGS 三路同步对比、三维自由环绕、Turbo 高程着色、跨天病害卷帘），请直接进入 [端口 8826 交互演示与作品集展示页](/notes/road-8826-demo/)。与本文配套的三维高斯（3DGS）重建与浏览器渲染全流程见下一篇 [8827：车载单目长直走廊三维高斯（3DGS）重建与渲染全流程](/notes/internship-8827/)。

## 第 0 章：点云重建全貌与统一坐标系约定

### 0.1 端到端架构总览

单目前视车载录像建出可供毫米级病害定位与街景漫游使用的三维环境点云，核心矛盾只有一句话：**端到端单目深度/点图大模型能猜出局部相对三维形态，但无法保证公里级尺度一致、无法遵守真实镜头畸变模型，也无法自动过滤行驶车辆与掠射角路面噪点**。

经过两代迭代，端口 8826 最终收敛为 **“经典多视几何定骨架 + 语义分割除动态 + 正射底图承路面 + 基础模型仅借标量模长 + 标定射线定三维方向”** 的分工架构。全流程分为 6 个阶段：

![主线环境点云重建六阶段系统架构与数据流图（端口 8826）](/notes/internship/pointcloud-guide/fig01_pc_pipeline_overview.webp)

从数据依赖角度，整个构建链路包含 **4 条并行上游支流**，最终在 `t04_cloud.py` 汇流生成可在线分发的 11 字节/点双分辨率瓦片：

| 数据阶段 | 核心脚本 / 模型 | 输入 $\to$ 输出契约 | 核心工程职责 |
| :--- | :--- | :--- | :--- |
| **Stage 1：坏帧对齐** | `video0903.py` | 0903 1080p MP4（`8,791` 帧）$\to$ `framemap0903.npy` | `120×68` 缩略图 MAE 追踪坏帧跳过，锁定原片与抽帧零错位 |
| **支流 A：相对模长** | `ABot-Recon`（12 帧滑窗） | `960×540` 抽帧（裁为 `756×420`）$\to$ `local_points.pt`（`1,759` 帧） | 仅提取每像素相对欧氏模长 $\|\mathbf{P}\|_2$，丢弃其方向与无闭环位姿 |
| **支流 B：语义掩膜** | `t00_seg.py` + `t00_seg_mark.py` | 去畸变帧 $\to$ 4 类标签（路面/车人/天空/其他） | 开放词表 `SAM 3` 分割，标线连通块回并路面，车底阴影非对称膨胀 |
| **支流 C：经典 2D 轨迹** | `t01d` $\to$ `t01a` + `d01` $\to$ `t01e` $\to$ `t01f_track.py` | 条带 VO + 两视 MAGSAC + 黑匣子 GNSS $\to$ `track0903.npz` | 稀疏 Huber-LM 2D 位姿图解出 5 段 `7,992.6 m`（GNSS 横差 `0.125 m`） |
| **支流 D：2 cm 正射底图** | `t02a_flat` $\to$ `t02_ortho` $\to$ `t05_site` | 俯视条带 + 轨迹 $\to$ `ortho2/`（536 块）+ 五级 WebP（865 张） | $d^{-6}$ 加权 + 往返 Voronoi 分界，承接清晰路面并为点云提供挖空掩膜 |
| **Stage 3~5：点云重构** | `t04_cloud.py` | 四条支流 $\to$ `site2/tiles/`（287 细块）+ `tiles1/`（50 粗块） | 标定单位射线重投 + 路面逐帧定标 + 6 道过滤 + 6 cm 最近体素 + 11 B 编码 |

### 0.2 五套坐标系与严格线性变换

点云工程中最隐蔽也最具破坏力的错误是坐标系手性混用——项目初代 8813 就曾因在 `[E, U, N]` 坐标下误用叉乘构造右轴，导致整条道路发生左右镜像翻转。本篇全篇采用以下五套严格定义的坐标系：

| 坐标系名称 | 坐标轴定义 | 单位 | 出现环节 |
| :--- | :--- | :--- | :--- |
| **地理经纬度（WGS-84）** | $(\lambda, \varphi)$（经度、纬度） | 度（`°`） | 黑匣子 BSON、定位 CSV、Leaflet 小地图 |
| **局部东北天（ENU）** | $(E, N, U)$：$E$ 向东、$N$ 向北、$U$ 向上（$U=0$ 为名义路面） | 米（`m`） | `track0903.npz`、`work/ortho2/`、`t04_cloud.py` 世界坐标 |
| **车体地面系** | $(x, y, z)$：$x$ 向右、$y$ 向前、$z$ 向上（$z=0$ 为路面，相机在 $(0, 0, h)$） | 米（`m`） | IPM 俯视条带、标定射线 $\mathbf{r}_v$、路面定标 |
| **OpenCV 针孔相机系** | $(X_c, Y_c, Z_c)$：$X_c$ 向右、$Y_c$ 向下、$Z_c$ 沿光轴向前 | 米（`m`） | `cv2.undistortPoints`、本质矩阵、ABot 局部点图 |
| **Three.js 查看器系** | $(X_v, Y_v, Z_v) = (E, U, -N)$（右手 Y-up） | 米（`m`） | `site2/tiles/*.bin`、`site2/tiles1/*.bin`、WebGL 渲染 |

各坐标系间的解析变换关系如下：

1. **WGS-84 经纬度 $\to$ 局部 ENU**（原点锁定在 `work/origin.json`：$\lambda_0 = 113.995785^\circ, \varphi_0 = 22.593545^\circ$）：
   $$E = (\lambda - \lambda_0)\, m_{\text{lon}}, \qquad N = (\varphi - \varphi_0)\, m_{\text{lat}}$$
   其中 $m_{\text{lat}} = 111132.0\text{ m/deg}$，$m_{\text{lon}} = m_{\text{lat}}\cos\varphi_0 = 102611.8583\text{ m/deg}$。

2. **OpenCV 相机系 $\to$ 车体地面系**（`common.py`、`t04_cloud.py` L33–L38 逐位一致）：
   $$R_{\text{cam}\to\text{car}} = R_z(\text{yaw})\, R_x(\text{pitch})\, R_y(\text{roll})\, B, \qquad B = \begin{bmatrix} 1 & 0 & 0 \\ 0 & 0 & 1 \\ 0 & -1 & 0 \end{bmatrix}$$
   基础置换矩阵 $B$ 将相机系 $(X_c\text{右}, Y_c\text{下}, Z_c\text{前})$ 转为车体系 $(x\text{右}, y\text{前}, z\text{上})$；0903 前摄经双尺核准的外参为 $\text{roll} = -1.06^\circ$、$\text{pitch} = +5.25^\circ$（上仰为正）、$\text{yaw} = -1.93^\circ$，相机光心离地高度 $h = 1.475\text{ m}$。

3. **车体地面系 $\to$ 局部 ENU**（车辆航向角 $\psi$ 定义为**自正北顺时针旋转角**，单位弧度）：
   $$R_v(\psi) = \begin{bmatrix} \cos\psi & \sin\psi & 0 \\ -\sin\psi & \cos\psi & 0 \\ 0 & 0 & 1 \end{bmatrix}, \qquad \begin{bmatrix} E \\ N \\ U \end{bmatrix} = R_v(\psi)\begin{bmatrix} x \\ y \\ z \end{bmatrix} + \begin{bmatrix} E_k \\ N_k \\ 0 \end{bmatrix}$$

4. **局部 ENU $\to$ Three.js 右手查看器系**：
   $$M = \begin{bmatrix} 1 & 0 & 0 \\ 0 & 0 & 1 \\ 0 & -1 & 0 \end{bmatrix}, \qquad \mathbf{p}_v = M\,\mathbf{p}_{\text{ENU}} = \begin{bmatrix} E \\ U \\ -N \end{bmatrix}$$
   由于 $\det(M) = +1$，该映射严格保右手性：车辆向正东行驶时，$+X_v$ 向前（东）、$+Y_v$ 向上、$+Z_v$ 向右（南），物理空间绝无左右镜像。

---

## 第 1 章：原始采集输入、坏帧漂移对齐与 SAM 3 语义掩膜

### 1.1 原始数据资产规格

| 输入资产 | 服务器 `xs` 实际路径 | 物理规格与内容 | 消费环节 |
| :--- | :--- | :--- | :--- |
| **0903 行车原片** | `gd/2026-09-03/record/0000000000000000-260903-144556-151103.mp4` | `3.26 GB`，`1920×1080`，名义 `5.827 FPS`，`8,791` 帧（25 分 07 秒，全程 `11.580 km`） | 抽帧、IPM 条带、两视特征、时间同步 |
| **0903 黑匣子日志** | `gd/2026-09-03/log/blackbox/blackbox_2026-09-03_000000000000.json` | `94.8 KB`（JSON 头 + `spos=481..94798` gzip 压缩 + BSON，录像窗内 `1,508` 条 1 Hz 记录） | GNSS 经纬度、车速、航向、加速度 |
| **0903 采集定位 CSV** | `gd/2026-09-03/abc.csv` | `309 KB`，前摄 `911` 个定位与相对海拔节点（最大间隔 `58.31 s`） | 初代 8813 `fuse_full.py` 使用（8826 已弃用） |
| **0903 相机标定** | `viewer8826/work/frontcam0903.json` | `fx=1222.7606, fy=1217.5291, cx=969.9684, cy=534.1460`；5 参畸变 `D=[-0.294202, 0.099985, 0.000374, -0.000388, 0.0]` | IPM 投影、两视旋转、`t04_cloud` 光线反投影 |

### 1.2 坏帧静默跳过与 `120×68` 缩略图 MAE 同步（`video0903.py`）

**暴露的工程故障**：行车记录仪原始 H.264 码流中夹杂损坏帧，FFmpeg/OpenCV 打开时会反复报 `pps_id 3199971767 out of range`。调用 `cv2.VideoCapture.read()` 顺序解码时，解码器遇到坏包会直接跳过而不增加失败计数，导致“第 $r$ 次成功读出的原片帧”与上游先期抽取的基准目录 `gd/frames/rec0903/000000.jpg..008790.jpg`（以及按该编号落盘的 `ABot-Recon` 点图与 `SAM 3` 掩膜）之间产生累积偏移。若每 400 帧才人工核对一次，坏帧之后最多连续 400 帧出现**图像与点图/掩膜差 1 帧**，在 60 km/h 车速下相当于瞬间错开 `2.8 m`。

**代码级修复**（`viewer3d/build/video0903.py` L32–L55）：预先将全部 `8,791` 张基准 JPEG 缩为 `120×68` 灰度图缓存为 `jpeg_thumbs.u8.npy`。逐帧解码原片 MP4 时，计算当前解码帧缩略图 $\tilde{I}_r$ 与预期位置及其后 4 帧候选 $d \in \{0, 1, 2, 3, 4\}$ 的像素平均绝对误差（MAE）：

$$e_d = \frac{1}{68 \times 120}\sum_{u=0}^{119}\sum_{v=0}^{67}\left|T_{\text{exp}+d}(u, v) - \tilde{I}_r(u, v)\right|$$

只有当最优候选 $j = \arg\min_d e_d \ne 0$ 且同时满足**显著更像后面某帧**（$e_j < 0.6\,e_0$）与**当前帧确实不匹配**（$e_0 > 2.5$）时，才判定发生坏帧跳过并推进索引 `exp += d + 1`，写出精确映射表 `work/framemap0903.npy`：

```python
# viewer3d/build/video0903.py (L45-L53)
th = thumb(img).astype(np.float32)
cand = [d for d in range(0, 5) if exp + d < N_JPEG]
e = np.array([np.mean(np.abs(T[exp + d] - th)) for d in cand])
d = 0
j = int(e.argmin())
if j != 0 and e[j] < 0.6 * e[0] and e[0] > 2.5:
    d = cand[j]       # 明显更像后面的某一帧才推进偏移，防止停车静止帧误跳
r2f.append(exp + d); errs.append(float(e[cand.index(d)])); exp += d + 1
```

通过 `framemap0903.npy`，上游 `ABot-Recon`、`SAM 3` 与 1080p 原片在整个 25 分钟录像中实现了逐帧零错位对齐。

### 1.3 SAM 3 开放词表分割与车底阴影非对称膨胀（`t00_seg.py` / `common.py`）

动态目标（行驶车辆、非机动车、行人及其车底黑影）是车载点云产生长条“鬼影墙”与拉偏视觉里程计的首要根源。系统在 GPU 上使用开放词表分割模型 `SAM 3` 为每帧生成 4 类语义标签图：

1. **单次编码 + 优先级覆盖**：输入缩至 `960×540` 执行一次图像编码，依次用文本提示查询路面（`"road"`，类 `1`）、天空（`"sky"`，类 `3`）与动态目标（`"vehicle", "car", "truck", "bus", "person", "pedestrian", "bicycle", "motorcycle"`，类 `2`，置信度阈值 `0.4`）。写入时动态类 `2` 具有最高覆盖优先级（`lab[m] = 2`），路面与天空仅填充 `lab == 0` 的未标注像素。
2. **路面标线连通块回并（`t00_seg_mark.py` + `common.py:load_label`）**：`SAM 3` 分割 `"road"` 时常把高亮白色斑马线、导向箭头抠空为背景 `0`。工程上额外运行 `"road marking"` 提示，把所有与 `9×9` 膨胀后路面相交的标线连通块并回类别 `1`，并用 `clean_label(max_hole=400)` 填平路面小孔，保证后续定标与 VO 能稳定利用车道标线纹理。
3. **车底阴影非对称膨胀（`common.py:vehicle_mask`）**：行驶车辆底部投射在沥青上的黑影同步移动，但分割网络通常只框选车身金属轮廓。代码构造高度为 $2g + d + 1$、锚点偏上的非对称结构元对类 `2` 做形态学膨胀——向四周扩 `grow` 像素、**向下额外多扩 `down` 像素**（IPM 条带用 `grow=5, down=14`；`t04_cloud.py` 点云过滤用 `grow=7, down=6`），把车底阴影一并隔离。

下图展示了真实行车帧在 `SAM 3` 语义掩膜介入前后的逆透视（IPM）对比：左侧红框内未屏蔽的前车在俯视投影中被透视拉伸成一条长达数米的拖尾鬼影，右侧经 `SAM 3` 车辆+阴影掩膜扣除后，条带内仅保留干净的静态沥青路面与标线：

![SAM 3 语义掩膜与车底阴影非对称膨胀对逆透视条带的去车效果对比](/notes/internship/pointcloud-guide/01_sam3_ipm_strip.webp)

---

## 第 2 章：经典多视几何轨迹骨架（条带 VO + 两视 MAGSAC + 2D 位姿图）

要让长达 8 km 的环境点云不弯曲、不断裂、且与 2 cm 路面正射底图严丝合缝，第一步不是直接拼点云，而是先用经典几何解出毫米级局部连续、分米级全局无弯折的车辆 2D 轨迹 `work/track0903.npz`。

### 2.1 前摄外参双尺核准与米制逆透视条带（`t01c_scale.py` / `t01d_strips.py`）

出厂标称相机高度为 `1.60 m`，但直接用标称值投影出的路面位移与黑匣子里程、国家标准车道宽存在约 `8%` 的系统缩放误差。`t01c_scale.py` 用四项可观测的物理约束联合核准前摄外参：
- **横滚角 $\text{roll} = -1.06^\circ$**：直行路段相邻两帧条带不应出现系统性旋转；
- **俯仰角 $\text{pitch} = +5.25^\circ$**：同一条带内远端区域与近端区域估计出的前进量必须一致；
- **偏航角 $\text{yaw} = -1.93^\circ$**：直行路段条带不应出现持续横向侧滑；
- **光心高度 $h = 1.475\text{ m}$**：连续 7 帧视觉位移和与黑匣子 GNSS 里程比收敛至 **`0.998`**，实测车道宽度收敛至 **`3.585 m`**。

随后 `t01d_strips.py` 对车速 $\ge 2\text{ km/h}$ 的有效帧生成固定米制俯视条带：横向 $x \in [-9.0, +9.0]\text{ m}$、纵向 $y \in [4.8, 13.4]\text{ m}$（近边 `4.8 m` 避开原图第 1040 行以下引擎盖）、像素间距 `0.02 m/px`，分辨率 **`430 × 900`**。地面点 $(x, y, 0)$ 按核准外参反投到原图采样：

$$\mathbf{p}_c = R_{\text{cam}\to\text{car}}^\top \begin{bmatrix} x \\ y \\ -h \end{bmatrix}, \qquad (u, v) = \pi_{\text{distort}}(K\,\mathbf{p}_c)$$

其中 RGB 采用双线性插值（`INTER_LINEAR`），语义标签图强制使用最近邻插值（`INTER_NEAREST`）避免边界插出非法类号。

### 2.2 条带视觉里程计（`t01a_vo.py`）

经过 IPM 后，透视近大远小被消除，相邻两帧条带 $(A, B)$ 在局部路面上的相对运动退化为二维刚体变换：

$$\mathbf{p}_A = R(d\theta)\,\mathbf{p}_B + \mathbf{t}, \qquad R(d\theta) = \begin{bmatrix} \cos d\theta & -\sin d\theta \\ \sin d\theta & \cos d\theta \end{bmatrix}, \quad \mathbf{t} = \begin{bmatrix} dx \\ dy \end{bmatrix}$$

`t01a_vo.py` 对相邻帧（步长 1）和隔一帧（步长 2）按三阶段稳健求解：
1. **带通滤波 + 速度引导半分辨率粗配**：去掉缓变树影与高频噪点，按黑匣子瞬时车速算出预期前进像素 `m_pred = d_pred / 0.02`，在半分辨率图上用 `cv2.TM_CCOEFF_NORMED` 搜得粗平移 `(dc0, m0)`；
2. **掩膜内缩 + 双向金字塔 LK 光流**：把有效路面掩膜向内腐蚀 `9×9`（防止掩膜边缘伪角点），提取最多 `700` 个 Shi-Tomasi 角点，以 `(dc0, m0)` 为初值执行前向（$A \to B$）与反向（$B \to A$）金字塔 LK 光流，仅保留闭环误差 $< 0.8\text{ px}$ 且两端均落在静态路面内的特征对；
3. **2 点 RANSAC + 加权 Kabsch 闭式精化**：随机抽取间距 $\ge 1.0\text{ m}$ 的 2 点对（200 次迭代，内点阈值 `3 cm`，前进量须落在速度门限内），对全体内点迭代 2 轮加权 Kabsch 闭式解：

$$H = \sum_i w_i\,(\mathbf{p}_{B,i} - \bar{\mathbf{p}}_B)(\mathbf{p}_{A,i} - \bar{\mathbf{p}}_A)^\top, \qquad d\theta = \operatorname{atan2}(H_{01} - H_{10},\; H_{00} + H_{11})$$

```python
# viewer8826/build/t01a_vo.py (L82-L106)
mask[~cv2.erode(ma.astype(np.uint8), np.ones((9, 9), np.uint8)).astype(bool)] = 0
pts = cv2.goodFeaturesToTrack(ua, maxCorners=700, qualityLevel=0.012, minDistance=11, mask=mask, blockSize=7)
p0 = pts.reshape(-1, 2).astype(np.float32); init = p0 + np.float32([dc0, m0])
p1, st, _ = cv2.calcOpticalFlowPyrLK(ua, ub, p0, init.copy(), winSize=(31, 31), maxLevel=2, criteria=crit, flags=cv2.OPTFLOW_USE_INITIAL_FLOW)
back, st2, _ = cv2.calcOpticalFlowPyrLK(ub, ua, p1, p0.copy(), winSize=(31, 31), maxLevel=2, criteria=crit, flags=cv2.OPTFLOW_USE_INITIAL_FLOW)
good = (st.ravel() == 1) & (st2.ravel() == 1) & (np.linalg.norm(back - p0, axis=1) < 0.8)
...
for _ in range(200):
    i, j = rng.choice(n, 2, replace=False)
    if np.hypot(*(PB[i] - PB[j])) < 1.0: continue
    th, t = rigid_fit(PB[[i, j]], PA[[i, j]])
    if abs(th) > 0.14 or (gate is not None and not (gate[0] <= t[1] <= gate[1])): continue
    r = PA - (PB @ np.array([[np.cos(th), np.sin(th)], [-np.sin(th), np.cos(th)]]) + t)
    inl = (r * r).sum(1) < 0.03 ** 2
```

全线 `11,345` 对候选中成功解出 **`9,699` 对（`85.5%`）**，内点重投影残差中位数 **`17.7 mm`**。下图用红/青通道叠合直观展示了连续帧条带在 VO 配准前后的变化——对齐前车道虚线上下错开，对齐后重叠区标线与沥青颗粒完全重合呈纯白色，仅底边露出新扫入视野的红色近景路面：

![条带视觉里程计对齐前后的红青叠合对比与连续帧特征追踪示意图](/notes/internship/pointcloud-guide/02_vo_anaglyph.webp)

### 2.3 视频-黑匣子非均匀时间轴同步（`t01e_time.py`）

车载 MP4 并非严格等间隔出帧，实测每 7 帧构成一个 `1.2 s` 的非均匀周期。`t01e_time.py` 建立分段周期加慢变漂移模型：

$$t(r) = T_0 + \alpha\left(1.2\left\lfloor\frac{r}{7}\right\rfloor + \text{OFF}[r \bmod 7]\right) + \text{corr}(r), \qquad \text{OFF} = [0, 0.20, 0.36, 0.52, 0.72, 0.88, 1.04]\text{ s}$$

先用网格搜索最小化视觉累计步长与黑匣子插值里程的截断绝对差（单步截断 `0.5 m`），解得 $T_0 = 0.86\text{ s}$、$\alpha = 1.0012$；再以 420 帧滑窗、105 帧步长拟合局部残余时钟漂移 $\text{corr}(r)$ 并中值平滑，产出 `work/time0903.npz`，把每一帧精确挂钩至 1 Hz GNSS 坐标。

### 2.4 核心优化：两视几何转角替换与稀疏 Huber-LM 位姿图（`d01_rot0903.py` → `t01f_track.py`）

**8821 基线暴露的弯折根因**：条带 VO 仅覆盖车前 `4.8~13.4 m`（纵向仅 `8.6 m`），远景建筑与立杆被完全裁掉，悬架微小俯仰即可引入中位 **`0.18°`** 的单步转角噪声；而 8821 给条带转角配了过紧的标准差 `0.05°`，结果全线累积出 5 处偏离 GNSS 轨迹 `3~6.5 m` 的硬弯折（最大偏离 **`5.953 m`**）以及帧 `5011` 处路面撕裂。

**8826 实施的两步几何修复**：
1. **整幅画面两视几何本质矩阵测转角（`audit8821/d01_rot0903.py`）**：在完整 1080p 画面（保留对旋转极度敏感的远景楼群与杆件）提取 SIFT 特征并匹配相邻帧，用 `cv2.findEssentialMat(..., cv2.USAC_MAGSAC)` 求解满足对极约束 $\tilde{\mathbf{x}}_2^\top E \tilde{\mathbf{x}}_1 = 0$ 的本质矩阵 $E = [\mathbf{t}]_\times R$，经 SVD 与正深度检验提取绕竖轴相对转角 `dth_new`，将单步转角噪声从 `0.18°` 压低至 **`~0.01°`**。
2. **条带中心 `9.1 m` 杠杆横移耦合补偿（`t01f_track.py` L48–L55）**：条带 VO 的位移 $(dx, dy)$ 是使车前条带中心 $y_c = (4.8 + 13.4)/2 = 9.1\text{ m}$ 处的沥青像素对齐。当绕车体原点 $(0, 0)$ 的转角从 $d\theta$ 替换为两视转角 $d\theta_{\text{new}}$ 时，为保持车前 `9.1 m` 处图像对齐不变，必须同步扣减旋转改变引起的横向杠杆项：

$$dx_{\text{new}} = dx - (d\theta - d\theta_{\text{new}})\cdot 9.1$$

随后以全部 $K = 6,640$ 个节点的平面位置与航向 $\mathbf{x} = [E_0,\dots,E_{K-1},\; N_0,\dots,N_{K-1},\; \psi_0,\dots,\psi_{K-1}]^\top \in \mathbb{R}^{3K}$ 为变量，构建相对边与 GNSS 绝对约束残差：

$$\text{lat} = \Delta E\cos\psi_a - \Delta N\sin\psi_a, \qquad \text{fwd} = \Delta E\sin\psi_a + \Delta N\cos\psi_a$$

$$r_1 = \frac{\text{lat} - dx_{\text{new}}}{\sigma_x}, \qquad r_2 = \frac{\text{fwd} - dy}{\sigma_y}, \qquad r_3 = \frac{\operatorname{wrap}(\psi_a - \psi_b - d\theta_{\text{new}})}{\sigma_\theta}, \qquad g_E = \frac{E_k - E_{\text{GNSS},k}}{\sigma_G}, \qquad g_N = \frac{N_k - N_{\text{GNSS},k}}{\sigma_G}$$

其中有两视几何的边 $\sigma_\theta = 0.06^\circ$，无两视几何边放宽至 $0.20^\circ \cdot q$（$q = \sqrt{\text{clip}(60/n_{\text{inl}}, 1, 9)}$）；开阔区 $\sigma_G = 2.0\text{ m}$，两段隧道（`2760~3483`、`5454~6129`）及出洞后 `75` 帧（卫星重捕期）放宽至 $\sigma_G = 15.0\text{ m}$。施加 Huber 鲁棒核（边 $k=2.5$、GNSS $k=1.5$），利用解析雅可比 $\frac{\partial\text{lat}}{\partial\psi_a} = -\text{fwd}$、$\frac{\partial\text{fwd}}{\partial\psi_a} = +\text{lat}$ 组装稀疏矩阵 $J$，以阻尼 Levenberg-Marquardt 求解 $(J^\top W J + \lambda\,\text{diag}(J^\top W J))\Delta\mathbf{x} = -J^\top W\mathbf{r}$：

```python
# viewer8826/build/t01f_track.py (L48-L55 & L86-L115)
TV = np.load(os.path.expanduser("~/crack/audit8821/out/rot0903.npz")); A_ = TV["R"]
adj1 = (eb - ea) == 1
has_tv = adj1 & np.isfinite(A_[ea, 0]) & (A_[ea, 4] > 8)
dth_new = np.where(has_tv, -A_[ea, 0], dth)
dx = dx - (dth - dth_new) * 9.1                                   # 保持车前 9.1 m 条带中心对齐不变
dth = dth_new
sth = np.where(has_tv, np.radians(0.06), np.radians(0.20) * q)
...
lat = dE * cA - dN * sA; fwd = dE * sA + dN * cA
r1 = (lat - dx) / sx; r2 = (fwd - dy) / sy; r3 = wrap(Pv[ea] - Pv[eb] - dth) / sth
w1, w2, w3 = hub(r1, 2.5), hub(r2, 2.5), hub(r3, 2.5)
...
H = (J.T @ J).tocsc(); g = J.T @ r
Hd = H + sp.diags(lam * H.diagonal() + 1e-9, format="csc")
step = spsolve(Hd, -g)
```

**实测定量收益（`work/track0903.npz`）**：
- 全线 `6,640` 节点（总里程 `11.580 km`），剔除两段隧道与断链后得 **5 个可用段（`5,242` 节点，合计 `7,992.6 m`）**；
- 相邻 VO 边拟合残差中位数：横向 **`6.5 mm`**（p95 `45.6 mm`）、纵向 **`4.7 mm`**（p95 `38.6 mm`）、转角 **`0.011°`**（p95 `0.062°`）；
- 对黑匣子定位横向偏离中位数由 8821 的 **`0.390 m` 收敛至 `0.125 m`**，彻底修平最大 **`5.953 m`** 的轨迹硬折弯，连带使下游 0924 三级病害配准占比提升 `+30%`。

![8821 基线轨迹弯折与 8826 两视 MAGSAC 修复及下游级联收益对比](/notes/internship/pointcloud-guide/03_kink_fix_8821_vs_8826.webp)

> **独立基准验证（`along_track` 在 KITTI-02 5.1 km 真值序列上的横向对比）**：在相同后端位姿图与模拟 GNSS 下，三视几何步长比例链 + MAGSAC（`a01_tracks.py`）的单步前进误差中位 / p90 为 **`0.035 / 0.114 m`**（耗时 `10 s`），与 COLMAP（`0.036 / 0.144 m`，耗时 `508 s`）齐平；而直接用 VGGT（24 帧分组）为 `0.230 / 0.765 m`，MASt3R 为 `0.431 / 1.392 m`（米制尺度仅真值 35% 且逐对波动 6.8%）。这从实验上证明：单目长直走廊必须由经典多视几何定全局骨架，大模型只能做局部稠密几何补全。

---

## 第 3 章：上游 `ABot-Recon` 稠密点图剖析与初代点云路线（端口 8813）复盘

在展开主线 8826 点云重构之前，必须先看清上游深度模型 **`ABot-Recon`** 到底输出了什么张量，以及初代纯模型驱动路线（**端口 8813**）为何在真实道路上踩坑。

### 3.1 `ABot-Recon` 流式推理与真实张量结构

上游对 0903 抽出的 `8,791` 张 `960×540` JPEG 跑过一次高德 `ABot-Recon`（权重 `abot_recon.safetensors`，`4.00 GB`）的 12 帧局部窗口 KV 缓存流式推理（`outputs/rec0903_hires`）：
1. **输入裁切几何**：模型按宽度 `756` 等比将 `960×540` 缩放至 `756×425`，再**上裁 2 行、下裁 3 行**得到 `756×420` 喂入网络（这 2 行的竖直偏置决定了后续 `t04_cloud.py` 必须严格做 `ii + 2` 坐标还原）。
2. **滑窗流式推理与抽稀保存**：模型对全部 `8,791` 帧逐帧推进 12 帧窗口缓存，经 `relative_adjacent` 相机头累乘出无闭环位姿 `camera_poses_noloop.npy`（`[8791, 4, 4] float32`，平移为模型任意单位）；同时每隔 5 帧（`0, 5, 10, ..., 8790`，共 **`1,759` 帧**）保存该帧局部相机坐标系下的稠密预测：
   - `local_points.pt`：`float32 [1759, 420, 756, 3]`（**`6.70 GB`**），每像素给出模型预测的相机系 3D 点 $[x\cdot z, y\cdot z, z]$；
   - `confidence.pt`：`float32 [1759, 420, 756]`（**`2.23 GB`**），经 sigmoid 后的 0~1 模型置信度分数；
   - `colors.pt`：`uint8 [1759, 420, 756, 3]`（**`1.68 GB`**），对齐后的 `420×756` RGB 颜色。

下图直接解码自服务器真实张量 `rec0903_hires` 第 `1000` 帧（张量下标 `200`）：可以清晰观察到模型输出深度 $Z$ 在路面、车辆与路侧树干上的连续分布，以及置信度图上由 DPT/PixelShuffle 解码器带来的微弱规则栅格纹理；右下角展示 `conf > 0.5` 叠加 `3×3` 深度跳变 `< 6%` 后的保留掩膜（远景天空、车辆轮廓边缘飞点被大面积剔除）：

![服务器真实 ABot-Recon 第 1000 帧稠密张量实测解包：RGB、米制缩放深度 Z、置信度图与 6% 深度跳边过滤掩膜](/notes/internship/pointcloud-guide/04_abot_frame1000_dense.webp)

### 3.2 初代纯模型点云路线（端口 8813）完整流程与工程优化

初代端口 8813 试图直接把 `ABot-Recon` 的输出拼成整条 11.6 km 街景点云，没有使用标定内参和语义分割，其架构与早期优化如下两图所示：

![初代 8813 纯 ABot 双程交错流式重建与点云分块流水线架构](/notes/internship/pointcloud-guide/05_8813_legacy_arch.webp)

![初代 8813 四项工程优化机制：双程交错推理、6% 深度断边飞点剔除、PCA/MLS 平面去噪与 11 字节瓦片编码](/notes/internship/pointcloud-guide/06_8813_legacy_opts.webp)

初代 8813 具体执行了五个离线步骤：
1. **双程交错流式推理**：为了压低单次保存张量的内存峰值，把同一序列跑了两次流式推理，第一次存 `0, 5, 10, ..., 8790`（`1,759` 帧），第二次错开存 `2, 7, 12, ..., 8787`（`1,758` 帧）；
2. **GNSS + 相对海拔 + 加速度后融合（`fuse_full.py`）**：用 `abc.csv`（`911` 个点）与 `camera_poses_noloop.npy` 做水平 2D 位姿图加单一全局尺度 $s = e^{\log s}$ 拟合（`Huber f_scale=4`），单独解一维稀疏线性系统融合高程，再借黑匣子 1 Hz 加速度估计倾角，生成 `camera_poses_fused3d.npy`（将无闭环绝对轨迹误差从约 `1,525 m` 拉回至约 `4.70 m` 拟合残差）；
3. **单程导出与深度过滤（`export_dense_cloud.py`）**：逐稠密帧对深度 $Z$ 做 `3×3` 保射线中值滤波（$\mathbf{P}' = \mathbf{P}\cdot(Z_{\text{med}}/Z)$），过滤 `3×3` 邻域 $(Z_{\max}-Z_{\min})/Z \ge 0.06$ 的深度断边飞点、保留 `conf > 0.5` 与 `Z·scale < 60 m`，变换到全局系后按 `0.10 m` 体素 × `600` 帧时间桶去重；
4. **双程体素合并与可选 PCA 降噪（`merge_passes.py` / `mls_denoise.py`）**：两程按 `0.07 m` 体素 × `600` 帧时间桶平均坐标和颜色，产出 **`cloud_v2.npz`（`79,015,120` 点，`1.40 GiB`）**；另备有 `0.25 m` 邻域协方差最小特征向量平面投影降噪脚本 `mls_denoise.py`；
5. **空间-时间分桶切片（`build_tiles.py`）**：按 `40 m` 空间格 × `2,000` 帧时间桶切片，单块上限抽样至 `600,000` 点，按 `11 B/点` 无头二进制落盘为 **`623` 个瓦片、`74,798,046` 点**，浏览器通过 `|aFrame - uCenter| > 903`（约 `±155 s`）在顶点着色器里实现简易单程时间窗过滤。

### 3.3 实拍暴露的三大结构性硬伤（为何必须重构为 8826）

尽管初代 8813 的 11 字节瓦片压缩与 6% 深度跳边过滤非常实用（并被 8826 完整继承），但线上真实渲染画面暴露出三个无法靠后处理修补的底层硬伤：

![初代 8813 纯 ABot 点云真实渲染街景与原片对照（暴露路面噪点、动态车辆鬼影拖尾与尺度畸变）](/notes/internship/pointcloud-guide/07_8813_legacy_streetview.webp)

1. **左手系镜像翻转 Bug（`fuse_full.py` L231）**：代码将位置存为 `[east, up, north]`，却按 `right = cross(down, forward)` 构造右轴。当车辆向正东行驶时（`forward = [1,0,0], down = [0,-1,0]`），算出的 `right = [0,0,1]` 指向**正北（车辆左侧）**而非正南，导致整条道路与建筑左右镜像翻转；且 `fuse_full.py` 完全未读入相机安装外参（`pitch=+5.25°, yaw=-1.93°`）。
2. **各向异性三轴尺度膨胀**：`ABot-Recon` 推理不接收已知针孔内参 $K$ 与畸变 $D$，其自由回归的三维坐标存在明显各向异性拉伸——经与标定正射图实测比对，纵、横、高三轴分别存在 **`1.27× / 1.18× / 1.12×`** 的不等比例膨胀。无论全局乘以任何单一标量 `scale`，路侧护栏和标牌都会与真实地理底图错开数米。
3. **无语义掩膜去车 + 粗糙路面点云干扰**：`export_dense_cloud.py` 只看置信度与深度边缘，无法识别移动车辆，结果行进中的货车、轿车在点云里留下一长串半透明拉丝鬼影；同时低密度、带深度抖动的沥青路面点云在视角下颗粒感重，完全无法承载厘米级病害贴图。

---

## 第 4 章：路面分离的前置基底——`2 cm/px` 路面正射底图（`t02a` → `t02_ortho` → `t05_site`）

在 8826 架构中，**点云不再负责渲染路面，而是刻意把正射底图覆盖区内的路面点全部挖空**，让 `2 cm/px` 锐利正射底图承载平坦路面与病害，让三维点云专注表达护栏、绿植、立杆、桥墩与高架结构。这一分工的前提是先构建无缝、无重影的 `work/ortho2/` 正射基底（`t04_cloud.py` 会直接读取该目录计算路面覆盖掩膜）。

### 4.1 路面平场光照增益估计（`t02a_flat.py`）

沥青路面在低掠射角下存在强烈前向镜面反射（条带远端明显偏亮），叠加广角镜头边缘暗角，若直接拼接会在正射图上形成约 2 m 周期的横向明暗条纹。

`t02a_flat.py` 从 5 个可用段均匀抽取 `700` 张条带降采样至 `215×450`，在 `SAM 3` 路面掩膜内排除高亮白线（`g >= 1.35 * med`）与局部阴影（`g <= 0.6 * med`），每帧除以本帧三通道中值后跨 700 帧取 `nanmedian`，再经 $\sigma=9$ 归一化高斯平滑与距离变换补角，以近边正中归一为 `1.0` 并升采样回 `430×900×3` 存为 `work/flat0903.npy`。实测增益范围 **`0.734 ~ 1.181`**（极差超过 `1.6×`）：

![t02a_flat 实测路面平场增益图 work/flat0903.png（远端掠射发亮偏暖白，左右下角镜头暗角偏暗）](/notes/internship/pointcloud-guide/08_t02a_flat0903.webp)

### 4.2 距离反比六次方加权与往返 Voronoi 分界（`t02_ortho.py` → `t05_site.py`）

同一块沥青会被连续 5~8 帧重复拍摄，远处 `13 m` 拍的像素模糊且放大俯仰误差，近处 `5 m` 拍的光学分辨率最高；同时去程与回程之间存在消费级 GNSS 的米级横向差，直接叠加必然产生标线双影。`t02_ortho.py` 同时解决这两个问题：

1. **强距离反比权重 + 14 px 二次羽化**：
   $$w_r(x, y) = \left(\frac{\sqrt{x^2 + y^2}}{4.8}\right)^{-6}, \qquad \text{ramp} = \operatorname{clip}\!\left(\frac{d_{\text{mask}}}{14},\; 0,\; 1\right)^2, \qquad w = \text{ramp}\cdot w_r$$
   近边正前方权重为 `1.0`，到远端 `13.4 m` 迅速衰减至 `~0.002`，几乎只采纳距离最近、最清晰的观测，同时保持掩膜边缘平滑过渡无硬缝；同段帧间步长 `< 0.25 m` 直接跳过（防止红绿灯停车反复叠加）。
2. **双画布独立累加 + 往返 `cKDTree` Voronoi 中线切分**：为去程（`pas=0`）和回程（`pas=1`）维护独立累加画布 `canv[0]`、`canv[1]`；拼接完成后将两程轨迹按 `0.5 m` 加密建两棵 `cKDTree`，在每块 `20 m × 20 m` 瓦片的 `100×100` 粗网格上查询每个像素到去/回程轨迹的距离并双线性插值，每个像素**严格归属轨迹更近的那一程**（仅保留距轨迹 `≤ 8.0 m` 的有效路面）。

```python
# viewer8826/build/t02_ortho.py (L63-L87)
rng = np.hypot(xx, yy).astype(np.float32)
wr = (rng / STRIP_YR[0]) ** (-P_POW)                                    # P_POW = 6，近边正前方权重 = 1.0
FLAT = np.load(WORK + "/flat0903.npy")
...
dist = cv2.distanceTransform(pad, cv2.DIST_L2, 3)[1:-1, 1:-1]
ramp = (np.clip(dist / EDGE_PX, 0.0, 1.0) ** 2).astype(np.float32)      # EDGE_PX = 14 px 边缘羽化
w = ramp * wr
wimg = np.minimum(img.astype(np.float32) / FLAT, 255.0) * w[:, :, None]
c, s = np.cos(psi[k]), np.sin(psi[k])
A = np.array([[c, -s, E[k] / RES + (STRIP_XR[0] / RES + 0.5) * c + (STRIP_YR[1] / RES - 0.5) * s - 0.5],
              [s,  c, -N[k] / RES + (STRIP_XR[0] / RES + 0.5) * s - (STRIP_YR[1] / RES - 0.5) * c - 0.5]])
paste(canv[pas[k]], wimg, w, np.where(road, rng, 1e6).astype(np.float32), ramp, int(idx[k]), A, ...)
```

最终 `work/ortho2/` 产出 **`536` 块** `1000×1000` BGRA PNG（`20 m × 20 m`，`2 cm/px`，总面积 **`81,527.7 m²`**）。发布阶段 `t05_site.py` 将线上展示宽度进一步收紧至更锐利的 `LAT_SHOW = 6.5 m`，剔除 `< 0.2 m²` 碎块并做 2 px 软边，采用**预乘 Alpha 降采样**（`rgb * alpha` 缩小后再除回 `alpha`，消除透明背景黑边渗色）构建 **L0（`2 cm/px`）~ L4（`32 cm/px`）五级四叉树 WebP 金字塔**（共 `865` 张，`53.8 MB`）。

![真实 L0 2 cm/px 路面正射瓦片 -2_-2（标线锐利无搓衣板条纹，弧形边界为往返 Voronoi 分界与 6.5 m 裁剪）](/notes/internship/pointcloud-guide/09_t05_ortho_L0.webp)

---

## 第 5 章：主线环境点云核心算法——标定射线重投、路面定标与 6 道过滤（`t04_cloud.py`）

这是整个点云系统的核心重构脚本（`viewer8826/build/t04_cloud.py`，离线带行号源码见 [t04_cloud.py](/notes/internship/8826-lesson/code/t04_cloud.py.html)）。它彻底抛弃了 `ABot-Recon` 的原始三维方向与无闭环位姿，仅借用其预测的**单像素标量相对距离**，用严格标定的针孔几何重新投射并过滤出干净、米制准确、与正射底图严丝合缝的三维环境点云。

四大核心机制如下图所示：

![t04_cloud.py 主线环境点云四大核心几何优化机理图（标定射线替换、路面定标、6道过滤挖空、6cm最近体素去重与11字节切片）](/notes/internship/pointcloud-guide/fig02_pc_ray_scaling_mechanism.webp)

### 5.1 机制 A：丢弃模型三维方向，改用标定去畸变单位光线（L25–L40）

针对 `ABot-Recon` 自由回归 XYZ 导致的 `1.27× / 1.18× / 1.12×` 各向异性拉伸，代码建立了一个严格解耦的原则：**只信模型猜出来的“相对远近标量模长” $r_m(i, j) = \|\mathbf{P}_{\text{model}}(i, j)\|_2$，三维视线方向全部由真实标定相机 $(K, D, R_{\text{cam}\to\text{car}})$ 给出**。

具体像素映射必须精确还原 `ABot-Recon` 推理前的等比缩放与中心裁切（`960×540 → 756×425 → 上裁 2 行、下裁 3 行 → 756×420`）：

$$u(j) = (j + 0.5)\cdot\frac{1920.0}{756.0} - 0.5, \qquad v(i) = (i + 2 + 0.5)\cdot\frac{1080.0}{425.0} - 0.5$$

将 `420×756` 网格的全部 1080p 像素坐标送入 `cv2.undistortPoints(..., K, D)` 得到归一化平面坐标 $(x_n, y_n)$，单位化后经核准外参旋至车体地面系，得到离线预计算的固定查找表 $\mathbf{r}_v \in \mathbb{R}^{420\times 756\times 3}$：

$$\hat{\mathbf{r}}_c = \frac{[x_n,\; y_n,\; 1]^\top}{\sqrt{x_n^2 + y_n^2 + 1}}, \qquad \mathbf{r}_v(i, j) = R_{\text{cam}\to\text{car}}\,\hat{\mathbf{r}}_c(i, j)$$

### 5.2 机制 B：以“已知车高 `1.475 m` + 平坦路面”逐帧恢复米制尺度（L51–L66, L140–L148）

由于 `ABot-Recon` 只有局部 12 帧窗口，不同帧输出的距离模长 $r_m$ 存在缓慢的尺度漂移。`t04_cloud.py` 利用每帧下方必然可见的路面作为随车物理尺子：

对于射线指向下方的任意路面像素（车体系竖直分量 $r_{v,z} < -0.02$），射线与 $z=0$ 水平路面的理论真实欧氏距离为：

$$r_{\text{true}}(i, j) = \frac{h}{-r_{v,z}(i, j)} = \frac{1.475}{-r_{v,z}(i, j)}$$

在每一稠密帧 $k$ 中，选取满足 **`SAM 3` 路面类 `lab == 1`、置信度 `cf > 0.10`、理论距离 `5.0 < r_true < 25.0 m` 且 `r_m > 1e-4`** 的全部像素集合 $\mathcal{M}_{\text{road}}$（有效像素数须 $\ge 3000$，不足时沿用邻帧），取比值中位数作为该帧的米制尺度因子：

$$a_k = \operatorname{median}_{(i,j)\in\mathcal{M}_{\text{road}}}\!\left(\frac{r_{\text{true}}(i, j)}{r_m(i, j)}\right)$$

再沿稠密帧序列执行 **5 帧滑动中值滤波（前后各 2 帧）** 得到平滑尺度序列 $a_{m,k}$，存盘为 `work/cloud2_scale.npy`（同时供下游 8826 3DGS 训练复用）。由此还原出车体地面系下的真实米制三维点：

$$\mathbf{P}_{\text{veh}}(i, j) = \bigl(a_{m,k}\, r_m(i, j)\bigr)\,\mathbf{r}_v(i, j) + \begin{bmatrix} 0 \\ 0 \\ 1.475 \end{bmatrix}$$

### 5.3 机制 C：世界系变换与 6 道严格过滤（含正射路面挖空，L84–L111）

用第 2 章生成的经典 2D 轨迹 $(E_k, N_k, \psi_k)$ 将 $\mathbf{P}_{\text{veh}}$ 变换到局部 ENU 世界系后，逐像素依次经过 6 道掩膜过滤：

| 过滤工序 | 精确判据（源码条件） | 消除的伪影类型 |
| :--- | :--- | :--- |
| **① 置信度门槛** | `cf > 0.10`（且 `rm > 1e-4`） | 极低置信度的天空与无纹理过曝区 |
| **② 3×3 深度跳边剔飞点** | `max_3x3(Z) - min_3x3(Z) < 0.06 * Z` | 桥柱、灯杆、车顶轮廓与背景之间的“拉丝混合飞点” |
| **③ SAM 3 动态车+阴影掩膜** | 扣除 `vehicle_mask(grow=7, down=6)` | 行驶中的轿车、货车、非机动车及车底同步移动黑影 |
| **④ 物理量程与高程裁剪** | 距离 `r ∈ [1.5, 42.0] m`，高程 `U ∈ [-0.35, 30.0] m` | 引擎盖近噪、42 m 外低分辨率大误差远景、地下鬼点与高空噪声 |
| **⑤ 往返 Voronoi 归属边界** | `d_own <= d_oth + 0.3 m`（与 `t02_ortho` 同一套双 `cKDTree`） | 去程与回程重叠区因 GNSS 米级差产生的双层护栏/树墙重影 |
| **⑥ 正射路面挖空** | 剔除 `road & covered(E, N)` 与 `(U < 0.08 m) & covered(E, N)` | 凡落在 `work/ortho2/` 有效区内的路面像素与 `< 8 cm` 贴地碎点一律挖空，彻底消除 Z-fighting 闪烁 |

### 5.4 机制 D：`6 cm` 最近观测体素去重、`40 cm` 去孤点与 11 字节双级切片（L125–L175）

1. **按距离 `lexsort` 只留最近观测**：同一根路灯杆会被车在 `35 m` 远和 `6 m` 近各拍到一次；若按初代 8813 做体素平均，反而会被远处模糊观测拉偏。`t04_cloud.py` 在 **`6 cm` 细体素**内执行 `np.lexsort((rng, key))` 并仅保留排序后的第一条记录——严格只留离相机最近、光学分辨率最高的那一次观测。
2. **两级粗体素去悬空噪点**：在 **`40 cm` 粗立方格**中剔除点数 **`< 8`** 的孤立悬浮噪点。
3. **11 字节/点双分辨率无头二进制切片**：经右手变换 $(X_v, Y_v, Z_v) = (E, U, -N)$ 转为 Three.js 查看器系后，生成 **`287` 块 `40 m` 细瓦片（`45,703,548` 点，`502.7 MB`）** 与 **`50` 块 `160 m` 粗瓦片（10% 抽样，`3,894,012` 点，`42.8 MB`）**。每块无文件头，严格按三段连续拼接（总长 $= 11N$ 字节）：

| 字节区间 | 数据类型与维度 | 内容与编码公式 | 工程设计目的 |
| :--- | :--- | :--- | :--- |
| `[0, 6N)` | 小端 `uint16[N, 3]` | $q = \lfloor (\mathbf{p}_v - \text{lo}) / \text{span} \times 65535 \rfloor$ | 相对瓦片下界局部量化，40 m 瓦片内存储步长仅 `~0.61 mm` |
| `[6N, 8N)` | 小端 `uint16[N]` | 每点来源帧号（夹紧至 `0~65535`） | **排在 RGB 之前**，确保无论 $N$ 为奇偶数，`Uint16Array` 偏移恒为 2 字节对齐 |
| `[8N, 11N)` | `uint8[N, 3]` | `[R, G, B]` 原始色 | 紧凑存储颜色，无需浮点转换 |

```python
# viewer8826/build/t04_cloud.py (L28-L39, L57-L63, L93-L110, L127-L132)
# 1) 精确还原 ABot 756x420 裁切像素到 1080p，去畸变并构建车体系单位光线查找表 rv
u = (jj + 0.5) * (1920.0 / 756.0) - 0.5; v = (ii + 2 + 0.5) * (1080.0 / 425.0) - 0.5
nrm = cv2.undistortPoints(np.stack([u, v], -1).reshape(-1, 1, 2).astype(np.float64), K, D).reshape(-1, 2)
rc = np.c_[nrm, np.ones(len(nrm))]; rc /= np.linalg.norm(rc, axis=1, keepdims=True)
rv = (rc @ (Rz @ Rx @ Ry @ base).T).reshape(H_M, W_M, 3).astype(np.float32)

# 2) 用 5~25 m 静态路面像素按 h=1.475 m 逐帧估计米制缩放因子 a_k
down = -RV[..., 2]
rt = np.where(down > 0.02, IPM_HEIGHT / np.maximum(down, 1e-6), np.inf)
m = (lab == 1) & (cf > CONF_T) & (rt > 5.0) & (rt < 25.0) & (rm > 1e-4)
a = float(np.median(rt[m] / rm[m]))

# 3) 3x3 6% 深度跳边过滤 + 标定射线重投 + 往返 Voronoi + 正射路面挖空
hi = ndi.maximum_filter(Z, size=3); lo = ndi.minimum_filter(Z, size=3)
edge_ok = (hi - lo) < 0.06 * np.maximum(Z, 1e-6)
X = RV[m] * (rm[m] * SCALE[k])[:, None]; X[:, 2] += IPM_HEIGHT
keep = (d_own <= d_oth + 0.3) & ~(rd & covered(e, n_)) & ~((X[:, 2] < 0.08) & covered(e, n_))

# 4) 6 cm 细体素内按离相机距离 rng 升序排列，仅保留最近最高分辨率观测
o = np.lexsort((rng, key))
```

---

## 第 6 章：在线服务分发、浏览器 GPU 着色与 4K 实拍验收

### 6.1 面向高延迟链路的静态服务与客户端预取（`serve2.py` + `IndexedDB`）

在线服务 `viewer8826/site2/serve2.py`（69 行，纯 Python 标准库无业务状态）专门针对高延迟链路做了三层优化：
1. **传输层**：`ThreadingTCPServer` 开启 `HTTP/1.1` Keep-Alive（`timeout = 75 s`）、禁用 Nagle 算法（`disable_nagle_algorithm = True`）、写缓冲 `256 KB`；
2. **缓存层**：带构建版本号 `?v=` 的 `.bin` / `.webp` 下发 `Cache-Control: public, max-age=31536000, immutable`，HTML/JSON 走 `no-cache` 304 协商；
3. **客户端调度层（`site2/index.html`）**：浏览器维护 `IndexedDB (v3d8826)` 共享并发池（前台上限 6 并发，后台空闲占 2 槽，按 `< 300 m` / `300~800 m` / 全线三带预取粗点云、路面与细点云）。

### 6.2 Three.js 自定义点云着色器与 EDL 轮廓增强

浏览器端 `site2/index.html`（L270–L319, L1059–L1069）使用自定义 `ShaderMaterial` 渲染点云：
- **四种着色模式**：原始 RGB、高程着色（`-0.5 ~ 12 m`）、来源帧号着色、离轨迹水平距离着色（`0 ~ 30 m`，前端 25 m 空间网格实时计算），内置多项式近似 `Turbo` 色带；
- **EDL（Eye-Dome Lighting）离屏深度轮廓增强**：先将点云离屏渲染到附带 `UnsignedIntType` 深度纹理的 `WebGLRenderTarget`，再在屏幕空间计算 8 邻域对数深度差之和 $s$，按 $\exp(-s\cdot 37.5\,u_K)$ 压暗前景轮廓并将 `gl_FragDepth = d` 写回主深度缓冲，保持与正射底图和病害图层的严格遮挡关系。

### 6.3 4K 实拍成果验收：点云与原片对照及动态去车验证

以下四组均为 **8826 线上真实浏览器高分辨率实拍**（亦可在 [作品集展示页](/notes/road-8826-demo/) 拖动对比滑杆与观看动态漫游视频）：

1. **原片 vs 8826 标定射线点云 + `2 cm` 正射底图同视点对照（高架桥路段）**：
   左侧为 0903 原片，右侧为同一视点的 8826 渲染——路面白色虚线由 `2 cm` 正射底图锐利呈现，上方高架桥箱梁、龙门架蓝/绿指示牌、立柱与密林由标定射线点云精准立体立起，彻底解决初代 8813 的镜像翻转与各向异性错位问题：

![0903 原片与 8826 标定射线点云加 2 cm 正射底图同视点实拍对照](/notes/internship/pointcloud-guide/10_8826_drive_a_poster.webp)

2. **高架立交与龙门架场景 4K 四联图**：
   高架桥墩垂直挺拔、桥底阴影与绿化带层次分明，自由视角与平视漫游下无重影分叉：

![8826 高架立交与龙门架场景点云加正射 4K 浏览器实拍四联图](/notes/internship/pointcloud-guide/11_8826_drive_a_atlas.webp)

3. **多车弯道场景 4K 四联图——`SAM 3` 动态去车与正射融合实证**：
   左上原片中弯道车道内正并排行驶着 **3 辆机动车**；在其余三幅 8826 点云+正射实拍视角中，这 3 辆行驶车辆及其车底黑影被 `SAM 3` 与阴影膨胀掩膜**彻底擦除干净**，露出底下连续清晰的弯道白色虚线与平整沥青：

![8826 多车弯道场景 4K 浏览器实拍四联图（原片中 3 辆行驶车辆在点云与正射中被彻底擦除）](/notes/internship/pointcloud-guide/12_8826_drive_c_atlas.webp)

4. **最终工程业务形态：环境点云 + 2 cm 正射底图 + 跨天病害配准图层三维复合街景**：
   干净挖空路面的路侧环境点云提供强空间地标参照，中央路面由 `2 cm` 正射底图承接，悬贴 `3 cm` 上方叠加跨 21/39 天经 2D Viterbi HMM 配准贴合的 `0924`/`1012` 后摄病害图块与红色裂缝检测多边形（双 3 级独立邻帧自洽横向中位误差 **`2.0 cm`**）：

![8826 最终三维复合街景：标定射线环境点云 + 2 cm 正射底图 + 跨天病害图块与红色裂缝多边形](/notes/internship/pointcloud-guide/13_8826_street_composite.webp)

---

## 第 7 章：两代点云路线对比、已知边界与商用去依赖路线

### 7.1 初代 8813 vs 主线 8826 全维度技术对照

| 对比维度 | 初代点云路线（端口 8813） | 主线点云路线（端口 8826，`t04_cloud.py`） |
| :--- | :--- | :--- |
| **轨迹来源** | `ABot-Recon` 无闭环位姿 + `abc.csv` / 加速度后融合（`fuse_full.py`） | 条带 VO + 整幅两视 `MAGSAC` 旋转 + `9.1 m` 耦合补偿 + 稀疏 Huber-LM 2D 位姿图（`t01f_track.py`） |
| **轨迹几何质量** | 对 GNSS 残差约 `4.70 m`；存在 `58.3 s` CSV 空洞；**存在左手系镜像 Bug** | 全线 5 段 `7,992.6 m`；相邻 VO 残差横 `6.5 mm` / 纵 `4.7 mm` / 转角 `0.011°`；对 GNSS 横差中位 **`0.125 m`** |
| **ABot-Recon 使用方式** | 直接采用其原始 3D 方向与位姿（三轴 `1.27×/1.18×/1.12×` 拉伸） | **仅取标量距离模长 `||P||`**，丢弃其方向与位姿 |
| **视线方向与内参** | 未注入相机内参 $K$、畸变 $D$ 与安装外参 | 严格 `cv2.undistortPoints` 去畸变 + 核准外参 $R_{\text{cam}\to\text{car}}$ |
| **米制尺度恢复** | 单一全局标量 `--scale` | 每帧利用 `5~25 m` 静态路面 + `h=1.475 m` 逐帧中值定标 + 5 帧中值平滑（`cloud2_scale.npy`） |
| **动态目标处理** | 无语义掩膜，行驶车辆留下长串拖尾鬼影 | `SAM 3` 车辆掩膜 + 非对称阴影膨胀（`grow=7, down=6`）彻底剔车 |
| **路面处理策略** | 粗糙点云直接表达路面，颗粒重、深度抖动 | **主动挖空 `work/ortho2/` 覆盖区与 `< 0.08 m` 贴地碎点**，交由 `2 cm/px` 五级正射底图渲染 |
| **往返重叠处理** | 仅靠前端 `±155 s`（`±903` 帧）时间窗隐藏 | 离线双 `cKDTree` 往返 Voronoi 空间归属切割（`d_own <= d_oth + 0.3 m`） |
| **体素去重原则** | `0.10 m` 首次保留 + `0.07 m` 两程平均（远近混叠） | **`6 cm` 细体素按距相机距离 `lexsort` 只留最近最高分辨率观测** + `40 cm` `< 8` 点去孤点 |
| **瓦片体量与编码** | 623 块（40 m × 时间桶），`74,798,046` 点，`11 B/点` | 287 细块（40 m，`45,703,548` 点，`502.7 MB`）+ 50 粗块（160 m，`3,894,012` 点，`42.8 MB`），`11 B/点` |
| **前端增强与体验** | 单层点云，无正射与轮廓增强 | 双级 LOD + IndexedDB 三带预取 + EDL 轮廓增强 + 4 种着色 + 卷帘对比 |

### 7.2 已知工程边界与商用去依赖路线

1. **离线重跑软链接断链隐患**：`viewer8826/work/` 下 4 个指向 `viewer3d/work/` 的大条带软链接（`strips2.u8.npy`、`road2.u8.npy`、`f24_strips.u8.npy`、`f24_road.u8.npy`）目标文件已因磁盘清理不存在；不影响线上 8826 静态浏览，但从头重跑 `run_copy.sh` 需先重新渲染条带，且复现清单需显式纳入 `t01f_track.py` 读取的 `audit8821/out/rot0903.npz`。
2. **平坦路面假设的物理边界**：`t04_cloud.py` 的逐帧定标 $r_{\text{true}} = 1.475 / (-r_{v,z})$ 建立在局部平坦路面与固定车高 `1.475 m` 之上；单帧 `0.5°` 悬架俯仰在 `10 m` 处即可引入约 `87 mm` 虚假高程波动——这也是后续在 [8827：三维高斯（3DGS）全流程](/notes/internship-8827/) 中引入手写舒尔补 6-DoF 束平差的直接动因。
3. **上游深度源的精度波动与商用合规边界**：经 `gs/g10_consistency.py` 跨帧互检，`ABot-Recon` 相邻 5 帧相对深度跳变中位达 **`5.8%`**（`15 m` 内达 **`8.2%`**），且权重受 `CC BY-NC 4.0` 约束。因 `t04_cloud.py` 已把对它的依赖压减为**单一标量模长**，未来商用交付仅需将深度源替换为 Apache-2.0 的 `MapAnything-Apache`（直接条件化输入本管线的内参 $K$、BA 位姿与稀疏 SfM 深度）或 `DA3-BASE`，整套几何、正射、点云与渲染链路均保持完全自研与复用。

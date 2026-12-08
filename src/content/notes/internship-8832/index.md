---
title: "8832 课堂详解：Gaussian Lab 浏览器端渲染管线、非对称投影、FP16 精度断崖与排序滤波对比"
date: 2026-11-09
updated: 2026-12-08
summary: "固定同一份 g1_00 压缩高斯模型与第 3540 帧标定相机，从源码与实盘数据出发，完整推导离轴透视投影矩阵、IEEE 754 float16 大坐标米级精度灾难、3D→2D 协方差低通滤波与 Alpha 排序非交换性，并结合 2026-11-28 四模式实测解读浏览器帧间隔统计边界。"
tags: ["实习", "高斯渲染", "数值精度", "WebGPU"]
series: "internship"
order: 14
shortTitle: "8832：Gaussian Lab"
---

## 0. 先明确 8832 的定位：把“模型准不准”和“浏览器画得对不对”彻底拆开

如果你在 8827 街景漫游里看到近处沥青路面发糊、黄色减速标线呈条带状撕裂，第一反应往往是怀疑“3DGS 训练步数不够”或“DA3 深度不准”。但还有第二种完全不同的可能：**磁盘上的高斯模型其实保留着毫米级结构，只是浏览器渲染器在解码、投影或排序环节把细节毁掉了。**

端口 8832（Gaussian Lab，当前运行 `/home/yjl/crack/radix8832/serve.py`，核心页面位于 `site/radix-compare/`，并经 Tailscale HTTPS `:8443` 提供 WebGPU 必需的安全上下文）就是为了回答这个归因问题而搭建的**受控渲染对照实验室**。需要顺手澄清一个历史线索：旧工程 `snap1012/p11_raw.py` 的注释曾把 8832 留给标定消融，那不是当前监听服务。

8832 自身**完全不运行抽帧、分割、估深、BA 或高斯训练**。它通过 3 条只读符号链接零拷贝挂载上游产物，把所有与渲染器无关的变量死死钉住：

- **固定同一份模型字节**：`g1_00/scene.compressed.ply`，共 **950,059 个高斯**、**58,222,612 字节**（55.53 MiB），3 阶球谐，SHA-256 为 `4a48d2853ffd84a7a51356ceec237debb2a8e9b4fef5e192e653154b66e26881`。
- **固定同一标定相机**：从 `g1_00` 平顺南向弯道精选 33 个节点（帧 `3528–3560`，避开了 `3514–3527` 航向从 `163°` 骤跳至 `295°–315°` 再回落的异常折返段），覆盖段内里程 `111.26 m → 201.80 m`（跨度 `90.54 m`，中位帧距 `2.92 m`），默认定位在**第 3540 帧**，Three.js 位置 `[-852.399, 1.450, 2835.983]` m，四元数 `[0.00174, 0.99524, -0.04606, -0.08584]`。
- **固定同一画幅与颜色链路**：渲染分辨率 `960×540`、`pixelRatio = 1`、`antialias = false`、`SRGBColorSpace`、`NoToneMapping`、纯黑灰背景 `#080b0e`（刻意不加载天空贴图 `sky.png` 与逐帧曝光参数）、统一滤波参数 `preBlurAmount = 0, blurAmount = 0.3`。

为了让读者在翻看 [config.json](/notes/internship/code/8832-config.json.html#L1) 时一眼读懂每个数字的来历，下表把第 3540 帧的 12 列节点契约（继承自上游 `p01_nodes.py`）与全段来源分布汇总如下：

| 节点列索引 | 字段名 | 第 3540 帧真实值 | 物理含义与坐标系边界 |
|---:|---|---|---|
| `0` | `f` | `3540` | 逻辑业务帧号（对应原 MP4 0 起算第 3537 次成功解码帧） |
| `1` | `seg` | `1` | 路段编号（去程第 2 段；`g1_00` 核心帧 `3484–3572`，训练候选 `3484–3582`） |
| `2..4` | `x, y, z` | `-852.399, 1.450, 2835.983` | Three.js 查看器坐标 $(E, U, -N)$，单位 m；对应全局 ENU `(-852.399, -2835.983, 1.450)` |
| `5..8` | `qx, qy, qz, qw` | `0.00174, 0.99524, -0.04606, -0.08584` | Three.js 相机朝向单位四元数（模长误差小于 $6\times 10^{-6}$，恢复视角时归一化） |
| `9` | `s` | `146.15` | 段内累计里程（m），由全程累计 `3817.18 m` 减去段起点 `3671.03 m` 算得 |
| `10` | `src` | `3` | 位姿精化来源：33 帧含 `src=1` 原始 BA 27 帧、`src=2` 插值 1 帧、`src=3` 光流精修 5 帧（`3539–3543`） |
| `11` | `heading` | `170.11` | 相机光轴方位角（自北顺时针，度）；33 帧从 `162.29°` 平顺转向 `182.96°` |

必须顺带强调上游训练与发布链的一条版本断层：`g1_00` 原始训练用 87 张训练帧、12 张留出帧跑满 `10,000` 步至上限 `1,800,000` 个高斯（总耗时约 `500 s`），再经 `e05_export.py` 按 `opacity > 0.01` 与核心里程 `s ∈ [0, 237.9] m` 剪枝保留 `52.78%`（`950,059` 个）导出。后续位姿精修脚本 `run_refix3.sh` 把 `3539–3543` 窗口更新为 `src = 3`，却没有重跑 `e04_train.py`——这也是为什么发布模型元数据里 3540 的历史 `heading` 还是 `168.89°`，而当前 `config.json` 已变成 `170.11°`。在 8832 里固定当前相机后，四条渲染路径面对的是同一份微小姿态差，不影响渲染器间的横向对比，但绝不能把旧模型与当前照片的微小重投影偏差全算到浏览器头上。

在此受控条件下，页面横向对比四条浏览器渲染路径——**Spark 默认（`packed`，WebGL2）**、**Spark 高精度（`ext`，WebGL2）**、**Radix `EWA`（WebGPU）**、**Radix `raygs`（WebGPU）**——并提供第 3540 帧的去畸变照片作为目视参照。

![第 3540 帧保留车辆原始去畸变照片参考](/notes/internship/media/3540-rgb.jpg)

*第 3540 帧保留车辆原始去畸变照片（1920×1080，SHA-256 `aea9bdd4…6798bd`）。8832 照片参考来自保留车辆分支，而 `g1_00` 高斯模型基于屏蔽动态车辆（19×19 像素膨胀排除）的旧训练链产出，且未随 `run_refix3.sh`（将 3540 姿态从 `src=1` 精修至 `src=3`，航向由 `168.89°` 调至 `170.11°`，姿态旋转差 `1.226°`）重新训练。因此照片中的远端车辆有无、天空背景和单块裁剪边界，都不能用来评判渲染器优劣。*

本文核对的证据分为三层：2026-11-09 采集的前端与配置源码快照、2026-11-27 的离线只读二进制解码与全量中心精度对比，以及 2026-11-28 在 HTTPS 安全上下文下补齐的四模式实时渲染与 12 份原生统计导出。下面先看工程隔离架构，再啃下三大核心图形学与数值精度推导。

## 1. 同源隔离架构：怎样保证两边真的在看同一份字节和同一个相机？

![8832 渲染比较流程](/notes/internship/figures/8832.png)

写对比工具时首先会撞上一堵依赖冲突墙：**Spark 绑定 Three.js `r180`（WebGL2 构建），而 Radix 绑定 Three.js `r186`（WebGPU + TSL 构建）**，两套运行时无法在同一个 ES Module 模块图里共存。8832 采用“**宿主壳 + 双同源 `iframe` Import Map 隔离**”来破解这个难题：

1. **单次流式下载，共享同一字节流（[compare.js 第 22 行](/notes/internship/code/8832-compare.js.html#L22)）**：宿主页面拉取 [config.json](/notes/internship/code/8832-config.json.html#L1) 后，用 `ReadableStream` 把 58.22 MB 的 `scene.compressed.ply` 完整读入唯一一个 `ArrayBuffer`（变量 `bytes`）。两个子页面并不各自去请求 URL，杜绝了“不同路径下读到不同模型”的可能。
2. **双子页独立依赖图，共用同一份 `viewer.js`**：`spark.html` 与 `radix.html` 各自通过 `<script type="importmap">` 映射对应版本的 Three.js 与渲染库，但都加载同一份 14 行的 [viewer.js](/notes/internship/code/8832-viewer.js.html#L1)，仅靠第 2 行 `location.pathname.endsWith('/spark.html')` 分流初始化。
3. **同源握手与状态广播（[compare.js 第 5、12 行](/notes/internship/code/8832-compare.js.html#L5)、[viewer.js 第 4、14 行](/notes/internship/code/8832-viewer.js.html#L4)）**：子页加载后向父页发 `hello`，父页验证 `e.origin === location.origin` 后回复 `{type:'init', config, bytes}`；此后宿主统一接管鼠标拖拽旋转（yaw/pitch 四元数更新）和 WASD/QE 键盘以 `2 m/s` 平移，通过 `postMessage({type:'state', pose, active, method})` 实时同步给所有已挂载子页。
4. **懒挂载与单活绘制（[compare.js 第 8–9、14 行](/notes/internship/code/8832-compare.js.html#L8)、[viewer.js 第 12 行](/notes/internship/code/8832-viewer.js.html#L12)）**：隐藏的 `iframe` 在渲染循环开头直接 `if (!active) { last = 0; return; }` 停绘，避免双渲染器抢占同一块 GPU。切换 Radix 的 `EWA` / `raygs` 只需在同一 `iframe` 内热改 `splatRenderer.method`，零重载；而勾选“Spark 高精度解码”时，[compare.js 第 14 行](/notes/internship/code/8832-compare.js.html#L14)会销毁旧 Spark `iframe` 并以 `?precision=ext` 重建，因为加载布局必须在 `SplatMesh` 初始化解码阶段决定。

这套架构同时有三个需要留意的设计边界：
- **内存拷贝成本**：`postMessage` 未传 transfer list（因为同一份 `bytes` 要同时发给 Spark 和 Radix 两个子页），浏览器会执行结构化克隆，使 JS 堆峰值同时持有约 `3 × 58.2 ≈ 175 MB` 原始字节；且 `serve.py` 对所有资源附加 `Cache-Control: no-cache`，弱网环境下刷新重下成本较高。
- **顺序观测而非锁步双帧**：两条路径按模式顺序切换查看，且各有独立异步排序与着色器预热过程，截图对照前必须先等稳定帧。
- **前端未重算哈希**：`config.modelHash` 只是原样写入导出的 JSON 记录，浏览器本身没有对下载的 `ArrayBuffer` 跑 WebCrypto SHA-256；哈希一致性是由服务器 SSH 与离线核验单独确认的。

## 2. 图形学推导一：完整非对称投影矩阵与主点偏移误差手算

浏览真实标定相机拍摄的 3D 场景，最常见的偷懒错误就是写一句：

```javascript
const camera = new THREE.PerspectiveCamera(47.84, 1920 / 1080, 0.2, 1500);
```

在 8832 里绝对不能这么干。真实前摄针孔内参（1920×1080 去畸变基准，见 [config.json](/notes/internship/code/8832-config.json.html#L1)）为：

$$
f_x = 1222.760593\text{ px}, \quad f_y = 1217.529115\text{ px},
\qquad
c_x = 969.968424\text{ px}, \quad c_y = 534.145980\text{ px}.
$$

请注意两个事实：第一，真实光心 $(c_x, c_y)$ 相对图像几何中心 $(W/2, H/2) = (960, 540)$ 存在 $(+9.968,\; -5.854)\text{ px}$ 的偏心；第二，水平与垂直焦距不等，$f_x / f_y = 1.004297 \neq 1$。标准对称 `PerspectiveCamera(fov, aspect)` 强行假设主点在正中央且像素完全等比（即令 $f_x = f_y$），必然把渲染出的道路标线相对真实照片整体拉偏。

### 2.1 从标定针孔内参构造离轴视锥体投影矩阵

在计算机视觉（OpenCV）相机坐标系下，坐标轴为**右 $X_v$、下 $Y_v$、前 $Z_v > 0$**，理想针孔投影公式为：

$$
u = f_x \frac{X_v}{Z_v} + c_x, \qquad v = f_y \frac{Y_v}{Z_v} + c_y.
$$

而在 Three.js / OpenGL 相机坐标系下，坐标轴为**右 $X_c$、上 $Y_c$、后 $Z_c$**（相机看向 $-Z_c$，因此视锥内点满足 $Z_c = -Z_v < 0$，且 $X_c = X_v,\; Y_c = -Y_v$）。把图像四个边界 $u \in [0, W]$、$v \in [0, H]$ 沿射线反投到距离相机前方 $n$ 的近裁剪平面（$Z_c = -n$，即 $Z_v = n$），立即得到非对称视锥的左、右、上、下边界：

$$
l = -\frac{c_x n}{f_x},
\qquad
r = \frac{(W - c_x) n}{f_x},
\qquad
t = \frac{c_y n}{f_y},
\qquad
b = -\frac{(H - c_y) n}{f_y}.
$$

这正是 [viewer.js 第 10 行](/notes/internship/code/8832-viewer.js.html#L10) 传给 `camera.projectionMatrix.makePerspective(l, r, t, b, n, f, coordinateSystem)` 的四个参数。注意 $t > 0$ 对应图像顶部 $v = 0$，因为 OpenCV 的 $v$ 向下增长而 Three.js 的 $Y_c$ 向上增长。

把一般非对称视锥矩阵展开，并代入 $r - l = \frac{W n}{f_x}$、$r + l = \frac{(W - 2c_x)n}{f_x}$、$t - b = \frac{H n}{f_y}$、$t + b = \frac{(2c_y - H)n}{f_y}$，近平面距离 $n$ 在前两行全部完美消去，得到 **WebGL（NDC $z \in [-1, 1]$）投影矩阵** $\mathbf{P}_{\text{gl}}$：

$$
\mathbf{P}_{\text{gl}} =
\begin{bmatrix}
\dfrac{2n}{r-l} & 0 & \dfrac{r+l}{r-l} & 0 \\[8pt]
0 & \dfrac{2n}{t-b} & \dfrac{t+b}{t-b} & 0 \\[8pt]
0 & 0 & -\dfrac{f+n}{f-n} & -\dfrac{2fn}{f-n} \\[8pt]
0 & 0 & -1 & 0
\end{bmatrix}
=
\begin{bmatrix}
\dfrac{2f_x}{W} & 0 & \dfrac{W - 2c_x}{W} & 0 \\[8pt]
0 & \dfrac{2f_y}{H} & \dfrac{2c_y - H}{H} & 0 \\[8pt]
0 & 0 & -\dfrac{f+n}{f-n} & -\dfrac{2fn}{f-n} \\[8pt]
0 & 0 & -1 & 0
\end{bmatrix}.
$$

而 **WebGPU（NDC $z \in [0, 1]$）投影矩阵** $\mathbf{P}_{\text{gpu}}$ 的第 1、2、4 行与 $\mathbf{P}_{\text{gl}}$ 完全一致，仅第 3 行深度映射不同：

$$
P_{22,\text{gpu}} = -\frac{f}{f - n}, \qquad P_{23,\text{gpu}} = -\frac{fn}{f - n}.
$$

让我们用一行代数验算符号是否无误：对任意相机系点 $(X_c, Y_c, Z_c, 1)^\top$（$Z_c = -Z_v < 0$），透视除法除以 $w_{\text{clip}} = -Z_c = Z_v$，得 NDC 坐标：

$$
x_{\text{ndc}} = \frac{2f_x}{W}\frac{X_c}{Z_v} + \frac{W - 2c_x}{W}\frac{-Z_v}{Z_v} = \frac{2\left(f_x \frac{X_v}{Z_v} + c_x\right)}{W} - 1 = \frac{2u}{W} - 1,
$$

$$
y_{\text{ndc}} = \frac{2f_y}{H}\frac{-Y_v}{Z_v} + \frac{2c_y - H}{H}\frac{-Z_v}{Z_v} = 1 - \frac{2\left(f_y \frac{Y_v}{Z_v} + c_y\right)}{H} = 1 - \frac{2v}{H}.
$$

$u = (x_{\text{ndc}} + 1)\frac{W}{2}$、$v = (1 - y_{\text{ndc}})\frac{H}{2}$，与标准针孔模型严丝合缝！而且注意到等比例缩放画幅到 `960×540` 时，$(f_x/W, f_y/H, c_x/W, c_y/H)$ 全部保持不变，因此矩阵 $\mathbf{P}_{\text{gl}}$ 在 960×540 视口下无需修改就能保持亚像素一致（切忌把 `config.K` 除以 2 却还把 `w = 1920, h = 1080` 留在分母里）。

### 2.2 代入第 3540 帧真实内参逐项手算（Python 验算）

将 $W = 1920, H = 1080, n = 0.2\text{ m}, f = 1500\text{ m}$ 与 `config.K` 代入，得近平面边界：

$$
l = -0.158652\text{ m}, \quad r = +0.155391\text{ m},
\quad
t = +0.087743\text{ m}, \quad b = -0.089666\text{ m}.
$$

代入各矩阵元素：

$$
\mathbf{P}_{\text{gl}} =
\begin{bmatrix}
1.273709 & 0 & -0.010384 & 0 \\
0 & 2.254684 & -0.010841 & 0 \\
0 & 0 & -1.00026670 & -0.400053 \\
0 & 0 & -1 & 0
\end{bmatrix},
$$

WebGPU 路径下第三行则变为 $P_{22,\text{gpu}} = -1.00013335$、$P_{23,\text{gpu}} = -0.200027$（[viewer.js 第 10 行](/notes/internship/code/8832-viewer.js.html#L10)通过 `renderer.coordinateSystem ?? THREE.WebGLCoordinateSystem` 自动切换）。

**如果偷懒只用对称 `PerspectiveCamera(fov, aspect)`，会错位多少像素？**
按 `viewer.js` 同样的垂直视场角 $\mathrm{fov} = 2\arctan(H / (2f_y)) = 47.8366^\circ$、宽高比 $16/9$ 构造对称矩阵 $\mathbf{P}_{\text{sym}}$（此时 $P_{02} = P_{12} = 0$，且 $P_{00,\text{sym}} = P_{11}/(16/9) = 1.268260 \neq 1.273709$）。我们在 $Z_c = -15\text{ m}$（车前 15 m 处）选三个三维点，对比精确离轴投影与对称投影的像素落点：

| 车前 15 m 测试点（Three 相机系，m） | 精确离轴投影 $(u, v)$ | 对称 FOV 投影 $(u, v)$ | 1080p 错位 $(\Delta u, \Delta v)$ | 1080p 欧氏错位 | 960×540 错位 |
|---|---|---|---|---:|---:|
| 光轴中心 `(0, 0, -15.0)` | `(969.968, 534.146)` | `(960.000, 540.000)` | `(-9.968, +5.854)` px | **11.560 px** | **5.780 px** |
| 近处标线 `(2.0, -1.45, -15.0)` | `(1133.003, 651.840)` | `(1122.337, 657.694)` | `(-10.666, +5.854)` px | **12.167 px** | **6.083 px** |
| 右侧车道边 `(9.0, -1.45, -15.0)` | `(1703.625, 651.840)` | `(1690.517, 657.694)` | `(-13.107, +5.854)` px | **14.355 px** | **7.178 px** |

仅仅忽略主点偏心与 $0.43\%$ 的焦距纵横比差异，就会在整个画面造成 **11.6–14.4 像素**（在 960×540 比较窗内 **5.8–7.2 像素**）的系统性错位！一条宽约 10 像素的道路标线，会在照片与高斯叠加对比时整条错开半个到一个身位。

### 2.3 ENU 到 Three.js 坐标系与球谐朝向一致性

磁盘上的 `scene.compressed.ply` 保存的是全局 **ENU**（东-北-上）坐标，而 Three.js 世界采用**东-上-负北**。两者的变换是绕 $X$ 轴旋转 $-\pi/2$：

$$
\mathbf{M} = \mathbf{R}_x\!\left(-\frac{\pi}{2}\right) =
\begin{bmatrix}
1 & 0 & 0 \\
0 & 0 & 1 \\
0 & -1 & 0
\end{bmatrix},
\qquad
\mathbf{p}_{\text{three}} = \mathbf{M}\,\mathbf{p}_{\text{ENU}} =
\begin{bmatrix} E \\ U \\ -N \end{bmatrix}.
$$

为什么上游 `e05_export.py` 不直接把高斯中心改成 Three.js 坐标再存盘，而是留给 [viewer.js 第 11 行](/notes/internship/code/8832-viewer.js.html#L11) 对整个对象设 `mesh.rotation.x = -Math.PI / 2`（Radix 传 `matrixWorld: makeRotationX(-Math.PI / 2)`）？因为 `g1_00` 带有**3 阶球谐颜色系数（45 维 `shN`）**。球谐函数定义在物体局部方向球面上；如果导出时只旋转了中心位置和协方差四元数、没有用 Wigner-D 矩阵同步旋转全部 15 组高阶球谐系数，视角相关的路面反光就会全部错乱。把旋转挂在场景图节点的 `matrixWorld` 上，渲染器求值球谐时会自动把视线方向逆变换回物体局部 ENU 系，既零损又省算力。

我们可以顺手用 Python 验算第 3540 帧的节点四元数 `q = [0.00174, 0.99524, -0.04606, -0.08584]`（模长 `0.99999786`，归一化后施加于 Three 相机视线 $(0, 0, -1)^\top$ 再逆映射回 ENU）：算得 ENU 单位视线向量 $\mathbf{f}_{\text{ENU}} = (0.17102,\; -0.98102,\; +0.09138)^\top$，反推方位角 $\operatorname{atan2}(0.17102, -0.98102) = \mathbf{170.11^\circ}$，仰角 $\arcsin(0.09138) = \mathbf{+5.24^\circ}$，与 `config.json` 的 `heading = 170.11°` 和 `cam.json` 标定俯仰角 `5.25°` 完美闭合。

## 3. 图形学推导二：`packed` vs `ext` 的米级精度灾难

8832 实验中最震撼的发现是：**仅仅在同一个 Spark（WebGL2）渲染器里把默认 `packed` 切换成高精度 `ext`，前景黄色减速标线与白色鱼骨标线就从明显的条带撕裂瞬间变得连贯清晰。** 很多人第一反应是以为“压缩 PLY 丢精度了”或者“WebGPU 比 WebGL2 准”。真相完全藏在两层数值编码的对比里。

### 3.1 第一层编码（磁盘）：SuperSplat 256-splat 分块压缩其实是毫米级！

先审计 `g1_00/scene.compressed.ply` 的二进制结构。它采用 PlayCanvas SuperSplat 格式，每 256 个高斯划为一个 `chunk`（共 $\lceil 950059 / 256 \rceil = 3712$ 个 chunk），字节总长精确吻合到最后一字节：

$$
1749\text{ B（头）} + 3712 \times 72\text{ B（chunk 包围盒）} + 950059 \times 16\text{ B（vertex）} + 950059 \times 45\text{ B（SH3）} = \mathbf{58{,}222{,}612\text{ B}}.
$$

每个 `chunk` 用 18 个 `float32` 独立保存该块内 256 个高斯的包围盒 $[x_{\min}^{(c)}, x_{\max}^{(c)}]$、对数尺度范围和颜色范围；每个高斯用 1 个 `uint32`（`packed_position`）按 **11 / 10 / 11 bit** 编码块内相对坐标：

$$
q_x = (p \gg 21) \mathbin{\&} 2047,
\qquad
q_y = (p \gg 11) \mathbin{\&} 1023,
\qquad
q_z = p \mathbin{\&} 2047,
$$

$$
x = x_{\min}^{(c)} + \frac{q_x}{2047}\bigl(x_{\max}^{(c)} - x_{\min}^{(c)}\bigr),
\quad
y = y_{\min}^{(c)} + \frac{q_y}{1023}\bigl(y_{\max}^{(c)} - y_{\min}^{(c)}\bigr),
\quad
z = z_{\min}^{(c)} + \frac{q_z}{2047}\bigl(z_{\max}^{(c)} - z_{\min}^{(c)}\bigr).
$$

对 `g1_00` 全量 3,712 个 chunk 实测统计显示：中位 chunk 的空间跨度只有 `4.89 m (X) × 3.64 m (Y) × 2.44 m (Z)`，除以 `2047 / 1023 / 2047` 后，磁盘压缩引入的量化步长仅有：

$$
\Delta x = \mathbf{2.39\text{ mm}}, \qquad \Delta y = \mathbf{3.56\text{ mm}}, \qquad \Delta z = \mathbf{1.19\text{ mm}}.
$$

（注：极少数高空/地下低透明飞点 $Z \in [-874.22,\; +1039.34]\text{ m}$ 把个别 chunk 撑爆到了 2.5 km 跨度，使该块步长恶化至 `1.1–1.8 m`，这是导出前未做离群点裁剪的遗留问题；但对于绝大多数贴路高斯，压缩 PLY 本身保存了毫米级坐标！）

### 3.2 第二层编码（GPU 内存）：IEEE 754 `binary16` 如何制造两米级量化断崖？

真正的灾难发生在解码进显存的那一瞬间。上游 `e04_train.py` 训练 `g1_00` 时其实先减去了块原点 `ORG = [-850.6454, -2841.6536, 0.0]` m，**但在训练结束存盘时又把 `ORG` 加回了全局 ENU**，导致整份模型的真实坐标中位数位于 $E = -844.05\text{ m}$、$N = -2866.27\text{ m}$、$U = +5.18\text{ m}$。

当 Spark 默认模式（`extSplats = false`）加载这份文件时，为了把每个高斯压缩进 16 字节（`4 × uint32` 的 `packedSplats`），`setPackedSplat()` 直接对解码后的全局 ENU 坐标调用了 `toHalf(x), toHalf(y), toHalf(z)`，即强转 **IEEE 754 `binary16`（半精度浮点）**！

回顾 IEEE 754 浮点数结构：
- **`binary16`（`float16`，Spark `packed`）**：1 位符号 + 5 位指数（偏置 15）+ **10 位尾数**；
- **`binary32`（`float32`，Spark `ext` & Radix `ext`）**：1 位符号 + 8 位指数（偏置 127）+ **23 位尾数**。

对于落在区间 $[2^e, 2^{e+1})$（即 $e = \lfloor \log_2 |x| \rfloor$）内的任意正规浮点数，相邻两个可表示浮点数之间的最小步长（Unit in the Last Place, ULP）为：

$$
\operatorname{ULP}_{16}(x) = 2^{\lfloor \log_2 |x| \rfloor - 10},
\qquad
\operatorname{ULP}_{32}(x) = 2^{\lfloor \log_2 |x| \rfloor - 23}.
$$

代入真实道路坐标量级，精度悬崖触目惊心（全部由 Python `np.float16` 逐项验算）：

| 坐标数值 $x$ (m) | 二进制指数 $e$ | `float16` 步长 $\operatorname{ULP}_{16}$ | `float16` 最大舍入误差 | `float32` 步长 $\operatorname{ULP}_{32}$ | 相对精度比 |
|---:|---:|---:|---:|---:|---:|
| `3.20`（去原点局部） | 1 | `0.001953 m` (`1.95 mm`) | `0.98 mm` | `0.0002 mm` | $8192\times$ |
| `25.00`（去原点局部） | 4 | `0.015625 m` (`15.6 mm`) | `7.81 mm` | `0.0019 mm` | $8192\times$ |
| `-844.05`（`g1_00` 东向中位） | 9 | **`0.500000 m`** (`50 cm`) | **`25.0 cm`** | `0.0610 mm` | $8192\times$ |
| `1000.00`（千米基准） | 9 | **`0.500000 m`** (`50 cm`) | **`25.0 cm`** | `0.0610 mm` | $8192\times$ |
| `-2866.27`（`g1_00` 北向中位） | 11 | **`2.000000 m`** (`200 cm`) | **`100.0 cm`** | `0.2441 mm` | $8192\times$ |
| `3000.00`（三千米基准） | 11 | **`2.000000 m`** (`200 cm`) | **`100.0 cm`** | `0.2441 mm` | $8192\times$ |

### 3.3 真实顶点手算与 95 万高斯实测验证：理论与现实严丝合缝

从 `g1_00/scene.compressed.ply` 抽取第 `100,000` 号真实典型路面高斯：它的磁盘解码坐标为 $\mathbf{p} = (-842.03,\; -2918.79,\; 4.45)\text{ m}$，三个半轴物理尺度仅有 `(4.00, 1.21, 1.67) cm`。

1. **直接转 `float16`（Spark 默认 `packed`）**：
   $-842.03$ 落入步长 `0.5 m` 区间，舍入为 `-842.0`（误差 `+0.03 m`）；$-2918.79$ 落入步长 `2.0 m` 区间，直接被粗暴舍入到最近的偶数 `-2918.0`（误差 **`+0.79 m`**）；$4.45$ 舍入为 `4.4492`（误差 `-0.0008 m`）。三维欧氏位移高达 **`0.7906 m`**——比这个高斯自身的半径大出近 **20 倍**！整条南向道路（航向 `170°`，近似沿北向 $N$ 轴延伸）上的 95 万个厘米级路面高斯，瞬间全部坍缩吸附到间距 **`0.5 m × 2.0 m`** 的粗网格线上，视觉上自然撕裂成间距两米的条带状伪影。
2. **先减去块原点 `ORG = (-850.6454, -2841.6536, 0.0)` 再转 `float16`**：
   局部坐标变成 $(8.6154,\; -77.1364,\; 4.45)\text{ m}$，转 `float16` 后为 $(8.6172,\; -77.1250,\; 4.4492)\text{ m}$，总三维误差立刻从 `790.6 mm` 暴降到 **`11.57 mm`**（缩小 68 倍）！
3. **改用 `float32`（Spark `ext` 或 Radix `ext`，32 字节/高斯）**：
   在 $-2918.79\text{ m}$ 处 $\operatorname{ULP}_{32} = 0.244\text{ mm}$，最大舍入误差仅 `0.122 mm`，比磁盘 PLY 本身的 `2.4–3.6 mm` 步长还细一个数量级，完全无损承载解码结果。

把理论预测和 2026-11-27 对 `g1_00` 全部 **950,059 个高斯**执行真实 Spark/Radix 解码器实测对照，数字吻合得令人惊叹：
- **理论均匀量化预测**：在 $E \in [-890, -810]\text{ m}$（$\operatorname{ULP}=0.5\text{ m}$，误差均匀落在 $[-0.25, 0.25]$）与 $N \in [-2930, -2770]\text{ m}$（$\operatorname{ULP}=2.0\text{ m}$，误差均匀落在 $[-1.0, 1.0]$）上，二维量化 L2 误差理论中位数为 **`0.521 m`**，95 分位为 **`0.960 m`**；当极少数东向坐标越过 $-1024\text{ m}$（实测最小 $E = -1558.65\text{ m}$）时 $\operatorname{ULP}_E$ 跳到 `1.0 m`，最大理论界变为 $\sqrt{0.5^2 + 1.0^2} = \mathbf{1.118\text{ m}}$。
- **全量 950,059 高斯实测（Spark `packed` vs Spark `ext`）**：中位数 **`0.5188 m`**、95 分位 **`0.9602 m`**、最大值 **`1.1195 m`**！
- **跨渲染器高精度对齐实测（Radix CPU `ext` vs Spark `ext`）**：全量 950,059 点 L2 差中位数 **`0 m`**、95 分位 **`0.0007 mm`**、最大值 **`0.288 mm`**！

这一对照直接把 8827 主站的隐蔽问题也查了出来：2026-11-27 审计显示，8827 线上主站 `site/app.js` 仍在使用默认 `packedSplats` 直接加载全局 ENU 坐标模型。长期治本的方案是在 `e05_export.py` 导出局部去中心化坐标、前端通过 `mesh.position.set(ORG)` 放回世界，既保住 16 B/splat 的低显存，又永久根除千米大坐标网格坍塌；短期则可先启用 `extSplats: true`。

<details>
<summary>把已经按 float16 量化过的中心再转回 float32，能救回厘米级细节吗？</summary>

完全不能。从 `-2918.79` 舍入到 `-2918.0` 是多对一的不可逆信息销毁；事后再把 `-2918.0` 存进 `float32`，只会更精确地保存这个已经偏了 `79 cm` 的错误值。局部原点必须在 `float16` 量化**之前**减去，或者直接从 `scene.compressed.ply` 按 `float32`（`extSplats`）重新解码。

</details>

## 4. 图形学推导三：2D 协方差低通滤波、Alpha 合成非交换性与深度排序

排除了 `packed` 精度干扰后，同样吃进 `extSplats`（float32）的 Spark `ext`、Radix `EWA` 和 Radix `raygs` 为什么在细标线、路侧薄杆件与远景树冠边缘上仍会存在细微差别？答案在于高斯光栅化三大核心环节：**投影近似与低通滤波**、**透明混合非交换性**、**排序与剔除机制**。

### 4.1 3D→2D 协方差投影与 `eps2d` 低通滤波（Mip-Splatting 能量守恒）

一个三维高斯由中心 $\boldsymbol{\mu} \in \mathbb{R}^3$、旋转矩阵 $\mathbf{R}$、尺度对角阵 $\mathbf{S} = \mathrm{diag}(s_x, s_y, s_z)$ 构成，其世界三维协方差为 $\mathbf{\Sigma}_{3D} = \mathbf{R}\mathbf{S}\mathbf{S}^\top\mathbf{R}^\top$。经世界到相机旋转 $\mathbf{W}$ 变换到相机系后，在中心 $\boldsymbol{\mu}_c = (x_c, y_c, z_c)^\top$ 处对透视投影做一阶泰勒线性化，得到投影雅可比矩阵 $\mathbf{J}$：

$$
\mathbf{J} =
\begin{bmatrix}
\dfrac{f_x}{z_c} & 0 & -\dfrac{f_x x_c}{z_c^2} \\[8pt]
0 & \dfrac{f_y}{z_c} & -\dfrac{f_y y_c}{z_c^2}
\end{bmatrix},
\qquad
\mathbf{\Sigma}_{2D} = \mathbf{J}\mathbf{W}\mathbf{\Sigma}_{3D}\mathbf{W}^\top\mathbf{J}^\top + \epsilon_{2D}\mathbf{I}.
$$

这里的 $\epsilon_{2D}\mathbf{I}$（在 8832 代码 [viewer.js 第 11 行](/notes/internship/code/8832-viewer.js.html#L11) 中统一设为 `blurAmount = 0.3` $\text{px}^2$，`preBlurAmount = 0`）就是 **EWA 屏幕空间低通滤波核**。如果没有 $\epsilon_{2D}$，远处的极小高斯投影面积小于 1 个像素，像素采样网格会随机命中或漏掉高斯中心，在车辆前进时产生刺眼的闪烁（aliasing）甚至奇异矩阵求逆爆炸。

但单纯把协方差对角元素加上 $s = 0.3$ 会把小高斯的像素覆盖面积撑大，如果不衰减不透明度，远处一片细小高斯就会变得“发胖且过曝”。为此，Radix `ewa`（与训练端 `gsplat` 的 `rasterize_mode="antialiased"` 一致）采用 **Mip-Splatting 能量守恒补偿**：

$$
\mathbf{\Sigma}_{2D}^{\text{blur}} = \mathbf{\Sigma}_{2D} + s \mathbf{I},
\qquad
\alpha' = \alpha \sqrt{\frac{\det(\mathbf{\Sigma}_{2D})}{\det(\mathbf{\Sigma}_{2D} + s \mathbf{I})}}.
$$

因为二维高斯积分面积正比于 $\sqrt{\det(\mathbf{\Sigma})}$，乘上行列式比的平方根后，滤波前后整个高斯贡献的总能量保持不变！我们拿 `g1_00` 真实中位物理尺度 $(4.5, 2.0, 3.0)\text{ cm}$ 的路面高斯在 `960×540` 画幅下做两次定量对比（Python 验算）：

- **近处标线高斯（$x_c = 2.0, y_c = 1.45, z_c = 15\text{ m}$）**：投影协方差 $\mathbf{\Sigma}_{2D} = \begin{bmatrix} 3.3907 & 0.0192 \\ 0.0192 & 0.6727 \end{bmatrix}\text{ px}^2$，原行列式 `2.2805`，加 $0.3\mathbf{I}$ 后行列式 `3.5895`，不透明度衰减因子 $\sqrt{2.2805 / 3.5895} = \mathbf{0.7971}$，既平滑了亚像素锯齿，又保留了主体锐度。
- **远处细标线高斯（$z_c = 45\text{ m}$）**：对角方差缩小 9 倍至 `(0.3741, 0.0734) px²`，原行列式仅 `0.02745`，加 $0.3\mathbf{I}$ 后行列式飙升到 `0.25170`，不透明度自动压低至原来的 **`0.3302` 倍**，把高频闪烁温柔地融进远处沥青底色。

**`EWA` 与 `raygs` 的数学分水岭**：EWA 的一阶雅可比 $\mathbf{J}$ 只在高斯中心局部准确；但在车头前摄画面里，前景路面处于**大掠射角（视角几乎贴着路面）**且靠近画面下边缘，非线性透视变形剧烈，EWA 投影出的二维椭圆会产生拉伸畸变。Radix 的 **`raygs`** 放弃屏幕空间雅可比近似，直接在视空间建立与高斯椭球正交对齐的切平面，对每个片元解析求解相机射线穿过三维椭球时的**精确最小马氏距离平方**：

$$
D(\mathbf{z}) = \frac{1}{\frac{1}{c^2} + \frac{1}{\|\mathbf{z}\|^2}} = \frac{\|\mathbf{z}\|^2 \, c^2}{c^2 + \|\mathbf{z}\|^2},
$$

其中 $c^2$ 是相机原点到椭球中心的马氏距离平方。不过当前部署版本的 `radix.module.js` 中有一道显式有效域条件 $c^2 > \sigma_{\max}^2 \times 1.0001$：当相机贴得太近甚至钻进某个大高斯内部时该片元会被整块剔除，这属于移动视角时必须留意的边界。

### 4.2 Alpha 合成的非交换性：两片椭球前后互换的精确手算

![Alpha 合成顺序示意](/notes/internship/figures/alpha-compose.png)

高斯光栅化禁用深度写入（`depthWrite = false`），按深度排序做半透明混合。从前到后（Front-to-Back）累积公式为：

$$
\mathbf{C} = \sum_{i=1}^{K} T_i \alpha_i \mathbf{c}_i + T_{K+1}\mathbf{c}_{\text{bg}},
\qquad
T_i = \prod_{j=1}^{i-1} (1 - \alpha_j), \quad T_1 = 1.
$$

而在 WebGL2 / WebGPU 硬件混合器里（Spark 与 Radix 均采用预乘 Alpha，`src = One, dst = OneMinusSrcAlpha`），实际按**由远到近（Back-to-Front）**依次覆盖：

$$
\mathbf{C}_{\text{new}} = \alpha_i \mathbf{c}_i + (1 - \alpha_i)\mathbf{C}_{\text{old}}.
$$

代数展开立即可证两种递推等价，但**该运算严格不满足交换律**（$\mathbf{C}_{1 \to 2} \neq \mathbf{C}_{2 \to 1}$）。看一个贴近第 3540 帧路面的手算：

- **近处高斯 1（黄色减速标线）**：颜色 $\mathbf{c}_1 = (0.95, 0.80, 0.15)$，片元有效不透明度 $\alpha_1 = 0.70$；
- **远处高斯 2（深色沥青基底）**：颜色 $\mathbf{c}_2 = (0.20, 0.22, 0.25)$，片元有效不透明度 $\alpha_2 = 0.80$；
- **背景 `#080b0e`**：$\mathbf{c}_{\text{bg}} = (8/255,\; 11/255,\; 14/255) \approx (0.0314, 0.0431, 0.0549)$。

**正确顺序（1 在前、2 在后）**：
先画背景与 2，得 $\mathbf{C}_{\text{after } 2} = 0.80\,\mathbf{c}_2 + 0.20\,\mathbf{c}_{\text{bg}} = (0.1663, 0.1846, 0.2110)$；再覆盖 1：

$$
\mathbf{C}_{12} = 0.70\,\mathbf{c}_1 + 0.30\,\mathbf{C}_{\text{after } 2} = (0.7149,\; 0.6154,\; 0.1683)
\;\longrightarrow\; \text{8-bit RGB } \mathbf{(182,\; 157,\; 43)}\text{（清晰明黄）}.
$$

**错误顺序（排序颠倒，2 在前、1 在后）**：
先画背景与 1，再覆盖 2：

$$
\mathbf{C}_{21} = 0.80\,\mathbf{c}_2 + 0.20 \times 0.70\,\mathbf{c}_1 + 0.20 \times 0.30\,\mathbf{c}_{\text{bg}} = (0.2949,\; 0.2906,\; 0.2243)
\;\longrightarrow\; \text{8-bit RGB } \mathbf{(75,\; 74,\; 57)}\text{（灰暗沥青）}.
$$

仅仅两片高斯的深度顺序颠倒，像素 RGB 就剧烈跳变了 **`(107, 83, 14)` 个 8-bit 灰阶**，醒目的黄色标线直接被深色沥青吞没！

### 4.3 深度键量化、基数排序与细薄结构的剔除效应

既然顺序如此生死攸关，Spark 与 Radix 各自怎样把 950,059 个高斯排成由远到近？

1. **Spark（WebGL2 + CPU WASM 异步排序）**：默认 `sortRadial = true`（按到相机中心的欧氏距离而非纯 $z$ 轴距离，减少转头时的视角跳变）。GPU 先计算距离度量，再经 `readback32` 读回 CPU 内存，交给 Web Worker 运行 `sortSplats32`，排好后再上传 `usampler2D ordering` 纹理。由于存在 GPU→CPU→GPU 的异步往返延迟，在快速旋转视角时画面会短暂沿用旧顺序，造成薄层标线或护栏闪现“透底”。
2. **Radix（WebGPU 显存内 32 位 GPU 基数排序）**：在安全上下文启用 WebGPU 时，完全消灭 CPU 回读——Compute Shader 依次完成视锥裁剪流压缩（`WgpuCompact`）与 4 趟 8-bit **GPU 基数排序（`WgpuRadixSort`，`sortBits = 32`）**。它的 32 位无符号排序键采用了一个极为优雅的 IEEE-754 位变换：

$$
\mathrm{key}(d) = \operatorname{floatBitsToUint}\bigl(\max(d, 0)\bigr) \oplus \mathrm{0xFFFFFFFF}.
$$

因为非负 IEEE-754 单精度浮点数的二进制位模式严格保持单调递增序，按位取反（异或 `0xFFFFFFFF`）就恰好把“由近到远”翻成“由远到近”，同时把 `0xFFFFFFFF` 留作被剔除高斯的哨兵！用 Python 验算两个距离：
- $d_1 = 10.0\text{ m}$：`floatBits = 0x41200000` $\xrightarrow{\oplus}$ `key = 0xBEDFFFFF`（`3,202,351,103`）；
- $d_2 = 25.0\text{ m}$：`floatBits = 0x41C80000` $\xrightarrow{\oplus}$ `key = 0xBE37FFFF`（`3,191,341,055`）。

升序基数排序自动把 `25.0 m` 排在 `10.0 m` 前面，全程保留完整 32 位单精度浮点分辨率。相比之下，如果某些轻量级 WebGL 渲染器为了省带宽把深度压缩成 16 位均匀深度桶（65,536 档覆盖 1500 m，每桶约 `2.3 cm`），紧贴沥青表面高度差不足 `1 cm` 的标线高斯与路面基底高斯会频繁落进同一个深度桶，随着微小的相机移动来回交换顺序，形成恼人的“标线闪烁”；此外，视口/尺度剔除阈值（如 `minPixelRadius`、`minContribution`——8832 在 Radix 侧特意显式清零为 `0`，[viewer.js 第 11 行](/notes/internship/code/8832-viewer.js.html#L11)）也会直接决定远处仅 1–2 像素宽的标线、路灯杆与护栏立柱是保留还是被直接丢弃。注意如果通过普通明文 HTTP 访问 8832，`navigator.gpu` 被浏览器屏蔽，Radix 会自动回退到 WebGL2 + CPU Worker 排序，此时不再享有零回读优势。

### 4.4 四条渲染栈的全维度工程对照

把前面三节拆开的依赖栈、坐标精度、投影内核、排序硬件路径与热切换开销放进同一张对照表，就能一目了然地看出“每次切换按钮时，底层到底改变了哪些变量、又保留了哪些变量”：

| 对比维度 | Spark 默认（`packed`） | Spark 高精度（`ext`） | Radix `EWA` | Radix `raygs` |
|---|---|---|---|---|
| **前端依赖栈** | Three.js `r180` + `@sparkjsdev/spark`（共享 8827） | 同左 | Three.js `r186`（`three.webgpu.js` / `three.tsl.js`）+ `@sparkjsdev/radix` | 同左 |
| **图形 API 后端** | `WebGL2`（`THREE.WebGLRenderer`） | `WebGL2` | 优先 **`WebGPU`**（非安全上下文自动回退 `WebGL2`） | 同左 |
| **NDC 深度范围** | `[-1, 1]`（`WebGLCoordinateSystem`） | `[-1, 1]` | WebGPU `[0, 1]` / 回退 WebGL2 `[-1, 1]` | 同左 |
| **GPU 内存布局** | `PackedSplats`（`16 B/splat`，约 `15.2 MB` 基体） | `ExtSplats`（`32 B/splat`，约 `30.4 MB` 基体） | `extSplats`（`32 B/splat`，`GpuArrays`） | 同左 |
| **中心数值精度（`g1_00`）** | **IEEE 754 `float16`**（ULP `0.50 m × 2.00 m`） | **IEEE 754 `float32`**（ULP `0.06 mm × 0.24 mm`） | **IEEE 754 `float32`**（ULP `0.06 mm × 0.24 mm`） | 同左 |
| **投影与光栅化核** | 屏幕空间 2D EWA 仿射近似（GLSL3） | 同左 | 屏幕空间 2D EWA（TSL 编译为 WGSL/GLSL） | **3D 解析光线求交**（无一阶雅可比畸变） |
| **32 位深度排序路径** | GPU 算距离 → `readback32` 回读 CPU → Web Worker WASM 排序 → 回传 `ordering` 纹理 | 同左 | WebGPU 显存内流压缩（`WgpuCompact`）+ 4 趟 8-bit GPU 基数排序（`WgpuRadixSort`），零 CPU 回读 | 同左 |
| **统一对齐参数** | `blurAmount = 0.3, preBlurAmount = 0, NoToneMapping, SRGB, 960×540` | 同左 | 同左，并显式置 `minPixelRadius = 0, minContribution = 0, sortBits = 32` | 同左 |
| **模式切换成本** | 勾选 `precision` 会销毁并重建 Spark `iframe`，重新克隆 58.2 MB 并重解码 | 同左 | 同 `iframe` 内热修改 `splatRenderer.method`，零重载 | 同左 |

从这张表能直接读出**哪几组对照才是严谨的控制变量实验**：
- **Spark `packed` ↔ Spark `ext`**：前端依赖、WebGL2 后端、着色器与相机完全不变，唯一变量就是中心加载布局（16 B 半精度 vs 32 B 单精度），因此这是分离大坐标数值量化问题的黄金对照。
- **Radix `EWA` ↔ Radix `raygs`**：同一 Radix bundle、同一 `extSplats` 显存数组、同一 32 位 GPU 基数排序、同一 WebGPU 后端，唯一变量是投影密度内核（二维仿射雅可比近似 vs 三维解析光线求交），因此适合专门观察大掠射角近路面标线与广角边缘的透视畸变。
- **Spark `ext` ↔ Radix `EWA`**：虽然同为 `float32` 中心与 EWA 投影，但 Three.js 版本（`r180` vs `r186`）、后端（WebGL2 vs WebGPU）、内部中间编码（Spark 的 `accumExtSplats` 默认仍为 `false`）、颜色转换和排序同步时序均不同，属于**整套渲染栈对照**，不宜把差异简单归因于单个参数。

## 5. 2026-11-28 四模式实测结果、帧间隔统计陷阱与上游诊断边界

2026-11-28（UTC+8 23:26–23:34），在已配置好的 HTTPS 安全入口（`https://xs.tail489618.ts.net:8443/radix-compare/`，Intel Arc 140T GPU，60 Hz 显示器，960×540，固定第 3540 帧与同一份 `g1_00` 压缩 PLY）完成了四模式实时画面核验。每个模式在首次稳定出图后至少预热 30 秒，再以 23–28 秒间隔顺序导出 3 份页面原生统计 JSON（共 12 份，全部姿态与内参字段逐位一致）：

| 渲染模式 | 实际运行时后端 | 3 次采样帧间隔中位数 | 3 次采样 P95 帧间隔 | 中位换算 FPS | 固定 3540 视角目视观察 |
|---|---|---:|---:|---:|---|
| Spark 默认（`packed`） | `WebGL2 · Spark` | `16.7 / 16.7 / 16.7 ms` | **`33.4 / 33.4 / 33.4 ms`** | `59.9` | 前景黄/白减速标线与路侧纹理可见明显重复与拉伸 |
| Spark 高精度（`ext`） | `WebGL2 · Spark` | `16.7 / 16.7 / 16.7 ms` | `16.8 / 16.8 / 16.8 ms` | `59.9` | 同相机下标线与路侧轮廓明显更完整，但近处仍留少量模糊 |
| Radix `EWA` | `WebGPU · Radix` | `16.7 / 16.7 / 16.7 ms` | `16.8 / 16.8 / 16.8 ms` | `59.9` | 结构与 Spark `ext` 接近，整体略亮，黑色天空区散点更多 |
| Radix `raygs` | `WebGPU · Radix` | `16.7 / 16.7 / 16.7 ms` | `16.8 / 16.8 / 16.8 ms` | `59.9` | 宏观结构与 `EWA` 接近，局部植被与边缘轮廓有细微差别 |

### 5.1 为什么 16.7 ms 与 33.4 ms 不能当成纯 GPU 渲染耗时？

请读 [viewer.js 第 12 行](/notes/internship/code/8832-viewer.js.html#L12)：

```javascript
renderer.setAnimationLoop(t => {
  if (!active) { last = 0; return; }
  renderer.render(scene, camera);
  if (last && intervals.length < 600) intervals.push(t - last);
  else if (intervals.length >= 600) { intervals.shift(); intervals.push(t - last); }
  last = t;
  ...
});
```

这里记录的 `t - last` 是浏览器 `requestAnimationFrame` 两次回调之间的时间间隔，它包含**垂直同步（VSync）等待、浏览器主线程事件调度、合成器提交与 CPU/GPU 异步排队的全部开销**：

1. **60 Hz 垂直同步钳制效应**：在 60 Hz 显示器上，VSync 周期严格为 $1000 / 60 \approx 16.67\text{ ms}$。只要单帧渲染耗时低于 16.67 ms——不管是 Radix 只花了 `2 ms` 还是 Spark 花了 `14 ms`——浏览器都会等到下一个刷新节拍才触发回调，于是四模式的帧间隔中位数全部精准钉在 **`16.7 ms`**（$1000 / 16.7 \approx 59.88\text{ FPS}$）。因此**绝不能据此宣称“四模式纯 GPU 性能相同”或推算“WebGPU 加速倍数”**！
2. **P95 = `33.4 ms` 的物理含义**：$33.4\text{ ms} = 2 \times 16.7\text{ ms}$，恰好代表在 600 帧滑动窗口内，有超过 5% 的帧错过了单个 VSync 节拍而掉了一帧（落到下一拍）。由于本次是顺序单机采样，未隔离系统后台负载与预热差异，不能把 P95 差异草率归因于 `packed` 与 `ext` 本身。要测纯 GPU Kernel 耗时，必须接入 WebGPU `TimestampQuery` 或 WebGL2 `EXT_disjoint_timer_query`。
3. **页面统计的两个实现小坑**：[compare.js 第 7、12 行](/notes/internship/code/8832-compare.js.html#L7) 只按 `spark` 和 `radix` 两个键存 `stats`，所以 `raygs` 的上报会覆盖先前 `ewa` 的统计（不能只导出一次 JSON 就当四模式全表）；切换帧号或拖相机也不会主动清空 600 帧环形缓冲。

### 5.2 分清上游模型天花板与渲染器差异

哪怕换上最完美的 WebGPU 光线求交渲染器，也绝对补不出上游训练时被掩膜挖空或位姿漂移造成的几何缺口。看下面两张来自 `g1_00` 历史训练目录（`gsplat` 全浮点 CUDA 渲染，非 8832 浏览器截图）的诊断拼图：

![历史 g1_00 留出帧 gsplat 渲染对照](/notes/internship/media/g1_00-sheet_hold.jpg)

*历史 `g1_00` 训练留出诊断图（`sheet_hold.jpg`，对应留出帧 3488、3512、3536、3560；左为原片，右为 `gsplat` CUDA 渲染，12 帧留出 PSNR `16.96 dB`、校色后 `17.64 dB`、SSIM `0.576`）。前两行右侧巨型货车被 SAM 动态掩膜剔除后留下明显悬浮伪影；注意默认对比帧 3540 不在留出名单中，且训练母版 `params.npz` 已不在原目录，无法直接原地重导出。*

![历史 g1_00 新视角偏移诊断](/notes/internship/media/g1_00-sheet_novel.jpg)

*历史 `g1_00` 新视角偏移诊断图（`sheet_novel.jpg`，侧移 $\pm 1.5\text{ m}$、升高 `0.6 m`、转向 $\pm 40^\circ$ 等）。此类新视角拉伸、孔洞与漂浮暴露的是单前摄视角覆盖不足与上游几何误差，不是换一个浏览器渲染后端就能解决的。2026-12-01 的上游只读诊断进一步确认：第 3540 帧附近（3538→3539 起）相邻帧存在 5–8 px 几何残差，固定相机拟合三维点后道路留出重投影误差中位数高达 `23.01 px`。*

因此，日常排查 3DGS 网页画质异常，应严格遵循**四步最小归因顺序**：
1. 先核对模型 SHA-256、离轴投影内参 `K` 与相机四元数（排除“看的不是同一个视角/模型”）；
2. 固定 Spark（WebGL2）不变，仅切换 `packed` ↔ `ext`（分离大坐标 FP16 量化问题）；
3. 固定 `ext`（float32）与滤波参数，对比 Spark `ext` ↔ Radix `EWA`（分离 WebGL2/WebGPU 渲染栈、颜色链路与异步排序差异）；
4. 固定 Radix（WebGPU），对比 `EWA` ↔ `raygs`（观察大掠射角近景标线与边缘畸变）；如果四者在同一位置都出现相同的路面模糊或悬浮物，则立刻回到 8826/8827 检查位姿、深度与训练监督。

### 5.3 2026-11-27 工程代码审计梳理出的五项可落地改进

除了算法与精度归因，对 `radix8832` 服务栈与上游符号链接的完整静态审阅还暴露出五项值得在后续版本优先处理的工程债务：

1. **8827 线上主站的大坐标量化隐患**：本次审计顺带查到，线上 8827 主站 `site/app.js` 创建 `SplatMesh` 时仍沿用默认 `packedSplats` 直接承载全局 ENU 坐标（距原点 1–3 km）。最优解是在 `e05_export.py` 中把每块高斯减去块原点 `ORG` 后再压缩导出，前端把块节点放在 `mesh.position.set(ORG)`——既保留 16 字节/高斯的显存红利，又彻底消除千米级坐标坍塌。
2. **Tailscale 远程访问下的硬编码局域网断链**：`site/radix-compare/index.html` 页脚返回 8827 主站的链接被写死为内网 IP `http://192.168.203.143:8827/`；通过 Tailscale HTTPS（`:8443`）访问的工程师点击会直接超时，应改为像 8833 那样基于 `location.hostname` 动态拼接 `:8827`。
3. **58.2 MB 不可变模型的 `no-cache` 策略与内存翻倍**：`serve.py` 对全站统一返回 `Cache-Control: no-cache`，导致弱网环境下每次刷新都要重新协商甚至重下大文件；若给携带 `modelHash` 查询串的 `.ply` 设置 `public, max-age=31536000, immutable`，既安全又能彻底消灭重复下载。
4. **离群飞点拉爆极端 chunk 量化步长**：`g1_00` 中存在 `6,541` 个低于 `-10 m` 的离群中心及低透明高空飞点（$Z \in [-874, +1039]\text{ m}$），把个别 256 点分块的包围盒撑到 2.5 km（10/11-bit 步长退化到 `1.1–1.8 m`）。上游 `e05_export.py` 在压缩前增加合理的空间包围盒百分位裁剪（例如过滤 $|Z| > 100\text{ m}$ 的低透明飞点），可以零成本挽回极端分块精度。
5. **文档哈希漂移与训练母版归档**：`radix-compare/README.md` 仍记录着 8832 上线当天的 8827 文件基线哈希，而 3 小时后 8827 前端已更新；同时 `work/gs/g1_00/params.npz` 已被清理，使后续无法原地无损重导出局部原点 PLY 或 SPZ。代表路段的实验归档应保留一份带输入哈希清单的 `params.npz` 母版。

### 5.4 可以亲手验证的最小 Python 练习

复制下面这段只读 Python 代码到本地运行，可以一步步复现本文第 2–4 节的全部四大核心数值推导——离轴投影误差、IEEE 754 `float16` 大坐标米级坍塌、Mip-Splatting 能量守恒衰减、Alpha 合成非交换性以及 Radix 32 位深度排序键位翻转：

```python
import math, struct
import numpy as np

# 1. 第 3540 帧离轴投影矩阵 vs 对称 PerspectiveCamera 像素错位验算
fx, fy, cx, cy = 1222.760593, 1217.529115, 969.968424, 534.145980
W, H, n, f = 1920.0, 1080.0, 0.2, 1500.0
P_gl = np.array([
    [2*fx/W, 0.0, (W - 2*cx)/W, 0.0],
    [0.0, 2*fy/H, (2*cy - H)/H, 0.0],
    [0.0, 0.0, -(f + n)/(f - n), -2*f*n/(f - n)],
    [0.0, 0.0, -1.0, 0.0],
])
P_sym = np.array([
    [(2*fy/H)/(W/H), 0.0, 0.0, 0.0],
    [0.0, 2*fy/H, 0.0, 0.0],
    [0.0, 0.0, -(f + n)/(f - n), -2*f*n/(f - n)],
    [0.0, 0.0, -1.0, 0.0],
])
pt = np.array([2.0, -1.45, -15.0, 1.0])  # 车前 15 m 近处路面标线（Three 相机系）
def to_uv(P, v):
    clip = P @ v
    ndc = clip[:3] / clip[3]
    return (ndc[0] + 1.0) * 0.5 * W, (1.0 - ndc[1]) * 0.5 * H

u1, v1 = to_uv(P_gl, pt)
u2, v2 = to_uv(P_sym, pt)
print(f"离轴=( {u1:.3f}, {v1:.3f} ) vs 对称=( {u2:.3f}, {v2:.3f} ), 1080p 错位={math.hypot(u2-u1, v2-v1):.3f} px")

# 2. 真实顶点 idx=100000 直接 float16 量化 vs 减去块原点 ORG 后再量化
p_enu = np.array([-842.03, -2918.79, 4.45])
org = np.array([-850.6454, -2841.6536, 0.0])
err_global = np.linalg.norm(p_enu.astype(np.float16).astype(np.float64) - p_enu)
p_loc = p_enu - org
err_local = np.linalg.norm(p_loc.astype(np.float16).astype(np.float64) - p_loc)
print(f"全局 ENU -> float16 L2 误差 = {err_global:.4f} m | 去原点局部 -> float16 = {err_local*1000:.2f} mm")

# 3. 两片高斯 Alpha 合成非交换性（黄标线 vs 深沥青）
c1, a1 = np.array([0.95, 0.80, 0.15]), 0.70
c2, a2 = np.array([0.20, 0.22, 0.25]), 0.80
cbg = np.array([8/255, 11/255, 14/255])
C12 = a1*c1 + (1 - a1)*(a2*c2 + (1 - a2)*cbg)
C21 = a2*c2 + (1 - a2)*(a1*c1 + (1 - a1)*cbg)
print("正确顺序 8-bit RGB:", np.round(C12*255, 1), "| 颠倒顺序:", np.round(C21*255, 1))

# 4. Radix 32 位深度排序键位翻转（远 -> 近自动变为升序）
for d in (10.0, 25.0):
    bits = struct.unpack("<I", struct.pack("<f", d))[0]
    print(f"d={d:4.1f} m -> floatBits=0x{bits:08X} -> sortKey=0x{bits ^ 0xFFFFFFFF:08X}")
```

## 源码课：从公式回到真实文件

下面是可离线阅读的带行号代码快照，采集于 2026-11-09。整套比较器核心逻辑高度浓缩在 3 个文件中，非常适合逐行对照上面的数学推导阅读。

| 文件 | 原路径 / 快照 | 长度 | 核心关注点 |
|---|---|---|---|
| [viewer.js](/notes/internship/code/8832-viewer.js.html) | `/home/yjl/crack/radix8832/site/radix-compare/viewer.js` | 14 行 | 离轴投影矩阵、Spark/Radix 初始化、绕 X 轴 `-π/2` 旋转、600 帧中位/P95 统计 |
| [compare.js](/notes/internship/code/8832-compare.js.html) | `/home/yjl/crack/radix8832/site/radix-compare/compare.js` | 22 行 | 流式下载单份模型、双 `iframe` 懒挂载、姿态广播、高精度重建与 JSON 导出 |
| [config.json](/notes/internship/code/8832-config.json.html) | `/home/yjl/crack/radix8832/site/radix-compare/config.json` | 1 行 | 1920×1080 标定内参 `K`、33 个节点位姿（3528–3560）、高斯总数与模型哈希 |

### 关键片段一：完整离轴投影矩阵与 WebGL/WebGPU 深度约定切换

直接用标定内参 `(fx, fy, cx, cy)` 构造非对称视锥，并把渲染器自身的 `coordinateSystem` 透传给 `makePerspective`，确保 WebGL `[-1, 1]` 与 WebGPU `[0, 1]` 各自匹配正确深度映射。

原文件定位：[viewer.js 第 10 行](/notes/internship/code/8832-viewer.js.html#L10)。以下为真实节选：

```javascript
camera.coordinateSystem=renderer.coordinateSystem??THREE.WebGLCoordinateSystem;camera.fov=2*Math.atan(h/(2*fy))*180/Math.PI;camera.aspect=w/h;camera.projectionMatrix.makePerspective(-cx*n/fx,(w-cx)*n/fx,cy*n/fy,-(h-cy)*n/fy,n,camera.far,renderer.coordinateSystem??THREE.WebGLCoordinateSystem);camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
```

### 关键片段二：Spark 与 Radix 双路径解码与 ENU→Three.js 旋转

注意 Spark 通过 URL 参数 `?precision=ext` 控制 `extSplats` 开关，而 Radix 固定使用 `layout:'extSplats'` 和 `sortBits:32`，两边统一采用 `blurAmount:.3, preBlurAmount:0` 与绕 X 轴 `-Math.PI/2` 旋转。

原文件定位：[viewer.js 第 11 行](/notes/internship/code/8832-viewer.js.html#L11)。以下为真实节选：

```javascript
report('解码同一份高斯模型');if(isSpark){splatRenderer=new lib.SparkRenderer({renderer,preBlurAmount:0,blurAmount:.3});scene.add(splatRenderer);const mesh=new lib.SplatMesh({fileBytes:new Uint8Array(bytes),fileName:'scene.compressed.ply',extSplats:new URLSearchParams(location.search).get('precision')==='ext'});await mesh.initialized;mesh.rotation.x=-Math.PI/2;scene.add(mesh);count=config.count;}else{const data=await lib.loadSplats(new Uint8Array(bytes),{name:'scene.compressed.ply',layout:'extSplats'});const arrays=lib.GpuArrays.fromData(renderer,data);const matrixWorld=new THREE.Matrix4().makeRotationX(-Math.PI/2);const collection=new lib.SplatCollection([lib.SplatCollection.arrays(arrays,{matrixWorld})]);splatRenderer=new lib.SplatRenderer({renderer,collection,method,sortBits:32,objectParams:{blurAmount:.3,preBlurAmount:0,minPixelRadius:0,minContribution:0}});scene.add(splatRenderer);count=collection.count;}
```

### 关键片段三：跨 `iframe` 姿态同步、精度切换重建与对照记录导出

第一句来自 [viewer.js 第 4 行](/notes/internship/code/8832-viewer.js.html#L4)（同步位置、四元数与 Radix `method`，切换方法时重置 `intervals`）；后两句来自 [compare.js 第 14、21 行](/notes/internship/code/8832-compare.js.html#L14)（切换 Spark 精度时销毁重建 `iframe`，导出 JSON 时显式写明统计口径为帧间隔而非 GPU 耗时）。

```javascript
function apply(){if(!camera||!state)return;camera.position.fromArray(state.pose.p);camera.quaternion.fromArray(state.pose.q);camera.updateMatrixWorld(true);active=state.active;if(method!==state.method){method=state.method;intervals=[];last=0}if(splatRenderer&&!isSpark)splatRenderer.method=method;}
```

```javascript
$('#precision').onchange=()=>{frames.spark?.remove();delete frames.spark;delete stats.spark;select('spark')};
$('#export').onclick=()=>{const record={date:new Date().toISOString(),sparkPrecision:$('#precision').checked?'ext':'packed',mode,frame:node?.[0],model:config?.model,modelHash:config?.modelHash,pose:{p:camera.position.toArray(),q:camera.quaternion.toArray()},K:config?.K,resolution:[960,540],stats,notes:'Frame intervals, not GPU timing. Modes tested sequentially; loading includes transfer and warm caches.'};const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(record,null,2)],{type:'application/json'}));a.download='radix-comparison.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)};
```

[返回专栏总览](/notes/internship-00-overview/) · [下载可编辑图解](/notes/internship/editable-diagrams.zip)

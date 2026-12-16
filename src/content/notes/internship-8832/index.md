---
title: "8832：Gaussian Lab 浏览器端 3DGS 四模式受控渲染、离轴投影与 FP16 精度断崖全流程"
date: 2026-11-09
updated: 2026-12-16
summary: "固定同一份 g1_00 压缩高斯模型（950,059 高斯，58.22 MB，SH3）与第 3540 帧离轴标定相机，通过双同源 iframe Import Map 隔离 Three.js r180 与 r186，横向对照 Spark packed(f16) / Spark ext(f32) / Radix EWA / Radix RayGS 四条浏览器渲染路径，完整推导并实证 IEEE-754 float16 大坐标 2.00 m 量化断崖与 WebGPU 32 位基数排序。"
tags: ["实习", "高斯渲染", "数值精度", "WebGPU", "3DGS"]
series: "internship"
order: 14
shortTitle: "8832：Gaussian Lab"
---

> **在线作品集展示页与实机 Demo 视频**：想先看 57 秒真实硬件 WebGPU 实机交互演示（原片基准对照、一键切换 FP16→FP32 精度恢复、WebGPU Radix `EWA` / `RayGS` 零重载热切换、跨 iframe 自由漫游同步与 33 节点弯道巡检），请直接访问 [**8832 Gaussian Lab 作品集展示页 →**](/notes/demo/8832-gaussian-lab/)。
>
> **报告范围**：按工程隔离架构、图形学数学推导与实盘实验核验顺序，完整拆解 **端口 8832（`radix8832.service`，Gaussian Lab）** 如何在严格统一上游模型字节、标定内参、外参四元数、低通滤波与输出色彩空间的条件下，系统剥离“上游 3DGS 训练上限”与“浏览器解码/投影/排序精度损失”，最终量化锁定大坐标 IEEE-754 `float16` 的 **`2.00 m` 量化断崖**并定位线上 8827 主站同源隐患。  
> **核查基准**：服务器 `xs` 上的真实生产源码（`/home/yjl/crack/radix8832` 及只读软链挂载的 `/home/yjl/crack/city8827`）、全量二进制 PLY 解码统计与安全上下文四模式实拍产物。

---

## 序

在车载单目前视 3DGS 项目（端口 8827）上线后，我们在浏览器里看到一个非常棘手的现象：**近处沥青路面发糊、黄色横向减速标线呈每隔一两米一道的条带状撕裂，观感比离线 `gsplat` CUDA 渲染的留出验证图差了一大截。**

遇到画面发糊，工程上最容易陷入的误区是盲目调训练超参——加步数、加高斯上限、换深度模型。端口 8832（Gaussian Lab）的出发点则是先把归因拆干净：**究竟是“磁盘上的高斯模型本身没训好”，还是“浏览器在解码、投影、滤波或排序环节把原本保留的毫米级细节毁掉了”？**

为此，我们搭建了一套完全不碰训练、仅用只读符号链接零拷贝挂载同一份 `58.22 MB` 字节流的受控对照实验室。结果既有痛快的突破，也有诚实的工程边界：

- **痛快的突破**：仅在同一个 WebGL2 渲染器（Spark）里把中心编码从默认 `packed (float16)` 切到 `ext (float32)`，前景减速带条纹撕裂瞬间消失——源码与 IEEE-754 数学一锤定音地证实，**磁盘压缩 PLY 本身完好保留了 `2.39–3.56 mm` 坐标精度，毁掉画面的是千米级全局 ENU 坐标直接塞进 `float16` 触发的 `0.50 m × 2.00 m` 量化断崖**；同时在 WebGPU 下验证了 **Radix `RayGS` 精确三维光线求交 + 32 位显存内基数排序**在 60 FPS 下对大掠射角标线边缘的锐度优势。
- **诚实的边界**：即便切到 `float32` + WebGPU `RayGS` 的最佳浏览器栈，单前视长直走廊 3DGS 依然受限于上游模型天花板（`g1_00` 离线留出校色 PSNR `17.64 dB`、动态货车掩膜空洞与单前视极点视差退化）。8832 的核心价值，是用可复现的控制变量证据，把**浏览器端数值精度债务**与**上游单目重建天花板**彻底解耦。

---

## 第 0 章：端口 8832 全貌、零拷贝上下游契约与控制变量总表

### 0.1 六阶段端到端系统架构

端口 8832 在全平台路面工程体系中定位为**只读渲染与精度归因实验室**：自身不运行抽帧、分割、估深、BA 或 3DGS 训练，也不经 HTTP 调用 8827/8826，而是以 Linux 符号链接零拷贝挂载上游产物，并在浏览器内死锁全部渲染变量。

![端口 8832 Gaussian Lab 四模式 3DGS 受控渲染与精度诊断六阶段架构图](/notes/internship/8832-gaussian-lab/fig01_8832_pipeline_overview.jpg)

三套上游资产与 8832 在线服务/前端沙箱的完整契约关系如下：

| 阶段 | 源码 / 产物路径 | 核心输入与契约 | 关键输出 / 指标 |
| :--- | :--- | :--- | :--- |
| **1. 上游只读挂载** | `site/{scene/g1_00, vendor, nodes_keep_vehicles_seg1}` | 3 条只读 Symlink 指向 8827 与外部数据盘 `/vdata` | `950,059` 高斯（`58.22 MB`，SH3）、Three `r180`+Spark、33 张 1080p 原片 |
| **2. 安全上下文服务** | `radix8832.service` + `serve.py` | Python 3.12 标准库 `0.0.0.0:8832` + HTTPS `:8443` 反向代理 | 常驻内存 `26.4 MB`；`/` → `302 /radix-compare/`；解锁 `navigator.gpu` |
| **3. 双 `iframe` 隔离** | `index.html` + [compare.js](/notes/internship/code/8832-compare.js.html#L1) + `spark.html` / `radix.html` | 单次流式下载 `58.22 MB` → 唯一 `ArrayBuffer` | Import Map 隔离 Three `r180` vs `r186`；`postMessage` 共享 6-DoF 位姿 |
| **4. 离轴投影与 ENU** | [config.json](/notes/internship/code/8832-config.json.html#L1) + [viewer.js](/notes/internship/code/8832-viewer.js.html#L7) | 1080p 针孔内参 `K` + 33 弯道节点 + `Rx(-90°)` | 消除 `11.6–14.4 px` 对称投影偏心错位；自动适配 WebGL `[-1,1]` / WebGPU `[0,1]` |
| **5. 四模式渲染与排序** | `spark.module.js` / `radix.module.js` | `blur=0.3, preBlur=0, NoToneMapping, 960×540` | Spark `packed(f16)` / `ext(f32)` vs Radix `EWA` / `RayGS` |
| **6. 量化归因与审计** | 四模式截屏 + 原生统计 JSON + 二进制解码审计 | 全量 `950,059` 高斯中心差 + 实机 P95 帧间隔 | 锁定 `2.00 m → 0.244 mm` ULP 断崖；暴露 8827 主站 `float16` 隐患 |

### 0.2 精选 33 帧弯道与第 3540 帧节点契约

`g1_00` 完整核心帧为 `3484–3572`（89 帧），但 `3514–3527` 处轨迹存在航向从 `163°` 骤跳至 `295°–315°` 再回落的异常折返段；8832 精选平顺南向弯道 **`3528–3560`**（33 帧，里程 `111.26 m → 201.80 m`，跨度 `90.54 m`，三维弦长 `91.03 m`，中位帧距 `2.92 m`），默认定位在第 **`3540`** 帧。每个节点沿用上游 `p01_nodes.py` 的 12 列契约：

| 列索引 | 字段名 | 第 3540 帧真实值 | 物理含义与坐标系边界 |
| :---: | :--- | :--- | :--- |
| `0` | `f` | `3540` | 逻辑业务帧号（路段 `seg = 1`，去程第 2 段） |
| `1` | `seg` | `1` | 所属路段编号（`g1_00` 核心帧 `3484–3572`，训练候选 `3484–3582`） |
| `2..4` | `x, y, z` | `-852.399, 1.450, 2835.983` | Three.js 查看器坐标 $(E, U, -N)$，对应全局 ENU `(-852.399, -2835.983, 1.450)` m |
| `5..8` | `qx, qy, qz, qw` | `0.00174, 0.99524, -0.04606, -0.08584` | Three.js 相机朝向单位四元数（全 33 帧模长误差 `< 6e-6`） |
| `9` | `s` | `146.15` | 段内累计里程（m） |
| `10` | `src` | `3` | 位姿来源：33 帧含 `src=1` 原始 BA 27 帧、`src=2` 插值 1 帧、`src=3` 光流精修 5 帧（`3539–3543`） |
| `11` | `heading` | `170.11` | 相机光轴方位角（自北顺时针，度）；33 帧从 `162.29°` 平顺转至 `182.96°` |

> **上游版本断层提醒**：`g1_00` 压缩模型是在 `src=1` 原始 BA 位姿下训满 `10,000` 步导出的（当时 `meta.json` 记录帧 `3540` 航向为 `168.89°`）；后续 `run_refix3.sh` 把 `3539–3543` 精修至 `src=3`（航向更新为 `170.11°`，姿态旋转差 `1.226°`），但未重跑 `e04_train.py`。四条浏览器路径读的是同一个 `config.json` 姿态，渲染器横向对比完全公平，只是不可把这 `1.226°` 的历史重投影差算在浏览器头上。

---

## 第 1 章：安全上下文服务栈与双 `iframe` 同源隔离架构

### 1.1 为什么必须用 HTTPS `:8443` 或 `localhost`？

浏览器强制规定 `navigator.gpu`（WebGPU）仅在 **Secure Context**（`https://` 或本机回环 `localhost` / `127.0.0.1`）下暴露；明文内网 HTTP 访问会被浏览器静默降级为 WebGL2。服务器 `xs` 用最轻量的组合解决这一问题：
- 用户级 systemd 服务 `radix8832.service` 以系统 Python 3.12 运行 20 行 `serve.py`（监听 `0.0.0.0:8832`，补齐 `.js`/`.mjs`/`.ply` MIME，禁目录列表返回 404，`/` 302 跳转 `/radix-compare/`），常驻内存仅 **`26.4 MB`**；
- 外层通过授权内网 HTTPS 反向代理（`:8443 → 127.0.0.1:8832`）完成 TLS 终结，同时支持工作站 SSH 本地端口转发至 `http://localhost:8832/radix-compare/`。

### 1.2 双同源 `iframe` Import Map 隔离与单活渲染循环

Spark 依赖线上 Three.js **`r180`**（WebGL2），而 Radix 0.0.1 依赖 Three.js **`r186`**（`three.webgpu.js` + `three.tsl.js`），两者无法装进同一个 ES Module 模块图。前端采用“**宿主壳 + 双同源 `iframe`**”隔离：

1. **单次流式下载共享字节（[compare.js 第 22 行](/notes/internship/code/8832-compare.js.html#L22)）**：宿主用 `ReadableStream` 将 `58.22 MB` 的 `scene.compressed.ply` 一次读入唯一 `ArrayBuffer`（`bytes`），通过同源 `postMessage({type:'init', config, bytes}, location.origin)` 分发给子页，确保两引擎解码的是逐字节同一份数据。
2. **双 Import Map 共用 14 行 [viewer.js](/notes/internship/code/8832-viewer.js.html#L1)**：`spark.html` 与 `radix.html` 各自声明对应 Three.js 与渲染库映射，却共用同一套相机矩阵与帧间隔统计代码，仅凭 `location.pathname.endsWith('/spark.html')` 分流初始化。
3. **单活绘制与热切换策略（[compare.js 第 8–14 行](/notes/internship/code/8832-compare.js.html#L8)、[viewer.js 第 12 行](/notes/internship/code/8832-viewer.js.html#L12)）**：隐藏 `iframe` 在 `setAnimationLoop` 开头直接 `if(!active){last=0;return}` 停绘，避免抢占 GPU；切换 Radix `EWA` ↔ `raygs` 直接在同 `iframe` 内热改 `splatRenderer.method`（零重载）；而勾选“Spark 高精度解码”会销毁旧 Spark `iframe` 并以 `?precision=ext` 重建。

---

## 第 2 章：四大核心渲染机理总览与非对称离轴投影推导

下面这张 2×2 机理图浓缩了端口 8832 涉及的全部核心图形学与系统底层机制，后文各节将逐项给出完整公式推导与实盘验算：

![端口 8832 四大核心渲染与数值机理：离轴视锥与 ENU SH3、IEEE-754 FP16 量化断崖、掠射角 EWA vs 3D RayGS、WebGL2 WASM 排序 vs WebGPU 32 位基数排序](/notes/internship/8832-gaussian-lab/fig02_8832_core_mechanisms.jpg)

### 2.1 从真实针孔内参构造离轴透视投影矩阵

真实前摄 1080p 去畸变针孔内参（[config.json](/notes/internship/code/8832-config.json.html#L1)）为：

$$f_x = 1222.760593\text{ px}, \quad f_y = 1217.529115\text{ px}, \qquad c_x = 969.968424\text{ px}, \quad c_y = 534.145980\text{ px}$$

主点相对图像中心 $(960, 540)$ 存在 **`(+9.968, -5.854) px`** 偏心，且 $f_x / f_y = 1.004297 \neq 1$。[viewer.js 第 10 行](/notes/internship/code/8832-viewer.js.html#L10) 将图像四边反投到近平面 $n = 0.2\text{ m}$（远平面 $f = 1500\text{ m}$）：

$$l = -\frac{c_x n}{f_x} = -0.158652\text{ m}, \quad r = \frac{(W-c_x)n}{f_x} = +0.155391\text{ m}, \quad t = \frac{c_y n}{f_y} = +0.087743\text{ m}, \quad b = -\frac{(H-c_y)n}{f_y} = -0.089666\text{ m}$$

代入一般非对称视锥投影矩阵并消去前两行中的 $n$，得 **WebGL2（NDC $z \in [-1,1]$）投影矩阵** $\mathbf{P}_{\text{gl}}$ 与 **WebGPU（NDC $z \in [0,1]$）深度行**：

$$\mathbf{P}_{\text{gl}} = \begin{bmatrix} \dfrac{2f_x}{W} & 0 & \dfrac{W-2c_x}{W} & 0 \\[6pt] 0 & \dfrac{2f_y}{H} & \dfrac{2c_y-H}{H} & 0 \\[6pt] 0 & 0 & -\dfrac{f+n}{f-n} & -\dfrac{2fn}{f-n} \\[6pt] 0 & 0 & -1 & 0 \end{bmatrix} = \begin{bmatrix} 1.273709 & 0 & -0.010384 & 0 \\ 0 & 2.254684 & -0.010841 & 0 \\ 0 & 0 & -1.00026670 & -0.400053 \\ 0 & 0 & -1 & 0 \end{bmatrix}$$

WebGPU 路径下第三行自动切换为 $P_{22,\text{gpu}} = -\frac{f}{f-n} = -1.00013335$、$P_{23,\text{gpu}} = -\frac{fn}{f-n} = -0.200027$。

**若偷懒改用标准对称 `PerspectiveCamera(47.837, 16/9)` 会错位多少？** 在车前 `15 m` 处手算三个测试点可见，忽略主点偏心与 $0.43\%$ 焦距非等比会直接引发 **`11.6–14.4 px`**（960×540 视口内 `5.8–7.2 px`）的系统性错位——一条 10 px 宽的车道线会整体偏掉半个到一个身位：

| 车前 15 m 测试点（Three 相机系，m） | 精确离轴投影 $(u, v)$ | 对称 FOV 投影 $(u, v)$ | 1080p 欧氏错位 | 960×540 错位 |
| :--- | :--- | :--- | ---: | ---: |
| 光轴中心 `(0, 0, -15.0)` | `(969.97, 534.15)` | `(960.00, 540.00)` | **11.56 px** | **5.78 px** |
| 近处标线 `(2.0, -1.45, -15.0)` | `(1133.00, 651.84)` | `(1122.34, 657.69)` | **12.17 px** | **6.08 px** |
| 右侧车道边 `(9.0, -1.45, -15.0)` | `(1703.63, 651.84)` | `(1690.52, 657.69)` | **14.36 px** | **7.18 px** |

### 2.2 ENU 原样导出与 3 阶球谐朝向守恒

磁盘上的 `scene.compressed.ply` 保留全局 **ENU**（东-北-上）原样坐标，由 [viewer.js 第 11 行](/notes/internship/code/8832-viewer.js.html#L11) 对整个高斯对象施加绕 $X$ 轴旋转 $-\pi/2$（映射为 Three.js 右手系 $(E, U, -N)$）。这样渲染器自动将视线逆变换回物体局部 ENU 系求值 45 维 3 阶球谐（`f_rest_0..44`），**彻底规避离线旋转坐标所需的 Wigner-D 矩阵变换**。将第 `3540` 帧四元数 `q = [0.00174, 0.99524, -0.04606, -0.08584]` 逆算回 ENU，得方位角 **`170.11°`**、俯仰角 **`+5.24°`**，与 `config.json` 与 `cam.json`（`+5.25°`）严丝合缝。

---

## 第 3 章：IEEE-754 `float16` 大坐标 2.00 米量化断崖（数学与全量实测闭合）

### 3.1 第一层（磁盘）：SuperSplat 分块压缩其实是毫米级精度

逐字节解剖 `g1_00/scene.compressed.ply`：

$$1{,}749\text{ B（Header）} + 3{,}712 \times 72\text{ B（chunk）} + 950{,}059 \times 16\text{ B（vertex）} + 950{,}059 \times 45\text{ B（SH3）} = \mathbf{58{,}222{,}612\text{ B}}$$

每 `256` 个高斯共享一个 `float32` 局部包围盒 $[x_{\min}^{(c)}, x_{\max}^{(c)}]$，局部坐标按 `11 / 10 / 11` 位压入单个 `uint32`：
$$x = x_{\min}^{(c)} + \frac{(p \gg 21)\,\&\,\mathrm{0x7FF}}{2047}\bigl(x_{\max}^{(c)} - x_{\min}^{(c)}\bigr), \quad y = y_{\min}^{(c)} + \frac{(p \gg 11)\,\&\,\mathrm{0x3FF}}{1023}\bigl(y_{\max}^{(c)} - y_{\min}^{(c)}\bigr), \quad z = z_{\min}^{(c)} + \frac{p\,\&\,\mathrm{0x7FF}}{2047}\bigl(z_{\max}^{(c)} - z_{\min}^{(c)}\bigr)$$

全量 `3,712` 个 chunk 实测跨度中位数仅 `4.89 m × 3.64 m × 2.44 m`，磁盘量化步长仅 **`2.39 mm (E) × 3.56 mm (N) × 1.19 mm (U)`**，远精细于路面高斯自身物理尺度中位数（`4.57 cm × 2.02 cm × 3.00 cm`）。

### 3.2 第二层（GPU 显存）：Spark `packedSplats` 的 `toHalf()` 致命一刀

上游 `e04_train.py:L134` 导出时把块局部原点 `ORG = [-850.65, -2841.65, 0.0]` 加回了全局 ENU，使 `g1_00` 整体坐落在 **`E ≈ -844.05 m, N ≈ -2866.27 m`**。审阅 `spark.module.js` 源码，默认模式（`extSplats = false`）为把每个高斯塞进 `16 B`，直接调用 `toHalf(x), toHalf(y), toHalf(z)` 强转 **IEEE-754 `float16`（仅 $p=10$ 位尾数）**：

$$\operatorname{ULP}_{16}(x) = 2^{\lfloor \log_2 |x| \rfloor - 10}, \qquad \operatorname{ULP}_{32}(x) = 2^{\lfloor \log_2 |x| \rfloor - 23}$$

| 坐标数值 $x$（m） | 二进制指数 $e$ | `float16` 步长 $\operatorname{ULP}_{16}$ | `float16` 最大舍入误差 | `float32` 步长 $\operatorname{ULP}_{32}$ | 精度倍数 |
| ---: | :---: | ---: | ---: | ---: | :---: |
| `3.20`（去原点局部） | `1` | `1.95 mm` | `0.98 mm` | `0.0002 mm` | `8,192×` |
| `-844.05`（`g1_00` 东向中位） | `9` | **`0.50 m`**（50 cm） | **`25.0 cm`** | `0.0610 mm` | `8,192×` |
| `-2866.27`（`g1_00` 北向中位） | `11` | **`2.00 m`**（200 cm） | **`100.0 cm`** | **`0.2441 mm`** | **`8,192×`** |

### 3.3 单点手算与全量 950,059 高斯实测严丝合缝

- **真实顶点 `#100,000` 手算**：磁盘解码坐标 `(-842.03, -2918.79, 4.45) m`（物理半径 `4.0 × 1.2 × 1.7 cm`），直接强转 `float16` 后北向被粗暴吸附到偶数 `-2918.0`，单点三维欧氏位移高达 **`790.6 mm`**（自身尺寸的近 20 倍）！全部贴路高斯瞬间坍缩到 `0.50 m × 2.00 m` 网格线上，把减速带撕成 2 米周期条纹。
- **全量 950,059 高斯真机解码对照**：理论二维均匀量化 L2 误差中位/P95/最大界为 **`0.521 / 0.960 / 1.118 m`**，全量 Spark `packed` vs `ext` 实测为 **`0.5188 / 0.9602 / 1.1195 m`**；而 Radix `ext` vs Spark `ext` 中位差 **`0.000 m`**、P95 **`0.0007 mm`**！

![g1_00 轨迹几何、IEEE-754 float16 2.00 m 量化断崖与上游 10,000 步训练收敛三联图](/notes/internship/8832-gaussian-lab/g1_00_geometry_and_precision.png)

---

## 第 4 章：EWA 低通滤波、`RayGS` 光线求交、Alpha 非交换性与 32 位排序

### 4.1 能量守恒 EWA 低通滤波 vs `RayGS` 精确三维光线求交

1. **EWA（Spark 与 Radix `ewa`）**：一阶透视雅可比线性化 $\mathbf{\Sigma}_{2D} = \mathbf{J}\mathbf{\Sigma}_{3D,\text{view}}\mathbf{J}^\top$ 叠加 `blurAmount = 0.3` $\text{px}^2$，并以行列式比开方保持积分能量守恒：
   $$\alpha' = \alpha \sqrt{\frac{\det(\mathbf{\Sigma}_{2D})}{\det(\mathbf{\Sigma}_{2D} + 0.3\,\mathbf{I})}}$$
   代入 `g1_00` 中位路面高斯实算：`15 m` 处衰减系数 `0.7971`（保锐度），`45 m` 处降至 `0.3302`（抑闪烁）。但在大掠射角近处路面，一阶雅可比 $\mathbf{J}$ 会拉长投影椭圆。
2. **Radix `RayGS`**：在视空间构造正交于高斯椭球的倾斜 3D 切平面，片元阶段解析求取每条光线穿过三维椭球的最小马氏距离平方：
   $$D(\mathbf{z}) = \frac{1}{\frac{1}{c^2} + \frac{1}{\|\mathbf{z}\|^2}} = \frac{\|\mathbf{z}\|^2\,c^2}{c^2 + \|\mathbf{z}\|^2}$$
   消除近景大掠射角拉伸畸变，并跳过包围相机内部的高斯（$c^2 > \sigma_{\max}^2 \cdot 1.0001$），避免了街道内部漫游时 `3dgut`/`htgs` 退化为全屏 Quad 的 4–25× Overdraw 坍塌。

### 4.2 Alpha 合成非交换性与 32 位 GPU 基数排序

预乘 Alpha 混合 $\mathbf{C}_{\text{new}} = \alpha_i \mathbf{c}_i + (1-\alpha_i)\mathbf{C}_{\text{old}}$ 严格非交换：以第 3540 帧黄色标线（$\alpha_1=0.70$）覆于深灰沥青（$\alpha_2=0.80$）前为例，正确顺序输出明黄 RGB **`(182, 157, 43)`**，一旦排序颠倒立刻跳变 `(107, 83, 14)` 灰阶沦为灰暗 **`(75, 74, 57)`**。

Spark（WebGL2）通过 `readback32` 将距离键读回 CPU 交给 WASM Worker 排序后再回传纹理，快速转头存在异步延迟；而 **Radix（WebGPU）** 通过 Compute Shader 流压缩（`WgpuCompact`）+ 4 趟 8-bit 显存内基数排序（`WgpuRadixSort`）彻底消灭 CPU 回读，排序键仅需一条 IEEE-754 位取反变换：

$$\mathrm{key}(d) = \operatorname{floatBitsToUint}\bigl(\max(d, 0)\bigr) \oplus \mathrm{0xFFFFFFFF}$$

### 4.3 四条渲染栈全维度工程对照

| 对比维度 | Spark 默认 (`packed`) | Spark 高精度 (`ext`) | Radix `EWA` | Radix `RayGS` |
| :--- | :--- | :--- | :--- | :--- |
| **前端依赖与后端** | Three `r180` · `WebGL2` | Three `r180` · `WebGL2` | Three `r186` · **`WebGPU`** | Three `r186` · **`WebGPU`** |
| **NDC 深度范围** | `[-1, 1]` | `[-1, 1]` | `[0, 1]`（回退 GL2 时 `[-1,1]`） | `[0, 1]` |
| **显存布局与中心精度** | `16 B` · **`float16`**（`2.00 m`） | `32 B` · **`float32`**（`0.244 mm`） | `32 B` · **`float32`**（`0.244 mm`） | `32 B` · **`float32`**（`0.244 mm`） |
| **光栅化内核** | 2D EWA 仿射近似（GLSL3） | 2D EWA（GLSL3） | 2D EWA（TSL → WGSL） | **3D 解析光线-椭球求交** |
| **32 位深度排序路径** | `readback32` → CPU WASM | 同左 | **VRAM 内 `WgpuCompact` + `WgpuRadixSort`** | 同左（零 CPU 回读） |
| **模式切换成本** | 重建 `iframe` 重克隆 58.2 MB | 同左 | **同 `iframe` 热切换，零重载** | 同左 |

---

## 第 5 章：四模式浏览器实拍对照、帧间隔边界与上游画质天花板

### 5.1 安全上下文四模式实拍对比与局部放大（第 3540 帧，`960×540`）

在 HTTPS `:8443` 安全上下文（Intel Arc GPU，60 Hz 显示器）实机核验四条渲染路径并放大前景黄色横向减速带与白色鱼骨标线：
- **Spark `packed (f16)`**：路面减速带被 `2.00 m` ULP 撕成阶梯状模糊块，帧间隔 P95 跌至 **`33.4 ms`**；
- **Spark `ext (f32)`**：同一 WebGL2 引擎仅切换 `float32` 中心，标线立刻恢复连贯清晰，P95 稳在 **`16.8 ms`**；
- **Radix `EWA` / `RayGS`（WebGPU）**：双模式稳跑 **`16.8 ms`（60 FPS）**，其中 **`RayGS`** 在前景大掠射角减速带边缘收敛最锐利。

![端口 8832 HTTPS :8443 同机位四模式实拍对照与前景标线局部放大](/notes/internship/8832-gaussian-lab/11_8832_four_modes_render.png)

> **VSync 帧间隔统计陷阱**：[viewer.js 第 12 行](/notes/internship/code/8832-viewer.js.html#L12) 记录的是浏览器 `requestAnimationFrame` 间隔 `t - last`，在 60 Hz 屏上受 `16.67 ms` VSync 周期钳制——单帧 GPU 耗时只要 `< 16.67 ms`，中位数便全部钉死在 `16.7 ms`，而 `33.4 ms` 表示有 >5% 帧掉了一拍 VSync。因此该数值反映浏览器交互流畅度，**不等同于纯 GPU Kernel 耗时**。

### 5.2 剥离原片车辆差异与上游 `g1_00` 画质边界

8832 原片参考来自保留车辆分支（远端弯道可见两辆行驶轿车），而 `g1_00` 训练与 8827 默认原片均经 `SAM 3` 掩膜去车；同时上游离线 `gsplat` CUDA 留出验证图（`sheet_hold.jpg`，校色 PSNR `17.64 dB` / SSIM `0.576`）与离轴新视角图（`sheet_novel.jpg`）明确展示了单前视极点视差不足与大货车遮挡浮云的天花板——这些属于上游重建问题，并非浏览器渲染器造成。

| 8832 实载：保留车辆原片 (`003540`, 964 KB) | 8827 去车修复原片对照 (`003540`, 618 KB) |
| :---: | :---: |
| ![帧 3540 保留车辆原片](/notes/internship/8832-gaussian-lab/003540_keep_vehicles.jpg) | ![帧 3540 8827 去车修复版](/notes/internship/8832-gaussian-lab/003540_inpainted_8827.jpg) |

| 上游 `g1_00` 留出帧 `gsplat` CUDA 对照 (`sheet_hold.jpg`) | 上游 `g1_00` 离轴新视角外推诊断 (`sheet_novel.jpg`) |
| :---: | :---: |
| ![上游 g1_00 留出帧 CUDA 对照](/notes/internship/8832-gaussian-lab/g1_00_sheet_hold.jpg) | ![上游 g1_00 离轴新视角外推](/notes/internship/8832-gaussian-lab/g1_00_sheet_novel.jpg) |

---

## 第 6 章：实盘代码审计定位的 6 项工程债务与演进路线

1. **8827 主站线上 3DGS 仍处于 `float16` 精度坍塌状态（高优先级可秒修）**：`city8827/site/app.js:L479` 仍用默认 `packedSplats` 加载全局 ENU PLY。**治本方案**是在 `e05_export.py` 导出局部块原点坐标 + 前端 JS 用 `float64` 计算浮动原点偏移 `mesh.position`（兼得低显存与亚毫米精度），短期可先开 `extSplats: true` 止血。
2. **`g1_00` 极少数高空/地下飞点撑爆 chunk 压缩盒**：`Z ∈ [-874, +1039] m`、不透明度 `0.0118` 的离群飞点把个别 chunk 跨度撑至 `2.5 km`（步长恶化至 `1.1–1.8 m`），导出前加高程裁剪即可根除。
3. **文档哈希漂移与母版已清理**：`radix-compare/README.md` 记录的 8827 `app.js`/`index.html` SHA-256 在部署 3 小时后因预加载上线已变更；且 `work/gs/g1_00/params.npz` 已清理，无法无训练原地重导出。
4. **页脚硬编码内网跳转链接**：`site/radix-compare/index.html:L11` 硬编码了局域网地址指向 8827，远程安全接入用户点击超时，应改为按 `location.hostname` 动态拼接。
5. **`no-cache` 与 175 MB 结构化克隆开销**：`serve.py:L18` 对 58.22 MB 不可变 PLY 强设 `no-cache`，且跨双 `iframe` 克隆造成约 175 MB JS 内存峰值；建议改挂 `?v=<modelHash>` + `immutable` 强缓存，并切换局部原点 **`SPZ v4`（24-bit 均匀 `0.244 mm`，SH1）** 或 **`Streamed SOG v3`** 将单块从 `58.2 MB` 压至 `4.5–14 MB`。
6. **面向下一代单目长走廊 3DGS 的演进方向**：将 8832 验证通过的 **WebGPU Radix `RayGS` + 局部原点流式 LOD** 作为渲染底座，上游训练端同步破除 `z=0` 平面硬覆写（改用 `RoGS-Adaptive` 轨迹软高程 + `DN-Splatter` 梯度门控相对深度 + `PGSR` 7×7 灰度 NCC + `fused_bilagrid` 曝光解耦），并对高梯度病害路面挂载局部残差纹理（`Textured Gaussians` / `BBSplat`），实现巡检真值零幻觉与自由漫游兼顾。

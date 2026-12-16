---
title: "8091：无人机航测三维重建、点图联动与跨天视觉定位全流程精讲"
date: 2026-12-12
updated: 2026-12-16
summary: "沿数据流逐阶段拆解端口 8091（UAV3D · ODM 重建工作台）完整工程链：无 Docker 守护、四卡防碰撞 GPU 调度、CUDA OpenMVS 2.4 劫持与 C++ odm_ply_views.cpp、无损 Z-up→Y-up GLB 归一、双端 Brown+BVH 点图联动、跨天反飞 177.4° 视觉重定位（0.998 px）及卫星叠加与 Cesium 3D 量测。"
tags: ["实习", "三维重建", "摄影测量", "视觉定位", "WebGL"]
series: "internship"
order: 18
shortTitle: "8091：无人机航测重建与定位"
---

<div style="margin:0 0 1.6rem;padding:1.15rem 1.3rem;border:1px solid var(--rule);border-left:4px solid var(--accent);border-radius:var(--radius);background:var(--paper-card);box-shadow:var(--lift-1);">
  <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.8rem;margin-bottom:.85rem;">
    <div>
      <strong style="font-size:1.02rem;">实机录屏演示 · 76 秒五幕完整交互（高坑水库 319 张实景）</strong>
      <p style="margin:.25rem 0 0;font-size:.88rem;color:var(--ink-soft);">涵盖三维多视图检验、3.2 ms 点图联动与 GPU 贴合、跨天反飞 177.4° 重定位与 3D 框量测、MapLibre-GL 卫星叠加及四卡防碰撞遥测。</p>
    </div>
    <a href="/notes/showcase/8091/" style="display:inline-flex;align-items:center;gap:.35rem;padding:.45rem .9rem;border-radius:3px;background:var(--accent);color:#fff;font-size:.86rem;font-weight:600;text-decoration:none;white-space:nowrap;">打开作品集展示页 →</a>
  </div>
  <video controls playsinline preload="metadata" poster="/notes/internship/8091/demo_poster.jpg" style="width:100%;display:block;border-radius:3px;background:#08131d;aspect-ratio:16/9;">
    <source src="/notes/internship/8091/demo_8091.mp4" type="video/mp4" />
  </video>
</div>

> **报告范围**：按数据流与工程执行的时间先后顺序，完整拆解服务器 `xs` 上 `/vdata/yjl/uav3d_odm`（端口 `8091`）如何以无人机航拍静态原片（`DJI M3E 5280×3956 JPEG`）与原始 GNSS 侧车文件（`MRK / OBS / NAV / BIN`）为起点，经过无 Docker 进程守护、传感器纯净度预检与不可变快照、四卡防碰撞 GPU 调度、OpenSfM 稀疏重建、`densify_gpu.py` + `odm_ply_views.cpp` 对接 CUDA OpenMVS 2.4.0 稠密化、泊松网格与多图集贴图、GLB 无损 Z-up→Y-up 归一、双端 Brown+BVH 点图联动、跨天单张新航片视觉重定位，直至浏览器端 Three.js / MapLibre-GL 卫星叠加与 Cesium / 检测框三维量测的全过程。  
> **核查基准**：服务器 `xs` 上的真实生产源码、SQLite 状态库（`state/jobs.sqlite3` 只读 21 个作业）、实测耗时/日志证据及代表性真实产物（主力贯穿样本：**高坑水库 `f7a99b15` · 319 张 M3E 原片**，辅以同源 **端口 `8090` 对比**、**尾坑水库 `2e40f554`**、**枫溪水库 `548ea05e`** 与 **11-08 跨天新航片 `0e90d92b`**）。

---

Provided by 杨嘉乐

## 序

这个项目不难，无人机重建的pipeline，ODM与WebODM都已经开源。

这个链路上的所有库，基本都是C++，库也比较老，使用CPU核，比较耗时。我的贡献在于CUDA适配，和图片定位的特征匹配的算法选型。

代码基于开源仓库 https:github.com/opendronemap/nodeodm 完成后续开发，由Gemini Neon完成代码与报告示意图绘制。

## 第 0 章：端到端全貌、六阶段架构与五套坐标系约定

### 0.1 端到端流水线总览

把大疆无人机采集的数百至近千张水库/堤防航拍照片做成可在线漫游、点图互查、跨天叠图与地理量测的三维数字底座，直接套用开源 OpenDroneMap（ODM）会立刻撞上 4 个现实障碍：

1. **共享无 Docker 宿主机上的算力隔离与冲突**：宿主机 `xs` 无 Docker、无免密 `sudo`、无 user namespace，且 4 张显卡（`2× RTX 5080 16 GB + 2× RTX 5090 32 GB`）随时有其他用户的训练/推理进程运行；原版 CPU NodeODM 串行处理极慢（实测 `16.7 s/张`），直接多卡并发又会撞崩外部算力或引发多实例 UDP `6367` 进度串台与主机 OOM；
2. **CUDA OpenMVS 2.4.0 与 ODM 3.6.2 的底层契约断层**：部署时无法拉取官方 GPU 镜像，若用宿主机 conda-forge 的 CUDA OpenMVS 2.4.0 替换容器内置的 CPU OpenMVS 2.2.0，新版默认开启的 `--tower-mode / --estimate-roi` 会改变构图行为，且导出的 `scene_dense.ply` 缺少 `property uint8 views`，导致下游 `odm_filterpoints` 直接崩溃；
3. **大坐标 Z-up 成果与浏览器精确点图联动的数值陷阱**：ODM 导出的地理 GLB 处于 UTM 局部 Z-up 系并带 `CESIUM_RTC`，直接送入 Three.js 会倒置且易受大坐标 float32 精度抖动影响；同时高阶 5 参 Brown 畸变多项式在有效视场外会“折返”，不做雅可比单调性与遮挡检验就会把背面或视野外的错误原片张冠李戴；
4. **跨天/大航向差新航片重定位与三维量测**：巡检复拍往往换了日期、光照、航高甚至反飞 `180°`，传统 SIFT 极易因水面/竹林重复纹理或大旋角失效；而外部 Cesium 平台叠加 UTM 网格时若忽略子午线收敛角 $\gamma$ 和 UTM 尺度因子 $k$，会产生可见的偏转与长度误差。

端口 `8091` 的全部工程代码正是围绕解决这 4 个问题逐步演化而成的，全流程分为 6 个阶段：

![无人机航测三维重建、点图联动与跨天定位六阶段全流程架构图（端口 8091）](/notes/internship/8091/fig01_odm_pipeline_overview.jpg)

从代码模块与持久化产物依赖来看，整条流水线的六阶段输入/输出契约如下：

| 阶段 / 分支 | 核心入口模块 | 关键工程与算法动作 | 持久化输出契约 |
| :--- | :--- | :--- | :--- |
| **Stage 1 · 守护与入队** | `scripts/supervise.py`、`app/main.py`、`app/core.py`、`app/inspection.py` | 无 Docker `udocker/proot` 托管、`NOFILE=65536`、单传感器纯度门禁、SHA-256 不可变快照、`MRK` 诊断（`ppk_processed=False`） | `state/jobs.sqlite3` (WAL)、`jobs/<id>/input_manifest.json` |
| **Stage 2 · 四卡调度** | `app/gpu.py`、`app/progress.py`、`runtime/gpu-progress.py` | 5 s 扫描 + 20 s 空闲门限、RTX 5090 优先 UUID 绑定、RAM/Disk 双预算、16 核非重叠 `taskset`、UDP `6500..6503` 隔离 | `gpu-workers/0..3` 状态快照与 10 阶段增量进度 |
| **Stage 3 · 稀疏与稠密** | OpenSfM、`scripts/densify_gpu.py`、`scripts/odm_ply_views.cpp` | 16 核 Brown 5 参 BA、外卡进程让路、CUDA OpenMVS 2.4.0 参数修正、`MVSI` + 12 B `memcmp(XYZ)` 补齐 `uint8 views` | `opensfm/reconstruction.json`、`scene_dense.ply` |
| **Stage 4 · 网格与地理成果** | `odm_meshing`、`mvs_texturing`、`app/core.py` | 泊松网格、8K/4K 多图集贴图、UTM 50N 点云 / 10 cm DSM / 5 cm DOM、无损 Z-up→Y-up `normalize_odm_glb`、硬链接安全清理 | `model.glb`、`coordinate_transform.json`、`orthophoto.tif`、`dsm.tif` |
| **Branch A · 点图联动** | `app/point_photo.py`、`photo-worker.js`、`photo-bvh.js`、`photo-projection.js` | `cameras.json v2` 绑定 `model_sha256`、CPU BVH + 40 步阻尼牛顿反解 Brown（≤ 0.05 px）、WebGL2 无栈 GPU BVH 贴合 | 毫秒级原片定位与遮挡裁切 3D 贴图 |
| **Branch B · 跨天重定位** | `app/localization.py`、`scripts/localize_photo.py`（`crossday-mesh-pnp-3`） | 3D 视锥选图 → `15°` 旋正 `SuperPoint+LightGlue` → Embree 抬升 → `8×6` 分块留出 EPnP/Huber-GPS → 9 项硬门限 | `state/photo-localization/<job>/<loc>/` 精定位与匹配图 |
| **Branch C · 地图与量测** | `static/app.js`、`satellite.js`、`app/cesium.py`、`scripts/cesium_helper.py` | Three.js 六面板工作台、MapLibre-GL 卫星底图 3D 叠加、`±50 m` 中心差分 ECEF 矩阵与像素/检测框三维量测 | `cesium-info`、`pixel-to-3d`、`box-to-3d` JSON |

### 0.2 五套严格坐标系与解析变换

摄影测量、网页 3D 渲染与地理信息叠加最容易出暗病的就是坐标手性与原点偏置不一致。本系统全链路严格维护五套坐标系，任何跨模块传递都通过显式矩阵与 JSON 契约完成，禁止凭包围盒猜测 EPSG：

| 坐标系名称 | 坐标轴定义 | 单位 | 出现环节 |
| :--- | :--- | :--- | :--- |
| **地理经纬度（WGS-84 / `EPSG:4326`）** | $(\lambda, \varphi, h)$：东经、北纬、高程 | 度 / 米 | 照片 EXIF GPS、`quality.json`、`satellite.js`、Cesium API |
| **投影平面系（UTM 50N）** | $(E, N, H)$：东向、北向、高程（`+proj=utm +zone=50 +datum=WGS84`） | 米（`m`） | `odm_georeferenced_model.las/laz`、`dsm.tif`、`orthophoto.tif`、`coordinate_transform.json` |
| **OpenSfM 局部 ENU 系** | $(x_s, y_s, z_s) = (E - b_x,\; N - b_y,\; H - b_z)$ | 米（`m`） | `opensfm/reconstruction.json`、`coords.txt`、`cameras.json` |
| **glTF 局部展示系（右手 Y-up）** | $(x, y, z) = (E - O_E,\; H - O_H,\; -(N - O_N))$（X 东、Y 上、Z 南） | 米（`m`） | 归一化 `model.glb`、Three.js、GPU/CPU BVH、Embree 网格求交 |
| **地心地固系（ECEF / `EPSG:4978`）** | $(X_{\text{ECEF}}, Y_{\text{ECEF}}, Z_{\text{ECEF}})$ | 米（`m`） | `cesium_helper.py`、`cesium-info` 4×4 `model_matrix`、`pixel-to-3d` |

各坐标系之间的核心解析关系如下（在 `core.py`、`point_photo.py`、`localize_photo.py`、`cesium_helper.py`、`photo-projection.js`、`satellite-geo.js` 中逐位一致）：

1. **UTM 投影局部 ENU $\leftrightarrow$ glTF 右手 Y-up 展示系**（固定正交置换矩阵 $A$，$\det(A)=+1$，保右手性）：
   $$
   A = \begin{bmatrix} 1 & 0 & 0 \\ 0 & 0 & 1 \\ 0 & -1 & 0 \end{bmatrix}, \qquad \begin{bmatrix} x \\ y \\ z \end{bmatrix}_{\text{glb}} = A\begin{bmatrix} E - O_E \\ N - O_N \\ H - O_H \end{bmatrix} = \begin{bmatrix} E - O_E \\ H - O_H \\ -(N - O_N) \end{bmatrix}
   $$
   逆变换（写入 `coordinate_transform.json`）：
   $$
   E = x + O_E, \qquad N = -z + O_N, \qquad H = y + O_H
   $$
2. **OpenSfM 相机系 $\leftrightarrow$ glTF 局部展示系**（记 `sfm_offset` 为 $\mathbf{b} = [b_x, b_y, 0]^\top$，`model_origin` 为 $\mathbf{O} = [O_E, O_N, O_H]^\top$）：
   $$
   \mathbf{C}_{\text{glb}} = A\bigl(\mathbf{C}_{\text{sfm}} + \mathbf{b} - \mathbf{O}\bigr), \qquad R_{\text{glb}} = R_{\text{sfm}}\, A^\top
   $$
   反之，新航片在 glTF 局部系解出 $(R_{\text{glb}}, \mathbf{C}_{\text{glb}})$ 后，按 $\mathbf{C}_{\text{sfm}} = A^\top \mathbf{C}_{\text{glb}} + \mathbf{O} - \mathbf{b}$、$R_{\text{sfm}} = R_{\text{glb}} A$、$\mathbf{t}_{\text{sfm}} = -R_{\text{sfm}}\mathbf{C}_{\text{sfm}}$ 严格写回 OpenSfM 契约。
3. **UTM 投影系 $\to$ 地心地固系 ECEF**（在模型原点 $\mathbf{p}_0 = \text{ECEF}(O_E, O_N, O_H)$ 处经 $\pm 50\text{ m}$ 中心差分数值雅可比得到精确局部切基 $[\mathbf{v}_e, \mathbf{v}_n, \mathbf{v}_u]$，显式包含子午线收敛角 $\gamma$ 与 UTM 比例因子 $k$，详见第 6.3 节）。

---

## 第 1 章：原始数据规格、无 Docker 进程守护与不可变入队

### 1.1 原始航拍输入规格（以高坑水库 319 张为例）

线上 21 个实盘任务全部来源于江西丰城赣江堤防及周边水库测区的 **DJI Mavic 3 Enterprise (`M3E`)** 航拍数据，存放在 `/vdata/yjl/uavdata/datasets/<测区>/<航次>/` 下。以主力贯穿样本**高坑水库 `20261109_1421_012_M3E`**（任务 ID `f7a99b15-383a-47cb-9144-11e82ec43d1c`）为例：

| 输入资产 | 服务器 `xs` 真实内容与规格 | 在流水线中的角色 |
| :--- | :--- | :--- |
| **可见光航拍原片** | `319` 张 `DJI_*_V.JPG`，分辨率 `5280×3956`（`20.89 MP`），单张 `12–14 MB`，总计 `3.89 GB` | OpenSfM 特征/标定、CUDA OpenMVS 稠密化、多图集贴图、点图联动原片 |
| **EXIF GPS + DJI XMP** | `319/319` 含 WGS-84 经纬度海拔；`drone-dji:RtkFlag="50"`（RTK 固定解，水平标准差 `~0.013–0.018 m`、高程标准差 `~0.043–0.045 m`）；出厂 9 参 `DewarpData`（`DewarpFlag="0"`, `fx=fy=3713.29 px`, `ox=+7.02`, `oy=-8.72`, `dist=[-0.112575, 0.014874, -8.57e-5, 1e-7, -0.027064]`） | ODM 地理参考初值与内参初值；跨天新航片定位的镜头标定与云台姿态先验 |
| **DJI GNSS 侧车文件** | `*_Timestamp.MRK`、`*_PPKOBS.obs`、`*_PPKNAV.nav`、`*_PPKRAW.bin`（每航次 4 个文件） | `MRK` 仅做序号一致性诊断；全部 4 个文件无损归档至 `gnss_originals.zip`，**不做 PPK 解算** |
| **可选 ODM 控制文件** | `geo.txt`、`gcp.txt`、`image_groups.txt`（本批 21 个任务均未提供） | 若存在则直接透传给 ODM 覆盖 EXIF 定位或提供地面控制点 |

![高坑水库 319 张原始航拍抽样图（可见坝顶道路、抛石护坡、水田反光、竹林与大面积库区水面）](/notes/internship/8091/01_gaokeng319_raw_inputs.jpg)

从实拍样本可以直接看出水利航测的三大物理特征：混凝土坝顶与抛石护坡纹理丰富、几何刚性强；东侧大片绿灰色水库水面缺乏稳定纹理且伴随镜面反光（多视角立体匹配必然产生空洞）；北侧茂密竹林随风摇曳且稻田存在水面反光。

### 1.2 无 Docker 进程守护与引擎解耦（`scripts/control.py` → `scripts/supervise.py`）

宿主机 `xs` 没有安装 Docker，项目采用用户态 **`udocker` + `proot-x86_64-4_8_0`** 承载官方 `opendronemap/nodeodm`（ODM `3.6.2`）镜像（同时保留 `compose.yaml` 锁定上游镜像摘要 `sha256:e2ff900181df...` 作为未来迁移 Docker 蓝图）。

- **单实例保护与句柄扩容**（`scripts/supervise.py` L12–L28）：启动即调 `resource.setrlimit(RLIMIT_NOFILE, ...)` 将句柄软上限拉至 **`65536`**，用非阻塞 `fcntl.flock(LOCK_EX | LOCK_NB)` 锁住 `run/supervisor.lock`，并主动清除 `HTTP_PROXY / HTTPS_PROXY / ALL_PROXY`（防止回环请求 `127.0.0.1:3001 / 310x` 误走外部代理）。
- **低优先级 CPU 引擎 + 单 Worker API**（`scripts/supervise.py` L29–L38）：以 `nice -n 19`、`ionice -c 3`、`taskset -c 0..7`、`CUDA_VISIBLE_DEVICES=` 启动默认 CPU NodeODM（监听 `127.0.0.1:3001`）；以 `--workers 1 --no-access-log` 启动 `uvicorn app.main:app`（监听 `0.0.0.0:8091`），`app/main.py:lifespan`（L19–L32）再锁 `run/api.lock` 并启动后台调度守护线程。
- **生命周期解耦**：日常发布前端或 API 代码只需向 `uvicorn` 发送 `SIGTERM`（如 `enable_gpu.py` L12–L15），`supervise.py` 5 秒内自动拉起新 API，而运行在 `gpu-workers/0..3` 中的重建容器跨重启持续保活；只有执行 `scripts/control.py stop`（L24–L44）确认调度器退出后，才会按 `process.json` 校验 `(pid, start_ticks, cmdline)` 优雅停掉本项目 GPU 进程组。

### 1.3 输入纯净度门禁、MRK 诚实诊断与防重跑快照（`app/core.py` & `app/inspection.py`）

任务通过目录导入（`POST /api/jobs` / `POST /api/batches`）或浏览器多文件流式上传（`POST /api/jobs/upload`，上限 1,500 张、单文件 2 GiB、总计 30 GiB，每写 64 MiB 复核磁盘与内存）进入系统，核心安全与幂等逻辑集中在 `app/core.py` 与 `app/inspection.py`：

1. **严格路径与传感器纯净度门禁**（`core.py:scan()`, L170–L221）：`allowed_source()` 要求解析后路径位于 `source_roots` 或 `jobs/` 下且 `followlinks=False`；正则 `_([WZTV])\.` **强制拦截热红外（`T`）、变焦（`Z`）与混合传感器**，并要求 `(model, width, height)` 唯一，杜绝多焦段混算导致束调整发散。
2. **MRK 诚实诊断（绝不假称 PPK）**（`inspection.py:inspect_mrk()`, L10–L63）：逐行解析 `.MRK` 经纬高与质量标志 `Q` 并按目录序号核对匹配数，明确写入 `usage="diagnostic_only"`、`ppk_processed=False`，原始 `.MRK/.OBS/.NAV/.BIN` 全量保留供下载。
3. **不可变 SHA-256 快照 + 提交前持久化 UUID 防重跑**（`core.py:stage()` & `submit()`, L287–L332）：
   - `stage()` 将全部原图与侧车流式拷贝至 `jobs/<jid>/{input,sidecars}/`，边写 `.partial` 边算 SHA-256，校验排队期间源文件体积未变后原子 `replace()`，确保原始航拍目录永远只读；
   - `submit()` 在向 NodeODM 发出 `POST /task/new` **之前**，先用 `BEGIN IMMEDIATE` 事务把 `status="submitting", node_uuid=jid` 写入 WAL 模式的 `state/jobs.sqlite3`，并在请求头附带 `set-uuid: <jid>`。一旦上传中途断网或服务重启，状态切入终态 `submission_uncertain`（保留 GPU 租约待核对），**绝不盲目重复上传消耗数小时算力**。
4. **批次小任务优先与内容级幂等复用**（`console.py:queue_catalog()`, L49–L112）：按 `image_count` 升序入队以便中小航次尽早产出；通过 `matches_input()` 逐图比对路径、字节数与已完成任务的 SHA-256 实现精确去重。

---

## 第 2 章：多卡防碰撞 GPU 调度、CUDA OpenMVS 2.4 劫持与 C++ `odm_ply_views.cpp`

本系统最核心的底层系统工程突破与四项关键几何机制总览如下：

![端口 8091 四大核心算法与系统机理：CUDA OpenMVS 2.4 劫持与 PLY 视图修补、无损 GLB 归一与 ECEF 切框、双端 Brown+BVH 点图引擎、跨天单图重定位](/notes/internship/8091/fig02_odm_core_mechanisms.jpg)

### 2.1 四卡协作式防碰撞调度与 UDP 进度隔离（`app/gpu.py` & `app/progress.py`）

当 `config/settings.json` 中 `gpu_scheduler.enabled = true` 时，`app/core.py:worker()` 直接移交 `app/gpu.py:run()`（L205–L265）接管多卡并发调度，每 5 秒执行一轮决策：

1. **连续 20 秒空闲门控 + 优先 RTX 5090 + 完整 UUID 绑定**（`gpu.py` L20–L76）：
   同时查询 `nvidia-smi --query-gpu` 与 `--query-compute-apps`，仅当某卡满足 **0 个外部计算进程、利用率 $\le 10\%$、已用显存 $\le 512\text{ MiB}$、剩余显存 $\ge 10{,}000\text{ MiB}$** 且**连续维持 `20 s`** 才进入候选队列；按 `(-memory_total_mib, utilization, index)` 排序，**自动优先 32 GB RTX 5090（GPU 2/3）而非 16 GB RTX 5080（GPU 0/1）**，并以 `CUDA_VISIBLE_DEVICES=GPU-<UUID>` 严格锁卡。
2. **无 cgroup 环境下的保守内存/磁盘预算公式**（`gpu.py` L44–L61）：
   对当前活跃任务集合 $\mathcal{A}$ 与待派发任务 $j$（照片数 $N_j$，输入字节数 $S_j$），派发前强制校验：
   $$
   M_{\text{avail}} \ge 24 + \sum_{a \in \mathcal{A}} M_a + M_j, \qquad M_k = \max\!\left(24,\; 0.075\, N_k\right)\;\text{GiB}
   $$
   $$
   D_{\text{free}} \ge 20 + \sum_{a \in \mathcal{A}} D_a + D_j, \qquad D_k = \max\!\left(20,\; \frac{8\, S_k}{2^{30}}\right)\;\text{GiB}
   $$
   同时为物理卡 $i \in \{0..3\}$ 划出互不重叠的 16 核 CPU 亲和区间 `start = 8 + i * 16`（核 `8..23 / 24..39 / 40..55 / 56..71`），拉起独立 `gpu-workers/<i>` 容器（HTTP `3100 + i`），并在 `stage()` 拷贝完成后、`submit()` **前再次检查该卡是否被外部进程抢占**（L177–L184）。
3. **修复多实例 UDP 进度广播串台**（`gpu.py` L122–L124 + `runtime/gpu-progress.py` + `runtime/GpuProgressReceiver.js`）：
   原版 ODM 硬编码向本机 UDP `6367` 发送 `PGUP/<pid>/<uuid>/<progress>`，4 个容器同宿主机并发必然串台。系统通过 bind-mount 替换容器内这两个文件并注入 `ODM_PROGRESS_PORT = 6500 + i`，把 4 路进度彻底拆离至 `6500..6503`。
4. **10 阶段增量游标遥测与实证留档**（`app/progress.py` L33–L227 + `gpu.py:record_gpu_evidence()` L149–L166）：
   前端每 5 秒轮询 `/api/progress?selected=<jid>`，后端以 LRU 缓存（上限 32 个 `Trace`）通过 `/task/<uuid>/output?line=<cursor>` 增量读取日志，精确映射 10 个子阶段（特征阶段直数 `opensfm/features/*.npz`，稠密阶段解析 OpenMVS 深度图百分比）。**绝不凭分了 GPU 就宣称正在用 GPU**：必须捕获 `CUDA device ... initialized: ... (NVIDIA|GeForce)` 且无 `falling back` 才标记 `GPU CUDA + CPU`，任务结束后实证写入 `artifacts/gpu_evidence.json`。

### 2.2 OpenSfM 稀疏重建与 5 参 Brown 相机模型（CPU 16 核）

进入 `gpu-workers/<i>` 容器后，ODM 首先按序执行 OpenSfM 6 步子命令：`detect_features → match_features → create_tracks → reconstruct → undistort → export_openmvs`。全链路（OpenSfM、`point_photo.py`、`localize_photo.py`、浏览器端 `photo-worker.js` / `photo-projection.js`）严格统一采用 **OpenSfM 5 参数 Brown 镜头模型**：

对 SfM 局部系中的三维点 $\mathbf{X}_{\text{sfm}}$，经罗德里格斯公式由旋转向量 $\mathbf{r}$ 还原旋转矩阵 $R \in SO(3)$、光心 $\mathbf{C}_{\text{sfm}} = -R^\top \mathbf{t}$，转入相机系 $\mathbf{X}_c = R(\mathbf{X}_{\text{sfm}} - \mathbf{C}_{\text{sfm}})$。当 $Z_c > 0$ 时，归一化像平面坐标 $(x, y) = (X_c / Z_c,\, Y_c / Z_c)$ 经径向与切向畸变映射为像素坐标 $(u, v)$：

$$
r^2 = x^2 + y^2, \qquad s(r^2) = 1 + k_1 r^2 + k_2 r^4 + k_3 r^6
$$
$$
\begin{aligned}
x_d &= x\, s(r^2) + 2 p_1 x y + p_2(r^2 + 2 x^2), \\
y_d &= y\, s(r^2) + p_1(r^2 + 2 y^2) + 2 p_2 x y
\end{aligned}
$$
$$
u = (\text{focal\_x}\cdot L)\, x_d + \left(\frac{W-1}{2} + \text{c\_x}\cdot L\right), \qquad v = (\text{focal\_y}\cdot L)\, y_d + \left(\frac{H-1}{2} + \text{c\_y}\cdot L\right), \qquad L = \max(W, H)
$$

- **高坑水库 319 张真实束调整输出（`opensfm/reconstruction.json`）**：注册率 **`319 / 319`（单连通分量）**，稀疏三维点 **`342,141`** 个，平均重投影误差 **`1.1204 px`**；优化后焦距 `focal_x = focal_y = 0.70391936`（折合 `3716.69 px`，与 DJI 出厂 `DewarpData` `3713.29 px` 偏差仅 `0.09%`），`k1 = -0.106006`, `k2 = -0.001237`, `p1 = -2.95e-4`, `p2 = +2.54e-4`, `k3 = -0.016304`。

### 2.3 CUDA OpenMVS 2.4.0 劫持层与 C++ `odm_ply_views.cpp`（核心底层改造）

为在无官方 GPU 镜像的环境下给稠密重建引入 RTX 5080/5090 CUDA 加速，项目通过 `scripts/prepare_gpu.py` 构建独立 `nodeodm-gpu` 容器并注入宿主机 NVIDIA 驱动，随后用三个 bind-mount（`app/gpu.py` L127–L130）无缝接管 ODM 的稠密化二进制：
- `runtime/openmvs-cuda` → `/gpu-openmvs`（独立 conda-forge OpenMVS 2.4.0 CUDA 12.9 运行时快照）；
- `scripts/densify_gpu.py` → `/code/SuperBuild/install/bin/DensifyPointCloud`（透明拦截器）；
- `runtime/odm-ply-views` → `/usr/local/bin/odm-ply-views`（由 `scripts/odm_ply_views.cpp` 编译的 46 行 C++ 契约修补器）。

`densify_gpu.py` 与 `odm_ply_views.cpp` 协同解决了三项致命兼容性问题：
1. **算法语义对齐**（`densify_gpu.py` L8–L19）：显式追加 `--tower-mode 0`（关掉 2.4 新增的塔楼启发式）、`--fusion-filter 1`（保持 ODM 经典深度融合）、`--estimate-roi 0`（禁用自动裁剪），解析 `Densify.ini` 中的 `Optimize = 7` 透传为 `--postprocess-dmaps 7`，并改写 `-v 2` 留存 CUDA 硬件日志。
2. **上卡前跨进程组外卡让路**（`densify_gpu.py` L26–L43）：OpenSfM 阶段可能持续数十分钟，正式启动 CUDA 深度估计前，脚本用 `nvidia-smi --query-compute-apps` 比对 `os.getpgid(pid) != os.getpgrp()`，若同一张物理卡上出现了外部计算进程则每 5 秒休眠等待直至让出。
3. **Fail-Closed C++ 补齐 `property uint8 views`**（`densify_gpu.py` L51–L72 + `odm_ply_views.cpp` L11–L46）：OpenMVS 2.4.0 写出的二进制 `scene_dense.ply` 不含 `property uint8 views`，会导致下游 `odm_filterpoints` 崩溃（历史首个验证任务 `df7e87fd` 即因该原因失败）。脚本检测缺失后，若 `.mvs` 为压缩格式先调用 `/gpu-openmvs/bin/TransformScene --archive-type -1` 加单位矩阵临时导出未压缩 `MVSI`，再由 `odm-ply-views` 反序列化 `MVS::Interface` 读取真实视角计数，对每个顶点做**严格 12 字节 XYZ 按位内存比对**后追加 `uint8 views` 并原子替换：

```cpp
// /vdata/yjl/uav3d_odm/scripts/odm_ply_views.cpp (L30-L44)
if(header.find("format binary_little_endian 1.0")==std::string::npos || count!=data.vertices.size() || stride<12) return 6;
std::ofstream output(argv[3],std::ios::binary);
output<<header<<"property uint8 views\nend_header\n";
std::vector<char> bytes(stride);size_t low=255,high=0;
for(size_t i=0;i<count;++i) {
    input.read(bytes.data(),stride);
    if(!input || std::memcmp(bytes.data(),&data.vertices[i].X.x,12)!=0 || data.vertices[i].views.empty()) {
        std::cerr<<"Point order/position/visibility mismatch at "<<i<<"\n";return 7;
    }
    uint8_t n=(uint8_t)std::min<size_t>(255,data.vertices[i].views.size());
    low=std::min<size_t>(low,n);high=std::max<size_t>(high,n);
    output.write(bytes.data(),stride);output.write((char*)&n,1);
}
```

### 2.4 高坑水库 319 张真实逐阶段耗时与磁盘峰值实测

数据直接取自线上 [`artifacts/gaokeng319_benchmark.txt`](/notes/internship/8091/gaokeng319_benchmark.txt)、[`artifacts/gaokeng319_gpu_evidence.json`](/notes/internship/8091/gaokeng319_gpu_evidence.json) 与 `quality-explanation-20261113/sample_summary.json`（RTX 5080 GPU-1 + 16 CPU 线程，`standard` 配置）：

| 重建阶段 | 真实耗时 (s) | 耗时占比 | 峰值磁盘占用 | 真实中间产物量化特征 |
| :--- | ---: | ---: | ---: | :--- |
| `dataset` | `27.50` | 1.03% | `4,161.8 MB` | 319 张 `5280×3956` 原图 |
| `opensfm`（CPU 16 核） | **`1,980.80`** | **74.13%** | `4,452.7 MB` | `features 558.6 MB` + `matches 14.5 MB` + `undistorted 3.88 GB`；`342,141` 稀疏点 |
| `openmvs`（CUDA RTX 5080） | **`313.00`** | **11.71%** | `4,966.1 MB` | 含 `depthmaps 2.50 GB`；`SM 12.0` 实证无回退；`odm-ply-views` 补齐 `views` |
| `odm_filterpoints` | `21.57` | 0.81% | `399.3 MB` | **`14,260,982`** 个过滤后稠密点（PLY 头含 `property uchar views`） |
| `odm_meshing` | `105.59` | 3.95% | `17.1 MB` | Screened Poisson 3D 网格：`472,485` 三角面 / `320,607` 顶点 |
| `mvs_texturing` | `138.80` | 5.19% | `283.6 MB` | `56` 张 UV 贴图（1×8K + 7×4K + ...），原始 Draco GLB `34.3 MiB` |
| `odm_georeferencing` | `30.59` | 1.14% | `599.2 MB` | UTM 50N `LAS 489.6 MiB` + `LAZ 81.4 MiB` |
| `odm_dem` + `odm_orthophoto` + `odm_report` | `54.23` | 2.03% | `245.9 MB` | `dsm.tif 25.5 MiB` (10 cm) + `orthophoto.tif 79.3 MiB` (5 cm) + `report.pdf 14.2 MiB` |
| **合计** | **`2,672.08`** | **100%** | **`≈ 15.13 GB`** | 峰值占用约为原始输入体积的 **`3.9×`** |

> **独立 GPU 速度实测（[`artifacts/gpu_validation_probe_log.txt`](/notes/internship/8091/gpu_validation_probe_log.txt)）**：RTX 5090 处理 4 张 `5280×3956` 图像（`79.68 MP`），深度估计 `266 ms` + 几何一致性 `103 ms` + 过滤 `56 ms` + 融合 `320 ms`，总计仅 **`1.688 s`** 即产出 `232,772` 个稠密点（真实观测视角 `2..4`）。跨全库对比：CPU 模式 49 张（`b8f3b0e7`）耗 `818.3 s`（`16.70 s/张`），GPU 模式 75 张（`2e40f554`）反仅需 `776.7 s`（`10.36 s/张`），984 张（`548ea05e`）仅 `7,390.2 s`（`7.51 s/张`）。

---

## 第 3 章：三维网格、多图集纹理、地理成果与同源 `8091 vs 8090` 实拍对比

### 3.1 真实测绘栅格与 3D 渲染审核图册

高坑水库 `f7a99b15` 产出的正射影像（`5 cm/px` DOM）与数字表面模型（`10 cm/px` DSM，`console.py:preview_assets()` 按有效像元 `2%–98%` 分位 `19.73–36.84 m` 线性映射伪彩，NoData 填 `#0f172a`）实拍如下：

| 5 cm/px 正射影像 DOM 预览（`orthophoto_preview.png`） | 10 cm/px DSM 高程伪彩预览（`dsm_preview.png`，2%–98% 色阶） |
| :---: | :---: |
| ![高坑水库 DOM 正射影像](/notes/internship/8091/02_gaokeng319_orthophoto_preview.png) | ![高坑水库 DSM 伪彩预览](/notes/internship/8091/03_gaokeng319_dsm_preview.png) |

- **DOM 解读**：南北走向混凝土坝顶道路、白色抛石护坡棱体、西侧水稻梯田与北侧竹林锐利连贯；东侧库区深水面呈现真实黑色 NoData 空洞（无纹理水面未强行生成伪几何）。
- **DSM 解读**：北侧竹林冠层（橙红）与中轴坝顶隆起清晰高于西侧梯田（青绿）；东侧大片带直线的蓝色块暴露了无点云水面空洞上的三角面插值伪影，直观说明为何系统禁止把未加水面掩膜的 DSM 当作裸地 DTM。

为脱离肉眼主观评价、定量抓出贴图黑洞与几何噪点，`scripts/render_review.py`（L1–L103）用 ModernGL 软件 EGL 离屏解码 Draco GLB，按顶点 `0.2%–99.8%` 分位稳健构图，渲染正交俯视（`0°`）与 `45°` 斜视的纹理图和白模法向图（片元着色器直接计算 `normalize(cross(dFdx(world), dFdy(world)))`），并统计 UV 质心采样 `max(R,G,B) < 20` 的**近黑面积占比**：

| GLB 俯视纹理审核（`odm_f7a99b15_top_texture.png`） | GLB 45° 斜视白模法向几何审核（`odm_f7a99b15_oblique_geometry.png`） |
| :---: | :---: |
| ![高坑 GLB 俯视纹理](/notes/internship/8091/04_gaokeng319_top_texture.png) | ![高坑 GLB 斜视白模几何](/notes/internship/8091/06_gaokeng319_oblique_geometry.png) |

| `mvs_texturing` 8192×8192 纹理图集样本（`material0000`） | 尾坑水库 75 张 -45° 倾斜航拍重建（`2e40f554`，近黑面积 0.72%） |
| :---: | :---: |
| ![高坑 8K 纹理图集](/notes/internship/8091/07_gaokeng319_texture_atlas.jpg) | ![尾坑 75 张斜视纹理](/notes/internship/8091/09_weikeng75_oblique_texture.png) |

### 3.2 同源 319 张实盘定量对照：端口 `8091` vs 端口 `8090`

`scripts/render_review.py`（L97–L102）使用完全相同的离屏渲染管线，对同一批**高坑水库 319 张航拍原片**在 `8091`（`uav3d_odm`）与旧版 `8090`（`uav3d_recon`）上的输出 GLB 做了受控定量对比（数据取自 `quality-review-20261113/odm_f7a99b15.json`、`recon319_hq.json`、`recon319_lite.json`）：

| 对比指标（高坑水库同源 319 张） | 端口 `8091` (`odm_f7a99b15`) | 端口 `8090` (`recon319_hq`) | 端口 `8090` (`recon319_lite`) |
| :--- | ---: | ---: | ---: |
| 三角面数 / 顶点数 | `472,485` / `320,607` | `2,254,150` / `2,670,124` | `456,443` / `1,216,309` |
| GLB 体积 | **`34.3 MiB`** (`36.0 MB`) | `180.7 MiB` (`189.4 MB`) | `33.9 MiB` (`35.5 MB`) |
| 纹理贴图构成 | `56` 张（1×8K + 7×4K + ...） | `3` 张（3×8K） | `3` 张（3×2K） |
| 有效重建表面积 | **`109,926.5 m²`** | `47,019.0 m²` | `33,409.5 m²` |
| **近黑纹理面积占比 (`max(RGB)<20`)** | **`1.24%`** (`0.0124`) | **`81.83%`** (`0.8183`) | **`61.31%`** (`0.6131`) |
| 近黑三角面占比 | **`1.62%`** (`0.0162`) | **`89.09%`** (`0.8909`) | **`62.21%`** (`0.6221`) |

| 端口 `8091`（`odm_f7a99b15`：近黑面积 **1.24%**，34.3 MiB） | 端口 `8090`（`recon319_hq`：近黑面积 **81.83%**，180.7 MiB） |
| :---: | :---: |
| ![8091 高坑斜视纹理](/notes/internship/8091/05_gaokeng319_oblique_texture.png) | ![8090 高坑斜视纹理对比](/notes/internship/8091/10_recon319_8090_oblique_texture.png) |

### 3.3 无损 GLB 坐标系归一化与安全缓存裁剪（`app/core.py`）

ODM 完成打包后，`core.py:collect()`（L442–L517）先以白名单后缀提取成果（防 ZIP 路径穿越与超 `150 GiB` 解压炸弹），再执行两项关键后处理：

1. **零重编码 `normalize_odm_glb()`**（`core.py` L382–L417）：
   直接读取 GLB 的 20 字节二进制头与 JSON chunk，**后面的 Draco 压缩几何与纹理 BIN tail 原封不动保留**；剥离 `CESIUM_RTC` 扩展记录其中心 $\mathbf{r}_{\text{rtc}}$，算出几何包围盒中点 $\mathbf{c}$ 得到投影原点 $\mathbf{O}_{\text{proj}} = \mathbf{r}_{\text{rtc}} + \mathbf{c}$；在场景根部包裹两层节点——内层平移 `-c`、外层四元数 `[-sqrt(0.5), 0, 0, sqrt(0.5)]`（绕 X 轴 `-90°`，对应矩阵 $A$）——并将转换公式写入 `coordinate_transform.json` 与 GLB `asset.extras`。
2. **`st_nlink == 1` 安全瘦身 `prune_engine_cache()`**（`core.py` L521–L584）：
   在归档与 `point_photo.prepare_job()` 成功后，仅删除硬链接计数为 1 的冗余中间大目录（`images`, `opensfm/undistorted/*`, `opensfm/features`, `odm_filterpoints`, `odm_texturing`, `odm_orthophoto`, `odm_dem` 等，单任务回收 `10–40 GB`），**刻意保留 `opensfm/reconstruction.json`、`coords.txt`、`proj.txt`** 支撑后续点图联动重建。

最终每个已完成任务在 `jobs/<jid>/artifacts/` 归档 **19 项交付物**（以高坑 `f7a99b15` 为例：`model.glb` `34.3 MiB`、`05_odm_textured_model_geo.glb` `34.3 MiB`、`textured_obj.zip`、`01_odm_georeferenced_model.las` `489.6 MiB`、`02_odm_georeferenced_model.laz` `81.4 MiB`、`03_odm_orthophoto.tif` `79.3 MiB`、`00_dsm.tif` `25.5 MiB`、`04_report.pdf` `14.2 MiB`、`orthophoto_preview.png`、`dsm_preview.png/json`、`coordinate_transform.json`、`quality.json`、`input_report.json`、`gpu_evidence.json`、`provenance.json`、`manifest.json`、`gnss_originals.zip`、`all.zip`）。

---

## 第 4 章：双端精确点图联动——CPU BVH 查原片与 WebGL2 无栈 GPU BVH 贴合

重建好的纹理网格因为受限于 `mesh-size = 300,000` 和图集压缩，放大到裂缝级细节时不如 `5280×3956` 原始航片清晰。系统在浏览器端构建了一套**双向精确点图联动引擎**：既能点击三维模型反查所有可见原片并标出红十字，也能把任意原片按精确镜头模型逐像素、带真实自遮挡地贴回三维网格表面。

### 4.1 后端相机索引导出与版本防错位（`app/point_photo.py`）

`point_photo.prepare_job()`（L55–L147）仅接受单连通分量的 `opensfm/reconstruction.json`，用罗德里格斯公式导出每张照片的 `R, t, center, fx, fy, cx, cy, dist`，连同 `model.glb` 的 `model_sha256`、`model_bytes` 与 `visibility_tolerance_m = 0.08` 原子写入 `cameras.json`（v2）。前端加载前强制核对 `model_bytes`（及 `ETag`），若模型重跑覆盖，旧相机索引会被立即拒绝；原图缩略预览由 `/api/jobs/{jid}/point-photo/previews/{name}` 懒生成 `1600px` Lanczos JPEG，滚轮放大 `> 1×` 时自动切到完整 `5280×3956` 原图。

### 4.2 方向一：CPU Web Worker 反向查图与 Brown 防折返（`static/photo-worker.js`）

用户在模型上点击某点，Three.js `Raycaster` 求交并转至模型局部坐标 $\mathbf{p} = [x, y, z]^\top$ 发往 `photo-worker.js`（L1–L70），对全部相机并行执行四重严格检验：

1. **Brown 畸变雅可比单调性门限**：为防止高阶径向畸变多项式在有效视场外折返（非物理大角度射线被错误折回画面内），同时求正向畸变 $(x_d, y_d)$ 与 2×2 雅可比矩阵元素：
   $$
   g = k_1 + 2 k_2 r^2 + 3 k_3 r^4, \qquad \begin{cases} a = s + 2 x^2 g + 2 p_1 y + 6 p_2 x, \\ b = 2 x y g + 2 p_1 x + 2 p_2 y, \\ d = s + 2 y^2 g + 6 p_1 y + 2 p_2 x \end{cases}
   $$
   要求同时满足 $s > 0,\; s + 2 r^2 g > 0,\; a > 0,\; ad - b^2 > 10^{-10}$；
2. **40 步阻尼牛顿法强制往返核验**（`inverseBrown()` + `validPixelRay()`, L12–L40）：对落入画面范围的每条候选射线反求 $(\hat{x}, \hat{y})$，强制要求往返误差 $\sqrt{((\hat{x}-x)f_x)^2 + ((\hat{y}-y)f_y)^2} \le 0.05\text{ px}$；
3. **CPU BVH 遮挡检测**：以叶容量 $\le 12$ 建立二叉树 BVH，用 Möller–Trumbore 算法从局部相机中心向点击点发射线，若在 `distance - 0.08 m` 之前命中任一三角面即标为 `occluded` 剔除；
4. **地面分辨率与边距综合排序**：$\text{score} = (f_x / \text{distance})\cdot(0.5 + \max(0, \text{margin}))$。

- **实盘验证精度**（`static/pointphoto-all-20261123/summary.json`，枫溪水库 983 张航片）：`256` 个随机表面采样点共校验 `22,842` 组观测，与独立 OpenCV `cv2.projectPoints` 交叉比对**最大误差仅 `7.75 × 10⁻⁹ px`**（0 失败），单次查图延迟 **`p50 = 11.57 ms`、`p95 = 21.15 ms`**。

### 4.3 方向二：WebGL2 无栈先序 GPU BVH 水密贴合（`photo-bvh.js` & `photo-projection.js`）

将选定原片实时投射到几十万三角面的三维表面且不能穿透背面山体，核心实现仅 240 行纯 JS + GLSL：

1. **退化面剔除 + 无栈先序 BVH 浮点纹理**（`photo-bvh.js` L5–L36）：在独立 Blob Worker 中剔除叉积为零的 Draco 量化坍缩面，构建叶容量 $\le 8$、AABB 外扩 `±0.0001 m` 的先序 BVH，每个节点写入逃逸索引 `r[3] = records.length`，打包进两张 `RGBA Float32 DataTexture`（每节点 / 每三角面各占 3 texels）；
2. **CPU 双精度预减相机光心**（`photo-projection.js` L35–L44）：在 CPU 上先减局部光心 $\mathbf{C}$ 组装 `localToPhoto`，避免 GPU float32 对大坐标做减法导致画面抖动；
3. **GLSL 水密主轴剪切求交（Woop-Benthin-Wald）与 1×1 GPU 悬停拾取**（`photo-bvh.js` L44–L59、`photo-projection.js` L48–L68, L134–L157）：
   片元着色器执行相同的 Brown 雅可比判据，再沿射线最大分量轴置换剪切做双面无裂缝求交（上限 `4096` 步、fail-closed、端点排除 `epsilon = 0.001 m`），并用屏幕导数 `fwidth(pixel)` 绘制视觉恒宽的青色边框；鼠标悬停时用 `1×1` `WebGLRenderTarget` 开启 `pickMode = 1` 复用完全相同的着色器做 1 像素 GPU 拾取：

```glsl
// /vdata/yjl/uav3d_odm/static/photo-bvh.js (L44-L58) — 水密主轴剪切射线求交与无栈遍历
vec3 permuteRay(vec3 p,int axis){return axis==0?p.yzx:(axis==1?p.zxy:p.xyz);}
bool triangleHit(float index,vec3 o,int axis,vec3 shear,float distance,float epsilon){
 vec3 a=permuteRay(readRecord(bvhTriangles,triangleTextureSize,index*3.).xyz-o,axis),
      b=permuteRay(readRecord(bvhTriangles,triangleTextureSize,index*3.+1.).xyz-o,axis),
      c=permuteRay(readRecord(bvhTriangles,triangleTextureSize,index*3.+2.).xyz-o,axis);
 a.xy+=shear.xy*a.z; b.xy+=shear.xy*b.z; c.xy+=shear.xy*c.z;
 float e0=b.x*c.y-b.y*c.x, e1=c.x*a.y-c.y*a.x, e2=a.x*b.y-a.y*b.x;
 if((e0<0.||e1<0.||e2<0.)&&(e0>0.||e1>0.||e2>0.)) return false;
 float det=e0+e1+e2; if(det==0.) return false;
 float t=(e0*a.z+e1*b.z+e2*c.z)*shear.z/det; return t>epsilon && t<distance-epsilon;
}
```

---

## 第 5 章：跨天单张新航片视觉重定位（`crossday-mesh-pnp-3`）

当用户后续某天重新飞过同一水库拍下新照片（未参与原 ODM 建模），想把单张新照片无损叠加到已有 3D 模型上核查变化时，由 `app/localization.py`（单槽互斥 429、单图 32 MiB、总配额 512 MiB、240 s 超时强杀）调用独立环境 `runtime/localization-venv/bin/python` 执行 `scripts/localize_photo.py`（L1–L1098）。

### 5.1 七步跨天几何重定位算法

1. **云台三轴姿态解析（`dji_to_R_enu()`, L41–L52）**：由 DJI 云台 `(yaw, pitch, roll)` 构造精确 ENU→Camera 旋转矩阵 $R_{\text{enu}} = [\mathbf{x}, \mathbf{y}, \mathbf{z}]^\top$，其中 $\mathbf{f}_h = [\sin y, \cos y, 0]^\top$、$\mathbf{r}_h = [\cos y, -\sin y, 0]^\top$、$\mathbf{z} = \cos p\,\mathbf{f}_h + \sin p\,\mathbf{u}_0$；若上传图被剥离了 `DewarpData` 但宽高比与原模型误差 `< 3%`，自动按比例继承原任务 `cameras.json` 的标定内参。
2. **3D 网格视锥表面重叠参考图筛选（`select_references()`, L202–L264）**：
   距最近建模机位 `> 100 m` 直接拒识；在原始 GLB 表面固定种子采样 `8,000` 个顶点，计算新图粗视锥与半径 `180 m` 内各建模相机的表面可见交集率 `ov_q`、交并比 `IoU`、光轴夹角 $\theta$ 与深度尺度比 $s_r = \operatorname{median}(z_q / z_r)$：
   $$
   \text{Score} = (0.65\,\text{ov}_q + 0.35\,\text{IoU})\cdot\max(0.25, \cos(\min(\theta, 80^\circ)))\cdot\left(0.5 + 0.5\min\!\left(s_r, \frac{1}{s_r}\right)\right)
   $$
   选取前 `12` 张参考图，并从相对旋转 $R_{\text{rel}} = R_{\text{ref}} R_{\text{local},q}^\top$ 提取**面内旋角 $\Delta\phi$**。
3. **空闲 GPU 防抢占 + `15°` 分箱旋正 + `SuperPoint+LightGlue` + `MAGSAC`**（L378–L520, L804–L897）：
   `select_idle_gpu_index()` 同步读取 `run/gpu-scheduler.json` 与 `nvidia-smi`，仅在既无 ODM 重建任务也无外部进程、显存余量 $\ge 2\text{ GiB}$ 的卡上加载 `SuperPoint(4096) + LightGlue`（内置轻量 `kornia` stub 免重依赖；无卡时回退 CPU 或 SIFT-8000）。按 `15°` 分箱调用 `rotate_exact()` 预旋正解决跨天反飞 `180°` 问题，匹配后经逆仿射还原并用 `cv2.findFundamentalMat(..., USAC_MAGSAC, 2.5px, 0.999)` 剔外点。
4. **Embree 射线 2D→3D 抬升**（`lift()`, L523–L529）：参考图内点去畸变后经 `RayMeshIntersector` 与原 GLB 求最近交点（满 `≥ 5` 参考图、`≥ 3` 优质参考图且 `≥ 400` 观测即早停）。
5. **双档多视角 3D 一致性聚合与 `4 px` 空间 NMS**（`aggregate_multiview()`, L532–L584, L899–L905）：
   先跑严格档 `strict(score ≥ 0.80, d3 ≤ 0.25 m)`，若唯一三维对应点 `< 120` 才放宽至 `standard(score ≥ 0.50, d3 ≤ 0.30 m)`；用 `cKDTree` 要求在 `2.0 px` 半径内至少有 **2 张不同参考图** 在三维上一致，取中位数三维坐标并按 `4.0 px` 网格 NMS 去重（保持原始未平均像素坐标），不足 `40` 点直接拒识。
6. **`8×6` 空间分块留出 + `EPnP/LM` + GPS 水平软先验 Huber 优化**（L587–L610, L924–L945）：
   按 `8×6` 空间网格整块留出约 `20%`（至少 8 点）杜绝相邻特征泄露；训练集先解 `solvePnPRansac(SOLVEPNP_EPNP, 5000, 3px, 0.999)` + `solvePnPRefineLM`，再联合 $\sigma = 10\text{ m}$ GPS 水平软先验（**刻意不强锁未经核验的 GPS 高程**）做 Huber 精化：
   $$
   \min_{\mathbf{r}_v, \mathbf{t}_v} \sum_{i \in \mathcal{F}} \rho_{\text{Huber}}\!\left(\pi(\mathbf{X}_i; \mathbf{r}_v, \mathbf{t}_v, K, \mathbf{d}) - \mathbf{u}_i;\; 2.0\right) + \rho_{\text{Huber}}\!\left(\frac{\mathbf{C}_{\text{xz}}(\mathbf{r}_v, \mathbf{t}_v) - \mathbf{g}_{\text{xz}}}{10.0};\; 2.0\right)
   $$
7. **9 项硬验收门限与粗对齐回退**（L957–L1007）：
   同时检验 `training_inliers ≥ 24`、`inlier_ratio ≥ 60%`、`heldout_median ≤ 3.0 px`、`heldout_p90 ≤ 6.0 px`、`inlier_hull ≥ 2.5%`、全正深度、`gps_horizontal ≤ 25.0 m`、至少 2 张参考图各贡献 `≥ 8` 内点、`gimbal_orientation ≤ 35.0°`。任一项失败即拒识（绝不自动乱贴图），但保留 `coarse_camera` 供前端 `new-photo.js` 6 自由度滑块手动粗对齐预览。

```python
# /vdata/yjl/uav3d_odm/scripts/localize_photo.py (L934-L941 & L957-L968)
def residual(v):
    rotation, _ = cv2.Rodrigues(v[:3])
    center = -rotation.T @ v[3:]
    pixels, _ = cv2.projectPoints(xyz[fit], v[:3], v[3:], k, dist)
    return np.r_[(pixels[:, 0] - uv[fit]).ravel(), (center[[0, 2]] - gps_local_xz) / 10.]

optimized = least_squares(residual, np.r_[rv.ravel(), tv.ravel()], loss='huber', f_scale=2., max_nfev=100)
...
gates = {
    'training_inliers': len(fit) >= 24, 'inlier_ratio': float(inliers.mean()) >= .6,
    'heldout_median': float(np.median(errors[held])) <= 3., 'heldout_p90': float(np.percentile(errors[held], 90)) <= 6.,
    'image_spread': coverage >= .025, 'positive_depth': bool(positive[inliers].all()),
    'gps_horizontal': gps_error <= 25., 'reference_support': bool(sum(n >= 8 for n in support.values()) >= 2),
}
```

### 5.2 真实逆时间跨天实测（`0e90d92b`）与全库 24 条定位统计

线上记录 `0e90d92b-b67b-40c5-88ea-7269c72fb4c1`（完整 JSON 见 [`artifacts/crossday_loc_0e90d92b_result.json`](/notes/internship/8091/crossday_loc_0e90d92b_result.json)）将 **11 月 8 日** 40m 航高拍摄的 `DJI_20261108134508_0001_V.JPG` 逆时间定位至 **11 月 9 日** 建成的高坑水库模型（`f7a99b15`），两次飞行航向相差近 **`180°`**（`inplane_rot_deg = -177.4°`）：
- **旧版 SIFT 基线**：运行 `24.30 s` 失败；
- **现网 `crossday-mesh-pnp-3`（`superpoint+lightglue(cuda:1)`，`strict` 档）**：端到端仅 **`9.58 s`**（加载网格 `0.851 s` + 选图 `0.143 s` + 加载模型 `3.126 s` + 匹配与射线 `4.947 s` + PnP/验收 `0.008 s`），聚合出 `203` 个多视角 3D 点、总内点 `153`（`75.4%`），`41` 个 8×6 分块留出点**中位重投影误差 `0.998 px`、P90 `2.237 px`**，内点凸包覆盖画面 `57.3%`，GPS 水平差 `5.079 m`，优化旋转与云台先验夹角仅 **`1.36°`**，9 项门限全过。

![跨天单张新航片定位实测图 0e90d92b：绿圈为查询 SuperPoint 关键点，红十字为优化位姿三维重投影](/notes/internship/8091/08_crossday_loc_matches.jpg)

从实拍匹配图可见，所有通过验收的内点（绿圈与红十字几乎重合）全部稳稳落在**管理房水泥屋顶、柏油坝顶道路边缘与黄色减速带**等刚性不变地物上；而左上角跨天已移动的两台车辆以及右下角随风晃动的竹林中几乎没有任何误内点。在线上 `state/photo-localization/` 全部 **24 条有效记录**中，**17 条 `localized`（`8.77–22.34 s`）**，**7 条被准确拦截拒识**（涵盖跨水库错误 GPS、水面纹理不足与留出中位误差超限）。

---

## 第 6 章：在线服务层、卫星底图 3D 叠加与 Cesium / 检测框三维量测

### 6.1 REST API 全景（共 29 个端点，非 GET 全量强制 `same_origin`）

| 模块 | 核心端点 | 功能与安全契约 |
| :--- | :--- | :--- |
| **基础与目录** (`app/main.py`) | `GET /health`、`/api/config`、`/api/engine`、`/api/datasets` | 引擎探活、Profile 配置、实时扫描 `catalog.json` 可用航次 |
| **任务生命周期** (`app/main.py`) | `POST /api/preflight`、`/api/jobs`、`/api/jobs/upload`、`GET /api/jobs`、`/api/jobs/{jid}`、`/logs`、`/assets/{name}`、`POST /rerun` | 预检、入队、流式上传（30 GiB 上限）、精简列表、250 行日志、白名单资产下载、继承侧车重跑 |
| **监控与批次** (`app/main.py`) | `GET /api/system`、`/api/progress?selected=`、`GET/POST /api/batches` | 宿主机内存/磁盘/4 卡状态、4 线程并发 10 阶段增量遥测、全目录幂等批次 |
| **点图联动** (`app/point_photo.py`) | `GET /api/point-photo/registry`、`/api/jobs/{jid}/point-photo/{cameras.json,previews/{name},originals/{name}}` | 合并静态与自动点图清单、v2 相机 JSON、懒生成 `1600px` 预览与原图 |
| **新航片定位** (`app/localization.py`) | `POST/GET /api/jobs/{jid}/photo-localizations`、`GET/DELETE .../{lid}`、`GET .../{lid}/assets/{name}` | 单图异步定位、进度/证据轮询、白名单资产与安全删除（运行中 409） |
| **Cesium 与三维量测** (`app/cesium.py`) | `GET /cesium-info`、`GET/POST /cesium-raycast`、`GET/POST /pixel-to-3d`、`POST /box-to-3d`、`POST /image-box-to-3d` | ECEF 对齐矩阵、经纬度垂直射线、像素/检测框 3D 地理坐标与面积量测 |

### 6.2 浏览器 6 面板工作台与 MapLibre-GL 逐顶点卫星叠加（`static/app.js` & `static/satellite*.js`）

前端为无构建工具原生 ES Module，所有 Three.js / Draco / MapLibre-GL / `proj4` 依赖全部本地化至 `/vendor/`（零 CDN 依赖），提供 6 个面板（三维模型、卫星叠加、总览四视图、高程/正射、批次比较、运行控制台）。其中**卫星底图 3D 叠加（`static/satellite.js` L75–L108）**在切换时先释放主查看器 WebGL 上下文，严格校验 `coordinate_transform.json` 后执行逐顶点重投影：

1. 用 `proj4(crs_proj, 'EPSG:4326')` 计算模型原点经纬度 $\mathbf{g}_0$，取 Web Mercator 锚点 $\mathbf{a} = \text{Mercator}(\mathbf{g}_0, 0)$ 与每米墨卡托缩放 $s = a.\text{meterInMercatorCoordinateUnits}()$；
2. 对 GLB 全部顶点 $\mathbf{p}_i$ 逐一完成 `Local Y-up → UTM → WGS-84 → Mercator`，并扣除锚点转换为米制局部坐标（每 `20,000` 顶点 `setTimeout(0)` 让出主线程防页面假死）：
   $$
   x'_i = \frac{m_{x,i} - a_x}{s}, \qquad y'_i = -\frac{m_{y,i} - a_y}{s}, \qquad z'_i = \frac{m_{z,i}}{s}
   $$
3. 在 MapLibre-GL 的 `type: 'custom', renderingMode: '3d'` 图层中共享同一个 WebGL 上下文渲染 Three.js，通过 $\text{Translate}(a_x, a_y, 0)\cdot\text{Scale}(s, -s, s)$ 精确贴合 Esri World Imagery 瓦片（照片与模型不上传外网），支持透明度及按 `2%` 低分位高度贴地显示调节。

### 6.3 常驻 Cesium ECEF 切空间与像素/检测框三维量测（`app/cesium.py` & `scripts/cesium_helper.py`）

`uvicorn` 后端维护两个 JSON-Lines 常驻子进程：`_CesiumWorker`（`scripts/cesium_helper.py --serve`，当前实盘 PID `2344205`）和空闲 600 s 自动回收的热态 `_LocalizationWorker`（`scripts/localize_photo.py --serve`，借助 `WarmState` 内存缓存 2 个 Embree 网格与 384 张参考图 SuperPoint 特征），实现三项高精度地理量测能力：

1. **$\pm 50\text{ m}$ 中心差分数值雅可比 ECEF 对齐与收敛角补偿**（`cesium_helper.py:compute_info()`, L322–L393）：
   在模型原点 $\mathbf{p}_0 = \text{ECEF}(O_E, O_N, O_H)$ 对 UTM 三轴做 $\pm 50\text{ m}$ 中心差分直接求得精确 ECEF 切空间基：
   $$
   \mathbf{v}_e = \frac{\text{ECEF}(O_E+50, O_N, O_H) - \text{ECEF}(O_E-50, O_N, O_H)}{100}
   $$
   $$
   \mathbf{v}_n = \frac{\text{ECEF}(O_E, O_N+50, O_H) - \text{ECEF}(O_E, O_N-50, O_H)}{100}, \qquad \mathbf{v}_u = \frac{\text{ECEF}(O_E, O_N, O_H+50) - \text{ECEF}(O_E, O_N, O_H-50)}{100}
   $$
   与地理真东/真北基点乘即得精确**子午线收敛角** $\gamma = \operatorname{atan2}(\mathbf{v}_e \cdot \mathbf{n}_{\text{true}},\, \mathbf{v}_e \cdot \mathbf{e}_{\text{true}})$ 与 **UTM 比例因子** $k = \|\mathbf{v}_e\|_2$；由此构造列主序 4×4 `model_matrix = [v_e, v_n, v_u, p0]` 和 `gltf_to_ecef_matrix = [v_e, v_u, -v_n, p0]`，且在由 DJI 云台真北航向构建射线时主动修正 `yaw_utm = yaw + gamma`（L493, L652）。
2. **像素/检测框三维量测与 SVD 斜面面积**（`pixel_to_3d()` & `_measure_geometry()`, L155–L192, L707–L820）：
   15 步阻尼牛顿法反解 Brown 畸变后经 Embree 求交，返回 WGS-84 / ECEF / UTM 坐标、表面法向与当地地面分辨率 $\text{GSD} = (d_{\text{slant}} / \bar{f})\times 100\;\text{cm/px}$；对多边形或 2D 检测框（`box-to-3d` / `image-box-to-3d`），水平面积走二维鞋带公式，**三维斜面面积**则对去中心化交点集做 SVD 分解投影至前两主轴最优拟合平面后再算鞋带面积：
   $$
   \tilde{P} = P - \bar{\mathbf{p}} = U \Sigma V^\top, \qquad Q = \tilde{P}\,V_{:,1:2}, \qquad S_{\text{3D}} = \frac{1}{2}\left|\sum_{i=0}^{m-1}(Q_{i,0}Q_{i+1,1} - Q_{i,1}Q_{i+1,0})\right|
   $$
3. **水面空洞 2 步 `cKDTree` 迭代兜底与度分秒误拼检测**（L102–L152, L269–L320）：
   射线落入水面网格空洞时，用 `cKDTree(verts[:, [0, 2]])` 取周边 $k=32$ 顶点的中位高程做 2 步射线平面迭代（超出 `80 m` 拒识），显式标明 `exact_hit: false, hit_type: "hole_fallback"`；并内置 `_detect_dms_mistake()` 捕获如把 `115°20'30.4"` 误输为 `115.20304` 的人为错误。

---

## 第 7 章：线上 21 个真实作业总账、代码审计已定位缺陷与演进路线

### 7.1 线上全部 21 个实盘作业量化总账（`state/jobs.sqlite3` 只读统计）

全部 21 个作业均为 `DJI M3E 5280×3956`、`RtkFlag=50`、`standard` 档位（完整 JSON 存档于 [`artifacts/jobs_21_summary.json`](/notes/internship/8091/jobs_21_summary.json)）：**16 个完成（累计 `5,059` 张照片 / `64.2 GB`），5 个失败**。

| # | Job ID | 测区 · 航次 | 状态 | 图数 / 体积 | 计算后端 / GPU | 耗时 (s) | 注册 / 分量 | 误差 (px) | 稠密点数 | GLB 面数 / 体积 |
| :---: | --- | --- | --- | ---: | --- | ---: | --- | ---: | ---: | --- |
| 1 | `b8f3b0e7` | 丰城赣江罗湖堤坝3 · `1111_1147_006` | completed | 49 / 0.61 GB | CPU (:3001, 8T) | 818.3 | 49/49 · 1 | 0.8349 | 2,275,898 | 424,116 / 13.7 MB |
| 2 | `2e40f554` | 尾坑水库 · `1109_1148_010` | completed | 75 / 0.89 GB | CUDA-MVS / GPU1 | 776.7 | 75/75 · 1 | 0.9698 | 3,962,312 | 508,582 / 20.6 MB |
| 3 | `480483e3` | 丁家山水库 · `1110_1625_010` | completed | 119 / 1.44 GB | CUDA-MVS / GPU2 | 1,270.6 | 119/119 · 1 | 1.0879 | 5,760,489 | 460,771 / 27.9 MB |
| 4 | `a61298c2` | 周家水库 · `1110_1518_009` | completed | 136 / 1.82 GB | CUDA-MVS / GPU2 | 1,769.6 | 136/136 · 1 | 1.1329 | 6,192,065 | 482,182 / 33.0 MB |
| 5 | `6fdd37df` | 铁路坑水库 · `1110_1428_008` | completed | 141 / 1.74 GB | CUDA-MVS / GPU1 | 1,672.4 | 141/141 · 1 | 1.0526 | 5,105,768 | 451,394 / 36.7 MB |
| 6 | `bf13e846` | 大木水库 · `1110_1332_007` | completed | 143 / 1.90 GB | CUDA-MVS / GPU2 | 1,383.1 | 143/143 · 1 | 1.0769 | 6,247,984 | 486,052 / 32.6 MB |
| 7 | `0b6f5052` | 丰城赣江罗湖堤坝 · `1111_1101_004` | completed | 273 / 3.43 GB | CUDA-MVS / GPU1 | 2,716.3 | 273/273 · 1 | 1.1091 | 16,774,543 | 478,113 / 30.0 MB |
| 8 | `b2a403b6` | 竹城塘水库 · `1109_1024_008` | completed | 273 / 3.38 GB | CUDA-MVS / GPU2 | 2,107.1 | 273/273 · 1 | 1.1422 | 11,360,768 | 480,810 / 46.2 MB |
| 9 | `544cebcc` | 梅林水库 · `1110_0916_009` | completed | 305 / 3.29 GB | CUDA-MVS / GPU2 | 2,406.0 | 305/305 · 1 | 1.0083 | 14,698,829 | 476,858 / 36.7 MB |
| 10 | `f7a99b15` | **高坑水库 · `1109_1421_012`** | completed | 319 / 3.89 GB | CUDA-MVS / GPU1 | **2,681.5** | **319/319 · 1** | **1.1204** | **14,260,982** | **472,485 / 34.3 MB** |
| 11 | `a32f346d` | 尾坑水库 · `1109_1135_009` | completed | 383 / 4.43 GB | CUDA-MVS / GPU2 | 2,831.3 | 383/383 · 1 | 1.0768 | 17,637,782 | 480,730 / 45.3 MB |
| 12 | `fd93dd6b` | 小尾水库 · `1109_0854_007` | completed | 589 / 7.10 GB | CUDA-MVS / GPU1 | 4,965.1 | 589/589 · 1 | 1.1504 | 27,188,368 | 477,720 / 58.9 MB |
| 13 | `299ef11c` | 丰城赣江万石联圩 · `1111_0905_001` | completed | 771 / 8.54 GB | CUDA-MVS / GPU2 | 6,822.7 | 771/771 · 1 | 1.1246 | 48,999,789 | 492,684 / 39.9 MB |
| 14 | `458cf3c0` | 梅林水库 · `1110_0843_008` | completed | 945 / 11.90 GB | CUDA-MVS / GPU3 | 17,138.0 | 943/945 · 1 | 1.0989 | 48,225,795 | 481,715 / 88.3 MB |
| 15 | `a89d4e48` | 梅林水库 · `1110_0843_007` | completed | 74 / 0.94 GB | CUDA-MVS / GPU0 | 908.1 | 74/74 · 1 | 0.8952 | 4,938,060 | 484,449 / 25.7 MB |
| 16 | `548ea05e` | **枫溪水库 · `1110_1126_011`** | completed | 984 / 12.35 GB | CUDA-MVS / GPU0 | **7,390.2** | **983/984 · 1** | **1.0487** | **46,055,900** | **499,634 / 110.5 MB** |
| 17–21 | `6e09beee` 等 5 项 | 枫溪2 / 万石联圩2 / 罗湖堤坝2 / 河南港 / 桐塘 | failed | 103–986 / 0.98–12.54 GB | CUDA-MVS / GPU0,1 | 23.6–145.7 | — | — | — | `Cannot process dataset` |

### 7.2 代码审计已定位的 6 项真实工程边界与缺陷

1. **5 个失败作业在 `dataset` 阶段即异常中断且缺失根因日志**：
   `gpu-workers/{0,1}/logs/engine.log` 显示全部 5 个失败作业均在 `23.6–145.7 s` 内停在 `ENOENT: open 'data/<jid>/images.json'`，且 `tasks.json` 的 `outputs` 为空、`jobs/<jid>/failure_log.txt` 缺失。`app/core.py:save_failure_log()` 目前只读 NodeODM `/task/<id>/output`，遇到此类早期崩溃拿不到具体原因，需补充兜底截取宿主机 `gpu-workers/<idx>/logs/engine.log` 尾部。
2. **OpenSfM 占全流程 `74%–78%` 耗时，仍是最大吞吐瓶颈**：
   高坑 `f7a99b15` `opensfm` 耗 `1,980.8 s`（`74.1%`），枫溪 `548ea05e` `opensfm` 耗 `5,734.4 s`（`77.6%`）；`config/settings.json` 中 `feature_extraction: "cpu"`，缺少 `pypopsift` GPU 特征提取。
3. **单图定位冷/热路径分裂与文档漂移**：
   `app/cesium.py`（L396–L492）已实现热态常驻 `_LocalizationWorker`（`localize_photo.py --serve` + `WarmState` 缓存），但工作台常规单图上传 `app/localization.py`（L86–L88）仍每次冷启动新子进程（白白多花 `~4 s` 重复加载 SuperPoint/LightGlue 与解码 GLB）；同时 `docs/NEW_PHOTO_LOCALIZATION.md` 仍停留在旧版 SIFT + Homography + `0.75 m` 描述，与现网 `crossday-mesh-pnp-3` 脱节。
4. **无 PPK/GCP 绝对高程检验与水面空洞离群点**：
   `app/inspection.py` L58 固定 `ppk_processed=False`，`quality.json` 显示 `has_gcp=false, absolute_accuracy_verified=false`；高坑 `f7a99b15` 地理点云受库岸水缘影响存在 `-79.202 m` 异常低点，DSM 水面存在三角面插值块。
5. **离线与前端脚本存在硬编码路径/坐标与外网瓦片依赖**：
   `scripts/render_review.py` L12 硬编码特定 `udocker` 容器 UUID 下的 `draco_decoder`、L101 硬编码 `8090` 任务路径；`enable_gpu.py` L4 与 `validate_gpu_pipeline.py` L23 硬编码历史任务 UUID；`static/satellite.js` L40 默认中心硬编码江西 `[115.34, 28.124]` 且依赖外网 Esri 瓦片（无内网瓦片回退）。
6. **无宿主开机自启与无 cgroup 硬件内存上限**：
   `scripts/supervise.py` 未接入 `systemd` 开机自启；`proot/udocker` 缺少 cgroup 硬内存限额，高分辨率 `detail` 档并发大航次仍存在 OOM 风险。

### 7.3 下一代工程演进路线

1. **容器迁移 Docker 并启用 GPU OpenSfM**：宿主机具备 Docker 条件后直接切换 `compose.yaml` + 官方 GPU ODM 镜像（带 `mem_limit` 硬限与 GPU SIFT/匹配），预计可将千图测区端到端耗时再压缩 `50%+`；
2. **统一单图定位热态常驻服务**：让 `app/localization.py` 复用 `cesium.py` 的 `_LocalizationWorker`（`WarmState` LRU 缓存），将工作台单图重定位响应时间由 `9–12 s` 压低至 `2–4 s`；
3. **补全失败日志兜底与点云离群裁剪**：在 `save_failure_log()` 接入 `engine.log` 尾部抓取，并在地理点云/DSM 后处理阶段加入水体掩膜与统计离群高程裁剪；
4. **接入真实 `geo.txt / gcp.txt` 与离线瓦片源**：面向测量级水利巡检验收场景，打通外部 PPK/控制点导入流程，并为 `satellite.js` 增加可配置的局域网/本地瓦片地址。

---
title: "模型拆解课：ABot、SAM 3、DA3 分别从照片里算出了什么？"
date: 2026-11-09
updated: 2026-12-08
summary: "结合真实源码快照拆解项目三大视觉基础模型 ABot-Recon (Pi3)、SAM 3 与 Depth Anything 3 (DA3 Nested Giant-Large)：从 ViT Patchify、2D/3D RoPE 与注意力张量账本，讲透局部点图对数深度解码与流式漂移、SAM 3 双层概率筛选与 19×19 膨胀、DA3 双塔嵌套对齐与 8 帧滑窗，以及道路尺度校正的坡道失效边界与置信度饱和实测剖析。"
tags: ["实习", "视觉模型", "三维重建"]
series: "internship"
order: 16
shortTitle: "模型原理与调用边界"
---

## 0. 不要把三个模型合成一句“提取特征”

很多初学者汇报流水线时，会把上游三个视觉基础模型笼统概括成“先用大模型提取特征和深度，再训 3DGS”。这种说法掩盖了整条链路最核心的工程接口。拆解模型的第一步，必须先把**谁输入什么、谁输出什么、在哪个坐标系里、有没有米制尺度、在下游训练里到底冻不冻结**全部画清：

- **ABot-Recon (Pi3)**：接收连续视频帧序列，通过流式滑动窗口输出逐像素**局部三维点图** `local_points`、**置信度** `confidence` 与**相机位姿** `camera_poses`；8826 的 `t04_cloud.py` 只取它的相对欧氏距离，弃用其全局位姿与原始射线方向，改用标定射线、道路尺度与外部轨迹重组环境点云。
- **SAM 3**：接收单帧 RGB 图像与文本概念提示（`road`、`sky`、`vehicle`、`car` 等），输出开放词汇实例级分数与逐像素二值掩膜；项目代码按优先级合并为单通道离散类别图，用来决定“哪些像素属于道路可定尺度、哪些动态物要排除、哪些天空要压透明”。
- **Depth Anything 3（DA3 Nested Giant-Large）**：接收多帧去畸变图像与相机内外参，通过“多视 AnyView 分支 + 单目 Metric 尺度分支”双塔嵌套，输出多视一致的**相机轴向 $Z$ 深度** `depth`、`conf` 与处理分辨率内参 `K`；8827 的 `e03_depth.py` 再用道路平面做逐组尺度校正，随后供 `e04_train.py` 作深度监督与远景初始化。

![视觉模型到几何接口的解释图](/notes/internship/figures/models.png)

先立清两条证据与运行边界：

1. **所有三个模型在 8826 与 8827 下游建图/高斯训练中均完全冻结**，分属各自独立的 Python 虚拟环境（如 `perception` 跑 SAM 3、`along_track` 跑 DA3、独立上游环境产出 ABot 离线点图）。8827 的 `e04` 反向传播只更新三维高斯、每帧曝光与天空贴图，梯度**从未回传**给 ABot、SAM 3 或 DA3。
2. **源码核验口径**：下文模型内部结构依据 `2026-11-07` 模型源码审查快照（`models-*.html`）与 `2026-11-10` 服务器 ABot 运行时快照（`8826-lesson/code/abot_*.html`）逐行核对；项目调用逻辑依据 `2026-11-09` 调用快照（`8827-e01/e03/e04` 与 `t04_cloud.py`）核对。模型默认配置、历史某次离线运行的覆盖参数与论文推荐配置三者可能不同，文中严格分开说明。

## 1. ViT 视觉底座：Patchify、预处理的 +2 行之谜与注意力张量账本

ABot-Recon 与 DA3 的视觉编码器都是 **DINOv2 ViT/14**（Patch 边长 $P = 14$，分别见 [abot_pi3.py 第 142–143 行](/notes/internship/code/models-abot_pi3.py.html#L142) 与 [da3_model.py 第 64 行](/notes/internship/code/models-da3_model.py.html#L64)）。要真正看懂后面两个模型的张量维度与显存瓶颈，必须先把 Patchify、预处理裁剪、旋转位置编码与注意力计算量全部算成明白账。

### Patchify 与真实输入分辨率的 Token 数量

一张输入张量为 $3 \times H \times W$ 的图像，被切分成互不重叠的 $P \times P$ 小块，每个小块经步长为 $P$、卷积核为 $P \times P$ 的线性投影（本质是把 $3 P^2$ 维局部像素拉直后乘权重矩阵）映射成 $d$ 维向量，称为一个图像 **token**。当 $H, W$ 均能被 $P$ 整除时，单帧图像 token 数为：

$$
N_{\text{patch}} = \frac{H}{P} \cdot \frac{W}{P}.
$$

代入项目真实尺寸（$P = 14$）：

| 模型与配置 | 输入高×宽 $(H\times W)$ | 网格尺寸 $(H/14 \times W/14)$ | 图像 Patch Token | 附加特殊 Token | 单帧总 Token $L$ |
|---|---|---|---:|---:|---:|
| ABot 0903 历史产物（`rec0903_hires`） | `420 × 756` | `30 × 54` | `1,620` | 5 个 `register_token` | **`1,625`** |
| ABot 开源发布默认（`abot_config.json`） | `280 × 504` | `20 × 36` | `720` | 5 个 `register_token` | **`725`** |
| DA3 默认推理（`e03_depth.py`） | `420 × 756` | `30 × 54` | `1,620` | 相机/全局 token | `1,620+` |
| DA3 显存回退（`process_res=504`） | `280 × 504` | `20 × 36` | `720` | 相机/全局 token | `720+` |

注意一个极易混淆的概念：**一个 ViT token 覆盖了 $14 \times 14 = 196$ 个输入像素**，它不是像素本身，更不是三维高斯。所有稠密几何预测最后都必须通过解码头（如 `LinearPts3d` 像素重排或 DPT 多尺度上采样）把低分辨率 token 网格还原回 $H \times W$ 像素网格。

### 预处理逆映射：源码揭秘 t04_cloud.py 里的 +2 行偏移

把 `1920 × 1080` 的原始 16:9 照片送进 $P = 14$ 的 ViT 时，宽高都必须凑成 14 的整数倍。打开 [abot_preprocessing.py 第 58–100 行](/notes/internship/code/models-abot_preprocessing.py.html#L58) 的 `preprocess_image()`，可以看到它采用**宽锁等比缩放 + 居中垂直裁剪/补边**策略，并把全部几何变换记录在 `FovTransform` 中（第 18–31 行）：

1. 先锁定目标宽度 `width`，按原图长宽比计算等比高度：`resized_height = round(source_height * width / source_width)`（第 68 行），用 `BICUBIC` 抗锯齿缩放到 `[resized_height, width]`；
2. 若 `resized_height > height`，从顶部裁去 `crop_top = round((resized_height - height) * 0.5)` 行，从底部裁去 `crop_bottom = resized_height - height - crop_top` 行（第 76–79 行）；若更矮，则用 ImageNet 均值 `(0.485, 0.456, 0.406)` 上下补边（第 80–86 行）。

把 0903 原图 `1920 × 1080` 与历史高清目标 `420 × 756` 代入这三行代码：

$$
\text{resized\_height} = \operatorname{round}\!\left(1080 \times \frac{756}{1920}\right) = \operatorname{round}(425.25) = 425,
$$

$$
\text{crop\_top} = \operatorname{round}((425 - 420) \times 0.5) = \operatorname{round}(2.5) = 2, \qquad \text{crop\_bottom} = 5 - 2 = 3.
$$

因为 Python 3 的 `round()` 采用**向偶数舍入（银行家舍入）**，`round(2.5)` 精确等于 **2** 而不是 3！这就从源码第一性原理彻底解释了为什么 8826 的 [t04_cloud.py 第 29 行](/notes/internship/8826-lesson/code/t04_cloud.py.html#L29) 在反算原片像素坐标时必须写 `v = (ii + 2 + 0.5) * (1080.0 / 425.0) - 0.5`——那个神秘的 `+2` 不是手工调参经验值，正是 `preprocess_image()` 顶部裁掉的 2 行！

*顺带注意 [abot_preprocessing.py 第 98–99 行](/notes/internship/code/models-abot_preprocessing.py.html#L98) 的一段珍贵注释：双三次缩放后允许保留微小的边界过冲（未再次 clamp 到 `[0,1]`），因为强行截断会改变长程流式位姿连乘的数值轨迹。可见推理预处理细节直接牵动下游几何精度。*

### 2D RoPE 与 3D RoPE：把时空相对位置编进内积

纯注意力本身对 token 排列顺序不敏感，必须注入位置编码。传统 ViT 把可学习位置向量直接加到特征上，换分辨率时插值生硬；而 ABot-Recon 采用**旋转位置编码（Rotary Position Embedding, RoPE）**，把位置坐标变成对查询向量 $\mathbf q$ 与键向量 $\mathbf k$ 施加的正交平面旋转。

以一对维度 $(q_{2m}, q_{2m+1})$ 与一维坐标 $p$、角频率 $\omega_m$ 为例，旋转矩阵为：

$$
R_m(p) = \begin{bmatrix} \cos(p\omega_m) & -\sin(p\omega_m) \\ \sin(p\omega_m) & \cos(p\omega_m) \end{bmatrix}.
$$

利用正交矩阵性质 $R_m(p_i)^T R_m(p_j) = R_m(p_j - p_i)$，旋转后的点积**只依赖相对位置差** $p_j - p_i$：

$$
\left\langle R_m(p_i)\mathbf q_i,\ R_m(p_j)\mathbf k_j \right\rangle = \mathbf q_i^T R_m(p_j - p_i)\mathbf k_j.
$$

在真实源码中，ABot 对单帧空间与跨帧时空做了明确区分：

- **基础 `Pi3` 与帧内块**（[abot_pi3.py 第 151–155 行](/notes/internship/code/models-abot_pi3.py.html#L151)）：采用 `RoPE2D(freq=100)`，把每个注意力头 $d_k = 64$ 维一分为二，一半编码 patch 行号 $y$，一半编码 patch 列号 $x$；前 5 个寄存器 token 的 2D 坐标设为 `(0, 0)`，图像 patch 坐标整体 `+1` 错开（第 462–465 行）。
- **流式 `ABotReconNetwork` 的跨帧全局块**（[abot_model.py 第 99–104 行](/notes/internship/8826-lesson/code/abot_model.py.html#L99)、[abot_network.py 第 123–147 行](/notes/internship/8826-lesson/code/abot_network.py.html#L123)）：升级为 `RoPE3D`，显式把单个头的 $d_k = 1024 / 16 = 64$ 维按 `fhw_dim = [20, 22, 22]` 切分（$20 + 22 + 22 = 64$），分别编码**帧序号 $f$（时间）、行号 $h$、列号 $w$**，使跨帧注意力能够感知“两张图隔了几帧、对应特征移动了多少像素”。

### Scaled Dot-Product Attention 逐层张量维度与计算量对比

给定序列长度 $S$、通道维度 $d$ 的 token 矩阵 $X \in \mathbb R^{S \times d}$，多头注意力把通道均分为 $h$ 个头（每头维度 $d_k = d/h$）。对第 $m$ 个头线性投影得 $Q_m = X W_Q^{(m)},\ K_m = X W_K^{(m)},\ V_m = X W_V^{(m)} \in \mathbb R^{S \times d_k}$：

$$
\operatorname{Attention}(Q_m, K_m, V_m) = \operatorname{softmax}\!\left(\frac{Q_m K_m^T}{\sqrt{d_k}} + M\right) V_m.
$$

为什么要除以 $\sqrt{d_k}$？假设 $\mathbf q, \mathbf k \in \mathbb R^{d_k}$ 各分量独立、零均值、单位方差，则点积 $\mathbf q^T \mathbf k = \sum_{c=1}^{d_k} q_c k_c$ 的方差恰好等于 $d_k$（如 $d_k = 64$ 时标准差达 8）。如果不除以 $\sqrt{d_k}$，点积幅值过大会把 $\operatorname{softmax}$ 推入近乎 0/1 的平坦饱和区，梯度几乎消失；除完 $\sqrt{d_k}$ 后方差重归 1。$M$ 是注意力掩码，把禁止访问的位置（如因果流式模式下尚未到来的未来帧）设为 $-\infty$，经 $\operatorname{softmax}$ 后权重严格归零。

**小手算：** 若某查询对两个键经 $\operatorname{softmax}$ 后的权重为 $(0.8,\ 0.2)$，对应的值向量为 $(1, 0)$ 与 $(0, 2)$，则输出为 $0.8(1,0) + 0.2(0,2) = (0.8,\ 0.4)$。注意力不是复制某个像素，而是在高维特征空间里按语义/几何相关性加权融合多处上下文。

现在算一笔决定架构设计的**计算量与显存硬账**。取 ABot large 配置（$d = 1024,\ h = 16,\ d_k = 64$）与高清 `420 × 756`（单帧 $L = 1625$ tokens）：

| 注意力模式 | 序列长度 $S$ | 单层单头注意力矩阵元素数 | 相比 12 帧帧内倍数 | FP16 单头矩阵体积（不计 Flash 分块） |
|---|---:|---:|---:|---:|
| 12 帧**帧内**自注意力（每帧独立） | $12 \times (1625)$ | $12 \times 1625^2 = 31{,}687{,}500$ | $1.0\times$ | 约 63 MB |
| 12 帧**跨帧全局**自注意力（局部窗） | $12 \times 1625 = 19{,}500$ | $19{,}500^2 = 380{,}250{,}000$ | **$12.0\times$** | 约 761 MB |
| 1000 帧无滑窗**全序列全局**注意力 | $1.625 \times 10^6$ | $2.641 \times 10^{12}$ | **$83{,}333\times$** | **约 5.28 TB** |

因为全局自注意力的时间与空间复杂度是序列长度的平方 $O(N^2 L^2)$，面对 0903 长达 8778 帧的巡检录像，任何显存都绝无可能对全片做一次性全局注意力。这就是 ABot 必须把跨帧注意力限制在固定局部滑动窗口（如 12 帧）、DA3 必须切成 8 帧滑窗分组推理的底层数学原因。

## 2. ABot-Recon (Pi3) 深度拆解：交替解码器、三预测头与流式漂移

![帧 3540 的真实 ABot 局部点图与置信度分布](/notes/internship/8826-lesson/pointmap.png)

*8826 真实保存的帧 3540 ABot 局部点图可视化：左图为点图欧氏距离，右图为 `confidence.pt` 分布，可见天空与物体边界置信度显著偏低。*

ABot-Recon 的核心主干继承自 `Pi3`（[models-abot_pi3.py.html](/notes/internship/code/models-abot_pi3.py.html#L85)），并由子类 `ABotReconNetwork`（[abot_network.py.html#L55](/notes/internship/8826-lesson/code/abot_network.py.html#L55)）与发布封装 `ReleasedABotReconModel`（[abot_model.py.html#L67](/notes/internship/8826-lesson/code/abot_model.py.html#L67)）加上流式 KV 缓存、3D RoPE、逐层门控与相邻相对位姿头。

### 完整前向张量流（以 420×756 高清输入为例）

跟着 `Pi3.forward()`（[abot_pi3.py 第 564–686 行](/notes/internship/code/models-abot_pi3.py.html#L564)）把每一层的张量形状画透：

```text
输入图像 imgs: [B, N, 3, 420, 756] (值域 [0, 1])
   │  ImageNet 均值/标准差归一化 (L576)
   │  合并 B*N 送入 DINOv2 ViT-L/14 编码器 (L142, L585)
   ▼
x_norm_patchtokens: [B*N, 1620, 1024]
   │  头部拼接 5 个可学习 register_token (L214, L450-455)
   ▼
hidden: [B*N, 1625, 1024]
   │  进入 36 层交替 BlockRope 解码器 (dec_embed_dim=1024, 16头, mlp_ratio=4, L173-208)
   │    ├─ 偶数层 i=0,2,...,34 (18层): reshape -> [B*N, 1625, 1024]  帧内 Self-Attention (2D RoPE)
   │    └─ 奇数层 i=1,3,...,35 (18层): reshape -> [B, N*1625, 1024]  跨帧 Global Self-Attention
   │          (发布版替换为 StreamingFlashAttention + RoPE3D + 12帧局部KV窗 + 全36层 gate_proj)
   │  收集末两层 (第 35 层帧内 + 第 36 层全局) 沿通道拼接 (L534-537)
   ▼
fused: [B*N, 1625, 2048]
   ├──► point_decoder (2048→1024) + point_head (LinearPts3d, 丢弃前5个register) ──► local_points [B,N,420,756,3]
   ├──► conf_decoder  (2048→1024) + conf_head  (LinearPts3d, 丢弃前5个register) ──► conf logits  [B,N,420,756,1]
   └──► camera_decoder(2048→512)  + AdjacentPoseHead (保留前5个register!)       ──► camera_poses [B,N,4,4]
```

看三个极容易忽略的架构细节：

1. **为什么末两层要拼接（`L534–537`）？** 第 35 层（索引 34，偶数层）刚做完单帧精细空间整合，第 36 层（索引 35，奇数层）刚做完跨帧全局几何对齐；两者拼成 `2048` 维同时送进下游预测头，兼顾高频局部边界与跨帧一致性。
2. **所有预测头都显式关闭低精度混合精度（`L625`）**：尽管主干在 `bf16` 下计算加速（[abot_config.json 第 8 行](/notes/internship/code/models-abot_config.json.html#L8)），进入 `point_head`、`conf_head` 与 `camera_head` 前统一 `with torch.amp.autocast(device_type="cuda", enabled=False)` 并 `.float()` 转回 **FP32**，防止指数深度解码与旋转矩阵连乘在 `bf16` 的 7 位尾数下发生明显量化失真。
**3. 三个预测头的激活函数与物理含义完全不同：**

**局部点图头（`point_head`，`L229, L627–632`）。** `LinearPts3d` 把每个 1024 维 patch token 线性投影到 $3 \times 14 \times 14 = 588$ 维再做像素重排，还原出 `[B, N, H, W, 3]` 的原始输出 $(a, b, \ell)$。它**没有**把三个无约束实数直接当 $(X, Y, Z)$，而是调用 [depth_from_log_z](/notes/internship/8826-lesson/code/abot_depth_utils.py.html#L8) 做截断指数映射（发布版上限 `point_z_log_max = 10.0`，见 [abot_model.py 第 94 行](/notes/internship/8826-lesson/code/abot_model.py.html#L94)，即 $z_{\max} = e^{10} \approx 22026.47$）：

$$
z = \exp\!\left(\min(\ell,\ \ell_{\max})\right), \qquad \mathbf P_{\text{local}} = (a z,\ b z,\ z)^T.
$$

这种“归一化方向 $(a,b)$ × 指数正深度 $z$”的参数化天然保证了 $z > 0$（绝不会把点预测到相机背后），而且 $\ell$ 的均等误差对应深度的等比例相对误差，贴合透视几何规律。**用帧 3540 真实 B 点核对：** [8826 测量表](/notes/internship/8826-lesson/measurements.json) 保存的 B 点 `local_points = (-0.561319, 0.073868, 1.478503)`。反算回点图头原始三通道，正是 $a = -0.379653$、$b = 0.049962$、$\ell = \ln(1.478503) = 0.391030$；注意模型自带的射线方向 $(a,b,1)$ 与真实标定去畸变方向 $(-0.4852, 0.0626, 1)$ 有明显偏离（模型不知道你的真实焦距和镜头畸变，导致点图整体“胀大且各向不一”，见 `t04_cloud.py#L7`），所以项目**弃用模型方向**，只取模型点欧氏范数 $r_m = \|\mathbf P_{\text{local}}\|_2 = 1.583194$，再乘以路面尺度 `9.148392` 得到 `14.4837 m`，沿标定单位射线重投！

**置信度头（`conf_head`，`L303–304, L634–638`）。** `conf_decoder` 是 `point_decoder` 的深拷贝，`conf_head` 输出 1 通道原始 **logit**；真正的 `torch.sigmoid(logits)` 发生在推理封装层 [abot_model.py 第 198 行](/notes/internship/8826-lesson/code/abot_model.py.html#L198)，因此保存下来的 `confidence.pt` 值域严格落在 $(0, 1)$。核对帧 3540 实测分位数 `[4.44e-6, 0.0577, 0.2697, 0.5197, 0.6776]`，完全印证经过了 `sigmoid`。

**相机位姿头（`camera_head`，`L234–255, L642–657`）。** 基础 `Pi3` 使用绝对位姿头 `CameraHead`；而发布版 ABot-Recon 切换为 `camera_pose_mode = "relative_adjacent"` 的 `AdjacentPoseHead`（[abot_model.py 第 14–26、92–93 行](/notes/internship/8826-lesson/code/abot_model.py.html#L14)），特意保留前 5 个寄存器 token 一起送入位姿头（`abot_pi3.py#L644–648`），预测相邻帧相对旋转（四元数 + 窗口 10 帧、上限 $\pm 2^\circ$ 的时序旋转精修）与平移向量，在线累乘得到 `camera_poses`，再用 `torch.einsum` 把 `local_points` 变换成世界 `points`（`L667–671`）。同时注意发布版将 `use_global_points` 设为 `False`（`abot_model.py#L84`），全局点始终由 `local_points` 经 `camera_poses` 刚体变换得到，而不是另开一条直接回归世界坐标的 `global_point_head`。

### 流式 KV 缓存、稀疏稠密输出与 8826 过滤漏斗

在超长视频推理中，ABot-Recon 还做了两项关键的显存与磁盘工程设计，直接影响下游消费方式：

1. **Paged KV 与 `dense_output_indices` 按需解码**（[abot_network.py 第 1271–1382 行](/notes/internship/8826-lesson/code/abot_network.py.html#L1271)、[abot_model.py 第 44–51 行](/notes/internship/8826-lesson/code/abot_model.py.html#L44)）：运行时优先检测 FlashInfer 是否可用（`attention_backend="auto"` 时优先选 `paged`，否则回退到 PyTorch `sdpa`）。面对 8778 帧长视频，如果每一帧都保存 `420 × 756 × 3` 的 float32 点图，仅 `local_points.pt` 就要占超过 **33 GB**！因此 `inference_stream_iter()` 支持传入 `dense_output_indices`：视频仍逐帧进入主干和位姿头维持连续轨迹与 KV 记忆，但**非指定帧直接走 `_forward_frame_camera_only()` 跳过点图头与置信头**（`L1353–1363`）。0903 的 `rec0903_hires` 正是按约每 5 帧取 1 帧共保存了 1759 个稠密帧——这就是为什么查业务帧 3540 时必须先在 `dense_output_indices` 中查得张量下标 `708`，绝不能拿 `3540` 直接切片！
2. **从模型点图到 8826 环境点云的真实过滤漏斗**（[t04_cloud.py 第 88–112 行](/notes/internship/8826-lesson/code/t04_cloud.py.html#L88)）：并非 `local_points` 里所有像素都直接进入点云瓦片。以帧 3540 为例，全帧共 $420 \times 756 = 317{,}520$ 个模型像素：
   - 先剔除低置信（`cf <= 0.10`）、3×3 邻域深度跳变边缘（`max(Z) - min(Z) >= 0.06 * Z`，过滤前景物体与背景之间的插值拉丝飞点）、膨胀车辆掩膜 `veh`、欧氏距离超出 `1.5–42 m` 及车体高度超出 `-0.35–30 m` 的点，剩余 **`190,110`** 个候选点；
   - 再按去回程轨迹近邻归属裁剪，并主动**挖掉已被高分辨率正射底图覆盖的路面及贴地碎点**（高度 `< 0.08 m` 且在正射覆盖区内），最终该帧只有 **`102,674`** 个点（占全帧约 32.3%）进入 6 cm 体素去重与 0.4 m 粗体素孤立噪点剔除（[8826 测量表](/notes/internship/8826-lesson/measurements.json)）。这也是网页里“环境点云缺少路面”的真实原因——那是分工设计，不是 ABot 没建出路面。

### 为什么“流式窗口/滑动记忆”不是无限全局一致性？

翻开 [abot_config.json 第 7 行](/notes/internship/code/models-abot_config.json.html#L7) 和 [abot_config.py 第 36 行](/notes/internship/8826-lesson/code/abot_config.py.html#L36)，你会看到一句硬校验：`local_window_frames == 12`（“The released model requires a 12-frame local window”）。在 [abot_network.py 第 213–262 行](/notes/internship/8826-lesson/code/abot_network.py.html#L213) 的 `_postprocess_stream_carry()` 中，流式推理步进时只保留局部窗口内（或经压缩打包）的 KV 缓存，窗口之外的旧帧全分辨率键/值被丢弃以保证显存 $O(1)$ 有界。

这带来两个无法靠“模型更大”自动消除的几何后果：

$$
T_{0 \leftarrow t} = T_{0 \leftarrow t-1}\,\Delta T_{t-1 \leftarrow t}, \qquad s_t = s_{t-1}(1 + \varepsilon_t).
$$

1. **相对位姿连乘漂移**：每一步相邻帧旋转误差只要有微小的系统偏置 $\delta\theta = 0.05^\circ$，经过 1000 帧（约 3 分钟巡检）连乘后，累计航向偏角就可达 **$50.0^\circ$**，整条道路画成大弧线。
2. **流式尺度随机游走与多窗跳变**：由于第 $t$ 帧只能看到前 11 帧的上下文，看不见第 0 帧的绝对尺度锚点，哪怕每步相对尺度仅有 $+0.2\%$ 的系统漂移，经过 100 步累计尺度就膨胀成 $(1.002)^{100} \approx 1.221$（**+22.1%**）；若用多段窗口离线拼合，相邻窗口交界处还会出现明显的尺度台阶。

虽然 [abot_api.py 第 145–163 行](/notes/internship/8826-lesson/code/abot_api.py.html#L145) 配套提供了基于 DINO-SALAD 描述子的离线回环修正 `refine_trajectory`，但城市单向直线道路几乎没有重访回环，纯视觉流式模型仍然无法锁死米制尺度与绝对经纬度。这正是 8826 的 `t04_cloud.py` 坚决不用 ABot 全局 `points`、改用外部 GNSS+VO 位姿图和逐帧道路平面尺度的根本原因。

*版本核验提醒：当前审查的开源发布默认分辨率为 `280 × 504`、`local_window_frames = 12`；而服务器上已保存的 0903 点图产物 `rec0903_hires` 为 `420 × 756`、1759 个 `dense_output_indices`（约每 5 帧输出 1 帧稠密点图）。因为该产物目录的 `metadata.json` 未记录启动命令行与权重哈希，不能把当前发布默认配置直接等同于当年生成 `rec0903_hires` 的全部参数。*

## 3. SAM 3 深度拆解：二次缩放、双层概率判断与 19×19 膨胀

![SAM 输出经过项目合并后的标签可视化](/notes/internship/media/3540-labels.jpg)

*帧 3540 经 SAM 3 推理与项目优先级合并后的语义标签叠加预览。叠加图用于直观展示分类边界，原始标签保存在单通道 uint8 PNG（值 0–3）。*

很多同学看 [e01_masks.py](/notes/internship/code/8827-e01_masks.py.html#L26) 时只记住“缩到 960×540、阈值 0.4”，却没发现图像在进入网络前实际上经历了**两次缩放**，而最终的 0/1 像素掩膜背后藏着**两层完全不同的概率阈值**。把 [e01_masks.py](/notes/internship/code/8827-e01_masks.py.html#L11) 与 [models-sam3_processor.py.html](/notes/internship/code/models-sam3_processor.py.html#L17) 拼起来读，整条链路一目了然：

### 第一步：图像二次缩放与单次编码复用

1. **项目外层降采样**（[e01_masks.py 第 26–27 行](/notes/internship/code/8827-e01_masks.py.html#L26)）：读入 `1920 × 1080` 去畸变图，先用 `cv2.INTER_AREA` 缩半到 `960 × 540`，并由 BGR 转 RGB 送给 `pred.set_image()`。
2. **SAM 3 处理器内部缩放与归一化**（[sam3_processor.py 第 17–28、42–59 行](/notes/internship/code/models-sam3_processor.py.html#L17)）：`Sam3Processor.set_image()` 把 `(540, 960)` 记作 `original_height / original_width`，再通过 `v2.Resize(size=(1008, 1008))` 统一拉成 **`1008 × 1008`** 正方形，按均值 `[0.5, 0.5, 0.5]`、标准差 `[0.5, 0.5, 0.5]` 归一化到 `[-1, 1]`，最后执行视觉主干 `self.model.backbone.forward_image(image)`，将图像特征缓存在 `state["backbone_out"]`。

为什么这样设计高效？因为 8827 对同一张照片要连续问 **10 个文本概念**（`e01_masks.py#L11`：`road`, `sky`, `vehicle`, `car`, `truck`, `bus`, `person`, `pedestrian`, `bicycle`, `motorcycle`）。每次调用 `set_text_prompt()`（[sam3_processor.py 第 114–126 行](/notes/internship/code/models-sam3_processor.py.html#L114)）只重新编码短文本、替换 `language_features` 并执行轻量级跨模态解码 `_forward_grounding(state)`，**图像主干每帧只跑一次**！

### 第二步：源码里的两层概率判断（实例过滤 vs 像素阈值）

打开 [sam3_processor.py 第 192–222 行](/notes/internship/code/models-sam3_processor.py.html#L192)，`_forward_grounding()` 返回候选框 `pred_boxes`、候选分类 logit `pred_logits`、候选掩膜 logit `pred_masks` 以及图像级存在性 logit `presence_logit_dec`，随后依次过两道截然不同的门槛：

**第一层：实例级联合置信度过滤（`L195–202`）。**

$$
\begin{aligned}
p_{\text{inst}, k} &= \sigma(\text{logit}_{\text{obj}, k}) \cdot \sigma(\text{logit}_{\text{presence}}), \\
\text{keep}_k &= \mathbb I\!\left(p_{\text{inst}, k} > \tau_{\text{conf}}\right).
\end{aligned}
$$

为什么要把候选查询分乘上整图的 `presence_score`？因为在开放词汇检测器里，即使画面里根本没有公交车（`bus`），固定的对象查询（object queries）中仍可能有一个对某辆厢式货车给出较高的局部匹配分（例如 $\sigma(\text{logit}_{\text{obj}}) = 0.75$）。如果此时图像级存在判别头给出 $\sigma(\text{logit}_{\text{presence}}) = 0.45$（“画面大概率没公交车”），两者相乘得 $0.75 \times 0.45 = 0.3375 < 0.4$，虚警实例立刻被拦截；反之若场景确实有车（`presence_score = 0.80`），乘积 $0.75 \times 0.80 = 0.60 > 0.4$ 得以保留。`Sam3Processor` 默认阈值是 `0.5`，而 `e01_masks.py#L12` 通过 `model_confidence_threshold = 0.4` 将其略微放宽以提高车辆与行人召回率。

**第二层：像素级掩膜上采样与二值化（`L212–220`）。**

只对通过第一层筛选的实例掩膜 `out_masks`，先用 `bilinear`（`align_corners=False`）插值回 `(540, 960)`，再过 `sigmoid()` 变成逐像素概率，最后以 **`> 0.5`** 二值化（`state["masks"] = out_masks > 0.5`）。**务必分清：`0.4` 是实例级去留门槛，`0.5` 才是像素级掩膜边界门槛！**

### 第三步：类别覆盖优先级、最近邻放大与 19×19 膨胀的几何原因

拿到每个提示词的一组实例掩膜后，[e01_masks.py 第 13–19、28–32 行](/notes/internship/code/8827-e01_masks.py.html#L13) 执行三步后处理：

1. **同类并集与覆盖优先级**：对每个提示词下所有保留实例取布尔并集 `union()`；按列表顺序写入单通道标签图 `lab`：
   - **动态物（标签 2）无条件覆盖一切**：`if v == 2: lab[m] = 2`（第 30 行）；
   - **道路（标签 1）与天空（标签 3）只填未分配像素**：`else: lab[m & (lab == 0)] = v`（第 31 行）。因为 `road` 排在 `sky` 前，地平线附近若两者有微小重叠，优先归道路；随后全部 8 个车/人/骑行提示都能把道路或天空改写成动态物 2。
2. **必须用最近邻（`INTER_NEAREST`）放大回 `1920 × 1080`（第 32 行）**：因为 0、1、2、3 是离散名义类别编码而非连续灰度值。如果误用双线性插值，道路（1）与天空（3）的交界处会被平均出 `(1 + 3) / 2 = 2`——凭空造出一圈“动态车辆”幽灵边界！
3. **8826 与 8827 下游的进一步形态学补救**：
   - 在 8826 上游（[common.py 第 263–295 行](/notes/internship/8826-lesson/code/common.py.html#L263)），因为 SAM 3 的 `road` 提示常把近处大块白色箭头与宽标线抠成“非路面”，`load_label()` 专门把另跑的 `road marking` 掩膜中与道路接触的连通域并回道路，`clean_label()` 填掉路面内部小洞，`vehicle_mask(grow=5, down=14)` 则把车辆掩膜四周扩 5 px、**向下多扩 14 px** 盖住随车移动的车底阴影。
   - 在 8827 训练加载器（[e04_train.py 第 38 行](/notes/internship/code/8827-e04_train.py.html#L38)）中，全分辨率（`down=1`）下对动态掩膜执行 **`19 × 19` 正方形膨胀**（半径 9 像素：`2 * (9 // A.down) + 1 = 19`）。

![帧 3484 的原始语义类别与 e04 膨胀后的实际监督权重](/notes/internship/8827-lesson/labels-weights.png)

*帧 3484 真实对照：左为 `work/masks/003484.png`（四类像素数分别为其他 792,652、道路 494,488、动态物 595,652、天空 190,808）；右为经 19×19 动态膨胀、1032 行以下引擎盖排除与天空置零后的实际深度监督权重。帧 3540 同口径四类像素数为其他 1,147,852、道路 599,000、动态物 1,304、天空 325,444。*

**为什么 `e04` 非要做高达 `19 × 19` 的动态物膨胀？** 三个叠加的物理原因决定必须留出 9 像素安全缓冲带：

1. `960 × 540` 最近邻放大到 `1920 × 1080`，掩膜边缘天然带着 2 像素宽的锯齿台阶；
2. 移动车辆在曝光时间内的运动模糊、车身边缘高光反光以及半透明车窗边缘，常常被紧贴轮廓的掩膜漏出 3–5 像素；
3. 车轮接地处和底盘投影在地面上的暗影属于“跟随车移动的动态现象”，但 SAM 3 往往把它归进路面（标签 1）；如果不向外扩张一圈剔除，静态 3DGS 优化器会在每一帧看到不同位置的车影，被迫在路面上长出一串发黑的悬浮高斯（Floaters）去强行拟合矛盾的颜色。

同时也要看清 SAM 3 的两大边界：第一，膨胀 9 像素会顺带吃掉车辆边缘一小圈真实静态背景监督；第二，**SAM 3 是单帧语义分类器，不估计速度也不保留跨帧 ID**——路边静止停放的汽车也会被打上“动态物 2”标签而被排除，它绝不等于已经完成了动态车辆跟踪与运动重建。

## 4. Depth Anything 3 (DA3 Nested Giant-Large) 深度拆解：双塔嵌套与 8 帧滑窗

![帧 3540 已保存的 DA3 深度可视化](/notes/internship/media/3540-depth.jpg)

*帧 3540 保存的 DA3 相机轴向 $Z$ 深度可视化（1–150 m 对数映射，原始数组为 `420 × 756` float16，实测最小 4.34 m、中位 18.59 m、最大 107.94 m）。*

8827 所用的权重名称是 `DA3NESTED-GIANT-LARGE`（官方仓库见 [Depth-Anything-3](https://github.com/ByteDance-Seed/Depth-Anything-3) 与 [API 文档](https://github.com/ByteDance-Seed/Depth-Anything-3/blob/main/docs/API.md)）。为什么一个模型名字里同时出现 `NESTED`、`GIANT` 和 `LARGE`？打开 [da3_nested_config.yaml](/notes/internship/code/models-da3_nested_config.yaml.html#L1) 与 [da3_model.py 第 308–442 行](/notes/internship/code/models-da3_model.py.html#L308) 就能看穿它的双塔真身。

### 双塔结构：多视 AnyView 分支 + 单目 Metric 分支

`NestedDepthAnything3Net` 内部同时实例化了两个独立的 `DepthAnything3Net` 网络（[da3_model.py 第 333–334 行](/notes/internship/code/models-da3_model.py.html#L333)）：

1. **多视 AnyView 主分支 `self.da3`（`da3-giant`，[da3_model.py 第 100–153 行](/notes/internship/code/models-da3_model.py.html#L100)）**：
   - 输入多帧图像张量 `x[B, N, 3, H, W]`，以及可选的相机外参 `extrinsics[B, N, 4, 4]`（`w2c` 矩阵）与内参 `intrinsics[B, N, 3, 3]`。
   - **相机条件化（`L126–134`）**：当外部传入相机位姿时，在 FP32 下运行 `cam_token = self.cam_enc(extrinsics, intrinsics, (H, W))`，把已知的相机姿态和内参编成条件 token 注入 DINOv2 多视主干，使跨帧自注意力能够利用多视几何基线对齐结构。
   - 主干输出多尺度中间层特征，送入 DPT / DualDPT 稠密预测头（`L140, L205–209`）逐步融合粗细特征并上采样，得到多视几何一致的深度 `output.depth` 与置信图 `output.depth_conf`；再经 `cam_dec`（或射线位姿分支 `use_ray_pose`，`L141–144, L181–228`）解码出网络对应的 `extrinsics` 与 `intrinsics`。
   - **理解 DPT 多尺度还原的本质**：DINOv2 主干的空间粒度只有 $30 \times 54$（每格 $14\times 14$ 像素）。DPT 预测头从主干的多个浅层与深层分别抽出 token 序列，重排为二维特征图后，通过不同倍率的反卷积/跨步卷积构造多尺度特征金字塔，再自顶向下逐级融合上采样恢复到 $420 \times 756$。深层粗特征提供全局遮挡与大尺度布局，浅层细特征补齐电线杆、路牌和树冠边缘——但这也意味着**输出分辨率 $420 \times 756$ 是解码器融合插值的结果，并不代表每个像素都拥有独立的激光级测距精度**。
   - **为什么不用 DA3 自带的 3DGS 头（`L81–98, L230–284`）？** `DepthAnything3Net` 源码里确实预留了 `gs_head` 与 `gs_adapter`（开启 `infer_gs=True` 时可单次前馈吐出高斯参数）。但在长达数公里、包含数百帧的真实道路场景里，8 帧前馈高斯缺乏跨窗全局曝光统一与百米级长程遮挡融合，边缘拖影与跨窗接缝明显；因此 8827 保持 `infer_gs=False`，只消费 DA3 稳健的 `depth / conf / K`，把三维高斯建模交给 `e04_train.py` 在 240 m 训练块上用 1 万步多帧可微渲染联合优化。
   - **核心局限**：多视分支擅长把同一组 8 帧的相对几何形状做一致，但它的绝对长度尺度仍带有一个全局未知缩放因子。
2. **单目 Metric 尺度分支 `self.da3_metric`（`da3metric-large`，[da3_model.py 第 365 行](/notes/internship/code/models-da3_model.py.html#L365)）**：
   - 注意看第 365 行的真实调用：`metric_output = self.da3_metric(x)`——它**只接收图像 `x`，不接收外参和内参**！
   - 它依靠大规模真实米制深度数据学到的语义先验（例如常见车道宽、汽车长宽高、行人与建筑高度），逐帧给出带米制尺度的参考深度 `metric_output.depth` 以及天空分割概率 `metric_output.sky`。

### Nested 内部三步嵌套对齐（逐行核对 `da3_model.py`）

双塔各自前向推理完成后，`NestedDepthAnything3Net.forward()`（[da3_model.py 第 368–372 行](/notes/internship/code/models-da3_model.py.html#L368)）不是把两张深度图傻瓜平均，而是依次执行三步精确几何对齐：

**Step A：内参焦距尺度换算 `_apply_metric_scaling()`（`L374–383`）。** 单目深度网络是在规范化等效焦距下训练的；如果当前镜头的焦距更长或更短，物体在画面中占的像素大小会成比例变化，单目网络会据此高估或低估绝对距离。此步用 `output.intrinsics` 对 `metric_output.depth` 执行焦距尺度补偿。

**Step B：高置信非天空区的最小二乘标量对齐 `_apply_depth_alignment()`（`L385–416`）。**

1. 用单目分支输出的 `metric_output.sky`（阈值 `0.3`）得到非天空掩膜 `non_sky_mask`（`L390`）；
2. 在非天空像素中随机抽取最多 10 万个 `output.depth_conf` 样本计算中位数 `median_conf`，结合两分支深度一致性筛出可靠对齐区 `align_mask`（`L396–403`）；
3. 设可靠区 $\mathcal A$ 内 AnyView 相对深度为 $d_i$、Metric 参考深度为 $m_i$，求解单标量最小二乘问题（`L406–408`）：

$$
\begin{aligned}
\min_{s}\sum_{i\in\mathcal A}(s\,d_i - m_i)^2 \quad&\Longrightarrow\quad 2\sum_{i\in\mathcal A} d_i(s\,d_i - m_i) = 0, \\
s^* &= \frac{\sum_{i\in\mathcal A} d_i m_i}{\sum_{i\in\mathcal A} d_i^2}.
\end{aligned}
$$

4. **深度与外参平移同步缩放（`L411–412`）**：

$$
\begin{aligned}
\text{output.depth} &\leftarrow s^* \cdot \text{output.depth}, \\
\text{output.extrinsics}[:, :, :3, 3] &\leftarrow s^* \cdot \text{output.extrinsics}[:, :, :3, 3].
\end{aligned}
$$

为什么外参平移也必须乘同一个 $s^*$？因为场景整体放大 $s^*$ 倍时，相机基线平移必须同步放大 $s^*$ 倍，所有三维点在各视角下的重投影像素坐标才严格保持不变。

**手算验证：** 设 4 个对齐像素的 AnyView 深度 $d = (2, 4, 6, 8)$，Metric 参考深度 $m = (3.1, 5.9, 9.2, 11.8)$，则 $\sum d_i m_i = 6.2 + 23.6 + 55.2 + 94.4 = 179.4$，$\sum d_i^2 = 4 + 16 + 36 + 64 = 120$，解得 $s^* = 179.4 / 120 = 1.495$，缩放后深度 $(2.99, 5.98, 8.97, 11.96)$ 贴近度量参照同时完整保留了多视分支的局部几何形状。

**Step C：天空深度封顶 `_handle_sky_regions()`（`L418–442`）。** 抽样计算非天空区域缩放后深度的 99% 分位数，与默认上限 `sky_depth_def = 200.0` 取较小值，把天空像素的深度统一改写为该上限并赋予高置信（`L435–440`）。这就直接揭开了 8827 课堂笔记里帧 3484 天空点 D 的深度恰好是常数 **`64.5 m`** 的谜底——那既不是天空的物理距离，也不是随机噪声，而是该 8 帧组非天空深度的 P99 封顶值！

### `e03_depth.py` 的 `E03_ALIGN` 选项与 8 帧步长 4 滑窗策略

看清模型内部之后，再打开项目调用脚本 [e03_depth.py](/notes/internship/code/8827-e03_depth.py.html#L13)，有三处极易被说错的工程细节：

1. **`E03_ALIGN=0` 到底关掉了什么？** `e03_depth.py#L13,L35` 默认把 `E03_ALIGN` 设为 `0`，即给高层 `model.inference()` 传入 `align_to_input_ext_scale = False`。这**不是**关掉输入外参条件化（`extrinsics=w2c[g]` 依然传进了 `cam_enc`！），也不是关掉 Nested 内部 `anyview → metric` 的标量对齐，而是关闭了 API 外层“把预测轨迹再向输入外参平移做一次 Sim3/尺度对齐”的后处理开关——把最终的绝对尺度对齐权留给了后面第 46–55 行的道路平面标尺！
2. **8 帧窗、步长 4 与“中心帧择优”（`L19–28`）**：脚本把连续帧切成重叠组，每组 $B = 8$ 帧（`CH = 8, ST = 4`）。当同一帧落入两个相邻组时，脚本比较它到各组中心下标 `(len(g) - 1) / 2 = 3.5` 的距离，**只保留离组中心更近的那一组输出**（不把两组深度做平均融合）：

| 滑窗组号 | 送入 DA3 的 8 帧索引 | 组内被实际写出的中心帧索引 | 舍弃的边缘上下文帧 |
|---|---|---|---|
| 组 0（首组） | `0, 1, 2, 3, 4, 5, 6, 7` | **`0, 1, 2, 3, 4, 5`** | `6, 7`（交由组 1 写出） |
| 组 1（常规组） | `4, 5, 6, 7, 8, 9, 10, 11` | **`6, 7, 8, 9`** | `4, 5`（前组已写）、`10, 11`（后组写） |
| 组 2（常规组） | `8, 9, 10, 11, 12, 13, 14, 15` | **`10, 11, 12, 13`** | `8, 9`（前组已写）、`14, 15`（后组写） |

   原因非常直观：窗口两端的帧（`j = 0, 1` 或 `6, 7`）只看得到单侧相邻视角，多视三角化基线弱；常规组只取中间 4 帧（`j = 2, 3, 4, 5`），每帧同时拥有前后双侧多视观测，深度最稳。但也要看清代价：相邻组之间没有跨窗平滑融合，例如索引 `5` 用组 0 的 `gfix`，索引 `6` 用组 1 的 `gfix`，如果两组的路面遮挡或坡度略有变化，组交界处仍可能出现轻微的深度尺度阶跃。显存不足时 `except torch.cuda.OutOfMemoryError` 自动从 `process_res = 756` 回退到 `504`（`L36–38`）。
3. **缓存跳过对组尺度 `gfix` 的隐藏影响（`L31, L43, L51`）**：`e03_depth.py` 会跳过磁盘上已存在的 `depth/%06d.npz`，且只用本轮 `need` 子集的路面比例中位数计算组校正系数 `gfix`。如果中断后部分续跑，同一组里参与算 `gfix` 的帧数减少，算出的 `gfix` 与全量一次跑完可能略有差异；并且脚本末尾整体覆写 `depth_check.json`（`L57`），只保留最后一次运行处理的帧统计。

![帧 3484 的 DA3 深度与道路平面替换后的训练监督目标](/notes/internship/8827-lesson/depth-target.png)

*帧 3484 实测：左图为经 `e03` 道路尺度校正后的 DA3 深度（`420×756` 插值回 1080p），右图为 `e04` 把 80 m 内路面像素进一步硬替换为 $U=0$ 平面深度后的训练目标（本帧共 493,857 个道路像素被替换，例如近路面点 A 从 6.9738 m 改为 7.0462 m）。*

## 5. 四大核心工程洞见专题

懂了网络结构，只能算懂了模型论文；真正决定项目成败的，是把三个模型的输出接入真实道路几何系统时暴露出来的四个硬核工程边界。

### 5.1 为什么三个模型输出之后，项目仍必须用道路平面做二次尺度校正？

无论是 ABot 的无尺度点图，还是 DA3 Nested 已经过单目 Metric 分支对齐的深度，项目在落地时都无一例外地增加了**外部道路平面二次尺度校正**：

- **8826 ABot（[t04_cloud.py 第 51–66、144–148 行](/notes/internship/8826-lesson/code/t04_cloud.py.html#L51)）**：对置信度 $> 0.10$、语义为道路且理论平面距离在 `5–25 m` 的像素（至少 3000 像素），计算欧氏距离比的中位数 $a_f = \operatorname{median}(r_{\text{plane}} / r_{\text{model}})$，再做前后各 2 帧中位平滑与缺失插值；
- **8827 DA3（[e03_depth.py 第 46–55 行](/notes/internship/code/8827-e03_depth.py.html#L46)）**：对向下射线（$d_z < -10^{-3}$）的道路像素（至少 2000 像素），算每帧轴向深度比中位数与组校正因子：

$$
\begin{aligned}
r_f &= \operatorname{median}_{p \in \mathcal R_f}\frac{D_{\text{raw}}(p)}{D_{\text{plane}}(p)}, \\
g_{\text{fix}} &= \frac{1}{\operatorname{median}_{f \in \text{group}} r_f}, \qquad D_{\text{saved}} = g_{\text{fix}}\,D_{\text{raw}}.
\end{aligned}
$$

为什么既要有模型内部的对齐，又必须在外部用道路平面再校一次？因为**单目 Metric 先验来自通用数据集的统计直觉（常见车宽、路宽），存在 5%–20% 的场景级系统漂移**，而项目里的 8826 轨迹、正射底图、相机高度 `1.475 m` 和 3DGS 训练坐标必须严丝合缝地锁定在同一把物理米尺上。哪怕 DA3 的深度整体偏大 8%，反投影出来的远景楼房和树木就会和 8826 点云错层，3DGS 渲染器马上会出现重影。

**为什么一定要取中位数（Median），绝不能取均值或最小二乘？** 因为中位数具有高达 **50% 的崩溃点（Breakdown Point）**，而均值与最小二乘的崩溃点是 0%——只要 SAM 3 道路掩膜里混进少量误标的车尾、反光水洼、护栏边或地平线附近的极远像素，均值就会立刻被拽飞。用一组受控数值实验直观看差距：设真实尺度比为 `1.25`（850 个正常路面像素带 $\sigma=0.02$ 高斯噪声），混入 15%（150 个）落在 `[3.0, 8.0]` 的误标离群像素：

- 算术均值被拖偏到 **`1.8899`**（相对误差高达 **+51.2%**！）；
- 中位数仅为 **`1.2546`**（相对误差仅 **+0.37%**），几乎纹丝不动。

**但这把“道路平面标尺”也有致命的坡道失效边界！** 假设真实道路前方存在纵坡 $\gamma$（相对当前车体水平面的夹角，上坡 $\gamma > 0$、下坡 $\gamma < 0$），在水平前向距离 $D_{\text{true}}$ 处，真实路面高程已经偏离 $z = 0$ 平面 $\Delta z = D_{\text{true}}\tan\gamma$。该点相对相机光心 $(0,0,h)$ 的真实向下落差只有 $h - D_{\text{true}}\tan\gamma$，但水平假设公式强行把它交到 $z = 0$，由相似三角形立得平面标尺算出的虚假距离比：

$$
\frac{D_{\text{plane}}}{D_{\text{true}}} = \frac{h}{h - D_{\text{true}}\tan\gamma} = \frac{1}{1 - (D_{\text{true}} / h)\tan\gamma}.
$$

代入真实相机高度 $h = 1.475\text{ m}$，算一算城市立交桥与起伏路面中极常见的 2%、3%、5% 纵坡会带来多大尺度失真：

| 道路相对坡度（倾角 $\gamma$） | 真实距离 $D_{\text{true}} = 10\text{ m}$ | 真实距离 $D_{\text{true}} = 15\text{ m}$ | 真实距离 $D_{\text{true}} = 20\text{ m}$ |
|---|---:|---:|---:|
| **2% 上坡**（$1.15^\circ$） | $1.157\times\ (+15.7\%)$ | $1.255\times\ (+25.5\%)$ | $1.372\times\ (+37.2\%)$ |
| **3% 上坡**（$1.72^\circ$） | $1.255\times\ (+25.5\%)$ | **$1.439\times\ (+43.9\%)$** | **$1.686\times\ (+68.6\%)$** |
| **5% 上坡**（$2.86^\circ$） | $1.513\times\ (+51.3\%)$ | $2.034\times\ (+103.4\%)$ | $3.105\times\ (+210.5\%)$ |
| **3% 下坡**（$-1.72^\circ$） | $0.831\times\ (-16.9\%)$ | $0.766\times\ (-23.4\%)$ | $0.711\times\ (-28.9\%)$ |

仅仅一个日常极其普通的 **3% 上坡（不到 $2^\circ$）**，在前方 15 m 处水平假设就会高估距离 **+43.9%**！此时如果强行拿 `D_plane` 去拉 DA3 尺度，或者按 [e04_train.py 第 41 行](/notes/internship/code/8827-e04_train.py.html#L41) 注释“比任何模型都准”把路面硬替换成平面深度，反而会把正确的相对几何硬掰歪。**工程纪律：** 必须同时保存修正前原始深度、每帧 `ratio_med` 与 `near/far` 比例（如 `t04_cloud.py#L65` 的远近比例比 `nl`），一旦发现远近比例显著偏离 1，就说明坡度或俯仰角已破坏平面假设。

### 5.2 为什么 ABot 与 DA3 的 conf 不能直接当概率？8827 实测饱和事故剖析

看到张量名叫 `conf` 或 `confidence`，最危险的思维惯性就是默认“它是一个 0 到 1 的概率，越大代表越准，直接拿来做损失权重”。实际上，不同模型对置信度的数学定义天差地别：

| 模型 | 真实激活与值域 | 0903 实测分布样本 | 下游代码实际操作 | 实际效果 |
|---|---|---|---|---|
| **ABot-Recon** | 封装层 `torch.sigmoid(logits)`（[abot_model.py#L198](/notes/internship/8826-lesson/code/abot_model.py.html#L198)），值域 $(0, 1)$ | 帧 3540：`min=4.4e-6`, P25 `0.058`, 中位 `0.270`, P75 `0.520`, `max=0.678` | `t04_cloud.py#L61,L96`: `cf > 0.10` 二值过滤 | 有效剔除天空与低置信边缘（约过滤 30%+ 像素），但仍非严格校准概率 |
| **DA3 Nested** | DPT 置信头（典型形如 $1 + \exp(x)$ 或下界为 1 的正值精度分数），值域 $[1, +\infty)$ | 帧 3484：`min=1.000`, P25 `1.000`, 中位 **`9.090`**, P75 `18.879`, `max=23.304`；帧 3540：`min=1.000`, 中位 `3.529`, `max=13.344`；帧 3504 路面点达 `26.891` | [e04_train.py#L44](/notes/internship/code/8827-e04_train.py.html#L44): `np.clip(conf, 0, 1)` | **全部饱和成 1.0！** 帧 3484 核验 `clipped_conf_unique = [1.0]`，连续权重彻底失效 |

这就是 8827 实测中抓到的一起教科书级接口事故：DA3 输出的 `conf` 最小值就是 **1.0**（中位数高达 9.09），而 `e04_train.py#L44` 想当然地写了一句 `wdep = np.where(use_plane, 1.0, np.clip(conf, 0, 1))`。把一个下界为 1 的数截断到 `[0, 1]`，结果整张非道路区域的深度权重**全部变成常数 1.0**！无论像素原本置信度是 1.005（极远背景边缘）还是 23.30（近处清晰墙面），送进逆深度损失时的权重完全一样，连续加权形同虚设，只剩第 46 行的二值有效掩膜在起作用。

**正确处理任何陌生 `conf` 字段的三步法：**
1. 先抽样打印最小/最大与 5 个分位数，确认值域是不是 `[0, 1]`；
2. 用跨帧重投影误差或与激光/多视一致性的偏差做分箱散点检验，确认“高 `conf` 是否真的对应更低误差”；
3. 再设计保序映射（例如对下界为 1 的 DA3 分数做对数压缩 $\tilde w = \operatorname{clip}\!\left(\frac{\log(\text{conf})}{\log(c_{90})},\ w_{\min},\ 1\right)$），绝不直接拿 `clip(0,1)` 硬截。

### 5.3 为什么 2D 超分与图像修补无法替代多视三维几何证据？

8827 照片漫游分支还引入了两个 2D 生成/增强模型：

- **`p02_sr.py`（Real-ESRGAN x2plus / RRDBNet）**：把 `1920 × 1080` 节点照片做 2 倍超分放大到 4K（`3840 × 2160`）；
- **`p03_inpaint.py`（`big-lama.pt`）**：把面积不超过画面 6% 的中小车辆掩膜做 `11 × 11` 膨胀并下延 16 px 后，用 LaMa 图像修补填上“无车背景”，同时在**逆深度域**用 OpenCV Telea 算法内插深度、把标签改成 `5`（大货车等超过 6% 的连通块默认保留，避免补出扭曲假墙）。

在原相机位置静看单张照片时，4K 超分显得更锐利、去车修补显得更干净。但为什么项目**严格禁止把超分图和修补图当成真实观测去监督 3DGS 或三角化测量**？从多视几何与信息论看有三条铁律：

1. **超分没有增加半比特新的物理采样**：当 20 m 远处 1 像素已覆盖 22 cm 路面时，细裂缝的真实光信号已在光学成像与传感器离散化时不可逆丢失。Real-ESRGAN 是凭训练集先验“脑补”锐利边缘；连续两帧视角微变时，它对同一处远处路牌文字或沥青纹理脑补出的高频细节往往互不兼容。
2. **单帧 2D 修补破坏多视三维视差一致性**：LaMa 只看当前这一张图，不知道被车挡住的路面后方真实有什么花纹、标线或台阶。在帧 $t$ 脑补出的沥青纹理和帧 $t+1$ 脑补出的纹理不在同一个三维位置上；一旦混入 3DGS 训练监督，优化器就会试图用视角依赖的高阶球谐或半透明漂浮椭球去强行拟合这两帧自相矛盾的假背景，反而污染周围真实静物的几何！
3. **证据隔离是唯一安全用法**：凡是修补像素必须保留独立标签（标签 `5`）且仅限原位展示降权使用；真正能恢复被车遮挡路面的办法，不是单帧脑补，而是利用车辆开走后的**其他时刻多视真实观测**做可见性融合。

### 5.4 三模型输入、输出、坐标、尺度、置信度与运行环境全景对照表

| 对比维度 | ABot-Recon (`ABotReconNetwork` / `Pi3`) | SAM 3 (`Sam3Processor` / `Sam3ImagePredictor`) | DA3 Nested (`NestedDepthAnything3Net`) |
|---|---|---|---|
| **核心骨架与分支** | DINOv2 ViT-L/14 + 36 层交替帧内/全局解码器（`RoPE3D` + 门控）+ 点图/置信/相对位姿三头 | 视觉主干（`1008²`）+ 文本编码器 + 跨模态 Grounding 对象查询与掩膜解码 | 双塔嵌套：AnyView 多视分支（`da3-giant` + `cam_enc` + DPT）+ 单目 Metric 分支（`da3metric-large`） |
| **真实输入与预处理** | 视频帧序列；宽锁 `BICUBIC` + 居中裁/补；历史产物 `420×756`（顶裁 2 行），默认 `280×504`；ImageNet 归一化 | 1080p 先 `INTER_AREA` 缩 `960×540` 转 RGB，处理器内部再缩 **`1008×1008`**、`[-1,1]` 归一化；配 10 个文本提示 | 8 帧步长 4 滑窗去畸变图 + 外部 `w2c` 外参 + 内参 `K`；默认宽 `756` 输出 `420×756`（OOM 退 `504`） |
| **项目真实消费张量** | `local_points[M,420,756,3]`、`colors`、`confidence`（float32/mmap）；按 `dense_output_indices` 索引 | 单通道类别 PNG `[1080,1920] uint8`（`0`其他/`1`路面/`2`动态/`3`天空），经最近邻恢复 | 逐帧 NPZ：`depth[420,756] float16`、`conf[420,756] float16`、`K[3,3] float32` |
| **内部坐标系与深度口径** | 相机系（右-下-前）；`t04` 取欧氏范数 `norm(local_points)` 沿**标定单位射线**重投 | 图像像素系 `(u,v)`，无三维几何输出 | 相机系（右-下-前）；`depth` 为**光轴轴向 $Z$ 深度**，反投影必须乘未归一化射线 `(x_n, y_n, 1)` |
| **尺度性质与二次校正** | 无绝对米制尺度，流式 12 帧窗长程会漂移；`t04` 用 5–25 m 路面中位欧氏距离比逐帧定尺度 + ±2 帧中位平滑 | 无尺度概念（仅 2D 语义区域） | 内部先做 AnyView→Metric 最小二乘标量对齐；`e03` 关 `E03_ALIGN`，再以路面轴向深度比做逐组 `gfix` 校正 |
| **置信度值域与实际用法** | 封装层 `sigmoid` 后在 $(0,1)$；3540 中位 `0.270`；`t04` 用 `>0.10` 有效过滤 | 两层门控：实例 `sigmoid(obj)*sigmoid(presence) > 0.4`；像素 `sigmoid(mask) > 0.5` | 下界为 1 的无上界正分数（3484 中位 `9.09`）；`e04` 的 `clip(0,1)` 导致全部饱和为 1 |
| **项目调用脚本与环境** | 上游独立 `ABot-Recon` 产出离线 `.pt`；8826 [t04_cloud.py](/notes/internship/8826-lesson/code/t04_cloud.py.html#L44) 消费 | 8827 [e01_masks.py](/notes/internship/code/8827-e01_masks.py.html#L11)（`perception` 环境）；8826 `t00_seg.py` + `common.py` | 8827 [e03_depth.py](/notes/internship/code/8827-e03_depth.py.html#L13)（`along_track` 环境） |
| **最容易误说的地方** | “直接把 ABot 全局点云放进网页” / “12 帧流式没有长程尺度漂移” | “已经跟踪并重建动态车辆” / “0.4 是像素掩膜阈值” | “DA3 已保证绝对公制真值” / “`conf` 已是 0–1 概率权重” |

## 源码课：从公式回到真实文件

下面是可离线阅读的带行号源码快照。模型核心文件采集于 `2026-11-07` 模型审查快照；ABot 运行时封装与项目调用脚本分别标注 `2026-11-10` 与 `2026-11-09` 快照日期。阅读时请以真实执行语句为准，注意甄别源码注释里的历史残留描述。

| 文件 | 快照来源与角色 | 长度 |
|---|---|---:|
| [abot_pi3.py](/notes/internship/code/models-abot_pi3.py.html) | `2026-11-07` 模型审查快照：Pi3 编码器、36 层交替解码器与三预测头 | 730 行 |
| [abot_config.json](/notes/internship/code/models-abot_config.json.html) | `2026-11-07` 模型审查快照：发布默认尺寸 `280×504`、`local_window_frames=12` | 10 行 |
| [abot_preprocessing.py](/notes/internship/code/models-abot_preprocessing.py.html) | `2026-11-07` 模型审查快照：`FovTransform` 宽锁缩放与居中裁/补 | 117 行 |
| [da3_model.py](/notes/internship/code/models-da3_model.py.html) | `2026-11-07` 模型审查快照：`DepthAnything3Net` 与 `NestedDepthAnything3Net` | 442 行 |
| [da3_nested_config.yaml](/notes/internship/code/models-da3_nested_config.yaml.html) | `2026-11-07` 模型审查快照：AnyView (`da3-giant`) + Metric (`da3metric-large`) | 10 行 |
| [sam3_processor.py](/notes/internship/code/models-sam3_processor.py.html) | `2026-11-07` 模型审查快照：`Sam3Processor` 缩放、存在分过滤与像素二值化 | 223 行 |
| [abot_model.py](/notes/internship/8826-lesson/code/abot_model.py.html) | `2026-11-10` 服务器快照：`ReleasedABotReconModel`、`RoPE3D`、置信 `sigmoid` | 203 行 |
| [abot_network.py](/notes/internship/8826-lesson/code/abot_network.py.html) | `2026-11-10` 服务器快照：`ABotReconNetwork` 流式滑窗与 paged KV 推理 | 1517 行 |
| [abot_depth_utils.py](/notes/internship/8826-lesson/code/abot_depth_utils.py.html) | `2026-11-10` 服务器快照：`depth_from_log_z` 截断指数深度解码 | 15 行 |
| [8827 e01_masks.py](/notes/internship/code/8827-e01_masks.py.html) / [e03_depth.py](/notes/internship/code/8827-e03_depth.py.html) / [e04_train.py](/notes/internship/code/8827-e04_train.py.html) | `2026-11-09` 项目调用快照：SAM 3 合并、DA3 8 帧组尺度与 `e04` 监督构造 | 35 / 58 / 152 行 |

### 关键片段 1：ABot 局部点图的 FP32 指数深度解码

点预测头强制退出低精度 `autocast` 转 FP32，丢弃前 5 个寄存器 token，把输出拆成二维归一化方向 `xy` 与对数深度 `z`，经截断指数还原后再拼出相机系局部三维点 `(xy * z, z)`。

原文件定位：[abot_pi3.py 第 625–633 行](/notes/internship/code/models-abot_pi3.py.html#L625)。以下为真实节选，依赖所在文件上下文：

```python
        with torch.amp.autocast(device_type="cuda", enabled=False):
            point_hidden = point_hidden.float()
            ret = self.point_head(
                [point_hidden[:, self.patch_start_idx :]], (H, W)
            ).reshape(B, N, H, W, -1)
            xy, z = ret.split([2, 1], dim=-1)
            z = depth_from_log_z(z, self.point_z_log_max)
            local_points = torch.cat([xy * z, z], dim=-1)
```

### 关键片段 2：ABot 宽锁缩放与 +2 行居中裁剪的精确来源

对 `1920 × 1080` 输入缩到宽度 `756` 时，`resized_height = round(425.25) = 425`；再裁到目标高度 `420` 时，`round((425 - 420) * 0.5)` 在 Python 3 银行家舍入下等于 `2`，直接决定了 `t04_cloud.py` 反投影时的 `+2` 行偏移。

原文件定位：[abot_preprocessing.py 第 68–79 行](/notes/internship/code/models-abot_preprocessing.py.html#L68)。以下为真实节选：

```python
    resized_height = max(1, round(source_height * width / max(source_width, 1)))
    tensor = tvf.resize(
        tensor,
        [resized_height, width],
        interpolation=InterpolationMode.BICUBIC,
        antialias=True,
    )
    crop_top = crop_bottom = pad_top = pad_bottom = 0
    if resized_height > height:
        crop_top = round((resized_height - height) * 0.5)
        crop_bottom = resized_height - height - crop_top
        tensor = tvf.crop(tensor, crop_top, 0, height, width)
```

### 关键片段 3：SAM 3 两层概率筛选（实例存在分 × 像素二值阈值）

先把候选 logit 转为概率并乘上整图概念存在分 `presence_score`，用 `self.confidence_threshold`（`e01` 设为 `0.4`）做实例级过滤；随后把保留实例的掩膜双线性插值回原尺寸、取 `sigmoid`，再用固定阈值 `0.5` 做像素级二值化。

原文件定位：[sam3_processor.py 第 195–222 行](/notes/internship/code/models-sam3_processor.py.html#L195)。以下为真实节选：

```python
        out_probs = out_logits.sigmoid()
        presence_score = outputs["presence_logit_dec"].sigmoid().unsqueeze(1)
        out_probs = (out_probs * presence_score).squeeze(-1)

        keep = out_probs > self.confidence_threshold
        out_probs = out_probs[keep]
        out_masks = out_masks[keep]
        out_bbox = out_bbox[keep]

        # convert to [x0, y0, x1, y1] format
        boxes = box_ops.box_cxcywh_to_xyxy(out_bbox)

        img_h = state["original_height"]
        img_w = state["original_width"]
        scale_fct = torch.tensor([img_w, img_h, img_w, img_h]).to(self.device)
        boxes = boxes * scale_fct[None, :]

        out_masks = interpolate(
            out_masks.unsqueeze(1),
            (img_h, img_w),
            mode="bilinear",
            align_corners=False,
        ).sigmoid()

        state["masks_logits"] = out_masks
        state["masks"] = out_masks > 0.5
```

### 关键片段 4：DA3 Nested 双塔最小二乘尺度对齐与外参同步缩放

在单目分支判定的非天空区中，抽样计算多视置信中位数并筛出 `align_mask`，调用 `least_squares_scale_scalar` 求解标量 $s^*$，再**同步缩放深度与预测外参的平移分量**以保持 3D 重投影一致。

原文件定位：[da3_model.py 第 385–416 行](/notes/internship/code/models-da3_model.py.html#L385)。以下为真实节选：

```python
    def _apply_depth_alignment(
        self, output: Dict[str, torch.Tensor], metric_output: Dict[str, torch.Tensor]
    ) -> Dict[str, torch.Tensor]:
        """Apply depth alignment using least squares scaling."""
        # Compute non-sky mask
        non_sky_mask = compute_sky_mask(metric_output.sky, threshold=0.3)

        # Ensure we have enough non-sky pixels
        assert non_sky_mask.sum() > 10, "Insufficient non-sky pixels for alignment"

        # Sample depth confidence for quantile computation
        depth_conf_ns = output.depth_conf[non_sky_mask]
        depth_conf_sampled = sample_tensor_for_quantile(depth_conf_ns, max_samples=100000)
        median_conf = torch.quantile(depth_conf_sampled, 0.5)

        # Compute alignment mask
        align_mask = compute_alignment_mask(
            output.depth_conf, non_sky_mask, output.depth, metric_output.depth, median_conf
        )

        # Compute scale factor using least squares
        valid_depth = output.depth[align_mask]
        valid_metric_depth = metric_output.depth[align_mask]
        scale_factor = least_squares_scale_scalar(valid_metric_depth, valid_depth)

        # Apply scaling to depth and extrinsics
        output.depth *= scale_factor
        output.extrinsics[:, :, :3, 3] *= scale_factor
        output.is_metric = 1
        output.scale_factor = scale_factor.item()

        return output
```

### 可运行的纯 NumPy 模型接口最小验证脚本

下面脚本无需加载任何大模型权重或 GPU，只需安装 NumPy，即可逐项复现本文最容易踩坑的五个接口计算：ABot 宽锁裁剪 `+2` 与对数深度解码、SAM 3 两层概率门控、DA3 Nested 最小二乘标量对齐、道路尺度中位数抗噪与 3% 上坡失效，以及 `conf >= 1` 经 `clip(0,1)` 全部饱和的实测现象。

```python
import math
import numpy as np

# 1. ABot 预处理 +2 行裁剪来源 & 帧 3540 B 点对数深度解码验证
src_h, src_w, tgt_h, tgt_w = 1080, 1920, 420, 756
resized_h = round(src_h * tgt_w / src_w)          # 425
crop_top = round((resized_h - tgt_h) * 0.5)       # Python 银行家舍入 round(2.5) == 2
a_B, b_B, log_z_B = -0.379653, 0.049962, 0.391030
z_B = math.exp(min(log_z_B, 10.0))
P_local_B = np.array([a_B * z_B, b_B * z_B, z_B])
print("[1] ABot resized_h / crop_top:", resized_h, "/", crop_top,
      "| B点还原:", np.round(P_local_B, 4), "| 欧氏范数:", round(np.linalg.norm(P_local_B), 4))

# 2. SAM 3 两层概率门控（实例 logit * presence > 0.4；像素 mask > 0.5）
sig = lambda x: 1.0 / (1.0 + np.exp(-x))
obj_prob = np.array([0.75, 0.75])
pres_prob = np.array([0.45, 0.80])                # 场景无该类 vs 场景有该类
inst_prob = obj_prob * pres_prob
print("[2] SAM3 实例联合分:", np.round(inst_prob, 4), "| 通过 0.4 门槛:", inst_prob > 0.4)

# 3. DA3 Nested 最小二乘标量尺度对齐
d_any = np.array([2.0, 4.0, 6.0, 8.0])
m_met = np.array([3.1, 5.9, 9.2, 11.8])
s_star = float((d_any @ m_met) / (d_any @ d_any))
print("[3] DA3 Nested s*:", round(s_star, 6), "| 对齐后:", np.round(s_star * d_any, 3))

# 4. 道路尺度中位数抗 15% 离群值 vs 3% 上坡失效边界
rng = np.random.default_rng(42)
ratios = np.concatenate([1.25 + rng.normal(0, 0.02, 850), rng.uniform(3.0, 8.0, 150)])
h_cam, D_true, grade = 1.475, 15.0, 0.03
slope_ratio = 1.0 / (1.0 - (D_true / h_cam) * grade)
print("[4] 15% 离群值下 均值 / 中位数:", round(ratios.mean(), 4), "/", round(np.median(ratios), 4),
      "| 3% 上坡 15m 处 D_plane/D_true:", round(slope_ratio, 3))

# 5. 复现 8827 帧 3484 DA3 conf 下界为 1 被 clip(0,1) 饱和的现象
conf_3484_quantiles = np.array([1.0, 1.0, 9.090156, 18.878972, 23.304253])
clipped = np.clip(conf_3484_quantiles, 0.0, 1.0)
log_norm = np.clip(np.log(conf_3484_quantiles) / np.log(18.878972), 0.1, 1.0)
print("[5] clip(0,1) 后唯一值:", np.unique(clipped), "| 对数归一化后:", np.round(log_norm, 3))
```

### 课后检查

<details>
<summary>1. 为什么视觉基础模型越强，仍然可能在错误标定或错误坐标接口下重建失败？</summary>

模型输出的深度、点图或掩膜必须经过预处理逆映射（裁剪/缩放）、去畸变内参、尺度转换与相机位姿变换才能进入世界坐标。漏掉 `+2` 行裁剪、混用轴向深度与欧氏距离，或者把下界为 1 的 DA3 `conf` 直接 `clip(0,1)`，都会把高质量的网络预测放错位置或废掉加权机制。更换更强的权重无法修复接口几何错误。

</details>

<details>
<summary>2. 为什么 ABot 的 `t04_cloud.py` 和 DA3 的 `e03_depth.py` 都用中位数而不是均值求道路尺度，但在上坡路段仍然会失效？</summary>

中位数能抵抗高达 50% 的离群像素（如误标车影或路面噪点），使单帧尺度不受少量分割错误拉偏。但它无法抵抗**所有路面像素共享的同向系统偏差**——遇到 3% 上坡时，真实路面整体抬高，水平平面公式在 15 m 处会把全部路面像素的距离系统高估 +43.9%，中位数同样整体偏大 +43.9%。

</details>

<details>
<summary>3. 为什么 SAM 3 对同一帧查询 10 个文本提示并不需要把图像主干跑 10 遍？它的两层阈值分别控制什么？</summary>

`Sam3Processor.set_image()` 先把图像统一缩到 `1008 × 1008` 跑一次视觉主干并缓存 `state["backbone_out"]`；后续 10 次 `set_text_prompt()` 只编码文本并复用该图像特征做跨模态解码。第一层阈值（`e01` 设为 `0.4`）作用在 `sigmoid(pred_logits) * sigmoid(presence_logit_dec)` 上，决定哪些候选实例保留；第二层固定阈值 `0.5` 作用在双线性上采样后的 `sigmoid(out_masks)` 上，决定实例掩膜的像素边界。

</details>

<details>
<summary>4. 为什么 8827 用 LaMa 去车修补后，不能把修补区域当作真实背景去监督 3DGS 训练？</summary>

LaMa 是单帧 2D 上下文补洞模型，它不知道车后真实的 3D 表面结构，相邻两帧在同一块被遮挡路面上补出的纹理往往在三维空间里互不对齐。如果把它和真实未遮挡照片同等放进 3DGS 损失，优化器会被迫生成悬浮高斯或异常视角球谐去吸收这种跨帧矛盾，破坏静态场景几何。

</details>

[返回专栏总览](/notes/internship-00-overview/) · [共同基础：相机、尺度与时间](/notes/internship-01-geometry/) · [8826：位姿、点图与 BA](/notes/internship-8826/) · [8827：街景与高斯重建](/notes/internship-8827/) · [下载可编辑图解](/notes/internship/editable-diagrams.zip)

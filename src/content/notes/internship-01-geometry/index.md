---
title: "实习基础课：照片中的一个像素，怎样变成道路上的一个点？"
date: 2026-11-09
updated: 2026-12-08
summary: "以真实 0903 前摄标定参数贯穿全课，从四套坐标系、针孔成像、Brown-Conrady 畸变反解与射线范数陷阱，讲透缩放裁剪半像素变换、外参展开与地平线灵敏度、IPM 单应性与非地面拖影、时间同步与弯道弦高、DoG/ZNCC/双向 LK、2D 刚体配准证明与平面位姿图 LM 求解。"
tags: ["实习", "相机几何", "道路重建"]
series: "internship"
order: 1
shortTitle: "共同基础：相机、尺度与时间"
---

## 0. 先把问题说清楚：照片给了方向，没有直接给距离

请先看这张项目里真实的前摄去畸变照片。近处沥青路面、车道标线、左侧路牌、前方车辆与远处天空全部落在同一个二维像素数组里，但它们到相机的距离从几米横跨到几百米。

![0903 序列业务帧 3540 的去畸变前摄照片](/notes/internship/media/3540-rgb.jpg)

*这是 8827 已有的 `work/frames/003540.jpg` 对应照片。它是真实前摄观测，不是算法生成图。下文既会使用 0903 真实标定参数进行定量验算，也会在需要直观说明代数结构处明确标出“教学例题”，两者严格区分。*

读懂整套道路重建专栏前，先问一个最朴素的问题：**只给你照片上的一个像素坐标 $(u, v)$，能不能唯一确定它在三维空间里的位置？**

答案是**不能**。光线沿直线穿过相机光心打在成像平面上，因此沿同一条射线上的任意一点——比如 5 m 处高 0.5 m 的锥桶、20 m 处高 2 m 的路牌，或者 100 m 处高 10 m 的灯杆——都会落在完全相同的像素 $(u, v)$ 上。单张照片把三维空间压缩成了二维，天然丢失了一维“沿射线走多远”的尺度信息。

因此，专栏里所有端口的几何算法，本质上都在做同一件事：**给每条相机射线补上一条距离或位置约束**。不同端口补的约束不同：

- **道路平面约束**（8820、8821、8822、8826 路面正射、8827 道路深度替换）：如果已经知道像素属于路面，而且路面近似满足已知平面方程，就求射线与平面的交点。
- **多视图几何约束**（8824 设施三角化、8826 的 `g11` 光束法平差 BA）：如果同一静止物体出现在两张或多张已知位姿的照片里，两条射线在空间交会即可反推三维位置。
- **数据驱动深度先验**（8826 的 ABot 局部点图、8827 的 DA3 稠密深度）：让神经网络从图像外观与多帧上下文预测每个像素的相对或近似米制深度，再由项目代码做尺度校正。

无论具体走哪一条路，像素变成三维点、再接受多帧验证的骨架链路完全一致：

```text
原始像素 (u, v)
   │  去畸变 + 内参反投影 K⁻¹ (区分轴向深度射线 d_c 与单位射线 r_c)
   ▼
相机系射线 ──► 补入距离约束 (路面平面 / 多视交会 / 深度模型) ──► 相机系三维点 X_c
                                                                       │
                                              外参 R_cv + 车辆轨迹 V(psi) + 相机中心 C
                                                                       ▼
                                                              世界 ENU 三维点 X_w
                                                                       │
                                              反向变换 T_wc = T_cw⁻¹ + 针孔重投影检查
                                                                       ▼
                                                        多帧一致性残差 / 位姿图优化
```

为了让零基础读者能够亲手把整条链路从头算通，本文统一采用 0903 前摄在 [common.py](/notes/internship/8826-lesson/code/common.py.html#L46) 与 [8826 测量表](/notes/internship/8826-lesson/measurements.json) 中生效的真实有效标定参数作为贯穿基准：

| 参数类别 | 符号与真实数值（0903 前摄，1920×1080） | 来源与说明 |
|---|---|---|
| 像素焦距 | $f_x = 1222.760593\text{ px},\quad f_y = 1217.529115\text{ px}$ | `frontcam0903.json` |
| 主点坐标 | $c_x = 969.968424\text{ px},\quad c_y = 534.145980\text{ px}$ | `frontcam0903.json` |
| Brown-Conrady 畸变 | $(k_1,k_2,p_1,p_2,k_3)=(-0.294202,\ 0.099985,\ 0.000374,\ -0.000388,\ 0)$ | OpenCV 5 参数径向+切向模型 |
| 安装姿态角 | $\text{roll}=-1.06^\circ,\ \text{pitch}=5.25^\circ,\ \text{yaw}=-1.93^\circ$ | `common.py` 第二轮核准常数，覆盖旧标称值 |
| 有效相机高度 | $h = 1.475\text{ m}$ | 车道宽与黑匣子里程双尺核准，非标称 1.60 m |

下文所有手算数值都已用 NumPy 逐项验算，最后一节还附有一份纯 NumPy、无需任何外部数据即可运行的验证脚本，建议边读边跑。

## 1. 四套坐标系与刚体变换：先对齐轴向，再写矩阵

三维几何里最常见的致命错误不是公式写错，而是**把不同坐标系里的数字直接相加，或者把左右手系混在一起**。本项目一共使用四套核心坐标系，外加一套浏览器显示用的查看器坐标系：

| 坐标系 | 符号与分量 | 原点与三轴约定 | 手性 | 典型消费环节 |
|---|---|---|---|---|
| 图像 / 像素系 | $(u, v)$ | 图像左上角；$u$ 向右（列）、$v$ 向下（行），数组写作 `img[v, u]` | 2D | OpenCV 读图、分割掩膜、重投影 |
| 相机系 | $\mathbf X_c = (X_c, Y_c, Z_c)^T$ | 相机光心；$X_c$ 向右、$Y_c$ 向下、$Z_c$ 沿光轴向前 | 右手 | 针孔投影、DA3 深度、ABot `local_points` |
| 车辆 / 局部路面系 | $\mathbf X_v = (X_v, Y_v, Z_v)^T$ | 相机正下方路面；$X_v$ 向右、$Y_v$ 沿车头向前、$Z_v$ 垂直向上；相机中心在 $(0,0,h)^T$ | 右手 | IPM 路面条带、条带 VO、单帧点云 |
| 世界局部系 ENU | $\mathbf X_w = (E, N, U)^T$ | 录像首定位点；$E$ 东、$N$ 北、$U$ 上，单位米；局部路面常近似 $U=0$ | 右手 | `track0903.npz`、`poses.npz`、3DGS 训练 |
| 查看器系（Three.js） | $\mathbf X_{\text{view}} = (X, Y, Z)^T$ | 与 ENU 同原点；映射为 $(X, Y, Z) = (E, U, -N)$ | 右手 | 8826 点云瓦片、8827 `nodes.json` 网页渲染 |

为什么要把查看器系单独列出？因为 Three.js 默认 $Y$ 轴向上、右手系，所以把地理北向 $N$ 映射到 $-Z$ 才保持右手系不变：

$$
\begin{aligned}
\mathbf X_{\text{view}} &= P_{\text{view}}\,\mathbf X_w \\
&= \begin{bmatrix} 1 & 0 & 0 \\ 0 & 0 & 1 \\ 0 & -1 & 0 \end{bmatrix} \begin{bmatrix} E \\ N \\ U \end{bmatrix}
= \begin{bmatrix} E \\ U \\ -N \end{bmatrix},
\qquad \det(P_{\text{view}}) = +1.
\end{aligned}
$$

如果漏掉那个负号、直接把 $(E, U, N)$ 当作 Three.js 坐标，行列式变成 $-1$（左手系），整条地图就会像照镜子一样左右翻转。[common.py 第 10–13 行](/notes/internship/8826-lesson/code/common.py.html#L10)明确记录了项目早期真实发生过的这次“镜像事故”：旧脚本用左手世界系配合右手叉乘构造相机旋转，导致点云被翻到了轨迹的地理另一侧，叠上真实地理裂缝正射图立刻左右颠倒。**每次新写坐标转换，第一件事就是检查行列式是否为 $+1$。**

### 车辆系到世界 ENU：航向旋转的符号特例检查

工程中把局部地理经纬度 $(\lambda, \phi)$ 近似线性换算为 ENU 米制坐标（[common.py 第 36、71 行](/notes/internship/8826-lesson/code/common.py.html#L36)）：

$$
E = (\lambda - \lambda_0) \cdot 111132 \cos\bar\phi, \qquad N = (\phi - \phi_0) \cdot 111132,
$$

其中 $\bar\phi$ 是录像时间窗内的平均纬度（0903 序列中 $m_{\text{lon}} \approx 102611.86\text{ m/deg}$）。这在几公里范围内足够作为局部直角坐标系，但不等价于厘米级测绘投影。

车辆朝向用航向角 $\psi$ 表示，约定为**车头方向（$+Y_v$ 轴）相对正北（$+N$ 轴）的顺时针方位角**（与指南针一致：朝北 $0^\circ$、朝东 $90^\circ$、朝南 $180^\circ$）。那么车辆系方向向量 $(X_v, Y_v, Z_v)^T$ 旋转到世界 ENU 系的矩阵为：

$$
V(\psi) = \begin{bmatrix} \cos\psi & \sin\psi & 0 \\ -\sin\psi & \cos\psi & 0 \\ 0 & 0 & 1 \end{bmatrix}.
$$

永远不要死记 $\sin\psi$ 的正负号，直接代入两个特例检查：

1. **车头朝北（$\psi = 0$）**：$V(0) = I$。车辆右方 $(1,0,0)^T \mapsto (1,0,0)^T$（正东），车头前方 $(0,1,0)^T \mapsto (0,1,0)^T$（正北）。正确。
2. **车头朝东（$\psi = 90^\circ$）**：$\cos 90^\circ=0,\ \sin 90^\circ=1$。车辆右方 $(1,0,0)^T \mapsto (0,-1,0)^T$（正南），车头前方 $(0,1,0)^T \mapsto (1,0,0)^T$（正东）。正确。

### c2w 与 w2c 的互逆陷阱

把相机系到车辆系的旋转记为 $R_{cv}$（第 4 节展开），则相机系到世界系的完整旋转为 $R_{cw} = V(\psi) R_{cv}$。如果相机光心在世界 ENU 中的坐标为 $\mathbf C = (C_E, C_N, C_U)^T$，那么把一个相机系点 $\mathbf X_c$ 变到世界系的刚体变换（称为 **camera-to-world**，简称 `c2w`）写作 $4\times 4$ 齐次矩阵：

$$
\mathbf X_w = R_{cw}\mathbf X_c + \mathbf C, \qquad T_{cw} = \begin{bmatrix} R_{cw} & \mathbf C \\ \mathbf 0^T & 1 \end{bmatrix}.
$$

反之，渲染照片或把三维点投影回图像时，需要**世界到相机**（**world-to-camera**，简称 `w2c`）。将上式移项并左乘 $R_{cw}^{-1} = R_{cw}^T$（因为正交旋转矩阵满足 $R_{cw}^T R_{cw} = I$）：

$$
\begin{aligned}
\mathbf X_c &= R_{cw}^T(\mathbf X_w - \mathbf C) = R_{cw}^T\mathbf X_w - R_{cw}^T\mathbf C, \\
T_{wc} &= T_{cw}^{-1} = \begin{bmatrix} R_{cw}^T & -R_{cw}^T\mathbf C \\ \mathbf 0^T & 1 \end{bmatrix}.
\end{aligned}
$$

这里藏着初学者最容易踩的**两个陷阱**：

1. **平移逆变换不是 $-\mathbf C$，而是 $-R_{cw}^T\mathbf C$**。物理上，$-R_{cw}^T\mathbf C$ 是“世界原点在相机坐标系里的位置”，而 $\mathbf C$ 是“相机光心在世界坐标系里的位置”。在 8827 的 [e03_depth.py 第 17 行](/notes/internship/code/8827-e03_depth.py.html#L17) 中，代码明确先读入 `c2w`，再显式调用 `w2c = np.linalg.inv(c2w)` 才交给深度模型，绝不手工只改平移正负号。
2. **列向量公式与行向量代码等价**。数学推导把点写成列向量 $\mathbf X_w = R_{cw}\mathbf X_c + \mathbf C$；但 NumPy/PyTorch 处理 $N$ 个点时数组形状是 `(N, 3)`，每行是一个点，矩阵乘法写成 `Xw = Xc @ R_cw.T + C`。因为 $(R_{cw}\mathbf X_c)^T = \mathbf X_c^T R_{cw}^T$，看到代码里多了一个 `.T`，不要误以为把相机旋转写反了。

**非平凡数值验算。** 设车辆航向 $\psi = 30^\circ$，相机使用 0903 真实外参 $R_{cv}$（第 4 节给出），相机光心位于世界坐标 $\mathbf C = (100,\ 200,\ 1.475)^T\text{ m}$。取相机系一点 $\mathbf X_c = (2.0,\ 0.5,\ 10.0)^T\text{ m}$：

- 正向 `c2w` 得世界坐标 $\mathbf X_w = R_{cw}\mathbf X_c + \mathbf C \approx (106.993992,\ 207.424817,\ 1.929043)^T\text{ m}$；
- 逆变换平移 $\mathbf t_{wc} = -R_{cw}^T\mathbf C \approx (21.253166,\ -18.511938,\ -221.828282)^T\text{ m}$（显然完全不同于 $-\mathbf C = (-100,-200,-1.475)^T$）；
- 反向 `w2c` 计算 $R_{cw}^T\mathbf X_w + \mathbf t_{wc}$，精确还原回 $(2.000000,\ 0.500000,\ 10.000000)^T\text{ m}$，浮点误差仅 $3.55\times 10^{-15}\text{ m}$。

## 2. 针孔成像、畸变反解与“轴向深度 vs 欧氏距离”

### 理想针孔模型与齐次坐标

把相机光心放在相机系原点 $(0,0,0)$，在前方 $Z_c = f$ 处放置成像平面。空间点 $\mathbf X_c = (X_c, Y_c, Z_c)^T$（$Z_c > 0$）投射到归一化平面 $Z_c = 1$ 上的理想位置是：

$$
x_n = \frac{X_c}{Z_c}, \qquad y_n = \frac{Y_c}{Z_c}.
$$

再乘以传感器横纵向像素焦距 $f_x = f_{\text{mm}}/p_x$、$f_y = f_{\text{mm}}/p_y$（其中 $p_x, p_y$ 为像元物理边长），并加上光轴与图像交点（主点）坐标 $(c_x, c_y)$，得到理想像素位置：

$$
u = f_x x_n + c_x = f_x\frac{X_c}{Z_c} + c_x, \qquad v = f_y y_n + c_y = f_y\frac{Y_c}{Z_c} + c_y.
$$

写成齐次坐标与内参矩阵 $K$ 的形式，非线性的除法被暂时藏进左边的尺度因子 $Z_c$ 里：

$$
Z_c\begin{bmatrix} u \\ v \\ 1 \end{bmatrix} = K\,\mathbf X_c = \begin{bmatrix} f_x & 0 & c_x \\ 0 & f_y & c_y \\ 0 & 0 & 1 \end{bmatrix} \begin{bmatrix} X_c \\ Y_c \\ Z_c \end{bmatrix}.
$$

注意三点实务细节：第一，$f_x, f_y$ 单位永远是**像素**，不能把镜头说明书上的“6 mm 焦距”直接填进 $K$；第二，0903 的 $f_x = 1222.760593 \ne f_y = 1217.529115$，差了约 0.43%，来自传感器像元微弱非正方形或标定拟合差异，不能擅自设相等；第三，主点 $(969.97, 534.15)$ 偏离图像几何中心 $(960, 540)$ 约 10 像素，来自镜头装调偏心。

### Brown-Conrady 畸变模型与 `cv2.undistortPoints` 迭代反解

真实车载广角前摄不是理想针孔，镜头边缘会把直线拉弯（0903 的 $k_1 = -0.294202 < 0$ 是典型的**桶形畸变**，画面四周向中心收缩）。OpenCV 采用的 Brown-Conrady 模型把径向畸变 $(k_1, k_2, k_3)$ 与切向畸变 $(p_1, p_2)$ 写在归一化平面上：令 $r^2 = x_n^2 + y_n^2$，则畸变后的归一化坐标 $(x_d, y_d)$ 为：

$$
\begin{aligned}
x_d &= x_n(1 + k_1 r^2 + k_2 r^4 + k_3 r^6) + 2p_1 x_n y_n + p_2(r^2 + 2x_n^2), \\
y_d &= y_n(1 + k_1 r^2 + k_2 r^4 + k_3 r^6) + p_1(r^2 + 2y_n^2) + 2p_2 x_n y_n.
\end{aligned}
$$

原始视频帧上的畸变像素为 $u_d = f_x x_d + c_x,\ v_d = f_y y_d + c_y$。

关键问题来了：正向投影（三维点 → 原片像素）只需要代入多项式即可；但**反向求射线（原片像素 $(u_d, v_d)$ → 理想方向 $(x_n, y_n)$）时，方程是 $(x_n, y_n)$ 的高次非线性耦合多项式，没有简洁初等闭式解**。因此 `cv2.undistortPoints`（8826 的 [t04_cloud.py 第 31 行](/notes/internship/8826-lesson/code/t04_cloud.py.html#L31) 所用）的内部做法是**迭代反解**：先算畸变归一化坐标 $x_d = (u_d - c_x)/f_x,\ y_d = (v_d - c_y)/f_y$，以 $(x_n^{(0)}, y_n^{(0)}) = (x_d, y_d)$ 为初值，反复做不动点更新（或 Gauss-Newton 更新）：

$$
\begin{aligned}
x_n^{(k+1)} &= \frac{x_d - \delta_{t,x}(x_n^{(k)}, y_n^{(k)})}{1 + k_1 r_k^2 + k_2 r_k^4 + k_3 r_k^6}, \\
y_n^{(k+1)} &= \frac{y_d - \delta_{t,y}(x_n^{(k)}, y_n^{(k)})}{1 + k_1 r_k^2 + k_2 r_k^4 + k_3 r_k^6},
\end{aligned}
$$

其中 $\delta_{t,x},\ \delta_{t,y}$ 是切向项，$r_k^2 = (x_n^{(k)})^2 + (y_n^{(k)})^2$。

**用 0903 真实参数算三个位置，直观感受畸变有多大：**

| 原片畸变像素 $(u_d, v_d)$ | 忽略畸变 $(x_d, y_d)$ | 迭代反解 $(x_n, y_n)$ | 对应理想针孔像素 $(u,v)$ | 畸变位移量 |
|---|---|---|---|---:|
| 近路面中线 $(960, 900)$ | $(-0.008152,\ 0.300489)$ | $(-0.008340,\ 0.308766)$ | $(959.77,\ 910.08)$ | **10.08 px** |
| 右侧中景 $(1600, 700)$ | $(0.515253,\ 0.136222)$ | $(0.565987,\ 0.149455)$ | $(1662.04,\ 716.11)$ | **64.09 px** |
| 左上角边缘 $(100, 100)$ | $(-0.711479,\ -0.356580)$ | $(-0.878528,\ -0.440980)$ | $(-104.26,\ -2.76)$ | **228.65 px** |

看左上角 $(100, 100)$ 的迭代收敛过程：初值残差为 $1.16\times 10^{-1}$，第 1 步降到 $3.14\times 10^{-2}$，第 3 步降到 $1.94\times 10^{-3}$，第 5 步已达 $1.12\times 10^{-4}$，15 步后前向重投影残差低至 $7.09\times 10^{-11}$！如果忽略畸变直接把原片当针孔图用，右侧 1600 列处射线就偏了 64 像素，左上角甚至偏了 228 像素——这就是 8827 的 `e00_frames.py` 先整图去畸变、8826 的 `t04_cloud.py` 先调 `cv2.undistortPoints` 的根本原因。

### 致命区别：未归一化射线 vs 单位射线

拿到去畸变后的理想归一化坐标 $(x_n, y_n)$，我们可以构造出两条指向相同、但长度不同的三维射线：

$$
\begin{aligned}
\mathbf d_c &= \begin{bmatrix} x_n \\ y_n \\ 1 \end{bmatrix}, \\
\hat{\mathbf r}_c &= \frac{\mathbf d_c}{\|\mathbf d_c\|_2} = \frac{1}{\sqrt{x_n^2 + y_n^2 + 1}}\begin{bmatrix} x_n \\ y_n \\ 1 \end{bmatrix}.
\end{aligned}
$$

**什么时候用 $\mathbf d_c$，什么时候用 $\hat{\mathbf r}_c$？这完全取决于你手里的距离数是什么定义：**

如果你拿的是**相机光轴方向深度（$Z$ 深度）** $D_z = Z_c$（例如 DA3 输出的深度图、8827 `e03`/`e04` 的平面深度），必须乘以第三维为 1 的未归一化射线：

$$
\mathbf X_c = D_z\,\mathbf d_c.
$$

如果你拿的是**到相机光心的欧氏直线距离（Range）** $\rho = \|\mathbf X_c\|_2$（例如 8826 的 `t04_cloud.py` 从 ABot 点图取 `rm = np.linalg.norm(P, axis=2)`），必须乘以单位向量：

$$
\mathbf X_c = \rho\,\hat{\mathbf r}_c, \qquad \rho = D_z\,\|\mathbf d_c\|_2 = D_z\sqrt{1 + x_n^2 + y_n^2}.
$$

**真实 0903 参数定量验算。** 取上面的右侧像素 $(1600, 700)$，去畸变后 $\mathbf d_c = (0.565987,\ 0.149455,\ 1)^T$，它的范数 $\|\mathbf d_c\|_2 = 1.158740$。假设该像素对应点的轴向深度 $Z_c = 20.0\text{ m}$：

- 正确计算 $\mathbf X_c = 20\,\mathbf d_c = (11.3197,\ 2.9891,\ 20.0000)^T\text{ m}$，此时真实欧氏距离为 $\rho = 20 \times 1.158740 = 23.1748\text{ m}$；
- 如果误把 $Z_c = 20\text{ m}$ 乘到了单位射线 $\hat{\mathbf r}_c$ 上，会算出 $\mathbf X'_c = (9.7690,\ 2.5796,\ 17.2601)^T\text{ m}$，整整把空间点往回拉近了 **3.1748 m**！

即便在简化教学例子里（$f_x=f_y=1000,\ c_x=960,\ c_y=540$，像素 $(1460, 540)$，$\mathbf d_c = (0.5, 0, 1)^T$），$Z_c = 20\text{ m}$ 对应的欧氏距离也是 $20\sqrt{1.25} \approx 22.3607\text{ m}$，混用会错 $(8.9443, 0, 17.8885)^T$，差出 2.36 m。**越靠近图像边缘，混用轴向深度与欧氏距离的误差越大，因为边缘像素的 $\|\mathbf d_c\|_2$ 远大于 1。**

## 3. 分辨率缩放、裁剪与半像素中心：为什么内参不能随便除以 2

深度模型、分割模型与光束法平差常常在不同分辨率下工作：原片是 $1920\times 1080$，BA 和 SAM 3 输入是 $960\times 540$，ABot 与 DA3 稠密输出则是 $756\times 420$。图像一旦缩放或裁剪，内参矩阵 $K$ 必须严格同步变换，否则所有射线的张角都会发生系统性缩放或偏移。

### 半像素中心变换的严格推导

为什么代码里频频出现 `+ 0.5` 和 `- 0.5`？因为数字图像不是离散无穷小点阵，而是由面积相等的小方格拼成的网格。把整数列索引 $u \in \{0, 1, \dots, W-1\}$ 解释为覆盖连续区间 $[u, u+1)$ 的第 $u$ 个像素方格，则该像素的几何中心落在连续坐标：

$$
x = u + 0.5 \in [0.5,\ W - 0.5].
$$

现在把连续画幅 $[0, W]$ 按比例 $s_x = W'/W$ 缩放到 $[0, W']$，再从左侧裁掉 $a$ 个像素（上侧裁掉 $b$ 个像素）。连续边界满足精确线性映射 $x' = s_x x - a$。把两端都换回像素索引中心 $x = u + 0.5$、$x' = u' + 0.5$：

$$
u' + 0.5 = s_x(u + 0.5) - a \quad\Longrightarrow\quad u' = s_x u + 0.5(s_x - 1) - a.
$$

同一条物理射线无论在哪个分辨率下，归一化坐标 $x_n$ 必须严格不变，即：

$$
\frac{u' - c'_x}{f'_x} = \frac{u - c_x}{f_x}.
$$

把 $u' = s_x u + 0.5(s_x - 1) - a$ 代入分子并令系数相等，立刻得到**像素中心对齐的缩放裁剪内参变换公式**：

$$
f'_x = s_x f_x, \qquad c'_x = s_x(c_x + 0.5) - 0.5 - a,
$$

$$
f'_y = s_y f_y, \qquad c'_y = s_y(c_y + 0.5) - 0.5 - b.
$$

如果不做裁剪且采用“左上角对齐（无半像素偏移）”的简单约定，才会退化成 $c'_x = s_x c_x$。两者各有自洽体系，**最怕的是上游用中心对齐缩图、下游用左上角对齐改内参**。

### 三个真实项目场景的定量校验

**1. 半分辨率（1920×1080 → 960×540，$s_x = s_y = 0.5,\ a = b = 0$）。** 用 0903 真实内参计算：$f'_x = 611.380296$，$f'_y = 608.764558$。简单直接除 2 得 $c'_x = 484.984212,\ c'_y = 267.072990$；严格像素中心对齐得 $c'_x = (969.968424 + 0.5)/2 - 0.5 = 484.734212$，$c'_y = (534.145980 + 0.5)/2 - 0.5 = 266.822990$。两者恒差 $0.25\text{ px}$。实际读代码时务必核对具体实现：8827 的 [e04_train.py 第 42 行](/notes/internship/code/8827-e04_train.py.html#L42) 明确用 `xx + 0.5` 构造射线，而 [e03_depth.py 第 47 行](/notes/internship/code/8827-e03_depth.py.html#L47) 在核对路面尺度时用了整数网格 `xx, yy`，跨模块排查半像素偏移时要认清这处差别。

**2. ABot 的 `+2` 行裁剪偏移（1920×1080 → 756×425 → 裁成 756×420）。** ABot 预处理先锁定宽度 756 等比缩放，$1080 \times 756 / 1920 = 425.25$ 四舍五入为 425 行；再为了被 patch 大小 14 整除（$420 = 30 \times 14$），居中裁掉 5 行——顶部裁 $b = 2$ 行、底部裁 3 行。因此把模型像素 $(j, i)$ 还原回 1920×1080 原片时，[t04_cloud.py 第 29 行](/notes/internship/8826-lesson/code/t04_cloud.py.html#L29) 写的是：

$$
u = (j + 0.5)\frac{1920}{756} - 0.5, \qquad v = (i + 2 + 0.5)\frac{1080}{425} - 0.5.
$$

取 8826 课里的真实路边标志点 B，模型坐标 $(j=163,\ i=236)$：代入得原片坐标 $(u, v) = (414.7381,\ 605.5706)$，再经中心对齐缩半到 960×540 标签图坐标为 $(207.1190,\ 302.5353)$，与 [8826 测量表](/notes/internship/8826-lesson/measurements.json) 完全一致。**如果写代码时忘加那个 `+2`**，原片纵坐标会整体上偏 $2 \times 1080/425 \approx 5.0824\text{ px}$（半分辨率图偏 $2.54\text{ px}$），整张点云和语义标签就会系统性错位！

**3. DA3 非等比输出分辨率（1920×1080 → 756×420）。** 查看 8827 实际保存的 `003484.npz` / `003540.npz` 中的 `K`：$f_x = 481.4620,\ f_y = 473.4836,\ c_x = 381.9251,\ c_y = 207.7234$。用横纵各自缩放比 $s_x = 756/1920 = 0.39375$ 与 $s_y = 420/1080 \approx 0.38889$ 检验：
$1222.760593 \times s_x = 481.4620$、$1217.529115 \times s_y = 473.4835$、$969.968424 \times s_x = 381.9251$、$534.145980 \times s_y = 207.7234$——全都在 float32 精度内吻合！而且它表明 DA3 是直接非等比缩放到 $756\times 420$（无裁剪），显存不够时还会退到 504 宽度。**结论：永远以模型返回并保存的 `pred.intrinsics` 为准，绝不凭文件名猜内参。**

```python
# 教学化写法：对应 e04_train.py 第 42 行的像素中心射线构造与行向量旋转
q = np.stack([(xx + 0.5 - cx) / fx,
              (yy + 0.5 - cy) / fy,
              np.ones_like(xx)], axis=-1)
points_camera = depth_z[..., None] * q
points_world = points_camera @ R_cw.T + camera_center
```

## 4. 安装外参展开、射线-道路平面求交与地平线奇异灵敏度

![相机射线与道路平面的交点示意](/notes/internship/figures/ray-plane.png)

*原生可编辑教学示意：相机高度给出唯一已知长度，射线向下的垂直分量决定前进多远才撞到路面。图中示意坐标用于解释几何关系，真实计算见下文 0903 数值代入。*

### 相机到车辆的外参矩阵展开

车头摄像机并不是严格水平向前装在车顶的，而是存在安装侧倾（roll）、上仰（pitch）与偏航（yaw）。在 [common.py 第 186–194 行](/notes/internship/8826-lesson/code/common.py.html#L186) 与 [t04_cloud.py 第 33–38 行](/notes/internship/8826-lesson/code/t04_cloud.py.html#L33) 中，从相机系（右-下-前）到车辆系（右-前-上）的旋转矩阵按如下严格顺序连乘构造：

$$
R_{cv} = R_z(y)\,R_x(p)\,R_y(r)\,P_{cv}, \qquad P_{cv} = \begin{bmatrix} 1 & 0 & 0 \\ 0 & 0 & 1 \\ 0 & -1 & 0 \end{bmatrix}.
$$

分两步理解这条公式：

1. 最右边的置换矩阵 $P_{cv}$ 先把**理想水平安装**的相机轴（右、下、前）直接对准车辆轴（右、前、上）：相机 $+x_c$（右）变成车体 $+X_v$（右），相机 $+z_c$（前）变成车体 $+Y_v$（前），相机 $+y_c$（下）取反变成车体 $+Z_v$（上）。容易验算 $\det(P_{cv}) = +1$。
2. 随后在车体坐标架下依次右乘到左施加三个基本旋转：绕车体前向轴 $+Y_v$ 侧倾 $r$（$R_y(r)$）、绕车体右向轴 $+X_v$ 抬头仰角 $p$（$R_x(p)$）、绕车体竖直轴 $+Z_v$ 偏航 $y$（$R_z(y)$）：

$$
R_y(r)=\begin{bmatrix}\cos r&0&\sin r\\0&1&0\\-\sin r&0&\cos r\end{bmatrix},\quad
R_x(p)=\begin{bmatrix}1&0&0\\0&\cos p&-\sin p\\0&\sin p&\cos p\end{bmatrix},\quad
R_z(y)=\begin{bmatrix}\cos y&-\sin y&0\\\sin y&\cos y&0\\0&0&1\end{bmatrix}.
$$

代入 0903 真实核准外参 `roll = -1.06°`（$-0.018500\text{ rad}$）、`pitch = 5.25°`（$+0.091630\text{ rad}$）、`yaw = -1.93°`（$-0.033685\text{ rad}$），得到与 [8826 测量表](/notes/internship/8826-lesson/measurements.json) 逐位一致的精确外参矩阵：

$$
R_{cv} \approx \begin{bmatrix} 0.999205 & 0.021570 & 0.033537 \\ -0.035364 & 0.090811 & 0.995240 \\ 0.018422 & -0.995635 & 0.091502 \end{bmatrix}.
$$

立刻用第 3 列读它的物理含义：相机光轴 $(0, 0, 1)^T$ 在车辆系中指向 $(0.033537,\ 0.995240,\ 0.091502)^T$——主要朝车头前方，略偏右约 $1.93^\circ$，并且**向上抬起**了约 $\arcsin(0.091502) \approx 5.25^\circ$（正因为光轴微微上仰，地平线落在画面主点之下，近处路面只占图像下半部分）。检验正交性与手性：$\max|R_{cv}^T R_{cv} - I| = 2.22\times 10^{-16}$，$\det(R_{cv}) = +1.000000$。

### 射线与道路平面求交完整公式

设道路在世界系（或车辆系）满足一般平面方程 $\mathbf n^T \mathbf X + b = 0$（$\mathbf n$ 为平面法向量）。从相机中心 $\mathbf C$ 出发、方向为 $\mathbf d$ 的射线参数方程为 $\mathbf X(t) = \mathbf C + t\,\mathbf d$。代入平面方程直接解出参数 $t$：

$$
\mathbf n^T(\mathbf C + t\,\mathbf d) + b = 0 \quad\Longrightarrow\quad t = -\frac{\mathbf n^T\mathbf C + b}{\mathbf n^T\mathbf d}.
$$

特化到项目常用的水平道路近似 $Z_v = 0$（或 ENU 的 $U = 0$），此时 $\mathbf n = (0,0,1)^T$、$b = 0$，相机中心竖直坐标为 $h$（或 $C_U$）：

$$
t = -\frac{h}{d_z}, \qquad \mathbf X = \mathbf C + t\,\mathbf d.
$$

这里再一次与第 2 节的射线长度呼应：

- 若 $\mathbf d_v = R_{cv}\mathbf d_c$ 来自**未归一化射线** $\mathbf d_c = (x_n, y_n, 1)^T$，则解出的 $t = -h / d_{v,z}$ **正好等于该路面点的相机 $Z_c$ 轴向深度**（对应 8827 `e03_depth.py#L48`、`e04_train.py#L43`）；
- 若 $\hat{\mathbf r}_v = R_{cv}\hat{\mathbf r}_c$ 来自**单位射线** $\hat{\mathbf r}_c$，则解出的 $r = -h / \hat r_{v,z}$ **正好等于到相机光心的欧氏距离**（对应 8826 `t04_cloud.py#L60`）。

**用 0903 真实参数手算两个像素：**

1. **近路面像素 $(960, 900)$**：去畸变后 $(x_n, y_n) = (-0.008340,\ 0.308766)$。
   - 用未归一化射线 $\mathbf d_c$ 得 $\mathbf d_v = R_{cv}\mathbf d_c = (0.031864,\ 1.023574,\ -0.216070)^T$，于是轴向深度 $Z_c = -1.475 / (-0.216070) = 6.8265\text{ m}$；
   - 用单位射线 $\hat{\mathbf r}_c$ 得 $\hat{\mathbf r}_v = (0.030445,\ 0.977984,\ -0.206446)^T$，于是欧氏距离 $r = -1.475 / (-0.206446) = 7.1447\text{ m}$；
   - 两种算出的地面交点车体坐标完全一致：$\mathbf X_v = (0.2175,\ 6.9874,\ 0.0000)^T\text{ m}$（差值仅 $8.88\times 10^{-16}\text{ m}$）。
2. **天空像素 $(960, 400)$**：去畸变并转到车辆系得 $\mathbf d_v = (0.022981,\ 0.985486,\ +0.201459)^T$。竖直分量 $d_{v,z} > 0$（射线朝天上指），硬套公式会算出 $t = -7.3216\text{ m} < 0$（交点在相机背后！）。

![真实前摄的语义标签叠加](/notes/internship/media/3540-labels.jpg)

*这张现有分割叠加图说明道路平面求交必须同时满足三个硬门槛：第一，射线明显朝下（如 $d_z < -10^{-3}$）；第二，交点在相机前方且未过远（如 $t > 0$ 且 $< 80\text{ m}$）；第三，像素语义属于道路。标签是模型预测，边界漏分或误分会直接传导给几何求交。*

### 地平线奇异灵敏度：为什么 0.5° 俯仰误差在远处变成米级灾难？

设某条道路射线相对水平面向下的俯角为 $\alpha > 0$，相机高为 $h$，则射线撞击水平路面的前向水平距离与斜距分别为：

$$
D = \frac{h}{\tan\alpha}, \qquad r = \frac{h}{\sin\alpha}.
$$

当相机因为过减速带、加减速点头或外参标定残留误差，俯仰角产生微小偏差 $\Delta\theta_{\text{pitch}}$（等效于俯角变化 $\Delta\alpha = -\Delta\theta_{\text{pitch}}$）时，对 $\alpha$ 求导：

$$
\frac{\partial D}{\partial \theta_{\text{pitch}}} = -\frac{\partial D}{\partial \alpha} = \frac{h}{\sin^2\alpha} = \frac{h^2 + D^2}{h} \approx \frac{D^2}{h} \qquad (D \gg h),
$$

同理对斜距（或射线参数 $t$）有 $\partial t / \partial \theta_{\text{pitch}} \approx t^2 / h$。**误差不是随距离线性增长，而是按距离的平方 $D^2$ 爆炸！**

把真实相机高度 $h = 1.475\text{ m}$ 与一个日常极其容易出现的俯仰误差 $\Delta\theta = 0.5^\circ = 0.008727\text{ rad}$ 代入，同时对比一阶线性近似与精确三角公式（注意仰起与低头并不对称，仰起更逼近地平线奇异点 $\alpha \to 0$，误差更剧烈）：

| 真实距离 $D$ | 射线俯角 $\alpha$ | 一阶线性估算 $(D^2/h)\Delta\theta$ | 抬头 $+0.5^\circ$ 精确落点（误差） | 低头 $-0.5^\circ$ 精确落点（误差） | 每像素纵距 $\|dZ/dv\|$ |
|---:|---:|---:|---:|---:|---:|
| 5.0 m | $16.44^\circ$ | $0.148\text{ m}$ | $5.166\text{ m}\ (+0.166\text{ m})$ | $4.844\text{ m}\ (-0.156\text{ m})$ | $1.51\text{ cm/px}$ |
| 10.0 m | $8.39^\circ$ | $0.592\text{ m}$ | $10.643\text{ m}\ (+0.643\text{ m})$ | $9.429\text{ m}\ (-0.571\text{ m})$ | $5.69\text{ cm/px}$ |
| **20.0 m** | **$4.22^\circ$** | **$2.367\text{ m}$** | **$22.699\text{ m}\ (+2.699\text{ m})$** | **$17.872\text{ m}\ (-2.128\text{ m})$** | **$22.39\text{ cm/px}$** |
| 50.0 m | $1.69^\circ$ | $14.791\text{ m}$ | $71.023\text{ m}\ (+21.023\text{ m})$ | $38.575\text{ m}\ (-11.425\text{ m})$ | $139.33\text{ cm/px}$ |

表格最右一列来自对 $v - c_y \approx f_y h / Z$ 求导得到的纵向地面分辨率退化公式：

$$
\left|\frac{dZ}{dv}\right| = \frac{Z^2 + h^2}{f_y h} \approx \frac{Z^2}{f_y h}.
$$

这两组数字直接解释了整条专栏的四个核心工程设计：

1. **为什么 8826 路面条带只敢取车前 4.8–13.4 m？** 在 20 m 处仅仅 $0.5^\circ$ 俯仰误差就能带来 **+2.70 m** 的距离错位，而在 5–13 m 范围内俯仰敏感度可控得多。
2. **为什么 8826 `t04_cloud.py` 只用 5–25 m 道路像素定尺度、8827 `e04_train.py` 截断 80 m？** 超过 50 m 时 $0.5^\circ$ 点头就会把路面投飞 **+21.0 m**，平面约束完全失真。
3. **为什么高度标定差十几厘米会让整张地图比例全错？** 因为 $\partial D / \partial h = D / h$，相对误差 1:1 透传。0903 把标称 $1.60\text{ m}$ 核准成 $1.475\text{ m}$ 差了 8.5%，正对应 [common.py 第 41–45 行](/notes/internship/8826-lesson/code/common.py.html#L41) 实测的“$h=1.60$ 时车道宽偏大到 3.890 m、位移比偏大到 1.09，调至 1.475 m 后双尺同步归 1”。
4. **为什么远处细裂缝不能靠前摄放大救回来？** 在 10 m 处原片 1 像素纵向已占 5.69 cm，20 m 处高达 22.39 cm；几毫米宽的裂缝连半个像素都占不满，因此病害精测必须靠贴近路面的后摄，前摄只负责环境上下文。

## 5. IPM 逆透视映射、平面诱导单应性与非地面扇形拖影

![后摄与前摄道路正射 IPM 拼图样张](/notes/internship/media/8820-02-ortho-samples.jpg)

*项目真实道路正射样张：每个像素对应固定地面尺寸的米制网格，便于直接比较车道线间距与帧间平面刚体位移。*

IPM（Inverse Perspective Mapping，逆透视映射）不是把透视照片生硬拉成长方形，而是**严格按物理平面重建鸟瞰正射图**。以 8826 的 [t01d_strips.py](/notes/internship/8826-lesson/code/t01d_strips.py.html#L20) 为例，先在车辆地面 $Z_v = 0$ 上铺设一块米制网格：横向 $X_v \in [-9,\ 9]\text{ m}$，纵向 $Y_v \in [4.8,\ 13.4]\text{ m}$，栅格间距 `0.02 m/px`，得到 $900 \times 430$ 个地面格点（列 $c$、行 $r$）：

$$
X_v = -9 + (c + 0.5)\times 0.02, \qquad Y_v = 13.4 - (r + 0.5)\times 0.02, \qquad Z_v = 0.
$$

### 反向采样与两类平面单应矩阵

IPM 实现必须采用**反向采样（Backward Warping）**：遍历输出正射网格上的每一个地面格点 $(X_v, Y_v, 0)$，正向投影回原照片找到浮点像素坐标 $(u_d, v_d)$，再用双线性或双三次插值（`cv2.remap`）读取颜色，用**最近邻插值**读取语义类别。如果反过来遍历原照片像素往输出网格“泼溅”，远处 1 个原像素覆盖几十厘米地面，输出图上会布满空洞。

在去畸变后的理想针孔模型下，这种“平面到图像”的映射是一个 $3\times 3$ 射影变换——**单应矩阵（Homography）**。设车辆系到相机系的旋转与平移为 $R_{vc} = R_{cv}^T$、$\mathbf t_{vc} = -R_{cv}^T(0,0,h)^T$，将 $R_{vc}$ 按列写作 $[\mathbf r_1\ \mathbf r_2\ \mathbf r_3]$，因为路面点 $Z_v = 0$ 消去了第三列，故：

$$
\begin{aligned}
Z_c\begin{bmatrix} u \\ v \\ 1 \end{bmatrix}
&= K\left(\mathbf r_1 X_v + \mathbf r_2 Y_v + \mathbf t_{vc}\right) \\
&= K\begin{bmatrix} \mathbf r_1 & \mathbf r_2 & \mathbf t_{vc} \end{bmatrix} \begin{bmatrix} X_v \\ Y_v \\ 1 \end{bmatrix}
= H_{g\to i}\begin{bmatrix} X_v \\ Y_v \\ 1 \end{bmatrix}.
\end{aligned}
$$

更一般地，如果同一个物理平面在视角 1 相机系中的方程为 $\mathbf n^T \mathbf X_1 + d = 0$（即 $-\frac{1}{d}\mathbf n^T \mathbf X_1 = 1$），视角 1 到视角 2 的相对位姿为 $\mathbf X_2 = R_{vc}\mathbf X_1 + \mathbf t$，那么把 $1 = -\frac{1}{d}\mathbf n^T \mathbf X_1$ 乘在平移项上，就能把平移并进旋转矩阵中：

$$
\mathbf X_2 = R_{vc}\mathbf X_1 + \mathbf t\left(-\frac{\mathbf n^T \mathbf X_1}{d}\right) = \left(R_{vc} - \frac{\mathbf t\,\mathbf n^T}{d}\right)\mathbf X_1.
$$

两侧利用 $\mathbf X_1 = Z_1 K^{-1}\tilde{\mathbf u}_1$ 与 $Z_2\tilde{\mathbf u}_2 = K\mathbf X_2$，立刻推出经典的两视**平面诱导单应矩阵**：

$$
\lambda\,\tilde{\mathbf u}_2 = H\,\tilde{\mathbf u}_1, \qquad H = K\left(R_{vc} - \frac{\mathbf t\,\mathbf n^T}{d}\right)K^{-1}.
$$

*符号自检：若平面方程写成 $\mathbf n^T\mathbf X_1 = d$（$d>0$ 为相机到平面距离），则上式括号内减号变为加号 $R_{vc} + \frac{\mathbf t\mathbf n^T}{d}$；读不同论文和代码时务必先看清平面常数项 $d$ 的符号约定。* 在有畸变的原片上（如 `BEVRenderer`），不会直接拿单个 $3\times 3$ 矩阵 `warpPerspective`，而是先算地面点转相机系的归一化坐标 $(x_n, y_n)$，再过一遍 Brown-Conrady 畸变公式得到原片采样表。

### 为什么非地面物体会被拉成扇形拖影？

单应矩阵成立的**唯一前提是目标点真实落在平面 $Z_v = 0$ 上**。如果前方 $Y = 10\text{ m}$ 处停着一辆车，车身上某点实际离地高度为 $z_o > 0$（满足 $z_o < h$），而 IPM 强行把过相机光心 $(0, 0, h)$ 与物体点 $(X, Y, z_o)$ 的射线延长到地面 $Z_v = 0$，由相似三角形立得虚假落点坐标：

$$
\frac{Y_{\text{proj}}}{Y} = \frac{X_{\text{proj}}}{X} = \frac{h}{h - z_o} \quad\Longrightarrow\quad (X_{\text{proj}},\ Y_{\text{proj}}) = \frac{h}{h - z_o}(X,\ Y).
$$

代入 0903 真实相机高度 $h = 1.475\text{ m}$、前方 $Y = 10\text{ m}$ 处的车尾，看看不同高度的车身被拉到了哪里：

| 车身离地高度 $z_o$ | 径向拉伸倍数 $h/(h - z_o)$ | $Y=10\text{ m}$ 处被投到地面的虚假距离 $Y_{\text{proj}}$ |
|---:|---:|---:|
| $0.00\text{ m}$（轮胎接地） | $1.000\times$ | $10.00\text{ m}$（准确） |
| $0.50\text{ m}$（保险杠） | $1.513\times$ | $15.13\text{ m}$ |
| $1.00\text{ m}$（后备箱/车窗下沿） | $3.105\times$ | **$31.05\text{ m}$** |
| $1.20\text{ m}$（车窗中部） | $5.364\times$ | **$53.64\text{ m}$** |
| $1.40\text{ m}$（接近光心高度的车顶） | $19.667\times$ | **$196.67\text{ m}$** |

同一辆竖直的汽车，从地面轮胎（10 m）一路沿着背离相机的放射方向被扯长到近 200 m，横坐标 $X$ 也按同比例向外张开，于是在俯视 IPM 图上形成一把巨大的**扇形拖影**！一旦高度 $z_o \ge h$（例如高大的厢式货车顶部、龙门架或路灯），射线甚至指向地平线上方，根本不会与地面相交。这也是为什么在渲染 IPM 路面条带与做条带匹配前，必须先用 SAM 3 把车辆连同车底阴影一起挖掉。

## 6. 时间同步为什么也是几何误差？速度耦合与弯道弦高

很多初学者会把“时间对齐”当成数据工程里的配角，但在以 $10\text{–}15\text{ m/s}$ 移动的巡检车上，**时钟误差与车速直接相乘，就是米级空间几何误差**。

### 速度耦合与真实序列时钟问题

假如定位记录属于时刻 $t + \tau$，照片曝光却属于时刻 $t$，匀速直行下的沿路定位偏移为：

$$
\Delta s \approx v\,\tau.
$$

当车速 $v = 50\text{ km/h} = 50/3.6 \approx 13.89\text{ m/s}$、时钟超前 $\tau = 0.56\text{ s}$（如 0924 后摄分支所扣除的定位超前量）时，仅时延就会带来 **$7.78\text{ m}$** 的沿路错位——比视觉里程计几厘米的匹配残差大了整整两个数量级！如果去程和回程方向相反，同一处路口的地图甚至会互相错开两倍（约 15.5 m）。

需要特别强调的是，**绝对不能把某个序列的时延常数硬套给其他序列**：

- **0903 序列**（[t01e_time.py](/notes/internship/8826-lesson/code/t01e_time.py.html#L19)）：实测查明三个独立原因——① 25 fps 原片按 `4,4,4,5,4,4,5` 不均匀抽帧（每 7 帧即 1.2 s 含 5 个 0.16 s、2 个 0.20 s）；② MP4 里存在 13 个解不出的坏样本不占拍摄时刻，导致逻辑帧号与解码序号逐步错开（例如业务帧 **3540** 对应成功解码索引 **3537**，见 [video0903.py](/notes/internship/8826-lesson/code/video0903.py.html#L32)）；③ 相机与黑匣子存在钟速比 `alpha = 1.0012` 与起点偏移 `T0 = 0.86 s`，外加 65 个滑窗残余缓变修正。
- **1012 序列**：独立取证中甚至发现文件名 Unix 时间戳按 UTC+8 解析与清单本地时间相差整整 8 小时（时区换算不一致），必须回到容器与清单逐项核对。

### 1 Hz GNSS 线性插值与弯道弦高误差

就算时钟偏移完全归零，低频定位采样本身仍会在弯道上引入几何偏差。黑匣子或 GNSS 常见输出频率为 1 Hz（采样间隔 $\Delta t = 1\text{ s}$），而前摄帧率约 5.83 Hz，必须对相邻两个 1 Hz 定位点做线性插值来获得每帧先验位置。

当车辆以速度 $v$ 沿曲率半径为 $R$ 的弯道行驶时，相邻两个定位点之间的弦长约为 $L \approx v\,\Delta t$。用直线弦替代真实圆弧，在两采样点中点（$t + 0.5\text{ s}$）处产生的最大横向径向误差——**弦高（Sagitta）**——由勾股定理给出：

$$
\delta_{\text{sag}} = R - \sqrt{R^2 - \left(\frac{L}{2}\right)^2} = \frac{L^2/4}{R + \sqrt{R^2 - L^2/4}} \approx \frac{L^2}{8R} = \frac{v^2(\Delta t)^2}{8R}.
$$

代入两种真实城市场景验算（$\Delta t = 1\text{ s}$）：

- **城市主干道缓弯**（$v = 50\text{ km/h} = 13.89\text{ m/s},\ R = 100\text{ m}$）：精确弦高 $\delta_{\text{sag}} = 0.2414\text{ m}$（近似式 $0.2411\text{ m}$），单靠线性插值已偏离车道近四分之一米；
- **交叉口右转弯道**（$v = 36\text{ km/h} = 10.00\text{ m/s},\ R = 25\text{ m}$）：精确弦高 $\delta_{\text{sag}} = 0.5051\text{ m}$（近似式 $0.5000\text{ m}$），直接切进弯道内侧半米！

同样原理也支配着轨迹的高斯平滑切弯量。在曲率半径 $R$ 的圆弧上做标准差为 $\sigma$ 的沿里程高斯平滑，向弯内收缩的切弯量约为 $\delta_{\text{cut}} \approx \sigma^2/(2R)$：如果拿直路上的强平滑 $\sigma = 15\text{ m}$ 直接套在 $R = 50\text{ m}$ 的弯道上，会一口气切弯 **$2.25\text{ m}$**！这就是 [common.py 第 145–153 行](/notes/internship/8826-lesson/code/common.py.html#L145) 必须根据曲率动态混合直路 $\sigma = 15\text{ m}$ 与弯道 $\sigma = 4\text{ m}$（切弯量降到 $0.16\text{ m}$）的精确数学原因。

**排查铁律：** 永远按“先核业务帧号与真实解码帧对应 → 再核照片与定位时钟基准 → 再查采样插值与弯道曲率 → 最后算重投影与匹配”的顺序推进。

## 7. 两张条带怎样求位移：DoG 带通、ZNCC 与双向 LK 光流

![真实 3540 附近保存的道路条带与一次失败匹配](/notes/internship/8826-lesson/strips.png)

*8826 实际保存的 3539→3540 道路条带（每格 2 cm）：左侧为相邻帧条带与道路掩膜，右侧记录了在车辆遮挡与光照纹理变化下的一次失败匹配。*

有了逐帧米制 IPM 路面条带 $A(x,y)$ 和 $B(x,y)$（$A$ 在前，$B$ 在后），如果路面静止、车辆向前移动并轻微转向，同一块沥青与标线在 $B$ 帧里会向下平移并小幅旋转。8826 的 [t01a_vo.py](/notes/internship/8826-lesson/code/t01a_vo.py.html#L30) 用“**DoG 带通滤波 → 半分辨率 ZNCC 粗平移 → 全分辨率角点与双向金字塔 LK 光流 → RANSAC 刚体检验**”四级流水线解算这段相对运动。

### 高斯差分（DoG）带通滤波：去掉光照渐变

两张条带不能直接拿原始亮度做像素差，因为行道树阴影、云层明暗与镜头渐晕会给画面叠加一层缓慢变化的低频亮度斜坡。[t01a_vo.py 第 30–32 行](/notes/internship/8826-lesson/code/t01a_vo.py.html#L30) 先对灰度图做高斯差分（Difference of Gaussians, DoG）：

$$
I_{\text{bp}} = G_{\sigma_1} * I - G_{\sigma_2} * I, \qquad \sigma_1 = 1.2\text{ px}\ (2.4\text{ cm}),\quad \sigma_2 = 10.0\text{ px}\ (20\text{ cm}).
$$

看它在空间频率 $\omega$ 下的传递函数：

$$
\hat H_{\text{DoG}}(\omega) = \exp\!\left(-\frac{\sigma_1^2 \omega^2}{2}\right) - \exp\!\left(-\frac{\sigma_2^2 \omega^2}{2}\right).
$$

- 当 $\omega \to 0$（大面积亮度偏移与阴影渐变），$\hat H_{\text{DoG}}(0) = 1 - 1 = 0$，低频光照变化被彻底剥除；
- 当 $\omega \to \infty$（像素级传感器噪点），$\sigma_1 = 1.2\text{ px}$ 将其压低；
- 中频段（2.4 cm 到 20 cm 尺度的沥青粗颗粒、修补缝与车道线边缘）被干净地保留下来。

### 去均值归一化互相关（ZNCC）与无纹理退化

在定位预测的纵向位移 $m_{\text{pred}}$ 附近，代码把 $A$ 帧中间 10 m 的远半部截成模板 $T$，在 $B$ 帧搜索窗 $I$ 中以半分辨率滑动，计算 OpenCV `TM_CCOEFF_NORMED` 分数——即**去均值归一化互相关（Zero-mean Normalized Cross-Correlation, ZNCC）**：

$$
\begin{aligned}
S(\Delta c, \Delta r) &= \frac{\sum_{(c,r)\in\Omega}\tilde T(c,r)\,\tilde I_{\Delta}(c,r)}{\sqrt{\sum_{(c,r)\in\Omega}\tilde T(c,r)^2 \sum_{(c,r)\in\Omega}\tilde I_{\Delta}(c,r)^2}} \in [-1, 1], \\
\tilde T(c,r) &= T(c,r) - \bar T, \qquad \tilde I_{\Delta}(c,r) = I(c+\Delta c, r+\Delta r) - \bar I_{\Delta}.
\end{aligned}
$$

**仿射光照不变性检验：** 若整块路面亮度变成 $I' = \alpha I + \beta$（$\alpha > 0$），则 $I' - \bar I' = \alpha(I - \bar I)$，分子与分母中的 $\alpha$ 精确约去，$\beta$ 在减均值时消去，因此 ZNCC 分数严格不变。

但 ZNCC 有两个典型退化边界：

1. **无纹理区域分母趋零**：如果模板几乎被车辆遮挡或路面一片均质，分母方差极小，微小噪声也能碰出高分。因此 [t01a_vo.py 第 75 行](/notes/internship/8826-lesson/code/t01a_vo.py.html#L75) 先检查模板带通均值 `mean(|T2|) >= 0.05`，不足直接判失败；并且掩膜外区域必须排除或置零，绝不能把涂黑边界当真实纹理匹配。
2. **长直标线的孔径模糊与周期虚线多峰**：如果视野里只有两条笔直的长实线，横向挪 2 像素分数就暴跌，但沿车道方向挪 20 像素图像几乎一样，分数曲面变成一条沿路的平顶“脊线”；若只有周期虚线，还会在一个虚线周期外冒出第二个几乎等高的假峰。这就是“**横向可信、沿路模糊**”的物理本质。

### 金字塔 LK 光流与前向-后向往返校验

半分辨率 ZNCC 只给整像素粗平移 `(dc0, m0)`，无法解出精细旋转和亚像素位移。接下来程序在道路有效区内部（先做 9×9 腐蚀避免把掩膜边界误当角点）提取最多 700 个 Shi-Tomasi 角点，以粗平移为初值做**金字塔 Lucas-Kanade（LK）光流**追踪。

LK 光流假设一个小窗口 $\mathcal W$（代码用 $31\times 31$）内相邻两帧亮度恒常：$I(x + \delta x, y + \delta y, t+1) \approx I(x, y, t)$。作一阶泰勒展开得光流约束方程 $I_x \delta x + I_y \delta y + I_t = 0$。对窗口内全部像素联立最小二乘，导出 $2\times 2$ 正规方程：

$$
\underbrace{\begin{bmatrix} \sum_{\mathcal W} I_x^2 & \sum_{\mathcal W} I_x I_y \\ \sum_{\mathcal W} I_x I_y & \sum_{\mathcal W} I_y^2 \end{bmatrix}}_{M_{\text{struct}}} \begin{bmatrix} \delta x \\ \delta y \end{bmatrix} = -\begin{bmatrix} \sum_{\mathcal W} I_x I_t \\ \sum_{\mathcal W} I_y I_t \end{bmatrix}.
$$

左边对称矩阵 $M_{\text{struct}}$ 正是图像局部的**结构张量（Harris 矩阵）**：

- 只有在两个方向都有明显灰阶梯度的**角点**处，$M_{\text{struct}}$ 的两个特征值 $\lambda_1, \lambda_2$ 都足够大，矩阵良态可逆，位移 $(\delta x, \delta y)$ 才唯一可解；
- 在纯直边（如实线边沿）上，沿切向梯度为零，一个特征值趋零，方程秩亏——这就是 LK 光流版本的孔径问题；
- 因为相邻两帧车可能前进 2–4 m（100–200 px），直接展开泰勒级数会失效，所以代码先用 ZNCC 粗位移对齐初值（`OPTFLOW_USE_INITIAL_FLOW`），再做两层图像金字塔由粗到细迭代精化。

更关键的一道防线是**前向-后向往返校验（Forward-Backward Check）**（[t01a_vo.py 第 88–90 行](/notes/internship/8826-lesson/code/t01a_vo.py.html#L88)）：

1. 前向追踪：从帧 $A$ 的角点 $\mathbf p_0$ 追到帧 $B$ 的 $\mathbf p_1$；
2. 反向追踪：再从帧 $B$ 的 $\mathbf p_1$ 往回追回帧 $A$ 得到 $\mathbf p_{\text{back}}$；
3. 只保留满足往返闭环误差 $\|\mathbf p_{\text{back}} - \mathbf p_0\|_2 < 0.8\text{ px}$ 且 $\mathbf p_1$ 落在帧 $B$ 有效路面掩膜内的点。

通过往返校验的点再进入 200 次两点 RANSAC 刚体拟合（内点门限 3 cm、转角 $|\theta| \le 0.14\text{ rad}$、且前进量必须落在定位预测的 $0.72\text{–}1.5$ 倍门控区间内，防止堵车跟车时把相对静止的前车当成路面）。注意：**即使 ZNCC 峰值很高，也不保证最终通过刚体检验**——例如 8826 实测的 3539→3540 帧对，粗相关峰高达 `pk = 0.7747`、通过往返光流的点多达 `n = 383`，但受局部速度门控与大车遮挡影响，最终 `ok = False`，没有产出有效运动边（见 [8826 测量表](/notes/internship/8826-lesson/measurements.json)）。

## 8. 2D 平面刚体配准：Kabsch / Procrustes 证明与 3 点手算例题

拿到一组通过 RANSAC 筛选的地面内点对应 $\{(\mathbf b_i, \mathbf a_i)\}_{i=1}^n \subset \mathbb R^2$（按 [t01a_vo.py 第 41–49 行](/notes/internship/8826-lesson/code/t01a_vo.py.html#L41) 的记号：$\mathbf b_i$ 在后帧 $B$ 地面系、$\mathbf a_i$ 在前帧 $A$ 地面系，对应权重 $w_i > 0$ 且已归一化 $\sum_{i=1}^n w_i = 1$），我们要找最优的二维旋转矩阵 $R(\theta) \in SO(2)$ 与平移向量 $\mathbf t \in \mathbb R^2$，最小化加权平方误差：

$$
E(\theta, \mathbf t) = \sum_{i=1}^n w_i \left\| R(\theta)\mathbf b_i + \mathbf t - \mathbf a_i \right\|_2^2, \qquad R(\theta) = \begin{bmatrix} \cos\theta & -\sin\theta \\ \sin\theta & \cos\theta \end{bmatrix}.
$$

### 完整解析证明（去中心化 → 互协方差 → 闭式解与 SVD 统一）

**第一步：对平移 $\mathbf t$ 求梯度消元。** $E(\theta, \mathbf t)$ 是关于 $\mathbf t$ 的严格凸二次函数，令偏导数为零：

$$
\frac{\partial E}{\partial \mathbf t} = 2\sum_{i=1}^n w_i\left(R\mathbf b_i + \mathbf t - \mathbf a_i\right) = \mathbf 0 \quad\Longrightarrow\quad \mathbf t^* = \bar{\mathbf a} - R\,\bar{\mathbf b},
$$

其中 $\bar{\mathbf b} = \sum_{i=1}^n w_i \mathbf b_i$、$\bar{\mathbf a} = \sum_{i=1}^n w_i \mathbf a_i$ 分别是两组点的加权质心。几何含义非常直观：**最优刚体变换必然先把源点质心准确对齐到目标点质心**。

**第二步：代入 $\mathbf t^*$，把问题约化为纯旋转最大化迹。** 记去中心化坐标 $\tilde{\mathbf b}_i = \mathbf b_i - \bar{\mathbf b}$、$\tilde{\mathbf a}_i = \mathbf a_i - \bar{\mathbf a}$。利用旋转不改变向量长度 $\|R\tilde{\mathbf b}_i\|_2^2 = \|\tilde{\mathbf b}_i\|_2^2$：

$$
\begin{aligned}
E(R, \mathbf t^*) &= \sum_{i=1}^n w_i\left\|R\tilde{\mathbf b}_i - \tilde{\mathbf a}_i\right\|_2^2 \\
&= \underbrace{\sum_{i=1}^n w_i\left(\|\tilde{\mathbf b}_i\|_2^2 + \|\tilde{\mathbf a}_i\|_2^2\right)}_{\text{与 }R\text{ 无关的常数}} - 2\sum_{i=1}^n w_i\,\tilde{\mathbf a}_i^T R\,\tilde{\mathbf b}_i.
\end{aligned}
$$

利用标量的迹等于自身以及迹的循环不变性 $\operatorname{tr}(\tilde{\mathbf a}_i^T R\tilde{\mathbf b}_i) = \operatorname{tr}(R\tilde{\mathbf b}_i\tilde{\mathbf a}_i^T)$，定义 $2\times 2$ **加权互协方差矩阵** $H$：

$$
H = \sum_{i=1}^n w_i\,\tilde{\mathbf b}_i \tilde{\mathbf a}_i^T = \begin{bmatrix} H_{00} & H_{01} \\ H_{10} & H_{11} \end{bmatrix},
$$

于是最小化 $E$ 完全等价于**最大化** $\operatorname{tr}(R(\theta)\,H)$！

**第三步（2D 闭式求导解）：** 直接把 $R(\theta)H$ 乘开取对角线之和：

$$
\begin{aligned}
f(\theta) &= \operatorname{tr}\!\left(\begin{bmatrix} \cos\theta & -\sin\theta \\ \sin\theta & \cos\theta \end{bmatrix} \begin{bmatrix} H_{00} & H_{01} \\ H_{10} & H_{11} \end{bmatrix}\right) \\
&= (H_{00} + H_{11})\cos\theta + (H_{01} - H_{10})\sin\theta.
\end{aligned}
$$

记 $C = H_{00} + H_{11}$、$S = H_{01} - H_{10}$，对其求一阶与二阶导数：

$$
f'(\theta) = -C\sin\theta + S\cos\theta = 0, \qquad f''(\theta) = -C\cos\theta - S\sin\theta.
$$

当 $(C, S) \ne (0,0)$ 时，上式有两个相差 $\pi$ 的驻点；要满足极大值条件 $f''(\theta^*) = -\sqrt{C^2 + S^2} < 0$，必须要求 $\cos\theta^*$ 与 $C$ 同号、$\sin\theta^*$ 与 $S$ 同号，因此**全局唯一最优解**为：

$$
\theta^* = \operatorname{atan2}\!\left(H_{01} - H_{10},\ H_{00} + H_{11}\right), \qquad \mathbf t^* = \bar{\mathbf a} - R(\theta^*)\bar{\mathbf b}.
$$

请直接核对 [t01a_vo.py 第 46–49 行](/notes/internship/8826-lesson/code/t01a_vo.py.html#L46)：

```python
H = ((PB - cb) * w[:, None]).T @ (PA - ca)
th = np.arctan2(H[0, 1] - H[1, 0], H[0, 0] + H[1, 1])
c, s = np.cos(th), np.sin(th); R = np.array([[c, -s], [s, c]])
return th, ca - R @ cb
```

每一行与上面的推导逐符号一致！

**与一般 $d$ 维 Kabsch / Procrustes SVD 解的关系：** 在三维或任意维空间中，对 $H$ 做奇异值分解 $H = U\Sigma V^T$（$\Sigma = \operatorname{diag}(\sigma_1,\dots,\sigma_d),\ \sigma_k \ge 0$），则 $\operatorname{tr}(RH) = \operatorname{tr}(V^T R U \Sigma) = \sum_k (V^T R U)_{kk}\sigma_k \le \sum_k \sigma_k$。当 $Q = V^T R U = I$ 即 $R = V U^T$ 时取得无约束正交上界；为了禁止行列式为 $-1$ 的镜像反射，需将最小奇异值对应的符号修正为 $d_{\text{sign}} = \det(V U^T) \in \{+1,-1\}$，得：

$$
R^*_{\text{SVD}} = V\operatorname{diag}(1, \dots, 1, \det(VU^T))U^T.
$$

二维闭式 `atan2` 解自动锁定在 $SO(2)$（永远 $\det R = +1$，绝不出现镜像解），无需调用矩阵 SVD，速度极快，在 RANSAC 200 次内循环中尤为划算；两者在数学上完全等价。

### 完整 3 点手算例题（闭式解与 SVD 互验）

**题目（教学例题）：** 设后帧 $B$ 地面系 3 个等权匹配点为 $\mathbf b_1=(0, 6)$、$\mathbf b_2=(4, 6)$、$\mathbf b_3=(2, 9)$（单位 m），它们在前帧 $A$ 地面系中的实测对应位置为 $\mathbf a_1=(-0.10, 8.50)$、$\mathbf a_2=(3.90, 8.69)$、$\mathbf a_3=(1.75, 11.58)$。求最优刚体变换 $(\theta^*, \mathbf t^*)$ 与拟合 RMS。

**逐行手算：**

**第 1 步（求质心，等权 $w_i = 1/3$）：**

$$
\bar{\mathbf b} = \left(\frac{0+4+2}{3},\ \frac{6+6+9}{3}\right) = (2.00,\ 7.00),
$$

$$
\bar{\mathbf a} = \left(\frac{-0.10+3.90+1.75}{3},\ \frac{8.50+8.69+11.58}{3}\right) = (1.85,\ 9.59).
$$

**第 2 步（去中心化）：**

$$
\begin{aligned}
\tilde{\mathbf b}_1 &= (-2,-1), & \tilde{\mathbf b}_2 &= (2,-1), & \tilde{\mathbf b}_3 &= (0,2), \\
\tilde{\mathbf a}_1 &= (-1.95,-1.09), & \tilde{\mathbf a}_2 &= (2.05,-0.90), & \tilde{\mathbf a}_3 &= (-0.10,1.99).
\end{aligned}
$$

**第 3 步（计算累加互协方差 $S = 3H = \sum_{i=1}^3 \tilde{\mathbf b}_i \tilde{\mathbf a}_i^T$，正数因子 $3$ 在 `atan2` 中自动约去）：**

- $S_{00} = (-2)(-1.95) + (2)(2.05) + (0)(-0.10) = 3.90 + 4.10 = 8.00$；
- $S_{01} = (-2)(-1.09) + (2)(-0.90) + (0)(1.99) = 2.18 - 1.80 = 0.38$；
- $S_{10} = (-1)(-1.95) + (-1)(2.05) + (2)(-0.10) = 1.95 - 2.05 - 0.20 = -0.30$；
- $S_{11} = (-1)(-1.09) + (-1)(-0.90) + (2)(1.99) = 1.09 + 0.90 + 3.98 = 5.97$。

**第 4 步（求最优转角与旋转矩阵）：**

$$
\theta^* = \operatorname{atan2}(0.38 - (-0.30),\ 8.00 + 5.97) = \operatorname{atan2}(0.68,\ 13.97) \approx 0.048637\text{ rad} \approx 2.7867^\circ,
$$

$$
R(\theta^*) \approx \begin{bmatrix} 0.998817 & -0.048618 \\ 0.048618 & 0.998817 \end{bmatrix}.
$$

**第 5 步（求最优平移）：**

$$
\begin{aligned}
\mathbf t^* &= \begin{bmatrix} 1.85 \\ 9.59 \end{bmatrix} - \begin{bmatrix} 0.998817 & -0.048618 \\ 0.048618 & 0.998817 \end{bmatrix}\begin{bmatrix} 2.00 \\ 7.00 \end{bmatrix} \\
&= \begin{bmatrix} 1.85 - 1.657308 \\ 9.59 - 7.088958 \end{bmatrix} \approx \begin{bmatrix} 0.192692 \\ 2.501042 \end{bmatrix}\text{ m}.
\end{aligned}
$$

**第 6 步（回代检验残差与 SVD 互验）：** 三个点的拟合残差 $\mathbf a_i - (R^*\mathbf b_i + \mathbf t^*)$ 依次为 $(-0.98,\ 6.05)\text{ mm}$、$(3.75,\ 1.58)\text{ mm}$、$(-2.76,\ -7.64)\text{ mm}$，均方根误差 $\text{RMS} = 6.33\text{ mm}$。用通用 SVD 算法重算，得到 $\max|R^* - R^*_{\text{SVD}}| = 5.55\times 10^{-16}$，完全一致。

## 9. 平面位姿图（2D Pose Graph）：残差、雅可比、法方程与 LM 阻尼

只把成千上万对相邻帧刚体运动依次累加，哪怕每步只错 0.05° 转角、1 cm 平移，跑几公里就会积累出几十米的航向弯曲与漂移；反过来，只相信 1 Hz GNSS 定位，米级抖动会让相邻两张正射条带拼成锯齿。**平面位姿图**把两者放进同一个非线性最小二乘目标里协同折中：**短距离局部形状听视觉里程计，长距离宏观走向听定位先验**。

### 节点状态与三类观测边

在 8826 的 [t01f_track.py 第 77–109 行](/notes/internship/8826-lesson/code/t01f_track.py.html#L77) 中，共有 $K$ 个有效条带节点（0903 为 $K = 6640$），全部待估未知量拼成 $3K$ 维状态向量：

$$
\mathbf x = \left(E_0,\dots,E_{K-1},\ N_0,\dots,N_{K-1},\ \psi_0,\dots,\psi_{K-1}\right)^T \in \mathbb R^{3K}.
$$

图中包含三类约束（均做白化归一化，变成无量纲残差）：

**1. 条带相对运动边 $(a \to b)$**（相邻帧与隔一帧，要求内点数 `ninl >= 12`）：先将世界坐标差 $\Delta E = E_b - E_a$、$\Delta N = N_b - N_a$ 投影回起点帧 $a$ 的车辆右向（$\text{lat}$）与前向（$\text{fwd}$），再与实测 $(dx, dy, d\theta)$ 作差：

$$
\text{lat} = \Delta E\cos\psi_a - \Delta N\sin\psi_a, \qquad \text{fwd} = \Delta E\sin\psi_a + \Delta N\cos\psi_a,
$$

$$
r_1 = \frac{\text{lat} - dx}{\sigma_x}, \qquad r_2 = \frac{\text{fwd} - dy}{\sigma_y}, \qquad r_3 = \frac{\operatorname{wrap}(\psi_a - \psi_b - d\theta)}{\sigma_\theta}.
$$

这里的 $\sigma_x, \sigma_y, \sigma_\theta$ 控制信息矩阵各向异性：正常高内点边取 $\sigma_x = 0.015\text{ m}$、$\sigma_y = 0.02 + 0.02|dy|\text{ m}$，横向惩罚远强于纵向，把“横向标线约束硬、沿路标线约束软”的先验写进了数学权重里。注意 `r3` 中的减号：按条带约定 $\mathbf p_A = R(d\theta)\mathbf p_B + \mathbf t$，车头顺时针右转时 $\psi_b > \psi_a$ 而 $d\theta < 0$，故 $\psi_a - \psi_b \approx d\theta$。

**2. 整幅画面两视转角边替换**（[t01f_track.py 第 48–55 行](/notes/internship/8826-lesson/code/t01f_track.py.html#L48)）：窄条带对小转角敏感度有限，8826 用整幅去畸变画面 SIFT 本质矩阵求得的相邻两视转角 $d\theta_{\text{new}}$（要求内点像移中位数 $> 8\text{ px}$）替换条带转角，并设更紧的角度标准差 $\sigma_\theta = 0.06^\circ$；由于转角变了，同时按条带中心距车约 $9.1\text{ m}$ 同步补偿横移：

$$
dx \leftarrow dx - (d\theta - d\theta_{\text{new}})\cdot 9.1,
$$

确保转动旋转中心位于车前 9.1 m 的路面纹理区，不破坏已对齐的路面对应。如果相邻节点完全没有视觉边，代码用较松的定位补边（$\sigma_x = 0.30\text{ m},\ \sigma_\theta = 2.0^\circ$）维持图连通。

**3. GNSS 位置先验边（每个节点 2 维）**：

$$
g_E = \frac{E_k - G_{E,k}}{\sigma_{g,k}}, \qquad g_N = \frac{N_k - G_{N,k}}{\sigma_{g,k}},
$$

正常路段 $\sigma_g = 2.0\text{ m}$；在隧道内与出洞后 75 帧定位恢复缓冲期内，黑匣子定位是航位推算且出洞会有跳变，代码自动放宽到 $\sigma_g = 15.0\text{ m}$，让方程不奇异但绝不把局部轨迹拽歪。

### 精确解析雅可比推导

要把非线性残差在当前点 $\mathbf x$ 附近线性化 $\mathbf r(\mathbf x + \Delta\mathbf x) \approx \mathbf r(\mathbf x) + J\Delta\mathbf x$，需要对每个状态变量求偏导。以单条视觉运动边为例，对 $\text{lat}$ 和 $\text{fwd}$ 分别求导：

$$
\begin{aligned}
\frac{\partial\,\text{lat}}{\partial E_b} &= \cos\psi_a, & \frac{\partial\,\text{lat}}{\partial N_b} &= -\sin\psi_a, \\
\frac{\partial\,\text{lat}}{\partial E_a} &= -\cos\psi_a, & \frac{\partial\,\text{lat}}{\partial N_a} &= \sin\psi_a,
\end{aligned}
$$

$$
\frac{\partial\,\text{lat}}{\partial \psi_a} = -\Delta E\sin\psi_a - \Delta N\cos\psi_a = -\text{fwd}.
$$

同理对 $\text{fwd}$ 求导：

$$
\begin{aligned}
\frac{\partial\,\text{fwd}}{\partial E_b} &= \sin\psi_a, & \frac{\partial\,\text{fwd}}{\partial N_b} &= \cos\psi_a, \\
\frac{\partial\,\text{fwd}}{\partial E_a} &= -\sin\psi_a, & \frac{\partial\,\text{fwd}}{\partial N_a} &= -\cos\psi_a,
\end{aligned}
$$

$$
\frac{\partial\,\text{fwd}}{\partial \psi_a} = \Delta E\cos\psi_a - \Delta N\sin\psi_a = +\text{lat}.
$$

角度残差 $r_3$ 的偏导数更简洁：$\frac{\partial r_3}{\partial \psi_a} = +1/\sigma_\theta$，$\frac{\partial r_3}{\partial \psi_b} = -1/\sigma_\theta$；GNSS 先验边仅对本节点自身求导得 $1/\sigma_{g,k}$。打开 [t01f_track.py 第 96–102 行](/notes/internship/8826-lesson/code/t01f_track.py.html#L96) 对照，你会发现每一项的列索引和正负号与这组解析导数完全吻合！

### Huber 鲁棒核、稀疏法方程与 LM 阻尼更新

真实路测里难免混进个别错配视觉边或 GNSS 多径跳点。若用纯平方损失 $\frac{1}{2}r^2$，一条 $10\sigma$ 离群边的梯度是正常边的 10 倍，会把整段轨迹硬生生拉弯。代码采用 **Huber 鲁棒代价函数**（视觉边拐点 $k = 2.5$，GNSS 二维模长拐点 $k = 1.5$）：

$$
\rho_k(r) = \begin{cases} \frac{1}{2}r^2, & |r| \le k, \\ k\left(|r| - \frac{1}{2}k\right), & |r| > k. \end{cases}
$$

在迭代重加权最小二乘（IRLS）中，给每条残差与对应雅可比行乘上标量因子 $w(r) = \sqrt{\rho'_k(r)/r}$：当 $|r| \le k$ 时 $w = 1$；当 $|r| > k$ 时 $w = \sqrt{k/|r|}$，于是 $w^2 r^2 = k|r|$，离群边的影响从二次增长被温和压成线性。

记加权后的稀疏雅可比矩阵为 $\tilde J = W^{1/2} J$、加权残差为 $\tilde{\mathbf r} = W^{1/2}\mathbf r$，**Gauss-Newton 法方程**本是 $J^T W J\,\Delta\mathbf x = -J^T W \mathbf r$。为了防止线性近似步长过大导致真实代价反而上升，引入 **Levenberg-Marquardt（LM）阻尼系数** $\lambda > 0$（[t01f_track.py 第 113–125 行](/notes/internship/8826-lesson/code/t01f_track.py.html#L113)）：

$$
\left(H + \lambda\operatorname{diag}(H) + \epsilon I\right)\Delta\mathbf x = -\mathbf g, \qquad H = J^T W J,\quad \mathbf g = J^T W \mathbf r.
$$

- 当 $\lambda$ 很小时（如 $10^{-4}$），方程贴近二阶曲率信息的 Gauss-Newton 步，收敛极快；
- 当试探步 $\mathbf x + \Delta\mathbf x$ 没让真实 Huber 代价下降时，拒绝该步并把阻尼放大十倍（$\lambda \leftarrow \min(10\lambda, 10^4)$），更新方向退化为稳健的缩放最速下降；一旦试探步使代价下降，接受更新并缩小阻尼（$\lambda \leftarrow \max(\lambda/3, 10^{-7})$）；
- 尽管 0903 状态维度高达 $3K = 19{,}920$，但每条边只连着 2 个相邻节点，$H$ 是高度稀疏的带状对称矩阵，用 `scipy.sparse.linalg.spsolve` 每次迭代仅需几十毫秒即可精确解出。

**4 节点微型位姿图对比验证（已在下节脚本复现）：** 设车辆正北直行 4 个节点（间距 10 m），正常相邻边和隔一帧边均无偏，但在跨步边 `(0→2)` 上人为注入一条 `+1.8 m` 横向错配离群边：

- 纯 $L_2$ 平方损失被离群边拖偏，最大横向偏移达 **$0.270\text{ m}$**，航向歪到 **$-2.29^\circ$**；
- 启用上述 Huber 核与 LM 迭代后，离群边权重自动衰减，最大横向偏移稳回 **$0.059\text{ m}$**，航向控制在 **$-0.41^\circ$** 以内。

### 读真实结果时的四层证据标尺：内洽误差 vs 真值误差

无论是刚体 RMS、位姿图残差，还是后续 8826 的 BA 重投影误差、8827 的高斯 PSNR，读数字时必须先问一句：**“这个误差是在和谁比较？”** 专栏统一采用四层证据标尺，严禁低层证据越级冒充高层结论：

| 证据层级 | 检验对象与典型数值 | 可以证明什么 | 绝对不能直接证明什么 |
|---|---|---|---|
| **L1 数学/代码自洽** | `T_wc @ T_cw == I`、解析雅可比与中心差分差 $10^{-6}$、同帧重投影回到原像素 | 矩阵符号、单位、坐标系和导数写对了 | 标定参数或网络预测深度本身准确 |
| **L2 同源拟合内洽残差** | 刚体配准 RMS 6 mm、位姿图相邻边残差几毫米、BA 重投影中位从 1.21 px 降到 0.30 px | 优化器成功降低了所用观测集合的内部冲突 | 绝对地理坐标达到厘米级、或所有帧都未漂移 |
| **L3 跨帧/跨源交叉核验** | 两趟后摄独立配准横向中位差 2 cm、去回程正射接缝对比、留出帧图像互投 | 被覆盖到的重叠样本在跨帧或跨趟上几何相容 | 全路段无偏移、或两趟共有的系统标定偏置已消除 |
| **L4 独立外部真值** | 激光雷达点云对照、RTK 测绘控制点、人工尺量裂缝宽度 | 真实物理世界的绝对定位与几何测量精度 | （仅在覆盖区域与同工况内有效，不可外推到未测路段） |

记住一条底线：**如果所有观测共享同一个系统偏差（比如相机高度标高了 12 cm、或整条 GNSS 整体偏移 2 m），优化器照样能算出近乎为零的内洽残差。** 先对照原始照片与失败样本，再查分母和统计口径，最后才谈指标。

## 10. 可运行的纯 NumPy 最小验证练习与思考题

把下面这段脚本保存为任意 `.py` 文件，只需安装 NumPy（无需下载任何数据或 OpenCV），即可一口气亲手验算本文四个核心模块：Brown-Conrady 畸变迭代反解、0903 外参求交与 20 m 处 $\pm 0.5^\circ$ 俯仰灵敏度、3 点 2D 刚体配准（`atan2` vs SVD），以及 4 节点 Huber-LM 微型位姿图。

```python
import math
import numpy as np

# 1. 0903 真实前摄参数与 Brown-Conrady 畸变迭代反解
fx, fy, cx, cy = 1222.760593, 1217.529115, 969.968424, 534.145980
k1, k2, p1, p2, k3 = -0.294202, 0.099985, 0.000374, -0.000388, 0.0
h_cam = 1.475
r, p, y = map(math.radians, [-1.06, 5.25, -1.93])

def distort(xn, yn):
    r2 = xn * xn + yn * yn
    rad = 1.0 + k1 * r2 + k2 * r2 * r2 + k3 * r2 ** 3
    xd = xn * rad + 2 * p1 * xn * yn + p2 * (r2 + 2 * xn * xn)
    yd = yn * rad + p1 * (r2 + 2 * yn * yn) + 2 * p2 * xn * yn
    return xd, yd

def undistort_pixel(u, v, iters=15):
    xd, yd = (u - cx) / fx, (v - cy) / fy
    xn, yn = xd, yd
    for _ in range(iters):
        r2 = xn * xn + yn * yn
        rad = 1.0 + k1 * r2 + k2 * r2 * r2 + k3 * r2 ** 3
        dx_t = 2 * p1 * xn * yn + p2 * (r2 + 2 * xn * xn)
        dy_t = p1 * (r2 + 2 * yn * yn) + 2 * p2 * xn * yn
        xn, yn = (xd - dx_t) / rad, (yd - dy_t) / rad
    return xn, yn

xn, yn = undistort_pixel(1600.0, 700.0)
xd_chk, yd_chk = distort(xn, yn)
assert math.hypot(xd_chk - (1600.0 - cx) / fx, yd_chk - (700.0 - cy) / fy) < 1e-11
d_c = np.array([xn, yn, 1.0])
print("[1] (1600,700) 去畸变位移 / px:",
      round(math.hypot(fx * xn + cx - 1600.0, fy * yn + cy - 700.0), 2),
      "| Z=20m 混用射线误差 / m:",
      round(np.linalg.norm(20.0 * d_c - 20.0 * d_c / np.linalg.norm(d_c)), 4))

# 2. 外参 R_cv、道路求交与 20 m 处 +-0.5 deg 俯仰灵敏度
Rz = np.array([[math.cos(y), -math.sin(y), 0], [math.sin(y), math.cos(y), 0], [0, 0, 1]])
Rx = np.array([[1, 0, 0], [0, math.cos(p), -math.sin(p)], [0, math.sin(p), math.cos(p)]])
Ry = np.array([[math.cos(r), 0, math.sin(r)], [0, 1, 0], [-math.sin(r), 0, math.cos(r)]])
R_cv = Rz @ Rx @ Ry @ np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]], float)
xn_r, yn_r = undistort_pixel(960.0, 900.0)
dv = R_cv @ np.array([xn_r, yn_r, 1.0])
Xv = np.array([0.0, 0.0, h_cam]) + (-h_cam / dv[2]) * dv
alpha20 = math.atan(h_cam / 20.0)
dth = math.radians(0.5)
print("[2] 路面(960,900) Xv / m:", np.round(Xv, 4),
      "| 20m 抬头+0.5deg 落点 / m:", round(h_cam / math.tan(alpha20 - dth), 3))

# 3. 3 点 2D 刚体配准：atan2 闭式解 vs SVD 交叉验证
PB = np.array([[0.0, 6.0], [4.0, 6.0], [2.0, 9.0]])
PA = np.array([[-0.10, 8.50], [3.90, 8.69], [1.75, 11.58]])
cb, ca = PB.mean(0), PA.mean(0)
H = (PB - cb).T @ (PA - ca) / len(PB)
th = math.atan2(H[0, 1] - H[1, 0], H[0, 0] + H[1, 1])
R2 = np.array([[math.cos(th), -math.sin(th)], [math.sin(th), math.cos(th)]])
t2 = ca - R2 @ cb
U, _, Vt = np.linalg.svd(H)
R_svd = Vt.T @ np.diag([1.0, np.linalg.det(Vt.T @ U.T)]) @ U.T
assert np.allclose(R2, R_svd, atol=1e-14)
rms = math.sqrt(np.mean(np.sum((PA - (PB @ R2.T + t2)) ** 2, axis=1)))
print("[3] 2D 刚体配准: theta =", round(math.degrees(th), 4), "deg, t =",
      np.round(t2, 4), ", RMS =", round(rms * 1000, 2), "mm")

# 4. 4 节点 2D 位姿图（对比 L2 与 Huber-LM 抗离群边效果）
K = 4
GE = np.array([0.05, -0.05, 0.05, -0.05])
GN = np.array([0.0, 10.0, 20.0, 30.0])
ea, eb = np.array([0, 1, 2, 0, 1]), np.array([1, 2, 3, 2, 3])
dx_m = np.array([0.0, 0.0, 0.0, 1.8, 0.0])  # 边 (0->2) 注入 +1.8 m 离群错配
dy_m = np.array([10.0, 10.0, 10.0, 20.0, 20.0])
sx, sy, sth, sg = np.full(5, 0.03), np.full(5, 0.06), np.full(5, math.radians(0.1)), np.full(K, 1.0)
wrap = lambda a: (a + np.pi) % (2 * np.pi) - np.pi
hw = lambda r, k: np.where(np.abs(r) <= k, 1.0, np.sqrt(k / np.maximum(np.abs(r), 1e-9)))
hr = lambda r, k: np.where(np.abs(r) <= k, 0.5 * r * r, k * (np.abs(r) - 0.5 * k))

def solve_pg(use_huber):
    x = np.r_[GE, GN, np.zeros(K)].copy()
    lam = 1e-4
    def build(xv):
        Ev, Nv, Pv = xv[:K], xv[K:2 * K], xv[2 * K:]
        cA, sA = np.cos(Pv[ea]), np.sin(Pv[ea])
        dE, dN = Ev[eb] - Ev[ea], Nv[eb] - Nv[ea]
        lat, fwd = dE * cA - dN * sA, dE * sA + dN * cA
        r1, r2, r3 = (lat - dx_m) / sx, (fwd - dy_m) / sy, wrap(Pv[ea] - Pv[eb]) / sth
        gE, gN = (Ev - GE) / sg, (Nv - GN) / sg
        if use_huber:
            w1, w2, w3, wg = hw(r1, 2.5), hw(r2, 2.5), hw(r3, 2.5), hw(np.hypot(gE, gN), 1.5)
            cost = float(hr(r1, 2.5).sum() + hr(r2, 2.5).sum() + hr(r3, 2.5).sum() + hr(np.hypot(gE, gN), 1.5).sum())
        else:
            w1 = w2 = w3 = np.ones(5); wg = np.ones(K)
            cost = float(0.5 * (r1 @ r1 + r2 @ r2 + r3 @ r3 + gE @ gE + gN @ gN))
        J = np.zeros((15 + 2 * K, 3 * K))
        for i in range(5):
            a_, b_ = ea[i], eb[i]
            J[i, b_], J[i, K + b_], J[i, a_], J[i, K + a_], J[i, 2 * K + a_] = w1[i] * cA[i] / sx[i], -w1[i] * sA[i] / sx[i], -w1[i] * cA[i] / sx[i], w1[i] * sA[i] / sx[i], -w1[i] * fwd[i] / sx[i]
            J[5 + i, b_], J[5 + i, K + b_], J[5 + i, a_], J[5 + i, K + a_], J[5 + i, 2 * K + a_] = w2[i] * sA[i] / sy[i], w2[i] * cA[i] / sy[i], -w2[i] * sA[i] / sy[i], -w2[i] * cA[i] / sy[i], w2[i] * lat[i] / sy[i]
            J[10 + i, 2 * K + a_], J[10 + i, 2 * K + b_] = w3[i] / sth[i], -w3[i] / sth[i]
        for k_ in range(K):
            J[15 + k_, k_] = wg[k_] / sg[k_]; J[15 + K + k_, K + k_] = wg[k_] / sg[k_]
        return J, np.r_[w1 * r1, w2 * r2, w3 * r3, wg * gE, wg * gN], cost
    J, rv, cost = build(x)
    for _ in range(60):
        Hm, gv = J.T @ J, J.T @ rv
        step = np.linalg.solve(Hm + np.diag(lam * np.diag(Hm) + 1e-9), -gv)
        J2, rv2, cost2 = build(x + step)
        if cost2 < cost:
            x, J, rv, cost, lam = x + step, J2, rv2, cost2, max(lam / 3, 1e-7)
            if np.max(np.abs(step)) < 1e-6:
                break
        else:
            lam = min(lam * 10, 1e4)
    return x

x_l2, x_hub = solve_pg(False), solve_pg(True)
print("[4] 位姿图抗离群对比: L2 max|E| =", round(np.max(np.abs(x_l2[:K])), 4),
      "m | Huber max|E| =", round(np.max(np.abs(x_hub[:K])), 4), "m")
```

### 课后思考题

<details>
<summary>1. 为什么把汽车像素用道路平面反投影，会得到一把指向相机正下方的扇形拖影？</summary>

道路平面反投影强制把每条射线交在 $Z_v = 0$。高度为 $z_o > 0$ 的车身点 $(X,Y,z_o)$ 会被沿射线放大到 $\frac{h}{h - z_o}(X,Y)$：轮胎（$z_o=0$）落点不变，车窗（$z_o=1.2\text{ m}$）被扔到 5.36 倍远处，接近光心高度的车顶（$z_o=1.4\text{ m}$）被扔到 19.67 倍远处，横纵向同步按径向张开，因此形成扇形拖影。

</details>

<details>
<summary>2. 图像缩小一半，但焦距不变，或忘记 ABot 预处理的 +2 行裁剪偏移，会发生什么几何错误？</summary>

缩小一半而不缩焦距时，像素到主点的距离减半而分母 $f$ 不变，所有射线都被错误地向光轴收拢，仿佛换成了一支两倍焦距的长焦镜头。忘记 `t04_cloud.py` 里的 `+2` 行裁剪偏移时，所有模型点图的纵向坐标映射回 1080p 原片都会系统性偏离约 $5.08\text{ px}$，导致道路掩膜错位、远处射线俯角偏移，进而拖偏路面定尺度结果。

</details>

<details>
<summary>3. 为什么把轴向深度直接乘在单位射线上，图像中心几乎看不出错误，图像边缘却错出好几米？</summary>

单位射线比未归一化射线短了 $\|\mathbf d_c\|_2 = \sqrt{1 + x_n^2 + y_n^2}$ 倍。靠近主点时 $x_n, y_n \approx 0$，$\|\mathbf d_c\|_2 \approx 1$，不易察觉；但在图像边缘（例如 0903 右侧 $(1600, 700)$ 处），$\|\mathbf d_c\|_2 \approx 1.1587$，20 m 处直接错出 **3.17 m**，导致边缘路牌、建筑物全部向镜头弯曲内缩。

</details>

<details>
<summary>4. 条带沿路匹配分数很高，为什么仍不能直接赋予极高的沿路置信权重？</summary>

长直实线会产生沿路平顶“脊线”，周期性虚线会产生多个几乎等高的局部峰；即使相关峰达到 0.77（如 3539→3540 真实记录），仍可能因速度门控或局部遮挡通不过刚体一致性检验。位姿图应当用各向异性方差（横向小、纵向大）与 Huber 鲁棒核表达这种不确定性，并结合两视转角与 GNSS 协同约束。

</details>

<details>
<summary>5. 为什么 2D 刚体配准中 `t01a_vo.py` 用 `atan2` 闭式解就够了，而通用 3D 配准要用 SVD 并检查行列式？</summary>

二维纯旋转群 $SO(2)$ 只有一个自由度 $\theta$，最大化 $\operatorname{tr}(R(\theta)H)$ 可以直接对 $\theta$ 求导写出全局最优闭式解 $\operatorname{atan2}(H_{01}-H_{10}, H_{00}+H_{11})$，且自动满足 $\det R = +1$；而三维旋转群 $SO(3)$ 有 3 个非线性耦合自由度，没有初等三角闭式解，需借奇异值分解 $H=U\Sigma V^T$ 求出正交极大解，并显式用 $\det(VU^T)$ 防止出现行列式为 $-1$ 的镜像反射。

</details>

继续阅读：[端口与阅读路线总览](/notes/internship-00-overview/)；[模型拆解课：ABot、SAM 3、DA3](/notes/internship-models/)；[8826：位姿、点图与 BA](/notes/internship-8826/)；[8827：深度怎样成为高斯](/notes/internship-8827/)。

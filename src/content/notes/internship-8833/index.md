---
title: "8833 课堂详解：单前摄三维重建说明站的静态工程解剖、科学可视化数学与 Provenance 防漂移"
date: 2026-11-09
updated: 2026-12-08
summary: "从 2026-11-27 全站 157 文件实证核查出发，解剖 recon8833 的离线构建/在线只读边界、serve.py Range 静态托管与 app.js 交互架构，并系统推导语义标签伪彩色编码、深度图四种动态范围映射、KaTeX 编译适配与 SHA-256 Provenance 防信任崩塌机制。"
tags: ["实习", "技术讲解", "科学可视化", "Provenance"]
series: "internship"
order: 15
shortTitle: "8833：算法讲解站"
---

## 0. 先划清一条根本边界：离线构建产物 vs 在线浏览渲染

当一个工程项目横跨 0903 录像抽帧、8826 视觉里程计/位姿图/光束法平差/ABot 点云、8827 的 SAM 3/DA3/3DGS 训练与照片深度网格，以及 8832 渲染对比时，最大的沟通障碍不是“代码没写完”，而是**没人能把 17 个服务、几十个脚本、公式和真实中间产物串成一份能自证清白的说明书**。

端口 **8833**（`/vdata/yjl/recon8833`，由 `recon8833.service` 守护，监听 Tailscale 地址 `100.105.132.36:8833`）正是为此搭建的单前摄三维重建算法与实现说明站。阅读或复用它之前，必须把下面这条架构红线刻在脑子里：

> **8833 是纯静态只读说明站。访问页面、点击 RGB/标签/深度切换、切换六阶段流程图、检索 25 节公式或拖动几何深度滑块，全部在浏览器本地完成 DOM 更新，绝不回调 SAM 3、DA3、ABot 或 3DGS 训练。**

![8833 构建与阅读流程](/notes/internship/figures/8833.png)

把整条生命周期拆成“**离线生产 → 离线打包 → 在线托管**”三层，各自边界一目了然：

| 阶段 | 发生位置与真实程序 | 输入 → 输出 | 是否触发神经网络或优化 |
|---|---|---|---|
| 上游算法生产 | `viewer8826/build/`、`city8827/build/`（`e00–e07`, `p01–p06`） | 录像/标定/定位 → 原图、标签 PNG、深度 NPZ、点云、压缩 PLY、诊断图 | **是**（离线 GPU/CPU 跑完并落盘） |
| 媒体与站点离线构建 | `prepare_media.py`、`build_site.py`、`phase_patch.py` | 读取 `city8827/work/` 既有产物 → `site/media/*.jpg`、`provenance.json`、静态 HTML/JS/CSS/KaTeX/离线 ZIP | **否**（只做拷贝、着色可视化与静态模板拼装） |
| 在线 HTTP 托管 | `/vdata/yjl/recon8833/serve.py` | 读取 `site/` 目录 → HTTP/1.1 静态字节流（含 `206` Range 分片） | **否**（无业务 `do_POST`，无算法 API） |
| 附属状态面板 `/portal/` | 外部定时器 `road-platform-status.timer`（每 30 s） | 写 `site/portal/status.json` → 浏览器只读筛选、超 90 s 标过期、复制终端命令 | **否**（点击“复制命令”不会启停任何服务） |

![3540 去畸变前摄原图](/notes/internship/media/3540-rgb.jpg)

*全站贯穿样本 `rec0903` 逻辑帧 **3540**（去畸变 RGB 原图，1920×1080，964,428 字节，SHA-256 `aea9bdd4…6798bd`）。注意：在原视频 MP4 帧映射 `framemap0903.npy`（长度 8778）中，逻辑帧 3540 对应 0 起算的第 **3537** 次成功解码帧，跨文件对齐必须始终以逻辑帧号查表。*

2026-11-27 对 8833 执行了全量只读核查：重新计算了发布清单中全部 **157 个文件**的 SHA-256（100% 吻合发布基线），抽查了 `road-pipeline-guide.zip`（2,326,778 字节，144 个条目，CRC 零错误；属于 2026-11-07 图册离线快照，不含 `3540` 媒体和 `/portal/`），并在本地用校验一致的字节副本回放了全部前端交互。下面先解剖后端静态服务与前端架构，再深入决定科学说明站可信度的三大工程专题。

## 1. `serve.py` 静态托管与安全边界剖析

为什么不直接用一句 `python3 -m http.server 8833` 完事，而要专门写一个 73 行的 [serve.py](/notes/internship/code/8833-serve.py.html#L1)？逐行读完代码，会看到四个非常扎实的 Web 静态托管工程考量：

1. **目录逃逸隔离与禁列目录（[第 8、18–19、26–27 行](/notes/internship/code/8833-serve.py.html#L8)）**：
   `ROOT` 固定为脚本所在目录下的 `site/`，通过 `super().__init__(*a, directory=ROOT, **k)` 交给标准库做安全路径归一化；同时重写 `list_directory()` 直接返回 `404 Not found`，杜绝访问 `/media/` 或 `/guide/` 时暴露整个文件树（2026-11-27 实测 `GET /media/` 返回 `404`）。
2. **显式 UTF-8 MIME 与强一致性缓存策略（[第 14–16、21–24 行](/notes/internship/code/8833-serve.py.html#L14)）**：
   - `extensions_map` 强制为 `.html/.css/.js/.json` 补齐 `charset=utf-8` 及规范 MIME（尤其是 `text/javascript` 和 `image/svg+xml`），避免不同 Linux 发行版 `/etc/mime.types` 缺失导致中文乱码或浏览器拒载脚本。
   - `end_headers()` 为所有响应写入 `Accept-Ranges: bytes` 与 `Cache-Control: no-cache`。注意 `no-cache` 并非“禁止缓存”，而是要求浏览器每次先用 `If-Modified-Since` 向服务器确认（未改则返回 `304`），一旦 `prepare_media.py` 重新生成了深度图或公式页，读者刷新就能立刻看到新版而不会卡在旧图上。
3. **完整的 HTTP/1.1 单段 Range 分片下载（[第 9、29–55 行](/notes/internship/code/8833-serve.py.html#L29)）**：
   - 正则 `RANGE = re.compile(r"bytes=(\d*)-(\d*)$")` 同时兼容闭区间 `bytes=0-127`、开尾区间 `bytes=1024-` 和后缀区间 `bytes=-512`（第 38–39 行）。
   - 越界请求（`start >= size` 或 `start > end`）严格返回 `416` 并带 `Content-Range: bytes */<size>`（第 40–41 行）；合法请求返回 `206 Partial Content`、`Content-Range` 与精确的 `Content-Length = end - start + 1`，并在 `copyfile()` 中以 `262,144 B`（256 KiB）块循环发送，捕获视频拖动或下载中止触发的 `BrokenPipeError / ConnectionResetError` 后优雅关闭连接（第 46–55 行）。
   - 2026-11-27 对 `road-pipeline-guide.zip` 实测：`Range: bytes=0-127` 准确返回 `206` 与 128 字节，越界 Range 返回 `416`。
4. **并发模型与源码注释陷阱（[第 3、65–73 行](/notes/internship/code/8833-serve.py.html#L65)）**：
   - 使用 `ThreadingTCPServer`（`allow_reuse_address = True`、`daemon_threads = True`、`request_queue_size = 64`、单连接空闲超时 `75 s`），并在日志中过滤掉正常的 `200/206/304` 和空闲连接 `timed out`，只记录异常状态码，防止长期运行把日志盘写爆。
   - **顺带捕获一处真实文档漂移**：文件开头第 3–5 行注释仍沿用早年从 8825 拷来的说明（“8821 项目展示页，默认端口 8825”），但第 69 行实际默认 `--port 8833` 且 systemd unit 明确启动 `recon8833`。**永远以执行语句和线上进程配置为准，绝不能只读顶部 docstring 下结论。**

## 2. `phases.json` 数据契约与 `app.js` 前端架构拆解

整个说明站的前端交互没有引入任何重型 SPA 框架，全部浓缩在仅 **17 行**（高密度压缩排版）原生 JavaScript [app.js](/notes/internship/code/8833-app.js.html#L1) 里。逐条拆解它的设计，可以看到“无框架静态技术站”最干净的工程模式，以及一处非常容易踩坑的发布陷阱。

### 2.1 六阶段数据契约与“内嵌数组 vs 独立 JSON”同步陷阱

在 [app.js 第 7 行](/notes/internship/code/8833-app.js.html#L7) 中，整条单前摄三维重建技术栈被抽象为一个包含 6 个对象的有序数组 `phases`，每个对象遵循严格的 8 字段契约：`title`、`subtitle`、`diagram`、`input`、`action`、`output`、`code`、`chapter`：

| 阶段索引 | 标题 `title` | 流程图 `diagram` | 详情锚点 `chapter` | 对应的真实上游脚本 `code` |
|---:|---|---:|---|---|
| `0` | 图像与相机 | `guide/figures/03.png` | `#s3` | `e00 · t01a/t01f · g11 · e02`（抽帧、VO、位姿图、BA、位姿融合） |
| `1` | 语义与几何 | `guide/figures/11.png` | `#s9` | `e01 · t04 · e03`（SAM 3 掩膜、ABot 点云融合、DA3 多帧深度） |
| `2` | 初始化高斯 | `guide/figures/12.png` | `#s15` | `e04 · initialization`（近景 8826 点云 + 远景 DA3 反投影初始化） |
| `3` | 渲染与优化 | `guide/figures/14.png` | `#s17` | `e04 · gsplat · MCMCStrategy`（可微渲染、多任务损失、Adam 与 MCMC） |
| `4` | 导出与浏览 | `guide/figures/16.png` | `#s21` | `e05 · c02 · app.js`（裁剪压缩 PLY、场景索引、浏览器渲染） |
| `5` | 照片与图层 | `guide/figures/18.png` | `#s23` | `p01–p04 · e06/e07`（照片深度网格、超分/补洞、设施与病害覆盖层） |

**注意一处真实的工程陷阱**：站点目录里确实发布了一份 `phases.json`，保存着与上面完全一致的结构，但当前 `app.js` 第 7 行把这份数组**直接内嵌进了 JS 字面量，根本没有调用 `fetch('phases.json')`**！好处是首屏零异步闪烁、离线双击 HTML 也能直接运行（不受浏览器 `file://` CORS 拦截）；代价则是如果维护者只修改了 `phases.json` 却没重新构建 `app.js`，网页上的六阶段卡片不会发生任何变化。

进一步查看 8833 站内的 25 个详细章节，它们按照“输入几何 → 基础视觉模型 → 可微高斯训练 → 部署与独立分支”的逻辑分成了四大主题区块，与六个顶层阶段卡片形成两级导览：

| 章节区间 | 主题区块 | 涵盖内容与核心脚本 | 读者常见误区提示 |
|---|---|---|---|
| `01–08` | 像素、相机、VO、轨迹与 BA | 计算类型边界、标定坐标、抽帧 `e00`、IPM、条带 VO `t01a`、位姿图 `t01f`、BA `g11`、后续位姿精修 `q02/q06` | `nodes.json` 注释只写了 `src=0/1`，但 3540 实际已是精修后的 `src=3` |
| `09–12` | 三大基础视觉模型先验 | ABot 网络与 `t04` 尺度融合、SAM 3 语义掩膜 `e01`、DA3 多帧深度与组尺度校正 `e03` | 三者皆在离线推理落盘，e04 高斯训练不会把梯度反传修改它们的网络权重 |
| `13–20` | 3DGS 训练目标、初始化与优化 | 分块留出与去中心化、近景点云 + 远景反投影初始化（每高斯 59 参数）、`gsplat` 渲染、天空/曝光、七项损失、Adam + MCMC | 87/12 留出只约束 `e04` 颜色采样，未隔离上游位姿与深度；校色 PSNR 含额外线性拟合 |
| `21–25` | 导出、漫游、业务图层与路线图 | `e05` 压缩 PLY、`c02` 索引、网页渲染、照片网格 `p01–p04`、设施/裂缝 `e06/e07`、25 节串联与后续建议 | **第 25 节与图 20 包含后续规划方案，阅读时必须与已上线实现严格区分** |

还需注意站点自身的**构建可复现边界**：2026-11-27 磁盘清查显示，服务器 `/vdata/yjl/recon8833/build/` 目录下只部署了 `activate.py`（历史解包启服脚本）和 `prepare_media.py`（媒体着色与 provenance 生成脚本），而真正编排 25 节正文 HTML 与公式的 `build_site.py`、`phase_patch.py`、`final_patch.py` 存放在本地发布历史归档中。因此修改服务器上的静态资源或只重跑 `prepare_media.py`，不会自动同步重写主页面文字；任何内容更新都必须遵循“本地全量构建 → 核验哈希清单 → 整包同步发布”的流程。

### 2.2 全文检索索引、深链接冲突消解与无障碍键盘导航

8833 主页面共有 25 个折叠章节（`.chapter` `<details>`，涵盖 47 个公式）嵌套在若干 `.method-group` 分组中：

1. **实时全文过滤（[app.js 第 12 行](/notes/internship/code/8833-app.js.html#L12)）**：监听 `#chapter-search` 的 `input` 事件，直接对每个 `.chapter` 的 `textContent` 做大小写无关子串匹配；命中则显隐切换并自动 `open = true`，同时检查父分组 `.method-group` 下是否还有可见子章，无结果时显示 `#no-results` 提示（本地回放验证：搜索 `ABot` 精准命中 4 节）。
2. **深链接与搜索过滤的冲突消解（[app.js 第 8–9 行](/notes/internship/code/8833-app.js.html#L8)）**：想象一种极常见的死锁场景——读者先在搜索框输了 `ABot`（此时 `#s3` 被 `chapter.hidden = true` 隐藏了），接着点击上方第一阶段卡片的“详细阅读（`#s3`）”。如果只靠浏览器原生锚点跳转，隐藏元素根本滚不过去！`openHash()` 的处理堪称教科书级：
   - 先检查 `chapter && chapter.hidden`：若目标章节被搜索隐藏，立即清空 `#chapter-search` 并手动派发 `new Event('input')` 恢复全量章节；
   - 再沿 `parentElement` 向上把所有祖先 `<details>` 全部设 `open = true`；
   - 最后放进 `requestAnimationFrame(() => el.scrollIntoView({block:'start'}))`，等浏览器完成展开重排后再精准滚动到位。
3. **跨端口动态重写与键盘无障碍（[app.js 第 3、5、16 行](/notes/internship/code/8833-app.js.html#L3)）**：
   - 第 3 行遍历所有 `[data-port]` 链接，复制当前 `location.href` 后只替换 `u.port` 并清空路径与查询串。这样在 Tailscale 地址下自动跳转到 `100.105.132.36:8827/8832`，在局域网或本机转发下也自动适配，避免了离线 ZIP 里硬编码旧局域网 IP `192.168.203.143` 导致的死链。
   - 第 16 行为所有 `[role="tablist"]` 挂载 `ArrowLeft / ArrowRight / Home / End` 键循环聚焦并点击，完全符合 WAI-ARIA Tabs 规范。
4. **静态代码高亮与行号跳转**：站点内 46 个源码参考 HTML（与本专栏 `/notes/internship/code/*.html` 同源设计）在构建期就把每一行包成 `<span id="L123"><a href="#L123">123</a>...</span>`，再配一句 CSS `:target { background: #fff1a8 }`。无需在客户端跑重型语法解析器，离线也能稳定高亮定位到任意行号。

### 2.3 交互式几何滑块的真实数学公式与俯仰灵敏度

[app.js 第 13–14 行](/notes/internship/code/8833-app.js.html#L13) 实现了一个纯客户端 SVG 交互演示控件，直观解释 8826 路面条带、8827 道路平面深度替换与 8830 10 m ROI 共同依赖的**单目射线-水平地面求交几何**。给定相机离地高度 $h$（m）与射线俯角 $\alpha$（度，向下偏离水平面的夹角），水平前向交点距离为：

$$
d = \frac{h}{\tan\!\left(\alpha \cdot \frac{\pi}{180}\right)},
\qquad
y_{\text{svg}} = 220 - 62\,h,
\qquad
x_{\text{svg}} = \min\bigl(575,\; 65 + 12\,d\bigr).
$$

对 $\alpha$（弧度）求偏导，就能看到单目前摄测距最致命的几何特性——**掠射角误差平方级放大**：

$$
\left|\frac{\partial d}{\partial \alpha}\right| = \frac{h}{\sin^2 \alpha}.
$$

代入真实前摄标定高度 $h = 1.475\text{ m}$ 及典型滑块组合，用 Python 验算数字读数、SVG 像素坐标以及仅仅 **$0.5^\circ$（`0.00873 rad`）俯仰角误差** 引起的地面距离误差 $|\Delta d|$：

| 相机高度 $h$ | 射线俯角 $\alpha$ | 交点距离 $d$ | 原始 $65 + 12d$ | 实际 SVG $x_{\text{svg}}$ | $0.5^\circ$ 俯仰误差引起的 $\lvert\Delta d\rvert$ | 工程解读 |
|---:|---:|---:|---:|---:|---:|---|
| `1.000 m` | `20.0°` | `2.75 m` | `98.0` | `98.0` | **`0.07 m`** | 近处大俯角，平面求交极为稳定 |
| `1.475 m` | `6.0°` | `14.03 m` | `233.4` | `233.4` | **`1.18 m`** | 8833 滑块默认态，对应典型前摄路面 |
| `1.475 m` | `2.0°` | `42.24 m` | `571.9` | `571.9` | **`10.57 m`** | 接近水平线，半度颠簸误差暴增至 10 米以上 |
| `1.475 m` | `1.5°` | `56.33 m` | `740.9` | **`575.0`（截断）** | **`18.78 m`** | 路面轻微纵坡即可彻底击穿平面假设 |
| `2.500 m` | `2.0°` | `71.59 m` | `924.1` | **`575.0`（截断）** | **`17.91 m`** | SVG 图形已顶到右边界，数字读数仍按真公式算 |

看懂倒数第三列的小细节：`Math.min(575, 65 + 12 * d)` 意味着一旦 $d > (575 - 65)/12 = \mathbf{42.50\text{ m}}$（对 $h = 1.475\text{ m}$ 对应 $\alpha < 1.99^\circ$），示意线右端就会被钳制在画布边缘 `575` 处不再向右移动，而文字读数仍持续增大。这是 SVG 视口裁剪边界，不能误以为物理距离在 42.5 m 处存在上限。

## 3. 科学可视化专题一：语义标签图伪彩色编码与插值禁忌

原始语义分割结果 `work/masks/003540.png`（1920×1080，`uint8` 单通道）每个像素只存一个整数类别号：`0 = 其他`（1,147,852 px，55.36%）、`1 = 道路`（599,000 px，28.89%）、`2 = 车辆/行人等潜在动态类别`（1,304 px，0.063%）、`3 = 天空`（325,444 px，15.69%）。直接用图片查看器打开灰度值 `0–3`，整张图肉眼几乎纯黑。

![3540 语义标签叠加图](/notes/internship/media/3540-labels.jpg)

*`media/3540-labels.jpg`：由 `prepare_media.py` 读取已有 `003540.png` 经固定调色板与原片按 55% / 45% 混合生成的展示图。绿色=道路（1），橙红=潜在动态类（2，不代表已测得运动速度），浅蓝=天空（3）。该图未经过人工逐像素确认，且不可从 JPEG 反推原始整数标签。*

### 3.1 固定查表调色板（LUT）与半透明混合公式

查看 `prepare_media.py` 第 9–11 行的真实实现：

```python
colors = np.zeros_like(im)
colors[lab == 1] = (111, 173, 35)   # OpenCV BGR -> RGB (35, 173, 111) = #23ad6f 道路
colors[lab == 2] = (57, 97, 242)    # OpenCV BGR -> RGB (242, 97, 57)  = #f26139 动态类
colors[lab == 3] = (245, 174, 48)   # OpenCV BGR -> RGB (48, 174, 245) = #30aef5 天空
over = im.copy(); m = lab > 0
over[m] = (im[m] * 0.55 + colors[m] * 0.45).astype(np.uint8)
```

对于每个前景像素（$\mathrm{lab} > 0$），展示颜色是原片颜色与查表颜色的凸组合：

$$
\mathbf{C}_{\text{show}} = (1 - \alpha)\,\mathbf{C}_{\text{photo}} + \alpha\,\mathbf{C}_{\text{LUT}},
\qquad \alpha = 0.45.
$$

**数值手算**：若某路面沥青像素在原片中为 RGB `(100, 105, 110)`、类别为 `1`（道路 `#23ad6f` = `(35, 173, 111)`），叠加后变为：

$$
0.55 \times (100, 105, 110) + 0.45 \times (35, 173, 111) = (70.75,\; 135.60,\; 110.45) \xrightarrow{\text{uint8 截断}} (70,\; 135,\; 110).
$$

这里必须强调两点：第一，$\alpha = 0.45$ 只是为了透出底图纹理而定的展示透明度，**绝不是模型置信度**；第二，图例 CSS 里的 `#23ad6f / #f26139 / #30aef5`（[app.js 第 4 行](/notes/internship/code/8833-app.js.html#L4)）与 Python 里的 BGR 元组 `(111,173,35) / (57,97,242) / (245,174,48)` 逐通道互逆一致，绝不可把 RGB/BGR 写反导致“道路涂成天空色”。

### 3.2 为什么离散标签缩放严禁双线性插值？

上游 `e01_masks.py` 先把 1920×1080 原图缩到 `960×540` 送进 SAM 3，再把输出掩膜放回 `1920×1080`；下游 `e04_train.py` 或说明站可视化也会在多种分辨率间搬运标签。**对整数类别图做缩放时，唯一合法的插值算法是最近邻插值（`cv2.INTER_NEAREST`），严禁使用双线性（`INTER_LINEAR`）或双三次（`INTER_CUBIC`）插值！**

原因在于数学尺度类型：**类别编码 `{0, 1, 2, 3}` 是名义变量（nominal scale），不是连续度量空间**。数字 `2`（车辆）绝不是 `1`（道路）和 `3`（天空）的算术平均，也不是 `0`（建筑/背景）和 `3`（天空）的中间态。

看一个直接发生的灾害算例：在一栋建筑（类 `0`）与天空（类 `3`）交界的天际线上，双线性插值在两个相邻像素正中算出的权重平均值为：

$$
0.5 \times 0 + 0.5 \times 3 = 1.5.
$$

- 如果代码直接转整型截断 `int(1.5) = 1`，整条建筑屋顶边缘就会凭空生出一圈 **“漂浮在天空里的道路（类 1）”**；
- 如果四舍五入 `round(1.5) = 2`，整条屋顶边缘又会凭空长出一圈 **“贴在楼顶上的虚假车辆（类 2）”**！如果下游 `e04_train.py` 再拿 $19 \times 19$ 核去膨胀“动态车辆类 2”，整条天际线建筑都会被误当成移动卡车挖空！

同样道理，经过 `quality = 94` 的 JPEG 有损压缩（含 4:2:0 色度子采样与 8×8 DCT 振铃）后，叠加图 `3540-labels.jpg` 边界处的像素颜色已经被不可逆污染，因此它只能用于人眼阅览，任何定量像素统计或训练监督必须回到无损整数标签 `003540.png`。

## 4. 科学可视化专题二：深度图色彩映射的动态范围分配推导

读取第 3540 帧真实保存的 DA3 深度数组 `work/depth/003540.npz`：形状为 `420×756`、`float16`，有限值范围是 **`min = 4.3359 m`、`P50 = 18.5938 m`、`P95 = 94.4375 m`、`max = 107.9375 m`**（另外上游远景高斯初始化覆盖至 `400 m`，照片节点 `.d.png` 天空编码为 `300 m`）。要把这一跨度达两个数量级的浮点矩阵压进仅有 **256 级（0–255）** 的 8-bit 伪彩色带，选择什么归一化函数 $x(D) \in [0, 1]$，直接决定读者是“一眼看清路面几何”还是“看到一片废色块”。

![3540 保存的 z 深度对数色带可视化](/notes/internship/media/3540-depth.jpg)

*`media/3540-depth.jpg`：由 `prepare_media.py` 对 `420×756` 原始 `z`-深度做 1–150 m 对数截断映射、套用 `COLORMAP_TURBO`（无效/非正值置黑）并以**最近邻插值**放大到 1920×1080 生成。高分辨率显示不代表产生了 1080p 独立深度测量，且色带相邻格不对应等距米数。*

### 4.1 四种典型深度映射函数的数学定义

设输入深度为 $D > 0$（注意这是相机光轴方向 $z$-深度，不是沿射线的欧氏距离），我们对比道路场景最常用的四种映射：

**1. 线性映射（Linear）**：把有效深度区间 $[D_{\min}, D_{\max}]$ 均匀切分为 256 级色阶：

$$
x_{\text{lin}}(D) = \operatorname{clip}\!\left(\frac{D - D_{\min}}{D_{\max} - D_{\min}},\; 0,\; 1\right).
$$

**2. 对数映射（Log，`prepare_media.py` 第 14 行实际采用，$D_{\min} = 1\text{ m}, D_{\max} = 150\text{ m}$）**：把乘性比例变化转为加性色阶变化：

$$
x_{\text{log}}(D) = \operatorname{clip}\!\left(\frac{\ln(\max(D, D_{\min})) - \ln D_{\min}}{\ln D_{\max} - \ln D_{\min}},\; 0,\; 1\right)
= \operatorname{clip}\!\left(\frac{\ln(\max(D, 1))}{\ln 150},\; 0,\; 1\right).
$$

**3. 倒数深度 / 视差映射（Inverse Depth / Disparity $1/D$）**：由于单目运动视差与双目视差均正比于 $1/D$，且 `e04_train.py` 的深度损失用的正是逆深度 L1，它天然把色阶集中在人眼和透视投影最敏感的近景：

$$
x_{\text{inv}}(D) = \operatorname{clip}\!\left(\frac{1/D_{\min} - 1/D}{1/D_{\min} - 1/D_{\max}},\; 0,\; 1\right).
$$

**4. 分位数截断线性映射（Quantile-clipped Linear $[P_2, P_{98}]$）**：先统计当前帧的 2% 与 98% 分位数（例如约 $[5, 95]\text{ m}$），再对该区间做线性拉伸，截掉极远异常值长尾，以提升单帧主体对比度。

### 4.2 定量手算：近处道路与远处背景各自霸占了多少色阶？

在自动驾驶与道路巡检画面里，工程师最关心的是**近处道路 `[5, 15] m`**（直接决定病害定位、标线与路面起伏）和**中景街区 `[15, 60] m`**，而 `60–400 m` 主要是远处楼宇轮廓与天空背景。下面用 Python 精确算出四种映射各自把 255 级色阶分配到了哪里：

| 映射方案与范围 | 近处道路 `[5, 15] m` 占比 / 色阶 | 中景街区 `[15, 60] m` 占比 / 色阶 | 远景 `[60, 150] m` 占比 / 色阶 | 极远 `[60, 400] m` 占比 / 色阶 | 色带中点 ($x=0.5$) |
|---|---:|---:|---:|---:|---:|
| 线性 `[1, 150] m` | **6.71%**（17.1 级） | 30.20%（77.0 级） | **60.40%**（154.0 级） | 60.40%（截断） | `75.5 m` |
| 线性 `[1, 400] m` | **2.51%**（**6.4 级**） | 11.28%（28.8 级） | 22.56%（57.5 级） | **85.21%**（217.3 级） | `200.5 m` |
| **对数 `[1, 150] m`（8833 实际）** | **21.93%**（**55.9 级**） | **27.67%**（70.6 级） | **18.29%**（46.6 级） | 18.29%（截断） | **`12.25 m`** |
| 倒数 $1/D$ `[4, 150] m` | **54.79%**（**139.7 级**） | 20.55%（52.4 级） | 4.11%（10.5 级） | 4.11%（截断） | **`7.79 m`** |
| 分位数截断线性 `[5, 95] m` | 11.11%（28.3 级） | **50.00%**（127.5 级） | 38.89%（99.2 级） | 38.89%（截断） | `50.0 m` |

这张表把深度可视化的物理直觉讲得透彻极了：

1. **为什么线性映射会让近处道路糊成一片单色？** 当场景含远处建筑（最大深度 400 m）时，线性映射把高达 **85.21%**（217 级）的宝贵色彩浪费在 `60–400 m` 的背景上，留给车前 `5–15 m` 整段核心路面的色带宽度只剩区区 **2.51%（仅 6.4 个色阶）**！肉眼根本看不出 6 m 和 12 m 处沥青的任何过渡，整条近处路面直接糊成一块铁青单色。即便上限压到 150 m，近处道路也只分到 17 级。
2. **为什么 8833 选择 `1–150 m` 对数映射？** 对数变换把“等比深度变化”映射为“等宽色阶”：从 5 m 到 15 m（3 倍距离）消耗 `55.9` 级色阶，从 15 m 到 45 m（同样 3 倍）消耗完全相同的 `55.9` 级！对第 3540 帧的真实分位数：最小 `4.34 m` 落到第 `74/255` 级、中位 `18.59 m` 落到第 `148/255` 级、P95 `94.44 m` 落到第 `231/255` 级、最大 `107.94 m` 落到第 `238/255` 级——近、中、远三段层次极其均衡，且因为固定了全局范围 `[1, 150] m`，**跨不同帧对比时同一种颜色永远对应同一米数**（这是自适应 $[P_2, P_{98}]$ 分位数截断做不到的，因为每帧分位数漂移会让相同距离在不同帧里变色）。
3. **倒数深度 $1/D$ 何时更胜一筹？** 若把 3540 真实极值 `[4.34, 107.94] m` 代入倒数深度映射，`5–15 m` 近处道路会独享高达 **60.23%（153.6 级）** 的色阶，非常适合专项诊断近路面坑槽、路缘石与低矮护栏的深度跳变；代价是 `60–108 m` 远景被压缩进仅 8.5 级色阶里。
4. **色表选择与防误读规范**：`prepare_media.py` 选用 `COLORMAP_TURBO`（而非传统 `JET`），避免了 `JET` 在青色/黄色窄带处制造出“虚假的深度陡崖感”；同时在放大 `420×756` 深度图时依然使用 `INTER_NEAREST`，防止在有效物体与置黑无效区边界插值出假深度颜色。所有深度配图都必须在图注写明**映射函数、截断区间与物理量定义（相机 $z$ 深度）**——例如 `[1, 150] m` 对数色带的正中颜色代表 $\sqrt{150} \approx \mathbf{12.25\text{ m}}$，绝不是算术中点 `75.5 m`！

## 5. 科学可视化专题三：KaTeX 公式排版与 Provenance 防信任崩塌

一个算法说明站哪怕原理写得再好，只要出现两件事就会立刻丧失工程公信力：**一是公式在手机或离线环境下炸成红色乱码，二是网页上的配图、公式和数字与真实线上代码对不上号。**

### 5.1 KaTeX 离线编译管线与移动端长公式适配

8833 说明站与本套 Astro 笔记（采用 `remark-math` + `rehype-katex`）都采用**构建期预编译 LaTeX 为 HTML + MathML** 的方案，核心收益是浏览器打开即渲染、零前端排版抖动，并且只要把 `katex.min.css` 和配套 `.woff2` 字体一并打入 `site/`（及离线 ZIP），彻底断网也能精准排版。

在维护大量数学推导页面时，最容易出事故的三个坑及工程护栏如下：

1. **Python 构建脚本里的反斜线转义事故**：在 `build_site.py` 里用普通字符串拼写 LaTeX 时，`\theta` 会被解释成制表符 `Tab + heta`，`\beta` 变成退格符，`\nu` 变成换行符，`\\` 折行被吃成单反斜线。所有含公式的模板字符串必须坚持原始字符串 `r"""..."""` 或独立 Markdown/JSON 外置文件，绝不做二次字符串转义。
2. **块级公式边界吞噬与宏兼容性**：块级公式的起止标记 `$$` 必须各自独占一行且上下留空行；若与正文紧贴，Markdown 解析器可能把整段后续章节甚至标题都吞进公式节点。此外，KaTeX 默认未内置 LaTeX `bm` 宏包，粗体矢量/矩阵应统一使用 `\mathbf` / `\boldsymbol`，标题行中避免直接嵌入 KaTeX（防止目录提取、锚点 ID 生成和搜索索引出错）。
3. **移动端窄屏横向溢出与错误兜底**：像第 8832 课里的 $4\times 4$ 投影矩阵或 8826 的雅可比矩阵，在 375 px 手机屏幕上必然超出视口宽度。CSS 必须对 `.katex-display` 施加 `overflow-x: auto; overflow-y: hidden; max-width: 100%;` 让单个长公式局部横向滚动，而不是撑爆整页布局；同时在开发与 CI 阶段把 `displayMode` 错误检查纳入构建验收（扫描渲染后 DOM 是否存在 `.katex-error` 红色报错节点，并核对所有标题、图片和代码块完整留存），运行时才配 `throwOnError: false` 做柔性兜底。

### 5.2 Provenance（来源清单 + SHA-256）：阻断工程信任崩塌

为什么很多团队辛辛苦苦做出的技术展示站，上线两周后就没人敢信了？因为存在三种悄无声息的**信任崩塌**：

- **崩塌一：图与文不同版本（Asset-Code Drift）**。算法迭代了新版位姿或重训了模型，但展示站还挂着上个月的截图，文稿里却把新旧两套指标拼在同一张表里。
- **崩塌二：公式、注释与代码漂移（Spec-Code Drift）**。论文或注释里写着“JPEG 质量 97 / 匹配后 3 帧 / 按置信度加权深度损失”，实际线上跑的却是另一套逻辑。
- **崩塌三：拿历史静态快照冒充最新跑分（Stale Snapshot Misrepresentation）**。

8833 在 `prepare_media.py` 第 19–20 行引入了极轻量的 **Provenance（溯源清单）机制**：每生成一批展示媒体，同步把每个源文件的绝对路径、字节数、抓取日期、可视化参数说明和 **SHA-256 哈希** 写入 `media/provenance.json`。

2026-11-27 的独立复核，恰恰用这套 SHA-256 清单抓出了一批肉眼根本不可能发现的真实漂移：

| 核查对象 | Provenance 哈希 / 源码对比结果 | 由此阻止的错误结论 |
|---|---|---|
| 8833 发布清单 157 个文件 | 157/157 逐字节吻合发布基线 | 证明站点发布产物未被私自篡改 |
| 3540 原图、标签、深度三件套 | 与 2026-11-08 provenance 哈希逐位相同 | 确认 8833 展示的 3540 媒体仍对应当前生产 `city8827/work/` 文件 |
| 47 份生产源码 vs 8833 源码快照 | 45 份一致；**`city8827/site/app.js` 与 `index.html` 哈希已变** | 防止读者拿 8833 里的旧前端源码去误判现在 8827 线上的全部 UI 行为 |
| 3540 位姿 vs 历史 `g1_00` 高斯 | 当前 3540 为 `src=3` 精修位姿；`run_refix3.sh` 未重训 `e04`；`params.npz` 缺失 | 防止把历史 `17.64 dB` 留出 PSNR 错写成“当前修正版位姿复跑结果” |
| 注释 vs 真实执行语句 | `serve.py` 注释 8825（实为 8833）；`e00` 注释质量 97（实为 95）；`video0903` 注释后 3 帧（实为 `range(0,5)` 后 4 帧）；`e04` `clip(conf,0,1)` 在 3540 全部饱和为 `1`（实测 `conf >= 1.0`） | 防止把过时注释或失效权重当成已验证的算法机制 |

同样地，本套实习笔记专栏把每一张真实图片和代码快照的来源与哈希都公开存档在三个可离线核对的 JSON 清单里：[素材来源清单](/notes/internship/media-provenance.json)、[本次读取的素材](/notes/internship/live-media-provenance.json) 和 [代码索引](/notes/internship/source-index.json)。凡是没有上游哈希背书的示例数字，都在正文中明确标为“教学算例”，绝不混充实测跑分。

## 6. 8833 所串起的上下游数据契约与周边附属入口边界

说明站既然把 0903 → 8826 → 8827 → 8832 整条技术栈收拢到 25 节里，读者在对照页面读数据时，有三条极易混淆的“实盘数据契约与附属入口边界”必须提前点破。

### 6.1 贯穿帧 3540 在多下游分支中的真实形态

同一逻辑帧 **3540** 进入不同下游模块后，会被编码成完全不同的文件格式，绝不能把展示派生物与原始测量数组混为一谈：

**1. 8826 环境点云瓦片（`t04_cloud.py`）**：邻近瓦片 `-22_-72.bin` 共 `133,098` 点、`1,464,078` 字节，恰好 `11 字节/点`；它不是常见的逐点交错 PLY，而是三段分离数组——位置 `uint16 × 3`（$6n$ B）、来源帧 `uint16`（$2n$ B）、RGB `uint8 × 3`（$3n$ B），按 $\mathbf{p} = \mathbf{lo} + (\mathbf{q}/65535)\odot \mathbf{span}$ 解码为查看器坐标 $(E, U, -N)$ 后再转回 ENU。`VOX = 0.06 m` 是体素去重网格间距，不是厘米级建图精度承诺。

**2. 8827 照片深度网格（`p01_nodes.py` → `p04_dpng.py`）**：3540 对应的部署深度贴图 `site/nodes/003540.d.png` 尺寸为 `378×210`、4 通道 RGBA，并非普通照片，而是厘米量化编码数据图：

$$
\mathrm{depth}_{\text{m}} = \frac{256 \cdot R + G}{100}, \qquad \mathrm{label} = \frac{B}{50}, \qquad A = 255.
$$

例如像素 `(行 150, 列 189)` 实测 RGBA 为 `[5, 1, 50, 255]`，解码得深度 $(256 \times 5 + 1)/100 = \mathbf{12.81\text{ m}}$、路面标签 `1`；天空被强制写死为 `300 m`，引擎盖标为 `4`，经 LaMa 动态物去车补洞的像素标为 `5`（3540 实测含 `149` 个标签 `5` 像素，且补洞版节点照片 `618,063 B` 与原始去畸变帧 `964,428 B` 字节完全不同）。另外 `p01_nodes.py` 在发现目标 JPG 与 `.d.png` 同时存在时会直接跳过，因此上游深度更新后必须运行 `p04_dpng.py` 刷新贴图，不能指望重跑 `p01` 自动覆盖旧缓存。

**3. 设施与病害覆盖层（`e06_assets.py` / `e07_cracks.py` / `p05_overlay.py`）**：实盘核验 3540 的二维覆盖 JSON `003540.o.json` 发现 `cracks = []`、`assets` 共 16 条，其中同一个像素框 `[356, 578, 411, 651]` 同时出现了 `sign`（分数 `0.91`、`0.61`）与 `sign_overhead`（分数 `0.89`）三条重复记录；而且 `e06` 的“至少两帧观测”实际用 `len(obs)` 计数、`e07` 用栅格累计 `grid >= 2` 计数，均未对帧号去重——同一帧里多个提示词或相邻像素就可能跨过阈值。说明站把这些代码边界坦诚写进复核结论，才能避免读者把可视化覆盖层直接当成去重后的资产台账。

### 6.2 离线 ZIP 包与 `/portal/` 监控页的真实能力边界

在 8833 站内还有两个常被误解的附属入口，同样需要在交付前交代清楚适用范围与实测限制：

- **离线包 `road-pipeline-guide.zip`（2,326,778 B，144 个条目，SHA-256 `4c1599b7…61891`）**：它本质上是 **2026-11-07 图册与 20 页可编辑 PPTX 的离线归档快照**，并非整个 8833 在线站点的完整镜像——包内保留了 46 个源码参考 HTML 与离线 KaTeX 字体，但没有 `media/3540-*` 真实样本三件套，也没有 `/portal/`，且包内静态 HTML 的跨端口外链仍写死旧局域网 IP `http://192.168.203.143:8821/8825/8826/8827/8832/`（与主站 `app.js` 第 3 行的动态主机名重写不同）。
- **只读总览 `/portal/`（`site/portal/status.json`）**：由外部 `road-platform-status.timer` 每 30 秒刷新一次、页面超过 90 秒标为过期。它登记了 17 个服务与 35 条共享文件软链（当时 `/vdata` 普通用户剩余空间约 `16.1 GB`），但实查配置可见 `deep_checks = []`——“健康”只代表进程存活、首页前 256 字节可读与软链目标存在，**不代表显卡可渲染或全线模型验收通过**。此外，探测不同端口时还要小心 HTTP 方法差异：2026-11-27 实测 8832 根路径 `/` 对 `HEAD` 返回 `404`、对 `GET` 返回 `302 -> /radix-compare/`，用单一 `HEAD` 探活极易把正常服务误报成停服。

### 6.3 可以亲手验证的最小 Python 练习

复制下面这段只读 Python 代码到本地运行，可以亲手复现本文第 2–4 节的三大核心计算——几何滑块俯仰误差与 SVG 钳制阈值、双线性插值在整数标签边界凭空造出假类别、以及五种深度色彩映射在真实 3540 深度分位数上的色阶分配：

```python
import math
import numpy as np

# 1. 验证 app.js 第 13 行射线-地面求交灵敏度与 SVG x=575 钳制阈值
for h, deg in [(1.0, 20.0), (1.475, 6.0), (1.475, 2.0), (1.475, 1.5), (2.5, 2.0)]:
    rad = math.radians(deg)
    d = h / math.tan(rad)
    x_raw = 65.0 + 12.0 * d
    x_svg = min(575.0, x_raw)
    dd_half_deg = (h / (math.sin(rad) ** 2)) * math.radians(0.5)
    print(f"h={h:.3f}m, a={deg:4.1f}° -> d={d:6.2f}m | x_svg={x_svg:5.1f} (raw {x_raw:5.1f}) | ±0.5°误差={dd_half_deg:5.2f}m")

# 2. 验证整数语义标签（0=建筑, 3=天空）做双线性插值会凭空制造假“道路(1)/车辆(2)”
edge = np.array([0, 3], dtype=np.float32)
mid_linear = 0.5 * edge[0] + 0.5 * edge[1]
print(f"\n天际线双线性中点={mid_linear} -> int截断得类 {int(mid_linear)}(道路!), round得类 {round(mid_linear)}(车辆!)")

# 3. 验证四种深度映射把 255 级色阶如何分配给近路 [5,15]m / 中景 [15,60]m / 远景 [60,150]m
maps = {
    "Linear [1,150]m":     lambda d: np.clip((d - 1.0) / 149.0, 0, 1),
    "Linear [1,400]m":     lambda d: np.clip((d - 1.0) / 399.0, 0, 1),
    "Log [1,150]m (8833)": lambda d: np.clip(np.log(max(d, 1.0)) / np.log(150.0), 0, 1),
    "Inverse 1/D [4,150]": lambda d: np.clip((1/4.0 - 1/d) / (1/4.0 - 1/150.0), 0, 1),
    "Quantile [5,95]m":    lambda d: np.clip((d - 5.0) / 90.0, 0, 1),
}
print("\n各映射在 [5,15]m / [15,60]m / [60,150]m 的色阶占比与级数（满额 255 级）：")
for name, fn in maps.items():
    r1 = fn(15.0) - fn(5.0)
    r2 = fn(60.0) - fn(15.0)
    r3 = fn(150.0) - fn(60.0)
    print(f"  {name:20s}: 近路 {r1*100:5.2f}% ({r1*255:5.1f}级) | 中景 {r2*100:5.2f}% ({r2*255:5.1f}级) | 远景 {r3*100:5.2f}% ({r3*255:5.1f}级)")
```

<details>
<summary>页面把 RGB、标签、深度三个按钮和六阶段卡片都做出来了，能否说明整条重建算法已经全部正确？</summary>

完全不能。它只证明这批静态产物能够被正确编码、托管并在浏览器里顺畅切换。算法正确性必须回到原始数据格式（整数 PNG / 浮点 NPZ / 二进制瓦片）、坐标定义、版本哈希一致性与独立精度评测去检验。交互式说明站是帮助工程师**快速检查证据**的显微镜，本身不是精度证明。

</details>

## 源码课：从公式回到真实文件

下面是可离线阅读的带行号代码快照，来源于 2026-11-08 本地部署副本（与 2026-11-27 线上服务 SHA-256 逐位一致）。阅读时请注意将源码顶部旧注释与实际执行语句区分开来。

| 文件 | 原路径 / 快照 | 长度 | 核心关注点 |
|---|---|---|---|
| [serve.py](/notes/internship/code/8833-serve.py.html) | `2026-11-08 local deployment source` | 73 行 | `ROOT=site/` 隔离、UTF-8 MIME、禁列目录、`206/416` Range 分片、多线程托管 |
| [app.js](/notes/internship/code/8833-app.js.html) | `2026-11-08 local deployment source` | 17 行 | 跨端口动态重写、3540 媒体切换、内嵌 6 阶段数组、深链接清搜索、`drawGeometry()` |

### 关键片段一：HTTP/1.1 静态隔离、禁列目录与单段 Range 分片

注意 [serve.py 第 11–45 行](/notes/internship/code/8833-serve.py.html#L11) 如何把静态根目录锁死在 `site/`、禁止目录枚举、通过 `Cache-Control: no-cache` 避免素材更新后看到旧图，并完整处理 `206` 与 `416` 字节区间请求。

```python
class Handler(http.server.SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 75
    extensions_map = dict(http.server.SimpleHTTPRequestHandler.extensions_map, **{
        ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8", ".mp4": "video/mp4", ".webp": "image/webp", ".svg": "image/svg+xml"})

    def __init__(self, *a, **k):
        super().__init__(*a, directory=ROOT, **k)

    def end_headers(self):
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-cache")           # 每次都向服务器核对一下 (304), 重新生成素材后不会看到旧的
        super().end_headers()

    def list_directory(self, path):
        self.send_error(404, "Not found"); return None

    def send_head(self):
        self._range = None
        rng = self.headers.get("Range"); path = self.translate_path(self.path)
        if not rng or not os.path.isfile(path): return super().send_head()
        m = RANGE.match(rng.strip())
        if not m or (m.group(1) == "" and m.group(2) == ""): return super().send_head()
        try: f = open(path, "rb")
        except OSError: self.send_error(404, "Not found"); return None
        st = os.fstat(f.fileno()); size = st.st_size
        if m.group(1) == "": start, end = max(0, size - int(m.group(2))), size - 1          # 末尾 N 个字节
        else: start = int(m.group(1)); end = min(int(m.group(2)), size - 1) if m.group(2) else size - 1
        if start >= size or start > end:
            f.close(); self.send_response(416); self.send_header("Content-Range", "bytes */%d" % size); self.send_header("Content-Length", "0"); self.end_headers(); return None
        self.send_response(206); self.send_header("Content-Type", self.guess_type(path)); self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Content-Length", str(end - start + 1)); self.send_header("Last-Modified", self.date_time_string(st.st_mtime)); self.end_headers()
        f.seek(start); self._range = end - start + 1; return f
```

### 关键片段二：跨端口重写、深链接解除过滤冲突与实时几何滑块

以下四行真实节选分别定位在 [app.js 第 3、8、12、13 行](/notes/internship/code/8833-app.js.html#L8)：第 3 行按当前主机名重写跨端口链接；第 8 行在跳转被搜索隐藏的章节前自动清空搜索并逐级展开 `<details>`；第 12 行实现 25 节全文即时过滤；第 13 行用 $d = h / \tan\alpha$ 实时更新 SVG 射线并在 $x = 575$ 处做画布钳制。

```javascript
qsa('[data-port]').forEach(a=>{const u=new URL(location.href);u.port=a.dataset.port;u.pathname='/';u.search='';u.hash='';a.href=u.href;});
function openHash(){if(!location.hash)return;let id;try{id=decodeURIComponent(location.hash.slice(1));}catch{return;}const el=document.getElementById(id);if(!el)return;const chapter=el.closest('.chapter');if(chapter&&chapter.hidden){const input=qs('#chapter-search');input.value='';input.dispatchEvent(new Event('input'));}let p=el;while(p){if(p.tagName==='DETAILS')p.open=true;p=p.parentElement;}requestAnimationFrame(()=>el.scrollIntoView({block:'start',behavior:'auto'}));}
qs('#chapter-search').addEventListener('input',e=>{const term=e.target.value.trim().toLocaleLowerCase();let count=0;qsa('.chapter').forEach(d=>{const hit=!term||d.textContent.toLocaleLowerCase().includes(term);d.hidden=!hit;d.open=!!term&&hit;if(hit)count++;});qsa('.method-group').forEach(d=>{d.hidden=![...d.querySelectorAll('.chapter')].some(c=>!c.hidden);d.open=!!term&&!d.hidden;});qs('#search-status').textContent=term?`找到 ${count} 个章节`:'25 节 · 47 个公式';qs('#no-results').hidden=count>0;});
function drawGeometry(){const h=Number(qs('#height').value),a=Number(qs('#angle').value),d=h/Math.tan(a*Math.PI/180),y=220-h*62,x=Math.min(575,65+d*12);qs('#height-value').textContent=h.toFixed(3)+' m';qs('#angle-value').textContent=a.toFixed(1)+'°';qs('#distance-value').textContent=d.toFixed(2)+' m';qs('#ray').setAttribute('d',`M65 ${y}L${x} 220`);qs('#camera-height').setAttribute('d',`M65 ${y}V220`);qs('#camera-dot').setAttribute('cy',y);qs('#camera-label').setAttribute('y',y-13);qs('#ground-dot').setAttribute('cx',x);qs('#ground-label').setAttribute('x',Math.max(80,x-70));}
```

[返回专栏总览](/notes/internship-00-overview/) · [下载可编辑图解](/notes/internship/editable-diagrams.zip)

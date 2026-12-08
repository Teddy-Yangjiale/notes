---
title: "8830 课堂详解：病害人工标注、确定性掩膜合成、分层核对抽样与评估防自欺"
date: 2026-11-09
updated: 2026-12-08
summary: "从 2026-11-27 实证核查现状出发，完整拆解 8830 病害标注状态机、render_seg 确定性四步掩膜合成、build_verify_queue 分层抽样与 Horvitz-Thompson 无偏估计推导，以及检测/分割评估口径与工程防自欺守则。"
tags: ["实习", "标注工具", "分层抽样", "评估闭环"]
series: "internship"
order: 12
shortTitle: "8830：病害标注与核对"
---

## 0. 先回答一个反直觉的问题：为什么现存 100% 指标反而是危险信号？

如果你第一次打开 8830 对应的评估目录，看到一份 `metrics_selfcheck.json` 里写着检测精确率 `1.0`、召回率 `1.0`、`TP = 334, FP = 0, FN = 0`，裂缝分割像素 `IoU = 1.0`（1,248,139 像素完全一致），千万不要欢呼“模型已经做到 100% 了”。**在真实工程里，第一次看到 100% 指标，第一反应应当是排查数据泄漏或自己跟自己比。**

2026-11-27 对 8830 线上服务（`/home/yjl/crack/annot_tool/server.py`，监听 `0.0.0.0:8830`）的只读实证核查，精确还原了当前评估集的真实状态：

| 实证检查项 | 2026-11-27 实测现状 | 工程含义 |
|---|---|---|
| 评估集总样本数 | 250 张（`video` 150 张 + `platform` 100 张） | `random` 125 张 + `predicted` 125 张；另含 `priority_seg80.csv` 80 张优先分割表 |
| 检测/分割人工完成数 | `done_det = 0`，`done_seg = 0`（全部标 `usable = 1`） | 尚无任何一张图完成人工真值标注 |
| 人工状态与修改日志 | `annot/` 下仅有首次启动生成的 `_orig_backup.tgz` | 没有逐图状态 `annot/<name>.json`，也没有追加日志 `_log.jsonl` |
| 跨趟人工核对队列 | `q0907` 400 条（200 条带配对图）；`q0929` 334 条（0 条带配对图） | `q0907_answers.csv` 与 `q0929_answers.csv` 均不存在，有效答案数为 0 |
| 现存评估报告 | 仅有 `metrics_selfcheck.json/md` 与 `per_image_selfcheck.csv` | 来自 `eval_disease.py --all` 自检：`det_unchanged = 250, seg_unchanged = 250`，没有正式 `metrics.json` |

这份 100% 报告的产生机制很直接：离线建库脚本把模型预测分别拷贝到了只读基准 `pred/` 和可编辑工作目录 `det_xml/`、`seg_png/`；在人工还没有修改任何框和掩膜之前，用 `--all` 绕过完成标志跑一次 `eval_disease.py`，本质上是用**未改动的工作预标注去比对冻结的原始预测**，两者逐像素、逐框完全一致，所以必然算出 100%。它只证明“评估脚本的 I/O 和匹配逻辑在同源输入下自洽”，完全不能代表模型的真实精度。

把这个现实摆在全课最前面，能提炼出四条必须刻在工程评估里的**防自欺守则**：

1. **管道自检（self-check）不是精度证据**：只要 `self_check = true` 或 `det_unchanged == n_eval`，报告就只能用来验收代码，不能放进算法性能对比表。
2. **未标注（`done = 0`）绝不等于无病害背景**：工作集里尚待人工确认的图像如果被当作“全背景真值”，模型原本画对的框会全部变成假阳性（FP），彻底扭曲指标。
3. **预标注只是起跑线，不是参考答案**：下面这张真实评估样本 `p_00057_1788762762844` 虽然自带一个 `road_box_d` 模型框，但 `done_det` 和 `done_seg` 都是 `0`，本文不会把它当成人工确认真值。
4. **类别定义未冻结前，不要把界面中文名当业务国标**：[server.py 第 26 行](/notes/internship/code/8830-server.py.html#L26)的注释明确写着“中文名是按英文类名字面意思写的，尚未经算法侧确认”；分割 1/2/3 类在配置文件中也仍记作 `seg_class_A/B/C`。

![当前评估集中一张真实原始照片](/notes/internship/media/8830-observation.jpg)

*真实评估样本 `p_00057_1788762762844`（来源 `platform`，分层 `predicted`，尺寸 1280×720）。核查时该样例的检测与分割完成标记均为 `0`，页面展示的框只是上游预标注起点，不是人工真值。*

本文核对的是 2026-11-09 采集的带行号源码快照与 2026-11-27 的只读实证取证结果。整个取证过程没有提交人工标签、没有写入核对答案、没有点击会启动子进程的 `/api/eval`，也没有重新运行检测或分割网络。正文中用于演示统计加权与指标陷阱的假设核验计数，都会明确标注为“教学算例”，与真实磁盘现状严格区分。

## 1. 两条平行闭环与文件契约：8830 到底连接了哪些上游与下游？

8830 不是三维重建器，也不在浏览器打开照片时在线跑神经网络。它是**把上游模型输出，经由人工校验，转化为可复核评估真值**的证据生产平台。阅读源码时最容易混淆的一点是：8830 内部其实并行承载了**两条终点完全不同的流水线**。

![8830 数据读写流程](/notes/internship/figures/8830.png)

### 1.1 闭环一：250 张单图检测与分割评估集（主线）

这条闭环的离线入口是 `make_eval_set.py`（固定随机种子 `20260922`），它从 0907 两路历史数据中按里程与预测结果分层抽样：

- **`video` 来源（150 张）**：1920×1080 后视录像抽帧，75 张 `random` 层（按里程等格抖动抽取，用于无偏估计召回）+ 75 张 `predicted` 层（每约 8 m 扫描检测，按稀缺类别轮转抽取 `score >= 0.20` 的帧，用于保证病害覆盖率）。
- **`platform` 来源（100 张）**：1280×720 平台抓拍图（顶部 30 行 OSD 区域被掩膜屏蔽），同样拆分为 50 张 `random` + 50 张 `predicted`。
- **空间去重约束**：两路来源共用已选点坐标池，要求任意两张入选图的近似 GPS 平面距离至少 `15 m`（但 15 m 并不能彻底排除长条裂缝或定位漂移导致的跨帧重复病害）。

选出 250 张原图后，离线脚本依次调用两个 ONNX 模型生成冻结基准：

1. **检测封装**：输入等比缩放并灰度补边 `(114, 114, 114)` 到 `1280×1280`（对 1920×1080 缩放率为 $2/3$，上下各补 280 px），先以低阈值 `conf = 0.05` 保留全部候选并做类别无关 NMS（IoU 阈值 `0.45`，像素面积公式带 `+1`），写入只读冻结目录 `pred/det_xml/`；再截取工作点 `score >= 0.20` 写入可编辑目录 `det_xml/`。例如另一张 1920×1080 典型样本 `v_f01725` 在冻结 XML 中有 10 个低分候选，进入工作 XML 的有 3 个框（`road_box_d` 0.4324、`asphalt_crack_t` 0.2941、`asphalt_crack_p` 0.2105）。
2. **分割封装**：线性缩放到 `1280×720`（保留 BGR 通道顺序，按 $(x/255 - 0.5)/0.5$ 归一化），推理输出类别号后以**最近邻插值**放回原分辨率，着色后同时写入 `pred/seg_png/` 和可编辑的 `seg_png/`。
3. **10 m 路面 ROI 掩膜**：读取后视标定参数（`fx=1222.760593, fy=1217.529115, cx=969.968424, cy=534.145980`，安装高度 $h=1.245099\text{ m}$，roll `2.241351°`、pitch `-12.8°`、yaw `2.46°`），按 4 像素步长将去畸变射线与水平地面求交 $t = -h / r_z$，保留前方纵向 $y \le 10\text{ m}$ 的区域生成 `roi_video.png` 和 `roi_platform.png`。`server.py` 启动时在 [roi_contours()](/notes/internship/code/8830-server.py.html#L236) 把掩膜转成简化容差 `2 px`、面积大于 `500 px²` 的多边形轮廓下发前端展示。

人工在 8830 页面改完框和分割后，点击保存落盘，最终由 `eval_disease.py` 拿人工真值对比只读的 `pred/`，输出 `metrics.json`、`metrics.md` 和 `per_image.csv`。

### 1.2 闭环二：0907 × 0929 跨趟空间复现盲核对队列（独立支线）

另一条支线并不从这 250 张图抽样，而是消费两趟巡检（0907 与 0929）空间配准与实例合并后的结果表（`final_B_0907_by_0929_ts3.0.csv` 与 `final_B_0929_by_0907_ts3.0.csv`，B 口径纵向容差 `3.0 m`、横向容差 `0.75 m`，含全局横向偏置 `LAT_BIAS` 与沿路偏移 `G_OFF = 3.5 m`）。[build_verify_queue.py](/notes/internship/code/8830-build_verify_queue.py.html#L1) 按“分数档 × 另一趟是否同组复现”分层抽样生成核对队列 `q0907.json` / `q0929.json` 及抽样权重表 `*_meta.csv`。

人工核对答案通过 `POST /api/vq/<queue>` 追加写入 `*_answers.csv`（[add_answer()](/notes/internship/code/8830-server.py.html#L274)）。**必须记住的分界线是：`eval_disease.py` 完全不读取 `*_answers.csv`**，核对答案必须由独立的加权统计脚本联立 `*_meta.csv` 才能算出总体精确率。

### 1.3 评估集目录文件契约

| 文件/目录 | 存储内容 | 读写属性与消费者 |
|---|---|---|
| `images/<name>.jpg` | 原始透视图副本 | 8830 与评估脚本只读 |
| `pred/det_xml/`、`pred/seg_png/` | 冻结的原始模型预测（检测含 `conf >= 0.05` 全候选） | 绝对只读；提供连通块底座与评估被测对象 |
| `det_xml/<name>.xml` | VOC 格式检测框（坐标取整，分数 4 位小数） | 8830 覆写；`eval_disease.py` 作为真值读取 |
| `seg_png/<name>.png` | 4 色调色板 BGR 分割图 | 8830 由 `render_seg()` 重绘覆写；`eval_disease.py` 读取 |
| `annot/<name>.json` | 完整结构化编辑状态（框 + `removed` + `recls` + `lines`） | `get_state()` 优先读取；保留“人的编辑意图” |
| `annot/_log.jsonl` | 每次保存追加一行完整 JSON 状态与时间戳 | 事后追溯审计；当前磁盘不存在（因尚未保存） |
| `annot/_orig_backup.tgz` | 首次启动自动打包的初始 `det_xml/seg_png/notes.csv` | 回滚初始预标注的冷备份（[main() 第 407 行](/notes/internship/code/8830-server.py.html#L407)） |
| `notes.csv` | `done_det`、`done_seg`、`usable`、`road`、`annotator`、`remark` | 决定哪些图进入正式评估分母 |
| `data/queues/<q>.json` & `<q>_meta.csv` | 隐藏分数/复现标记的核对题面 & 含 `n_pop/n_samp` 的元数据表 | 前者下发浏览器，后者留作服务端加权统计依据 |

为什么要同时存 `annot/<name>.json` 和 `det_xml` / `seg_png`？因为 XML 和 PNG 都是“烘焙后的最终结果”。如果只存 PNG，把第 8 号预测连通块删掉并补画一条折线后，你再也无法区分“哪些像素是模型原本画对的、哪些是人手工删掉的、哪些是人新画的”，更无法在下次打开时恢复“撤销删除第 8 块”的可逆编辑状态。JSON 保存的是**可逆的操作意图（edit intent）**，而 XML/PNG 保存的是**兼容现有评估脚本的标准化输出**。

## 2. 后端状态机与 JSON 字段契约：拆解真实样本

打开页面后，前端依次请求 `GET /api/config`、`GET /api/list`、`GET /api/item/<name>`、`GET /img/<name>.jpg` 与 `GET /segmap/<name>.png`（路由见 [do_GET() 第 322–364 行](/notes/internship/code/8830-server.py.html#L322)）。下面是一份从线上 8830 读取的完整真实状态响应（可单独查看 [annotation-example.json](/notes/internship/annotation-example.json)）：

```json
{
  "boxes": [
    {
      "cls": "road_box_d",
      "x1": 428.0,
      "y1": 270.0,
      "x2": 474.0,
      "y2": 295.0,
      "difficult": 0,
      "sealed": 0,
      "score": 0.2572,
      "origin": "model",
      "id": 1
    }
  ],
  "seg": {
    "removed": [],
    "recls": {},
    "lines": []
  },
  "cands": [],
  "comps": [],
  "note": {
    "name": "p_00057_1788762762844",
    "done_det": "0",
    "done_seg": "0",
    "usable": "1",
    "road": "",
    "annotator": "",
    "remark": ""
  },
  "name": "p_00057_1788762762844",
  "w": 1280,
  "h": 720,
  "source": "platform",
  "stratum": "predicted"
}
```

逐字段核对这份状态契约，能看清前后端协作的每一个细节：

1. **组装优先级（[get_state() 第 177–195 行](/notes/internship/code/8830-server.py.html#L177)）**：如果 `annot/<name>.json` 存在，后端直接读取它作为 `boxes` 与 `seg`；否则回退到读取工作目录的 `det_xml/<name>.xml`，为框分配自增 `id`，并初始化空的 `seg`。因此**返回 JSON 结构并不代表磁盘上已经存在人工保存过的 `annot/<name>.json`**。
2. **低分候选召回辅助（`cands`，第 186–188 行）**：后端把当前 `boxes` 的四元组 `(round(x1), round(y1), round(x2), round(y2))` 放进集合 `used`，再从只读冻结目录 `pred/det_xml/` 中筛选 `score < 0.2` 且不在 `used` 里的框作为 `cands` 返回。标注员在界面上可以一键“接受低分候选”（接受后前端将其标记为 `origin = "model_low"`），避免对漏检目标从零拖框。
3. **框坐标与缩放换算（数值验算）**：所有坐标均采用**原图左上角为原点、$x$ 向右、$y$ 向下**的像素坐标系。以样例中 `road_box_d` 框 $(x_1, y_1, x_2, y_2) = (428.0, 270.0, 474.0, 295.0)$ 为例：
   - 按连续坐标差约定：宽度 $w = 474 - 428 = 46\text{ px}$，高度 $h = 295 - 270 = 25\text{ px}$，面积 $A = 46 \times 25 = 1150\text{ px}^2$，中心 $(c_x, c_y) = (451.0, 282.5)$。
   - 若按闭区间离散像素计（NMS 中使用的 `+1` 约定）：宽 47 px、高 26 px，面积 $47 \times 26 = 1222\text{ px}^2$，相差 `6.26%`。
   - 如果浏览器画布把 1280×720 原图按比例 $s = 0.5$ 缩放到 640×360 显示，该框在屏幕上的显示坐标为 $(214, 135, 237, 147.5)$；回传后端保存前必须经逆变换乘回 $1/s = 2$ 还原到原图分辨率，绝不能把屏幕 CSS 坐标写进 VOC XML。
4. **保存状态机的并发与原子性边界（[save_state() 第 198–233 行](/notes/internship/code/8830-server.py.html#L198)）**：
   - 校验与规范化：逐框检查 `cls in CLS_SET`（[第 201 行](/notes/internship/code/8830-server.py.html#L201)），用 `sorted((x1, x2))` 纠正反拖造成的左右颠倒，过滤掉点数少于 2 的无效折线。
   - 加锁落盘（[第 214–233 行](/notes/internship/code/8830-server.py.html#L214)）：在进程内互斥锁 `LOCK` 保护下，按顺序写入 5 份文件：`annot/<name>.json` → 追加 `annot/_log.jsonl` → `det_xml/<name>.xml` → `render_seg()` 重绘 `seg_png/<name>.png` → 通过 `notes.csv.tmp` + `os.replace` 替换 `notes.csv`（[write_notes() 第 67–74 行](/notes/internship/code/8830-server.py.html#L67)）。
   - **三处真实的工程隐患**：
     - **非多文件事务**：虽然 `notes.csv` 单独用了 `os.replace` 防止半写，但前 4 个文件是直接覆写或追加的；如果在写完 XML 之后、重绘 PNG 之前磁盘满或进程崩溃，评估集就会陷入跨格式不同步。同时 `LOCK` 只能串行化单进程请求，**没有乐观锁/版本号校验**，两名标注员同时打开同一张图时，后保存者会静默覆盖前者。
     - **`origin` 不是完整修改审计**：前端只有在拖拽改变框几何位置时才把 `origin` 从 `model` 改成 `model_edit`，而单独修改类别或勾选 `difficult`/`sealed` 时不改 `origin`，因此不能仅靠 `origin == "model"` 判断“人工没有改过这个框”。
     - **无认证与 GET 副作用**：服务监听 `0.0.0.0` 且无身份鉴权；尤其要注意 [do_GET() 第 365–371 行](/notes/internship/code/8830-server.py.html#L365) 把 `/api/eval` 挂在了 `GET` 路由上，请求一次就会拉起 `eval_disease.py` 子进程并可能写入磁盘，绝不能把它当作只读健康检查端点！

## 3. 连通域编码与确定性像素掩膜合成：`render_seg()` 深度解剖

裂缝分割标注如果让标注员逐像素拿画笔从头涂，一张 1920×1080 图像可能需要十几分钟。8830 采用了“**冻结预测连通域增删改 + 人工手绘折线补漏**”的混合编辑范式。这套范式能跑通，依赖后端两段精巧而敏感的像素处理逻辑。

### 3.1 预测连通域提取与 16 位 RGB 通道打包（`/segmap/`）

当浏览器打开某张样本（如含 21 个预测连通块的 `v_f01725`）时，后端在 [comps() 第 133–154 行](/notes/internship/code/8830-server.py.html#L133) 把只读的 `pred/seg_png/<name>.png` 解码为 0–3 整数类别图 `lab`，然后对前景类别 $c \in \{1, 2, 3\}$ 分别调用 8 邻接连通域标记 `cv2.connectedComponentsWithStats(..., 8)`，给每个连通块分配全图唯一的正整数编号 `id`（累加偏移 `base`），记录 `id / cls / area / bbox`，并放入上限 40 张的字典缓存 `_comp_cache`。

怎么让浏览器在不下载庞大 JSON 像素数组的前提下，鼠标一点就知道当前像素属于第几号连通块？看 [do_GET() 第 346–357 行](/notes/internship/code/8830-server.py.html#L346) 的位打包技巧：

```python
lab, ids, _ = c
arr = np.zeros(lab.shape + (3,), np.uint8)
arr[..., 2] = ids & 255          # OpenCV BGR 的 R 通道 <- id 低 8 位
arr[..., 1] = (ids >> 8) & 255   # OpenCV BGR 的 G 通道 <- id 高 8 位
arr[..., 0] = lab                # OpenCV BGR 的 B 通道 <- 类别号 (0..3)
return self._send(200, cv2.imencode('.png', arr)[1].tobytes(), 'image/png')
```

OpenCV 编码 PNG 时按 **BGR** 排布，浏览器 Canvas 的 `ImageData` 读取时按 **RGB** 排布，于是前端读到每个像素的 `(R, G, B)` 恰好对应：

$$
\mathrm{id} = R \mid (G \ll 8), \qquad \mathrm{cls} = B.
$$

**数值手算验证**：假设某连通块编号 $\mathrm{id} = 300$、类别 $\mathrm{cls} = 2$。由于 $300 = 1 \times 256 + 44$，后端写入 `R = 300 & 255 = 44`、`G = (300 >> 8) & 255 = 1`、`B = 2`；前端解码 `44 | (1 << 8) = 44 + 256 = 300`，无损还原。这种设计用无损 PNG 压缩就能高效传输百万像素的索引图，但也有两个硬边界：

- 编号仅占 16 位，理论上单图连通块超过 $2^{16}-1 = 65535$ 个会发生高截断溢出（实际道路图一般仅几十个，如 `v_f01725` 为 21 个，远未触及）。
- 视觉上这张 PNG 几乎全黑（因为 `R/G/B` 数值都很小），**绝对不能把它误当成“黑色背景图”或概率图**，也不能对其做任何 JPEG 有损压缩或非最近邻缩放。

### 3.2 `render_seg()` 四步确定性合成：为什么顺序决定生死？

每次保存时，后端调用 [render_seg() 第 157–174 行](/notes/internship/code/8830-server.py.html#L157) 从冻结预测重新合成最终分割图。整段函数只有 18 行，却处处暗藏状态机约束：

1. **第一步：复制冻结预测（`lab = lab0.copy()`，第 162 行）**。绝不原地修改 `_comp_cache` 中缓存的 `lab0`，保证每次渲染都是纯函数、可重复回放的确定性计算；换言之，最终 PNG 永远是 `f(frozen_pred, seg_json)`，不会因为多次保存而累积误差。
2. **第二步：删除指定连通块（`lab[np.isin(ids, removed)] = 0`，第 163–165 行）**。把人工点掉的误检块（如油渍、阴影）全部清回背景类别 `0`。
3. **第三步：更改指定连通块类别（`lab[ids == int(k)] = int(v)`，第 166–167 行）**。例如把模型误判为普通裂缝（类 1）的灌缝/修补缝改判为类 2。
4. **第四步：按绘制顺序栅格化人工折线并查表着色（第 168–173 行）**：
   - 将前端传来的浮点折点四舍五入为 `int32`，调用 `cv2.polylines(lab, [pts], False, int(ln['cls']), thickness=max(1, int(ln.get('w', 4))), lineType=cv2.LINE_8)`。
   - 最后通过固定调色板 `PAL` 把整数类别矩阵 `lab`（取值 0/1/2/3）映射为 4 色 BGR 图像 `pal[lab]` 落盘。

现在追问三个最核心的课堂问题：

**问题 A：为什么必须把第 4 步（手绘折线）放在第 2、3 步（删块/改类）之后？**
假设模型在某条长裂缝上只预测出了一半（连通块 `id = 5`），且把另一半漏掉了；更常见的是，模型在旁边把一片路面标线误判成了连通块 `id = 6`，而标注员既删掉了 `id = 6`，又在经过该区域的位置手画了一条真实裂缝折线，或者用橡皮擦（实质是一条 `cls = 0` 的粗折线）擦除了 `id = 5` 的一截毛刺。如果把第 4 步提前到第 2、3 步之前，后面执行 `lab[np.isin(ids, removed)] = 0` 或 `lab[ids == 5] = 2` 时，**所有落在旧连通块掩膜上的手绘折线或局部橡皮擦都会被模型旧连通块无情覆盖**！把人工折线放在最后按时序覆盖，才保证了“后画的笔触覆盖先画的、人工补绘与局部擦除永远凌驾于整块操作之上”。

**问题 B：第 2 步和第 3 步之间的顺序，藏着一个什么真实线上 Bug？**
请盯紧 [server.py 第 163–167 行](/notes/internship/code/8830-server.py.html#L163)：

```python
removed = [int(v) for v in seg.get('removed', [])]
if removed:
    lab[np.isin(ids, removed)] = 0
for k, v in (seg.get('recls') or {}).items():
    lab[ids == int(k)] = int(v)
```

如果标注员对连通块 `id = 8` 先按 `Shift + 点击` 把它从类 1 改成了类 2（于是 `recls["8"] = 2`），接着改变主意又直接点击把它删除（于是 `8` 进入了 `removed` 列表），而前端没有顺手从 `recls` 字典里删除键 `"8"`，会发生什么？
- **在浏览器界面上**：前端渲染循环先检查 `removed`，遇到已删除块直接 `continue`，所以标注员肉眼看到 `id = 8` **已经彻底消失**。
- **在后端落盘的 PNG 里**：`render_seg()` 先把 `ids == 8` 置为 `0`，紧接着第 166–167 行遍历 `recls` 又把 `lab[ids == 8]` 赋回 `2`——**这个在屏幕上明明被删掉的块，在保存的真值 PNG 里死而复生了！**

这就是代码审计结合状态机推演的价值：只要调整成先 `recls` 后 `removed`（或保存规范化时把 `removed` 中的键从 `recls` 剔除），就能根治前后端语义分裂。

**问题 C：为什么全过程都在单通道整数类别矩阵 `lab` 上作画、强制 `LINE_8`，而不是直接在半透明彩色叠加图上画？**
假设你在 3 通道彩色图上开启抗锯齿（`cv2.LINE_AA`）画一条红色裂缝 `(0, 0, 200)` 在灰色背景 `(200, 200, 200)` 上。抗锯齿会在边缘混合出诸如 `(100, 100, 200)` 或 `(140, 140, 200)` 的过渡像素。一旦落盘：
- 后端 [pred_lab() 第 128–129 行](/notes/internship/code/8830-server.py.html#L128) 采用**精确三通道相等匹配**，这些过渡像素全部匹配失败，静默变成背景 `0`；
- 而 `eval_disease.py` 的 `read_seg()` 采用最近颜色匹配且容差平方距离上限 $60^2 = 3600$，过渡像素 `(100, 100, 200)` 到背景 `(200, 200, 200)` 的平方距离是 $100^2 + 100^2 = 20000 > 3600$，到红类 `(0, 0, 200)` 同样是 $20000 > 3600$，直接被判为无效码 `255` 并踢出评估！

因此，分割标签在内存中必须始终保持**离散整数类别 ID**，绘图必须禁用抗锯齿（`LINE_8`），仅在最后写出兼容文件时做一次性确定性查表 `pal[lab]`。此外，折线线宽参数 `w`（后端默认 `4 px`，前端对 1920 宽图默认 `5 px`、较小图 `3 px`，橡皮擦 `3w`）只是像素宽度的标注辅助量：由于透视近大远小，车前 4 m 处的 4 px 与车前 10 m 处的 4 px 对应的物理毫米宽度截然不同，绝不能把像素线宽当成裂缝实测宽度的真值。

## 4. 统计学重头戏：`build_verify_queue.py` 分层抽样与无偏精确率估计

跨趟核对队列要回答一个非常现实的业务问题：**经过空间配准后，0907 录像检出的 1,097 个有效候选病害/设施（及 0929 抓拍的 766 个候选）里，到底有多少是真的？模型的总体精确率是多少？**

全部 1,863 条逐条让工程师看图核对成本太高；如果只做简单随机抽样（SRS），模型大量堆积在低分数段 `[0.20, 0.25)` 的样本会挤占高分段的样本量，导致高分段或少见复现状态的子组样本太少、估计方差巨大。为此，[build_verify_queue.py](/notes/internship/code/8830-build_verify_queue.py.html#L1) 设计了一套两维分层抽样方案。

### 4.1 两维分层设计与真实总体结构

查看 [build_verify_queue.py 第 10、41–53 行](/notes/internship/code/8830-build_verify_queue.py.html#L41)，对经几何可见性筛选（`q0907` 要求 `vis == 'True'` 且横向距离 $|d_{29}| \le 2.0\text{ m}$ 且原图存在；`q0929` 要求 `vis == 'True'` 且 $|d_{07}| \le 2.5\text{ m}$ 且找得到 0929 框）后的候选总体，脚本按两维划分层键 `key`：

1. **第一维：模型置信度分数档**（病害分 6 档，设施单列 `fac` 不分档）：
   `0`: $[0.20, 0.25)$，`1`: $[0.25, 0.30)$，`2`: $[0.30, 0.40)$，`3`: $[0.40, 0.50)$，`4`: $[0.50, 0.60)$，`5`: $[0.60, 1.01)$。
2. **第二维：跨天空间同组复现状态 `c_grp`**（`True` 表示另一趟在纵向 $\pm 3.0\text{ m}$、横向 $\pm 0.75\text{ m}$ 内检出了同类别组的目标；`False` 表示未复现）。

由此共形成 $6 \times 2 + 2 = 14$ 个互不相交的层（stratum）。脚本固定随机种子 `20261002`，在每层中用 `random.sample(L, n)` 进行**不放回简单随机抽样**，每层设固定上限：`q0907` 病害层最多抽 `30` 条、设施层最多抽 `20` 条；`q0929` 病害层最多 `25` 条、设施层最多 `20` 条。然后打乱顺序输出题面 JSON，并把每条记录的 `stratum`、`n_pop`（层总体数 $N_h$）、`n_samp`（层抽样数 $n_h$）悄悄存进不发给前端的 `*_meta.csv`。

下面是从 `q0907_meta.csv` 实测汇总出的全部 14 层真实结构（总体 $N = 1097$，样本 $n = 400$）：

| 层标识 `stratum` | 分数档 / 类型 | 0929 同组复现 | 层总体 $N_h$ | 层抽样 $n_h$ | 抽样比 $f_h = n_h/N_h$ | 还原权重 $w_h = N_h/n_h$ |
|---|---|---|---:|---:|---:|---:|
| `0\|False` | $[0.20, 0.25)$ 病害 | 否 | 138 | 30 | 21.74% | 4.600 |
| `0\|True` | $[0.20, 0.25)$ 病害 | 是 | 54 | 30 | 55.56% | 1.800 |
| `1\|False` | $[0.25, 0.30)$ 病害 | 否 | 100 | 30 | 30.00% | 3.333 |
| `1\|True` | $[0.25, 0.30)$ 病害 | 是 | 40 | 30 | 75.00% | 1.333 |
| `2\|False` | $[0.30, 0.40)$ 病害 | 否 | 116 | 30 | 25.86% | 3.867 |
| `2\|True` | $[0.30, 0.40)$ 病害 | 是 | 76 | 30 | 39.47% | 2.533 |
| `3\|False` | $[0.40, 0.50)$ 病害 | 否 | 96 | 30 | 31.25% | 3.200 |
| `3\|True` | $[0.40, 0.50)$ 病害 | 是 | 60 | 30 | 50.00% | 2.000 |
| `4\|False` | $[0.50, 0.60)$ 病害 | 否 | 44 | 30 | 68.18% | 1.467 |
| `4\|True` | $[0.50, 0.60)$ 病害 | 是 | 51 | 30 | 58.82% | 1.700 |
| `5\|False` | $[0.60, 1.01)$ 病害 | 否 | 48 | 30 | 62.50% | 1.600 |
| `5\|True` | $[0.60, 1.01)$ 病害 | 是 | 80 | 30 | 37.50% | 2.667 |
| `fac\|False` | 设施（井盖等） | 否 | 55 | 20 | 36.36% | 2.750 |
| `fac\|True` | 设施（井盖等） | 是 | 139 | 20 | 14.39% | 6.950 |
| **合计** | **全队列 `q0907`** | — | **1,097** | **400** | **36.46%** | — |

仔细看倒数第二列：**各层抽样比 $f_h$ 极度不均！**在 `1|True` 中四分之三的总体都被抽进来了（$f_h = 75.00\%$，每条样本只代表 1.333 条总体）；而在 `0|False` 中只抽了五分之一（$f_h = 21.74\%$，每条样本要代表 4.600 条总体）；在 `fac|True` 中抽样比更是低至 $14.39\%$（每条代表 6.950 条）。

### 4.2 为什么绝不能直接求样本简单平均？Horvitz-Thompson 估计量推导

设有限总体被划分为 $H$ 个互不相交的层，第 $h$ 层包含 $N_h$ 个候选实例，总体总数 $N = \sum_{h=1}^{H} N_h$。对第 $h$ 层第 $i$ 个实例，记人工核对的二元真值为 $y_{hi} \in \{0, 1\}$（例如定义 `real == 'yes'` 为 $1$，其余为 $0$）。我们真正想估计的总体精确率是：

$$
P = \frac{1}{N} \sum_{h=1}^{H} \sum_{i=1}^{N_h} y_{hi} = \sum_{h=1}^{H} W_h P_h,
\qquad
W_h = \frac{N_h}{N}, \quad P_h = \frac{1}{N_h}\sum_{i=1}^{N_h} y_{hi}.
$$

在每层内独立进行不放回简单随机抽样得到样本集 $S_h$（大小 $n_h$，抽样比 $f_h = n_h / N_h$），则第 $h$ 层中每个个体被抽中的一阶包含概率（inclusion probability）为：

$$
\pi_{hi} = \Pr(i \in S_h) = \frac{n_h}{N_h} = f_h.
$$

根据抽样调查理论中的 **Horvitz-Thompson（HT）估计量**，每个被抽到的样本应当按其包含概率的倒数 $w_{hi} = 1/\pi_{hi} = N_h / n_h$ 进行逆概率加权，以还原它所代表的总体份量。由此得到分层总体精确率的加权估计量：

$$
\hat P = \frac{1}{N} \sum_{h=1}^{H} \sum_{i \in S_h} \frac{y_{hi}}{\pi_{hi}}
= \frac{1}{N} \sum_{h=1}^{H} \frac{N_h}{n_h} \sum_{i \in S_h} y_{hi}
= \frac{\sum_{h=1}^{H} N_h \hat p_h}{\sum_{h=1}^{H} N_h}
= \sum_{h=1}^{H} W_h \hat p_h,
$$

其中 $\hat p_h = \frac{1}{n_h} \sum_{i \in S_h} y_{hi} = \frac{m_h}{n_h}$ 是第 $h$ 层的样本确认率（$m_h$ 为该层确认为真的条数）。

**无偏性证明**：因为每层内是不放回简单随机抽样，对每个个体有 $\mathbb{E}[\mathbf{1}_{i \in S_h}] = \pi_{hi} = n_h / N_h$，于是 $\mathbb{E}[\hat p_h] = P_h$。由期望的线性性质立即得：

$$
\mathbb{E}[\hat P] = \sum_{h=1}^{H} W_h \, \mathbb{E}[\hat p_h] = \sum_{h=1}^{H} W_h P_h = P.
$$

反观很多初学者顺手算出的**样本简单平均** $\bar p_{\text{naive}} = \frac{\sum_{h=1}^{H} m_h}{\sum_{h=1}^{H} n_h} = \sum_{h=1}^{H} \frac{n_h}{n} \hat p_h$，其期望偏差为：

$$
\operatorname{Bias}(\bar p_{\text{naive}}) = \mathbb{E}[\bar p_{\text{naive}}] - P = \sum_{h=1}^{H} \left(\frac{n_h}{n} - \frac{N_h}{N}\right) P_h.
$$

只要两件事同时发生——（1）各层抽样比例不等（$n_h/n \neq N_h/N$），且（2）真实精确率 $P_h$ 随层变化（这恰恰是按分数档和跨趟复现分层的初衷！）——简单平均就**必然存在系统性偏差**。在 `q0907` 里，低分未复现层 `0|False` 总体庞大却被低比例抽样，高分/已复现小层却被高比例抽样，直接平均就会把精确率严重高估！

### 4.3 有限总体校正（FPC）方差公式推导

仅有估计值 $\hat P$ 还不够，严肃的评估报告必须同时给出不确定度（标准误和置信区间）。由于各层之间抽样相互独立，总方差等于各层加权方差之和：

$$
\operatorname{Var}(\hat P) = \sum_{h=1}^{H} \left(\frac{N_h}{N}\right)^2 \operatorname{Var}(\hat p_h).
$$

在第 $h$ 层内是从大小 $N_h$ 的有限总体中不放回抽取 $n_h$ 个样本。不放回抽样的样本均值方差需要乘以**有限总体校正因子（Finite Population Correction, FPC）** $(1 - f_h) = 1 - \frac{n_h}{N_h}$：

$$
\operatorname{Var}(\hat p_h) = \left(1 - \frac{n_h}{N_h}\right) \frac{S_h^2}{n_h},
\qquad
S_h^2 = \frac{1}{N_h - 1}\sum_{i=1}^{N_h} (y_{hi} - P_h)^2.
$$

在样本上，用无偏样本方差 $s_h^2 = \frac{1}{n_h - 1}\sum_{i \in S_h} (y_{hi} - \hat p_h)^2$ 替代未知的 $S_h^2$。因为 $y_{hi} \in \{0, 1\}$ 满足 $y_{hi}^2 = y_{hi}$，所以：

$$
\sum_{i \in S_h} (y_{hi} - \hat p_h)^2 = \sum_{i \in S_h} y_{hi}^2 - n_h \hat p_h^2 = n_h \hat p_h - n_h \hat p_h^2 = n_h \hat p_h (1 - \hat p_h).
$$

由此得到 $s_h^2 = \frac{n_h}{n_h - 1}\hat p_h (1 - \hat p_h)$，代入 $\frac{s_h^2}{n_h}$ 恰好把分子上的 $n_h$ 约掉，最终得到精确的无偏方差估计公式：

$$
\widehat{\operatorname{Var}}(\hat P) = \sum_{h=1}^{H} \left(\frac{N_h}{N}\right)^2 \left(1 - \frac{n_h}{N_h}\right) \frac{\hat p_h(1 - \hat p_h)}{n_h - 1}.
$$

这个公式的每一项都有直观物理意义：
- **当某一层全量核对（$n_h = N_h$）时**：FPC 项 $1 - n_h/N_h = 0$，该层对总体估计的抽样方差贡献严格为零（因为已经普查完了，不存在抽样不确定性）。
- **分母是 $n_h - 1$ 而非 $n_h$**：来自贝塞尔校正，要求每层至少抽 2 个样本才能估计层内方差（若 $n_h = 1$ 则无法单层估计方差）。

### 4.4 三层真实结构手算对照：简单平均为何能偏离超过 17 个百分点？

由于服务器上 `q0907_answers.csv` 目前尚不存在，我们从 `q0907_meta.csv` 抽出**三个真实存在的层**——低分未复现层 `0|False`、低中分已复现层 `1|True`、高分已复现层 `4|True`——保留它们真实的 $(N_h, n_h)$，再配上一组符合工程直觉的**教学模拟核对结果 $m_h$**（以下全部数字经 Python 验算）：

| 层编号 $h$ | 真实层名 | 真实总体 $N_h$ | 真实抽样 $n_h$ | 抽样比 $f_h$ | 还原权重 $w_h$ | 模拟确认真数 $m_h$ | 层内精确率 $\hat p_h$ | 还原真数 $N_h \hat p_h$ | 单层方差贡献 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| $h=1$ | `0\|False` | 138 | 30 | 21.74% | 4.600 | 6 | 20.00% | 27.60 | 0.00156803 |
| $h=2$ | `1\|True` | 40 | 30 | 75.00% | 1.333 | 24 | 80.00% | 32.00 | 0.00004208 |
| $h=3$ | `4\|True` | 51 | 30 | 58.82% | 1.700 | 27 | 90.00% | 45.90 | 0.00006338 |
| **合计** | 3 层子总体 | **229** | **90** | — | — | **57** | — | **105.50** | **0.00167349** |

**第一步：如果直接算简单平均（错误做法）**

$$
\bar p_{\text{naive}} = \frac{6 + 24 + 27}{30 + 30 + 30} = \frac{57}{90} \approx \mathbf{63.33\%}.
$$

**第二步：按 Horvitz-Thompson 分层加权估计（无偏做法）**

$$
\hat P = \frac{138 \times 0.20 + 40 \times 0.80 + 51 \times 0.90}{138 + 40 + 51}
= \frac{27.60 + 32.00 + 45.90}{229}
= \frac{105.50}{229} \approx \mathbf{46.07\%}.
$$

两种算法整整差了 **$63.33\% - 46.07\% = 17.26$ 个百分点**！原因一目了然：这 3 层里真正的大头是低分未复现的 `0|False`（占子总体的 $138/229 = 60.26\%$），但在等额抽样（每层 30 条）下它在样本里只占 $30/90 = 33.33\%$；高精确率的两层总共只占总体不到四成，却霸占了样本的三分之二。

**第三步：计算分层方差、标准误与 95% 置信区间**

逐层代入 $\left(\frac{N_h}{229}\right)^2 \left(1 - \frac{30}{N_h}\right) \frac{\hat p_h(1-\hat p_h)}{29}$：

- 第 1 层：$(138/229)^2 \times (1 - 30/138) \times \frac{0.20 \times 0.80}{29} = 0.36315 \times 0.78261 \times 0.0055172 \approx 0.00156803$；
- 第 2 层：$(40/229)^2 \times (1 - 30/40) \times \frac{0.80 \times 0.20}{29} = 0.03051 \times 0.25000 \times 0.0055172 \approx 0.00004208$；
- 第 3 层：$(51/229)^2 \times (1 - 30/51) \times \frac{0.90 \times 0.10}{29} = 0.04960 \times 0.41176 \times 0.0031034 \approx 0.00006338$。

汇总得：

$$
\widehat{\operatorname{Var}}(\hat P) = 0.00167349,
\qquad
\operatorname{SE}(\hat P) = \sqrt{0.00167349} \approx 4.09\%.
$$

在正态近似下，总体精确率的 95% 置信区间为：

$$
46.07\% \pm 1.96 \times 4.09\% = \mathbf{[38.05\%,\; 54.09\%]}.
$$

请看两个极具教学价值的结论：
1. **简单平均 `63.33%` 连 95% 置信区间的上界 `54.09%` 都没沾边**，超过真值估计 4 倍标准误以上！如果拿它去向客户或论文汇报，会直接得出严重失真的结论。
2. **第 1 层独自贡献了总方差的 `93.70%`**（$0.00156803 / 0.00167349$）。这是因为 $N_1/N$ 最大、FPC 最大且层内方差 $0.2\times 0.8$ 更大。这也引出了抽样设计中的 **Neyman 最优分配原则**：在总核对预算固定时，每层样本量应按 $n_h \propto N_h \sqrt{p_h(1 - p_h)}$ 分配，而不是盲目等额抽样。

### 4.5 盲核对界面与实现边界

核对页面刻意隐藏了模型分数、`c_grp` 和抽样权重，避免标注员看到“高分且两趟都检出”就草率点“是”。但代码审查也发现三个必须说明的边界：

1. **界面级防暗示，非严格双盲**：对 `q0907` 中 200 条带配对图的样本，后端 [do_GET() 第 361–364 行](/notes/internship/code/8830-server.py.html#L361) 在下发队列时已经把 `pair` 字段一并发给浏览器，前端只是先折叠、等答完 `real` 再展开；且同一问题模板对 `facility`（井盖）也沿用“是否病害”的问法，正式开标前应拆分设施与病害口径。
2. **多分类答案与不确定项口径**：`add_answer()` 支持 `yes / wrongcls / no / unsure` 四选一（[第 278 行](/notes/internship/code/8830-server.py.html#L278)）。写独立加权统计脚本时，必须明确“确实有病害（`yes + wrongcls`）”与“类别也正确（仅 `yes`）”两种口径，并对 `unsure` 给出最乐观（全算对）与最保守（全算错）的敏感性上下界，绝不能把 `unsure` 悄悄删掉。
3. **跨表定位键碰撞风险**：[build_verify_queue.py 第 27、38 行](/notes/internship/code/8830-build_verify_queue.py.html#L27) 用 `(src, class, '%.3f' % score)` 字典反查 0929 原图框。若同一张图里存在两个同类目标且分数保留 3 位小数恰好相等，字典后者会静默覆盖前者，工程上更稳妥的做法是传递唯一检测 ID。

## 5. 检测与分割评估口径深度拆解：指标公式与五大常见陷阱

当 250 张图真正完成人工标注后，`eval_disease.py` 会分别计算框级检测指标与像素级分割指标。下面逐一拆解这些公式以及容易把人带偏的工程陷阱。

### 5.1 框级检测：IoU、贪心匹配、Precision / Recall / F1 / AP

对预测框 $B_p = [x_1^p, y_1^p, x_2^p, y_2^p]$ 与真值框 $B_g = [x_1^g, y_1^g, x_2^g, y_2^g]$，交并比定义为：

$$
\operatorname{IoU}(B_p, B_g) = \frac{\operatorname{Area}(B_p \cap B_g)}{\operatorname{Area}(B_p) + \operatorname{Area}(B_g) - \operatorname{Area}(B_p \cap B_g)}.
$$

**细节对比（连续面积 vs `+1` 离散像素）**：上游检测 NMS 代码在算框宽高时带 `+1`（把两端点都算进像素数），而 `eval_disease.py` 的 `iou()` 不带 `+1`。拿真实样本 `p_00057_1788762762844` 的框 `[428, 270, 474, 295]`（46×25）与一个向右偏 8 px、向下偏 3 px 的预测框 `[436, 273, 482, 298]` 验算：
- 连续面积：交集 $38 \times 22 = 836$，并集 $1150 + 1150 - 836 = 1464$，$\operatorname{IoU} = 836 / 1464 = \mathbf{0.5710}$；
- 带 `+1` 离散面积：交集 $39 \times 23 = 897$，并集 $1222 + 1222 - 897 = 1547$，$\operatorname{IoU} = 897 / 1547 = \mathbf{0.5798}$。
在大框上两者差别微乎其微，但在小坑槽或细小井盖上可能把临界 0.50 的框从 FP 变成 TP，因此口径必须全链声明一致。

匹配规则采用标准 VOC 风格**按分数降序贪心匹配**：对单张图将预测框按 `score` 从高到低遍历，寻找尚未被匹配且 IoU 达到阈值（默认同时报告 `0.50` 与 `0.30`）的同类非 `difficult` 真值框；命中则记为 `TP` 并锁死该真值框；若只能命中 `difficult = 1` 的真值框则记为忽略（不计入 FP 也不计入 TP）；否则记为 `FP`。全部遍历后，未被命中的非 `difficult` 真值框记为 `FN`。在固定工作点（默认 `score >= 0.20`）下：

$$
P = \frac{\mathrm{TP}}{\mathrm{TP} + \mathrm{FP}},
\qquad
R = \frac{\mathrm{TP}}{\mathrm{TP} + \mathrm{FN}},
\qquad
F_1 = \frac{2 P R}{P + R}.
$$

而平均精度 $\mathrm{AP}$ 是按冻结预测中所有保留分数（下限 `conf = 0.05`）从高到低排序，取精确率的向后单调最大包络 $P_{\text{env}}(r) = \max_{\tilde r \ge r} P(\tilde r)$ 对召回增量积分：

$$
\mathrm{AP} = \sum_{k} \bigl(R_k - R_{k-1}\bigr)\, P_{\text{env}}(R_k).
$$

注意冻结 XML 已经在 `conf = 0.05` 处截断，因此无法从现有文件推断低于 `0.05` 的极低分召回尾部；另外 `mAP` 只在有 GT 的类别上取平均，空类别在 `metrics_selfcheck.json` 中记录为 `NaN`（跨语言 JSON 解析器需将其转为 `null`，不可当作 `0` 或 `1`）。

### 5.2 检测评估中四个极易踩中的工程陷阱

**陷阱 1：未完成图混入评估池导致的“假 FP 雪崩”**。
假设已有 10 张完成标注的图，模型表现是 $\mathrm{TP} = 12, \mathrm{FP} = 4, \mathrm{FN} = 8$，此时真实工作点指标为 $P = 12/16 = \mathbf{75.00\%}$、$R = 12/20 = \mathbf{60.00\%}$、$F_1 = \mathbf{66.67\%}$。如果因为忘记检查 `done_det == 1`，把另外 50 张还没标完（框为空）的图混成“无病害背景图”，而模型在这 50 张图上其实正确检出了 30 处真实病害——这些原本正确的检测会全部被强行判为 `FP`，导致统计变成 $\mathrm{TP} = 12, \mathrm{FP} = 34, \mathrm{FN} = 8$，精确率瞬间从 **75.00% 暴跌到 26.09%**！反之，若把漏标真值的未完成图当“标完了”，真实 `FN` 又会凭空蒸发。这就是为什么 `notes.csv` 必须把 `done_det`、`done_seg` 和 `usable` 三列严格分开。

**陷阱 2：`predicted` 层高估召回，不能拿 `all` 直接外推全路召回**。
250 张评估集里有一半来自 `predicted` 层——它们之所以入选，就是因为上游检测器在上面预测出了 `score >= 0.20` 的框。对于全图彻底漏检的病害图，`predicted` 层天然排除了它，导致该层召回率系统性偏高。因此评估模型在真实巡检道路上的无偏召回，**必须优先看 `random` 层**；`predicted` 层主要用于扩充罕见病害类别样本量、稳定精确率和分类混淆矩阵的估计。

**陷阱 3：ROI 先全图匹配、后按底边中点过滤的口径裂痕**。
`eval_disease.py` 判定一个框是否落在 10 m ROI 内时，只看框的**底边中点像素** $\bigl(\lfloor (x_1+x_2)/2 \rfloor,\; \lfloor y_2 - 1 \rfloor\bigr)$ 是否落在 `roi_*.png` 内（例如 `v_f01725` 的横裂框 `[415, 702, 938, 832]`，判定点为 `(676, 831)`）。更重要的是，当前代码是先在全图完成预测框与真值框的一一匹配，再分别按底边中点过滤预测和真值来统计 ROI 指标——如果一个预测框底边刚好落在线内、它匹配的真值框底边落在线外（或反之），就会出现 ROI 内 `TP` 与 `GT` 归属错位；由于此前只跑过同源自检，这个问题从未被暴露。此外，`agn`（类别无关）模式没有剔除 `road_box_d` 井盖设施，`sealed = 1`（已灌缝）标记也没有接入 `read_boxes()` 的排除逻辑。

**陷阱 4：“只做分割”在现有评估脚本里会被静默跳过**。
2026-11-27 静态审计在 `eval_disease.py` 中发现：分组汇总循环的外层条件是 `if not n_img[grp]: continue`，其中 `n_img` 统计的是**检测完成图数（`done_det == 1`）**，而分割汇总代码写在这个 `if` 块里面！也就是说，如果标注团队先按 `priority_seg80.csv` 完成了 80 张分割标注却还没勾选 `done_det = 1`，跑评估时已累计的分割统计会被直接跳过。

### 5.3 分割评估：像素 IoU、Dice、容差膨胀与连通域级召回

设预测前景像素集合为 $A$，人工真值前景像素集合为 $B$。全图（或 ROI 内）的像素级交并比（IoU）与 Dice 系数（等价于像素级 $F_1$）定义为：

$$
\operatorname{IoU}(A, B) = \frac{|A \cap B|}{|A \cup B|} = \frac{|A \cap B|}{|A| + |B| - |A \cap B|},
\qquad
\operatorname{Dice}(A, B) = \frac{2 |A \cap B|}{|A| + |B|} = \frac{2 \operatorname{IoU}}{1 + \operatorname{IoU}}.
$$

对于道路细裂缝，严格像素级 IoU 对极小的位置偏移极其苛刻。我们来做一个精确的**细裂缝手算**：
设一条长为 $L = 200\text{ px}$、宽为 $w = 4\text{ px}$ 的纵向细裂缝，模型预测的裂缝带同样长 200 px、宽 4 px，仅仅在横向整体偏了 $\Delta x = 2\text{ px}$（在 1920×1080 图里肉眼几乎重合）：

- 各自像素面积：$|A| = |B| = 200 \times 4 = 800\text{ px}$；
- 交集面积：重叠宽度为 $4 - 2 = 2\text{ px}$，故 $|A \cap B| = 200 \times 2 = 400\text{ px}$；
- 并集面积：$|A \cup B| = 800 + 800 - 400 = 1200\text{ px}$；
- 严格像素指标：

$$
\operatorname{IoU} = \frac{400}{1200} = \mathbf{33.33\%},
\qquad
\operatorname{Dice} = \frac{2 \times 400}{800 + 800} = \mathbf{50.00\%}.
$$

仅仅错开 2 个像素（甚至小于人工画笔 4–5 px 的一半），像素 IoU 就暴跌到了 1/3！如果错开 4 个像素（两条紧挨着的平行带），严格 IoU 与 Dice 直接掉到 **0%**。

为了区分“完全没检出裂缝”和“中心线偏移了一两个像素”，`eval_disease.py` 引入了**容差精度与容差召回（默认 `tol = 2 px`）**：用 $5 \times 5$ 椭圆结构元素 $K_2$ 对掩膜做形态学膨胀，记膨胀算子为 $\oplus$：

$$
P_{\text{tol}} = \frac{|A \cap (B \oplus K_2)|}{|A|},
\qquad
R_{\text{tol}} = \frac{|B \cap (A \oplus K_2)|}{|B|}.
$$

回到上面 $\Delta x = 2\text{ px}$ 的细裂缝例子：把真值带左右各膨胀 2 px 后，它完全包住了偏移 2 px 的预测带，于是 $P_{\text{tol}} = 100\%$、$R_{\text{tol}} = 100\%$；即使偏移 4 px（严格 IoU 为 0%），2 px 容差仍能给出 50% 的容差重叠。当然，由于像素对应的地面物理长度随景深变化，1920×1080 与 1280×720 图上的同样 `2 px` 并不对应相同的地面毫米容差，报告时仍须按来源分组解读。

**为什么要同时盯紧“连通域级召回（instance / component recall）”？**
`eval_disease.py` 的分割指标是全数据集像素直接累加（micro-average）。想象一张图里有一块 `20,000 px` 的大片龟裂/网裂（模型完美画中），同时还有 10 条各占 `300 px` 的细长早发裂缝（模型全部漏掉）。算全局像素召回时，分子 `20,000`、分母 `23,000`，像素召回高达 **86.96%**，看起来一片大好；但从道路养护业务看，11 处独立病害里其实漏检了 10 处，**连通域级召回只有 $1/11 = 9.09\%$**！像素级 IoU/Dice 衡量的是“画得准不准、面积对不对”，而连通域级召回衡量的是“有没有把每一条病害找出来”，两者缺一不可（注：连通域级召回属于评估协议补充建议，当前 `eval_disease.py` 尚未内置该项，后续扩展评估脚本时可直接复用 `cv2.connectedComponentsWithStats` 加入）。

## 6. 正式开标前的工程检查清单与最小课堂练习

要把 8830 从“能画框的工具”升级为“能产出论文/验收级真值的评估闭环”，建议按下面顺序推进：

1. **先冻结业务口径**：由算法侧与道路养护侧书面确认 26 个检测类和 3 个分割类的准确定义，明确已灌缝（`sealed`）是否计入病害，并把核对页里井盖设施（`facility`）的问题文案与病害拆开。
2. **修复三处已核实的代码边界**：调整 `render_seg()` 中 `removed` 与 `recls` 的执行优先级（消除删块复活）；修复 `eval_disease.py` 中“仅完成分割被检测图数门控跳过”的缺陷；统一 ROI 匹配顺序与 `eval_disease.py` / `server.py` 的分割颜色解析逻辑。
3. **完成一批真值后立即冻结评估集版本**：对完成标注的 `det_xml/`、`seg_png/`、`notes.csv` 打包记录 SHA-256。此后迭代新检测/分割模型时，必须始终面对同一份冻结真值跑 `eval_disease.py`，**绝不允许边看新模型错例边改测试集答案**。
4. **补齐核对队列的独立加权统计消费者**：读入 `q0907_answers.csv`（按 `id` 取最后一条并校验合法性）联立 `q0907_meta.csv`，输出各层精确率、Horvitz-Thompson 总体精确率、FPC 标准误、95% 置信区间以及 `unsure` 敏感性边界。

### 可以亲手验证的最小 Python 练习

复制下面这段只读脚本到本地 Python，可以亲手复现本文第 3 节的 `render_seg()` 顺序陷阱与第 4 节的 Horvitz-Thompson 三层验算：

```python
import math
import numpy as np

# 1. 验证 Horvitz-Thompson 分层加权 vs 简单平均（三层真实 N_h, n_h + 教学模拟 m_h）
strata = [
    ("0|False", 138, 30, 6),
    ("1|True",   40, 30, 24),
    ("4|True",   51, 30, 27),
]
N = sum(s[1] for s in strata)
p_naive = sum(s[3] for s in strata) / sum(s[2] for s in strata)
p_ht = sum(Nh * (mh / nh) for _, Nh, nh, mh in strata) / N
var_ht = sum(
    ((Nh / N) ** 2) * (1.0 - nh / Nh) * ((mh / nh) * (1.0 - mh / nh) / (nh - 1))
    for _, Nh, nh, mh in strata
)
se_ht = math.sqrt(var_ht)
print(f"简单平均 = {p_naive:.4%} | HT 加权 = {p_ht:.4%} | 偏差 = {(p_naive - p_ht)*100:+.2f} pp")
print(f"FPC 标准误 = {se_ht:.4%} | 95% CI = [{p_ht - 1.96*se_ht:.2%}, {p_ht + 1.96*se_ht:.2%}]")

# 2. 复现 render_seg 中 removed 先于 recls 导致的删块复活
ids = np.array([[0, 8, 8], [0, 8, 0]], dtype=np.int32)
lab0 = np.array([[0, 1, 1], [0, 1, 0]], dtype=np.uint8)
removed, recls = [8], {"8": 2}

lab_bug = lab0.copy()
lab_bug[np.isin(ids, removed)] = 0
for k, v in recls.items():
    lab_bug[ids == int(k)] = int(v)

lab_fix = lab0.copy()
for k, v in recls.items():
    lab_fix[ids == int(k)] = int(v)
lab_fix[np.isin(ids, removed)] = 0
print("当前顺序结果（块 8 复活成类 2）:\n", lab_bug)
print("修正顺序结果（块 8 彻底清除为 0）:\n", lab_fix)
```

<details>
<summary>为什么 2026-11-27 取证与本文写作期间没有点击“跑评估”？</summary>

`GET /api/eval` 并不是无副作用的只读接口：它在服务端通过 `subprocess.run` 启动 `eval_disease.py --set <评估集目录>`（[server.py 第 365–371 行](/notes/internship/code/8830-server.py.html#L365)），属于执行入口且可能在有完成样本时写入 `metrics.json/md`。而且在当前所有 250 张图 `done_det = done_seg = 0` 的情况下，默认评估不会产出有效精度报告。读取源码、状态 API 与既有自检文件，已经足以完整验证评估机制。

</details>

## 源码课：从公式回到真实文件

下面是可离线阅读的带行号代码快照。项目调用代码采集于 2026-11-09；源码注释可能包含历史判断，应结合本文 2026-11-27 实证核查与实际执行语句一起读。

| 文件 | 原路径 / 快照 | 长度 | 核心关注点 |
|---|---|---|---|
| [server.py](/notes/internship/code/8830-server.py.html) | `/home/yjl/crack/annot_tool/server.py` | 421 行 | 类别表与未确认注释、连通块编码、`render_seg()`、`save_state()`、`/api/eval` |
| [build_verify_queue.py](/notes/internship/code/8830-build_verify_queue.py.html) | `/home/yjl/crack/annot_tool/build_verify_queue.py` | 91 行 | 两维分层抽样、配对图挂载、抽样权重写入 `*_meta.csv` |

### 关键片段一：确定性四步掩膜合成 `render_seg()`

先复制冻结预测 `lab0`，按 `removed` 置背景，再按 `recls` 改类别，最后用 `LINE_8` 栅格化人工折线并通过 `PAL` 查表写出 BGR PNG。注意第 163–167 行顺序与前端显示优先级的差异。

原文件定位：[server.py 第 157 行](/notes/internship/code/8830-server.py.html#L157)。以下为真实节选，依赖所在文件上下文，不是独立可运行程序。

```python
def render_seg(name, seg):
    c = comps(name)
    if c is None:
        return False
    lab0, ids, _ = c
    lab = lab0.copy()
    removed = [int(v) for v in seg.get('removed', [])]
    if removed:
        lab[np.isin(ids, removed)] = 0
    for k, v in (seg.get('recls') or {}).items():
        lab[ids == int(k)] = int(v)
    for ln in seg.get('lines', []):
        pts = np.round(np.array(ln['pts'], float)).astype(np.int32).reshape(-1, 1, 2)
        if len(pts) >= 2:
            cv2.polylines(lab, [pts], False, int(ln['cls']), thickness=max(1, int(ln.get('w', 4))), lineType=cv2.LINE_8)
    pal = np.array([PAL[k] for k in range(4)], np.uint8)
    cv2.imwrite(S('seg_png', name + '.png'), pal[lab])
    return True
```

### 关键片段二：16 位连通块 ID 编码为无损 PNG（`/segmap/`）

利用 OpenCV BGR 与浏览器 RGB 的通道逆序，把连通块编号拆成低 8 位（R）和高 8 位（G），把类别号放入 B 通道，实现零损点选交互。

原文件定位：[server.py 第 346 行](/notes/internship/code/8830-server.py.html#L346)。以下为真实节选：

```python
            m = re.match(r'^/segmap/([^/]+)\.png$', p)
            if m:
                self._item(m.group(1))
                c = comps(m.group(1))
                if c is None:
                    return self._send(404, dict(error='没有预测分割'))
                lab, ids, _ = c
                arr = np.zeros(lab.shape + (3,), np.uint8)
                arr[..., 2] = ids & 255
                arr[..., 1] = (ids >> 8) & 255
                arr[..., 0] = lab
                return self._send(200, cv2.imencode('.png', arr)[1].tobytes(), 'image/png')
```

### 关键片段三：两维分层抽样与还原权重记录 `sample()`

按“设施 vs 6 档分数”与“跨趟同组复现 `c_grp`”构造层键，每层定额不放回抽样并把总体数 `len(L)` 与抽样数 `n` 记入元数据，为 Horvitz-Thompson 无偏估计留下必需分母。

原文件定位：[build_verify_queue.py 第 41 行](/notes/internship/code/8830-build_verify_queue.py.html#L41)。以下为真实节选：

```python
def sample(rows, n_dis, n_fac):
    strata = {}
    for r in rows:
        key = ('fac', r['c_grp']) if r['kind'] == 'facility' else (sbin(float(r['score'])), r['c_grp'])
        strata.setdefault(key, []).append(r)
    out = []
    for key, L in sorted(strata.items(), key=lambda x: str(x[0])):
        n = min(len(L), n_fac if key[0] == 'fac' else n_dis)
        for r in random.sample(L, n):
            r['_stratum'], r['_npop'], r['_nsamp'] = '%s|%s' % key, len(L), n
            out.append(r)
    random.shuffle(out)
    return out
```

[返回专栏总览](/notes/internship-00-overview/) · [下载可编辑图解](/notes/internship/editable-diagrams.zip)

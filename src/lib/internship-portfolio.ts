/**
 * 实习专栏（道路场景与无人机三维重建）统一作品集与结构索引。
 *
 * 展示优先级（用户指定）：
 *   最高优先级（核心主推）：8826 → 8827 → 8091
 *   其余已发布实机 Demo：  8824 → 8832
 *
 * 维护原则：
 * 1. 所有已发布实机 Demo 视频与交互展示页的端口集中在此登记；
 * 2. 实习专栏页（/series/internship/）自动按本优先级置顶展示，其余端口按序号升序平铺；
 * 3. 全部成果总览页（/showcase/）直接读取本清单渲染可播放视频画廊与分类筛选。
 */

export type PortfolioTrack = 'road' | 'uav' | 'assets' | 'rendering';
export type DemoTier = 'flagship' | 'featured';

export interface DemoProject {
  /** 展示优先级序号（1 最高） */
  rank: number;
  /** 层级：flagship 为最高优先级核心主推（8826 / 8827 / 8091），featured 为其他实机作品（8824 / 8832） */
  tier: DemoTier;
  /** 中文层级角标 */
  tierLabel: string;
  /** 端口号 */
  port: string;
  /** 对应实习专栏笔记 id（src/content/notes/<noteId>/） */
  noteId: string;
  /** 所属技术方向 */
  track: PortfolioTrack;
  /** 中文方向标签 */
  trackLabel: string;
  /** 主题配色便签 */
  color: 'sand' | 'moss' | 'sky' | 'clay' | 'plum' | 'lilac';
  /** 交互展示页站内路径（不含 base） */
  demoHref: string;
  /** 深度技术报告站内路径（不含 base） */
  reportHref: string;
  /** 主实机演示视频路径（不含 base） */
  video: string;
  /** 封面图路径（不含 base） */
  poster: string;
  /** 视频时长与规格标签 */
  duration: string;
  /** 项目展示标题 */
  title: string;
  /** 短标题（用于卡片墙预览与紧凑列表） */
  shortTitle: string;
  /** 一句话核心价值 */
  summary: string;
  /** 4 个核心实测指标 */
  metrics: { val: string; label: string }[];
  /** 核心关键词标签 */
  stack: string[];
}

export const PORTFOLIO_TRACKS: { id: 'all' | PortfolioTrack; label: string }[] = [
  { id: 'all', label: '全部实机成果' },
  { id: 'road', label: '车载道路三维重建' },
  { id: 'uav', label: '无人机航测重建' },
  { id: 'assets', label: '交安资产三维盘点' },
  { id: 'rendering', label: '浏览器 GPU 渲染引擎' },
];

export const FEATURED_DEMOS: DemoProject[] = [
  {
    rank: 1,
    tier: 'flagship',
    tierLabel: '核心主推 · #01',
    port: '8826',
    noteId: 'internship-8826',
    track: 'road',
    trackLabel: '车载道路三维重建',
    color: 'clay',
    demoHref: '/road-8826-demo/',
    reportHref: '/internship-8826/',
    video: '/internship/demo-8826/hero-demo.mp4',
    poster: '/internship/demo-8826/hero-poster.webp',
    duration: '64 s · 1080p',
    title: '车载单目道路三维重建与病害建图主线（点云 + 正射 + 3DGS）',
    shortTitle: '8826 · 车载单目道路三维重建与病害建图',
    summary:
      '全栈打通坏帧同步、两视 MAGSAC 2D 位姿图、2 cm 正射底图、t04_cloud 标定射线重投点云、手写舒尔补 6-DoF BA、自研 WebGL2 3DGS 与跨天病害 HMM 配准。',
    metrics: [
      { val: '7,992.6 m', label: '有效建图走廊' },
      { val: '45.70M pts', label: '标定射线细点 · 11 B' },
      { val: '16.17M gs', label: '51 块 3DGS · 28 B' },
      { val: '2.0 cm', label: '跨天病害横向自洽' },
    ],
    stack: ['Huber-LM PGO', '标定射线重投', '舒尔补 6-DoF BA', 'WebGL2 3DGS', '2D Viterbi HMM'],
  },
  {
    rank: 2,
    tier: 'flagship',
    tierLabel: '核心主推 · #02',
    port: '8827',
    noteId: 'internship-8827',
    track: 'road',
    trackLabel: '车载道路三维重建',
    color: 'sky',
    demoHref: '/showcase/8827/',
    reportHref: '/internship-8827/',
    video: '/internship/8827-showcase/demo-hero.mp4',
    poster: '/internship/8827-showcase/demo-poster.jpg',
    duration: '实机合集 · 4K/1080p',
    title: '城市单前摄 4K 深度网格街景漫游与 1080p 三阶球谐 3DGS',
    shortTitle: '8827 · 单前摄 4K 深度网格街景与 SH3 3DGS',
    summary:
      '两轮 SLERP + DIS 光流位姿闭环将跳变从 33.6 压至 1.8 px；落地 2,777 万 SH3 压缩 PLY 并证伪单前视清晰度上限，演进至 Mapillary 式 4K Depth-Mesh 实景街景与 LaMa 去车。',
    metrics: [
      { val: '5,242 节点', label: '4K Depth-Mesh 街景' },
      { val: '33.6→1.8 px', label: '两轮位姿闭环精化' },
      { val: '2,777 万', label: '35 块 1080p SH3 高斯' },
      { val: '18,044', label: 'SAM 3 三维道路资产' },
    ],
    stack: ['DA3 滑窗深度', 'DIS 光流闭环', 'gsplat MCMC', '4K RRDBNet', 'fwidth 网格裁剪'],
  },
  {
    rank: 3,
    tier: 'flagship',
    tierLabel: '核心主推 · #03',
    port: '8091',
    noteId: 'internship-8091',
    track: 'uav',
    trackLabel: '无人机航测重建',
    color: 'moss',
    demoHref: '/showcase/8091/',
    reportHref: '/internship-8091/',
    video: '/internship/8091/demo_8091.mp4',
    poster: '/internship/8091/demo_poster.jpg',
    duration: '78 s · 1080p',
    title: '无人机航测三维重建、3.2 ms 点图联动与跨天反飞视觉定位',
    shortTitle: '8091 · 无人机航测三维重建与跨天重定位',
    summary:
      '重构高坑水库等 16 测区 OpenMVS 2.4 稠密泊松网格，近黑退化由 81.83% 压降至 1.24%；实现 WebGL2 GPU BVH 点图联动、177.4° 跨天反飞 0.998 px 重定位与 4×GPU 防碰撞调度。',
    metrics: [
      { val: '81.8%→1.24%', label: '同源重建近黑面积' },
      { val: '3.2 ms', label: '三维点图联动查图' },
      { val: '0.998 px', label: '跨天反飞 177.4° 误差' },
      { val: '16 测区', label: '5 cm DOM · 10 cm DSM' },
    ],
    stack: ['CUDA OpenMVS', 'WebGL2 GPU BVH', 'Brown 牛顿逆解', '跨天重定位', 'MapLibre-GL'],
  },
  {
    rank: 4,
    tier: 'featured',
    tierLabel: '实机 Demo · #04',
    port: '8824',
    noteId: 'internship-8824',
    track: 'assets',
    trackLabel: '交安资产三维盘点',
    color: 'sand',
    demoHref: '/demo/8824-tsr-map/',
    reportHref: '/internship-8824/',
    video: '/internship/8824-tsr-guide/demo_8824_tsr_map.mp4',
    poster: '/internship/8824-tsr-guide/08_map2d_overview_satellite.png',
    duration: '54 s · 卫星工作台',
    title: '单目前视道路资产盘点与 TSR 二维卫星地图工作台',
    shortTitle: '8824 · 单目道路资产三维盘点与卫星地图',
    summary:
      '31 窗 Sim(3) 位姿图把单目尺度漂移从 749× 压回 4.66%，结合自研 PyTorch 平面扫描 MVS 与双几何交叉定位把入库复核率从 51% 降至 12%，按需下发 25 m 局部三维点云。',
    metrics: [
      { val: '749×→4.66%', label: '单目尺度漂移压缩' },
      { val: '51%→12%', label: '入库需复核率下降' },
      { val: '89 资产档案', label: '一物一档 840 帧追溯' },
      { val: '25 m / 200k', label: '按需局部三维点云' },
    ],
    stack: ['Sim(3) 位姿图', 'PyTorch 平面扫描 MVS', 'Huber IRLS 三角化', '按需点云裁剪', '一物一档核验'],
  },
  {
    rank: 5,
    tier: 'featured',
    tierLabel: '实机 Demo · #05',
    port: '8832',
    noteId: 'internship-8832',
    track: 'rendering',
    trackLabel: '浏览器 GPU 渲染引擎',
    color: 'plum',
    demoHref: '/demo/8832-gaussian-lab/',
    reportHref: '/internship-8832/',
    video: '/internship/8832-gaussian-lab/demo_8832_gaussian_lab.mp4',
    poster: '/internship/8832-gaussian-lab/live_05_radix_raygs.png',
    duration: '57 s · WebGPU',
    title: 'Gaussian Lab：浏览器端 3DGS 四模式渲染与 FP16 精度断崖实验',
    shortTitle: '8832 · WebGPU 3DGS 四模式渲染实验室',
    summary:
      '双同源 iframe 隔离 Three.js r180/r186，在同一 58.22 MB 压缩 PLY 与离轴投影下实测 Spark (f16/f32) 与 WebGPU Radix (EWA/RayGS)，锁定千米坐标 2.00 m ULP 量化断崖。',
    metrics: [
      { val: '2.00 m→0.24 mm', label: 'f16→f32 精度 8,192×' },
      { val: '950,059', label: '同字节 SH3 受控对照' },
      { val: '33.4→16.8 ms', label: 'WebGPU P95 帧间隔' },
      { val: '60 FPS', label: 'RayGS 精确光线求交' },
    ],
    stack: ['WebGPU Compute', '32-bit Radix Sort', 'RayGS 光线求交', 'IEEE-754 ULP 审计', '离轴投影矩阵'],
  },
];

/** 最高优先级核心主推作品（8826 / 8827 / 8091） */
export const FLAGSHIP_DEMOS = FEATURED_DEMOS.filter((d) => d.tier === 'flagship');

/** 其余实机作品（8824 / 8832） */
export const SECONDARY_DEMOS = FEATURED_DEMOS.filter((d) => d.tier === 'featured');

/** 置顶 Demo 对应的笔记 id 集合（按展示顺序） */
export const FEATURED_NOTE_IDS = FEATURED_DEMOS.map((d) => d.noteId);
export const DEMO_BY_NOTE_ID = new Map(FEATURED_DEMOS.map((d) => [d.noteId, d]));

/** 基础导读与全局设计篇（在实习专栏中归入“基础与架构”区） */
export const FOUNDATION_NOTE_IDS = new Set([
  'internship-00-overview',
  'internship-01-geometry',
  'internship-models',
  'internship-design',
]);

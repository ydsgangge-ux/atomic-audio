/**
 * config.ts — 全局可调参数 + 画质分档
 *
 * 改这里就能调整地形密度 / 历史深度 / 灵敏度基线 / 后处理强度，
 * 不用去翻渲染逻辑。
 *
 * 画质分档（类似游戏低/中/高/极致）：
 *   low      — 1080p / 144 网格 / 关后处理 / 像素比 0.75（核显也能跑）
 *   medium   — 1080p / 200 网格 / bloom 弱 / 像素比 1.0
 *   high     — 原生   / 288 网格 / bloom 中 / 像素比 1.0（默认）
 *   ultra    — 原生   / 360 网格 / bloom 精致(阈值高、半径紧) + 色差 / 像素比 1.5（压榨显卡）
 *   insane   — 5K渲染 / 600 网格 / bloom 精致 + 色差 + 暗角 / 像素比 2.5（压榨极限）
 * 注意：发烧档不靠堆 bloom 强度（会发白糊掉），而是提高阈值+收紧半径，只让真正高光元素发光，保留质感与细节
 * 后处理新增三组字段：msaa（走 composer 后必须靠它抗锯齿）、bloomStreak（变形宽银幕横向光条）、
 * gradeContrast / gradeSaturation / gradeLift（显示空间调色，恢复色彩与黑位层次）
 */

export type QualityLevel = 'low' | 'medium' | 'high' | 'ultra' | 'insane';

export interface QualityPreset {
  /** 像素比（渲染分辨率倍率） */
  pixelRatio: number;
  /** 网格边长（GRID_SIZE） */
  gridSize: number;
  /** 柱间距 */
  spacing: number;
  /** 柱宽 */
  barW: number;
  /** 是否启用后处理 */
  postFX: boolean;
  /** Bloom 强度 */
  bloomStrength: number;
  /** Bloom 半径 */
  bloomRadius: number;
  /** Bloom 阈值（越高越不易爆白） */
  bloomThreshold: number;
  /** 色差开关 */
  chromaticAberration: boolean;
  /** 胶片颗粒强度（0 = 关闭，杜绝噪点） */
  grain: number;
  /** FFT 大小（越大频谱越细，越吃性能） */
  fftSize: number;
  /** SSAO 环境光遮蔽（仅发烧档启用，模拟柱子间阴影互遮，增加体积感） */
  ssao: boolean;
  /** 暗角强度（0=关，1=最暗） */
  vignette: number;
  /** 后处理 MSAA 采样数（0=关；走 composer 后必须靠它抗锯齿，4/8 为采样数） */
  msaa: number;
  /** 变形宽银幕横向光条强度（0=关，越大高光越有横向拉伸光晕） */
  bloomStreak: number;
  /** 调色：对比度（1=不变） */
  gradeContrast: number;
  /** 调色：饱和度（1=不变） */
  gradeSaturation: number;
  /** 调色：暗部提亮（0=死黑，0.02~0.03 为电影感黑位） */
  gradeLift: number;
}

export const QUALITY_PRESETS: Record<QualityLevel, QualityPreset> = {
  low: {
    pixelRatio: 0.75,
    gridSize: 144,
    spacing: 0.42,
    barW: 0.32,
    postFX: false,
    bloomStrength: 0,
    bloomRadius: 0,
    bloomThreshold: 0.8,
    chromaticAberration: false,
    grain: 0,
    fftSize: 1024,
    ssao: false,
    vignette: 0.3,
    msaa: 0,
    bloomStreak: 0,
    gradeContrast: 1.0,
    gradeSaturation: 1.0,
    gradeLift: 0.0,
  },
  medium: {
    pixelRatio: 1.0,
    gridSize: 200,
    spacing: 0.55,
    barW: 0.45,
    postFX: true,
    bloomStrength: 0.5,
    bloomRadius: 0.4,
    bloomThreshold: 0.65,
    chromaticAberration: false,
    grain: 0,
    fftSize: 2048,
    ssao: false,
    vignette: 0.35,
    msaa: 4,
    bloomStreak: 0.25,
    gradeContrast: 1.06,
    gradeSaturation: 1.08,
    gradeLift: 0.018,
  },
  high: {
    pixelRatio: 1.0,
    gridSize: 288,
    spacing: 0.38,
    barW: 0.28,
    postFX: true,
    bloomStrength: 0.7,
    bloomRadius: 0.5,
    bloomThreshold: 0.55,
    chromaticAberration: false,
    grain: 0,
    fftSize: 2048,
    ssao: false,
    vignette: 0.4,
    msaa: 4,
    bloomStreak: 0.35,
    gradeContrast: 1.1,
    gradeSaturation: 1.14,
    gradeLift: 0.018,
  },
  ultra: {
    pixelRatio: 1.5,
    gridSize: 360,
    spacing: 0.30,
    barW: 0.22,
    postFX: true,
    bloomStrength: 0.85,
    bloomRadius: 0.45,
    bloomThreshold: 0.62,
    chromaticAberration: true,
    grain: 0,
    fftSize: 4096,
    ssao: false,
    vignette: 0.45,
    msaa: 8,
    bloomStreak: 0.45,
    gradeContrast: 1.13,
    gradeSaturation: 1.18,
    gradeLift: 0.016,
  },
  insane: {
    pixelRatio: 2.5,
    gridSize: 600,
    spacing: 0.18,
    barW: 0.13,
    postFX: true,
    bloomStrength: 0.95,
    bloomRadius: 0.5,
    bloomThreshold: 0.68,
    chromaticAberration: true,
    grain: 0,
    fftSize: 8192,
    ssao: false,
    vignette: 0.5,
    msaa: 4,
    bloomStreak: 0.5,
    gradeContrast: 1.15,
    gradeSaturation: 1.2,
    gradeLift: 0.015,
  },
};

/** 当前画质档位（运行时可切换，但需重建几何） */
const QUALITY_KEY = 'atomic-audio-quality';
/** 用户手动选过画质后置 1，自动降档就不再干预 */
const QUALITY_MANUAL_KEY = 'atomic-audio-quality-manual';

/**
 * 首次启动时按硬件挑一个能跑的档位（别人电脑开箱即用的关键）：
 * - 软件渲染 / 远程桌面 → 低
 * - 核显 → 高分辨率或核心少时低档，否则中档
 * - 独显 / Apple 自研 → 高
 */
function detectInitialQuality(): QualityLevel {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') as WebGL2RenderingContext | null;
    let gpu = '';
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      if (ext) gpu = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '').toLowerCase();
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    const dpr = window.devicePixelRatio || 1;
    const pixels = window.innerWidth * window.innerHeight * dpr * dpr;
    const cores = navigator.hardwareConcurrency || 4;
    if (/swiftshader|llvmpipe|basic render|software/.test(gpu)) return 'low';
    if (/intel|uhd|hd graphics|iris|vega|radeon graphics|mali|adreno/.test(gpu)) {
      return pixels > 3_500_000 || cores <= 4 ? 'low' : 'medium';
    }
    if (/nvidia|rtx|gtx|geforce|radeon rx|apple m/.test(gpu)) return 'high';
    // 探测不到（隐私/驱动限制）：保守给中档，帧率太低时还会自动再降
    return cores <= 4 ? 'low' : 'medium';
  } catch (_) {
    return 'medium';
  }
}

function loadQuality(): QualityLevel {
  try {
    const saved = localStorage.getItem(QUALITY_KEY) as QualityLevel | null;
    if (saved && QUALITY_PRESETS[saved]) return saved;
  } catch (_) {}
  const auto = detectInitialQuality();
  try { localStorage.setItem(QUALITY_KEY, auto); } catch (_) {}
  return auto;
}
let currentQuality: QualityLevel = loadQuality();
export function getQuality(): QualityLevel { return currentQuality; }
export function setQualityLevel(q: QualityLevel, manual = false): void {
  currentQuality = q;
  try {
    localStorage.setItem(QUALITY_KEY, q);
    if (manual) localStorage.setItem(QUALITY_MANUAL_KEY, '1');
  } catch (_) {}
}
export function isQualityManual(): boolean {
  try { return localStorage.getItem(QUALITY_MANUAL_KEY) === '1'; } catch (_) { return false; }
}
/** 自动降档：返回下一档（已是最低返回 null） */
export function nextLowerQuality(q: QualityLevel): QualityLevel | null {
  const order: QualityLevel[] = ['low', 'medium', 'high', 'ultra', 'insane'];
  const i = order.indexOf(q);
  return i > 0 ? order[i - 1] : null;
}
export function currentPreset(): QualityPreset { return QUALITY_PRESETS[currentQuality]; }

/**
 * 可视化模式的画质适配参数（用于黑洞/土星/烟雾/四维等新模式）
 * 根据当前画质档位返回几何细分度、粒子数倍率等
 */
export interface VizQualityAdapt {
  /** 球体/环面的细分段数倍率（0.5~1.0） */
  segmentsMul: number;
  /** 粒子最大数量倍率（0.25~1.0） */
  particlesMul: number;
  /** 是否启用后处理 Bloom（低档关闭以省性能） */
  bloom: boolean;
  /** 像素比 */
  pixelRatio: number;
}

const VIZ_QUALITY_ADAPT: Record<QualityLevel, VizQualityAdapt> = {
  low:     { segmentsMul: 0.4, particlesMul: 0.25, bloom: false, pixelRatio: 0.75 },
  medium:  { segmentsMul: 0.6, particlesMul: 0.5,  bloom: true,  pixelRatio: 1.0 },
  high:    { segmentsMul: 0.8, particlesMul: 0.75, bloom: true,  pixelRatio: 1.0 },
  ultra:   { segmentsMul: 1.0, particlesMul: 1.0,  bloom: true,  pixelRatio: 1.5 },
  insane:  { segmentsMul: 1.0, particlesMul: 1.0,  bloom: true,  pixelRatio: 2.0 },
};

export function currentVizQualityAdapt(): VizQualityAdapt {
  return VIZ_QUALITY_ADAPT[currentQuality];
}

/** 频率分段数（地形宽度方向） */
export const COLS = 128;
/** 时间深度（地形长度方向 = 历史帧数） */
export const ROWS = 100;

/**
 * 可视化模式（运行时可切换，需重建场景）
 *   pillars    — 柱状阵列（默认，当前主方案）
 *   sphere     — 呼吸球（高频细分球体，顶点随音频起伏）
 *   ring       — 扬声器振膜（低音单元随音乐运动：锥面活塞 + 悬边 + 盆架）
 *   particles  — 粒子云（GPU 粒子，音频驱动运动）
 *   bars       — 经典频谱柱（Winamp 风格：镜像柱 + 峰值帽）
 *   radial     — 圆形频谱（太阳辐条 + 中心圆环底座）
 *   lissajous  — 李萨如曲线（经典示波器 XY 图形）
 */
export type VizMode = 'pillars' | 'sphere' | 'ring' | 'particles' | 'blackhole' | 'saturn' | 'smoke' | 'tesseract' | 'tron' | 'fireworks' | 'brick' | 'armillary' | 'stage' | 'underwater' | 'flag' | 'kaleidoscope' | 'bars' | 'radial' | 'lissajous';
const VIZ_KEY = 'atomic-audio-viz';
const VALID_VIZ: VizMode[] = ['pillars', 'sphere', 'ring', 'particles', 'blackhole', 'saturn', 'smoke', 'tesseract', 'tron', 'fireworks', 'brick', 'armillary', 'stage', 'underwater', 'flag', 'kaleidoscope', 'bars', 'radial', 'lissajous'];
function loadViz(): VizMode {
  try {
    const saved = localStorage.getItem(VIZ_KEY) as VizMode | null;
    if (saved && VALID_VIZ.includes(saved)) return saved;
  } catch (_) {}
  return 'pillars';
}
let currentViz: VizMode = loadViz();
export function getVizMode(): VizMode { return currentViz; }
export function setVizMode(m: VizMode): void {
  currentViz = m;
  try { localStorage.setItem(VIZ_KEY, m); } catch (_) {}
}
/** 每个格子的间距（默认值，实际用 currentPreset().spacing） */
export const SPACING = 0.28;
/** 每根柱子的宽 / 厚度（默认值，实际用 currentPreset().barW） */
export const BAR_W = 0.27;
/** 振幅满值对应的最大高度 */
export const MAX_HEIGHT = 10;
/** 每隔多久写入一帧历史（地形向后流动的速度，毫秒） */
export const HISTORY_INTERVAL_MS = 38;
/** FFT 大小（默认值，实际用 currentPreset().fftSize） */
export const FFT_SIZE = 2048;
/** 高度平滑插值系数（0-1，越大越跟手） */
export const LERP = 0.25;
/** 地形总深度（沿 -Z 方向延伸的距离） */
export const DEPTH = ROWS * SPACING;

/** 是否启用 IMAX 级后处理（默认值，实际由画质档位决定） */
export const POSTFX_ENABLED = true;
/** Bloom 光晕强度（默认值，实际用 currentPreset().bloomStrength） */
export const BLOOM_STRENGTH = 0.7;
/** Bloom 光晕半径（默认值，实际用 currentPreset().bloomRadius） */
export const BLOOM_RADIUS = 0.5;
/** Bloom 阈值亮度（默认值，实际用 currentPreset().bloomThreshold） */
export const BLOOM_THRESHOLD = 0.5;

/** 用户是否开启了"减少动态效果"系统设置 */
export const reduceMotion =
  typeof window !== 'undefined' &&
  window.matchMedia &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * themes.ts — 双调色板主题系统（对标原版 sonic-topography）
 *
 * 核心升级：每个主题有 cool/warm 两套调色板
 *   - cool 调色板：低能量 / 高亮度时显示
 *   - warm 调色板：高能量 / 高暖度时显示
 *   - 两者按频谱 warmth/brightness 动态混合
 *
 * 同时保留原子吐息配色（蓝白 MonsterVerse）和音域回响配色（青白水波）。
 */
import * as THREE from 'three';

export interface Theme {
  id: string;
  name: string;
  /** 背景基色 1（最深） */
  uBaseColor1: THREE.Color;
  /** 背景基色 2（稍亮） */
  uBaseColor2: THREE.Color;
  /** 雾色 */
  uFogColor: THREE.Color;
  /** 冷调核心色（柱顶发光主色） */
  uCoolCore: THREE.Color;
  /** 冷调边缘色 */
  uCoolEdge: THREE.Color;
  /** 暖调核心色 */
  uWarmCore: THREE.Color;
  /** 暖调边缘色 */
  uWarmEdge: THREE.Color;
  /** 涟漪色（所有涟漪共用：鼓点 + 高频 + 水滴） */
  uRippleColor: THREE.Color;
  /** @deprecated 已合并到 uRippleColor，保留字段以兼容旧主题 */
  uRippleColor2: THREE.Color;
  /** 整体发光强度 0-2 */
  uGlowIntensity: number;
  /** 音域回响水波纹强度 0-1（echo 主题为 1.0，其他为 0） */
  uEchoBoost: number;
  /** 自动旋转速度 */
  uRotationSpeed: number;
}

/** 霓虹紫（截图同款风格） */
const neon: Theme = {
  id: 'neon',
  name: '霓虹紫',
  uBaseColor1: new THREE.Color(0.01, 0.005, 0.02),
  uBaseColor2: new THREE.Color(0.04, 0.01, 0.06),
  uFogColor: new THREE.Color(0.01, 0.005, 0.02),
  uCoolCore: new THREE.Color(1.0, 0.1, 0.6),   // 热粉
  uCoolEdge: new THREE.Color(0.6, 0.1, 1.0),   // 深紫
  uWarmCore: new THREE.Color(0.1, 1.0, 0.8),   // 薄荷青
  uWarmEdge: new THREE.Color(0.1, 0.4, 1.0),   // 皇家蓝
  uRippleColor: new THREE.Color(1.0, 1.0, 1.0),
  uRippleColor2: new THREE.Color(1.0, 0.4, 0.9),   // 粉色水滴
  uGlowIntensity: 1.5,
  uEchoBoost: 0.0,
  uRotationSpeed: 0.5,
};

/** 深夜（原版默认） */
const nocturnal: Theme = {
  id: 'nocturnal',
  name: '深夜',
  uBaseColor1: new THREE.Color(0.01, 0.02, 0.04),
  uBaseColor2: new THREE.Color(0.03, 0.05, 0.09),
  uFogColor: new THREE.Color(0.01, 0.02, 0.04),
  uCoolCore: new THREE.Color(0.0, 0.3, 1.0),   // 蓝
  uCoolEdge: new THREE.Color(0.6, 0.2, 1.0),   // 紫
  uWarmCore: new THREE.Color(1.0, 0.2, 0.1),   // 红
  uWarmEdge: new THREE.Color(1.0, 0.6, 0.0),   // 橙
  uRippleColor: new THREE.Color(0.2, 0.9, 1.0),
  uRippleColor2: new THREE.Color(0.5, 1.0, 0.9),   // 青绿水滴
  uGlowIntensity: 1.0,
  uEchoBoost: 0.0,
  uRotationSpeed: 0.5,
};

/** 音域回响（青白水波，用户指定） */
const echo: Theme = {
  id: 'echo',
  name: '音域回响',
  uBaseColor1: new THREE.Color(0.005, 0.015, 0.025),
  uBaseColor2: new THREE.Color(0.01, 0.04, 0.06),
  uFogColor: new THREE.Color(0.005, 0.015, 0.025),
  uCoolCore: new THREE.Color(0.3, 0.75, 0.85),  // 青白（降低亮度避免爆白）
  uCoolEdge: new THREE.Color(0.08, 0.4, 0.65),  // 深青
  uWarmCore: new THREE.Color(0.55, 0.85, 0.9),  // 浅青白（不再纯白）
  uWarmEdge: new THREE.Color(0.2, 0.55, 0.75),  // 中青
  uRippleColor: new THREE.Color(0.6, 0.95, 1.0),
  uRippleColor2: new THREE.Color(0.3, 0.9, 1.0),   // 亮青水滴（不再纯白）
  uGlowIntensity: 0.85,   // 降低（原 1.3 太亮）
  uEchoBoost: 1.0,
  uRotationSpeed: 0.3,
};

/** 余烬（橙红暖色） */
const ember: Theme = {
  id: 'ember',
  name: '余烬',
  uBaseColor1: new THREE.Color(0.04, 0.01, 0.005),
  uBaseColor2: new THREE.Color(0.09, 0.03, 0.01),
  uFogColor: new THREE.Color(0.04, 0.01, 0.005),
  uCoolCore: new THREE.Color(1.0, 0.6, 0.2),   // 橙
  uCoolEdge: new THREE.Color(0.8, 0.3, 0.1),   // 深橙
  uWarmCore: new THREE.Color(1.0, 0.9, 0.5),   // 黄
  uWarmEdge: new THREE.Color(1.0, 0.4, 0.0),   // 亮橙
  uRippleColor: new THREE.Color(1.0, 0.8, 0.4),
  uRippleColor2: new THREE.Color(1.0, 0.5, 0.2),   // 亮橙水滴
  uGlowIntensity: 1.2,
  uEchoBoost: 0.0,
  uRotationSpeed: 0.4,
};

/** 极地（冷蓝白） */
const arctic: Theme = {
  id: 'arctic',
  name: '极地',
  uBaseColor1: new THREE.Color(0.01, 0.025, 0.04),
  uBaseColor2: new THREE.Color(0.03, 0.06, 0.09),
  uFogColor: new THREE.Color(0.01, 0.025, 0.04),
  uCoolCore: new THREE.Color(0.7, 0.95, 1.0),  // 冰白
  uCoolEdge: new THREE.Color(0.3, 0.6, 0.9),   // 冰蓝
  uWarmCore: new THREE.Color(0.9, 0.98, 1.0),  // 纯白
  uWarmEdge: new THREE.Color(0.5, 0.8, 1.0),   // 浅蓝
  uRippleColor: new THREE.Color(0.85, 0.95, 1.0),
  uRippleColor2: new THREE.Color(0.6, 0.85, 1.0),   // 冰蓝水滴
  uGlowIntensity: 1.1,
  uEchoBoost: 0.0,
  uRotationSpeed: 0.4,
};

/** 青翠（绿） */
const verdant: Theme = {
  id: 'verdant',
  name: '青翠',
  uBaseColor1: new THREE.Color(0.005, 0.02, 0.01),
  uBaseColor2: new THREE.Color(0.01, 0.05, 0.02),
  uFogColor: new THREE.Color(0.005, 0.02, 0.01),
  uCoolCore: new THREE.Color(0.1, 1.0, 0.5),   // 翠绿
  uCoolEdge: new THREE.Color(0.05, 0.5, 0.3),  // 深绿
  uWarmCore: new THREE.Color(0.8, 1.0, 0.1),   // 黄绿
  uWarmEdge: new THREE.Color(0.9, 0.5, 0.1),   // 橙
  uRippleColor: new THREE.Color(0.6, 1.0, 0.3),
  uRippleColor2: new THREE.Color(0.9, 1.0, 0.4),   // 黄绿水滴
  uGlowIntensity: 1.3,
  uEchoBoost: 0.0,
  uRotationSpeed: 0.5,
};

export const BUILTIN_THEMES: Record<string, Theme> = {
  neon,
  nocturnal,
  echo,
  ember,
  arctic,
  verdant,
};

let currentThemeId = 'echo';
let cachedTheme: Theme = echo;

export function currentTheme(): Theme {
  return cachedTheme;
}

export function setThemeById(id: string): void {
  const t = BUILTIN_THEMES[id];
  if (!t) return;
  currentThemeId = id;
  cachedTheme = t;
}

export function getThemeId(): string {
  return currentThemeId;
}

export function listThemes(): Theme[] {
  return Object.values(BUILTIN_THEMES);
}

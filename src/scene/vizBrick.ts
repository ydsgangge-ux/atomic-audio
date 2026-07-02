/**
 * vizBrick.ts — Brick Game（俄罗斯方块机）LED 点阵风格
 * 音频反应：全屏小方块随机闪烁，跟随音频节奏
 *
 * 使用 Canvas 2D 绘制 + MeshBasicMaterial 纹理，避免 ShaderMaterial 被
 * ACES 色调映射 + Bloom 后处理管线压成黑色。
 */
import * as THREE from 'three';
import { scene, camera, dynamicsState } from './sceneSetup.js';
import { currentTheme } from './themes.js';

export interface BrickParams {
  speed: number;
  glow: number;
  scale: number;
}

export const VIZ_BRICK_PARAMS: BrickParams = {
  speed: 1.0,
  glow: 1.0,
  scale: 1.0,
};

// ── 网格常量 ──
const COLS = 14;
const ROWS = 22;

// ── Canvas 纹理分辨率 ──
const CELL = 16;
const TEX_W = COLS * CELL;
const TEX_H = ROWS * CELL;

// ── 场景节点 ──
let hudGroup: THREE.Group | null = null;
let gridMesh: THREE.Mesh | null = null;
let canvas: HTMLCanvasElement | null = null;
let ctx: CanvasRenderingContext2D | null = null;
let texture: THREE.CanvasTexture | null = null;

// ── 每个格子的闪烁状态 ─
// gridState[row][col] = 当前亮度 0~1
let gridState: number[][] = [];

// ── 音频状态 ──
let prevBass = 0;
let prevHighMid = 0;
let prevMid = 0;
let beatClock = 0;
let frameCount = 0;

// ── 动态颜色（从主题读取，避免颜色成摆设）──
let R_BG = 30, G_BG = 42, B_BG = 25;
let R_OFF = 45, G_OFF = 62, B_OFF = 35;
let R_ON = 120, G_ON = 220, B_ON = 100;
let R_HIT = 180, G_HIT = 255, B_HIT = 150;

/** 从当前主题计算 LED 颜色 */
function updateColorsFromTheme() {
  const theme = currentTheme();
  // 背景色：主题基色 * 0.2（暗）
  const bg = theme.uBaseColor1;
  R_BG = Math.round(bg.r * 80 + 15);
  G_BG = Math.round(bg.g * 80 + 15);
  B_BG = Math.round(bg.b * 80 + 15);

  // 关闭像素：主题冷边缘色 * 0.4
  const off = theme.uCoolEdge;
  R_OFF = Math.round(off.r * 120 + 30);
  G_OFF = Math.round(off.g * 120 + 30);
  B_OFF = Math.round(off.b * 120 + 30);

  // 点亮像素：主题冷核心色 * 0.85（亮度高）
  const on = theme.uCoolCore;
  R_ON = Math.round(on.r * 220 + 50);
  G_ON = Math.round(on.g * 220 + 50);
  B_ON = Math.round(on.b * 220 + 50);

  // 高亮：主题涟漪色 * 1.0（最亮）
  const hit = theme.uRippleColor;
  R_HIT = Math.round(hit.r * 255);
  G_HIT = Math.round(hit.g * 255);
  B_HIT = Math.round(hit.b * 255);
}

// =================================================================
//  初始化格子状态
// =================================================================
function initGridState() {
  gridState = [];
  for (let r = 0; r < ROWS; r++) {
    gridState[r] = [];
    for (let c = 0; c < COLS; c++) {
      gridState[r][c] = Math.random() * 0.3; // 初始随机微亮
    }
  }
}

// =================================================================
//  绘制函数
// =================================================================

/** 每帧重绘整个 LED 屏幕 */
function drawLED(bass: number, mid: number, highMid: number) {
  if (!ctx || !canvas) return;

  const bassBoost = bass * VIZ_BRICK_PARAMS.glow;
  const midBoost = mid * VIZ_BRICK_PARAMS.glow;
  const hiBoost = highMid * VIZ_BRICK_PARAMS.glow;

  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < COLS; col++) {
      const x = col * CELL;
      const y = row * CELL;
      const inset = 1;

      let brightness = gridState[row][col];

      // 根据亮度混合颜色
      let r = R_BG + (R_OFF - R_BG) * brightness;
      let g = G_BG + (G_OFF - G_BG) * brightness;
      let b = B_BG + (B_OFF - B_BG) * brightness;

      // 点亮效果
      if (brightness > 0.5) {
        const t = (brightness - 0.5) * 2; // 0~1
        r = r + (R_ON - r) * t;
        g = g + (G_ON - g) * t;
        b = b + (B_ON - b) * t;
      }

      // 高亮效果（鼓点）
      if (brightness > 0.85) {
        const t = (brightness - 0.85) / 0.15;
        r = r + (R_HIT - r) * t;
        g = g + (G_HIT - g) * t;
        b = b + (B_HIT - b) * t;
      }

      // 限制最大亮度，避免过度 bloom
      const maxVal = 200;
      r = Math.min(r, maxVal);
      g = Math.min(g, maxVal);
      b = Math.min(b, maxVal);

      ctx.fillStyle = `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;
      ctx.fillRect(x + inset, y + inset, CELL - inset * 2, CELL - inset * 2);
    }
  }

  if (texture) texture.needsUpdate = true;
}

// =================================================================
//  更新格子状态（音频驱动）
// =================================================================
function updateGridState(bass: number, mid: number, highMid: number, dtSec: number) {
  const bassDelta = bass - prevBass;
  const hiDelta = highMid - prevHighMid;
  prevBass = bass;
  prevMid = mid;
  prevHighMid = highMid;

  // ─ 鼓点：大面积随机点亮 ─
  beatClock -= dtSec;
  if (bassDelta > 0.12 && beatClock <= 0) {
    const count = Math.floor(8 + bass * 30);
    for (let i = 0; i < count; i++) {
      const r = Math.floor(Math.random() * ROWS);
      const c = Math.floor(Math.random() * COLS);
      gridState[r][c] = 0.7 + Math.random() * 0.3;
    }
    beatClock = 0.15;
  }

  // ─ 高频瞬态：零星高亮点 ──
  if (hiDelta > 0.08) {
    const count = Math.floor(3 + highMid * 15);
    for (let i = 0; i < count; i++) {
      const r = Math.floor(Math.random() * ROWS);
      const c = Math.floor(Math.random() * COLS);
      gridState[r][c] = 0.85 + Math.random() * 0.15;
    }
  }

  // ── 中频：随机中等亮度 ──
  if (mid > 0.3) {
    const count = Math.floor(mid * 10);
    for (let i = 0; i < count; i++) {
      const r = Math.floor(Math.random() * ROWS);
      const c = Math.floor(Math.random() * COLS);
      gridState[r][c] = Math.max(gridState[r][c], 0.3 + mid * 0.4);
    }
  }

  // ── bass 持续：底部行更活跃 ──
  if (bass > 0.2) {
    const bottomRows = Math.floor(bass * 6);
    for (let i = 0; i < bottomRows; i++) {
      const row = ROWS - 1 - i;
      for (let c = 0; c < COLS; c++) {
        if (Math.random() < bass * 0.3) {
          gridState[row][c] = Math.max(gridState[row][c], 0.4 + bass * 0.3);
        }
      }
    }
  }

  // ── 衰减：所有格子逐渐变暗 ──
  const decay = 1 - dtSec * (1.5 + bass * 2);
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      gridState[r][c] *= Math.max(0, decay);
      // 保持最低微亮
      if (gridState[r][c] < 0.05) {
        gridState[r][c] = 0.05 + Math.random() * 0.1;
      }
    }
  }
}

// =================================================================
//  init
// =================================================================
export function initVizBrick(): void {
  disposeVizBrick();

  // 从主题计算颜色
  updateColorsFromTheme();

  canvas = document.createElement('canvas');
  canvas.width = TEX_W;
  canvas.height = TEX_H;
  ctx = canvas.getContext('2d')!;

  texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;

  if (!scene.children.includes(camera)) {
    scene.add(camera);
  }

  hudGroup = new THREE.Group();
  camera.add(hudGroup);

  const w = 0.62 * VIZ_BRICK_PARAMS.scale;
  const h = w * (ROWS / COLS) * 1.05;

  // 掌机外壳
  const bezelMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(w * 1.16, h * 1.1),
    new THREE.MeshBasicMaterial({ color: 0x0a0a0f }),
  );
  bezelMesh.position.set(0.62, -0.05, -1.65);
  hudGroup.add(bezelMesh);

  // LED 屏幕
  gridMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(w, h),
    new THREE.MeshBasicMaterial({
      map: texture,
      side: THREE.DoubleSide,
    }),
  );
  gridMesh.position.set(0.62, -0.05, -1.64);
  hudGroup.add(gridMesh);

  initGridState();
  prevBass = 0;
  prevHighMid = 0;
  prevMid = 0;
  beatClock = 0;
  frameCount = 0;

  // 初始绘制
  drawLED(0, 0, 0);
}

// =================================================================
//  update
// =================================================================
export function updateVizBrick(
  now: number,
  dt: number,
  data: { subBass: number; bass: number; mid: number; highMid: number; brilliance: number }
): void {
  if (!gridMesh) return;
  const dtSec = Math.min(0.05, dt / 1000);

  const bass = data.subBass + data.bass;
  const mid = data.mid;
  const highMid = data.highMid;

  // 更新格子状态
  updateGridState(bass, mid, highMid, dtSec);

  // 绘制（每 2 帧绘制一次，节省性能）
  frameCount++;
  if (frameCount % 2 === 0) {
    drawLED(bass, mid, highMid);
  }

  // 碰撞震动（用 bass 模拟）
  if (bass > 0.7) {
    dynamicsState.shake = Math.max(dynamicsState.shake, bass * 0.08);
  }
}

// =================================================================
//  工具函数
// =================================================================
export function setBrickParam(key: keyof BrickParams, value: number): void {
  VIZ_BRICK_PARAMS[key] = value;
  if (key === 'scale') {
    initVizBrick();
  }
}

export function applyThemeToVizBrick(): void {
  updateColorsFromTheme();
}

export function disposeVizBrick(): void {
  if (hudGroup) {
    camera.remove(hudGroup);
    hudGroup.traverse(obj => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        if (Array.isArray(obj.material)) obj.material.forEach(m => m.dispose());
        else (obj.material as THREE.Material).dispose();
      }
    });
    hudGroup = null;
  }
  gridMesh = null;
  canvas = null;
  ctx = null;
  if (texture) {
    texture.dispose();
    texture = null;
  }
}
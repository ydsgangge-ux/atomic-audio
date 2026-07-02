/**
 * vizFireworks.ts — 烟花可视化模式
 *
 * 音频驱动的烟花夜空：
 * - 鼓点（低音突增）→ 发射大型烟花（菊花、牡丹、柳树）
 * - 高频瞬态 → 小型烟花（闪烁、火花）
 * - 中频 → 环形烟花
 * - 空闲时也有少量烟花
 *
 * 烟花类型：
 *  0. 牡丹 (peony)   — 球形爆开，无尾迹
 *  1. 菊花 (chrysanthemum) — 球形爆开 + 长尾迹
 *  2. 柳树 (willow)   — 慢速下落的长尾粒子
 *  3. 环形 (ring)     — 平面圆环
 *  4. 闪烁 (sparkle)  — 小型随机闪烁
 *  5. 椰树 (palm)     — 向上少量粗粒子
 */
import * as THREE from 'three';
import { scene, camera, camState, dynamicsState } from './sceneSetup.js';
import { currentTheme } from './themes.js';

export interface FireworksParams {
  glow: number;        // 整体亮度 (0.2~2)
  launchRate: number;  // 发射频率倍率 (0.1~3)
  gravity: number;     // 重力 (0.1~2)
}

export const VIZ_FW_PARAMS: FireworksParams = {
  glow: 1.0,
  launchRate: 1.0,
  gravity: 1.0,
};

// ── 粒子池 ──
const MAX_PARTICLES = 4000;
const MAX_ROCKETS = 20;

// 粒子数据（SoA 布局，CPU 更新）
const positions = new Float32Array(MAX_PARTICLES * 3);
const velocities = new Float32Array(MAX_PARTICLES * 3);
const colors = new Float32Array(MAX_PARTICLES * 3);
const sizes = new Float32Array(MAX_PARTICLES);
const lifes = new Float32Array(MAX_PARTICLES);      // 剩余生命 (秒)
const maxLifes = new Float32Array(MAX_PARTICLES);   // 最大生命
const trailFlags = new Float32Array(MAX_PARTICLES); // 1=有尾迹, 0=无
const gravFlags = new Float32Array(MAX_PARTICLES);  // 1=受重力, 0=不受
const dragVals = new Float32Array(MAX_PARTICLES);   // 空气阻力系数
let nextParticle = 0; // 轮转分配

// ── 火箭（上升中的烟花）──
interface Rocket {
  active: boolean;
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  life: number; maxLife: number;
  color: THREE.Color;
  fireworkType: number;
  size: number;
}
const rockets: Rocket[] = [];
for (let i = 0; i < MAX_ROCKETS; i++) {
  rockets.push({
    active: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0,
    life: 0, maxLife: 0, color: new THREE.Color(), fireworkType: 0, size: 1,
  });
}
let nextRocket = 0;

// ── 场景对象 ──
let group: THREE.Group | null = null;
let particlePoints: THREE.Points | null = null;
let particleMat: THREE.ShaderMaterial | null = null;
let rocketPoints: THREE.Points | null = null;
let rocketMat: THREE.ShaderMaterial | null = null;

// 火箭粒子数据
const rocketPositions = new Float32Array(MAX_ROCKETS * 3);
const rocketColors = new Float32Array(MAX_ROCKETS * 3);
const rocketSizes = new Float32Array(MAX_ROCKETS);

// ── 状态 ──
let elapsedTime = 0;
let lastBassKick = 0;
let lastTrebleSpark = 0;
let lastIdleLaunch = 0;
let prevBass = 0;

// ── 烟花颜色调色板（从主题生成）──
let palette: THREE.Color[] = [];

function buildPalette(): void {
  const theme = currentTheme();
  palette = [
    new THREE.Color(theme.uCoolCore),
    new THREE.Color(theme.uWarmCore),
    new THREE.Color(theme.uCoolEdge),
    new THREE.Color(theme.uWarmEdge),
    new THREE.Color(theme.uRippleColor),
    new THREE.Color(1.0, 0.85, 0.3),   // 金色
    new THREE.Color(1.0, 0.3, 0.5),    // 玫红
    new THREE.Color(0.3, 1.0, 0.4),    // 翠绿
  ];
}

// ── 粒子着色器 ──
const particleVS = /* glsl */`
attribute float aSize;
attribute float aLife;
attribute float aMaxLife;
attribute float aTrail;
varying float vLife;
varying float vTrail;
varying vec3 vColor;
void main() {
  vLife = aLife / aMaxLife;
  vTrail = aTrail;
  vColor = color;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  // 近大远小 + 生命末期缩小（出生即满大小，不做淡入）
  float fade = smoothstep(0.0, 0.1, vLife);
  gl_PointSize = aSize * (300.0 / -mv.z) * fade;
  gl_PointSize = clamp(gl_PointSize, 0.0, 40.0);
}`;

const particleFS = /* glsl */`
precision highp float;
uniform float uGlow;
varying float vLife;
varying float vTrail;
varying vec3 vColor;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  // 软辉光：中心亮，边缘渐暗
  float core = smoothstep(0.5, 0.0, d);
  float glow = pow(core, 1.5);
  vec3 col = vColor;
  col *= glow * uGlow;
  // 生命末期淡出（出生即满亮度）
  float alpha = glow * smoothstep(0.0, 0.1, vLife);
  if (alpha < 0.01) discard;
  gl_FragColor = vec4(col, alpha);
}`;

// ── 火箭着色器 ──
const rocketVS = /* glsl */`
attribute float aSize;
varying vec3 vColor;
void main() {
  vColor = color;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aSize * (300.0 / -mv.z);
  gl_PointSize = clamp(gl_PointSize, 0.0, 30.0);
}`;

const rocketFS = /* glsl */`
precision highp float;
uniform float uGlow;
varying vec3 vColor;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  float core = smoothstep(0.5, 0.0, d);
  vec3 col = vColor * core * uGlow * 2.0;
  gl_FragColor = vec4(col, core);
}`;

// =================================================================
//  粒子分配
// =================================================================
function spawnParticle(
  px: number, py: number, pz: number,
  vx: number, vy: number, vz: number,
  r: number, g: number, b: number,
  size: number, life: number,
  trail: number, gravity: number, drag: number,
): void {
  const i = nextParticle;
  nextParticle = (nextParticle + 1) % MAX_PARTICLES;

  positions[i * 3]     = px;
  positions[i * 3 + 1] = py;
  positions[i * 3 + 2] = pz;
  velocities[i * 3]     = vx;
  velocities[i * 3 + 1] = vy;
  velocities[i * 3 + 2] = vz;
  colors[i * 3]     = r;
  colors[i * 3 + 1] = g;
  colors[i * 3 + 2] = b;
  sizes[i]      = size;
  lifes[i]      = life;
  maxLifes[i]   = life;
  trailFlags[i] = trail;
  gravFlags[i]  = gravity;
  dragVals[i]   = drag;
}

// =================================================================
//  烟花爆炸
// =================================================================
function explode(
  px: number, py: number, pz: number,
  color: THREE.Color, type: number, intensity: number,
): void {
  const grav = VIZ_FW_PARAMS.gravity;

  switch (type) {
    case 0: { // 牡丹 peony — 球形爆开
      const count = Math.floor(80 * intensity);
      for (let i = 0; i < count; i++) {
        // 球面均匀分布
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        const speed = (8 + Math.random() * 6) * intensity;
        const vx = Math.sin(phi) * Math.cos(theta) * speed;
        const vy = Math.sin(phi) * Math.sin(theta) * speed;
        const vz = Math.cos(phi) * speed;
        const life = 1.5 + Math.random() * 1.0;
        spawnParticle(px, py, pz, vx, vy, vz,
          color.r, color.g, color.b,
          3 + Math.random() * 2, life, 0, 1, 0.4 * grav);
      }
      break;
    }
    case 1: { // 菊花 chrysanthemum — 球形 + 长尾迹
      const count = Math.floor(60 * intensity);
      for (let i = 0; i < count; i++) {
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        const speed = (7 + Math.random() * 5) * intensity;
        const vx = Math.sin(phi) * Math.cos(theta) * speed;
        const vy = Math.sin(phi) * Math.sin(theta) * speed;
        const vz = Math.cos(phi) * speed;
        const life = 2.0 + Math.random() * 1.5;
        spawnParticle(px, py, pz, vx, vy, vz,
          color.r, color.g, color.b,
          2.5 + Math.random() * 1.5, life, 1, 1, 0.3 * grav);
      }
      break;
    }
    case 2: { // 柳树 willow — 慢速下落
      const count = Math.floor(50 * intensity);
      for (let i = 0; i < count; i++) {
        const theta = Math.random() * Math.PI * 2;
        const speed = (3 + Math.random() * 3) * intensity;
        const vx = Math.cos(theta) * speed;
        const vy = Math.random() * 2 * intensity; // 略向上
        const vz = Math.sin(theta) * speed;
        const life = 3.0 + Math.random() * 2.0;
        spawnParticle(px, py, pz, vx, vy, vz,
          color.r, color.g, color.b,
          2 + Math.random() * 1, life, 1, 1, 0.15 * grav);
      }
      break;
    }
    case 3: { // 环形 ring — 平面圆环
      const count = Math.floor(60 * intensity);
      const tilt = Math.random() * Math.PI;
      const tiltZ = Math.random() * Math.PI;
      for (let i = 0; i < count; i++) {
        const angle = (i / count) * Math.PI * 2;
        const speed = (8 + Math.random() * 2) * intensity;
        let vx = Math.cos(angle) * speed;
        let vy = Math.sin(angle) * speed;
        let vz = 0;
        // 倾斜
        const tmpY = vy * Math.cos(tilt) - vz * Math.sin(tilt);
        vz = vy * Math.sin(tilt) + vz * Math.cos(tilt);
        vy = tmpY;
        const tmpX = vx * Math.cos(tiltZ) - vz * Math.sin(tiltZ);
        vz = vx * Math.sin(tiltZ) + vz * Math.cos(tiltZ);
        vx = tmpX;
        const life = 1.8 + Math.random() * 0.8;
        spawnParticle(px, py, pz, vx, vy, vz,
          color.r, color.g, color.b,
          3 + Math.random() * 1, life, 1, 1, 0.3 * grav);
      }
      break;
    }
    case 4: { // 闪烁 sparkle — 小型随机
      const count = Math.floor(30 * intensity);
      for (let i = 0; i < count; i++) {
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        const speed = (4 + Math.random() * 4) * intensity;
        const vx = Math.sin(phi) * Math.cos(theta) * speed;
        const vy = Math.sin(phi) * Math.sin(theta) * speed;
        const vz = Math.cos(phi) * speed;
        const life = 0.8 + Math.random() * 0.6;
        // 随机色相偏移
        const c = color.clone();
        c.offsetHSL((Math.random() - 0.5) * 0.1, 0, (Math.random() - 0.5) * 0.2);
        spawnParticle(px, py, pz, vx, vy, vz,
          c.r, c.g, c.b,
          4 + Math.random() * 2, life, 0, 1, 0.5 * grav);
      }
      break;
    }
    case 5: { // 椰树 palm — 向上少量粗粒子
      const count = Math.floor(12 * intensity);
      for (let i = 0; i < count; i++) {
        const angle = (i / count) * Math.PI * 2;
        const speed = (6 + Math.random() * 3) * intensity;
        const vx = Math.cos(angle) * speed * 0.5;
        const vy = speed;
        const vz = Math.sin(angle) * speed * 0.5;
        const life = 2.5 + Math.random() * 1.5;
        spawnParticle(px, py, pz, vx, vy, vz,
          color.r, color.g, color.b,
          5 + Math.random() * 2, life, 1, 1, 0.2 * grav);
      }
      break;
    }
  }

  // 中心闪光
  spawnParticle(px, py, pz, 0, 0, 0,
    1, 1, 1, 15 * intensity, 0.3, 0, 0, 0);
}

// =================================================================
//  发射火箭
// =================================================================
function launchRocket(x: number, z: number, color: THREE.Color, type: number, size: number): void {
  const r = rockets[nextRocket];
  nextRocket = (nextRocket + 1) % MAX_ROCKETS;
  r.active = true;
  r.x = x;
  r.y = 0;
  r.z = z;
  r.vx = (Math.random() - 0.5) * 2;
  r.vy = 20 + Math.random() * 15;
  r.vz = (Math.random() - 0.5) * 2;
  r.life = 0;
  r.maxLife = 1.5 + Math.random() * 1.0;
  r.color.copy(color);
  r.fireworkType = type;
  r.size = size;
}

function getRandomLaunchPos(): { x: number; z: number } {
  // 在相机前方半圆区域发射
  const angle = (Math.random() - 0.5) * Math.PI * 1.2;
  const dist = 15 + Math.random() * 35;
  return { x: Math.sin(angle) * dist, z: -Math.abs(Math.cos(angle)) * dist - 5 };
}

function pickColor(): THREE.Color {
  return palette[Math.floor(Math.random() * palette.length)].clone();
}

function pickType(bass: boolean, treble: boolean, mid: boolean): number {
  if (bass) {
    const types = [0, 1, 2, 5]; // 牡丹、菊花、柳树、椰树
    return types[Math.floor(Math.random() * types.length)];
  }
  if (mid) {
    return 3; // 环形
  }
  if (treble) {
    return 4; // 闪烁
  }
  return Math.floor(Math.random() * 6);
}

// =================================================================
//  init
// =================================================================
export function initVizFireworks(): void {
  disposeVizFireworks();
  buildPalette();

  group = new THREE.Group();
  scene.add(group);

  // 重置粒子池
  for (let i = 0; i < MAX_PARTICLES; i++) {
    lifes[i] = 0;
    maxLifes[i] = 1;
    sizes[i] = 0;
  }

  // 粒子 Points
  const pGeo = new THREE.BufferGeometry();
  pGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  pGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  pGeo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  pGeo.setAttribute('aLife', new THREE.BufferAttribute(lifes, 1));
  pGeo.setAttribute('aMaxLife', new THREE.BufferAttribute(maxLifes, 1));
  pGeo.setAttribute('aTrail', new THREE.BufferAttribute(trailFlags, 1));
  pGeo.setDrawRange(0, MAX_PARTICLES);

  particleMat = new THREE.ShaderMaterial({
    uniforms: { uGlow: { value: VIZ_FW_PARAMS.glow } },
    vertexShader: particleVS,
    fragmentShader: particleFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexColors: true,
  });

  particlePoints = new THREE.Points(pGeo, particleMat);
  particlePoints.frustumCulled = false;
  group.add(particlePoints);

  // 火箭 Points
  const rGeo = new THREE.BufferGeometry();
  rGeo.setAttribute('position', new THREE.BufferAttribute(rocketPositions, 3));
  rGeo.setAttribute('color', new THREE.BufferAttribute(rocketColors, 3));
  rGeo.setAttribute('aSize', new THREE.BufferAttribute(rocketSizes, 1));
  rGeo.setDrawRange(0, MAX_ROCKETS);

  rocketMat = new THREE.ShaderMaterial({
    uniforms: { uGlow: { value: VIZ_FW_PARAMS.glow } },
    vertexShader: rocketVS,
    fragmentShader: rocketFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexColors: true,
  });

  rocketPoints = new THREE.Points(rGeo, rocketMat);
  rocketPoints.frustumCulled = false;
  group.add(rocketPoints);

  // 重置火箭
  for (const r of rockets) r.active = false;

  // 雾：远处隐入夜空
  const theme = currentTheme();
  scene.fog = new THREE.FogExp2(new THREE.Color(theme.uBaseColor1).getHex(), 0.006);

  // 相机：俯视烟花场景
  camera.position.set(0, 25, 50);
  camera.lookAt(0, 20, -10);
  camera.fov = 65;
  camera.updateProjectionMatrix();

  elapsedTime = 0;
  lastBassKick = 0;
  lastTrebleSpark = 0;
  lastIdleLaunch = 0;
  prevBass = 0;

  // 初始发射几个烟花
  setTimeout(() => {
    for (let i = 0; i < 3; i++) {
      const pos = getRandomLaunchPos();
      launchRocket(pos.x, pos.z, pickColor(), pickType(true, false, false), 1.0);
    }
  }, 500);
}

// =================================================================
//  update
// =================================================================
export function updateVizFireworks(
  now: number,
  dt: number,
  data: { subBass: number; bass: number; mid: number; highMid: number; brilliance: number },
): void {
  if (!group || !particlePoints || !rocketPoints) return;

  const bass = data.subBass + data.bass;
  const treble = data.brilliance + data.highMid * 0.5;
  const mid = data.mid;
  const time = now * 0.001;
  elapsedTime = time;
  const dts = Math.min(0.05, dt * 0.001); // 秒

  // ── 音频驱动发射 ──
  const bassDelta = bass - prevBass;
  prevBass = bass;

  // 鼓点 → 大型烟花
  if (bassDelta > 0.12 && time - lastBassKick > 0.3) {
    lastBassKick = time;
    const count = 1 + Math.floor(bassDelta * 3);
    for (let i = 0; i < count; i++) {
      const pos = getRandomLaunchPos();
      const color = pickColor();
      const type = pickType(true, false, false);
      launchRocket(pos.x, pos.z, color, type, 1.0 + bassDelta);
    }
  }

  // 高频瞬态 → 小型闪烁烟花
  if (treble > 0.35 && time - lastTrebleSpark > 0.15) {
    if (Math.random() < treble * 0.6) {
      lastTrebleSpark = time;
      const pos = getRandomLaunchPos();
      const color = pickColor();
      launchRocket(pos.x, pos.z, color, 4, 0.5 + treble * 0.5);
    }
  }

  // 中频 → 环形烟花
  if (mid > 0.4 && Math.random() < 0.02 * VIZ_FW_PARAMS.launchRate) {
    const pos = getRandomLaunchPos();
    const color = pickColor();
    launchRocket(pos.x, pos.z, color, 3, 0.8);
  }

  // 空闲发射（即使没有音频也有烟花）
  const idleInterval = 1.5 / VIZ_FW_PARAMS.launchRate;
  if (time - lastIdleLaunch > idleInterval && bass < 0.15) {
    lastIdleLaunch = time;
    const pos = getRandomLaunchPos();
    const color = pickColor();
    const type = Math.floor(Math.random() * 6);
    launchRocket(pos.x, pos.z, color, type, 0.7 + Math.random() * 0.5);
  }

  // 持续音频时也随机发射
  if (bass > 0.2 && Math.random() < 0.03 * VIZ_FW_PARAMS.launchRate * bass) {
    const pos = getRandomLaunchPos();
    const color = pickColor();
    launchRocket(pos.x, pos.z, color, pickType(false, treble > 0.3, mid > 0.3), 0.8);
  }

  // ── 更新火箭 ──
  for (let i = 0; i < MAX_ROCKETS; i++) {
    const r = rockets[i];
    if (!r.active) {
      rocketSizes[i] = 0;
      continue;
    }

    r.life += dts;
    // 物理
    r.vy -= 12 * dts; // 上升减速
    r.x += r.vx * dts;
    r.y += r.vy * dts;
    r.z += r.vz * dts;

    // 尾迹粒子
    if (Math.random() < 0.8) {
      spawnParticle(
        r.x + (Math.random() - 0.5) * 0.3,
        r.y + (Math.random() - 0.5) * 0.3,
        r.z + (Math.random() - 0.5) * 0.3,
        (Math.random() - 0.5) * 1,
        -Math.random() * 2,
        (Math.random() - 0.5) * 1,
        r.color.r * 0.8, r.color.g * 0.6, r.color.b * 0.3,
        1.5 + Math.random(), 0.5 + Math.random() * 0.3,
        0, 1, 0.3,
      );
    }

    // 到顶或生命结束 → 爆炸
    if (r.vy <= 0 || r.life >= r.maxLife) {
      r.active = false;
      const intensity = r.size * (0.8 + bass * 0.4 + treble * 0.2);
      explode(r.x, r.y, r.z, r.color, r.fireworkType, intensity);
      dynamicsState.shake = Math.max(dynamicsState.shake, intensity * 0.04);
    }

    rocketPositions[i * 3]     = r.x;
    rocketPositions[i * 3 + 1] = r.y;
    rocketPositions[i * 3 + 2] = r.z;
    rocketColors[i * 3]     = r.color.r;
    rocketColors[i * 3 + 1] = r.color.g;
    rocketColors[i * 3 + 2] = r.color.b;
    rocketSizes[i] = 4 + r.size * 2;
  }

  // ── 更新粒子 ──
  const grav = VIZ_FW_PARAMS.gravity * 9.8;
  for (let i = 0; i < MAX_PARTICLES; i++) {
    if (lifes[i] <= 0) {
      sizes[i] = 0;
      continue;
    }

    lifes[i] -= dts;
    if (lifes[i] <= 0) {
      sizes[i] = 0;
      continue;
    }

    const idx = i * 3;
    // 重力
    if (gravFlags[i] > 0) {
      velocities[idx + 1] -= grav * dts * gravFlags[i];
    }
    // 空气阻力
    const drag = dragVals[i];
    if (drag > 0) {
      const dragFactor = Math.max(0, 1 - drag * dts);
      velocities[idx]     *= dragFactor;
      velocities[idx + 1] *= dragFactor;
      velocities[idx + 2] *= dragFactor;
    }
    // 位置
    positions[idx]     += velocities[idx]     * dts;
    positions[idx + 1] += velocities[idx + 1] * dts;
    positions[idx + 2] += velocities[idx + 2] * dts;

    // 地面消失
    if (positions[idx + 1] < -2) {
      lifes[i] = 0;
      sizes[i] = 0;
    }
  }

  // ── 更新 GPU 缓冲 ──
  const pGeo = particlePoints.geometry;
  (pGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  (pGeo.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
  (pGeo.getAttribute('aSize') as THREE.BufferAttribute).needsUpdate = true;
  (pGeo.getAttribute('aLife') as THREE.BufferAttribute).needsUpdate = true;
  (pGeo.getAttribute('aMaxLife') as THREE.BufferAttribute).needsUpdate = true;
  (pGeo.getAttribute('aTrail') as THREE.BufferAttribute).needsUpdate = true;

  const rGeo = rocketPoints.geometry;
  (rGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  (rGeo.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
  (rGeo.getAttribute('aSize') as THREE.BufferAttribute).needsUpdate = true;

  // ── 相机缓慢漂移 ──
  camState.azimuth += 0.00003 * dt;
  const r = 55;
  const cx = Math.sin(camState.azimuth) * r * 0.3;
  const cz = Math.cos(camState.azimuth) * r - 5;
  camera.position.set(cx, 25 + Math.sin(time * 0.2) * 2, cz);
  camera.lookAt(0, 20, -10);
  camera.fov = 65 + dynamicsState.fovPunch;
  camera.updateProjectionMatrix();
  dynamicsState.fovPunch *= 0.85;
  dynamicsState.shake *= 0.85;
}

// =================================================================
//  工具函数
// =================================================================

export function setFireworksParam(key: keyof FireworksParams, value: number): void {
  VIZ_FW_PARAMS[key] = value;
  if (key === 'glow') {
    if (particleMat) particleMat.uniforms.uGlow.value = value;
    if (rocketMat) rocketMat.uniforms.uGlow.value = value;
  }
}

export function applyThemeToVizFireworks(): void {
  buildPalette();
  const theme = currentTheme();
  if (scene.fog instanceof THREE.FogExp2) {
    scene.fog.color.setHex(new THREE.Color(theme.uBaseColor1).getHex());
  }
}

export function disposeVizFireworks(): void {
  if (group) {
    scene.remove(group);
    group.traverse(obj => {
      if (obj instanceof THREE.Points) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
    });
    group = null;
    particlePoints = null;
    rocketPoints = null;
    particleMat = null;
    rocketMat = null;
  }
  // 重置粒子
  for (let i = 0; i < MAX_PARTICLES; i++) {
    lifes[i] = 0;
    sizes[i] = 0;
  }
  for (const r of rockets) r.active = false;
}

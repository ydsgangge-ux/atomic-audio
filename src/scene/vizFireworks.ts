/**
 * vizFireworks.ts — 烟花可视化模式（拖尾火星 + 无人机机位）
 *
 * 真实感来源：
 * - 每颗火星都是一个"亮头 + 沿速度方向的拖尾线段"（LineSegments 加色混合），
 *   不再是孤立的圆点；拖尾长度随速度变化，符合真实火花在长曝光下的拉丝感
 * - 出生瞬间偏白热，随后回到本色（温度衰减）；亮度按寿命做指数燃尽
 * - crackle 火星以 22Hz 随机闪烁（真实烟花里的"噼啪"效果）
 * - 每次爆炸有随机挤压比例，不再是一个完美球
 *
 * 镜头：无人机视角
 * - 用 Lissajous 曲线在烟花群内部穿行（高度 12~26，半径 ~26），不再固定机位
 * - 有转弯侧倾（bank）、机身高频微抖、爆炸冲击的抖动与 FOV punch
 * - 注视点会在"场景中心"和"最近一次爆炸"之间平滑游移，像飞手在追烟花
 *
 * 音频驱动：
 * - 鼓点 → 发射大型烟花；高频瞬态 → 小型闪烁；中频 → 环形
 */
import * as THREE from 'three';
import { scene, dynamicsState } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { triggerPostPulse } from './postFX.js';
import { setStarsVisible } from './terrain.js';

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
const MAX_PARTICLES = 14000;
const MAX_ROCKETS = 20;

// 粒子数据（SoA 布局，CPU 更新）
const positions = new Float32Array(MAX_PARTICLES * 3);
const velocities = new Float32Array(MAX_PARTICLES * 3);
const colors = new Float32Array(MAX_PARTICLES * 3);
const sizes = new Float32Array(MAX_PARTICLES);
const lifes = new Float32Array(MAX_PARTICLES);      // 剩余生命 (秒)
const maxLifes = new Float32Array(MAX_PARTICLES);   // 最大生命
const trailFlags = new Float32Array(MAX_PARTICLES); // 1=长尾迹
const gravFlags = new Float32Array(MAX_PARTICLES);  // 1=受重力
const dragVals = new Float32Array(MAX_PARTICLES);   // 空气阻力系数
const flickFlags = new Float32Array(MAX_PARTICLES); // 1=噼啪闪烁
let nextParticle = 0; // 轮转分配

// 拖尾线段缓冲（每颗粒子 2 个顶点：头、尾）
const trailPositions = new Float32Array(MAX_PARTICLES * 6);
const trailColors = new Float32Array(MAX_PARTICLES * 6);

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
let trailLines: THREE.LineSegments | null = null;
let trailMat: THREE.ShaderMaterial | null = null;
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
let nextLaunchAt = 0;
let prevBass = 0;

// ── 状态 ──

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

// ── 火星着色器（亮头）──
const particleVS = /* glsl */`
attribute float aSize;
attribute float aLife;
attribute float aMaxLife;
attribute float aTrail;
attribute float aFlick;
varying float vLife;
varying float vFlick;
varying float vSeed;
varying vec3 vColor;
void main() {
  vLife = aLife / aMaxLife;
  vFlick = aFlick;
  vSeed = fract(position.x * 12.9898 + position.y * 78.233 + position.z * 37.719);
  // 出生瞬间白热，随后回到本色（温度衰减）
  vColor = mix(color, vec3(1.0), smoothstep(0.80, 1.0, vLife) * 0.75);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  float fade = smoothstep(0.0, 0.08, vLife);
  gl_PointSize = clamp(aSize * (380.0 / -mv.z) * fade, 0.0, 26.0);
}`;

const particleFS = /* glsl */`
precision highp float;
uniform float uGlow;
uniform float uTime;
varying float vLife;
varying float vFlick;
varying float vSeed;
varying vec3 vColor;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  float core = smoothstep(0.5, 0.0, d);
  // 锐利核心 + 极淡光晕：避免变成一团糊掉的软光斑
  float glow = pow(core, 3.0) + 0.10 * pow(core, 0.8);
  // 燃尽衰减
  float decay = pow(max(vLife, 0.0), 0.9);
  // crackle：22Hz 随机闪烁
  float blink = step(0.45, fract(sin(floor(uTime * 22.0) + vSeed * 137.0) * 43758.5453));
  float crackle = mix(1.0, 0.2 + 0.8 * blink, vFlick);
  vec3 col = vColor * glow * uGlow * decay * 1.35 * crackle;
  float alpha = glow * smoothstep(0.0, 0.08, vLife) * crackle;
  if (alpha < 0.01) discard;
  gl_FragColor = vec4(col, alpha);
}`;

// ── 火星拖尾（LineSegments，加色混合，亮度写在颜色里）──
const trailLineVS = /* glsl */`
varying vec3 vColor;
void main() {
  vColor = color;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const trailLineFS = /* glsl */`
precision highp float;
varying vec3 vColor;
void main() {
  gl_FragColor = vec4(vColor, 1.0);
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
  flick = 0,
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
  flickFlags[i] = flick;
}

// =================================================================
//  烟花爆炸
// =================================================================
function explode(
  px: number, py: number, pz: number,
  color: THREE.Color, type: number, intensity: number,
): void {
  const grav = VIZ_FW_PARAMS.gravity;

  // 随机挤压：真实爆炸不会是完美球
  const sx = 0.72 + Math.random() * 0.5;
  const sy = 0.72 + Math.random() * 0.5;
  const sz = 0.72 + Math.random() * 0.5;

  switch (type) {
    case 0: { // 牡丹 peony — 等速球壳，密到能看出球
      const count = Math.floor(500 * intensity);
      const base = 8.4 * intensity;
      for (let i = 0; i < count; i++) {
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        // 外圈约 20% 用金色 + 更快速度 → 球壳外侧出现一圈"金边"
        const rim = i % 5 === 0;
        const speed = base * (rim ? 1.04 + Math.random() * 0.05 : 0.90 + Math.random() * 0.12);
        const vx = Math.sin(phi) * Math.cos(theta) * speed * sx;
        const vy = Math.sin(phi) * Math.sin(theta) * speed * sy;
        const vz = Math.cos(phi) * speed * sz;
        const life = 1.9 + Math.random() * 0.7;
        spawnParticle(px, py, pz, vx, vy, vz,
          rim ? 1.0 : color.r,
          rim ? 0.84 : color.g,
          rim ? 0.34 : color.b,
          (rim ? 13 : 10) + Math.random() * 5, life, 1, 1, 0.42 * grav,
          Math.random() < 0.28 ? 1 : 0);
      }
      break;
    }
    case 1: { // 菊花 chrysanthemum — 球壳 + 长尾迹
      const count = Math.floor(260 * intensity);
      const base = 6.8 * intensity;
      for (let i = 0; i < count; i++) {
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        const speed = base * (0.9 + Math.random() * 0.2);
        const vx = Math.sin(phi) * Math.cos(theta) * speed * sx;
        const vy = Math.sin(phi) * Math.sin(theta) * speed * sy;
        const vz = Math.cos(phi) * speed * sz;
        const life = 2.2 + Math.random() * 1.0;
        spawnParticle(px, py, pz, vx, vy, vz,
          color.r, color.g, color.b,
          8 + Math.random() * 4, life, 1, 1, 0.32 * grav,
          Math.random() < 0.22 ? 1 : 0);
      }
      break;
    }
    case 2: { // 柳树 willow — 慢速下落的长尾粒子
      const count = Math.floor(110 * intensity);
      for (let i = 0; i < count; i++) {
        const theta = Math.random() * Math.PI * 2;
        const speed = (3 + Math.random() * 3) * intensity;
        const vx = Math.cos(theta) * speed;
        const vy = Math.random() * 2 * intensity;
        const vz = Math.sin(theta) * speed;
        const life = 3.0 + Math.random() * 2.0;
        spawnParticle(px, py, pz, vx, vy, vz,
          color.r, color.g, color.b,
          3 + Math.random() * 1.5, life, 1, 1, 0.15 * grav);
      }
      break;
    }
    case 3: { // 环形 ring — 平面圆环
      const count = Math.floor(140 * intensity);
      const tilt = Math.random() * Math.PI;
      const tiltZ = Math.random() * Math.PI;
      for (let i = 0; i < count; i++) {
        const angle = (i / count) * Math.PI * 2;
        const speed = (8 + Math.random() * 2) * intensity;
        let vx = Math.cos(angle) * speed;
        let vy = Math.sin(angle) * speed;
        let vz = 0;
        const tmpY = vy * Math.cos(tilt) - vz * Math.sin(tilt);
        vz = vy * Math.sin(tilt) + vz * Math.cos(tilt);
        vy = tmpY;
        const tmpX = vx * Math.cos(tiltZ) - vz * Math.sin(tiltZ);
        vz = vx * Math.sin(tiltZ) + vz * Math.cos(tiltZ);
        vx = tmpX;
        const life = 1.8 + Math.random() * 0.8;
        spawnParticle(px, py, pz, vx, vy, vz,
          color.r, color.g, color.b,
          4 + Math.random() * 2, life, 1, 1, 0.3 * grav);
      }
      break;
    }
    case 4: { // 闪烁 sparkle — 小型随机
      const count = Math.floor(90 * intensity);
      for (let i = 0; i < count; i++) {
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        const speed = (4 + Math.random() * 4) * intensity;
        const vx = Math.sin(phi) * Math.cos(theta) * speed * sx;
        const vy = Math.sin(phi) * Math.sin(theta) * speed * sy;
        const vz = Math.cos(phi) * speed * sz;
        const life = 0.8 + Math.random() * 0.6;
        const c = color.clone();
        c.offsetHSL((Math.random() - 0.5) * 0.1, 0, (Math.random() - 0.5) * 0.2);
        spawnParticle(px, py, pz, vx, vy, vz,
          c.r, c.g, c.b,
          6 + Math.random() * 3, life, 1, 1, 0.5 * grav,
          Math.random() < 0.6 ? 1 : 0);
      }
      break;
    }
    case 5: { // 椰树 palm — 向上少量粗粒子
      const count = Math.floor(18 * intensity);
      for (let i = 0; i < count; i++) {
        const angle = (i / count) * Math.PI * 2;
        const speed = (6 + Math.random() * 3) * intensity;
        const vx = Math.cos(angle) * speed * 0.5;
        const vy = speed;
        const vz = Math.sin(angle) * speed * 0.5;
        const life = 2.5 + Math.random() * 1.5;
        spawnParticle(px, py, pz, vx, vy, vz,
          color.r, color.g, color.b,
          6 + Math.random() * 2.5, life, 1, 1, 0.2 * grav);
      }
      break;
    }
  }

  // 中心闪光（起爆瞬间的白热核）
  spawnParticle(px, py, pz, 0, 0, 0,
    1, 1, 1, 26 * intensity, 0.45, 0, 0, 0);

  // 镜头反应：抖动 + 轻微 FOV punch + 全屏冲击波（大烟花才有）
  dynamicsState.shake = Math.max(dynamicsState.shake, intensity * 0.05);
  if (intensity > 1.0) {
    dynamicsState.fovPunch = Math.max(dynamicsState.fovPunch, intensity * 1.2);
    triggerPostPulse(Math.min(0.22, intensity * 0.12), 0);
  }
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
  r.vy = 18 + Math.random() * 10;
  r.vz = (Math.random() - 0.5) * 2;
  r.life = 0;
  r.maxLife = 1.5 + Math.random() * 1.0;
  r.color.copy(color);
  r.fireworkType = type;
  r.size = size;
}

function getRandomLaunchPos(): { x: number; z: number } {
  // 在无人机航迹周围发射（离得近才有"从身边炸开"的临场感）
  const angle = (Math.random() - 0.5) * Math.PI * 1.4;
  const dist = 12 + Math.random() * 24;
  return { x: Math.sin(angle) * dist, z: -Math.abs(Math.cos(angle)) * dist - 10 };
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
    flickFlags[i] = 0;
  }

  // 火星亮头
  const pGeo = new THREE.BufferGeometry();
  pGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  pGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  pGeo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  pGeo.setAttribute('aLife', new THREE.BufferAttribute(lifes, 1));
  pGeo.setAttribute('aMaxLife', new THREE.BufferAttribute(maxLifes, 1));
  pGeo.setAttribute('aTrail', new THREE.BufferAttribute(trailFlags, 1));
  pGeo.setAttribute('aFlick', new THREE.BufferAttribute(flickFlags, 1));
  pGeo.setDrawRange(0, MAX_PARTICLES);

  particleMat = new THREE.ShaderMaterial({
    uniforms: { uGlow: { value: VIZ_FW_PARAMS.glow }, uTime: { value: 0 } },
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

  // 火星拖尾（线段）
  const tGeo = new THREE.BufferGeometry();
  tGeo.setAttribute('position', new THREE.BufferAttribute(trailPositions, 3));
  tGeo.setAttribute('color', new THREE.BufferAttribute(trailColors, 3));
  tGeo.setDrawRange(0, MAX_PARTICLES * 2);
  trailMat = new THREE.ShaderMaterial({
    vertexShader: trailLineVS,
    fragmentShader: trailLineFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexColors: true,
  });
  trailLines = new THREE.LineSegments(tGeo, trailMat);
  trailLines.frustumCulled = false;
  group.add(trailLines);

  // 火箭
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

  // 烟花模式自带夜空，隐藏 pillars 的共享星空（之前那些规整白点就是它）
  setStarsVisible(false);

  // 雾：远处隐入夜空
  const theme = currentTheme();
  scene.fog = new THREE.FogExp2(new THREE.Color(theme.uBaseColor1).getHex(), 0.006);

  elapsedTime = 0;
  lastBassKick = 0;
  lastTrebleSpark = 0;
  nextLaunchAt = 0;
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

  // 定时发射：只要在放歌就持续出烟花（不依赖逐帧差分，保证"一首歌有很多次爆炸"）
  if (time >= nextLaunchAt) {
    nextLaunchAt = time + (0.42 + Math.random() * 0.30) / Math.max(0.2, VIZ_FW_PARAMS.launchRate);
    const pos = getRandomLaunchPos();
    launchRocket(pos.x, pos.z, pickColor(),
      pickType(bass > 0.25, treble > 0.3, mid > 0.35),
      0.95 + bass * 0.5);
    // 低频强时同一拍多发一起炸，形成层次
    if (bass > 0.26 && Math.random() < 0.45) {
      const p2 = getRandomLaunchPos();
      launchRocket(p2.x, p2.z, pickColor(),
        pickType(false, treble > 0.4, true), 0.8 + bass * 0.4);
    }
  }

  // 鼓点瞬态 → 额外补一发大的
  if (bassDelta > 0.1 && time - lastBassKick > 0.42) {
    lastBassKick = time;
    const pos = getRandomLaunchPos();
    launchRocket(pos.x, pos.z, pickColor(), pickType(true, false, false),
      1.15 + Math.min(0.6, bassDelta));
  }

  // 高频瞬态 → 小型闪烁烟花
  if (treble > 0.42 && time - lastTrebleSpark > 0.45 && Math.random() < 0.35) {
    lastTrebleSpark = time;
    const pos = getRandomLaunchPos();
    launchRocket(pos.x, pos.z, pickColor(), 4, 0.55 + treble * 0.4);
  }

  // 中频 → 环形烟花（低频安静时补节奏）
  if (mid > 0.45 && bass < 0.25 && Math.random() < 0.15) {
    const pos = getRandomLaunchPos();
    const color = pickColor();
    launchRocket(pos.x, pos.z, color, 3, 0.85);
  }

  // ── 更新火箭 ──
  for (let i = 0; i < MAX_ROCKETS; i++) {
    const r = rockets[i];
    if (!r.active) {
      rocketSizes[i] = 0;
      continue;
    }

    r.life += dts;
    r.vy -= 12 * dts;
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
        1, 1, 0.3,
      );
    }

    if (r.vy <= 0 || r.life >= r.maxLife) {
      r.active = false;
      const intensity = r.size * (0.8 + bass * 0.4 + treble * 0.2);
      explode(r.x, r.y, r.z, r.color, r.fireworkType, intensity);
    }

    rocketPositions[i * 3]     = r.x;
    rocketPositions[i * 3 + 1] = r.y;
    rocketPositions[i * 3 + 2] = r.z;
    rocketColors[i * 3]     = r.color.r;
    rocketColors[i * 3 + 1] = r.color.g;
    rocketColors[i * 3 + 2] = r.color.b;
    rocketSizes[i] = 4 + r.size * 2;
  }

  // ── 更新粒子 + 拖尾 ──
  const grav = VIZ_FW_PARAMS.gravity * 9.8;
  const glow = VIZ_FW_PARAMS.glow;
  for (let i = 0; i < MAX_PARTICLES; i++) {
    const idx = i * 3;
    const tIdx = i * 6;

    if (lifes[i] <= 0) {
      sizes[i] = 0;
      // 拖尾塌缩成一个点 → 不可见
      trailPositions[tIdx] = trailPositions[tIdx + 3] = 0;
      trailPositions[tIdx + 1] = trailPositions[tIdx + 4] = -999;
      trailPositions[tIdx + 2] = trailPositions[tIdx + 5] = 0;
      continue;
    }

    lifes[i] -= dts;
    if (lifes[i] <= 0) {
      sizes[i] = 0;
      trailPositions[tIdx] = trailPositions[tIdx + 3] = 0;
      trailPositions[tIdx + 1] = trailPositions[tIdx + 4] = -999;
      trailPositions[tIdx + 2] = trailPositions[tIdx + 5] = 0;
      continue;
    }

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

    // ── 拖尾：头 = 当前位置，尾 = 沿速度反推一段 ──
    const vx = velocities[idx];
    const vy = velocities[idx + 1];
    const vz = velocities[idx + 2];
    const speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
    const lifeRatio = Math.max(0, lifes[i] / maxLifes[i]);
    // 拖尾长度随速度增长（真实火花的长曝光拉丝）
    const stretch = Math.min(0.13, 0.022 + speed * 0.013) * (trailFlags[i] > 0 ? 1.0 : 0.55);
    const bx = positions[idx] - vx * stretch;
    const by = positions[idx + 1] - vy * stretch;
    const bz = positions[idx + 2] - vz * stretch;

    trailPositions[tIdx]     = positions[idx];
    trailPositions[tIdx + 1] = positions[idx + 1];
    trailPositions[tIdx + 2] = positions[idx + 2];
    trailPositions[tIdx + 3] = bx;
    trailPositions[tIdx + 4] = by;
    trailPositions[tIdx + 5] = bz;

    // 亮度：寿命衰减 + 出生白热
    const bright = Math.pow(lifeRatio, 0.9) * glow * 1.5;
    const hot = Math.max(0, (lifeRatio - 0.8) / 0.2) * 0.7;
    const cr = colors[idx]     * (1 - hot) + hot;
    const cg = colors[idx + 1] * (1 - hot) + hot;
    const cb = colors[idx + 2] * (1 - hot) + hot;
    trailColors[tIdx]     = cr * bright;
    trailColors[tIdx + 1] = cg * bright;
    trailColors[tIdx + 2] = cb * bright;
    // 尾部快速变暗 → 形成"逐渐消失的拉丝"
    trailColors[tIdx + 3] = cr * bright * 0.12;
    trailColors[tIdx + 4] = cg * bright * 0.12;
    trailColors[tIdx + 5] = cb * bright * 0.12;
  }

  // ── 更新 GPU 缓冲 ──
  const pGeo = particlePoints.geometry;
  (pGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  (pGeo.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
  (pGeo.getAttribute('aSize') as THREE.BufferAttribute).needsUpdate = true;
  (pGeo.getAttribute('aLife') as THREE.BufferAttribute).needsUpdate = true;
  (pGeo.getAttribute('aMaxLife') as THREE.BufferAttribute).needsUpdate = true;
  (pGeo.getAttribute('aTrail') as THREE.BufferAttribute).needsUpdate = true;
  (pGeo.getAttribute('aFlick') as THREE.BufferAttribute).needsUpdate = true;
  if (particleMat) particleMat.uniforms.uTime.value = time;

  if (trailLines) {
    const tGeo = trailLines.geometry;
    (tGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (tGeo.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
  }

  const rGeo = rocketPoints.geometry;
  (rGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  (rGeo.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
  (rGeo.getAttribute('aSize') as THREE.BufferAttribute).needsUpdate = true;

  // ── 轨道相机由 main.ts 统一驱动（爆炸冲击量也由 applyCameraDynamics 消费）──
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
  setStarsVisible(true);
  if (group) {
    scene.remove(group);
    group.traverse(obj => {
      if (obj instanceof THREE.Points || obj instanceof THREE.LineSegments) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
    });
    group = null;
    particlePoints = null;
    trailLines = null;
    rocketPoints = null;
    particleMat = null;
    trailMat = null;
    rocketMat = null;
  }
  // 重置粒子
  for (let i = 0; i < MAX_PARTICLES; i++) {
    lifes[i] = 0;
    sizes[i] = 0;
  }
  for (const r of rockets) r.active = false;
}

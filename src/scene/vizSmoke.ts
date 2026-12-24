/**
 * vizSmoke.ts — 烟圈（涡环）可视化
 *
 * 视觉：一个接一个飞出去的烟圈，像用烟枪打出的涡环。
 *   - 每个圈是 Torus 几何 + 自定义着色器：管壁柔化 + 噪声撕成烟丝
 *   - 出生后随时间放大、加速（前段慢、后段快），并轻微摆动
 *   - 圈面朝向飞行方向（真正的涡环姿态），主方向朝相机飞来
 *
 * 音乐联动：
 *   - 低频鼓点 → 一个大圈（尺寸更大、速度更快）
 *   - 持续能量 → 连续小圈，能量越强出圈越快（有快有慢）
 *   - 高频 → 圈上的烟丝抖动更碎
 *
 * 调参：
 *   glow     — 圈体亮度
 *   density  — 出圈频率
 *   speed    — 飞行速度
 *   hue      — 颜色色相
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';

export interface SmokeParams {
  glow: number;
  density: number;
  speed: number;
  hue: number;
  hueSpread: number;
}

export const VIZ_SMOKE_PARAMS: SmokeParams = {
  glow: 0.62,
  density: 1.0,
  speed: 1.0,
  hue: 0.55,
  hueSpread: 0.15,
};

const POOL = 72;          // 同时存在的最大圈数
const LIFE = 2.6;         // 单个圈的存活时间（秒）

let mesh: THREE.Mesh | null = null;
let mat: THREE.ShaderMaterial | null = null;
let geo: THREE.InstancedBufferGeometry | null = null;

const aStart = new Float32Array(POOL);
const aSize = new Float32Array(POOL);
const aSpeed = new Float32Array(POOL);
const aDir = new Float32Array(POOL * 3);
const aSeed = new Float32Array(POOL);

let startAttr: THREE.InstancedBufferAttribute | null = null;
let sizeAttr: THREE.InstancedBufferAttribute | null = null;
let speedAttr: THREE.InstancedBufferAttribute | null = null;
let dirAttr: THREE.InstancedBufferAttribute | null = null;
let seedAttr: THREE.InstancedBufferAttribute | null = null;

let cursor = 0;
let nextSpawn = 0;
let lastKick = -1;
let prevBass = 0;
let lastNow = 0;

const uniforms = {
  uTime: { value: 0 },
  uLife: { value: LIFE },
  uBass: { value: 0 },
  uTreble: { value: 0 },
  uColor1: { value: new THREE.Color(0x8fa6c8) },
  uColor2: { value: new THREE.Color(0xd9e6ff) },
  uGlow: { value: 0.62 },
  uSpeed: { value: 1.0 },
};

function hsv2rgb(h: number, s: number, v: number): [number, number, number] {
  const i = Math.floor(h * 6);
  const f = h * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  let r: number, g: number, b: number;
  switch (i % 6) {
    case 0: r = v; g = t; b = p; break;
    case 1: r = q; g = v; b = p; break;
    case 2: r = p; g = v; b = t; break;
    case 3: r = p; g = q; b = v; break;
    case 4: r = t; g = p; b = v; break;
    default: r = v; g = p; b = q; break;
  }
  return [r, g, b];
}

function applySmokeColors(): void {
  const h1 = VIZ_SMOKE_PARAMS.hue;
  const h2 = (VIZ_SMOKE_PARAMS.hue + VIZ_SMOKE_PARAMS.hueSpread) % 1;
  const [r1, g1, b1] = hsv2rgb(h1, 0.30, 0.30);
  const [r2, g2, b2] = hsv2rgb(h2, 0.16, 0.62);
  uniforms.uColor1.value.setRGB(r1, g1, b1);
  uniforms.uColor2.value.setRGB(r2, g2, b2);
}

const vertexShader = /* glsl */ `
precision highp float;

attribute float aStart;
attribute float aSize;
attribute float aSpeed;
attribute float aSeed;
attribute vec3  aDir;

uniform float uTime;
uniform float uLife;
uniform float uSpeed;

varying vec2 vUv;
varying float vAge;
varying float vSeed;
varying vec3 vN;
varying vec3 vWorld;

void main() {
  vUv = uv;
  vSeed = aSeed;

  float age = (uTime - aStart) / uLife;         // 0..1
  vAge = clamp(age, 0.0, 1.0);
  float alive = step(0.0, age) * step(age, 1.0);
  if (alive < 0.5) {
    // 死亡的圈挪到屏幕外，省掉分支外的几何开销
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  // 以飞行方向为法线构建局部坐标系（Torus 默认在 XY 平面、法线 +Z）
  vec3 n = normalize(aDir);
  vec3 up = abs(n.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
  vec3 t1 = normalize(cross(up, n));
  vec3 t2 = cross(n, t1);

  // 圈随时间放大（涡环扩散），并带一点摆动
  float grow = aSize * (0.55 + age * 1.15);
  float wob = sin(age * 6.28318 * (1.0 + aSeed) + aSeed * 30.0) * 0.16 * age;

  vec3 local = position;
  vec3 world = t1 * (local.x * grow + wob)
             + t2 * (local.y * grow)
             + n  * (local.z * grow * 0.75);

  // 飞行：前段慢后段快（age^2），并轻微下沉
  world += vec3(0.0, 2.2, 0.0)
         + n * (aSpeed * uSpeed * age * age * 17.0)
         + vec3(0.0, -age * age * 1.8, 0.0);

  vN = normalize(t1 * normal.x + t2 * normal.y + n * normal.z);
  vWorld = world;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(world, 1.0);
}
`;

const fragmentShader = /* glsl */ `
precision highp float;

uniform vec3  uColor1;
uniform vec3  uColor2;
uniform float uGlow;
uniform float uTime;
uniform float uTreble;

varying vec2 vUv;
varying float vAge;
varying float vSeed;
varying vec3 vN;
varying vec3 vWorld;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}

void main() {
  // 生命淡入淡出
  float fade = smoothstep(0.0, 0.10, vAge) * (1.0 - smoothstep(0.62, 1.0, vAge));

  // 沿环向的烟丝：底部更碎，高频时抖动更强
  float strands = noise(vec2(vUv.x * 26.0 + vSeed * 40.0,
                             vUv.y * 6.0 + uTime * (0.8 + uTreble * 1.6)));
  strands = 0.35 + strands * 0.9;

  // 管壁轮廓：边缘（法线与视线垂直处）更亮更实，形成环状体积感
  vec3 V = normalize(cameraPosition - vWorld);
  float rim = 1.0 - abs(dot(normalize(vN), V));
  rim = pow(clamp(rim, 0.0, 1.0), 1.6);

  vec3 col = mix(uColor1, uColor2, rim * 0.8 + vAge * 0.2);
  float a = fade * strands * (0.10 + rim * 0.42);

  gl_FragColor = vec4(col * uGlow, clamp(a, 0.0, 1.0));
}
`;

/** 发射一个圈 */
function spawnRing(now: number, big: boolean, energy: number): void {
  const i = cursor;
  cursor = (cursor + 1) % POOL;

  aStart[i] = now;
  aSize[i] = (big ? 0.95 : 0.50) * (0.78 + Math.random() * 0.5) * (0.85 + energy * 0.7);
  aSpeed[i] = (big ? 1.45 : 0.95) * (0.8 + Math.random() * 0.55);
  aSeed[i] = Math.random();

  // 方向：主要朝相机（+Z）飞来，带散布；略微上扬
  const ang = (Math.random() - 0.5) * 1.15;
  const elev = (Math.random() - 0.5) * 0.75 + 0.10;
  const ce = Math.cos(elev);
  aDir[i * 3] = Math.sin(ang) * ce;
  aDir[i * 3 + 1] = Math.sin(elev);
  aDir[i * 3 + 2] = Math.cos(ang) * ce;

  startAttr!.needsUpdate = true;
  sizeAttr!.needsUpdate = true;
  speedAttr!.needsUpdate = true;
  dirAttr!.needsUpdate = true;
  seedAttr!.needsUpdate = true;
}

export function initVizSmoke(): void {
  disposeVizSmoke();
  applySmokeColors();
  uniforms.uGlow.value = VIZ_SMOKE_PARAMS.glow;
  uniforms.uSpeed.value = VIZ_SMOKE_PARAMS.speed;

  const base = new THREE.TorusGeometry(1, 0.34, 10, 44);
  geo = new THREE.InstancedBufferGeometry();
  geo.index = base.index;
  geo.setAttribute('position', base.getAttribute('position'));
  geo.setAttribute('normal', base.getAttribute('normal'));
  geo.setAttribute('uv', base.getAttribute('uv'));

  for (let i = 0; i < POOL; i++) {
    aStart[i] = -999;                       // 初始都不存活
    aSize[i] = 1;
    aSpeed[i] = 1;
    aSeed[i] = Math.random();
    aDir[i * 3 + 2] = 1;
  }

  startAttr = new THREE.InstancedBufferAttribute(aStart, 1);
  sizeAttr = new THREE.InstancedBufferAttribute(aSize, 1);
  speedAttr = new THREE.InstancedBufferAttribute(aSpeed, 1);
  dirAttr = new THREE.InstancedBufferAttribute(aDir, 3);
  seedAttr = new THREE.InstancedBufferAttribute(aSeed, 1);
  geo.setAttribute('aStart', startAttr);
  geo.setAttribute('aSize', sizeAttr);
  geo.setAttribute('aSpeed', speedAttr);
  geo.setAttribute('aDir', dirAttr);
  geo.setAttribute('aSeed', seedAttr);
  geo.instanceCount = POOL;
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 6, 20), 90);

  mat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader,
    fragmentShader,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.NormalBlending,
  });

  mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 5;
  scene.add(mesh);

  cursor = 0;
  nextSpawn = 0;
  lastKick = -1;
  prevBass = 0;
}

export function updateVizSmoke(now: number, _dt: number, data: {
  subBass: number; bass: number; mid: number; highMid: number; brilliance: number;
}): void {
  if (!mat) return;
  const t = now * 0.001;
  lastNow = t;
  const bass = data.subBass + data.bass;
  const treble = data.brilliance;
  uniforms.uTime.value = t;
  uniforms.uBass.value = bass;
  uniforms.uTreble.value = treble;

  const energy = Math.min(1, bass * 0.75 + treble * 0.35 + data.mid * 0.2);

  // 鼓点 → 一个大圈
  if (bass - prevBass > 0.06 && bass > 0.20 && t - lastKick > 0.16) {
    lastKick = t;
    spawnRing(t, true, bass);
  }
  prevBass = bass;

  // 持续出圈：能量越强越快（有快有慢），尺寸随机（有大有小）
  if (t >= nextSpawn) {
    nextSpawn = t + (0.46 - energy * 0.30) / Math.max(0.2, VIZ_SMOKE_PARAMS.density);
    spawnRing(t, false, energy);
  }
}

export function setSmokeParam(key: keyof SmokeParams, value: number): void {
  VIZ_SMOKE_PARAMS[key] = value;
  if (key === 'glow') {
    uniforms.uGlow.value = value;
  } else if (key === 'speed') {
    uniforms.uSpeed.value = value;
  } else if (key === 'hue' || key === 'hueSpread') {
    applySmokeColors();
  }
  // density 在 update 里直接读取
}

export function applyThemeToVizSmoke(): void {
  applySmokeColors();
}

export function disposeVizSmoke(): void {
  if (mesh) {
    scene.remove(mesh);
    geo?.dispose();
    mat?.dispose();
    mesh = null;
    geo = null;
    mat = null;
    startAttr = null;
    sizeAttr = null;
    speedAttr = null;
    dirAttr = null;
    seedAttr = null;
  }
}

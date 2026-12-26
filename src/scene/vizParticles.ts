/**
 * vizParticles.ts — 粒子云（星云 / 尘埃云）可视化
 *
 * 之前"糊"的三个原因，这一版逐条改掉：
 *   1. 粒子精灵太大：原来 `200/-z` 的系数让每个点有 20~30px，柔边又软，
 *      远看就是一坨雾。现在把尺寸压到 2~8px，只留极少数"亮星"大一点。
 *   2. 柔边太宽：`smoothstep(0.5, 0.1, d)` 整颗都是过渡色。现在改成
 *      硬边圆盘 + 更小的亮核，点与点之间能分辨。
 *   3. 云是均匀球壳 = 没有结构。现在按 5 层壳 + 3 条螺旋臂分布，
 *      各层转速不同（差动旋转），低频整云呼吸、高频细碎抖动。
 *
 * 混合方式：小粒子 + 加色混合。粒子小的时候加色不会糊成白块，
 * 反而能出细密的"星点发光"质感（大粒子加色才是灾难，原来因此改成了普通混合）。
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt } from './config.js';

let points: THREE.Points | null = null;
let pointsMat: THREE.ShaderMaterial | null = null;

/** 粒子上限（实际按画质倍率取） */
const MAX_PARTICLES = 9000;
/** 壳层数（螺旋臂分布用） */
const SHELLS = 5;

const uniforms = {
  uTime: { value: 0 },
  uSubBass: { value: 0 },
  uBass: { value: 0 },
  uMid: { value: 0 },
  uHighMid: { value: 0 },
  uTreble: { value: 0 },
  uColor1: { value: new THREE.Color() },
  uColor2: { value: new THREE.Color() },
  uColor3: { value: new THREE.Color() },
  uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
};

const vertexShader = /* glsl */ `
uniform float uTime;
uniform float uSubBass;
uniform float uBass;
uniform float uMid;
uniform float uHighMid;
uniform float uTreble;
uniform float uPixelRatio;
attribute float aSize;
attribute float aSeed;
attribute float aShell;
varying float vElev;
varying float vSeed;
varying float vShell;
varying float vTw;

void main() {
  vec3 pos = position;
  float seed = aSeed;

  // 差动旋转：内层转得快、外层慢（像星系）
  float spd = mix(0.55, 0.16, aShell) * (0.35 + uMid * 0.9);
  float ang = uTime * spd + seed * 6.28318 * 0.15;
  float ca = cos(ang);
  float sa = sin(ang);
  pos.xz = mat2(ca, -sa, sa, ca) * pos.xz;

  // 低频 → 整团云呼吸（按半径缩放，保持结构）
  float breath = 1.0 + (uSubBass * 0.30 + uBass * 0.18);
  pos *= breath;

  // 高频 → 细碎抖动（幅度很小，避免糊成一团）
  float jit = 0.06 + uTreble * 0.30;
  pos.x += sin(uTime * 13.0 + seed * 57.0) * jit;
  pos.y += cos(uTime * 11.0 + seed * 43.0) * jit;
  pos.z += sin(uTime * 17.0 + seed * 61.0) * jit;

  vElev = uSubBass * 0.5 + uBass * 0.4 + uHighMid * 0.3;
  vSeed = seed;
  vShell = aShell;
  // 闪烁：每颗星有自己的相位与频率
  vTw = 0.55 + 0.45 * sin(uTime * (1.6 + seed * 5.0) + seed * 41.0);

  vec4 mv = modelViewMatrix * vec4(pos, 1.0);
  gl_Position = projectionMatrix * mv;

  // 尺寸：主体很小（2~6px），只有极少数"亮星"大一点
  float sizeMul = 1.0 + uBass * 0.20 + uTreble * 0.40;
  float px = aSize * uPixelRatio * (78.0 / max(6.0, -mv.z)) * sizeMul;
  gl_PointSize = clamp(px, 1.0, 18.0);
}
`;

const fragmentShader = /* glsl */ `
uniform vec3 uColor1;
uniform vec3 uColor2;
uniform vec3 uColor3;
varying float vElev;
varying float vSeed;
varying float vShell;
varying float vTw;

void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;

  // 硬边圆盘 + 亮核：点与点分得开，不再是一团柔光
  float disc = 1.0 - smoothstep(0.30, 0.50, d);
  float core = 1.0 - smoothstep(0.0, 0.26, d);
  float a = (disc * 0.55 + core * 0.80) * vTw;
  if (a < 0.01) discard;

  // 颜色：壳层（内暖外冷）+ 随机偏移，避免整片同色
  vec3 col = mix(uColor2, uColor1, vShell);
  col = mix(col, uColor3, vSeed * 0.35);
  // 归一化到"亮但不烧白"，靠 alpha 出亮度层次
  col *= 0.55 + 0.55 * vElev + 0.35 * (1.0 - vShell);

  gl_FragColor = vec4(col, a * 0.85);
}
`;

export function initVizParticles(): void {
  disposeVizParticles();
  const qa = currentVizQualityAdapt();
  const count = Math.max(1200, Math.floor(MAX_PARTICLES * qa.particlesMul));

  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const seeds = new Float32Array(count);
  const shells = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    const shellIdx = i % SHELLS;
    const shell01 = shellIdx / (SHELLS - 1);          // 0 = 最内层, 1 = 最外层
    const rBase = 4.2 + shellIdx * 2.55;
    const arm = Math.floor(Math.random() * 3);        // 3 条螺旋臂
    const phi = Math.acos(2 * Math.random() - 1);
    // 螺旋：方位角随极角推进，并且集中在 3 条臂附近（±0.45rad），
    // 这样云才有"旋臂"结构，而不是均匀的一团雾
    const theta = arm * (Math.PI * 2 / 3) + phi * 1.7 + (Math.random() - 0.5) * 0.9;
    const r = rBase + (Math.random() - 0.5) * 1.05;

    positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    positions[i * 3 + 1] = r * Math.cos(phi) + 5.5;
    positions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);

    // 大多数是小尘埃，少数是亮星（三次方让大颗粒很少）
    sizes[i] = 0.55 + Math.pow(Math.random(), 3.2) * 1.55;
    seeds[i] = Math.random();
    shells[i] = shell01;
  }
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
  geo.setAttribute('aShell', new THREE.BufferAttribute(shells, 1));

  applyColors();

  pointsMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader,
    fragmentShader,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  points = new THREE.Points(geo, pointsMat);
  points.frustumCulled = false;
  scene.add(points);
}

function applyColors(): void {
  const t = currentTheme();
  uniforms.uColor1.value.copy(t.uCoolCore);
  uniforms.uColor2.value.copy(t.uWarmCore);
  uniforms.uColor3.value.copy(t.uRippleColor);
}

export function updateVizParticles(now: number, _dt: number, data: {
  subBass: number; bass: number; lowMid: number; mid: number; highMid: number; presence: number; brilliance: number; air: number;
}): void {
  uniforms.uTime.value = now * 0.001;
  uniforms.uSubBass.value = data.subBass;
  uniforms.uBass.value = data.bass;
  uniforms.uMid.value = Math.min(1.2, data.mid + data.lowMid * 0.4);
  uniforms.uHighMid.value = data.highMid;
  uniforms.uTreble.value = Math.min(1.4, data.brilliance + data.air * 0.5);
  if (points) {
    points.rotation.y = now * 0.00005;   // 极慢整体自转
  }
}

export function applyThemeToVizParticles(): void {
  if (!pointsMat) return;
  applyColors();
}

export function disposeVizParticles(): void {
  if (points) {
    scene.remove(points);
    points.geometry.dispose();
    if (Array.isArray(points.material)) points.material.forEach(m => m.dispose());
    else points.material.dispose();
    points = null;
  }
  pointsMat = null;
}

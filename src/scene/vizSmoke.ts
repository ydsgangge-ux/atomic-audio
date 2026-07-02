/**
 * vizSmoke.ts — 烟雾粒子云可视化
 *
 * 视觉：
 * - 软粒子，体积感烟雾
 * - 慢速向上漂浮 + 噪声扰动
 * - 加性混合 + 软边缘
 *
 * 调参：
 * - glow: 整体亮度
 * - density: 烟雾密度（粒子数）
 * - speed: 上升速度
 * - hue: 色相偏移（0~1）
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt } from './config.js';

export interface SmokeParams {
  glow: number;
  density: number;
  speed: number;
  hue: number;
  hueSpread: number;  // 双色色相差（0~0.5），控制两色关联程度
}

export const VIZ_SMOKE_PARAMS: SmokeParams = {
  glow: 1.5,
  density: 1.0,
  speed: 1.0,
  hue: 0.0,
  hueSpread: 0.15,
};

let points: THREE.Points | null = null;
let mat: THREE.ShaderMaterial | null = null;
let geo: THREE.BufferGeometry | null = null;

const MAX_SMOKE = 6000;
let smokeTotal = 0;

const uniforms = {
  uTime: { value: 0 },
  uBass: { value: 0 },
  uTreble: { value: 0 },
  uColor1: { value: new THREE.Color(0x4466aa) },
  uColor2: { value: new THREE.Color(0x88aaff) },
  uPixelRatio: { value: window.devicePixelRatio },
  uGlow: { value: 1.5 },
  uSpeed: { value: 1.0 },
  uHue: { value: 0.0 },
};

// HSV → RGB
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

// 根据主色相和色相差更新双色（关联调色）
function applySmokeColors(): void {
  const h1 = VIZ_SMOKE_PARAMS.hue;
  const h2 = (VIZ_SMOKE_PARAMS.hue + VIZ_SMOKE_PARAMS.hueSpread) % 1;
  const [r1, g1, b1] = hsv2rgb(h1, 0.7, 0.7);
  const [r2, g2, b2] = hsv2rgb(h2, 0.5, 1.0);
  uniforms.uColor1.value.setRGB(r1, g1, b1);
  uniforms.uColor2.value.setRGB(r2, g2, b2);
}

const vertexShader = /* glsl */ `
uniform float uTime;
uniform float uBass;
uniform float uTreble;
uniform float uPixelRatio;
uniform float uSpeed;
attribute float aSeed;
attribute float aSize;
attribute vec3 aOffset;
varying float vLife;
varying float vSeed;

float hash(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
float noise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float n = mix(
    mix(mix(hash(i), hash(i + vec3(1,0,0)), f.x),
        mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
    mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x),
        mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y), f.z);
  return n;
}

void main() {
  // 粒子生命循环，速度受 uSpeed 控制
  float life = mod(uTime * 0.3 * uSpeed + aSeed * 10.0, 1.0);
  vLife = life;
  vSeed = aSeed;
  float riseY = life * 14.0;
  vec3 noisePos = aOffset + vec3(uTime * 0.2) + life * 2.0;
  float nx = noise(noisePos) - 0.5;
  float nz = noise(noisePos + 100.0) - 0.5;
  float turb = uTreble * 3.0;
  vec3 pos = vec3(
    aOffset.x + nx * (2.0 + turb),
    riseY - 4.0,
    aOffset.z + nz * (2.0 + turb)
  );
  float burst = uBass * 4.0 * aSeed;
  pos.xz += normalize(aOffset.xz + 0.001) * burst;

  vec4 mv = modelViewMatrix * vec4(pos, 1.0);
  gl_Position = projectionMatrix * mv;
  float sizeMul = sin(life * 3.14159) * (1.0 + uBass * 1.5);
  gl_PointSize = aSize * sizeMul * 30.0 * uPixelRatio * (1.0 / -mv.z);
}
`;

const fragmentShader = /* glsl */ `
uniform vec3 uColor1;
uniform vec3 uColor2;
uniform float uGlow;
varying float vLife;
varying float vSeed;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  float alpha = smoothstep(0.5, 0.0, d);
  float n = hash(gl_PointCoord * 20.0 + vSeed * 100.0);
  // 提高内部不透明度，让烟雾更"实"
  alpha *= 0.35 + n * 0.4;
  alpha *= sin(vLife * 3.14159);
  vec3 col = mix(uColor1, uColor2, vLife);
  col *= uGlow;
  gl_FragColor = vec4(col, alpha);
}
`;

export function initVizSmoke(): void {
  disposeVizSmoke();
  const qa = currentVizQualityAdapt();
  smokeTotal = Math.floor(MAX_SMOKE * qa.particlesMul);
  geo = new THREE.BufferGeometry();
  const positions = new Float32Array(smokeTotal * 3);
  const seeds = new Float32Array(smokeTotal);
  const sizes = new Float32Array(smokeTotal);
  const offsets = new Float32Array(smokeTotal * 3);
  for (let i = 0; i < smokeTotal; i++) {
    seeds[i] = Math.random();
    sizes[i] = 1.0 + Math.random() * 2.5;
    const ang = Math.random() * Math.PI * 2;
    const r = Math.random() * 8;
    offsets[i * 3] = Math.cos(ang) * r;
    offsets[i * 3 + 1] = 0;
    offsets[i * 3 + 2] = Math.sin(ang) * r;
    positions[i * 3] = 0;
    positions[i * 3 + 1] = 0;
    positions[i * 3 + 2] = 0;
  }
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
  geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  geo.setAttribute('aOffset', new THREE.BufferAttribute(offsets, 3));

  // 用 hue + hueSpread 生成关联双色
  applySmokeColors();
  uniforms.uGlow.value = VIZ_SMOKE_PARAMS.glow;
  uniforms.uSpeed.value = VIZ_SMOKE_PARAMS.speed;

  mat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader,
    fragmentShader,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  points = new THREE.Points(geo, mat);
  points.position.set(0, 4, 0);
  points.geometry.setDrawRange(0, Math.floor(smokeTotal * VIZ_SMOKE_PARAMS.density));
  scene.add(points);
}

export function updateVizSmoke(now: number, _dt: number, data: {
  subBass: number; bass: number; mid: number; highMid: number; brilliance: number;
}): void {
  uniforms.uTime.value = now * 0.001;
  uniforms.uBass.value = data.subBass + data.bass;
  uniforms.uTreble.value = data.brilliance;
  if (points) {
    points.rotation.y = now * 0.00005;
  }
}

export function setSmokeParam(key: keyof SmokeParams, value: number): void {
  VIZ_SMOKE_PARAMS[key] = value;
  if (key === 'glow') {
    uniforms.uGlow.value = value;
  } else if (key === 'density') {
    if (points) points.geometry.setDrawRange(0, Math.floor(smokeTotal * value));
  } else if (key === 'speed') {
    uniforms.uSpeed.value = value;
  } else if (key === 'hue' || key === 'hueSpread') {
    // hue 或 hueSpread 变化都重新计算关联双色
    applySmokeColors();
  }
}

export function applyThemeToVizSmoke(): void {
  // 烟雾保持用户选择的色相
}

export function disposeVizSmoke(): void {
  if (points) {
    scene.remove(points);
    geo?.dispose();
    mat?.dispose();
    points = null;
    geo = null;
    mat = null;
    smokeTotal = 0;
  }
}

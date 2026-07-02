/**
 * vizParticles.ts — 粒子云可视化模式
 *
 * 数千粒子漂浮在空间中，音频驱动运动：
 * - 低频 → 粒子向外扩散
 * - 中频 → 粒子旋转流动
 * - 高频 → 粒子闪烁加速
 *
 * 关键：用 NormalBlending + 小粒子 + 低透明度，避免叠加成白光
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';

let points: THREE.Points | null = null;
let pointsMat: THREE.ShaderMaterial | null = null;
const PARTICLE_COUNT = 6000;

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
  uPixelRatio: { value: window.devicePixelRatio },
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
varying float vElev;
varying float vSeed;

float hash(float n) { return fract(sin(n) * 43758.5453); }

void main() {
  vec3 pos = position;
  float seed = aSeed;

  // 初始位置偏移（让粒子有自然分布）
  vec3 offset = vec3(
    sin(seed * 123.45) * 3.0,
    cos(seed * 67.89) * 3.0,
    sin(seed * 34.56) * 3.0
  );
  pos += offset;

  // 低频 → 向外扩散
  float burst = uSubBass * 3.0 + uBass * 1.5;
  pos += normalize(pos) * burst;

  // 中频 → 旋转流动
  float angle = uTime * (0.2 + uMid * 0.5) + seed * 6.28;
  float radius = length(pos.xz);
  pos.x += cos(angle) * uMid * 1.5;
  pos.z += sin(angle) * uMid * 1.5;
  pos.y += sin(uTime * 0.5 + seed * 10.0) * uMid * 0.8;

  // 高频 → 快速微震动
  float jitter = uTreble * 0.5;
  pos.x += sin(uTime * 15.0 + seed * 50.0) * jitter;
  pos.y += cos(uTime * 12.0 + seed * 40.0) * jitter;
  pos.z += sin(uTime * 18.0 + seed * 60.0) * jitter;

  vElev = burst + uHighMid * 0.5;
  vSeed = seed;

  vec4 mv = modelViewMatrix * vec4(pos, 1.0);
  gl_Position = projectionMatrix * mv;

  // 粒子大小：基础大小 + 音频放大
  float sizeMul = 1.0 + uBass * 0.5 + uTreble * 1.0;
  gl_PointSize = aSize * uPixelRatio * sizeMul * (200.0 / -mv.z);
}
`;

const fragmentShader = /* glsl */ `
uniform vec3 uColor1;
uniform vec3 uColor2;
uniform vec3 uColor3;
varying float vElev;
varying float vSeed;

void main() {
  // 圆形粒子，边缘柔化
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;

  // 中心亮，边缘暗
  float alpha = smoothstep(0.5, 0.1, d);
  alpha *= 0.6; // 降低整体透明度，避免叠加过亮

  // 颜色：根据能量在三种主题色之间混合
  float t1 = clamp(vElev * 0.3, 0.0, 1.0);
  float t2 = clamp(vSeed * 2.0 - 0.5, 0.0, 1.0);
  vec3 col = mix(uColor1, uColor2, t1);
  col = mix(col, uColor3, t2 * 0.3);

  // 高频时粒子更亮
  col += vElev * 0.15;

  gl_FragColor = vec4(col, alpha);
}
`;

export function initVizParticles(): void {
  disposeVizParticles();
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array(PARTICLE_COUNT * 3);
  const sizes = new Float32Array(PARTICLE_COUNT);
  const seeds = new Float32Array(PARTICLE_COUNT);

  for (let i = 0; i < PARTICLE_COUNT; i++) {
    // 球形分布，半径 5~15
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    const r = 5 + Math.random() * 10;
    positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    positions[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta) + 5; // 偏上
    positions[i * 3 + 2] = r * Math.cos(phi);
    sizes[i] = 1.5 + Math.random() * 2.5;
    seeds[i] = Math.random();
  }
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));

  const t = currentTheme();
  // 用主题的核心色/边缘色/涟漪色，而不是暗色的 baseColor
  uniforms.uColor1.value.copy(t.uCoolCore);
  uniforms.uColor2.value.copy(t.uWarmCore);
  uniforms.uColor3.value.copy(t.uRippleColor);

  pointsMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader,
    fragmentShader,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending, // 关键：不用加法混合！
  });
  points = new THREE.Points(geo, pointsMat);
  scene.add(points);
}

export function updateVizParticles(now: number, _dt: number, data: {
  subBass: number; bass: number; lowMid: number; mid: number; highMid: number; presence: number; brilliance: number; air: number;
}): void {
  uniforms.uTime.value = now * 0.001;
  uniforms.uSubBass.value = data.subBass;
  uniforms.uBass.value = data.bass;
  uniforms.uMid.value = data.mid;
  uniforms.uHighMid.value = data.highMid;
  uniforms.uTreble.value = data.brilliance;
  if (points) {
    points.rotation.y = now * 0.00005; // 极慢自转
  }
}

export function applyThemeToVizParticles(): void {
  if (!pointsMat) return;
  const t = currentTheme();
  uniforms.uColor1.value.copy(t.uCoolCore);
  uniforms.uColor2.value.copy(t.uWarmCore);
  uniforms.uColor3.value.copy(t.uRippleColor);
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
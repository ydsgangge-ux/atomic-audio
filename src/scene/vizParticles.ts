/**
 * vizParticles.ts — 粒子云可视化模式
 *
 * 几十万粒子，音频驱动运动：
 * - 低频 → 粒子向外爆发扩散
 * - 中频 → 粒子流动漩涡
 * - 高频 → 粒子高速震动闪烁
 *
 * 简单实现：Points + ShaderMaterial，GPU 计算位移
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';

let points: THREE.Points | null = null;
let pointsMat: THREE.ShaderMaterial | null = null;
const PARTICLE_COUNT = 80000;

const uniforms = {
  uTime: { value: 0 },
  uSubBass: { value: 0 },
  uBass: { value: 0 },
  uSnare: { value: 0 },
  uHighMid: { value: 0 },
  uTreble: { value: 0 },
  uColor1: { value: new THREE.Color() },
  uColor2: { value: new THREE.Color() },
  uPixelRatio: { value: window.devicePixelRatio },
};

const vertexShader = /* glsl */ `
uniform float uTime;
uniform float uSubBass;
uniform float uBass;
uniform float uSnare;
uniform float uHighMid;
uniform float uTreble;
uniform float uPixelRatio;
attribute float aSize;
attribute float aSeed;
varying float vElev;

// 简易 hash
float hash(float n) { return fract(sin(n) * 43758.5453); }

void main() {
  vec3 pos = position;

  // 低频向外爆发
  float burst = uSubBass * 8.0 + uBass * 4.0;
  pos += normalize(pos) * burst * (0.5 + hash(aSeed) * 0.5);

  // 中频漩涡
  float angle = uTime * 0.3 + aSeed * 6.28;
  pos.x += cos(angle) * uSnare * 2.0;
  pos.z += sin(angle) * uSnare * 2.0;

  // 高频震动
  pos += vec3(
    sin(uTime * 20.0 + aSeed * 10.0),
    cos(uTime * 18.0 + aSeed * 8.0),
    sin(uTime * 22.0 + aSeed * 12.0)
  ) * uTreble * 1.5;

  vElev = burst + uHighMid;

  vec4 mv = modelViewMatrix * vec4(pos, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aSize * uPixelRatio * (1.0 + uTreble * 2.0) * (300.0 / -mv.z);
}
`;

const fragmentShader = /* glsl */ `
uniform vec3 uColor1;
uniform vec3 uColor2;
varying float vElev;

void main() {
  // 圆形粒子
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  float alpha = smoothstep(0.5, 0.0, d);
  vec3 col = mix(uColor1, uColor2, clamp(vElev * 0.1, 0.0, 1.0));
  col += vElev * 0.3;
  gl_FragColor = vec4(col, alpha * 0.85);
}
`;

export function initVizParticles(): void {
  disposeVizParticles();
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array(PARTICLE_COUNT * 3);
  const sizes = new Float32Array(PARTICLE_COUNT);
  const seeds = new Float32Array(PARTICLE_COUNT);

  for (let i = 0; i < PARTICLE_COUNT; i++) {
    // 球形分布
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    const r = 8 + Math.random() * 6;
    positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    positions[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
    positions[i * 3 + 2] = r * Math.cos(phi);
    sizes[i] = 1 + Math.random() * 2;
    seeds[i] = Math.random();
  }
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));

  const t = currentTheme();
  uniforms.uColor1.value.copy(t.uBaseColor1);
  uniforms.uColor2.value.copy(t.uBaseColor2);

  pointsMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader,
    fragmentShader,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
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
  uniforms.uSnare.value = data.mid;
  uniforms.uHighMid.value = data.highMid;
  uniforms.uTreble.value = data.brilliance;
  if (points) {
    points.rotation.y = now * 0.0001;
  }
}

export function applyThemeToVizParticles(): void {
  if (!pointsMat) return;
  const t = currentTheme();
  uniforms.uColor1.value.copy(t.uBaseColor1);
  uniforms.uColor2.value.copy(t.uBaseColor2);
}

export function disposeVizParticles(): void {
  if (points) {
    scene.remove(points);
    points.geometry.dispose();
    (points.material as THREE.Material).dispose();
    points = null;
    pointsMat = null;
  }
}

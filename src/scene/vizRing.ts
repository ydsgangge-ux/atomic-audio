/**
 * vizRing.ts — 频谱光环可视化模式
 *
 * 多层同心圆环，每层对应一个频段：
 * - 8 个频段 → 8 层环
 * - 每层环的顶点沿径向随该频段振幅起伏
 * - 整体旋转 + 发光
 *
 * 简单实现：RingGeometry + ShaderMaterial 径向位移
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';

interface RingLayer {
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  freqIndex: number;  // 对应 8 频段中的第几个
}

const rings: RingLayer[] = [];
const RING_COUNT = 8;
const RING_BASE_RADIUS = 6;
const RING_SPACING = 1.8;

const ringUniforms = {
  uTime: { value: 0 },
  uAmplitude: { value: 0 },
  uColor: { value: new THREE.Color() },
  uGlowIntensity: { value: 0.85 },
};

const vertexShader = /* glsl */ `
uniform float uAmplitude;
uniform float uTime;
attribute float aAngle;
varying float vAmp;

void main() {
  vec3 pos = position;
  // 沿径向（XZ 平面）位移
  float radial = uAmplitude * 2.5;
  pos.x += cos(aAngle) * radial;
  pos.z += sin(aAngle) * radial;
  // 上下波动
  pos.y += sin(uTime * 3.0 + aAngle * 4.0) * uAmplitude * 0.5;
  vAmp = uAmplitude;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}
`;

const fragmentShader = /* glsl */ `
uniform vec3 uColor;
uniform float uGlowIntensity;
varying float vAmp;

void main() {
  vec3 col = uColor + vAmp * 0.8;
  col *= (1.0 + uGlowIntensity);
  gl_FragColor = vec4(col, 1.0);
}
`;

export function initVizRing(): void {
  disposeVizRing();
  const t = currentTheme();
  // 8 个频段名（对应 audio.ts 的 8 频段）
  for (let i = 0; i < RING_COUNT; i++) {
    const radius = RING_BASE_RADIUS + i * RING_SPACING;
    const geo = new THREE.RingGeometry(radius, radius + 0.3, 128);
    // 给每个顶点加角度属性
    const angles = new Float32Array(geo.attributes.position.count);
    for (let j = 0; j < angles.length; j++) {
      const x = geo.attributes.position.getX(j);
      const z = geo.attributes.position.getZ(j);
      // RingGeometry 在 XY 平面，旋转到 XZ 后再算角度
      angles[j] = Math.atan2(z, x);
    }
    geo.setAttribute('aAngle', new THREE.BufferAttribute(angles, 1));
    // 旋转到水平面
    geo.rotateX(-Math.PI / 2);

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uAmplitude: { value: 0 },
        uColor: { value: new THREE.Color() },
        uGlowIntensity: { value: t.uGlowIntensity ?? 0.85 },
      },
      vertexShader,
      fragmentShader,
      side: THREE.DoubleSide,
    });
    // 颜色从内到外渐变
    const color = new THREE.Color().lerpColors(t.uBaseColor1, t.uBaseColor2, i / RING_COUNT);
    mat.uniforms.uColor.value.copy(color);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.y = 5;
    scene.add(mesh);
    rings.push({ mesh, mat, freqIndex: i });
  }
}

export function updateVizRing(now: number, _dt: number, data: {
  subBass: number; bass: number; lowMid: number; mid: number;
  highMid: number; presence: number; brilliance: number; air: number;
}): void {
  const freqs = [data.subBass, data.bass, data.lowMid, data.mid, data.highMid, data.presence, data.brilliance, data.air];
  rings.forEach((r, i) => {
    r.mat.uniforms.uTime.value = now * 0.001;
    r.mat.uniforms.uAmplitude.value = freqs[i] ?? 0;
    r.mesh.rotation.y = now * 0.0001 * (i % 2 === 0 ? 1 : -1);
  });
}

export function applyThemeToVizRing(): void {
  if (rings.length === 0) return;
  const t = currentTheme();
  rings.forEach((r, i) => {
    const color = new THREE.Color().lerpColors(t.uBaseColor1, t.uBaseColor2, i / RING_COUNT);
    r.mat.uniforms.uColor.value.copy(color);
    r.mat.uniforms.uGlowIntensity.value = t.uGlowIntensity ?? 0.85;
  });
}

export function disposeVizRing(): void {
  rings.forEach(r => {
    scene.remove(r.mesh);
    r.mesh.geometry.dispose();
    r.mat.dispose();
  });
  rings.length = 0;
}

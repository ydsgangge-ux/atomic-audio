/**
 * vizSphere.ts — 呼吸球可视化模式
 *
 * 一个高频细分球体，顶点随音频起伏：
 * - 低频 → 整体膨胀收缩（像心脏跳动）
 * - 中频 → 表面波动
 * - 高频 → 随机尖刺凸起
 *
 * 简单实现：IcosahedronGeometry 高细分 + ShaderMaterial 顶点位移
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';

let sphereMesh: THREE.Mesh | null = null;
let sphereMat: THREE.ShaderMaterial | null = null;

const sphereUniforms = {
  uTime: { value: 0 },
  uSubBass: { value: 0 },
  uBass: { value: 0 },
  uSnare: { value: 0 },
  uHighMid: { value: 0 },
  uTreble: { value: 0 },
  uBaseColor1: { value: new THREE.Color() },
  uBaseColor2: { value: new THREE.Color() },
  uGlowIntensity: { value: 0.85 },
};

const vertexShader = /* glsl */ `
uniform float uTime;
uniform float uSubBass;
uniform float uBass;
uniform float uHighMid;
uniform float uTreble;
varying vec3 vNormal;
varying float vElev;

// 简易 hash 噪声
float hash(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}

void main() {
  vec3 pos = position;
  vec3 n = normalize(position);

  // 低频整体膨胀（呼吸）
  float breath = uSubBass * 0.4 + uBass * 0.2;
  // 中频表面波动
  float wave = sin(uTime * 2.0 + pos.y * 4.0) * uHighMid * 0.1;
  // 高频随机尖刺
  float spike = hash(pos * 8.0 + uTime * 0.1) * uTreble * 0.3;

  float disp = breath + wave + spike;
  pos += n * disp;

  vNormal = normalize(normalMatrix * n);
  vElev = disp;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}
`;

const fragmentShader = /* glsl */ `
uniform vec3 uBaseColor1;
uniform vec3 uBaseColor2;
uniform float uGlowIntensity;
varying vec3 vNormal;
varying float vElev;

void main() {
  // 视角边缘发光
  float fresnel = pow(1.0 - abs(dot(vNormal, vec3(0.0, 0.0, 1.0))), 2.0);
  vec3 col = mix(uBaseColor1, uBaseColor2, vElev * 2.0 + 0.5);
  col += fresnel * uGlowIntensity;
  // 高频尖刺更亮
  col += smoothstep(0.2, 0.5, vElev) * 0.8;
  gl_FragColor = vec4(col, 1.0);
}
`;

export function initVizSphere(): void {
  disposeVizSphere();
  const geo = new THREE.IcosahedronGeometry(10, 20);  // 高细分球体
  const t = currentTheme();
  sphereUniforms.uBaseColor1.value.copy(t.uBaseColor1);
  sphereUniforms.uBaseColor2.value.copy(t.uBaseColor2);
  sphereUniforms.uGlowIntensity.value = t.uGlowIntensity ?? 0.85;
  sphereMat = new THREE.ShaderMaterial({
    uniforms: sphereUniforms,
    vertexShader,
    fragmentShader,
  });
  sphereMesh = new THREE.Mesh(geo, sphereMat);
  sphereMesh.position.set(0, 8, 0);
  scene.add(sphereMesh);
}

export function updateVizSphere(now: number, _dt: number, data: {
  subBass: number; bass: number; lowMid: number; mid: number; highMid: number; presence: number; brilliance: number; air: number;
}): void {
  sphereUniforms.uTime.value = now * 0.001;
  sphereUniforms.uSubBass.value = data.subBass;
  sphereUniforms.uBass.value = data.bass;
  sphereUniforms.uSnare.value = data.mid;
  sphereUniforms.uHighMid.value = data.highMid;
  sphereUniforms.uTreble.value = data.brilliance;
  if (sphereMesh) {
    sphereMesh.rotation.y = now * 0.0002;
    sphereMesh.rotation.x = now * 0.0001;
  }
}

export function applyThemeToVizSphere(): void {
  if (!sphereMat) return;
  const t = currentTheme();
  sphereUniforms.uBaseColor1.value.copy(t.uBaseColor1);
  sphereUniforms.uBaseColor2.value.copy(t.uBaseColor2);
  sphereUniforms.uGlowIntensity.value = t.uGlowIntensity ?? 0.85;
}

export function disposeVizSphere(): void {
  if (sphereMesh) {
    scene.remove(sphereMesh);
    sphereMesh.geometry.dispose();
    (sphereMesh.material as THREE.Material).dispose();
    sphereMesh = null;
    sphereMat = null;
  }
}

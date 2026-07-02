/**
 * vizSphere.ts — 玻璃球 + 水漩涡可视化模式
 *
 * 效果：
 * - 外层：透明玻璃球壳（Fresnel 反射 + 折射）
 * - 内层：水体填充，中心有漩涡随音频转动
 * - 低频 → 漩涡旋转速度加快
 * - 中频 → 水面波动增强
 * - 高频 → 水花飞溅效果
 *
 * 实现：单层球体 + ShaderMaterial，片元着色器用 raymarching
 * 模拟玻璃球内的水体和漩涡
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
  uMid: { value: 0 },
  uHighMid: { value: 0 },
  uTreble: { value: 0 },
  uBaseColor1: { value: new THREE.Color() },
  uBaseColor2: { value: new THREE.Color() },
  uGlowIntensity: { value: 0.85 },
  uRippleColor: { value: new THREE.Color() },
};

const vertexShader = /* glsl */ `
varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec3 vViewDir;

void main() {
  vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
  vNormal = normalize(normalMatrix * normal);
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  vViewDir = normalize(-mvPosition.xyz);
  gl_Position = projectionMatrix * mvPosition;
}
`;

const fragmentShader = /* glsl */ `
uniform float uTime;
uniform float uSubBass;
uniform float uBass;
uniform float uMid;
uniform float uHighMid;
uniform float uTreble;
uniform vec3 uBaseColor1;
uniform vec3 uBaseColor2;
uniform float uGlowIntensity;
uniform vec3 uRippleColor;

varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec3 vViewDir;

// ─ 简易 3D 噪声 ──
float noise(vec3 p) {
  return sin(p.x * 1.5) * sin(p.y * 1.7 + 0.3) * sin(p.z * 1.3 + 0.7) * 0.5
       + sin(p.x * 2.3 + p.y * 1.1) * 0.3
       + sin(p.z * 1.9 - p.x * 0.7) * 0.2;
}

// ── 漩涡扭曲函数 ──
vec3 vortexDistort(vec3 p, float strength, float speed) {
  float angle = atan(p.x, p.z);
  float dist = length(p.xz);
  float twist = angle + uTime * speed * (1.0 + uBass * 2.0) / (dist + 0.3);
  float x = cos(twist) * dist;
  float z = sin(twist) * dist;
  float yShift = sin(twist * 2.0 + uTime * speed) * strength * 0.3;
  return vec3(x, p.y + yShift, z);
}

void main() {
  vec3 N = normalize(vNormal);
  vec3 V = normalize(vViewDir);

  // ─ Fresnel 效应（玻璃边缘发光）──
  float fresnel = pow(1.0 - abs(dot(N, V)), 2.5);

  // ── 玻璃球壳颜色 
  vec3 glassColor = mix(uBaseColor1, uBaseColor2, fresnel);
  glassColor += fresnel * uGlowIntensity * 0.5;

  // 球体内的位置（归一化到 -1~1）
  vec3 localPos = vWorldPos / 10.0;

  // ─ 水面高度：水只装 2/3（y < 0.3 的区域有水）──
  float waterLevel = 0.3;
  float isWater = step(localPos.y, waterLevel);

  // ─ 水体渲染 ──
  vec3 waterColor = vec3(0.05, 0.15, 0.25);

  // 漩涡扭曲（只在水里）
  float vortexStrength = 0.5 + uMid * 1.5;
  float vortexSpeed = 1.0 + uBass * 3.0;
  vec3 twistedPos = vortexDistort(localPos, vortexStrength, vortexSpeed);

  // 水体噪声纹理
  float waterNoise = noise(twistedPos * 3.0 + uTime * 0.5) * 0.5 + 0.5;
  waterNoise += noise(twistedPos * 5.0 - uTime * 0.3) * 0.3;

  // 音频驱动的水体颜色变化
  vec3 waterTint = mix(
    vec3(0.05, 0.2, 0.4),
    uRippleColor,
    uBass * 0.6 + uHighMid * 0.4
  );

  waterColor = waterTint * (0.5 + waterNoise * 0.5);

  // 高频 → 水花飞溅（亮斑）
  float sparkle = noise(twistedPos * 8.0 + uTime * 2.0);
  waterColor += vec3(1.0) * smoothstep(0.7, 0.9, sparkle) * uTreble * 0.4;

  // 水面波动边缘（水面附近 y ≈ waterLevel）
  float surfaceWave = smoothstep(waterLevel - 0.05, waterLevel, localPos.y);
  float surfaceFoam = noise(vec3(localPos.x * 5.0, 0.0, localPos.z * 5.0) + uTime * 1.5) * 0.5 + 0.5;
  surfaceFoam *= smoothstep(waterLevel, waterLevel - 0.08, localPos.y);

  // ── 混合：水 + 玻璃 ──
  // 有水区域：水色 + 玻璃 Fresnel
  // 无水区域：纯玻璃（透明感）
  vec3 finalColor;
  if (isWater > 0.5) {
    // 水下：水色为主，边缘玻璃光
    finalColor = mix(waterColor * 0.7, glassColor, fresnel * 0.5);
    // 水面泡沫
    finalColor += vec3(0.8, 0.9, 1.0) * surfaceFoam * 0.3;
  } else {
    // 水上：透明玻璃，只有 Fresnel 边缘光
    finalColor = glassColor * 0.3; // 很淡的玻璃色
    finalColor += fresnel * uRippleColor * 0.4;
  }

  // 增加整体亮度
  finalColor += uGlowIntensity * 0.15;

  // 边缘光晕
  finalColor += fresnel * uRippleColor * 0.3;

  gl_FragColor = vec4(finalColor, 1.0);
}
`;

export function initVizSphere(): void {
  disposeVizSphere();

  const t = currentTheme();
  sphereUniforms.uBaseColor1.value.copy(t.uBaseColor1);
  sphereUniforms.uBaseColor2.value.copy(t.uBaseColor2);
  sphereUniforms.uGlowIntensity.value = t.uGlowIntensity ?? 0.85;
  sphereUniforms.uRippleColor.value.copy(t.uRippleColor);

  // 中等细分球体（raymarching 在片元着色器，不需要太高几何细分）
  const geo = new THREE.IcosahedronGeometry(10, 12);

  sphereMat = new THREE.ShaderMaterial({
    uniforms: sphereUniforms,
    vertexShader,
    fragmentShader,
    transparent: true,
    side: THREE.FrontSide,
    depthWrite: true,
  });

  sphereMesh = new THREE.Mesh(geo, sphereMat);
  sphereMesh.position.set(0, 8, 0);
  scene.add(sphereMesh);
}

export function updateVizSphere(
  _now: number,
  _dt: number,
  data: { subBass: number; bass: number; mid: number; highMid: number; brilliance: number }
): void {
  if (!sphereMat) return;
  sphereMat.uniforms.uTime.value = _now * 0.001;
  sphereMat.uniforms.uSubBass.value = data.subBass;
  sphereMat.uniforms.uBass.value = data.bass;
  sphereMat.uniforms.uMid.value = data.mid;
  sphereMat.uniforms.uHighMid.value = data.highMid;
  sphereMat.uniforms.uTreble.value = data.brilliance;
}

export function applyThemeToVizSphere(): void {
  if (!sphereMat) return;
  const t = currentTheme();
  sphereMat.uniforms.uBaseColor1.value.copy(t.uBaseColor1);
  sphereMat.uniforms.uBaseColor2.value.copy(t.uBaseColor2);
  sphereMat.uniforms.uGlowIntensity.value = t.uGlowIntensity ?? 0.85;
  sphereMat.uniforms.uRippleColor.value.copy(t.uRippleColor);
}

export function disposeVizSphere(): void {
  if (sphereMesh) {
    scene.remove(sphereMesh);
    sphereMesh.geometry.dispose();
    if (Array.isArray(sphereMesh.material)) sphereMesh.material.forEach(m => m.dispose());
    else sphereMesh.material.dispose();
    sphereMesh = null;
  }
  sphereMat = null;
}
/**
 * vizKaleidoscope.ts — 万花筒可视化模式
 *
 * 全屏 Shader 实现音频驱动万花筒：
 * - 径向对称折叠（4~16 段）+ 镜像
 * - 多层图案叠加：旋转星形 + 同心圆环 + 放射线 + 曼陀罗装饰点
 * - 低频 → 整体缩放脉冲
 * - 中频 → 对称数变化 + 旋转速度
 * - 高频 → 颜色饱和度 + 细节复杂度
 */
import * as THREE from 'three';
import { scene, camera, camState } from './sceneSetup.js';
import { currentTheme } from './themes.js';

export interface KaleidoscopeParams {
  symmetry: number;   // 对称段数 4~16
  rotationSpeed: number; // 旋转速度
  complexity: number;    // 图案复杂度
  glow: number;          // 发光强度
}

export const VIZ_KAL_PARAMS: KaleidoscopeParams = {
  symmetry: 8,
  rotationSpeed: 0.5,
  complexity: 1.0,
  glow: 1.2,
};

let kalMat: THREE.ShaderMaterial | null = null;
let kalMesh: THREE.Mesh | null = null;
let kalOrthoCam: THREE.OrthographicCamera | null = null;
let savedCam: { perspective: THREE.PerspectiveCamera; distance: number; elevation: number; autoSpin: number } | null = null;

const kalUniforms = {
  uTime: { value: 0 },
  uSymmetry: { value: 8 },
  uRotationSpeed: { value: 0.5 },
  uComplexity: { value: 1.0 },
  uGlow: { value: 1.2 },
  uBass: { value: 0 },
  uMid: { value: 0 },
  uTreble: { value: 0 },
  uColor1: { value: new THREE.Color() },
  uColor2: { value: new THREE.Color() },
  uColor3: { value: new THREE.Color() },
};

const vertexShader = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const fragmentShader = /* glsl */ `
uniform float uTime;
uniform float uSymmetry;
uniform float uRotationSpeed;
uniform float uComplexity;
uniform float uGlow;
uniform float uBass;
uniform float uMid;
uniform float uTreble;
uniform vec3 uColor1;
uniform vec3 uColor2;
uniform vec3 uColor3;
varying vec2 vUv;

#define PI 3.14159265359

// 极坐标
vec2 toPolar(vec2 p) {
  float r = length(p);
  float a = atan(p.y, p.x);
  return vec2(r, a);
}

// 万花筒折叠：将 UV 折叠到单个扇区并镜像
vec2 kaleidoscopeFold(vec2 uv, float segments) {
  float angle = 2.0 * PI / segments;
  vec2 polar = toPolar(uv);
  float a = mod(polar.y, angle);
  if (a > angle * 0.5) a = angle - a;
  return vec2(polar.x, a);
}

// 旋转星形图案
float starPattern(vec2 p, float points, float inner, float outer) {
  vec2 polar = toPolar(p);
  float halfAngle = PI / points;
  float a = mod(polar.y, halfAngle * 2.0);
  float edge = mix(inner, outer, smoothstep(0.0, halfAngle, abs(a - halfAngle)));
  return smoothstep(edge - 0.04, edge + 0.04, polar.x);
}

// 同心圆环
float ringPattern(vec2 p, float spacing) {
  float r = length(p);
  float rings = mod(r * spacing, 1.0);
  return smoothstep(0.02, 0.0, abs(rings - 0.5));
}

// 放射线
float radialLines(vec2 p, float count) {
  vec2 polar = toPolar(p);
  float lines = mod(polar.y * count / (2.0 * PI), 1.0);
  return smoothstep(0.025, 0.0, abs(lines - 0.5));
}

// 曼陀罗装饰点（展开循环避免动态 bound）
float mandalaDots(vec2 p, float count, float radius) {
  float angle = 2.0 * PI / count;
  float dots = 0.0;
  for (int i = 0; i < 12; i++) {
    float fi = float(i);
    float a = fi * angle;
    vec2 center = vec2(cos(a), sin(a)) * radius;
    float d = distance(p, center);
    dots += smoothstep(0.07, 0.0, d) * step(fi, count - 0.5);
  }
  return dots;
}

// 分形噪声近似
float fractalNoise(vec2 p) {
  float n = 0.0;
  float amp = 1.0;
  float freq = 1.0;
  n += amp * sin(p.x * freq + p.y * freq * 0.7) * cos(p.y * freq - p.x * freq * 0.3);
  amp *= 0.5; freq *= 2.0;
  n += amp * sin(p.x * freq + p.y * freq * 0.7) * cos(p.y * freq - p.x * freq * 0.3);
  amp *= 0.5; freq *= 2.0;
  n += amp * sin(p.x * freq + p.y * freq * 0.7) * cos(p.y * freq - p.x * freq * 0.3);
  return n * 0.5 + 0.5;
}

void main() {
  // 中心归一化 UV
  vec2 uv = (vUv - 0.5) * 2.0;
  
  // 时间驱动的旋转
  float rotAngle = uTime * uRotationSpeed;
  float ca = cos(rotAngle);
  float sa = sin(rotAngle);
  uv = mat2(ca, -sa, sa, ca) * uv;
  
  // 低频脉冲缩放
  float scale = 1.0 + uBass * 0.3;
  uv /= scale;
  
  // 万花筒折叠
  vec2 folded = kaleidoscopeFold(uv, uSymmetry);
  vec2 p = folded;
  
  // 多层图案叠加
  float pattern = 0.0;
  
  // 层1：旋转星形（受中频驱动）
  float starPts = floor(uSymmetry * 0.5 + uMid * 2.0);
  starPts = max(3.0, min(12.0, starPts));
  float star = starPattern(p, starPts, 0.2 + uBass * 0.1, 0.8 + uMid * 0.3);
  pattern += star * 0.6;
  
  // 层2：同心圆环（受高频驱动复杂度）
  float ringSpacing = 3.0 + uMid * 2.0;
  float rings = ringPattern(p, ringSpacing);
  pattern += rings * 0.4;
  
  // 层3：放射线
  float lines = radialLines(p, uSymmetry * 2.0);
  pattern += lines * 0.3;
  
  // 层4：曼陀罗装饰点
  float dotRadius = 0.4 + uBass * 0.2;
  float dots = mandalaDots(p, uSymmetry, dotRadius);
  pattern += dots * 0.5;
  
  // 层5：背景分形纹理
  float noise = fractalNoise(p * (2.0 + uComplexity)) * uTreble * 0.3;
  pattern += noise;
  
  // 颜色混合：三层渐变
  vec3 color = mix(uColor1, uColor2, pattern * 0.5 + uBass * 0.3);
  color = mix(color, uColor3, uTreble * 0.4 + pattern * 0.2);
  
  // 发光效果
  float brightness = 1.0 + uGlow * 0.5 + uBass * 0.8;
  color *= brightness;
  
  // 中心高光
  float centerDist = length(uv);
  float centerGlow = exp(-centerDist * 3.0) * (1.0 + uBass * 0.5);
  color += vec3(1.0, 0.95, 0.8) * centerGlow * 0.8;
  
  // 边缘暗角
  float vignette = 1.0 - smoothstep(0.6, 1.2, length(vUv - 0.5) * 2.0);
  color *= vignette;
  
  gl_FragColor = vec4(color, 1.0);
}
`;

export function initVizKaleidoscope(): void {
  disposeVizKaleidoscope();
  const t = currentTheme();
  
  kalUniforms.uColor1.value.copy(t.uBaseColor1 || new THREE.Color(0x00ff88));
  kalUniforms.uColor2.value.copy(t.uBaseColor2 || new THREE.Color(0x0088ff));
  kalUniforms.uColor3.value.copy(t.uCoolCore || new THREE.Color(0xff00ff));
  kalUniforms.uSymmetry.value = VIZ_KAL_PARAMS.symmetry;
  kalUniforms.uRotationSpeed.value = VIZ_KAL_PARAMS.rotationSpeed;
  kalUniforms.uComplexity.value = VIZ_KAL_PARAMS.complexity;
  kalUniforms.uGlow.value = VIZ_KAL_PARAMS.glow;
  
  kalMat = new THREE.ShaderMaterial({
    uniforms: kalUniforms,
    vertexShader,
    fragmentShader,
    side: THREE.DoubleSide,
  });
  
  // 全屏平面：用正交相机确保完美覆盖
  const geo = new THREE.PlaneGeometry(2, 2);
  kalMesh = new THREE.Mesh(geo, kalMat);
  kalMesh.frustumCulled = false;
  kalMesh.renderOrder = 999;
  scene.add(kalMesh);
  
  // 保存透视相机状态，切换到正交相机
  savedCam = {
    perspective: camera,
    distance: camState.distance,
    elevation: camState.elevation,
    autoSpin: camState.autoSpin,
  };
  
  // 创建正交相机覆盖全屏
  const aspect = window.innerWidth / window.innerHeight;
  const frustum = 1;
  kalOrthoCam = new THREE.OrthographicCamera(
    -frustum * aspect, frustum * aspect,
    frustum, -frustum,
    0.1, 10
  );
  kalOrthoCam.position.z = 1;
  
  // 替换全局 camera 引用
  (globalThis as any).__kalCamera = kalOrthoCam;
}

export function updateVizKaleidoscope(_now: number, dt: number, data: { colMag?: Float32Array; subBass: number; bass: number; mid: number; legacyTreble: number }): void {
  if (!kalMat || !kalMesh) return;
  
  const time = _now * 0.001;
  kalMat.uniforms.uTime.value = time;
  
  // 音频频段映射
  const bass = Math.min(1, data.subBass + data.bass);
  const mid = data.mid;
  const treble = data.legacyTreble;
  
  kalMat.uniforms.uBass.value = bass;
  kalMat.uniforms.uMid.value = mid;
  kalMat.uniforms.uTreble.value = treble;
  
  // 对称数随中频动态变化（平滑插值）
  const targetSymmetry = VIZ_KAL_PARAMS.symmetry + mid * 4;
  kalMat.uniforms.uSymmetry.value = THREE.MathUtils.lerp(
    kalMat.uniforms.uSymmetry.value,
    targetSymmetry,
    dt / 1000 * 2
  );
}

export function applyThemeToVizKaleidoscope(): void {
  if (!kalMat) return;
  const t = currentTheme();
  kalMat.uniforms.uColor1.value.copy(t.uBaseColor1 || new THREE.Color(0x00ff88));
  kalMat.uniforms.uColor2.value.copy(t.uBaseColor2 || new THREE.Color(0x0088ff));
  kalMat.uniforms.uColor3.value.copy(t.uCoolCore || new THREE.Color(0xff00ff));
}

export function disposeVizKaleidoscope(): void {
  if (kalMesh) {
    scene.remove(kalMesh);
    kalMesh.geometry.dispose();
    kalMesh = null;
  }
  if (kalMat) {
    kalMat.dispose();
    kalMat = null;
  }
  kalOrthoCam = null;
  savedCam = null;
  delete (globalThis as any).__kalCamera;
}

export function setKalParam(key: keyof KaleidoscopeParams, value: number): void {
  VIZ_KAL_PARAMS[key] = value;
  if (key === 'symmetry' && kalMat) {
    kalMat.uniforms.uSymmetry.value = value;
  }
  if (key === 'rotationSpeed' && kalMat) {
    kalMat.uniforms.uRotationSpeed.value = value;
  }
  if (key === 'complexity' && kalMat) {
    kalMat.uniforms.uComplexity.value = value;
  }
  if (key === 'glow' && kalMat) {
    kalMat.uniforms.uGlow.value = value;
  }
}

/** 获取万花筒正交相机（渲染循环中切换用） */
export function getKalOrthoCamera(): THREE.OrthographicCamera | null {
  return kalOrthoCam;
}

/** 恢复透视相机 */
export function restorePerspectiveCamera(): void {
  if (savedCam) {
    camState.distance = savedCam.distance;
    camState.elevation = savedCam.elevation;
    camState.autoSpin = savedCam.autoSpin;
  }
}

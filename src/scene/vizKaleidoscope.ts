/**
 * vizKaleidoscope.ts — 万花筒可视化模式（璀璨折射版）
 *
 * 全屏 Shader 实现音频驱动万花筒：
 * - 双层径向对称折叠（不同对称数 → 复杂折射流动）
 * - 从里到外的彩虹光谱折射（HSV 连续色谱）
 * - 中心耀眼核心 + 暖白光晕 → 外缘彩虹光环
 * - 放射光束 / 棱镜细丝 / 同心璀璨环 / 玻璃碎片 / 闪烁星屑
 * - HDR 色调映射保留高光璀璨感
 * - 低频 → 核心爆发 + 整体脉冲
 * - 中频 → 同心环密度
 * - 高频 → 棱镜细丝强度 + 星屑密度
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
#define TAU 6.28318530718

// 极坐标
vec2 toPolar(vec2 p) {
  float r = length(p);
  float a = atan(p.y, p.x);
  return vec2(r, a);
}

// 万花筒折叠
vec2 kaleidoscopeFold(vec2 uv, float segments) {
  float angle = TAU / segments;
  vec2 polar = toPolar(uv);
  float a = mod(polar.y, angle);
  if (a > angle * 0.5) a = angle - a;
  return vec2(polar.x, a);
}

// HSV → RGB
vec3 hsv2rgb(vec3 c) {
  vec4 K = vec4(1.0, 2.0/3.0, 1.0/3.0, 3.0);
  vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
  return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}

// 虹彩光谱：基于角度+半径生成连续彩虹
vec3 spectrum(float t) {
  return hsv2rgb(vec3(fract(t), 0.85, 1.0));
}

// hash 噪声
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

// 闪烁星点
float sparkles(vec2 p, float density) {
  vec2 cell = floor(p * 80.0);
  float h = hash21(cell);
  float pulse = 0.5 + 0.5 * sin(uTime * 4.0 + h * TAU * 4.0);
  float tw = step(1.0 - density * 0.15, h) * pulse;
  vec2 f = fract(p * 80.0) - 0.5;
  float d = length(f);
  return tw * smoothstep(0.15, 0.0, d) * 2.0;
}

void main() {
  vec2 uv = (vUv - 0.5) * 2.0;
  float r0 = length(uv);

  // 双向旋转（内外反向）产生折射流动感
  float rot1 = uTime * uRotationSpeed;
  float rot2 = -uTime * uRotationSpeed * 0.6;
  float ca1 = cos(rot1), sa1 = sin(rot1);
  float ca2 = cos(rot2), sa2 = sin(rot2);
  vec2 uv1 = mat2(ca1, -sa1, sa1, ca1) * uv;
  vec2 uv2 = mat2(ca2, -sa2, sa2, ca2) * uv;

  // 低频脉冲缩放
  float pulse = 1.0 + uBass * 0.35;
  uv1 /= pulse;
  uv2 /= pulse;

  // 两层万花筒折叠（不同对称数 → 更复杂折射）
  vec2 p1 = kaleidoscopeFold(uv1, uSymmetry);
  vec2 p2 = kaleidoscopeFold(uv2, max(4.0, uSymmetry * 0.5));

  float r1 = p1.x;
  float a1 = p1.y;
  float r2 = p2.x;
  float a2 = p2.y;

  // ====== 璀璨折射颜色层 ======
  // 核心：从内到外的彩虹色环 + 角度色谱折射
  vec3 col = vec3(0.0);

  // 层1：彩虹折射环（沿半径渐变 + 角度偏移）
  float hue1 = r1 * 0.6 - uTime * 0.05 + a1 / TAU * 0.5;
  vec3 rainbow1 = spectrum(hue1);

  // 层2：反向流动彩虹
  float hue2 = r2 * 0.45 + uTime * 0.08 + a2 / TAU * 0.6;
  vec3 rainbow2 = spectrum(hue2 + 0.33);

  // 层3：高频棱镜细丝（细密折射线）
  float prismLines = sin(r1 * (30.0 + uComplexity * 10.0) + a1 * uSymmetry + uTime * 2.0);
  prismLines = pow(max(0.0, prismLines), 6.0);
  vec3 prism = spectrum(hue1 + 0.5) * prismLines * (1.5 + uTreble * 2.0);

  // 层4：放射光束（从中心射出）
  float beamCount = uSymmetry * 2.0;
  float beams = pow(max(0.0, sin(a1 * beamCount)), 12.0);
  float beamFalloff = exp(-r1 * 1.5);
  vec3 beamColor = spectrum(hue1 + 0.15) * beams * beamFalloff * 2.5;

  // 层5：同心璀璨环（亮带）
  float ringPos = r1 * (6.0 + uMid * 3.0);
  float rings = smoothstep(0.04, 0.0, abs(fract(ringPos + uTime * 0.3) - 0.5));
  vec3 ringColor = spectrum(hue1 + 0.4) * rings * 1.8;

  // 层6：分形玻璃碎片
  float facets = sin(r1 * 12.0 + a1 * 8.0) * cos(r2 * 10.0 - a2 * 6.0 + uTime);
  facets = abs(facets);
  facets = pow(facets, 3.0);
  vec3 facetColor = spectrum(hue1 + facets * 0.3) * facets * 1.2;

  // 主题色调融入
  vec3 themeMix = mix(uColor1, uColor2, r1);
  themeMix = mix(themeMix, uColor3, a1 / (PI / uSymmetry));

  // ====== 合成 ======
  col += rainbow1 * 0.35;
  col += rainbow2 * 0.25;
  col += prism;
  col += beamColor;
  col += ringColor;
  col += facetColor;
  col = mix(col, col * themeMix + themeMix * 0.3, 0.35);

  // ====== 中心耀眼核心 ======
  float core = exp(-r0 * 4.5) * (3.0 + uBass * 4.0);
  vec3 coreColor = mix(vec3(1.0, 0.95, 0.85), spectrum(uTime * 0.1), 0.4);
  col += coreColor * core;

  // 内层光晕（暖白 → 彩虹过渡）
  float innerGlow = exp(-r0 * 1.8) * (1.0 + uBass * 1.5);
  col += spectrum(r0 * 0.8 + uTime * 0.05) * innerGlow * 0.8;

  // ====== 闪烁星屑（璀璨颗粒）======
  float sparkDensity = 1.0 + uTreble * 3.0 + uComplexity;
  col += spectrum(hash21(floor(uv * 50.0)) + uTime * 0.1) * sparkles(uv, sparkDensity) * 1.5;

  // ====== 外缘彩虹环（折射出的彩色光晕）======
  float outerRing = smoothstep(0.85, 0.95, r0) - smoothstep(0.97, 1.05, r0);
  col += spectrum(r0 * 1.5 + uTime * 0.2) * outerRing * 2.5;

  // ====== 整体增亮 ======
  col *= uGlow;
  col *= 1.0 + uBass * 0.6;

  // HDR 色调映射（保留高光璀璨感）
  col = col / (1.0 + col * 0.4);
  col = pow(col, vec3(0.85));

  // 边缘柔和暗角
  float vignette = 1.0 - smoothstep(0.7, 1.25, r0);
  col *= mix(0.85, 1.0, vignette);

  gl_FragColor = vec4(col, 1.0);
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

/**
 * vizKaleidoMotion.ts — 运动万花筒 / 螺旋吸入 音频反应可视化
 *
 * 在 vizKaleido 基础上强化"运动错觉"：
 *  1. 背景图案可切换 4 种：同心环 / 螺旋涡纹 / 放射棋盘 / 硬边锯齿螺旋
 *     后三种把角度和半径耦合，旋转时产生强烈的"吸入/甩出"视觉错觉
 *  2. spiralTwist 控制螺旋缠绕圈数，越大错觉越强烈
 *  3. 保留水晶爆炸针状光线 + 中心爆闪 + 鼓点震动
 *  4. 全屏挂载：plane 作为 camera 子节点，每帧根据 camera.fov/aspect 动态缩放
 */
import * as THREE from 'three';
import { scene, camera, dynamicsState } from './sceneSetup.js';
import { currentTheme } from './themes.js';

export interface KaleidoMotionParams {
  segments: number;    // 万花筒对称重数 (6~16)
  speed: number;       // 基础旋转速度 (0~2)
  glow: number;        // 整体亮度 (0.2~2)
  density: number;     // 背景符文密度 (0.5~2)
  hueBase: number;     // 中心水晶基础色相 0~1
  patternMode: number; // 背景图案：0同心环 1螺旋涡纹 2放射棋盘 3硬边锯齿螺旋
  spiralTwist: number; // 螺旋缠绕圈数 (1~8)
}

export const VIZ_KALEIDO_MOTION_PARAMS: KaleidoMotionParams = {
  segments: 10,
  speed: 1.0,
  glow: 1.0,
  density: 1.0,
  hueBase: 0.28,
  patternMode: 1,
  spiralTwist: 3.0,
};

// ── 场景节点 ──
let planeMesh: THREE.Mesh | null = null;
let mat: THREE.ShaderMaterial | null = null;

// ── 运动状态 ──
let rotation = 0;
let kick = 0;
let prevBass = 0;
const PLANE_DIST = 2.0;

// =================================================================
//  GLSL
// =================================================================
const vs = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const fs = /* glsl */`
precision highp float;
uniform float uTime;
uniform float uGlow;
uniform float uBass;
uniform float uMid;
uniform float uTreble;
uniform float uKick;
uniform float uSegments;
uniform float uRotation;
uniform float uDensity;
uniform float uHueBase;
uniform float uPatternMode;
uniform float uSpiralTwist;
uniform vec3  uColor1;
uniform vec3  uColor2;
varying vec2 vUv;

#define PI  3.14159265
#define TAU 6.2831853

vec3 hsv2rgb(vec3 c) {
  vec4 K = vec4(1.0, 2.0/3.0, 1.0/3.0, 3.0);
  vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
  return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}

float hash1(float n) {
  return fract(sin(n * 91.345) * 47453.5453);
}

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float diamondOutline(vec2 p, float size, float thickness) {
  float d = abs(p.x) + abs(p.y) - size;
  return smoothstep(thickness, 0.0, abs(d));
}

// ── 背景图案（多选一）──
// 模式1/3 把角度和半径耦合成螺旋，转动时产生强烈的"吸入/甩出"视觉错觉
float bgPattern(float theta, float r, float mode, float time, float twist, float density) {
  float v = 0.0;
  if (mode < 0.5) {
    // 0：同心环（经典，静态感强）
    float freq = 14.0 * density;
    float phase = fract(r * freq - time * 0.15);
    v = smoothstep(0.06, 0.0, abs(phase - 0.5) * 2.0 - 0.86);
  } else if (mode < 1.5) {
    // 1：螺旋涡纹（角度+半径耦合，旋转时有强烈吸入/甩出错觉，推荐）
    float freq = 10.0 * density;
    float spiral = fract(theta / TAU * twist + r * freq - time * 0.25);
    v = smoothstep(0.5, 0.46, abs(spiral - 0.5));
  } else if (mode < 2.5) {
    // 2：放射棋盘（半径格 x 角度格交错，像转动的风车格）
    float rf = floor(r * 8.0 * density);
    float af = floor(theta / (TAU / (twist * 2.0)));
    v = mod(rf + af, 2.0);
    v *= smoothstep(0.02, 0.5, r);
  } else {
    // 3：硬边锯齿螺旋（op-art 风格，错觉最强烈，也最晃眼）
    float freq = 9.0 * density;
    float spiral = fract(theta / TAU * twist + r * freq - time * 0.3);
    v = step(0.5, spiral);
  }
  return v;
}

// ── 分区随机长度针状光线 ──
vec3 rayLayer(
  float theta, float r, float sectorCount, float baseLen, float lenVar,
  float width, float twinkleSpeed, float time, float energy, vec3 color
) {
  float sector = TAU / sectorCount;
  float idx = floor(theta / sector);
  float rnd  = hash1(idx);
  float rnd2 = hash1(idx + 71.13);
  float flick = 0.4 + 0.6 * (0.5 + 0.5 * sin(time * twinkleSpeed + rnd2 * TAU));

  float len = baseLen + lenVar * rnd * flick + energy * lenVar * 0.8;
  float localAngle = theta - (idx + 0.5) * sector;

  // RGB 通道用略微不同宽度做色散描边（模拟玻璃折射的虹彩边）
  float mR = smoothstep(width * 1.18, width * 0.1, abs(localAngle));
  float mG = smoothstep(width * 1.00, width * 0.1, abs(localAngle));
  float mB = smoothstep(width * 0.82, width * 0.1, abs(localAngle));

  float fade = 1.0 - smoothstep(len * 0.55, len, r);

  vec3 rayCol = vec3(mR, mG, mB) * fade * flick;
  return color * rayCol;
}

void main() {
  vec2 uv = vUv * 2.0 - 1.0;

  float r = length(uv);
  float theta = atan(uv.y, uv.x) + uRotation;

  // ── 万花筒折叠：N 重镜像对称 ──
  float segAngle = TAU / uSegments;
  float foldedTheta = mod(theta, segAngle);
  foldedTheta = abs(foldedTheta - segAngle * 0.5);

  vec3 col = vec3(0.0);
  float energy = uBass * 0.7 + uKick * 1.0;

  // ── 背景层 1：可选图案（同心环 / 螺旋涡纹 / 放射棋盘 / 硬边锯齿螺旋）──
  float ring = bgPattern(foldedTheta, r, uPatternMode, uTime, uSpiralTwist, uDensity);
  col += uColor2 * ring * 0.18;

  // ── 背景层 2：极坐标网格菱形符文点，带随机闪烁 ──
  vec2 gridP = vec2(foldedTheta * 6.0, r * 9.0 * uDensity);
  vec2 cell   = floor(gridP);
  vec2 cellUv = fract(gridP) - 0.5;
  float twinkle = 0.5 + 0.5 * sin(uTime * 2.0 + hash21(cell) * TAU);
  float glyph   = diamondOutline(cellUv, 0.28, 0.06);
  float sparkle = glyph * (0.35 + uTreble * 0.7) * twinkle;
  col += mix(uColor1, uColor2, hash21(cell)) * sparkle * 0.4;

  // ── 密集短毛刺层 ──
  col += rayLayer(theta, r, 140.0, 0.10, 0.35, 0.010, 3.5, uTime, energy, uColor2) * 0.85;

  // ── 稀疏长针层（中频驱动长度抖动）──
  vec3 longColA = hsv2rgb(vec3(fract(uHueBase), 0.55, 1.0));
  col += rayLayer(theta, r, 26.0, 0.35 + uMid * 0.15, 1.55, 0.006, 1.8, uTime, energy, longColA) * 1.1;

  // ── 第二组长针，色相偏移 ──
  vec3 longColB = hsv2rgb(vec3(fract(uHueBase + 0.5 + uTreble * 0.1), 0.5, 1.0));
  col += rayLayer(theta + segAngle * 0.5, r, 18.0, 0.30 + uMid * 0.12, 1.7, 0.005, 1.3, uTime * 1.1, energy, longColB) * 0.9;

  // ── 中心水晶核心 ──
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    float rotOff = fi * 0.4 + uRotation * (1.0 + fi * 0.2);
    float ang = theta - rotOff;
    float shapeF = pow(abs(cos(ang * (9.0 + fi * 3.0) * 0.5)), 2.2 + fi);
    float coreLen = 0.22 + uBass * 0.18 + uKick * 0.3;
    float shard = shapeF * smoothstep(coreLen, 0.0, r);
    float hue = fract(uHueBase + fi * 0.13 + uTreble * 0.08 + uTime * 0.02);
    vec3 shardCol = hsv2rgb(vec3(hue, 0.6, 1.0));
    col += shardCol * shard * (0.6 + 0.2 * fi);
  }

  // 中心亮核（鼓点时爆闪）
  float hotCore = smoothstep(0.10, 0.0, r);
  col += vec3(1.0) * hotCore * (0.6 + uKick * 0.7);

  // 极轻微暗角
  float vignette = smoothstep(2.4, 1.15, r);
  col *= mix(0.75, 1.0, vignette);

  col *= uGlow;
  col *= 1.0 + uBass * 0.25;

  gl_FragColor = vec4(col, 1.0);
}`;

// =================================================================
//  init
// =================================================================
export function initVizKaleidoMotion(): void {
  disposeVizKaleidoMotion();

  const theme = currentTheme();
  // Theme 接口没有 line/glow 字段，改用 uCoolCore/uCoolEdge
  const c1 = new THREE.Color().copy(theme.uCoolCore);
  const c2 = new THREE.Color().copy(theme.uCoolEdge);

  mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:        { value: 0 },
      uGlow:        { value: VIZ_KALEIDO_MOTION_PARAMS.glow },
      uBass:        { value: 0 },
      uMid:         { value: 0 },
      uTreble:      { value: 0 },
      uKick:        { value: 0 },
      uSegments:    { value: VIZ_KALEIDO_MOTION_PARAMS.segments },
      uRotation:    { value: 0 },
      uDensity:     { value: VIZ_KALEIDO_MOTION_PARAMS.density },
      uHueBase:     { value: VIZ_KALEIDO_MOTION_PARAMS.hueBase },
      uPatternMode: { value: VIZ_KALEIDO_MOTION_PARAMS.patternMode },
      uSpiralTwist: { value: VIZ_KALEIDO_MOTION_PARAMS.spiralTwist },
      uColor1:      { value: c1 },
      uColor2:      { value: c2 },
    },
    vertexShader: vs,
    fragmentShader: fs,
    transparent: false,
    depthWrite: true,
    depthTest: false,
    side: THREE.DoubleSide,
  });

  planeMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
  planeMesh.position.set(0, 0, -PLANE_DIST);
  planeMesh.renderOrder = -1;
  camera.add(planeMesh);
  // planeMesh 是 camera 的子节点，必须把 camera 加入 scene 图才能被渲染
  scene.add(camera);

  rotation = 0;
  kick = 0;
  prevBass = 0;
}

// =================================================================
//  update（每帧调用）
// =================================================================
export function updateVizKaleidoMotion(
  now: number,
  dt: number,
  data: { subBass: number; bass: number; mid: number; highMid: number; brilliance: number }
): void {
  if (!mat || !planeMesh) return;

  const time = now * 0.001;
  const dtSec = Math.min(0.05, dt / 1000);

  const bass = data.subBass + data.bass;
  const treble = data.brilliance + data.highMid * 0.5;

  // ── 鼓点检测：驱动中心爆闪 ──
  const bassDelta = bass - prevBass;
  prevBass = bass;
  if (bassDelta > 0.13) {
    kick = Math.min(1.0, kick + bassDelta * 1.6);
  }
  kick *= 0.87;

  // ── 旋转速度：基础速度 + mid 能量加成 ──
  rotation += dtSec * VIZ_KALEIDO_MOTION_PARAMS.speed * (0.25 + data.mid * 1.4);

  // ── uniforms ──
  mat.uniforms.uTime.value = time;
  mat.uniforms.uBass.value = bass;
  mat.uniforms.uMid.value = data.mid;
  mat.uniforms.uTreble.value = treble;
  mat.uniforms.uKick.value = kick;
  mat.uniforms.uRotation.value = rotation;

  // ── 全屏铺满：根据当前相机 fov/aspect 动态缩放 plane ──
  if (camera instanceof THREE.PerspectiveCamera) {
    const vFov = THREE.MathUtils.degToRad(camera.fov);
    const heightAtDist = 2 * Math.tan(vFov / 2) * PLANE_DIST;
    const widthAtDist = heightAtDist * camera.aspect;
    planeMesh.scale.set(widthAtDist, heightAtDist, 1);
  }

  // 鼓点联动全局震动
  if (kick > 0.3) {
    dynamicsState.shake = Math.max(dynamicsState.shake, kick * 0.2);
  }
}

// =================================================================
//  工具函数
// =================================================================
export function setKaleidoMotionParam(key: keyof KaleidoMotionParams, value: number): void {
  VIZ_KALEIDO_MOTION_PARAMS[key] = value;
  if (!mat) return;
  if (key === 'glow') mat.uniforms.uGlow.value = value;
  if (key === 'segments') mat.uniforms.uSegments.value = value;
  if (key === 'density') mat.uniforms.uDensity.value = value;
  if (key === 'hueBase') mat.uniforms.uHueBase.value = value;
  if (key === 'patternMode') mat.uniforms.uPatternMode.value = value;
  if (key === 'spiralTwist') mat.uniforms.uSpiralTwist.value = value;
}

export function applyThemeToVizKaleidoMotion(): void {
  if (!mat) return;
  const theme = currentTheme();
  mat.uniforms.uColor1.value.copy(new THREE.Color().copy(theme.uCoolCore));
  mat.uniforms.uColor2.value.copy(new THREE.Color().copy(theme.uCoolEdge));
}

export function disposeVizKaleidoMotion(): void {
  if (planeMesh) {
    camera.remove(planeMesh);
    planeMesh.geometry.dispose();
    (planeMesh.material as THREE.Material).dispose();
    planeMesh = null;
  }
  // 把 camera 从 scene 移除
  scene.remove(camera);
  mat = null;
}

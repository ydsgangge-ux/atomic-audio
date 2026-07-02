/**
 * vizTron.ts v2 — 创战记风格霓虹赛道（第一人称行驶）重写版
 *
 * 与 v1 的根本差异：
 *  1. bikeGroup → camera.add()，而不是 scene.add()
 *     → 真正固定在视野里的 HUD，而不是漂浮的世界物体
 *  2. 车把用 TubeGeometry + CatmullRomCurve3
 *     → 从中央向左右外侧弯曲的自然弧线，不是横放的圆柱
 *  3. 油箱用倾斜 Plane + ShaderMaterial
 *     → 占据视野下方的倾斜平面，有流动条纹
 *  4. 仪表盘有速度指针动画
 *  5. 地面 shader 全面重写：
 *     - 加了不透明路面底色（深暗色背景平面）
 *     - 横线（Z方向）远比纵线粗且亮，这是速度感的核心
 *     - 路肩边缘不受距离衰减，始终清晰
 *  6. 侧面护栏改成能量光墙（薄 Plane + 滚动条纹）
 */
import * as THREE from 'three';
import { scene, camera, dynamicsState } from './sceneSetup.js';
import { currentTheme } from './themes.js';

export interface TronParams {
  speed: number;          // 基础车速倍率 (0~3)
  glow: number;           // 整体亮度 (0.2~2)
  tunnelWidth: number;    // 道路宽度 (8~20)
}

export const VIZ_TRON_PARAMS: TronParams = {
  speed: 1.0,
  glow: 1.0,
  tunnelWidth: 14,
};

// ── 场景节点 ──
let group: THREE.Group | null = null;     // 世界节点：道路/光墙
let bikeGroup: THREE.Group | null = null; // 相机子节点：HUD 车头

// ── 材质引用（uniform 更新 / 主题切换用）──
let floorMat: THREE.ShaderMaterial | null = null;
let ceilMat: THREE.ShaderMaterial | null = null;
let wallMats: THREE.ShaderMaterial[] = [];
let lightWallMats: THREE.ShaderMaterial[] = [];
let handleMats: THREE.ShaderMaterial[] = [];
let tankMat: THREE.ShaderMaterial | null = null;
let dashMat: THREE.ShaderMaterial | null = null;

// ── 运动状态 ──
let scrollOffset = 0;
let currentSpeed = 0;
let kickShake = 0;
let prevBass = 0;

// =================================================================
//  GLSL
// =================================================================

// 世界坐标 vertex shader（地面/墙壁共用）
const worldVS = /* glsl */`
varying vec2 vUv;
varying vec3 vWorldPos;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

// UV-only vertex shader（HUD 相机子节点用）
const uvVS = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

// ── 地面 ──
// 关键改进：
//   - 横线（Z方向）宽且亮 = 速度感主体
//   - 纵线（X方向）极细极暗 = 只提供路宽参考
//   - 路肩边缘不受距离衰减
//   - 中央/车道线有辉光宽度
const floorFS = /* glsl */`
precision highp float;
uniform float uTime;
uniform float uScroll;
uniform float uBass;
uniform float uTreble;
uniform float uGlow;
uniform float uSpeed;
uniform vec3  uColor1;
uniform vec3  uColor2;
varying vec2 vUv;
varying vec3 vWorldPos;

void main() {
  float z = vWorldPos.z + uScroll;
  float x = vWorldPos.x;

  // 距离衰减（近清晰，远渐暗）
  float camDist = length(vWorldPos.xz - cameraPosition.xz);
  float fade = smoothstep(88.0, 6.0, camDist);

  // ── 横向流动线（速度感核心）──
  // 每 2 单位一条，0.048 宽度（约 5% 的格格宽）
  float hz = fract(z * 0.5);
  float lineZ = 1.0 - clamp(min(hz, 1.0 - hz) * 21.0, 0.0, 1.0);

  // ── 纵向线（路宽参考，仅横线亮度的 10%）──
  float hx = fract(x * 0.5);
  float lineX = (1.0 - clamp(min(hx, 1.0 - hx) * 46.0, 0.0, 1.0)) * 0.10;

  // ── 中央分道光带（宽实心，有辉光边）──
  float cDist = abs(x);
  float center = smoothstep(0.24, 0.0, cDist);

  // ── 双侧车道线 ──
  float lane = smoothstep(0.08, 0.0, abs(cDist - 4.0));

  // ── 路肩边缘（不受 fade，始终显眼）──
  float shoulder = smoothstep(0.10, 0.0, abs(cDist - 7.0));

  // ── 颜色合成 ──
  vec3 col = vec3(0.007, 0.009, 0.016);
  col += uColor1 * lineZ   * uGlow * fade * (1.0 + uSpeed * 0.55);
  col += uColor2 * lineX   * uGlow * fade;
  col += uColor1 * center  * uGlow * 2.3 * fade;
  col += uColor2 * lane    * uGlow * 1.3 * fade;
  col += uColor1 * shoulder * uGlow * 3.2;

  col *= 1.0 + uBass   * 0.45;
  col *= 1.0 + uTreble * 0.18 * (0.5 + 0.5 * sin(uTime * 14.0));

  float lineAlpha = max(lineZ * fade,
    max(center * 0.92, max(lane * 0.72, shoulder)));
  gl_FragColor = vec4(col, max(lineAlpha, 0.14));
}`;

// ── 天花板 ──
const ceilFS = /* glsl */`
precision highp float;
uniform float uTime;
uniform float uScroll;
uniform float uBass;
uniform float uGlow;
uniform vec3  uColor1;
uniform vec3  uColor2;
varying vec2 vUv;
varying vec3 vWorldPos;

void main() {
  float camDist = length(vWorldPos.xz - cameraPosition.xz);
  float fade = smoothstep(78.0, 8.0, camDist);

  float hz = fract((vWorldPos.z + uScroll * 0.5) * 0.5);
  float lineZ = 1.0 - clamp(min(hz, 1.0 - hz) * 22.0, 0.0, 1.0);
  float hx = fract(vWorldPos.x * 0.5);
  float lineX = (1.0 - clamp(min(hx, 1.0 - hx) * 46.0, 0.0, 1.0)) * 0.12;

  vec3 col = uColor2 * max(lineZ, lineX) * uGlow * 0.65 * fade;
  col *= 1.0 + uBass * 0.28;
  gl_FragColor = vec4(col, max(lineZ, lineX) * fade * 0.55);
}`;

// ── 侧墙（薄格线，只做空间感）──
const wallFS = /* glsl */`
precision highp float;
uniform float uTime;
uniform float uScroll;
uniform float uBass;
uniform float uGlow;
uniform vec3  uColor2;
varying vec2 vUv;
varying vec3 vWorldPos;

void main() {
  float camDist = length(vWorldPos.xz - cameraPosition.xz);
  float fade = smoothstep(80.0, 4.0, camDist);

  float hz = fract((vWorldPos.z + uScroll * 0.38) * 0.5);
  float lineZ = (1.0 - clamp(min(hz, 1.0 - hz) * 22.0, 0.0, 1.0)) * 0.55;
  float hy = fract(vWorldPos.y * 0.5);
  float lineY = (1.0 - clamp(min(hy, 1.0 - hy) * 46.0, 0.0, 1.0)) * 0.12;

  vec3 col = uColor2 * max(lineZ, lineY) * uGlow * fade;
  col *= 1.0 + uBass * 0.25;
  gl_FragColor = vec4(col, max(lineZ, lineY) * fade * 0.48);
}`;

// ── 能量光墙（替代护栏柱）──
// 地面两侧高 2 单位的薄面板，顶部最亮，随音频脉冲
const lightWallFS = /* glsl */`
precision highp float;
uniform float uTime;
uniform float uScroll;
uniform float uBass;
uniform float uTreble;
uniform float uGlow;
uniform vec3  uColor1;
varying vec2 vUv;
varying vec3 vWorldPos;

void main() {
  float camDist = length(vWorldPos.xz - cameraPosition.xz);
  float fade = smoothstep(90.0, 5.0, camDist);

  float hz = fract((vWorldPos.z + uScroll) * 0.5);
  float lineZ = 1.0 - clamp(min(hz, 1.0 - hz) * 22.0, 0.0, 1.0);

  float topGlow = smoothstep(0.18, 0.0, 1.0 - vUv.y);
  float yGlow   = pow(vUv.y, 0.38);

  vec3 col = uColor1 * (lineZ * 0.52 + topGlow * 2.2) * uGlow * yGlow * fade;
  col *= 1.0 + uBass * 0.48;
  col *= 1.0 + uTreble * 0.26 * (0.5 + 0.5 * sin(uTime * 10.0 + vWorldPos.z * 0.4));

  float alpha = max(lineZ * 0.48, topGlow * 0.96) * fade;
  gl_FragColor = vec4(col, max(alpha, 0.04 * fade));
}`;

// ── HUD: 油箱顶面 ──
// 倾斜的梯形平面，中央棱线发光，两侧有随速度流动的条纹
const tankFS = /* glsl */`
precision highp float;
uniform float uTime;
uniform float uSpeed;
uniform float uBass;
uniform vec3  uColor1;
uniform vec3  uColor2;
uniform float uGlow;
varying vec2 vUv;

void main() {
  float x   = abs(vUv.x - 0.5);
  float y   = vUv.y;

  // 梯形形状 mask（顶宽底窄）
  float halfW = 0.5 - y * 0.06;
  float shape = smoothstep(0.012, 0.0, x - halfW);

  // 中央棱线
  float ridge = smoothstep(0.024, 0.0, abs(vUv.x - 0.5)) * shape;

  // 速度条纹（两侧，沿 y 流动）
  float stripeX = 0.23;
  float stripe  = smoothstep(0.015, 0.0, abs(x - stripeX)) * shape;
  float flow    = fract(y * 2.8 - uTime * uSpeed * 1.6);
  stripe       *= smoothstep(0.28, 0.0, flow);

  vec3 col  = vec3(0.04, 0.05, 0.08) * shape;
  col += uColor2 * 0.16 * shape;
  col += uColor1 * ridge  * uGlow * 1.5;
  col += uColor1 * stripe * uGlow * 2.2;
  col *= 1.0 + uBass * 0.24;

  float alpha = max(shape * 0.94, stripe * 0.72);
  if (alpha < 0.01) discard;
  gl_FragColor = vec4(col, alpha);
}`;

// ── HUD: 仪表盘（速度计，有旋转指针）──
const dashFS = /* glsl */`
precision highp float;
uniform float uTime;
uniform float uSpeed;
uniform float uBass;
uniform vec3  uColor1;
uniform vec3  uColor2;
uniform float uGlow;
varying vec2 vUv;

void main() {
  vec2  c = vUv - 0.5;
  float d = length(c);
  if (d > 0.5) discard;

  float angle = atan(c.y, c.x);

  // 外圆环
  float ring = smoothstep(0.025, 0.0, abs(d - 0.46));
  // 内圆底色
  float fill = smoothstep(0.44, 0.42, d) * 0.2;

  // 速度指针（量程 -135° 到 +135°）
  float speedAngle = (-3.14159 * 0.75) + clamp(uSpeed, 0.0, 1.0) * 1.5 * 3.14159;
  float diff = mod(angle - speedAngle + 6.28318 * 2.0, 6.28318);
  if (diff > 3.14159) diff = 6.28318 - diff;
  float needle = smoothstep(0.055, 0.01, diff)
    * smoothstep(0.46, 0.22, d)
    * smoothstep(0.04,  0.12, d);

  // 刻度（每 30 度一格，共 12 格）
  float tickAngle = mod((angle + 3.14159) / 3.14159 * 6.0, 1.0);
  float tick = smoothstep(0.04, 0.0, min(tickAngle, 1.0 - tickAngle))
    * smoothstep(0.022, 0.0, abs(d - 0.38)) * 0.65;

  vec3 col  = uColor2 * fill;
  col += uColor1 * ring   * uGlow;
  col += uColor1 * needle * uGlow * 1.9;
  col += uColor2 * tick   * 0.55;
  col *= 1.0 + uBass * 0.4;

  float alpha = max(ring, max(fill * 0.8, max(needle, tick)));
  gl_FragColor = vec4(col, alpha);
}`;

// ── HUD: 车把（TubeGeometry 使用的 shader）──
const handleVS = /* glsl */`
varying vec3 vNormal;
varying vec3 vView;
varying vec2 vUv;
void main() {
  vUv     = uv;
  vNormal = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vView   = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}`;

const handleFS = /* glsl */`
precision highp float;
uniform float uTime;
uniform float uSpeed;
uniform float uBass;
uniform vec3  uColor1;
uniform float uGlow;
varying vec3 vNormal;
varying vec3 vView;
varying vec2 vUv;

void main() {
  float rim  = pow(1.0 - max(dot(vNormal, vView), 0.0), 2.2);
  float flow = fract(vUv.x - uTime * uSpeed * 0.38);
  float flowG = pow(1.0 - flow, 3.0) * 0.55;
  vec3 col = vec3(0.038, 0.046, 0.08);
  col += uColor1 * rim   * uGlow;
  col += uColor1 * flowG * uGlow;
  col *= 1.0 + uBass * 0.28;
  gl_FragColor = vec4(col, 1.0);
}`;

// =================================================================
//  辅助：生成一侧车把（CatmullRomCurve3 + TubeGeometry）
// =================================================================
function makeHandlebar(
  side: number,
  c1: THREE.Color,
  glow: number
): { mesh: THREE.Mesh; mat: THREE.ShaderMaterial } {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:  { value: 0 },
      uSpeed: { value: 0 },
      uBass:  { value: 0 },
      uColor1:{ value: c1.clone() },
      uGlow:  { value: glow },
    },
    vertexShader:   handleVS,
    fragmentShader: handleFS,
    transparent: false,
    depthWrite: true,
  });

  // 从中央向外侧弯曲，略微向前倾（驾驶者视角）
  const s = side;
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(s * 0.11,  0.0,   0.0),
    new THREE.Vector3(s * 0.28,  0.022, -0.042),
    new THREE.Vector3(s * 0.44,  0.030, -0.082),
    new THREE.Vector3(s * 0.60,  0.010, -0.165),
    new THREE.Vector3(s * 0.72, -0.032, -0.248),
  ]);
  const geo  = new THREE.TubeGeometry(curve, 14, 0.024, 8, false);
  const mesh = new THREE.Mesh(geo, mat);
  return { mesh, mat };
}

// =================================================================
//  init
// =================================================================
export function initVizTron(): void {
  disposeVizTron();

  const theme = currentTheme();
  const c1   = new THREE.Color(theme.uCoolCore);
  const c2   = new THREE.Color(theme.uCoolEdge);
  const glowV = VIZ_TRON_PARAMS.glow;
  const W    = VIZ_TRON_PARAMS.tunnelWidth;
  const H    = 7;
  const LEN  = 120;

  // ── 世界场景组 ──
  group = new THREE.Group();
  scene.add(group);

  // uniform 工厂（世界节点共用）
  const makeU = (extra: Record<string, { value: unknown }> = {}) => ({
    uTime:   { value: 0 },
    uScroll: { value: 0 },
    uBass:   { value: 0 },
    uTreble: { value: 0 },
    uGlow:   { value: glowV },
    uSpeed:  { value: 0 },
    uColor1: { value: c1.clone() },
    uColor2: { value: c2.clone() },
    ...extra,
  });

  // 1. 路面底色（不透明深色底板，让 AdditiveBlending 的亮线有背景）
  // y=0 + polygonOffset 把底板深度推远，彻底杜绝与上方 additive 地面 z-fighting
  const roadBase = new THREE.Mesh(
    new THREE.PlaneGeometry(W + 0.4, LEN),
    new THREE.MeshBasicMaterial({
      color: 0x010209, transparent: false, depthWrite: true,
      polygonOffset: true, polygonOffsetFactor: 4, polygonOffsetUnits: 4,
    }),
  );
  roadBase.rotation.x = -Math.PI / 2;
  roadBase.position.set(0, 0, -LEN / 2 + 10);
  group.add(roadBase);

  // 2. 地面格线（AdditiveBlending 叠在底色上）
  // y=0.15 与底板拉开足够距离，远距也不会 z-fighting
  floorMat = new THREE.ShaderMaterial({
    uniforms: makeU(),
    vertexShader: worldVS,
    fragmentShader: floorFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const floorMesh = new THREE.Mesh(new THREE.PlaneGeometry(W, LEN), floorMat);
  floorMesh.rotation.x = -Math.PI / 2;
  floorMesh.position.set(0, 0.15, -LEN / 2 + 10);
  group.add(floorMesh);

  // 3. 天花板
  ceilMat = new THREE.ShaderMaterial({
    uniforms: makeU(),
    vertexShader: worldVS,
    fragmentShader: ceilFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const ceilMesh = new THREE.Mesh(new THREE.PlaneGeometry(W, LEN), ceilMat);
  ceilMesh.rotation.x = Math.PI / 2;
  ceilMesh.position.set(0, H, -LEN / 2 + 10);
  group.add(ceilMesh);

  // 4. 侧墙
  wallMats = [];
  ([[-1, 0], [1, 0]] as [number, number][]).forEach(([side]) => {
    const m = new THREE.ShaderMaterial({
      uniforms: {
        uTime:   { value: 0 },
        uScroll: { value: 0 },
        uBass:   { value: 0 },
        uGlow:   { value: glowV },
        uColor2: { value: c2.clone() },
      },
      vertexShader: worldVS,
      fragmentShader: wallFS,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    wallMats.push(m);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(LEN, H), m);
    mesh.rotation.y = side < 0 ? Math.PI / 2 : -Math.PI / 2;
    mesh.position.set(side * W / 2, H / 2, -LEN / 2 + 10);
    group!.add(mesh);
  });

  // 5. 能量光墙（替代护栏柱）
  lightWallMats = [];
  ([-1, 1] as number[]).forEach(side => {
    const m = new THREE.ShaderMaterial({
      uniforms: {
        uTime:   { value: 0 },
        uScroll: { value: 0 },
        uBass:   { value: 0 },
        uTreble: { value: 0 },
        uGlow:   { value: glowV },
        uColor1: { value: c1.clone() },
      },
      vertexShader: worldVS,
      fragmentShader: lightWallFS,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    lightWallMats.push(m);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(LEN, 2), m);
    mesh.rotation.y = side < 0 ? Math.PI / 2 : -Math.PI / 2;
    mesh.position.set(side * (W / 2 - 0.05), 1.0, -LEN / 2 + 10);
    group!.add(mesh);
  });

  // ──────────────────────────────────────────────────────────────
  //  HUD 车头：作为 camera 的子节点
  //  原点 = camera 位置，bikeGroup 内所有东西都是相机空间坐标
  //  注意：camera 必须加入 scene，其子节点才会被渲染
  // ──────────────────────────────────────────────────────────────
  bikeGroup = new THREE.Group();
  camera.add(bikeGroup);
  scene.add(camera);

  // A. 油箱顶面（倾斜平面，占据视野下方中央）
  tankMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:   { value: 0 },
      uSpeed:  { value: 0 },
      uBass:   { value: 0 },
      uColor1: { value: c1.clone() },
      uColor2: { value: c2.clone() },
      uGlow:   { value: glowV },
    },
    vertexShader: uvVS,
    fragmentShader: tankFS,
    transparent: true,
    depthWrite: true,
    side: THREE.DoubleSide,
  });
  const tankMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.85, 0.95), tankMat);
  tankMesh.position.set(0, -0.44, -1.62);
  tankMesh.rotation.x = 0.56;  // 从上方往下看的角度
  bikeGroup.add(tankMesh);

  // B. 车把（左右各一条，TubeGeometry）
  handleMats = [];
  ([-1, 1] as number[]).forEach(side => {
    const { mesh, mat } = makeHandlebar(side, c1, glowV);
    mesh.position.set(0, -0.15, -1.55);
    handleMats.push(mat);
    bikeGroup!.add(mesh);
  });

  // C. 仪表盘（圆形，速度计 + 指针）
  dashMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:   { value: 0 },
      uSpeed:  { value: 0 },
      uBass:   { value: 0 },
      uColor1: { value: c1.clone() },
      uColor2: { value: c2.clone() },
      uGlow:   { value: glowV },
    },
    vertexShader: uvVS,
    fragmentShader: dashFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const dashMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.34, 0.34), dashMat);
  dashMesh.position.set(0, -0.26, -1.57);
  bikeGroup.add(dashMesh);

  // 雾（近处清晰，远处隐入黑暗）
  scene.fog = new THREE.FogExp2(new THREE.Color(theme.uBaseColor1).getHex(), 0.018);

  // 相机重置到第一人称视角
  camera.position.set(0, 3, 8);
  camera.lookAt(0, 2.5, -50);
  camera.fov = 75;
  camera.updateProjectionMatrix();

  // 状态重置
  scrollOffset = 0;
  currentSpeed = 0;
  kickShake    = 0;
  prevBass     = 0;
}

// =================================================================
//  update（每帧调用）
// =================================================================
export function updateVizTron(
  now: number,
  dt: number,
  data: { subBass: number; bass: number; mid: number; highMid: number; brilliance: number }
): void {
  if (!group) return;

  const bass   = data.subBass + data.bass;
  const treble = data.brilliance + data.highMid * 0.5;
  const time   = now * 0.001;
  const dtk    = Math.min(3.0, dt / 16.667);

  // 低音驱动车速（原来是高频驱动，修正为低音）
  const targetSpeed = VIZ_TRON_PARAMS.speed * bass * 2.2;
  currentSpeed += (targetSpeed - currentSpeed) * 0.10;

  // 鼓点检测（低音突增）
  const bassDelta = bass - prevBass;
  if (bassDelta > 0.14) {
    kickShake     = Math.min(1.0, kickShake + bassDelta * 1.8);
    currentSpeed += bassDelta * 1.5;
  }
  prevBass = bass;
  kickShake *= 0.87;

  // 格线滚动（取模防止 fract() 精度退化：100 是各着色器周期的公倍数）
  scrollOffset = (scrollOffset + currentSpeed * dt * 10) % 100;

  // 归一化速度（0~1，用于仪表盘指针）
  const speedNorm = Math.min(1.0, currentSpeed / (VIZ_TRON_PARAMS.speed * 2.2));

  // ── 更新世界节点 uniform ──
  const worldMats = [floorMat, ceilMat, ...wallMats];
  for (const m of worldMats) {
    if (!m) continue;
    m.uniforms.uTime.value   = time;
    m.uniforms.uScroll.value = scrollOffset;
    m.uniforms.uBass.value   = bass;
    if (m.uniforms.uTreble) m.uniforms.uTreble.value = treble;
    if (m.uniforms.uSpeed)  m.uniforms.uSpeed.value  = speedNorm;
  }
  for (const m of lightWallMats) {
    m.uniforms.uTime.value   = time;
    m.uniforms.uScroll.value = scrollOffset;
    m.uniforms.uBass.value   = bass;
    m.uniforms.uTreble.value = treble;
  }

  // ── 更新 HUD uniform ──
  for (const m of handleMats) {
    m.uniforms.uTime.value  = time;
    m.uniforms.uSpeed.value = speedNorm;
    m.uniforms.uBass.value  = bass;
  }
  if (tankMat) {
    tankMat.uniforms.uTime.value  = time;
    tankMat.uniforms.uSpeed.value = speedNorm;
    tankMat.uniforms.uBass.value  = bass;
  }
  if (dashMat) {
    dashMat.uniforms.uTime.value  = time;
    dashMat.uniforms.uSpeed.value = speedNorm;
    dashMat.uniforms.uBass.value  = bass;
  }

  // ── bikeGroup 轻微颠簸（相机坐标系内）──
  if (bikeGroup) {
    // 速度越快颠簸频率越高，鼓点时有一次冲撞
    const bounceFreq = 4.0 + currentSpeed * 3.0;
    const bounceAmp  = 0.004 + currentSpeed * 0.006;
    bikeGroup.position.y = Math.sin(time * bounceFreq) * bounceAmp - kickShake * 0.015;
    bikeGroup.rotation.x = kickShake * 0.04; // 鼓点时车头前倾
  }

  // ── 第一人称相机：震动 + 左右晃动 ──
  const swayX = Math.sin(time * 1.4) * 0.12 + (Math.random() - 0.5) * kickShake * 0.22;
  const swayY = (Math.random() - 0.5) * kickShake * 0.15;
  camera.position.set(swayX, 3 + swayY, 8);
  camera.lookAt(swayX * 0.4, 2.5 + swayY * 0.3, -50);

  // FOV 冲刺（鼓点时扩大，有速度感）
  camera.fov = 75 + kickShake * 7 + currentSpeed * 2;
  camera.updateProjectionMatrix();

  // 全局震动（供 atomicBreath 等其他系统使用）
  if (kickShake > 0.28) {
    dynamicsState.shake = Math.max(dynamicsState.shake, kickShake * 0.28);
  }
}

// =================================================================
//  工具函数
// =================================================================

export function setTronParam(key: keyof TronParams, value: number): void {
  VIZ_TRON_PARAMS[key] = value;
  if (key === 'glow') {
    const allMats = [floorMat, ceilMat, ...wallMats, ...lightWallMats,
                     ...handleMats, tankMat, dashMat];
    for (const m of allMats) {
      if (m?.uniforms.uGlow) m.uniforms.uGlow.value = value;
    }
  }
}

export function applyThemeToVizTron(): void {
  const theme = currentTheme();
  const c1 = new THREE.Color(theme.uCoolCore);
  const c2 = new THREE.Color(theme.uCoolEdge);
  const allMats = [floorMat, ceilMat, ...wallMats, ...lightWallMats,
                   ...handleMats, tankMat, dashMat];
  for (const m of allMats) {
    if (!m) continue;
    if (m.uniforms.uColor1) m.uniforms.uColor1.value.copy(c1);
    if (m.uniforms.uColor2) m.uniforms.uColor2.value.copy(c2);
  }
  if (scene.fog instanceof THREE.FogExp2) {
    scene.fog.color.setHex(new THREE.Color(theme.uBaseColor1).getHex());
  }
}

export function disposeVizTron(): void {
  // bikeGroup 挂在 camera 上，需要从 camera 移除
  if (bikeGroup) {
    camera.remove(bikeGroup);
    bikeGroup.traverse(obj => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        if (Array.isArray(obj.material)) obj.material.forEach(m => m.dispose());
        else (obj.material as THREE.Material).dispose();
      }
    });
    bikeGroup = null;
  }
  // camera 在 init 时加入 scene，这里移除以恢复其他模式的状态
  scene.remove(camera);
  if (group) {
    scene.remove(group);
    group.traverse(obj => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.InstancedMesh) {
        obj.geometry.dispose();
        if (Array.isArray(obj.material)) obj.material.forEach(m => m.dispose());
        else (obj.material as THREE.Material).dispose();
      }
    });
    group = null;
  }
  floorMat  = null;
  ceilMat   = null;
  wallMats  = [];
  lightWallMats = [];
  handleMats = [];
  tankMat   = null;
  dashMat   = null;
}
/**
 * vizClassic.ts — 三个传统经典音频可视化模式
 *
 * 收录 Winamp / 示波器时代最经典的三类频谱表现：
 *   bars      — 经典频谱柱（左右镜像 + 峰值帽 + 地面倒影）
 *   radial    — 圆形频谱（太阳辐条 + 中心圆环底座）
 *   lissajous — 李萨如曲线（示波器 XY 图形）
 *
 * 每个模式都遵循现有的单文件 viz 模块约定：
 *   initVizXxx / updateVizXxx / applyThemeToVizXxx / disposeVizXxx
 * 颜色一律取自当前主题（currentTheme），不写死。
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import type { AudioData } from './audio.js';

const TAU = Math.PI * 2;

/** 取出 8 个频段，按低频 → 高频排列 */
function bandsOf(data: AudioData): number[] {
  return [data.subBass, data.bass, data.lowMid, data.mid, data.highMid, data.presence, data.brilliance, data.air];
}

/** 与帧率无关的平滑插值系数（speed = 每秒收敛倍率） */
function smoothK(dt: number, speed: number): number {
  return Math.min(1, Math.max(0, (dt / 1000) * speed));
}

/** 单位立方体；pivotBottom=true 时原点落在底面中心，方便用 Y 缩放当高度用 */
function makeBox(pivotBottom: boolean): THREE.BoxGeometry {
  const geo = new THREE.BoxGeometry(1, 1, 1);
  if (pivotBottom) geo.translate(0, 0.5, 0);
  return geo;
}

/* ============================================================
 * 1. bars — 经典频谱柱（Winamp 风格）
 *    一排竖直柱，左右镜像对称，中心为低频、两侧为高频；
 *    每根柱子上方有一个缓慢下落的峰值帽（peak cap）。
 * ============================================================ */

/** 单侧柱数（总数 = 2 倍，左右镜像） */
const BAR_HALF = 22;
const BAR_COUNT = BAR_HALF * 2;
/** 柱间距 */
const BAR_GAP = 0.58;
/** 柱宽 / 厚度 */
const BAR_W = 0.34;
/** 能量 1.0 对应的柱高 */
const BAR_MAX_H = 9;
/** 峰值帽每秒下落速度（单位/秒） */
const BAR_PEAK_FALL = 2.2;
/** 整排柱子所在深度（贴近相机注视点） */
const BAR_POS_Z = -6;

interface BarSlot {
  /** X 位置 */
  x: number;
  /** 对应的频率序号（0 = 中心低频，BAR_HALF-1 = 最外侧高频） */
  k: number;
}

/** 预排布每根柱子的位置：先左后右，k=0 在中心 */
const BAR_SLOTS: BarSlot[] = (() => {
  const arr: BarSlot[] = [];
  for (let j = 0; j < BAR_COUNT; j++) {
    const isLeft = j < BAR_HALF;
    const k = isLeft ? BAR_HALF - 1 - j : j - BAR_HALF;
    const x = (isLeft ? -1 : 1) * (k + 0.5) * BAR_GAP;
    arr.push({ x, k });
  }
  return arr;
})();

interface BarsState {
  group: THREE.Group;
  /** 柱体 */
  main: THREE.InstancedMesh;
  /** 峰值帽 */
  caps: THREE.InstancedMesh;
  /** 地面倒影（加法混合、更暗） */
  refl: THREE.InstancedMesh;
}

let bars: BarsState | null = null;
const barsDummy = new THREE.Object3D();
/** 单侧柱高（镜像复用） */
const barsHeight = new Float32Array(BAR_HALF);
/** 单侧峰值帽高度 */
const barsPeak = new Float32Array(BAR_HALF);

/** 按频率序号算柱色：中心低频 → 外侧高频做主题色渐变 */
function barsColor(k: number, out: THREE.Color): void {
  const t = k / (BAR_HALF - 1);
  const th = currentTheme();
  out.copy(th.uCoolCore).lerp(th.uWarmCore, t);
  // 最外侧略微提亮，接近经典频谱“高频发白”的观感
  out.lerp(th.uRippleColor, Math.max(0, t - 0.85) * 1.5);
}

/** 根据 barsHeight / barsPeak 写入三个 InstancedMesh 的实例矩阵 */
function writeBarsMatrices(): void {
  if (!bars) return;
  const { main, caps, refl } = bars;
  for (let j = 0; j < BAR_COUNT; j++) {
    const slot = BAR_SLOTS[j];
    const h = barsHeight[slot.k];

    // 柱体（pivot 在底面，Y 缩放即高度）
    barsDummy.position.set(slot.x, 0, 0);
    barsDummy.rotation.set(0, 0, 0);
    barsDummy.scale.set(BAR_W, h, BAR_W);
    barsDummy.updateMatrix();
    main.setMatrixAt(j, barsDummy.matrix);

    // 倒影：同样的柱子放到地面以下，形成轻微“水面倒影”
    barsDummy.position.set(slot.x, -h - 0.05, 0);
    barsDummy.updateMatrix();
    refl.setMatrixAt(j, barsDummy.matrix);

    // 峰值帽：一块薄片，停在历史最高处
    barsDummy.position.set(slot.x, barsPeak[slot.k], 0);
    barsDummy.scale.set(BAR_W * 1.3, 0.08, BAR_W * 1.3);
    barsDummy.updateMatrix();
    caps.setMatrixAt(j, barsDummy.matrix);
  }
  main.instanceMatrix.needsUpdate = true;
  refl.instanceMatrix.needsUpdate = true;
  caps.instanceMatrix.needsUpdate = true;
}

export function initVizBars(): void {
  disposeVizBars();

  const group = new THREE.Group();
  group.position.set(0, 0, BAR_POS_Z);

  // 三个 InstancedMesh 各用独立几何，避免共享几何被重复释放
  const main = new THREE.InstancedMesh(
    makeBox(true),
    new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }),
    BAR_COUNT,
  );
  const caps = new THREE.InstancedMesh(
    makeBox(false),
    new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }),
    BAR_COUNT,
  );
  const refl = new THREE.InstancedMesh(
    makeBox(true),
    new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.18,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    }),
    BAR_COUNT,
  );
  // 实例矩阵每帧重写，关掉视锥剔除避免整体被误剔
  for (const m of [main, caps, refl]) m.frustumCulled = false;

  // 先垫一个最低高度，等第一帧音频进来再撑起来
  barsHeight.fill(0.12);
  barsPeak.fill(0.12);

  group.add(refl, main, caps);
  scene.add(group);

  bars = { group, main, caps, refl };
  writeBarsMatrices();
  applyThemeToVizBars();
}

export function updateVizBars(_now: number, dt: number, data: AudioData): void {
  if (!bars) return;
  const mag = data.colMag;
  const len = mag ? mag.length : 0;
  const lerp = smoothK(dt, 16);
  const dtSec = Math.min(0.1, dt / 1000);

  for (let k = 0; k < BAR_HALF; k++) {
    const t = k / (BAR_HALF - 1);
    let v = 0;
    if (len > 0) {
      // colMag 已经是按对数尺度铺开的频谱列，直接当频谱柱用
      const idx = Math.min(len - 1, Math.floor(t * (len - 1)));
      v = mag[idx];
    }
    // 高频段天然能量偏低，逐柱做增益补偿，视觉上才是平缓的经典频谱
    v = Math.min(1, v * (1 + t * 1.9));

    const targetH = 0.12 + v * BAR_MAX_H;
    // 柱高平滑跟随
    barsHeight[k] += (targetH - barsHeight[k]) * lerp;
    // 峰值帽：上升即时贴合，下降时按固定速度缓慢回落
    if (barsHeight[k] >= barsPeak[k]) barsPeak[k] = barsHeight[k];
    else barsPeak[k] = Math.max(barsHeight[k], barsPeak[k] - BAR_PEAK_FALL * dtSec);
  }

  writeBarsMatrices();

  // 低频整体脉冲：整排柱子轻微纵向缩放（基点在地面，不会飘）
  bars.group.scale.y = 1 + Math.min(0.5, data.subBass) * 0.08;
}

export function applyThemeToVizBars(): void {
  if (!bars) return;
  const { main, caps, refl } = bars;
  const c = new THREE.Color();
  for (let j = 0; j < BAR_COUNT; j++) {
    barsColor(BAR_SLOTS[j].k, c);
    main.setColorAt(j, c);
    caps.setColorAt(j, c);
    // 倒影压暗，更像地面反光
    refl.setColorAt(j, c.multiplyScalar(0.6));
  }
  if (main.instanceColor) main.instanceColor.needsUpdate = true;
  if (caps.instanceColor) caps.instanceColor.needsUpdate = true;
  if (refl.instanceColor) refl.instanceColor.needsUpdate = true;
}

export function disposeVizBars(): void {
  if (!bars) return;
  const { group, main, caps, refl } = bars;
  scene.remove(group);
  for (const m of [main, caps, refl]) {
    m.geometry.dispose();
    if (Array.isArray(m.material)) m.material.forEach((x) => x.dispose());
    else m.material.dispose();
  }
  bars = null;
  barsHeight.fill(0);
  barsPeak.fill(0);
}

/* ============================================================
 * 2. radial — 圆形频谱（太阳辐条）
 *    极坐标排布的辐条，围绕中心一圈向外伸展；
 *    中心有圆环底座，整体缓慢旋转，低频驱动半径呼吸。
 * ============================================================ */

/** 辐条数量 */
const RAD_SPOKES = 96;
/** 中心圆环半径（辐条起点） */
const RAD_INNER_R = 3.4;
/** 辐条最大伸展长度 */
const RAD_LEN_MAX = 4.6;
/** 辐条宽度 / 厚度 */
const RAD_SPOKE_W = 0.16;
/** 圆形频谱所在位置 */
const RAD_POS = { x: 0, y: 3.6, z: -6 };

interface RadialState {
  group: THREE.Group;
  spokes: THREE.InstancedMesh;
  /** 中心圆环底座的材质（主题切换时要改色） */
  ringMats: THREE.MeshBasicMaterial[];
}

let radial: RadialState | null = null;
const radDummy = new THREE.Object3D();
/** 每根辐条当前长度（平滑用） */
const radLen = new Float32Array(RAD_SPOKES);

/** 辐条颜色：绕一圈做主题色渐变 */
function radialColor(t: number, out: THREE.Color): void {
  const th = currentTheme();
  out.copy(th.uCoolCore).lerp(th.uWarmCore, t);
}

export function initVizRadial(): void {
  disposeVizRadial();

  const group = new THREE.Group();
  group.position.set(RAD_POS.x, RAD_POS.y, RAD_POS.z);

  const spokes = new THREE.InstancedMesh(
    makeBox(true),
    new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }),
    RAD_SPOKES,
  );
  spokes.frustumCulled = false;
  group.add(spokes);

  // 中心圆环底座：一圈主环 + 一圈内环 + 一圈加法辉光环
  const ringMain = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
  const ringInner = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
  const ringGlow = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.25,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false,
  });

  const baseRing = new THREE.Mesh(new THREE.TorusGeometry(RAD_INNER_R, 0.06, 8, 160), ringMain);
  const innerRing = new THREE.Mesh(new THREE.TorusGeometry(RAD_INNER_R * 0.55, 0.035, 8, 120), ringInner);
  // 细辉光环贴着底座内侧，模拟经典频谱仪的发光底盘
  const glowRing = new THREE.Mesh(
    new THREE.RingGeometry(RAD_INNER_R - 0.55, RAD_INNER_R - 0.38, 160),
    ringGlow,
  );
  group.add(baseRing, innerRing, glowRing);

  scene.add(group);

  radLen.fill(0.2);
  radial = { group, spokes, ringMats: [ringMain, ringInner, ringGlow] };
  applyThemeToVizRadial();
}

export function updateVizRadial(_now: number, dt: number, data: AudioData): void {
  if (!radial) return;
  const bands = bandsOf(data);
  const lerp = smoothK(dt, 14);
  const dtSec = Math.min(0.1, dt / 1000);

  for (let i = 0; i < RAD_SPOKES; i++) {
    // 绕一圈从低频走到高频，频段之间做余弦平滑插值，避免交界出现硬台阶
    const u = (i / RAD_SPOKES) * bands.length;
    const i0 = Math.floor(u) % bands.length;
    const i1 = (i0 + 1) % bands.length;
    const f = u - Math.floor(u);
    const w = 0.5 - 0.5 * Math.cos(f * Math.PI);
    const v = bands[i0] * (1 - w) + bands[i1] * w;

    const target = 0.2 + Math.min(1, v) * RAD_LEN_MAX;
    radLen[i] += (target - radLen[i]) * lerp;

    const ang = (i / RAD_SPOKES) * TAU;
    radDummy.position.set(Math.cos(ang) * RAD_INNER_R, Math.sin(ang) * RAD_INNER_R, 0);
    // 局部 +Y 转到径向方向：绕 Z 转 (ang - 90°)
    radDummy.rotation.set(0, 0, ang - Math.PI / 2);
    radDummy.scale.set(RAD_SPOKE_W, radLen[i], RAD_SPOKE_W * 0.85);
    radDummy.updateMatrix();
    radial.spokes.setMatrixAt(i, radDummy.matrix);
  }
  radial.spokes.instanceMatrix.needsUpdate = true;

  // 随时间缓慢旋转
  radial.group.rotation.z += dtSec * 0.18;
  // 低频驱动整体半径呼吸
  radial.group.scale.setScalar(1 + Math.min(0.5, data.subBass) * 0.07);
}

export function applyThemeToVizRadial(): void {
  if (!radial) return;
  const th = currentTheme();
  const c = new THREE.Color();
  for (let i = 0; i < RAD_SPOKES; i++) {
    radialColor(i / RAD_SPOKES, c);
    radial.spokes.setColorAt(i, c);
  }
  if (radial.spokes.instanceColor) radial.spokes.instanceColor.needsUpdate = true;

  // 底座：主环冷色、内环暖色、辉光环取涟漪色
  const [ringMain, ringInner, ringGlow] = radial.ringMats;
  ringMain.color.copy(th.uCoolCore);
  ringInner.color.copy(th.uWarmCore);
  ringGlow.color.copy(th.uRippleColor);
}

export function disposeVizRadial(): void {
  if (!radial) return;
  const { group, spokes, ringMats } = radial;
  scene.remove(group);
  spokes.geometry.dispose();
  if (Array.isArray(spokes.material)) spokes.material.forEach((x) => x.dispose());
  else spokes.material.dispose();
  // 底座圆环
  group.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh && mesh !== spokes) {
      mesh.geometry.dispose();
      const mat = mesh.material;
      if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
      else mat.dispose();
    }
  });
  ringMats.length = 0;
  radial = null;
  radLen.fill(0);
}

/* ============================================================
 * 3. lissajous — 李萨如曲线（经典示波器 XY 图形）
 *    参数曲线 x = sin(a·t + φ)、y = sin(b·t)，
 *    a 由低频驱动、b 由高频驱动、φ 由中频驱动；
 *    曲线在顶点着色器里算，CPU 只更新几个 uniform。
 * ============================================================ */

/** 采样点数（越多曲线越顺滑） */
const LIS_POINTS = 720;
/** 曲线基础半径 */
const LIS_RADIUS = 7.2;
/** 曲线所在位置 */
const LIS_POS = { x: 0, y: 3.6, z: -6 };

const lisVertexShader = /* glsl */ `
uniform float uA;
uniform float uB;
uniform float uPhase;
uniform float uRadius;
uniform float uTime;
attribute float aT;
varying float vGlow;

void main() {
  float t = aT;
  // 李萨如参数方程：低频控 a、高频控 b、中频控相位 φ
  vec3 pos;
  pos.x = sin(uA * t + uPhase) * uRadius;
  pos.y = sin(uB * t) * uRadius;
  // 轻微 Z 起伏，避免整条线完全共面显得单薄
  pos.z = sin(t * 2.0 + uTime * 0.8) * 0.3;
  // 沿线缓慢流动的明暗，制造“电子束扫描”的呼吸感
  vGlow = 0.5 + 0.5 * sin(t * 3.0 - uTime * 2.0);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}
`;

const lisFragmentShader = /* glsl */ `
uniform vec3 uColor1;
uniform vec3 uColor2;
uniform float uOpacity;
varying float vGlow;

void main() {
  vec3 col = mix(uColor1, uColor2, vGlow);
  gl_FragColor = vec4(col, uOpacity);
}
`;

interface LissajousState {
  group: THREE.Group;
  geo: THREE.BufferGeometry;
  /** 主曲线 + 外层辉光曲线 */
  mats: THREE.ShaderMaterial[];
}

let lissajous: LissajousState | null = null;
/** 平滑后的频率比（保持整数比，曲线才是闭合的） */
let lisA = 1;
let lisB = 1;
/** 相位（累加，避免跳变） */
let lisPhase = 0;

function makeLisMaterial(radiusMul: number, opacity: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uA: { value: 1 },
      uB: { value: 1 },
      uPhase: { value: 0 },
      uRadius: { value: LIS_RADIUS * radiusMul },
      uTime: { value: 0 },
      uColor1: { value: new THREE.Color() },
      uColor2: { value: new THREE.Color() },
      uOpacity: { value: opacity },
    },
    vertexShader: lisVertexShader,
    fragmentShader: lisFragmentShader,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  });
}

export function initVizLissajous(): void {
  disposeVizLissajous();

  const group = new THREE.Group();
  group.position.set(LIS_POS.x, LIS_POS.y, LIS_POS.z);

  // 位置属性留空（真实坐标由顶点着色器算），只需要 aT 参数
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array((LIS_POINTS + 1) * 3);
  const ts = new Float32Array(LIS_POINTS + 1);
  for (let i = 0; i <= LIS_POINTS; i++) ts[i] = (i / LIS_POINTS) * TAU;
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aT', new THREE.BufferAttribute(ts, 1));

  // 主曲线 + 稍大一圈、更暗的辉光线（模拟电子束的发光扩散）
  const mainMat = makeLisMaterial(1, 1);
  const haloMat = makeLisMaterial(1.045, 0.3);
  const mainLine = new THREE.Line(geo, mainMat);
  const haloLine = new THREE.Line(geo, haloMat);
  // 顶点位置在着色器里生成，包围盒无效，必须关掉视锥剔除
  mainLine.frustumCulled = false;
  haloLine.frustumCulled = false;
  group.add(haloLine, mainLine);
  scene.add(group);

  lisA = 1;
  lisB = 1;
  lisPhase = 0;
  lissajous = { group, geo, mats: [mainMat, haloMat] };
  applyThemeToVizLissajous();
}

export function updateVizLissajous(now: number, dt: number, data: AudioData): void {
  if (!lissajous) return;
  const dtSec = Math.min(0.1, dt / 1000);
  const lerp = smoothK(dt, 5);

  // 频率比取整数（端点都会回到原点，曲线闭合）：低频多则 a 大，高频多则 b 大
  const targetA = 1 + Math.round(Math.min(1, data.bass * 1.8) * 3);
  const targetB = 1 + Math.round(Math.min(1, (data.highMid + data.brilliance) * 1.4) * 4);
  lisA += (targetA - lisA) * lerp;
  lisB += (targetB - lisB) * lerp;

  // 中频推相位，再叠一点固定慢漂移，图形始终在缓慢翻卷
  lisPhase += dtSec * (0.2 + data.mid * 1.6);

  // 低频强时曲线收紧，高频密度体现在 b 上
  const radius = LIS_RADIUS * (1 - Math.min(0.32, data.subBass * 0.42));

  const time = now * 0.001;
  for (let i = 0; i < lissajous.mats.length; i++) {
    const u = lissajous.mats[i].uniforms;
    u.uA.value = lisA;
    u.uB.value = lisB;
    u.uPhase.value = lisPhase;
    u.uTime.value = time;
    u.uRadius.value = radius * (i === 0 ? 1 : 1.045);
  }

  // 整条曲线极慢自转，避免构图完全静止
  lissajous.group.rotation.z += dtSec * 0.05;
}

export function applyThemeToVizLissajous(): void {
  if (!lissajous) return;
  const th = currentTheme();
  for (const mat of lissajous.mats) {
    mat.uniforms.uColor1.value.copy(th.uCoolCore);
    mat.uniforms.uColor2.value.copy(th.uWarmCore);
  }
}

export function disposeVizLissajous(): void {
  if (!lissajous) return;
  scene.remove(lissajous.group);
  lissajous.geo.dispose();
  lissajous.mats.forEach((m) => m.dispose());
  lissajous.mats.length = 0;
  lissajous = null;
  lisA = 1;
  lisB = 1;
  lisPhase = 0;
}

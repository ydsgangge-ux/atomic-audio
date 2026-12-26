/**
 * vizArmillary.ts — 浑天仪（中国古代浑仪）可视化 · 青铜星晷版
 *
 * 造型（由外到内，按真实浑仪层级）：
 *   1. 地平环  —— 最外圈，最大，锚定整台仪器（不动）
 *   2. 子午环  —— 竖直大环（不动），与地平环成十字骨架
 *   3. 赤道环  —— 水平环，缓慢自转
 *   4. 黄道带  —— 扁平发光缎带（23.5° 倾角），上面 24 个节气块做"跑马灯"
 *   5. 黄道环  —— 金属环，随中频摆动
 *   6. 四游环  —— 内层环，随高频加速翻滚
 *   7. 天球    —— 暗玻璃球体 + 经纬网 + 内部能量核，随低音脉动
 *   8. 冲击波  —— 鼓点时在赤道面扩散的光环（3 个复用）
 *   9. 星野    —— 两层星点（细星 + 少量带十字光芒的亮星）
 *
 * 音频驱动（关键：真鼓点检测，而不是"电平一直高就顶死"）：
 *   · 自适应归一化 + 快/慢包络差值 → onset，鼓点触发冲击波 + 跑马灯进一格
 *   · 低音 → 天球脉动、环带整体提速、亮度提升
 *   · 中频 → 黄道环倾角摆动
 *   · 高频 → 四游环翻滚加速、环上跑光更亮、星点闪烁
 *
 * 性能：每个环/带各 1 个 draw call（共 ~12 个），片元里没有循环、没有纹理采样；
 * 金属感全部用视野空间半兰伯特 + 菲涅尔，不需要灯光。
 */
import * as THREE from 'three';
import { scene, camera } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt } from './config.js';

export interface ArmillaryParams {
  /** 整体亮度 (0.2~2) */
  glow: number;
  /** 环带旋转速度倍率 (0~3) */
  spin: number;
  /** 黄道环倾角摆动幅度 (0~2) */
  tilt: number;
  /** 星空数量倍率 (0~1) */
  stars: number;
}

export const VIZ_ARM_PARAMS: ArmillaryParams = {
  glow: 1.0,
  spin: 1.0,
  tilt: 1.0,
  stars: 1.0,
};

/* ───────────── 着色器 ───────────── */

/** 金属环：视野空间半兰伯特 + 菲涅尔轮廓光 + 刻槽 + 沿周向跑光 */
const ringVS = /* glsl */ `
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
void main() {
  vUv = uv;
  vN = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vV = -mv.xyz;
  gl_Position = projectionMatrix * mv;
}
`;

const ringFS = /* glsl */ `
precision highp float;
uniform float uBass;
uniform float uHighMid;
uniform float uPulse;
uniform float uGlow;
uniform float uTickN;
uniform float uRun;
uniform float uRunOn;
uniform vec3  uBase;
uniform vec3  uEdge;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;

void main() {
  vec3 N = normalize(vN);
  vec3 V = normalize(vV);
  vec3 L = normalize(vec3(-0.32, 0.52, 0.79));

  // 青铜：漫反射很弱但有方向性，暗部不纯黑（有环境反光）
  float ndl = clamp(dot(N, L) * 0.5 + 0.5, 0.0, 1.0);
  float diff = ndl * ndl;
  vec3 col = uBase * (0.05 + 1.30 * diff);

  // 沿管顶的细高光（抛光铜的反光带）
  float tb = sin(vUv.y * 3.14159);
  float t2 = tb * tb;
  float t8 = t2 * t2 * t2 * t2;
  col += uEdge * t8 * 0.10;

  // 轮廓菲涅尔：只在真正的掠射边缘亮一点（权重小，否则整根管会发白）
  float fres = 1.0 - clamp(dot(N, V), 0.0, 1.0);
  float f2 = fres * fres;
  col += uEdge * f2 * f2 * (0.16 + 0.30 * uPulse);

  // 刻度刻槽（细暗槽 + 槽口一丝高光）
  if (uTickN > 0.5) {
    float ax = fract(vUv.x);
    float g1 = abs(fract(ax * uTickN + 0.5) - 0.5);
    float groove = 1.0 - smoothstep(0.0, 0.010, g1);
    float rim = 1.0 - smoothstep(0.0, 0.010, abs(g1 - 0.016));
    col = mix(col, uBase * 0.10, groove * 0.70);
    col += uEdge * rim * 0.18;
  }

  // 跑光：沿环周向移动的光团（每拍往前跳）
  if (uRunOn > 0.5) {
    float dc = fract(vUv.x - uRun + 0.5) - 0.5;
    float head = 1.0 - abs(dc) * 9.0;
    head = max(0.0, head);
    head = head * head * head;
    float tail = 1.0 - abs(dc) * 2.2;
    tail = max(0.0, tail);
    tail = tail * tail * tail * tail * tail;
    col += uEdge * (head * (0.85 + 1.30 * uPulse) + tail * 0.22);
  }

  col *= uGlow * (1.0 + uBass * 0.24 + uHighMid * 0.16 + uPulse * 0.28);
  gl_FragColor = vec4(col, 1.0);
}
`;

/**
 * 黄道带（节气盘）：24 个节气块 + 跑马灯。
 * 做成一圈"刻块"平放在仪器正面（与地平环同一平面），这样块面正对镜头，
 * 每一拍点亮下一块 —— 比竖着的圆筒清楚得多。
 */
const bandVS = /* glsl */ `
varying vec3 vP;
void main() {
  vP = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const bandFS = /* glsl */ `
precision highp float;
uniform float uBass;
uniform float uPulse;
uniform float uGlow;
uniform float uR0;
uniform float uR1;
uniform float uRunIdx;
uniform vec3  uBase;
uniform vec3  uEdge;
varying vec3 vP;

void main() {
  float ang = atan(vP.y, vP.x) * 0.15915494 + 0.5;   // /2π
  float rn = clamp((length(vP.xy) - uR0) / (uR1 - uR0), 0.0, 1.0);

  // 24 个节气块（块间留缝）
  float a24 = fract(ang * 24.0);
  float blockMask = smoothstep(0.07, 0.14, a24) * (1.0 - smoothstep(0.86, 0.93, a24));

  // 跑马灯：当前拍的块最亮，往前有衰减尾迹
  float idx = floor(ang * 24.0);
  float di = abs(idx - uRunIdx);
  di = min(di, 24.0 - di);
  float lit = exp(-di * 0.70);

  // 内外两道边线
  float e0 = 1.0 - smoothstep(0.0, 0.12, rn);
  float e1 = 1.0 - smoothstep(0.0, 0.12, 1.0 - rn);
  float edge = e0 + e1;

  vec3 col = uBase * (0.04 + 0.34 * lit) * blockMask;
  col += uEdge * (0.02 + 1.15 * lit) * blockMask * (0.60 + 0.70 * uBass);
  col += uEdge * edge * 0.24;
  col += uEdge * uPulse * blockMask * lit * 0.45;
  col *= uGlow;

  // 没亮的块几乎透明：亮的块像一格一格跳的灯，读起来才清楚
  float alpha = (0.02 + 0.55 * blockMask) * (0.18 + 0.82 * lit) + edge * 0.22;
  gl_FragColor = vec4(col, min(0.85, alpha));
}
`;

/** 天球：暗玻璃 + 经纬网 + 纬向能量波 */
const glassVS = /* glsl */ `
varying vec3 vN;
varying vec3 vV;
varying vec2 vUv;
void main() {
  vUv = uv;
  vN = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vV = -mv.xyz;
  gl_Position = projectionMatrix * mv;
}
`;

const glassFS = /* glsl */ `
precision highp float;
uniform float uTime;
uniform float uBass;
uniform float uGlow;
uniform vec3  uGlass;
uniform vec3  uEdge;
varying vec3 vN;
varying vec3 vV;
varying vec2 vUv;

void main() {
  vec3 N = normalize(vN);
  vec3 V = normalize(vV);
  float fres = 1.0 - clamp(dot(N, V), 0.0, 1.0);
  float f2 = fres * fres;

  // 经纬网（细线，像铜球上刻的线）
  float lonL = abs(fract(vUv.x * 24.0) - 0.5);
  float latL = abs(fract(vUv.y * 12.0) - 0.5);
  float grid = max(
    1.0 - smoothstep(0.0, 0.016, lonL),
    1.0 - smoothstep(0.0, 0.016, latL)
  );

  // 暗玻璃底：几乎全黑，只在掠射角泛光
  vec3 col = uGlass * (0.05 + 0.60 * f2 * f2);
  col += uEdge * grid * (0.32 + 0.70 * uBass);
  col += uEdge * f2 * 0.42;

  // 纬向能量波：从两极往赤道推的亮带（低音驱动）
  float band = sin(vUv.y * 17.0 - uTime * 1.7);
  band = band * band;
  band = band * band * band;
  col += uEdge * band * uBass * 0.45;

  col *= uGlow;
  // 半透明玻璃：让球内的能量核透出来
  gl_FragColor = vec4(col, 0.90);
}
`;

/** 冲击波：单位圆环（0.80~1.0），靠 scale 扩散 */
const shockVS = /* glsl */ `
varying vec3 vP;
void main() {
  vP = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const shockFS = /* glsl */ `
precision highp float;
uniform vec3 uEdge;
uniform float uOp;
varying vec3 vP;
void main() {
  float r = length(vP.xy);
  float x = clamp((r - 0.80) / 0.20, 0.0, 1.0);
  float prof = smoothstep(0.0, 0.45, x) * (1.0 - smoothstep(0.45, 1.0, x));
  gl_FragColor = vec4(uEdge, prof * uOp);
}
`;

/** 星野：细星 + 少量四芒亮星 */
const starVS = /* glsl */ `
uniform float uTime;
uniform float uTreble;
uniform float uPixelRatio;
attribute float aSeed;
attribute float aSize;
varying float vTw;
varying float vBig;
void main() {
  vTw = 0.55 + 0.45 * sin(uTime * (1.2 + aSeed * 3.0) + aSeed * 41.0);
  float big = step(0.985, aSeed);
  vBig = big;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = (0.8 + aSize * 1.8 + uTreble * 2.2 * aSeed + big * 13.0) * uPixelRatio * (34.0 / max(1.0, -mv.z));
}
`;

const starFS = /* glsl */ `
precision highp float;
uniform vec3 uStarColor;
varying float vTw;
varying float vBig;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  float core = 1.0 - smoothstep(0.10, 0.50, d);
  float cx = max(0.0, 1.0 - abs(c.x) * 30.0) * max(0.0, 1.0 - abs(c.y) * 3.4);
  float cy = max(0.0, 1.0 - abs(c.y) * 30.0) * max(0.0, 1.0 - abs(c.x) * 3.4);
  float a = core * core * (0.22 + vTw * 0.40) + (cx + cy) * vBig * 0.85;
  gl_FragColor = vec4(uStarColor, min(1.0, a));
}
`;

/** 背景柔光（面向相机的公告板）：给仪器一圈底光，避免"白线飘在黑底上" */
const glowVS = /* glsl */ `
varying vec2 vQ;
void main() {
  vQ = position.xy * 2.0;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const glowFS = /* glsl */ `
precision highp float;
uniform vec3 uEdge;
uniform float uOp;
varying vec2 vQ;
void main() {
  float d = length(vQ);
  float a = 1.0 - smoothstep(0.0, 1.0, d);
  a = a * a * a;
  gl_FragColor = vec4(uEdge, a * uOp);
}
`;

/* ───────────── 模块状态 ───────────── */

interface RingEntry {
  spin: THREE.Group;
  mat: THREE.ShaderMaterial;
  axis: 'x' | 'y' | 'z' | null;
  spd: number;
  wobble: number;
  runOffset: number;
}

let group: THREE.Group | null = null;
let coreMat: THREE.ShaderMaterial | null = null;
let core: THREE.Mesh | null = null;
let coreInner: THREE.Mesh | null = null;
let coreInnerMat: THREE.ShaderMaterial | null = null;
let bandMat: THREE.ShaderMaterial | null = null;
let band: THREE.Mesh | null = null;
let glowMat: THREE.ShaderMaterial | null = null;
let glowPlate: THREE.Mesh | null = null;
let rings: RingEntry[] = [];
let shocks: { mesh: THREE.Mesh; mat: THREE.ShaderMaterial; life: number; max: number }[] = [];
let starMat: THREE.ShaderMaterial | null = null;
let starsObj: THREE.Points | null = null;
let starGeo: THREE.BufferGeometry | null = null;
let starTotal = 0;

const MAX_STARS = 1400;
/** 黄道带（节气盘）内外半径（局部单位） */
const BAND_R0 = 5.52;
const BAND_R1 = 5.98;

/* 音频包络状态 */
let peakRef = 0.6;   // 低频自适应参考峰值
let bassSlow = 0.6;  // 低频慢包络（鼓点检测基线）
let pulse = 0;       // 鼓点冲击包络
let beatStep = 0;    // 已累计的拍数（驱动跑马灯）
let runPos = 0;      // 环上跑光位置 0~1
let sinceBeat = 1;   // 距上次鼓点的秒数（做不敏感期，避免一拍触发多次）

/** 复用的四元数（避免每帧 new） */
const _qWorld = new THREE.Quaternion();

/* ───────────── 初始化 ───────────── */

export function initVizArmillary(): void {
  disposeVizArmillary();
  group = new THREE.Group();
  const theme = currentTheme();
  const qa = currentVizQualityAdapt();

  const seg = Math.max(48, Math.floor(180 * qa.segmentsMul));
  const tubeSeg = Math.max(10, Math.floor(26 * qa.segmentsMul));
  const coreSeg = Math.max(24, Math.floor(64 * qa.segmentsMul));

  // 青铜：固定一个高饱和暖金基色，只轻微混入主题暖色（混太多会变成奶白）
  const bronze = new THREE.Color(0.72, 0.42, 0.12).lerp(theme.uWarmCore, 0.15);
  const base = bronze.clone().multiplyScalar(0.34);
  const edge = theme.uCoolCore.clone().multiplyScalar(0.95);

  /* 1. 中心天球（暗玻璃 + 经纬网） */
  coreMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uBass: { value: 0 },
      uGlow: { value: VIZ_ARM_PARAMS.glow },
      uGlass: { value: theme.uWarmCore.clone().multiplyScalar(0.35) },
      uEdge: { value: edge.clone() },
    },
    vertexShader: glassVS,
    fragmentShader: glassFS,
    transparent: true,
    depthWrite: false,
  });
  core = new THREE.Mesh(new THREE.SphereGeometry(1.85, coreSeg, Math.max(16, coreSeg >> 1)), coreMat);
  group.add(core);

  /* 2. 球内能量核（加色，鼓点鼓一下） */
  coreInnerMat = new THREE.ShaderMaterial({
    uniforms: {
      uBass: { value: 0 },
      uGlow: { value: VIZ_ARM_PARAMS.glow },
      uGlass: { value: edge.clone() },
      uEdge: { value: edge.clone().multiplyScalar(1.5) },
      uTime: { value: 0 },
    },
    vertexShader: glassVS,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform float uBass;
      uniform float uGlow;
      uniform vec3  uEdge;
      varying vec3 vN;
      varying vec3 vV;
      varying vec2 vUv;
      void main() {
        vec3 N = normalize(vN);
        vec3 V = normalize(vV);
        float fres = 1.0 - clamp(dot(N, V), 0.0, 1.0);
        float core = 1.0 - fres;
        core = core * core;
        vec3 col = uEdge * core * (0.55 + 1.35 * uBass);
        gl_FragColor = vec4(col * uGlow, core * (0.35 + 0.65 * uBass));
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  coreInner = new THREE.Mesh(new THREE.SphereGeometry(1.10, 24, 16), coreInnerMat);
  group.add(coreInner);

  /* 3. 金属环（地平 / 子午 / 赤道 / 黄道 / 四游） */
  rings = [];
  const ringDefs: {
    r: number; t: number; rotX: number; rotZ: number;
    axis: 'x' | 'y' | 'z' | null; spd: number; wobble: number; ticks: number; runOn: number;
  }[] = [
    // 地平环：最外、最粗，锚定不动（真实浑仪里它固定在地平圈上）
    { r: 6.55, t: 0.135, rotX: 0,           rotZ: 0,                    axis: null, spd: 0,    wobble: 0,    ticks: 24, runOn: 1 },
    // 子午环：竖直骨架，不动
    { r: 6.10, t: 0.125, rotX: Math.PI / 2, rotZ: 0,                    axis: null, spd: 0,    wobble: 0,    ticks: 12, runOn: 0 },
    // 赤道环：水平，缓慢自转
    { r: 5.05, t: 0.105, rotX: 0,           rotZ: 0,                    axis: 'y',  spd: 0.10, wobble: 0,    ticks: 72, runOn: 1 },
    // 黄道环：23.5° 倾角，随中频摆动
    { r: 4.55, t: 0.095, rotX: 0,           rotZ: 23.5 * Math.PI / 180, axis: 'y',  spd: 0.06, wobble: 0.10, ticks: 24, runOn: 1 },
    // 四游环：内层，随高频翻滚
    { r: 3.65, t: 0.085, rotX: Math.PI / 2, rotZ: 0,                    axis: 'x',  spd: 0.30, wobble: 0,    ticks: 36, runOn: 1 },
  ];

  for (const def of ringDefs) {
    const geo = new THREE.TorusGeometry(def.r, def.t, tubeSeg, seg);
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uBass: { value: 0 },
        uHighMid: { value: 0 },
        uPulse: { value: 0 },
        uGlow: { value: VIZ_ARM_PARAMS.glow },
        uTickN: { value: def.ticks },
        uRun: { value: 0 },
        uRunOn: { value: def.runOn },
        uBase: { value: base.clone() },
        uEdge: { value: edge.clone() },
      },
      vertexShader: ringVS,
      fragmentShader: ringFS,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = def.rotX;
    mesh.rotation.z = def.rotZ;
    const spinGroup = new THREE.Group();
    spinGroup.add(mesh);
    group.add(spinGroup);
    rings.push({
      spin: spinGroup, mat, axis: def.axis, spd: def.spd,
      wobble: def.wobble, runOffset: Math.random(),
    });
  }

  /* 4. 黄道带（环形的 24 节气刻块，正对镜头） */
  bandMat = new THREE.ShaderMaterial({
    uniforms: {
      uBass: { value: 0 },
      uPulse: { value: 0 },
      uGlow: { value: VIZ_ARM_PARAMS.glow },
      uR0: { value: BAND_R0 },
      uR1: { value: BAND_R1 },
      uRunIdx: { value: 0 },
      uBase: { value: base.clone() },
      uEdge: { value: edge.clone() },
    },
    vertexShader: bandVS,
    fragmentShader: bandFS,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
  });
  band = new THREE.Mesh(new THREE.RingGeometry(BAND_R0, BAND_R1, 144, 1), bandMat);
  group.add(band);

  /* 5. 鼓点冲击波（3 个复用环） */
  shocks = [];
  for (let i = 0; i < 3; i++) {
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uEdge: { value: edge.clone().multiplyScalar(1.2) },
        uOp: { value: 0 },
      },
      vertexShader: shockVS,
      fragmentShader: shockFS,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    const m = new THREE.Mesh(new THREE.RingGeometry(0.80, 1.0, 64, 1), mat);
    m.rotation.x = -Math.PI / 2;
    m.visible = false;
    group.add(m);
    shocks.push({ mesh: m, mat, life: 0, max: 1 });
  }

  /* 7. 星野 */
  starTotal = Math.floor(MAX_STARS * qa.particlesMul);
  starGeo = new THREE.BufferGeometry();
  const sPos = new Float32Array(starTotal * 3);
  const sSeed = new Float32Array(starTotal);
  const sSize = new Float32Array(starTotal);
  for (let i = 0; i < starTotal; i++) {
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    const r = 12 + Math.random() * 7;
    sPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    sPos[i * 3 + 1] = r * Math.cos(phi) * 0.8 + 1.0;
    sPos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
    sSeed[i] = Math.random();
    sSize[i] = 0.20 + Math.random() * 0.80;
  }
  starGeo.setAttribute('position', new THREE.BufferAttribute(sPos, 3));
  starGeo.setAttribute('aSeed', new THREE.BufferAttribute(sSeed, 1));
  starGeo.setAttribute('aSize', new THREE.BufferAttribute(sSize, 1));
  starMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uTreble: { value: 0 },
      uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
      uStarColor: { value: new THREE.Color(0.62, 0.40, 0.16).lerp(theme.uWarmCore, 0.32).multiplyScalar(1.05) },
    },
    vertexShader: starVS,
    fragmentShader: starFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  starsObj = new THREE.Points(starGeo, starMat);
  starsObj.geometry.setDrawRange(0, Math.floor(starTotal * VIZ_ARM_PARAMS.stars));
  group.add(starsObj);

  /* 8. 背景柔光板（每帧面向相机） */
  glowMat = new THREE.ShaderMaterial({
    uniforms: {
      uEdge: { value: theme.uCoolCore.clone().multiplyScalar(0.85) },
      uOp: { value: 0.16 },
    },
    vertexShader: glowVS,
    fragmentShader: glowFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  glowPlate = new THREE.Mesh(new THREE.PlaneGeometry(15, 15), glowMat);
  glowPlate.position.z = -1.2;
  group.add(glowPlate);

  // 整体微倾（地轴感）
  group.rotation.z = 0.12;
  group.scale.setScalar(1.5);
  group.position.set(0, 8, 0);
  scene.add(group);
}

/* ───────────── 每帧更新 ───────────── */

export function updateVizArmillary(now: number, dt: number, data: {
  subBass: number; bass: number; mid: number; highMid: number; brilliance: number;
}): void {
  if (!group) return;
  const t = now * 0.001;
  const dts = Math.min(60, Math.max(0, dt)) / 1000;

  const raw = Math.min(1.4, Math.max(0, data.subBass * 0.85 + data.bass * 0.65));
  const mid = Math.min(1.4, Math.max(0, data.mid * 0.8 + data.highMid * 0.7));
  const treble = Math.min(1.4, Math.max(0, data.brilliance));

  // 自适应归一化：任何电平的歌都映射到 0~1，鼓点才看得出
  const kUp = 1 - Math.exp(-dts * 5);
  const kDn = 1 - Math.exp(-dts * 0.30);
  peakRef += (raw - peakRef) * (raw > peakRef ? kUp : kDn);
  peakRef = Math.max(0.30, peakRef);
  const norm = Math.min(1.3, raw / peakRef);

  // 鼓点检测：快包络 - 慢包络（连续低音里也能分辨每一拍）
  bassSlow += (norm - bassSlow) * (1 - Math.exp(-dts * 3.3));
  const onset = norm - bassSlow;
  sinceBeat += dts;
  if (onset > 0.012 && sinceBeat > 0.13) {
    pulse = Math.min(1, pulse + onset * 6.0);
    beatStep += 1;
    sinceBeat = 0;
    spawnShock();
  }
  pulse *= Math.exp(-dts * 5.5);

  // 环上跑光位置：随能量加速（安静时也在缓慢巡游）
  runPos += dts * (0.045 + norm * 0.10 + pulse * 0.22);
  if (runPos > 1) runPos -= 1;

  // 天球
  if (coreMat) {
    coreMat.uniforms.uTime.value = t;
    coreMat.uniforms.uBass.value = norm;
  }
  if (core) {
    const s = 1 + norm * 0.10 + pulse * 0.04;
    core.scale.setScalar(s);
    core.rotation.y = t * 0.16;
  }
  if (coreInnerMat) {
    coreInnerMat.uniforms.uBass.value = norm * 0.8 + pulse * 0.6;
  }
  if (coreInner) {
    coreInner.scale.setScalar(1 + norm * 0.22 + pulse * 0.16);
  }

  // 金属环
  for (const r of rings) {
    const u = r.mat.uniforms;
    u.uBass.value = norm;
    u.uHighMid.value = mid;
    u.uPulse.value = pulse;
    u.uRun.value = (runPos + r.runOffset) % 1;

    if (r.axis) {
      // 低音 + 高频给不同轴加不同增益，让五个环"各转各的"
      const boost = 1 + norm * 0.9 + (r.axis === 'x' ? treble * 2.2 : 0);
      const w = r.spd * VIZ_ARM_PARAMS.spin * boost;
      if (r.axis === 'x') r.spin.rotation.x += w * dts;
      else if (r.axis === 'y') r.spin.rotation.y += w * dts;
      else r.spin.rotation.z += w * dts;
    }
    if (r.wobble > 0) {
      r.spin.rotation.z = Math.sin(t * 0.65) * r.wobble * VIZ_ARM_PARAMS.tilt * (1 + mid * 0.8);
    }
  }

  // 黄道带：跑马灯按拍走格
  if (bandMat) {
    bandMat.uniforms.uBass.value = norm;
    bandMat.uniforms.uPulse.value = pulse;
    bandMat.uniforms.uRunIdx.value = beatStep % 24;
  }
  if (band) {
    band.rotation.z += (0.06 + norm * 0.14) * dts * VIZ_ARM_PARAMS.spin;
  }

  // 冲击波
  for (const s of shocks) {
    if (s.life <= 0) continue;
    s.life -= dts / s.max;
    if (s.life <= 0) {
      s.mesh.visible = false;
      s.mat.uniforms.uOp.value = 0;
      continue;
    }
    const p = 1 - s.life;              // 0 → 1 扩散
    const radius = 2.2 + p * 6.2;
    s.mesh.scale.setScalar(radius);
    // 先亮后淡（前 20% 快速到峰值）
    const fade = Math.min(1, p * 5) * (1 - p) * (1 - p);
    s.mat.uniforms.uOp.value = fade * 0.85 * VIZ_ARM_PARAMS.glow;
    s.mesh.rotation.z += dts * 0.6;
  }

  // 星野
  if (starMat) {
    starMat.uniforms.uTime.value = t;
    starMat.uniforms.uTreble.value = treble;
  }
  if (starsObj) starsObj.rotation.y = t * 0.012;

  // 背景柔光板：始终面向相机（只转这一个 quad，用 group 世界四元数求逆）
  if (glowPlate && group) {
    group.getWorldQuaternion(_qWorld).invert();
    glowPlate.quaternion.copy(camera.quaternion).premultiply(_qWorld);
    if (glowMat) glowMat.uniforms.uOp.value = 0.12 + pulse * 0.10 + norm * 0.05;
  }

  // 整体极慢左右摆（比一直自转更容易看清正面的节气盘）
  group.rotation.y = Math.sin(t * 0.07) * 0.45 + Math.sin(t * 0.021) * 0.25;
}

/** 从池子里取一个空闲冲击波，沿赤道面炸开 */
function spawnShock(): void {
  for (const s of shocks) {
    if (s.life > 0) continue;
    s.life = 1;
    s.mesh.visible = true;
    s.mat.uniforms.uOp.value = 0;
    s.mesh.scale.setScalar(2.2);
    return;
  }
}

/* ───────────── 参数 / 主题 / 释放 ───────────── */

export function setArmillaryParam(key: keyof ArmillaryParams, value: number): void {
  VIZ_ARM_PARAMS[key] = value;
  if (key === 'glow') {
    if (coreMat) coreMat.uniforms.uGlow.value = value;
    if (coreInnerMat) coreInnerMat.uniforms.uGlow.value = value;
    if (bandMat) bandMat.uniforms.uGlow.value = value;
    for (const r of rings) r.mat.uniforms.uGlow.value = value;
  } else if (key === 'stars') {
    if (starsObj) starsObj.geometry.setDrawRange(0, Math.floor(starTotal * value));
  }
  // spin / tilt 在 update 里实时读取
}

export function applyThemeToVizArmillary(): void {
  const theme = currentTheme();
  // 青铜：固定一个高饱和暖金基色，只轻微混入主题暖色（混太多会变成奶白）
  const bronze = new THREE.Color(0.72, 0.42, 0.12).lerp(theme.uWarmCore, 0.15);
  const base = bronze.clone().multiplyScalar(0.34);
  const edge = theme.uCoolCore.clone().multiplyScalar(0.95);
  if (coreMat) {
    coreMat.uniforms.uGlass.value.copy(theme.uWarmCore).multiplyScalar(0.35);
    coreMat.uniforms.uEdge.value.copy(edge);
  }
  if (coreInnerMat) {
    coreInnerMat.uniforms.uGlass.value.copy(edge);
    coreInnerMat.uniforms.uEdge.value.copy(edge).multiplyScalar(1.5);
  }
  if (bandMat) {
    bandMat.uniforms.uBase.value.copy(base);
    bandMat.uniforms.uEdge.value.copy(edge);
  }
  if (glowMat) glowMat.uniforms.uEdge.value.copy(theme.uCoolCore).multiplyScalar(0.85);
  for (const r of rings) {
    r.mat.uniforms.uBase.value.copy(base);
    r.mat.uniforms.uEdge.value.copy(edge);
  }
  for (const s of shocks) s.mat.uniforms.uEdge.value.copy(edge).multiplyScalar(1.2);
  if (starMat) starMat.uniforms.uStarColor.value.copy(theme.uWarmCore).multiplyScalar(1.15);
}

export function disposeVizArmillary(): void {
  if (group) {
    scene.remove(group);
    group.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.Points) {
        obj.geometry.dispose();
        const m = obj.material as THREE.Material | THREE.Material[];
        if (Array.isArray(m)) m.forEach((x) => x.dispose());
        else m.dispose();
      }
    });
    group = null;
  }
  coreMat = null;
  core = null;
  coreInner = null;
  coreInnerMat = null;
  bandMat = null;
  band = null;
  glowMat = null;
  glowPlate = null;
  rings = [];
  shocks = [];
  starMat = null;
  starsObj = null;
  starGeo = null;
  starTotal = 0;
  peakRef = 0.6;
  bassSlow = 0.6;
  pulse = 0;
  beatStep = 0;
  runPos = 0;
  sinceBeat = 1;
}

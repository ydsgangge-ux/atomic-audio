/**
 * atomicBreath.ts — 原子吐息 · 等离子光柱版
 *
 * === 为什么重做 ===
 * 旧版用 4 层实体圆柱叠加，从侧面看就是一块白色硬边矩形（像贴错的 UI 面板）；
 * 蓄力阶段只有一个地面涟漪 + 一排背鳍光点，基本看不见；
 * 再叠加"全屏闪白 0.9 + 环境染成亮蓝 + FOV 突变 7°"，整块画面会糊成一片淡蓝。
 *
 * === 新版做法 ===
 * 1. 光柱：单个圆柱壳 + 自定义着色器
 *    - 视线夹角做边缘柔化（中心亮、边缘透明），不再有硬边
 *    - 圆柱坐标（cos/sin）采样 fbm 噪声，绕一圈无接缝的等离子丝
 *    - 上升能量条纹 + 顶部渐隐，看起来像"在喷"而不是"立着一块板"
 *    - 4 层不同半径/颜色/噪声速度：白炽芯 → 电蓝 → 外晕 → 散射雾
 * 2. 起点：贴着当前模式的主体中心喷出（浑天仪等的球心、粒子云中心、地形构图中心），
 *    而不是在远处凭空立一根柱子。
 * 3. 蓄力：能量球（顶点噪声蠕动 + 边缘发光）+ 三道环绕光环 + 向心汇聚粒子
 * 4. 释放：球面冲击波壳（边缘 Fresnel + 噪声）+ 底座耀斑 + 光柱 0.2s 拔起
 * 5. 持续：沿光柱上升的能量环
 * 6. 消散：光柱塌缩 + 余烬
 *
 * === 收敛掉的"突兀"来源 ===
 * - 全屏白闪：0.9 → 0.22 且仅 180ms
 * - 镜头：FOV 7° → 1.6°，shake 0.55 → 0.1
 * - 环境染色：亮蓝 0.35 → 暗蓝 0.28（压暗而不是提亮，避免整屏发糊）
 *
 * 触发：手动按钮 / 托盘，或低频与高频同时过阈值（至少间隔 9 秒）。
 */
import * as THREE from 'three';
import { DEPTH, getVizMode } from './config.js';
import { scene, dynamicsState, tintEnvironment, resetEnvironmentTint } from './sceneSetup.js';
import { glowTexture, addRipple, getRippleCountMul } from './terrain.js';
import { spawnBurst } from './particles.js';
import { getRippleMask } from '../main.js';

/* ---------- 配色（MonsterVerse 电光蓝） ---------- */
const COLOR_HOT = new THREE.Color(0xf4feff); // 白炽
const COLOR_INNER = new THREE.Color(0x9fe6ff);
const COLOR_MID = new THREE.Color(0x3fb4ff);
const COLOR_OUTER = new THREE.Color(0x1a4cff);
const COLOR_RING = 0xa9ecff;
const COLOR_EMBER = 0xbfe9ff;
/** 环境染色：压暗的深蓝，避免整屏被提亮糊成一片 */
const COLOR_TINT = new THREE.Color(0x03101c);

/* ---------- 四阶段时长（毫秒） ---------- */
const PHASE = { CHARGE: 1000, RELEASE: 220, SUSTAIN: 760, DECAY: 720 };
/** 光柱最大高度 */
const BEAM_H = 18;

/**
 * 光柱起点：贴着当前模式的主体中心，避免"凭空立一根柱子"的突兀感。
 * 各主体模式的开屏中心见各 viz 模块的 group.position。
 */
const ANCHORS: Record<string, [number, number, number]> = {
  armillary: [0, 8, 0],
  sphere: [0, 8, 0],
  saturn: [0, 8, 0],
  tesseract: [0, 8, 0],
  particles: [0, 5.5, 0],
  kaleidoscope: [0, 0, 0],
};

function resolveAnchor(): { x: number; y: number; z: number } {
  const a = ANCHORS[getVizMode()];
  if (a) return { x: a[0], y: a[1], z: a[2] };
  // 地形类模式：从地形构图中心偏后一点喷出
  return { x: 0, y: 1.4, z: -DEPTH * 0.14 };
}

/* ---------- 公共 GLSL：哈希 + 值噪声 + fbm ---------- */
const NOISE_GLSL = /* glsl */ `
  float hash21(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
      mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }
  float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 4; i++) {
      v += a * vnoise(p);
      p *= 2.03;
      a *= 0.5;
    }
    return v;
  }
`;

/* ============================================================
 * 1. 光柱（4 层圆柱壳 + 着色器）
 * ============================================================ */
const beamGeo = (() => {
  const g = new THREE.CylinderGeometry(1, 1, 1, 40, 1, true);
  // 底部对齐原点，便于按高度缩放
  g.translate(0, 0.5, 0);
  return g;
})();

const BEAM_VERT = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vN;
  varying vec3 vP;
  void main() {
    vUv = uv;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vN = normalize(normalMatrix * normal);
    vP = mv.xyz;
    gl_Position = projectionMatrix * mv;
  }
`;

const BEAM_FRAG = /* glsl */ `
  uniform float uTime;
  uniform float uAlpha;
  uniform float uEdgePow;
  uniform float uNoiseScale;
  uniform float uSpeed;
  uniform vec3 uColor;
  uniform vec3 uHotColor;
  varying vec2 vUv;
  varying vec3 vN;
  varying vec3 vP;

  ${NOISE_GLSL}

  void main() {
    // 视线夹角：正对镜头最亮，侧面轮廓柔和透明，消除硬边
    float facing = clamp(dot(normalize(vN), normalize(-vP)), 0.0, 1.0);
    float edge = pow(facing, uEdgePow);

    // 纵向：底部起爆、顶部渐隐
    float bottom = smoothstep(0.0, 0.05, vUv.y);
    float topFade = 1.0 - smoothstep(0.5, 1.0, vUv.y);

    // 圆柱坐标采样噪声 → 绕一圈无接缝
    float ang = vUv.x * 6.2831853;
    vec2 cyl = vec2(cos(ang), sin(ang));
    vec2 np = cyl * uNoiseScale + vec2(0.0, vUv.y * 4.0 - uTime * uSpeed);
    float n1 = fbm(np);
    float n2 = fbm(np * 2.0 + vec2(7.3, -uTime * uSpeed * 1.35));
    float filaments = smoothstep(0.44, 0.94, n1 * 0.66 + n2 * 0.5);

    // 上升能量条纹
    float ribs = 0.5 + 0.5 * sin(vUv.y * 44.0 - uTime * 9.0 + n1 * 5.0);
    ribs = pow(ribs, 5.0);

    float core = 0.16 + filaments * 0.8 + ribs * 0.34;
    float a = edge * bottom * topFade * core * uAlpha;

    vec3 col = mix(uColor, uHotColor, clamp(filaments * 1.15 + ribs * 0.5, 0.0, 1.0));
    gl_FragColor = vec4(col * a, a);
  }
`;

interface BeamLayer {
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  radius: number;
  /** 基准亮度（每帧乘以全局亮度） */
  base: number;
}

function makeBeamLayer(
  radius: number,
  color: THREE.Color,
  hot: THREE.Color,
  alpha: number,
  edgePow: number,
  noiseScale: number,
  speed: number,
): BeamLayer {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uAlpha: { value: 0 },
      uEdgePow: { value: edgePow },
      uNoiseScale: { value: noiseScale },
      uSpeed: { value: speed },
      uColor: { value: color.clone() },
      uHotColor: { value: hot.clone() },
    },
    vertexShader: BEAM_VERT,
    fragmentShader: BEAM_FRAG,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    depthTest: true,
    side: THREE.FrontSide,
  });
  const mesh = new THREE.Mesh(beamGeo, mat);
  mesh.scale.set(radius, 0.001, radius);
  mesh.visible = false;
  mesh.frustumCulled = false;
  scene.add(mesh);
  return { mesh, mat, radius, base: alpha };
}

const beamLayers: BeamLayer[] = [
  makeBeamLayer(0.3, COLOR_HOT, COLOR_HOT, 1.45, 0.7, 2.4, 2.4),
  makeBeamLayer(0.8, COLOR_INNER, COLOR_HOT, 0.8, 1.7, 3.2, 2.9),
  makeBeamLayer(1.5, COLOR_MID, COLOR_INNER, 0.42, 2.4, 2.4, 1.9),
  makeBeamLayer(2.8, COLOR_OUTER, COLOR_MID, 0.18, 3.2, 1.6, 1.2),
];

/** 写入光柱位置 / 高度 / 亮度（heightRatio 0..1 表示拔起进度） */
function renderBeam(
  ax: number, ay: number, az: number,
  heightRatio: number, brightness: number, now: number,
): void {
  const h = Math.max(0.001, BEAM_H * heightRatio);
  for (const l of beamLayers) {
    l.mesh.position.set(ax, ay, az);
    l.mesh.scale.set(l.radius, h, l.radius);
    l.mesh.visible = brightness > 0.001;
    l.mat.uniforms.uTime.value = now * 0.001;
    l.mat.uniforms.uAlpha.value = l.base * brightness;
  }
}

function hideBeam(): void {
  for (const l of beamLayers) l.mesh.visible = false;
}

/* ============================================================
 * 2. 蓄力：能量球
 * ============================================================ */
const orbMat = new THREE.ShaderMaterial({
  uniforms: {
    uTime: { value: 0 },
    uIntensity: { value: 0 },
    uColor: { value: COLOR_MID.clone() },
    uHot: { value: COLOR_HOT.clone() },
  },
  vertexShader: /* glsl */ `
    uniform float uTime;
    varying vec3 vN;
    varying vec3 vP;
    varying vec3 vPos;
    ${NOISE_GLSL}
    void main() {
      // 顶点噪声蠕动，让球体像在沸腾
      float wob = fbm(position.xy * 1.6 + vec2(uTime * 0.9, uTime * 0.6)) - 0.5;
      vec3 p = position + normal * wob * 0.22;
      vPos = p;
      vec4 mv = modelViewMatrix * vec4(p, 1.0);
      vN = normalize(normalMatrix * normal);
      vP = mv.xyz;
      gl_Position = projectionMatrix * mv;
    }
  `,
  fragmentShader: /* glsl */ `
    uniform float uTime;
    uniform float uIntensity;
    uniform vec3 uColor;
    uniform vec3 uHot;
    varying vec3 vN;
    varying vec3 vP;
    varying vec3 vPos;

    ${NOISE_GLSL}

    void main() {
      float fres = pow(1.0 - clamp(dot(normalize(vN), normalize(-vP)), 0.0, 1.0), 2.0);
      float n = fbm(vPos.xy * 3.2 + vec2(uTime * 0.8, uTime * 0.4)) * 0.6
              + fbm(vPos.zy * 4.4 - vec2(uTime * 1.1, 0.0)) * 0.4;
      float veins = smoothstep(0.44, 0.92, n);
      float a = (0.2 + veins * 0.85 + fres * 1.6) * uIntensity;
      gl_FragColor = vec4(mix(uColor, uHot, veins) * a, a);
    }
  `,
  transparent: true,
  blending: THREE.AdditiveBlending,
  depthWrite: false,
});
const chargeOrb = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 24), orbMat);
chargeOrb.visible = false;
chargeOrb.frustumCulled = false;
scene.add(chargeOrb);

/* ---------- 蓄力：三道环绕光环 ---------- */
const orbitRingGeo = new THREE.TorusGeometry(1, 0.012, 6, 72);
const orbitRings: { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; tilt: number; phase: number }[] = [];
for (let i = 0; i < 3; i++) {
  const mat = new THREE.MeshBasicMaterial({
    color: COLOR_RING,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const m = new THREE.Mesh(orbitRingGeo, mat);
  m.visible = false;
  m.frustumCulled = false;
  scene.add(m);
  orbitRings.push({ mesh: m, mat, tilt: (i * Math.PI) / 3 + 0.4, phase: i * 1.9 });
}

/* ---------- 蓄力：向心汇聚粒子 ---------- */
const CHARGE_PT_COUNT = 260;
const chargePtGeo = new THREE.BufferGeometry();
const chargePtPos = new Float32Array(CHARGE_PT_COUNT * 3);
chargePtGeo.setAttribute('position', new THREE.BufferAttribute(chargePtPos, 3));
/** 每个粒子的种子：起始角、起始半径、起始高度偏移、速度、相位 */
const chargePtSeed = new Float32Array(CHARGE_PT_COUNT * 5);
for (let i = 0; i < CHARGE_PT_COUNT; i++) {
  chargePtSeed[i * 5 + 0] = Math.random() * Math.PI * 2;
  chargePtSeed[i * 5 + 1] = 4.5 + Math.random() * 6.5;
  chargePtSeed[i * 5 + 2] = -4.0 + Math.random() * 8.0;
  chargePtSeed[i * 5 + 3] = 0.55 + Math.random() * 0.9;
  chargePtSeed[i * 5 + 4] = Math.random();
}
const chargePtMat = new THREE.PointsMaterial({
  map: glowTexture,
  color: 0x9fe6ff,
  size: 0.42,
  sizeAttenuation: true,
  transparent: true,
  opacity: 0,
  blending: THREE.AdditiveBlending,
  depthWrite: false,
});
const chargePoints = new THREE.Points(chargePtGeo, chargePtMat);
chargePoints.visible = false;
chargePoints.frustumCulled = false;
scene.add(chargePoints);

/** 蓄力汇聚：粒子从外圈螺旋落向球心 */
function updateChargeParticles(
  ax: number, ay: number, az: number,
  intensity: number, elapsedMs: number,
): void {
  chargePoints.visible = intensity > 0.02;
  if (!chargePoints.visible) return;
  const ell = elapsedMs * 0.001;
  for (let i = 0; i < CHARGE_PT_COUNT; i++) {
    const o = i * 5;
    const ang = chargePtSeed[o];
    const r0 = chargePtSeed[o + 1];
    const yOff = chargePtSeed[o + 2];
    const spd = chargePtSeed[o + 3];
    const ph = chargePtSeed[o + 4];
    // 进度循环：0 在外圈，1 落到球心，越靠近越快（ease-in）
    const prog = (ell * spd * 0.55 + ph) % 1;
    const e = prog * prog;
    const spiral = ang + e * 2.6; // 螺旋收束
    const rad = r0 * (1 - e);
    chargePtPos[i * 3 + 0] = ax + Math.cos(spiral) * rad;
    chargePtPos[i * 3 + 1] = ay + yOff * (1 - e);
    chargePtPos[i * 3 + 2] = az + Math.sin(spiral) * rad;
  }
  chargePtGeo.attributes.position.needsUpdate = true;
  chargePtMat.opacity = intensity * 0.85;
}

/* ============================================================
 * 3. 释放：球面冲击波壳 + 底座耀斑
 * ============================================================ */
const shockShellMat = new THREE.ShaderMaterial({
  uniforms: {
    uProgress: { value: 0 },
    uAlpha: { value: 0 },
    uColor: { value: new THREE.Color(0xbfefff) },
  },
  vertexShader: /* glsl */ `
    varying vec3 vN;
    varying vec3 vP;
    varying vec2 vUv;
    void main() {
      vUv = uv;
      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      vN = normalize(normalMatrix * normal);
      vP = mv.xyz;
      gl_Position = projectionMatrix * mv;
    }
  `,
  fragmentShader: /* glsl */ `
    uniform float uProgress;
    uniform float uAlpha;
    uniform vec3 uColor;
    varying vec3 vN;
    varying vec3 vP;
    varying vec2 vUv;

    ${NOISE_GLSL}

    void main() {
      // 边缘亮、正面透明 → 读起来是"一层壳在扩散"
      float facing = clamp(dot(normalize(vN), normalize(-vP)), 0.0, 1.0);
      float rim = pow(1.0 - facing, 2.4);
      float n = fbm(vUv * 7.0 + vec2(uProgress * 4.0, -uProgress * 2.0));
      float a = rim * (0.45 + n * 0.85) * uAlpha;
      gl_FragColor = vec4(uColor * a, a);
    }
  `,
  transparent: true,
  blending: THREE.AdditiveBlending,
  depthWrite: false,
  side: THREE.DoubleSide,
});
const shockShell = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 20), shockShellMat);
shockShell.visible = false;
shockShell.frustumCulled = false;
scene.add(shockShell);

/** 底座耀斑（面向镜头的 sprite） */
const baseFlareMat = new THREE.SpriteMaterial({
  map: glowTexture,
  color: 0xd8f6ff,
  transparent: true,
  opacity: 0,
  blending: THREE.AdditiveBlending,
  depthWrite: false,
});
const baseFlare = new THREE.Sprite(baseFlareMat);
baseFlare.visible = false;
scene.add(baseFlare);

/* ---------- 沿光柱上升的能量环 ---------- */
const upRingGeo = new THREE.TorusGeometry(1, 0.028, 6, 48);
const UP_RING_COUNT = 10;
interface UpRing {
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  active: boolean;
  t: number;
}
const upRings: UpRing[] = [];
for (let i = 0; i < UP_RING_COUNT; i++) {
  const mat = new THREE.MeshBasicMaterial({
    color: COLOR_RING,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const m = new THREE.Mesh(upRingGeo, mat);
  m.rotation.x = Math.PI / 2;
  m.visible = false;
  m.frustumCulled = false;
  scene.add(m);
  upRings.push({ mesh: m, mat, active: false, t: 0 });
}
let upRingTimer = 0;
/** 能量环的起始高度（随光柱起点变化） */
let upRingBaseY = 0;

function spawnUpRing(x: number, z: number): void {
  const slot = upRings.find((r) => !r.active) || upRings[0];
  slot.active = true;
  slot.t = 0;
  slot.mesh.visible = true;
  slot.mesh.position.set(x, upRingBaseY + 0.3, z);
  slot.mesh.scale.set(0.45, 0.45, 0.45);
  slot.mat.opacity = 0.75;
}

/** 每帧推进上升能量环（由 main 通过 updateBreathEffectRings 调用） */
export function updateBreathEffectRings(dtk: number): void {
  for (const r of upRings) {
    if (!r.active) continue;
    r.t += dtk;
    const p = r.t / 42;
    r.mesh.position.y = upRingBaseY + 0.3 + p * BEAM_H * 0.85;
    const sc = 0.8 + p * 1.3;
    r.mesh.scale.set(sc, sc, sc);
    r.mat.opacity = Math.max(0, 0.75 * (1 - p) * (1 - p));
    if (p >= 1) {
      r.active = false;
      r.mesh.visible = false;
    }
  }
}

/* ============================================================
 * 4. 屏幕闪光（短促、低强度，只做一下"电光"提示）
 * ============================================================ */
function flashScreen(): void {
  const el = document.getElementById('flash-overlay');
  if (!el) return;
  el.style.transition = 'none';
  el.style.opacity = '0.22';
  requestAnimationFrame(() => {
    el.style.transition = 'opacity 180ms ease-out';
    el.style.opacity = '0';
  });
}

/* ============================================================
 * 5. 状态机
 * ============================================================ */
interface BreathState {
  start: number;
  x: number;
  y: number;
  z: number;
  releaseTriggered: boolean;
  /** 消散阶段火花计时 */
  emberTimer: number;
}

let breath: BreathState | null = null;
let lastBreathTime = -99999;

export function isBreathActive(): boolean {
  return !!breath;
}

export function triggerAtomicBreath(): void {
  if (breath) return;
  const a = resolveAnchor();
  breath = {
    start: performance.now(),
    x: a.x,
    y: a.y,
    z: a.z,
    releaseTriggered: false,
    emberTimer: 0,
  };
  lastBreathTime = breath.start;
  upRingBaseY = a.y;
  chargeOrb.position.set(a.x, a.y, a.z);
  baseFlare.position.set(a.x, a.y, a.z);
  shockShell.position.set(a.x, a.y, a.z);
}

/** 统一隐藏所有元素（结束时调用） */
function hideAll(): void {
  hideBeam();
  chargeOrb.visible = false;
  chargePoints.visible = false;
  baseFlare.visible = false;
  shockShell.visible = false;
  for (const r of orbitRings) r.mesh.visible = false;
  for (const r of upRings) {
    r.active = false;
    r.mesh.visible = false;
  }
}

export function updateAtomicBreath(now: number, dt: number): void {
  if (!breath) return;
  const age = now - breath.start;
  const { CHARGE, RELEASE, SUSTAIN, DECAY } = PHASE;
  const total = CHARGE + RELEASE + SUSTAIN + DECAY;
  const tSec = now * 0.001;
  const { x, y, z } = breath;

  if (age <= CHARGE) {
    /* ---------- 蓄力：能量球 + 环绕光环 + 向心粒子 ---------- */
    const p = age / CHARGE;
    const ease = p * p * (3 - 2 * p); // smoothstep
    chargeOrb.visible = true;
    chargeOrb.position.set(x, y, z);
    const orbScale = 0.3 + ease * 2.3 + Math.sin(tSec * 18) * 0.02 * p;
    chargeOrb.scale.setScalar(orbScale);
    orbMat.uniforms.uTime.value = tSec;
    orbMat.uniforms.uIntensity.value = 0.25 + ease * 1.5;

    // 三道环绕光环：越蓄越快、越大（半径要大于主体，否则会被主体挡住）
    orbitRings.forEach((r, i) => {
      const rr = 1.6 + ease * 2.8;
      const ang = tSec * (1.4 + ease * 6.5) + r.phase;
      r.mesh.visible = true;
      r.mesh.position.set(
        x + Math.cos(ang) * rr * 0.4,
        y + Math.sin(ang * 1.7) * rr * 0.55,
        z + Math.sin(ang) * rr * 0.4,
      );
      r.mesh.rotation.set(r.tilt + ang * 0.8, ang * 1.3, ang * 0.6);
      const s = rr * (0.75 + i * 0.12);
      r.mesh.scale.set(s, s, s);
      r.mat.opacity = ease * (0.5 - i * 0.1);
    });

    updateChargeParticles(x, y, z, ease, age);

    // 底座预热：有一点微光，但不至于整屏发亮
    baseFlare.visible = true;
    const fs = 1.6 + ease * 3.0;
    baseFlare.scale.set(fs, fs, 1);
    baseFlareMat.opacity = ease * 0.35;

    tintEnvironment(COLOR_TINT, ease * 0.3);
    dynamicsState.timeScale = 1 - ease * 0.05;
  } else if (age <= CHARGE + RELEASE) {
    /* ---------- 释放：光柱拔起 + 冲击波壳 ---------- */
    if (!breath.releaseTriggered) {
      breath.releaseTriggered = true;
      chargeOrb.visible = false;
      chargePoints.visible = false;
      for (const r of orbitRings) r.mesh.visible = false;
      shockShell.visible = true;
      shockShellMat.uniforms.uProgress.value = 0;
      shockShellMat.uniforms.uAlpha.value = 1;
      shockShell.scale.setScalar(0.6);
      dynamicsState.shake = 0.1;
      dynamicsState.fovPunch = 1.6;
      dynamicsState.timeScale = 0.9;
      if ((getRippleMask() & 8) && getRippleCountMul() > 0) {
        addRipple(x, z, 3.0, true);
        addRipple(x, z, 2.2, true);
      }
      flashScreen();
    }
    const p = (age - CHARGE) / RELEASE;
    const grow = Math.min(1, p * 2.4);
    renderBeam(x, y, z, grow, 1.25 - p * 0.25, now);
    baseFlare.visible = true;
    const fs = 4.0 + p * 3.5;
    baseFlare.scale.set(fs, fs, 1);
    baseFlareMat.opacity = 0.55;
    tintEnvironment(COLOR_TINT, 0.28);
  } else if (age <= CHARGE + RELEASE + SUSTAIN) {
    /* ---------- 持续：光柱稳定喷射 + 上升环 ---------- */
    const p = (age - CHARGE - RELEASE) / SUSTAIN;
    const flicker = 0.92 + Math.sin(tSec * 31) * 0.04 + Math.sin(tSec * 13.3) * 0.04;
    renderBeam(x, y, z, 1, flicker * (1 - p * 0.1), now);
    baseFlare.visible = true;
    const fs = 7.0 + Math.sin(tSec * 24) * 0.4;
    baseFlare.scale.set(fs, fs, 1);
    baseFlareMat.opacity = 0.5 * (1 - p * 0.2);

    upRingTimer += dt;
    if (upRingTimer > 90) {
      upRingTimer = 0;
      spawnUpRing(x, z);
    }
    tintEnvironment(COLOR_TINT, 0.22 * (1 - p));
    dynamicsState.timeScale = 0.95 + p * 0.05;
  } else if (age <= total) {
    /* ---------- 消散：光柱塌缩 + 余烬 ---------- */
    const p = (age - CHARGE - RELEASE - SUSTAIN) / DECAY;
    const shrink = 1 - p * p;
    renderBeam(x, y, z, shrink, (1 - p) * 0.95, now);
    baseFlareMat.opacity = 0.5 * (1 - p) * (1 - p);
    const fs = 7.0 * (1 - p * 0.6);
    baseFlare.scale.set(fs, fs, 1);
    if (p > 0.35) {
      breath.emberTimer += dt;
      if (breath.emberTimer > 180) {
        breath.emberTimer = 0;
        spawnBurst(x, y + Math.random() * 1.4, z, COLOR_EMBER);
      }
    }
    tintEnvironment(COLOR_TINT, 0.22 * (1 - p));
    dynamicsState.timeScale = 1;
  } else {
    /* ---------- 结束 ---------- */
    hideAll();
    spawnBurst(x, y, z, COLOR_EMBER);
    resetEnvironmentTint();
    dynamicsState.timeScale = 1;
    breath = null;
    return;
  }

  // 冲击波壳：释放后 800ms 内扩散
  if (shockShell.visible) {
    const q = Math.min(1, (age - CHARGE) / 800);
    shockShellMat.uniforms.uProgress.value = q;
    // 先亮后暗，扩散到 12 个单位时几乎消失
    shockShellMat.uniforms.uAlpha.value = Math.sin(Math.min(1, q * 1.4) * Math.PI) * 0.9;
    shockShell.scale.setScalar(1.2 + q * 17);
    if (q >= 1) shockShell.visible = false;
  }
}

/**
 * 像"必杀技"一样稀有：低频+高频同时冲到极端强度才会自动触发，至少间隔 9 秒。
 */
export function checkClimax(bass: number, treble: number, now: number): void {
  if (breath) return;
  if (now - lastBreathTime < 9000) return;
  if (bass > 0.55 && treble > 0.45) {
    triggerAtomicBreath();
  }
}

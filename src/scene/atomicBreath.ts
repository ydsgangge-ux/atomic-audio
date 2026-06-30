/**
 * atomicBreath.ts — 原子吐息 · MonsterVerse 配色版（IMAX 增强 + 蓄力能量波版）
 *
 * 致敬：Godzilla 2014 / King of the Monsters / Godzilla vs Kong
 *
 * === 本次升级：哥斯拉蓄力式多层能量波 ===
 * 蓄力阶段从身体（中心点）一层一层往外发出能量波（白色涟漪），
 * 每层波纹逐渐变大、变快、变亮，模拟"蓄力充能"的视觉语言。
 * 释放时所有波纹汇聚成主光柱。
 *
 * === 完整特效清单 ===
 * 1. 蓄力能量波：从中心向外多层白色涟漪扩散（关键升级）
 * 2. 蓄力背鳍：7 个 sprite 依次点亮，橙红→电蓝→白炽三段变色
 * 3. 四层光柱：白炽核心 + 电蓝中层 + 外层光晕 + 最外层散射雾
 * 4. 上升脉冲环：释放期间沿光柱向上飘升的 10 个 torus
 * 5. 冲击波涟漪：释放瞬间双重涟漪从光柱底部扩散
 * 6. 镜头动态：释放瞬间触发 shake + FOV punch + 慢动作 timeScale
 * 7. 环境染色：蓄力/释放期间 fog/clearColor 染成电光蓝
 * 8. 屏幕白闪：释放瞬间全屏闪白（DOM 层 overlay）
 * 9. 余烬粒子：消散阶段淡蓝白色火花持续爆裂
 *
 * 触发：低频+高频同时冲到极端强度自动触发（至少间隔 9 秒），或手动按钮。
 */
import * as THREE from 'three';
import { DEPTH } from './config.js';
import { scene, dynamicsState, tintEnvironment, resetEnvironmentTint } from './sceneSetup.js';
import { glowTexture, addRipple, getRippleCountMul } from './terrain.js';
import { spawnBurst } from './particles.js';
import { getRippleMask } from '../main.js';

/* ---------- MonsterVerse 标志性配色 ---------- */
const COLOR_CRACK = new THREE.Color(0xff5a2e);      // 蓄力初期：橙红裂纹热光
const COLOR_CHARGE = new THREE.Color(0x2ea8ff);     // 蓄力后期：电光蓝
const COLOR_WHITE_HOT = new THREE.Color(0xf2ffff);  // 释放核心：近乎纯白
const COLOR_GLOW = new THREE.Color(0x36c6ff);       // 释放外层：浓烈蓝色光晕
const COLOR_OUTER = new THREE.Color(0x1a6aff);      // 最外层散射雾：深蓝
const COLOR_RING = new THREE.Color(0xa9ecff);       // 上升脉冲环：淡青
const COLOR_EMBER = 0xbfe9ff;                       // 消散后的余烬粒子：淡蓝白

/* ---------- 四阶段时长（毫秒） ---------- */
const BREATH_PHASES = { CHARGE: 900, RELEASE: 150, SUSTAIN: 420, DECAY: 600 };

interface BreathState {
  start: number;
  x: number;
  z: number;
  maxHeight: number;
  releaseTriggered: boolean;
  /** 蓄力波上次触发时刻 */
  lastWaveTime: number;
}

let breath: BreathState | null = null;
let lastBreathTime = -99999;

/* ---------- 蓄力能量波：从中心向外多层白色涟漪 ---------- */
/**
 * 蓄力阶段像哥斯拉身体充能，每隔一段时间从中心点
 * 发出一层白色涟漪（isWhite=true），随着蓄力进度
 * 间隔越来越短、强度越来越大。
 */
function spawnChargeWave(x: number, z: number, strength: number): void {
  // isWhite=true 让地形片段着色器把波纹区域染成纯白
  // 光波种类掩码 bit3 = 原子吐息涟漪
  if ((getRippleMask() & 8) && getRippleCountMul() > 0) addRipple(x, z, strength, true);
}

/* ---------- 蓄力阶段：7 个"背鳍"灯，依次点亮、越来越快 ---------- */
const SPINE_COUNT = 7;
const spineSprites: THREE.Sprite[] = [];
for (let i = 0; i < SPINE_COUNT; i++) {
  const mat = new THREE.SpriteMaterial({
    map: glowTexture,
    color: COLOR_CRACK,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const s = new THREE.Sprite(mat);
  s.visible = false;
  scene.add(s);
  spineSprites.push(s);
}

function updateSpines(x: number, z: number, p: number, now: number): void {
  const speed = 0.012 + p * 0.07;
  for (let i = 0; i < SPINE_COUNT; i++) {
    const dist = Math.abs(i - (SPINE_COUNT - 1) / 2);
    const phase = now * speed - dist * 1.1;
    const pulse = 0.5 + 0.5 * Math.sin(phase);
    const intensity = p * p * (0.3 + 0.7 * pulse);
    const s = spineSprites[i];
    s.visible = true;
    s.position.set(x + (i - (SPINE_COUNT - 1) / 2) * 0.7, 0.4, z);
    const sc = 0.35 + intensity * 0.55;
    s.scale.set(sc, sc, 1);
    s.material.opacity = Math.min(0.95, 0.15 + intensity);
    s.material.color
      .copy(COLOR_CRACK)
      .lerp(COLOR_CHARGE, Math.min(1, p * 1.3))
      .lerp(COLOR_WHITE_HOT, Math.max(0, p - 0.75) * 4 * intensity);
  }
}

function hideSpines(): void {
  spineSprites.forEach((s) => {
    s.visible = false;
  });
}

/* ---------- 释放阶段：四层光柱 ---------- */
function makeCylinderGeo(rTop: number, rBottom: number): THREE.CylinderGeometry {
  const g = new THREE.CylinderGeometry(rTop, rBottom, 1, 16, 1, true);
  g.translate(0, 0.5, 0);
  return g;
}
const breathCoreGeo = makeCylinderGeo(0.32, 0.46);
const breathMidGeo = makeCylinderGeo(0.55, 0.72);
const breathGlowGeo = makeCylinderGeo(0.85, 1.05);
const breathOuterGeo = makeCylinderGeo(1.4, 1.7);

function makeBreathMat(color: THREE.Color): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
}
const breathCoreMat = makeBreathMat(COLOR_WHITE_HOT);
const breathMidMat = makeBreathMat(COLOR_GLOW);
const breathGlowMat = makeBreathMat(COLOR_GLOW);
const breathOuterMat = makeBreathMat(COLOR_OUTER);
const breathCoreMesh = new THREE.Mesh(breathCoreGeo, breathCoreMat);
const breathMidMesh = new THREE.Mesh(breathMidGeo, breathMidMat);
const breathGlowMesh = new THREE.Mesh(breathGlowGeo, breathGlowMat);
const breathOuterMesh = new THREE.Mesh(breathOuterGeo, breathOuterMat);
[breathCoreMesh, breathMidMesh, breathGlowMesh, breathOuterMesh].forEach((m) => {
  m.visible = false;
  m.frustumCulled = false;
  scene.add(m);
});

function setBreathMeshesPosition(x: number, z: number): void {
  breathCoreMesh.position.set(x, 0, z);
  breathMidMesh.position.set(x, 0, z);
  breathGlowMesh.position.set(x, 0, z);
  breathOuterMesh.position.set(x, 0, z);
}
function setBreathMeshesScale(s: number, h: number): void {
  breathCoreMesh.scale.set(s, h, s);
  breathMidMesh.scale.set(s, h, s);
  breathGlowMesh.scale.set(s, h, s);
  breathOuterMesh.scale.set(s, h, s);
}
function setBreathMeshesOpacity(core: number, mid: number, glow: number, outer: number): void {
  breathCoreMat.opacity = core;
  breathMidMat.opacity = mid;
  breathGlowMat.opacity = glow;
  breathOuterMat.opacity = outer;
}
function showBreathMeshes(show: boolean): void {
  breathCoreMesh.visible = show;
  breathMidMesh.visible = show;
  breathGlowMesh.visible = show;
  breathOuterMesh.visible = show;
}

/* ---------- 沿光柱向上飘升的能量环 ---------- */
const breathRingGeo = new THREE.TorusGeometry(1, 0.05, 8, 24);
const BREATH_RING_COUNT = 10;
interface BreathRing {
  mesh: THREE.Mesh;
  active: boolean;
  t: number;
}
const breathRings: BreathRing[] = [];
for (let i = 0; i < BREATH_RING_COUNT; i++) {
  const mat = new THREE.MeshBasicMaterial({
    color: COLOR_RING,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const m = new THREE.Mesh(breathRingGeo, mat);
  m.rotation.x = Math.PI / 2;
  m.visible = false;
  m.frustumCulled = false;
  scene.add(m);
  breathRings.push({ mesh: m, active: false, t: 0 });
}
let breathRingTimer = 0;

function spawnBreathRing(x: number, z: number): void {
  const slot = breathRings.find((r) => !r.active) || breathRings[0];
  slot.active = true;
  slot.t = 0;
  slot.mesh.visible = true;
  slot.mesh.position.set(x, 0.2, z);
  slot.mesh.scale.set(0.5, 0.5, 0.5);
  (slot.mesh.material as THREE.MeshBasicMaterial).opacity = 0.8;
}
function updateBreathRings(dtk: number): void {
  for (const r of breathRings) {
    if (!r.active) continue;
    r.t += dtk;
    const p = r.t / 26;
    const topH = breath ? breath.maxHeight : 10;
    r.mesh.position.y = 0.2 + p * topH;
    const sc = 0.5 + p * 0.7;
    r.mesh.scale.set(sc, sc, sc);
    const mat = r.mesh.material as THREE.MeshBasicMaterial;
    mat.opacity = Math.max(0, 0.8 * (1 - p));
    if (p >= 1) {
      r.active = false;
      r.mesh.visible = false;
    }
  }
}

/* ---------- 屏幕白闪 ---------- */
function flashScreen(): void {
  const el = document.getElementById('flash-overlay');
  if (!el) return;
  el.style.transition = 'none';
  el.style.opacity = '0.9';
  requestAnimationFrame(() => {
    el.style.transition = 'opacity 480ms ease-out';
    el.style.opacity = '0';
  });
}

/* ---------- 公共 API ---------- */
export function isBreathActive(): boolean {
  return !!breath;
}

export function triggerAtomicBreath(x = 0, z = -DEPTH * 0.12): void {
  if (breath) return;
  breath = {
    start: performance.now(),
    x,
    z,
    maxHeight: 13 + Math.random() * 3,
    releaseTriggered: false,
    lastWaveTime: 0,
  };
  lastBreathTime = breath.start;
  setBreathMeshesPosition(x, z);
}

export function updateAtomicBreath(now: number, dt: number): void {
  if (!breath) return;
  const age = now - breath.start;
  const { CHARGE, RELEASE, SUSTAIN, DECAY } = BREATH_PHASES;
  const total = CHARGE + RELEASE + SUSTAIN + DECAY;

  if (age <= CHARGE) {
    // === 蓄力阶段：多层能量波从中心扩散 + 背鳍点亮 + 环境染蓝 ===
    const p = age / CHARGE;
    updateSpines(breath.x, breath.z, p, now);
    tintEnvironment(COLOR_CHARGE, p * 0.35);
    dynamicsState.timeScale = 1 - p * 0.3;

    // 关键升级：蓄力能量波
    // 间隔从 280ms 递减到 90ms，强度从 0.6 递增到 2.2
    const waveInterval = 280 - p * 190;
    const waveStrength = 0.6 + p * 1.6;
    if (now - breath.lastWaveTime > waveInterval) {
      breath.lastWaveTime = now;
      spawnChargeWave(breath.x, breath.z, waveStrength);
      // 蓄力末期额外发一个中心强化波
      if (p > 0.6) {
        spawnChargeWave(breath.x, breath.z, waveStrength * 0.5);
      }
    }
  } else if (age <= CHARGE + RELEASE) {
    // === 释放阶段 ===
    if (!breath.releaseTriggered) {
      breath.releaseTriggered = true;
      hideSpines();
      dynamicsState.shake = 0.55;
      dynamicsState.fovPunch = 7;
      dynamicsState.timeScale = 0.4;
      // 释放瞬间：双重白色冲击波（受光波种类掩码 bit3 控制）
      if ((getRippleMask() & 8) && getRippleCountMul() > 0) {
        addRipple(breath.x, breath.z, 3.0, true);
        addRipple(breath.x, breath.z, 2.4, true);
      }
      flashScreen();
    }
    const p = (age - CHARGE) / RELEASE;
    showBreathMeshes(true);
    const h = breath.maxHeight * Math.min(1, p * 1.4);
    setBreathMeshesScale(1, Math.max(0.02, h));
    setBreathMeshesOpacity(0.92, 0.7, 0.6, 0.35);
    tintEnvironment(COLOR_CHARGE, 0.45);
    dynamicsState.timeScale = 0.4 + p * 0.4;
  } else if (age <= CHARGE + RELEASE + SUSTAIN) {
    // === 持续阶段 ===
    const p = (age - CHARGE - RELEASE) / SUSTAIN;
    const wobble = 1 + Math.sin(now * 0.025) * 0.05;
    setBreathMeshesScale(wobble, breath.maxHeight);
    setBreathMeshesOpacity(0.88 - p * 0.1, 0.65 - p * 0.08, 0.55 - p * 0.1, 0.3 - p * 0.05);
    breathRingTimer += dt;
    if (breathRingTimer > 85) {
      breathRingTimer = 0;
      spawnBreathRing(breath.x, breath.z);
    }
    tintEnvironment(COLOR_CHARGE, 0.4 - p * 0.15);
    dynamicsState.timeScale = 0.8 + p * 0.2;
  } else if (age <= total) {
    // === 消散阶段 ===
    const p = (age - CHARGE - RELEASE - SUSTAIN) / DECAY;
    const h = breath.maxHeight * (1 - p);
    setBreathMeshesScale(1, Math.max(0.01, h));
    setBreathMeshesOpacity(0.88 * (1 - p), 0.6 * (1 - p), 0.5 * (1 - p), 0.28 * (1 - p));
    if (p > 0.8 && Math.random() < 0.35) {
      spawnBurst(breath.x, h * 0.4, breath.z, COLOR_EMBER);
    }
    tintEnvironment(COLOR_CHARGE, 0.25 * (1 - p));
    dynamicsState.timeScale = 1;
  } else {
    // === 结束 ===
    showBreathMeshes(false);
    hideSpines();
    spawnBurst(breath.x, 0.5, breath.z, COLOR_EMBER);
    resetEnvironmentTint();
    dynamicsState.timeScale = 1;
    breath = null;
  }
}

export function updateBreathEffectRings(dtk: number): void {
  updateBreathRings(dtk);
}

/**
 * 像"必杀技"一样稀有：低频+高频同时冲到极端强度才会自动触发，至少间隔 9 秒。
 */
export function checkClimax(bass: number, treble: number, now: number): void {
  if (breath) return;
  if (now - lastBreathTime < 9000) return;
  if (bass > 0.55 && treble > 0.45) {
    triggerAtomicBreath(0, -DEPTH * 0.12);
  }
}

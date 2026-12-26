/**
 * vizStage.ts — 舞台灯光秀（演唱会灯效版）
 *
 * === 本次重做 ===
 * 旧版问题：几条硬边白锥 + 亮网格地板 + 四根立柱，像纸模型，没有演出氛围。
 *
 * 新版按真实演出的构成来搭：
 * 1. 场馆：深色天幕球壳（挡住原本的蓝雾背景），地面铺深色舞台地胶（2m 网格淡淡透出）
 * 2. 灯位：前桁架吊 8~14 台摇头灯（带斜撑的桁架 + 吊索），后桁架 6 台反向打向天空的光束，
 *    两侧各一台 FOH 追光（白光，缓慢扫舞台）
 * 3. 光束：体积锥 + 内芯双锥，边缘按视角柔化、灯口最亮、末端淡出，
 *    叠加正弦烟雾扰动，做出"空气里有烟"的体积感（不采样贴图，纯 GPU 计算）
 * 4. 烟机雾：三层贴地雾片，噪声流动，随风缓慢漂移，被光束与频闪点亮
 * 5. 舞台背板：LED 屏（竖向频谱柱 + 扫描线 + 频闪白闪），两侧竖向灯带，地面有背板反光
 * 6. 观众视角：真鼓点触发镜头轻微震动 + FOV 轻微 punch
 *
 * 音频映射（按真实灯控台的思路做 cue 程序）：
 * - 鼓点 → 整排摇头灯换灯位（快甩到位）、亮度脉冲、颜色滚动一格、镜头轻震
 * - 每四拍 → 频闪；低频越强，换灯位越密（一拍一换）
 * - 频段分组：前区左段=低频、中段=中频、右段=高频；后区=高频瞬态；两侧追光=人声/中高频
 * - 没有可用音频时按 96BPM 程序时钟推进，灯位 cue 不会停
 *
 * 调参：
 * - glow   整体亮度
 * - beams  摇头灯数量（变化时重建）
 * - speed  扫频速度
 * - strobe 频闪强度
 */
import * as THREE from 'three';
import { scene, dynamicsState } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt } from './config.js';
import { glowTexture } from './terrain.js';
import { setParticlesEnabled } from './particles.js';

export interface StageParams {
  /** 整体亮度 (0.2~2) */
  glow: number;
  /** 摇头灯数量倍率 (0.5~1) */
  beams: number;
  /** 扫频速度 (0~3) */
  speed: number;
  /** 频闪强度 (0~1) */
  strobe: number;
}

export const VIZ_STAGE_PARAMS: StageParams = {
  glow: 1.0,
  beams: 1.0,
  speed: 1.0,
  strobe: 1.0,
};

const MAX_BEAMS = 14;
/** 前桁架高度 */
const TRUSS_Y = 9.0;
/** 前桁架在观众一侧的位置 */
const FRONT_Z = 2.2;
/** 后桁架位置 */
const REAR_Z = -5.2;
/** LED 背板位置 */
const WALL_Z = -8.6;
/** 桁架跨度的一半 */
const TRUSS_HALF = 8.6;

type BeamKind = 'front' | 'rear' | 'follow';

interface Beam {
  kind: BeamKind;
  head: THREE.Group;
  headPos: THREE.Vector3;
  coneOuter: THREE.Mesh;
  coneCore: THREE.Mesh;
  matOuter: THREE.ShaderMaterial;
  matCore: THREE.ShaderMaterial;
  pool: THREE.Mesh;
  poolMat: THREE.ShaderMaterial;
  glow: THREE.Sprite;
  glowMat: THREE.SpriteMaterial;
  color: THREE.Color;
  target: THREE.Color;
  /** 水平角 / 俯仰角（>0 向下，<0 向上） */
  az: number;
  el: number;
  azT: number;
  elT: number;
  /** 静态扇开基准角（让一排灯呈扇形铺开） */
  azBase: number;
  /** 张角（tan 半角） */
  tan: number;
  /** 当前锥体长度 */
  len: number;
  phase: number;
  seed: number;
}

let group: THREE.Group | null = null;
let floorMat: THREE.ShaderMaterial | null = null;
let wallMat: THREE.ShaderMaterial | null = null;
let reflMat: THREE.ShaderMaterial | null = null;
let hazeMats: THREE.ShaderMaterial[] = [];
let sideStripMats: THREE.MeshBasicMaterial[] = [];
let beams: Beam[] = [];
let palette: THREE.Color[] = [];

let bassAvg = 0;
let strobeFlash = 0;
let kickPulse = 0;
let beatIndex = 0;
let cueIndex = 0;
let cueT = -10;
let lastKickT = -10;
let lastBeatT = -10;
let frontTotal = 1;
let fanOpen = 1;
let chaseIndex = 0;

/* ============================================================
 * 单位圆锥：锥顶在原点，沿 -Y 延伸，长度/半径都是 1
 * 每帧用 scale 拉伸，避免重建几何
 * ============================================================ */
const unitConeGeo = (() => {
  // 段数要够高：段数太低时锥体底边是 20 边形，投影到地面/远处会混叠成一圈虚线
  const g = new THREE.ConeGeometry(1, 1, 64, 1, true);
  g.translate(0, -0.5, 0);
  return g;
})();

const UP = new THREE.Vector3(0, -1, 0);

/* ---------- 体积光束着色器 ---------- */
const beamVS = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vNormalV;
  varying vec3 vViewDir;
  varying float vWorldY;
  void main() {
    vUv = uv;
    vNormalV = normalize(normalMatrix * normal);
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vViewDir = normalize(-mv.xyz);
    vWorldY = (modelMatrix * vec4(position, 1.0)).y;
    gl_Position = projectionMatrix * mv;
  }
`;

const beamFS = /* glsl */ `
  uniform vec3 uColor;
  uniform float uIntensity;
  uniform float uTime;
  uniform float uSeed;
  uniform float uCore;
  varying vec2 vUv;
  varying vec3 vNormalV;
  varying vec3 vViewDir;
  varying float vWorldY;

  void main() {
    // vUv.y：1 = 灯口，0 = 光束末端
    // 必须 clamp：锥体底边插值会出现极小的负 uv，pow(负数, 小数) 产生 NaN，渲染成黑色点，
    // 沿锥体边缘就会连成一圈"黑色虚线"（之前的黑圈就是它）
    float along = clamp(vUv.y, 0.0, 1.0);
    float tip = smoothstep(0.0, 0.06, along);   // 灯口柔化，避免硬切边
    // 末端淡出：光束落点附近要彻底淡掉，否则锥体底部边缘会在地面形成一圈虚线环
    float tail = smoothstep(0.0, 0.38, along);
    // 体积厚度：正对视线最亮，轮廓处衰减到 0（没有硬轮廓线，就不会出现虚线状的牛顿环/混叠）
    float face = abs(dot(normalize(vNormalV), normalize(vViewDir)));
    float thick = pow(face, 0.95);
    // 烟尘扰动：只用低频，避免高频条纹在锥体表面/落点处混叠成一圈圈虚线
    float smoke = 0.72
        + 0.14 * sin(along * 5.0 - uTime * 1.2 + uSeed)
        + 0.10 * sin(along * 2.3 + vUv.x * 3.0 + uSeed * 1.7);
    float body = pow(along, 1.45 + (1.0 - uCore) * 0.55) * thick * smoke * tail * tip;
    // 贴地淡出：离地 0.9m 内逐渐消失，避免锥体底部边缘在地面切出一圈虚线
    float ground = smoothstep(0.0, 0.9, vWorldY);
    body *= ground;
    vec3 col = mix(uColor, vec3(1.0), 0.03 + uCore * 0.16)
             * (0.55 + along * (0.7 + uCore * 0.8));
    float alpha = body * uIntensity * (0.07 + uCore * 0.09);
    gl_FragColor = vec4(col * (1.0 + uCore * 0.35), alpha);
  }
`;

/* ---------- 地板光斑 ---------- */
const poolVS = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const poolFS = /* glsl */ `
  uniform vec3 uColor;
  uniform float uIntensity;
  varying vec2 vUv;
  void main() {
    vec2 c = vUv - 0.5;
    float d = length(c) * 2.0;
    // 更柔的衰减：光斑边缘过渡更长，避免出现明显的环状色带
    float core = smoothstep(1.0, 0.05, d);
    float a = pow(core, 1.8) * uIntensity * 0.3;
    vec3 col = uColor * (0.85 + core * 0.75);
    gl_FragColor = vec4(col, a);
  }
`;

/* ---------- 舞台地胶 ---------- */
const floorVS = /* glsl */ `
  varying vec2 vXZ;
  varying float vDepth;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vXZ = wp.xz;
    vec4 mv = viewMatrix * wp;
    vDepth = -mv.z;
    gl_Position = projectionMatrix * mv;
  }
`;

const floorFS = /* glsl */ `
  uniform vec3 uFloorColor;
  varying vec2 vXZ;
  varying float vDepth;
  void main() {
    // 2m 方格的接缝
    vec2 g = abs(fract(vXZ * 0.5) - 0.5);
    float line = smoothstep(0.484, 0.5, max(g.x, g.y));
    // 地胶细微噪点
    float n = fract(sin(dot(floor(vXZ * 3.0), vec2(12.98, 78.23))) * 43758.5);
    vec3 col = uFloorColor * (0.65 + line * 0.06 + n * 0.05);
    // 远处淡出成黑，和天幕自然衔接
    col *= 1.0 - smoothstep(22.0, 48.0, vDepth);
    gl_FragColor = vec4(col, 1.0);
  }
`;

/* ---------- LED 背板 ---------- */
const wallVS = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const wallFS = /* glsl */ `
  uniform vec3 uColorA;
  uniform vec3 uColorB;
  uniform float uTime;
  uniform float uEnergy;
  uniform float uFlash;
  uniform float uKick;
  varying vec2 vUv;

  float hash11(float n) { return fract(sin(n * 12.9898) * 43758.5453); }

  void main() {
    vec2 uv = vUv;
    vec3 base = mix(uColorA, uColorB, smoothstep(0.0, 1.0, uv.y));
    // 底色：极暗的两色渐变，当作屏幕的"黑位"
    vec3 col = base * 0.012;

    // 竖向频谱柱
    float cols = 26.0;
    float cx = floor(uv.x * cols);
    float fx = fract(uv.x * cols);
    float rnd = hash11(cx * 3.7 + 1.3);
    float sweep = 0.5 + 0.5 * sin(uv.x * 12.566 - uTime * 1.6);
    float h = 0.06 + (0.18 + 0.62 * sweep) * (0.35 + uEnergy * 0.9) * (0.55 + rnd * 0.75);
    h = clamp(h + uKick * 0.2, 0.04, 1.0);
    float inside = step(uv.y, h);
    float gap = smoothstep(0.0, 0.08, fx) * smoothstep(1.0, 0.92, fx);
    col += base * (0.32 - uv.y * 0.18) * inside * gap;

    // 扫描线，让背板像一块屏而不是发光板
    col *= 0.86 + 0.14 * sin(uv.y * 220.0 - uTime * 6.0);

    // 四边压暗
    float edge = smoothstep(0.0, 0.05, uv.x) * smoothstep(1.0, 0.95, uv.x)
               * smoothstep(0.0, 0.06, uv.y) * smoothstep(1.0, 0.9, uv.y);
    col *= edge;

    // 频闪白闪
    col += vec3(0.5, 0.55, 0.7) * uFlash * 0.25 * edge;

    gl_FragColor = vec4(col, 1.0);
  }
`;

/* ---------- 舞台地胶上的 LED 屏反光 ---------- */
const reflVS = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const reflFS = /* glsl */ `
  uniform vec3 uColorA;
  uniform vec3 uColorB;
  uniform float uTime;
  uniform float uEnergy;
  varying vec2 vUv;
  void main() {
    // uv.y = 1 靠近背板，反光最强
    float fade = pow(vUv.y, 2.6) * smoothstep(0.0, 0.12, vUv.y);
    float bars = 0.55 + 0.45 * sin(vUv.x * 42.0 + uTime * 1.2);
    float blur = 0.5 + 0.5 * sin(vUv.x * 7.0 - uTime * 0.4);
    vec3 col = mix(uColorA, uColorB, vUv.y) * (0.3 + bars * 0.35 + blur * 0.2);
    gl_FragColor = vec4(col, fade * (0.10 + uEnergy * 0.10));
  }
`;

/* ---------- 贴地烟雾（着色器） ---------- */
const hazeVS = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const hazeFS = /* glsl */ `
  uniform vec3 uColor;
  uniform float uIntensity;
  uniform float uTime;
  uniform float uSeed;
  varying vec2 vUv;

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
               mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
  }

  void main() {
    vec2 p = vUv * vec2(6.0, 4.0) + uSeed;
    float n1 = vnoise(p + vec2(uTime * 0.06, -uTime * 0.04));
    float n2 = vnoise(p * 2.1 - vec2(uTime * 0.09, uTime * 0.05));
    float n = n1 * 0.65 + n2 * 0.35;
    float edge = smoothstep(0.0, 0.28, vUv.x) * smoothstep(1.0, 0.72, vUv.x)
               * smoothstep(0.0, 0.32, vUv.y) * smoothstep(1.0, 0.68, vUv.y);
    float a = smoothstep(0.33, 0.86, n) * edge * uIntensity;
    vec3 col = uColor * (0.45 + n * 0.9);
    gl_FragColor = vec4(col, a * 0.05);
  }
`;

/* ============================================================
 * 构建辅助
 * ============================================================ */
function buildPalette(): THREE.Color[] {
  const th = currentTheme();
  return [
    th.uCoolCore.clone(),
    th.uWarmCore.clone(),
    th.uCoolEdge.clone(),
    th.uWarmEdge.clone(),
    th.uRippleColor.clone(),
    th.uCoolCore.clone().lerp(th.uWarmCore, 0.5),
  ];
}

/** 带斜撑的灯光桁架 */
function makeTruss(len: number, y: number, z: number, pipeMat: THREE.MeshBasicMaterial): THREE.Group {
  const g = new THREE.Group();
  g.position.set(0, y, z);
  // 四根主弦
  for (const dy of [-0.24, 0.24]) {
    for (const dz of [-0.24, 0.24]) {
      const pipe = new THREE.Mesh(new THREE.BoxGeometry(len, 0.075, 0.075), pipeMat);
      pipe.position.set(0, dy, dz);
      g.add(pipe);
    }
  }
  // 斜撑（InstancedMesh 压成两次 draw call）
  const count = Math.max(9, Math.floor(len / 0.85));
  const braceGeo = new THREE.BoxGeometry(0.055, 0.6, 0.055);
  const inst = new THREE.InstancedMesh(braceGeo, pipeMat, count * 2);
  const dummy = new THREE.Object3D();
  let k = 0;
  for (let i = 0; i < count; i++) {
    const x = -len / 2 + (len / count) * (i + 0.5);
    for (const dz of [-0.24, 0.24]) {
      dummy.position.set(x, 0, dz);
      dummy.rotation.set(0, 0, i % 2 === 0 ? 0.62 : -0.62);
      dummy.updateMatrix();
      inst.setMatrixAt(k++, dummy.matrix);
    }
  }
  inst.instanceMatrix.needsUpdate = true;
  g.add(inst);
  return g;
}

/** 侧挂线阵列音箱（纯剪影，给舞台加体量） */
function makeSpeakerTower(x: number, mat: THREE.MeshBasicMaterial): THREE.Group {
  const g = new THREE.Group();
  g.position.set(x, 0.3, 0.2);
  for (let i = 0; i < 5; i++) {
    const box = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.62, 1.05), mat);
    box.position.set(0, i * 0.64, -i * 0.04);
    box.rotation.x = i * 0.02;
    g.add(box);
  }
  return g;
}

function createBeam(
  kind: BeamKind,
  headPos: THREE.Vector3,
  tanHalf: number,
  phase: number,
  color: THREE.Color,
): Beam {
  const head = new THREE.Group();
  head.position.copy(headPos);

  // 灯壳（摇头灯的剪影）
  const housing = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 0.5, 0.4),
    new THREE.MeshBasicMaterial({ color: 0x070a12, fog: false }),
  );
  head.add(housing);

  const mkConeMat = (core: number) => new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: color.clone() },
      uIntensity: { value: 0.0 },
      uTime: { value: 0 },
      uSeed: { value: phase * 7.3 },
      uCore: { value: core },
    },
    vertexShader: beamVS,
    fragmentShader: beamFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    fog: false,
  });

  const matOuter = mkConeMat(0);
  const matCore = mkConeMat(1);
  const coneOuter = new THREE.Mesh(unitConeGeo, matOuter);
  const coneCore = new THREE.Mesh(unitConeGeo, matCore);
  coneOuter.frustumCulled = false;
  coneCore.frustumCulled = false;
  head.add(coneOuter);
  head.add(coneCore);

  // 灯口光晕
  const glowMat = new THREE.SpriteMaterial({
    map: glowTexture,
    color: color.clone(),
    transparent: true,
    opacity: 0.9,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    depthTest: false,   // 不被灯壳挡住，否则光晕中间会出现一块黑色缺口
    fog: false,
  });
  const glow = new THREE.Sprite(glowMat);
  glow.scale.setScalar(kind === 'follow' ? 1.0 : 1.2);
  head.add(glow);

  // 地面光斑
  const poolMat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: color.clone() },
      uIntensity: { value: 0 },
    },
    vertexShader: poolVS,
    fragmentShader: poolFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    fog: false,
  });
  const pool = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), poolMat);
  pool.rotation.x = -Math.PI / 2;
  pool.position.y = 0.04;
  pool.visible = false;

  group!.add(head);
  group!.add(pool);

  return {
    kind, head, headPos: headPos.clone(),
    coneOuter, coneCore, matOuter, matCore,
    pool, poolMat, glow, glowMat,
    color: color.clone(), target: color.clone(),
    az: 0, el: 0.5, azT: 0, elT: 0.5, azBase: 0,
    tan: tanHalf, len: 10, phase,
    seed: phase * 7.3,
  };
}

/* ============================================================
 * 初始化
 * ============================================================ */
export function initVizStage(): void {
  disposeVizStage();
  group = new THREE.Group();
  const theme = currentTheme();
  const qa = currentVizQualityAdapt();
  palette = buildPalette();

  /* ---------- 1. 场馆天幕（深色球壳，挡住原本的蓝色雾背景） ---------- */
  const shell = new THREE.Mesh(
    new THREE.SphereGeometry(70, 32, 20),
    new THREE.MeshBasicMaterial({ color: 0x02030a, side: THREE.BackSide, fog: false }),
  );
  group.add(shell);

  /* ---------- 2. 舞台地胶 ---------- */
  floorMat = new THREE.ShaderMaterial({
    uniforms: { uFloorColor: { value: theme.uBaseColor2.clone().multiplyScalar(0.35) } },
    vertexShader: floorVS,
    fragmentShader: floorFS,
    fog: false,
  });
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(70, 70), floorMat);
  floor.rotation.x = -Math.PI / 2;
  group.add(floor);

  /* ---------- 3. LED 背板 ---------- */
  wallMat = new THREE.ShaderMaterial({
    uniforms: {
      uColorA: { value: theme.uCoolEdge.clone().multiplyScalar(1.4) },
      uColorB: { value: theme.uWarmEdge.clone().multiplyScalar(1.4) },
      uTime: { value: 0 },
      uEnergy: { value: 0.4 },
      uFlash: { value: 0 },
      uKick: { value: 0 },
    },
    vertexShader: wallVS,
    fragmentShader: wallFS,
    fog: false,
  });
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(18, 8.4), wallMat);
  wall.position.set(0, 4.3, WALL_Z);
  group.add(wall);

  // 背板在舞台地胶上的反光（让地面像打过蜡的舞台）
  reflMat = new THREE.ShaderMaterial({
    uniforms: {
      uColorA: { value: theme.uCoolEdge.clone().multiplyScalar(1.4) },
      uColorB: { value: theme.uWarmEdge.clone().multiplyScalar(1.4) },
      uTime: { value: 0 },
      uEnergy: { value: 0.3 },
    },
    vertexShader: reflVS,
    fragmentShader: reflFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    fog: false,
  });
  const refl = new THREE.Mesh(new THREE.PlaneGeometry(18, 5.6), reflMat);
  refl.rotation.x = -Math.PI / 2;
  refl.position.set(0, 0.012, WALL_Z + 3.0);
  group.add(refl);

  /* ---------- 4. 桁架 + 吊索 + 音箱 ---------- */
  const pipeMat = new THREE.MeshBasicMaterial({ color: 0x0b1018, fog: false });
  group.add(makeTruss(TRUSS_HALF * 2, TRUSS_Y, FRONT_Z, pipeMat));
  group.add(makeTruss(TRUSS_HALF * 2, TRUSS_Y, REAR_Z, pipeMat));

  // 吊索（从桁架一直吊到画面外）
  const cableGeo = new THREE.CylinderGeometry(0.025, 0.025, 24, 4);
  for (const px of [-TRUSS_HALF + 0.6, TRUSS_HALF - 0.6]) {
    for (const pz of [FRONT_Z, REAR_Z]) {
      const cable = new THREE.Mesh(cableGeo, pipeMat);
      cable.position.set(px, TRUSS_Y + 12, pz);
      group.add(cable);
    }
  }

  const spkMat = new THREE.MeshBasicMaterial({ color: 0x05070d, fog: false });
  group.add(makeSpeakerTower(-12.4, spkMat));
  group.add(makeSpeakerTower(12.4, spkMat));

  /* ---------- 5. 摇头灯（前桁架，向下扫） ---------- */
  beams = [];
  const frontCount = Math.min(
    MAX_BEAMS,
    Math.max(4, Math.round(MAX_BEAMS * qa.particlesMul * VIZ_STAGE_PARAMS.beams)),
  );
  for (let i = 0; i < frontCount; i++) {
    const x = frontCount === 1 ? 0 : -TRUSS_HALF * 0.92 + (TRUSS_HALF * 1.84 / (frontCount - 1)) * i;
    const headPos = new THREE.Vector3(x, TRUSS_Y - 0.45, FRONT_Z);
    const b = createBeam('front', headPos, 0.085, i * 0.55, palette[i % palette.length]);
    // 一排灯呈扇形铺开，避免所有光束都顺着视线方向
    b.azBase = frontCount === 1 ? 0 : -0.8 + (1.6 / (frontCount - 1)) * i;
    b.az = b.azBase;
    b.el = 0.9;
    beams.push(b);
  }
  frontTotal = frontCount;

  /* ---------- 6. 后桁架反向光束（打向天空，交叉成扇形） ---------- */
  const rearCount = 4;
  for (let i = 0; i < rearCount; i++) {
    const x = -TRUSS_HALF * 0.8 + (TRUSS_HALF * 1.6 / (rearCount - 1)) * i;
    const headPos = new THREE.Vector3(x, TRUSS_Y - 0.45, REAR_Z);
    const b = createBeam('rear', headPos, 0.07, 1.7 + i * 0.8, palette[(i + 2) % palette.length]);
    b.azBase = -0.95 + (1.9 / (rearCount - 1)) * i;
    b.az = b.azBase;
    b.el = -0.85;
    beams.push(b);
  }

  /* ---------- 7. 两侧 FOH 追光（白光，缓慢扫舞台） ---------- */
  const followColor = theme.uCoolCore.clone().lerp(new THREE.Color(1, 1, 1), 0.55);
  for (const sx of [-13, 13]) {
    const headPos = new THREE.Vector3(sx, 14.5, -6.5);
    const b = createBeam('follow', headPos, 0.035, sx > 0 ? 2.4 : 0.9, followColor);
    b.el = 0.9;
    beams.push(b);
  }

  /* ---------- 8. 贴地烟雾（三层） ---------- */
  hazeMats = [];
  const hazeColor = theme.uCoolCore.clone().lerp(theme.uRippleColor, 0.55);
  const hazeSpec: Array<[number, number, number, number]> = [
    [0.3, 34, 22, 1.0],
    [1.4, 30, 18, 0.7],
    [2.6, 26, 16, 0.45],
  ];
  for (let i = 0; i < hazeSpec.length; i++) {
    const [y, w, h, k] = hazeSpec[i];
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: hazeColor.clone().multiplyScalar(0.25) },
        uIntensity: { value: k },
        uTime: { value: 0 },
        uSeed: { value: i * 13.7 },
      },
      vertexShader: hazeVS,
      fragmentShader: hazeFS,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
    });
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
    plane.rotation.x = -Math.PI / 2;
    plane.position.set(0, y, 0.5);
    group.add(plane);
    hazeMats.push(mat);
  }

  /* ---------- 10. 两侧竖灯带 ---------- */
  sideStripMats = [];
  for (const sx of [-9.15, 9.15]) {
    const mat = new THREE.MeshBasicMaterial({
      color: palette[2].clone().multiplyScalar(1.4),
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    const strip = new THREE.Mesh(new THREE.BoxGeometry(0.07, 7.4, 0.07), mat);
    strip.position.set(sx, 4.2, WALL_Z + 0.15);
    group.add(strip);
    sideStripMats.push(mat);
  }

  group.position.set(0, 0, 0);
  // 略微斜置舞台，形成 3/4 侧视角，光束扇面才看得出体积
  group.rotation.y = -0.3;
  scene.add(group);

  // 舞台模式不需要流星/火花（它们落地的碎点会被看成地面的黑圈）
  setParticlesEnabled(false);
}

/* ============================================================
 * 每帧更新
 * ============================================================ */
const dirTmp = new THREE.Vector3();
const pointTmp = new THREE.Vector3();
const quatTmp = new THREE.Quaternion();

export function updateVizStage(now: number, _dt: number, data: {
  subBass: number; bass: number; mid: number; highMid: number; brilliance: number;
}): void {
  if (!group) return;
  const t = now * 0.001;
  const dt = Math.min(_dt, 60) / 1000;
  const bass = Math.min(1.6, data.subBass + data.bass);
  const mid = Math.min(1.6, data.mid + data.highMid);
  const treble = data.brilliance;

  // 低频包络：自适应阈值，弱音也能踩到拍
  bassAvg += (bass - bassAvg) * Math.min(1, dt * 3.0);
  const kickNow = bass > bassAvg * 1.12 + 0.03 && bass > 0.10 && (t - lastKickT) > 0.12;
  if (kickNow) lastKickT = t;

  // 节拍：有鼓点跟鼓点；没有可用鼓点时按 96BPM 程序时钟推进（灯控台本身也按时间码跑 cue）
  let beat = false;
  if (kickNow) beat = true;
  else if (t - lastKickT > 1.2 && t - lastBeatT > 0.625) beat = true;

  const speed = VIZ_STAGE_PARAMS.speed;
  const glow = VIZ_STAGE_PARAMS.glow;

  if (beat) {
    lastBeatT = t;
    beatIndex++;
    chaseIndex++;
    kickPulse = 1.0;
    // 每两拍换一个灯位 cue：整排摇头灯换位，像真实灯控台跑程序；
    // 低频够强时改成一拍一换，跟着鼓点跳
    const changeEvery = bass > 0.45 ? 1 : 2;
    if (beatIndex % changeEvery === 0) {
      cueIndex = (cueIndex + 1) % 5;
      cueT = t;
      fanOpen = cueIndex % 2 === 0 ? 1.0 : 0.45;
    }
    // 每四拍一次频闪
    if (beatIndex % 4 === 0 && Math.random() < 0.6 * VIZ_STAGE_PARAMS.strobe) {
      strobeFlash = 1.0;
    }
    if (treble > 0.5 && Math.random() < treble * 0.15 * VIZ_STAGE_PARAMS.strobe) {
      strobeFlash = Math.max(strobeFlash, 0.8);
    }
    // 镜头跟着真鼓点轻震（程序时钟兜底时不震）
    if (kickNow) {
      dynamicsState.shake = Math.max(dynamicsState.shake, (bass - 0.5) * 0.18);
      dynamicsState.fovPunch = Math.max(dynamicsState.fovPunch, 1.1);
    }
  }
  strobeFlash *= Math.max(0.0, 1.0 - dt * 8.0);
  kickPulse *= Math.max(0.0, 1.0 - dt * 3.0);

  /* ---------- 光束 ---------- */
  for (let i = 0; i < beams.length; i++) {
    const b = beams[i];

    if (b.kind === 'follow') {
      // 追光：缓慢扫过舞台，落点跟着"歌手"走
      const tx = Math.sin(t * 0.27 + b.phase) * 6.2;
      const tz = -1.4 + Math.cos(t * 0.19 + b.phase * 1.3) * 2.2;
      pointTmp.set(tx, 0.7, tz);
      dirTmp.copy(pointTmp).sub(b.headPos);
      b.len = dirTmp.length();
      dirTmp.normalize();
    } else if (b.kind === 'front') {
      // 前区摇头灯：由节拍 cue 决定灯位（每两拍换一次），拍与拍之间只有缓慢微动
      const n = Math.max(1, frontTotal - 1);
      const k = i / n; // 0..1，在整排中的位置
      switch (cueIndex) {
        case 0: // 全扇铺开（俯角够大，光斑落在舞台地胶上）
          b.azT = b.azBase * (0.9 + fanOpen * 0.2);
          b.elT = 0.9 + 0.12 * Math.sin(b.phase);
          break;
        case 1: // 左右交替，光束交叉
          b.azT = (i % 2 === 0 ? 1 : -1) * 0.45 * (0.7 + fanOpen * 0.4);
          b.elT = 0.92 + (i % 3) * 0.07;
          break;
        case 2: // 均匀铺满台面
          b.azT = (k - 0.5) * 1.25 * (0.55 + fanOpen * 0.45);
          b.elT = 0.85;
          break;
        case 3: // 内外收拢
          b.azT = -b.azBase * 0.55;
          b.elT = 0.78 + 0.06 * Math.sin(b.phase * 2);
          break;
        default: // 集中打台前地面
          b.azT = b.azBase * 0.35;
          b.elT = 1.02;
          break;
      }
      // 换 cue 后 0.3s 内快速到位，其余时间只做缓慢微动（真实摇头灯的动作曲线）
      const snap = t - cueT < 0.3 ? 14.0 : 4.5;
      b.az += (b.azT + Math.sin(t * 0.6 * speed + b.phase) * 0.05 - b.az) * Math.min(1, dt * snap);
      b.el += (b.elT + Math.cos(t * 0.5 * speed + b.phase * 1.3) * 0.04 - b.el) * Math.min(1, dt * snap);
      dirTmp.set(
        Math.sin(b.az) * Math.cos(b.el),
        -Math.sin(b.el),
        -Math.cos(b.az) * Math.cos(b.el),
      ).normalize();
      // 长度取到地面的距离，光斑正好落在锥体末端
      const hit = dirTmp.y < -0.02 ? b.headPos.y / -dirTmp.y : 14;
      b.len = Math.min(17, Math.max(5, hit));
    } else {
      // 后区反向光束：每拍左右摆一次，在上面交叉成光幕
      const side = beatIndex % 2 === 0 ? 1 : -1;
      b.azT = b.azBase + side * 0.22 + Math.sin(t * 0.35 * speed + b.phase) * 0.08;
      b.elT = -0.75 - 0.3 * ((beatIndex + i) % 4) / 4;
      const snap2 = Math.min(1, dt * 7.0);
      b.az += (b.azT - b.az) * snap2;
      b.el += (b.elT - b.el) * snap2;
      dirTmp.set(
        Math.sin(b.az) * Math.cos(b.el),
        -Math.sin(b.el),
        Math.cos(b.az) * Math.cos(b.el),
      ).normalize();
      b.len = 22;
    }

    // 朝向 + 锥体尺寸
    quatTmp.setFromUnitVectors(UP, dirTmp);
    b.head.quaternion.copy(quatTmp);
    const radius = b.tan * b.len;
    b.coneOuter.scale.set(radius, b.len, radius);
    b.coneCore.scale.set(radius * 0.42, b.len, radius * 0.42);

    // 频段分组：前区左段跟低频、中段跟中频、右段跟高频；后区跟高频瞬态；两侧追光跟人声/中高频
    let band: number;
    if (b.kind === 'rear') {
      band = treble;
    } else if (b.kind === 'follow') {
      band = Math.min(1.4, mid * 0.7 + treble * 0.4);
    } else {
      const frac = i / Math.max(1, frontTotal);
      band = frac < 0.34 ? bass : frac < 0.67 ? mid : treble;
    }
    const base = b.kind === 'follow' ? 0.22 : b.kind === 'rear' ? 0.2 : 0.3;
    const chaseBright = b.kind === 'follow' ? 1.0 : (i % 2 === beatIndex % 2 ? 1.0 : 0.55);
    const inten = (base + band * 0.55) * glow
                * (0.65 + kickPulse * 1.1) * chaseBright
                * (1.0 + strobeFlash * 1.8);

    b.matOuter.uniforms.uIntensity.value = inten;
    b.matCore.uniforms.uIntensity.value = inten * (b.kind === 'follow' ? 0.8 : 1.15);
    b.matOuter.uniforms.uTime.value = t;
    b.matCore.uniforms.uTime.value = t;

    // 颜色：每拍步进一格，整排灯形成滚动的颜色波
    const ci = ((chaseIndex + i) % palette.length + palette.length) % palette.length;
    b.target.copy(palette[ci]);
    b.color.lerp(b.target, Math.min(1, dt * 9));
    b.matOuter.uniforms.uColor.value.copy(b.color);
    b.matCore.uniforms.uColor.value.copy(b.color);
    b.poolMat.uniforms.uColor.value.copy(b.color);

    // 灯口光晕
    b.glowMat.color.copy(b.color).multiplyScalar(0.5 + inten * 0.35);
    b.glowMat.opacity = Math.min(1.0, 0.45 + inten * 0.3);

    // 地面光斑
    if (b.kind !== 'rear' && dirTmp.y < -0.02) {
      const dist = b.headPos.y / -dirTmp.y;
      if (dist <= b.len * 1.02) {
        b.pool.position.set(
          b.headPos.x + dirTmp.x * dist,
          0.04,
          b.headPos.z + dirTmp.z * dist,
        );
        const size = Math.min(5.2, Math.max(1.4, dist * 0.22));
        b.pool.scale.set(size, size, 1);
        b.pool.visible = true;
        b.poolMat.uniforms.uIntensity.value = inten * 0.65;
      } else {
        b.pool.visible = false;
      }
    } else {
      b.pool.visible = false;
    }
  }

  /* ---------- LED 背板 ---------- */
  if (wallMat) {
    wallMat.uniforms.uTime.value = t;
    wallMat.uniforms.uEnergy.value = Math.min(1.3, 0.2 + bass * 0.4 + mid * 0.25);
    wallMat.uniforms.uFlash.value = strobeFlash;
    wallMat.uniforms.uKick.value = kickPulse;
  }
  if (reflMat) {
    reflMat.uniforms.uTime.value = t;
    reflMat.uniforms.uEnergy.value = Math.min(1.2, 0.25 + bass * 0.45 + mid * 0.3);
  }

  /* ---------- 贴地烟雾 ---------- */
  const hazeBase = (0.14 + bass * 0.3 + kickPulse * 0.3 + strobeFlash * 0.45) * glow;
  for (let i = 0; i < hazeMats.length; i++) {
    const m = hazeMats[i];
    m.uniforms.uTime.value = t;
    const k = i === 0 ? 1.0 : i === 1 ? 0.7 : 0.45;
    m.uniforms.uIntensity.value = hazeBase * k;
  }

  /* ---------- 两侧竖灯带 ---------- */
  for (let i = 0; i < sideStripMats.length; i++) {
    sideStripMats[i].color.copy(palette[(chaseIndex + i + 2) % palette.length])
      .multiplyScalar(0.4 + kickPulse * 0.9 + bass * 0.3 + strobeFlash * 0.9);
  }
}

/* ============================================================
 * 参数 / 主题 / 释放
 * ============================================================ */
export function setStageParam(key: keyof StageParams, value: number): void {
  const prev = VIZ_STAGE_PARAMS[key];
  VIZ_STAGE_PARAMS[key] = value;
  // 只有灯数量真正变化才需要重建场景；否则启动恢复参数时会反复 reload 形成死循环
  if (key === 'beams' && prev !== value) {
    setTimeout(() => location.reload(), 100);
  }
  // glow / speed / strobe 在 update 里实时读取
}

export function applyThemeToVizStage(): void {
  if (!group) return;
  const theme = currentTheme();
  palette = buildPalette();

  if (floorMat) {
    floorMat.uniforms.uFloorColor.value.copy(theme.uBaseColor2).multiplyScalar(0.35);
  }
  if (wallMat) {
    wallMat.uniforms.uColorA.value.copy(theme.uCoolEdge).multiplyScalar(1.4);
    wallMat.uniforms.uColorB.value.copy(theme.uWarmEdge).multiplyScalar(1.4);
  }
  if (reflMat) {
    reflMat.uniforms.uColorA.value.copy(theme.uCoolEdge).multiplyScalar(1.4);
    reflMat.uniforms.uColorB.value.copy(theme.uWarmEdge).multiplyScalar(1.4);
  }
  const hazeColor = theme.uCoolCore.clone().lerp(theme.uRippleColor, 0.55).multiplyScalar(0.25);
  for (const m of hazeMats) m.uniforms.uColor.value.copy(hazeColor);

  beams.forEach((b, i) => {
    const c = palette[i % palette.length];
    b.color.copy(c);
    b.target.copy(c);
    b.matOuter.uniforms.uColor.value.copy(c);
    b.matCore.uniforms.uColor.value.copy(c);
    b.poolMat.uniforms.uColor.value.copy(c);
  });
  sideStripMats.forEach((m, i) => m.color.copy(palette[(i + 2) % palette.length]).multiplyScalar(1.4));
}

export function disposeVizStage(): void {
  // 恢复流星/火花（其它模式要用）
  setParticlesEnabled(true);
  if (group) {
    scene.remove(group);
    group.traverse(obj => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.Sprite) {
        if (obj instanceof THREE.Mesh) obj.geometry.dispose();
        const mat = obj.material as THREE.Material | THREE.Material[];
        if (Array.isArray(mat)) mat.forEach(m => m.dispose());
        else mat.dispose();
      }
    });
    group = null;
    floorMat = null;
    wallMat = null;
    reflMat = null;
    hazeMats = [];
    sideStripMats = [];
    beams = [];
    palette = [];
  }
  bassAvg = 0;
  strobeFlash = 0;
  kickPulse = 0;
  beatIndex = 0;
  cueIndex = 0;
  cueT = -10;
  lastKickT = -10;
  lastBeatT = -10;
  chaseIndex = 0;
  fanOpen = 1;
}

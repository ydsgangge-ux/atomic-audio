/**
 * vizStage.ts — 舞台灯光秀可视化
 *
 * 演唱会舞台灯光：
 * - 顶部桁架 + 一排摇头灯（体积光束圆锥）
 * - 地板光斑（光束落点处的彩色圆斑）
 * - 前排帕灯阵列（高频闪烁）
 * - 暗色舞台地板 + 网格
 *
 * 音频驱动：
 * - 鼓点 → 部分摇头灯瞬移到新目标 + 光束亮度脉冲
 * - 中频 → 光束自动扫频速度
 * - 高频 → 帕灯闪烁 + 频闪
 * - 整体能量 → 光束颜色循环与亮度
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt } from './config.js';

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

const MAX_BEAMS = 12;
const MAX_PARS = 16;

let group: THREE.Group | null = null;
let floorMat: THREE.ShaderMaterial | null = null;
let floor: THREE.Mesh | null = null;

interface Beam {
  head: THREE.Group;          // 灯头位置（桁架上）
  cone: THREE.Mesh;           // 体积光束
  coneMat: THREE.ShaderMaterial;
  pool: THREE.Mesh;           // 地板光斑
  poolMat: THREE.ShaderMaterial;
  color: THREE.Color;
  az: number; el: number;     // 当前角度
  azT: number; elT: number;   // 目标角度
  phase: number;
  intensity: number;
}
let beams: Beam[] = [];

let pars: { mesh: THREE.Mesh; mat: THREE.ShaderMaterial; phase: number }[] = [];

/* ───────── 光束 shader（体积圆锥）───────── */
const beamVS = `
varying vec2 vUv;
varying vec3 vNormal;
varying vec3 vViewDir;
void main() {
  vUv = uv;
  vNormal = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewDir = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;

const beamFS = `
uniform vec3 uColor;
uniform float uIntensity;
varying vec2 vUv;
varying vec3 vNormal;
varying vec3 vViewDir;
void main() {
  // ConeGeometry uv.y: 0=底端(基), 1=尖端(光源)
  float bright = pow(vUv.y, 1.4);
  float fres = 1.0 - abs(dot(vNormal, vViewDir));
  float alpha = bright * (0.12 + fres * 0.22) * uIntensity;
  vec3 col = uColor * (0.55 + bright * 0.85);
  gl_FragColor = vec4(col, alpha);
}
`;

/* ───────── 地板光斑 shader ───────── */
const poolVS = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const poolFS = `
uniform vec3 uColor;
uniform float uIntensity;
varying vec2 vUv;
void main() {
  vec2 c = vUv - 0.5;
  float d = length(c) * 2.0;
  float a = smoothstep(1.0, 0.0, d) * uIntensity * 0.55;
  // 中心更亮
  vec3 col = uColor * (0.6 + (1.0 - d) * 0.8);
  gl_FragColor = vec4(col, a);
}
`;

/* ───────── 帕灯（小灯点）shader ───────── */
const parVS = `
varying vec3 vNormal;
varying vec3 vViewDir;
void main() {
  vNormal = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewDir = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;

const parFS = `
uniform vec3 uColor;
uniform float uOn;
varying vec3 vNormal;
varying vec3 vViewDir;
void main() {
  float fres = 1.0 - max(dot(vNormal, vViewDir), 0.0);
  float core = pow(fres, 1.5);
  vec3 col = uColor * (0.3 + core * 1.5) * uOn;
  gl_FragColor = vec4(col, 1.0);
}
`;

/* ───────── 地板 shader ───────── */
const floorVS = `
varying vec3 vWorldPos;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const floorFS = `
uniform vec3 uFloorColor;
varying vec3 vWorldPos;
void main() {
  vec2 g = abs(fract(vWorldPos.xz * 0.5) - 0.5);
  float grid = smoothstep(0.46, 0.5, max(g.x, g.y));
  vec3 col = uFloorColor * (0.12 + grid * 0.08);
  gl_FragColor = vec4(col, 1.0);
}
`;

const UP = new THREE.Vector3(0, -1, 0); // 光束扩散方向（从尖端向底）

export function initVizStage(): void {
  disposeVizStage();
  group = new THREE.Group();
  const theme = currentTheme();
  const qa = currentVizQualityAdapt();

  // 调色板（取主题多色）
  const palette = [
    theme.uCoolCore.clone(),
    theme.uWarmCore.clone(),
    theme.uRippleColor.clone(),
    theme.uCoolEdge.clone(),
    theme.uWarmEdge.clone(),
  ];

  // 1. 舞台地板
  floorMat = new THREE.ShaderMaterial({
    uniforms: { uFloorColor: { value: theme.uBaseColor2.clone().multiplyScalar(2.0) } },
    vertexShader: floorVS,
    fragmentShader: floorFS,
  });
  floor = new THREE.Mesh(new THREE.PlaneGeometry(40, 40, 1, 1), floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = 0;
  group.add(floor);

  // 2. 桁架（暗色方管框架）
  const trussMat = new THREE.MeshBasicMaterial({ color: 0x1a2230 });
  const trussY = 8.5;
  // 前横梁
  const frontBar = new THREE.Mesh(new THREE.BoxGeometry(16, 0.18, 0.18), trussMat);
  frontBar.position.set(0, trussY, 4);
  group.add(frontBar);
  // 后横梁
  const backBar = new THREE.Mesh(new THREE.BoxGeometry(16, 0.18, 0.18), trussMat);
  backBar.position.set(0, trussY, -4);
  group.add(backBar);
  // 左右纵梁
  const leftBar = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.18, 8.4), trussMat);
  leftBar.position.set(-8, trussY, 0);
  group.add(leftBar);
  const rightBar = leftBar.clone();
  rightBar.position.x = 8;
  group.add(rightBar);
  // 立柱
  for (const sx of [-8, 8]) {
    for (const sz of [4, -4]) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.22, trussY, 0.22), trussMat);
      post.position.set(sx, trussY / 2, sz);
      group.add(post);
    }
  }

  // 3. 摇头灯 + 光束 + 地板光斑
  const beamCount = Math.max(4, Math.floor(MAX_BEAMS * qa.particlesMul * VIZ_STAGE_PARAMS.beams));
  beams = [];
  const beamLen = 9.0;
  const beamRadius = 1.6;
  for (let i = 0; i < beamCount; i++) {
    const x = -7 + (14 / Math.max(1, beamCount - 1)) * i;
    const z = 4;
    const head = new THREE.Group();
    head.position.set(x, trussY - 0.2, z);
    // 灯体外壳
    const headBox = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.5),
      new THREE.MeshBasicMaterial({ color: 0x0c1018 }));
    head.add(headBox);

    const color = palette[i % palette.length].clone();

    // 光束圆锥（尖端在灯头，向地板扩散）
    const coneGeo = new THREE.ConeGeometry(beamRadius, beamLen, 18, 1, true);
    const coneMat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: color.clone() },
        uIntensity: { value: 0.6 },
      },
      vertexShader: beamVS,
      fragmentShader: beamFS,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    // ConeGeometry 尖端在 +y，把锥体下移使尖端落在 head 原点
    const cone = new THREE.Mesh(coneGeo, coneMat);
    cone.position.y = -beamLen / 2;
    head.add(cone);

    // 地板光斑
    const poolMat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: color.clone() },
        uIntensity: { value: 0.5 },
      },
      vertexShader: poolVS,
      fragmentShader: poolFS,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const pool = new THREE.Mesh(new THREE.PlaneGeometry(3.2, 3.2), poolMat);
    pool.rotation.x = -Math.PI / 2;
    pool.position.y = 0.02;
    group.add(pool);

    group.add(head);

    beams.push({
      head, cone, coneMat, pool, poolMat, color,
      az: 0, el: 0.3, azT: 0, elT: 0.3,
      phase: i * 0.7, intensity: 0.6,
    });
  }

  // 4. 前排帕灯阵列（小灯点，高频闪烁）
  pars = [];
  const parCount = Math.max(6, Math.floor(MAX_PARS * qa.particlesMul));
  for (let i = 0; i < parCount; i++) {
    const x = -7 + (14 / Math.max(1, parCount - 1)) * i;
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: palette[i % palette.length].clone() },
        uOn: { value: 0.2 },
      },
      vertexShader: parVS,
      fragmentShader: parFS,
    });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.22, 12, 12), mat);
    mesh.position.set(x, 0.3, 4.6);
    group.add(mesh);
    pars.push({ mesh, mat, phase: i * 0.5 });
  }

  group.position.set(0, 0, 0);
  scene.add(group);
}

let prevBass = 0;
let strobeFlash = 0;

export function updateVizStage(now: number, _dt: number, data: {
  subBass: number; bass: number; mid: number; highMid: number; brilliance: number;
}): void {
  if (!group) return;
  const t = now * 0.001;
  const dts = Math.min(_dt, 60) / 1000;
  const bass = data.subBass + data.bass;
  const mid = data.mid + data.highMid;
  const treble = data.brilliance;

  // 鼓点检测
  const kick = bass - prevBass > 0.12 && bass > 0.3;
  prevBass = bass;

  // 频闪：高频触发
  if (treble > 0.45 && Math.random() < treble * 0.4 * VIZ_STAGE_PARAMS.strobe) {
    strobeFlash = 1.0;
  }
  strobeFlash *= Math.max(0.0, 1.0 - dts * 6.0);

  const speed = VIZ_STAGE_PARAMS.speed * (0.6 + mid * 1.5);

  const aimDir = new THREE.Vector3();
  const q = new THREE.Quaternion();

  for (let i = 0; i < beams.length; i++) {
    const b = beams[i];

    // 自动扫频目标
    b.azT = Math.sin(t * 0.6 * speed + b.phase) * 1.1;
    b.elT = 0.25 + (Math.sin(t * 0.45 * speed + b.phase * 1.3) * 0.5 + 0.5) * 0.5;

    // 鼓点时部分灯瞬移到新目标
    if (kick && Math.random() < 0.35) {
      b.azT = (Math.random() - 0.5) * 2.4;
      b.elT = 0.15 + Math.random() * 0.45;
      b.intensity = 1.0;
    }
    // 鼓点全体亮度脉冲
    if (kick) b.intensity = Math.max(b.intensity, 0.95);
    b.intensity = Math.max(0.45, b.intensity - dts * 1.2);

    // 平滑跟随
    b.az += (b.azT - b.az) * Math.min(1, dts * 4.0);
    b.el += (b.elT - b.el) * Math.min(1, dts * 4.0);

    // 由 az/el 计算瞄准方向（向下为主）
    aimDir.set(
      Math.sin(b.az) * Math.cos(b.el),
      -Math.sin(b.el),
      Math.cos(b.az) * Math.cos(b.el),
    ).normalize();
    q.setFromUnitVectors(UP, aimDir);
    b.head.quaternion.copy(q);

    // 光束亮度
    const inten = b.intensity * VIZ_STAGE_PARAMS.glow * (0.8 + bass * 0.4) * (1.0 + strobeFlash * 0.8);
    b.coneMat.uniforms.uIntensity.value = inten;

    // 地板光斑位置：灯头 + aimDir * (灯头高度 / -aimDir.y)
    const headPos = b.head.position;
    if (aimDir.y < -0.05) {
      const dist = headPos.y / -aimDir.y;
      b.pool.position.set(
        headPos.x + aimDir.x * dist,
        0.02,
        headPos.z + aimDir.z * dist,
      );
      b.pool.visible = true;
      b.poolMat.uniforms.uIntensity.value = inten * 0.9;
    } else {
      b.pool.visible = false;
    }
  }

  // 帕灯闪烁
  for (let i = 0; i < pars.length; i++) {
    const p = pars[i];
    const flick = (Math.sin(t * 6.0 + p.phase) * 0.5 + 0.5) * treble;
    const on = 0.15 + flick * 1.2 + strobeFlash * 0.6;
    p.mat.uniforms.uOn.value = Math.min(1.8, on) * VIZ_STAGE_PARAMS.glow;
  }
}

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
  const theme = currentTheme();
  if (floorMat) floorMat.uniforms.uFloorColor.value.copy(theme.uBaseColor2).multiplyScalar(2.0);
  const palette = [
    theme.uCoolCore.clone(),
    theme.uWarmCore.clone(),
    theme.uRippleColor.clone(),
    theme.uCoolEdge.clone(),
    theme.uWarmEdge.clone(),
  ];
  beams.forEach((b, i) => {
    const c = palette[i % palette.length];
    b.color.copy(c);
    b.coneMat.uniforms.uColor.value.copy(c);
    b.poolMat.uniforms.uColor.value.copy(c);
  });
  pars.forEach((p, i) => {
    p.mat.uniforms.uColor.value.copy(palette[i % palette.length]);
  });
}

export function disposeVizStage(): void {
  if (group) {
    scene.remove(group);
    group.traverse(obj => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
    });
    group = null;
    floorMat = null;
    floor = null;
    beams = [];
    pars = [];
  }
  prevBass = 0;
  strobeFlash = 0;
}

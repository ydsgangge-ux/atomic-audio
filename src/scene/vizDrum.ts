/**
 * 可视化模式：巨星大鼓（Drum）
 *
 * 整个圆形大平面就是鼓面，像柱状阵列那样按音频频谱整体跳动。
 * 鼓面按径向分成多个同心环，中心对应低频、边缘对应高频，
 * colMag 频谱数组驱动每个环的高度，整个鼓面像水波/鼓点一样起伏。
 * 鼓面上铺着一层沙子，随鼓面起伏跳动。
 *
 * 画质（particlesMul）与「沙子数量」滑块共同决定沙粒多少。
 *
 * 调参：sandAmount / skinAmp / gravity / spin
 */
import * as THREE from 'three';
import { scene, camState } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt, COLS } from './config.js';

export interface DrumParams {
  sandAmount: number; // 沙子数量倍率
  skinAmp: number;    // 鼓皮振幅
  gravity: number;    // 重力倍率
  spin: number;       // 鼓旋转速度（保留接口，已禁用）
  sandHue: number;    // 沙子色相 0-1
  sandGlow: number;   // 沙子发光强度 0-2
}

export const VIZ_DRUM_PARAMS: DrumParams = {
  sandAmount: 1.0,
  skinAmp: 1.0,
  gravity: 1.0,
  spin: 1.0,
  sandHue: 0.12,  // 默认暖黄
  sandGlow: 1.0,
};

let group: THREE.Group | null = null;
let drumSkin: THREE.Mesh | null = null;
let skinBasePositions: Float32Array | null = null; // 原始顶点（水平面 xz）
let sandPoints: THREE.Points | null = null;
let sandMat: THREE.PointsMaterial | null = null;
let sandPos: Float32Array | null = null;
let sandVel: Float32Array | null = null;
let sandCount = 0;
let colMagRef: Float32Array | null = null; // 当前频谱引用
// 保存切换前的相机状态
let savedCam: { distance: number; azimuth: number; elevation: number; autoSpin: number } | null = null;

const DRUM_RADIUS = 14;       // 大鼓半径（整个画面主体）
const DRUM_THICKNESS = 1.2;   // 鼓身厚度
const DRUM_TOP_Y = 0;         // 鼓皮在世界 y=0（便于沙子物理）
const MAX_SAND = 4000;
const RING_BANDS = Math.min(COLS, 96); // 径向频谱环数

/**
 * 鼓面高度函数：根据顶点到中心的半径 r，线性插值查 colMag 频谱。
 * 中心对应低频（colMag 前段），边缘对应高频（colMag 后段）。
 * 线性插值保证平滑弧形，无尖角。边缘（r>=R）固定为 0。
 */
function drumHeightAt(r: number): number {
  if (!colMagRef) return 0;
  const norm = Math.max(0, Math.min(1, r / DRUM_RADIUS)); // 0~1
  const fIdx = norm * (COLS - 1);
  const i0 = Math.floor(fIdx);
  const i1 = Math.min(COLS - 1, i0 + 1);
  const frac = fIdx - i0;
  const v = colMagRef[i0] * (1 - frac) + colMagRef[i1] * frac;
  const falloff = Math.max(0, 1 - norm);          // 边缘衰减
  return v * VIZ_DRUM_PARAMS.skinAmp * 4.0 * falloff * (0.4 + 0.6 * falloff);
}

/* ───────── 鼓身 shader（木纹 + 金属箍） ───────── */
const drumBodyVS = `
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
const drumBodyFS = `
uniform vec3 uBodyColor;
uniform vec3 uHoopColor;
varying vec2 vUv;
varying vec3 vNormal;
varying vec3 vViewDir;
void main() {
  float wood = 0.85 + 0.15 * sin(vUv.x * 60.0);
  float grain = 0.95 + 0.05 * sin(vUv.y * 300.0);
  vec3 body = uBodyColor * wood * grain;
  float hoop = smoothstep(0.9, 0.97, vUv.y) + smoothstep(0.1, 0.03, vUv.y);
  float fres = pow(1.0 - max(0.0, dot(vNormal, vViewDir)), 2.0);
  vec3 hoopCol = uHoopColor * (0.6 + fres * 0.8);
  vec3 col = mix(body, hoopCol, clamp(hoop, 0.0, 1.0));
  gl_FragColor = vec4(col, 1.0);
}
`;

/* ───────── 鼓皮 shader（顶点位移由 CPU 完成，明暗随高度） ───────── */
const skinVS = `
varying float vH;
varying vec3 vNormal;
void main() {
  vH = position.y;
  vNormal = normalize(normalMatrix * normal);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const skinFS = `
uniform vec3 uSkinColor;
varying float vH;
varying vec3 vNormal;
void main() {
  // 哑光鼓皮：固定柔光，不随高度发光
  float light = 0.55 + 0.45 * max(0.0, vNormal.y);
  vec3 col = uSkinColor * light;
  gl_FragColor = vec4(col, 0.95);
}
`;

export function setDrumParam(key: keyof DrumParams, value: number): void {
  VIZ_DRUM_PARAMS[key] = value;
  if (key === 'sandAmount' && sandPoints) {
    sandCount = Math.floor(MAX_SAND * VIZ_DRUM_PARAMS.sandAmount * currentVizQualityAdapt().particlesMul);
    sandCount = Math.max(80, Math.min(MAX_SAND, sandCount));
    sandPoints.geometry.setDrawRange(0, sandCount);
  }
  if (key === 'sandHue' && sandMat) {
    const c = new THREE.Color().setHSL(value, 0.85, 0.6);
    sandMat.color.copy(c);
  }
  if (key === 'sandGlow' && sandMat) {
    // 发光强度通过 opacity + 倍增颜色实现
    sandMat.opacity = Math.min(1, 0.5 + value * 0.5);
  }
}

export function initVizDrum(): void {
  disposeVizDrum();
  group = new THREE.Group();
  const theme = currentTheme();
  const qa = currentVizQualityAdapt();

  savedCam = { distance: camState.distance, azimuth: camState.azimuth, elevation: camState.elevation, autoSpin: camState.autoSpin };
  camState.distance = 30;
  camState.elevation = 0.55;
  camState.autoSpin = 0; // 鼓不旋转

  // 1. 鼓身（薄圆柱侧壁）
  const bodyMat = new THREE.ShaderMaterial({
    uniforms: {
      uBodyColor: { value: new THREE.Color(0x4a2a18) },
      uHoopColor: { value: new THREE.Color(0xb8a060) },
    },
    vertexShader: drumBodyVS,
    fragmentShader: drumBodyFS,
    side: THREE.DoubleSide,
  });
  const body = new THREE.Mesh(
    new THREE.CylinderGeometry(DRUM_RADIUS, DRUM_RADIUS, DRUM_THICKNESS, 96, 1, true),
    bodyMat
  );
  body.position.y = -DRUM_THICKNESS / 2;
  group.add(body);

  // 鼓底
  const bottomMat = new THREE.MeshBasicMaterial({ color: 0x2a1a10, side: THREE.DoubleSide });
  const bottom = new THREE.Mesh(new THREE.CircleGeometry(DRUM_RADIUS, 96), bottomMat);
  bottom.rotation.x = Math.PI / 2;
  bottom.position.y = -DRUM_THICKNESS;
  group.add(bottom);

  // 2. 鼓皮（圆形平面，水平放置，CPU 顶点位移）
  const skinSeg = Math.max(64, Math.floor(128 * qa.segmentsMul));
  const skinGeo = new THREE.CircleGeometry(DRUM_RADIUS, skinSeg);
  skinGeo.rotateX(-Math.PI / 2); // 水平，法线朝上
  skinBasePositions = (skinGeo.attributes.position.array as Float32Array).slice();
  const skinMat = new THREE.ShaderMaterial({
    uniforms: { uSkinColor: { value: new THREE.Color(0xe8d8b8) } },
    vertexShader: skinVS,
    fragmentShader: skinFS,
    transparent: true,
    side: THREE.DoubleSide,
  });
  drumSkin = new THREE.Mesh(skinGeo, skinMat);
  drumSkin.position.y = DRUM_TOP_Y;
  group.add(drumSkin);

  // 3. 沙子粒子系统（预分配 MAX_SAND，动态 drawRange）
  sandCount = Math.floor(MAX_SAND * VIZ_DRUM_PARAMS.sandAmount * qa.particlesMul);
  sandCount = Math.max(80, Math.min(MAX_SAND, sandCount));
  sandPos = new Float32Array(MAX_SAND * 3);
  sandVel = new Float32Array(MAX_SAND * 3);
  for (let i = 0; i < MAX_SAND; i++) {
    const ang = Math.random() * Math.PI * 2;
    const rad = Math.sqrt(Math.random()) * DRUM_RADIUS * 0.95;
    sandPos[i * 3] = Math.cos(ang) * rad;
    sandPos[i * 3 + 1] = DRUM_TOP_Y + 0.05;
    sandPos[i * 3 + 2] = Math.sin(ang) * rad;
  }
  const sandGeo = new THREE.BufferGeometry();
  sandGeo.setAttribute('position', new THREE.BufferAttribute(sandPos, 3));
  sandGeo.setDrawRange(0, sandCount);
  const sandColor = new THREE.Color().setHSL(VIZ_DRUM_PARAMS.sandHue, 0.85, 0.6);
  sandMat = new THREE.PointsMaterial({
    color: sandColor,
    size: 0.14,
    sizeAttenuation: true,
    transparent: true,
    opacity: Math.min(1, 0.5 + VIZ_DRUM_PARAMS.sandGlow * 0.5),
    blending: THREE.AdditiveBlending, // 发光叠加
    depthWrite: false,
  });
  sandPoints = new THREE.Points(sandGeo, sandMat);
  group.add(sandPoints);

  // 4. 地面（深色，衬托大鼓）
  const groundMat = new THREE.MeshBasicMaterial({ color: theme.uBaseColor2.clone().multiplyScalar(1.2) });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(160, 160), groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -DRUM_THICKNESS - 0.02;
  group.add(ground);

  scene.add(group);
}

// 上一帧鼓面高度缓存（用于计算鼓面向上速度，触发沙子弹起）
let prevDrumH: Float32Array | null = null;
let prevTime = 0;

export function updateVizDrum(
  now: number,
  dt: number,
  data: { subBass: number; bass: number; mid: number; highMid: number; brilliance: number; colMag: Float32Array }
): void {
  if (!group || !drumSkin || !sandPoints || !sandPos || !sandVel || !skinBasePositions) return;
  colMagRef = data.colMag;
  const t = now * 0.001 * VIZ_DRUM_PARAMS.spin;
  const safeDt = Math.min(dt, 0.033) / 1000;

  // 鼓不旋转（spin 参数仅影响动画相位速度）

  // 1. 更新鼓皮顶点（频谱径向驱动）
  const pos = drumSkin.geometry.attributes.position.array as Float32Array;
  const vertCount = pos.length / 3;
  if (!prevDrumH || prevDrumH.length !== vertCount) {
    prevDrumH = new Float32Array(vertCount);
  }
  for (let i = 0; i < pos.length; i += 3) {
    const bx = skinBasePositions[i];
    const bz = skinBasePositions[i + 2];
    const r = Math.sqrt(bx * bx + bz * bz);
    const h = drumHeightAt(r);
    pos[i + 1] = h;
    prevDrumH[i / 3] = h;
  }
  drumSkin.geometry.attributes.position.needsUpdate = true;
  drumSkin.geometry.computeVertexNormals();

  // 2. 沙子物理（重力 + 碰撞反弹）
  const gravity = 25 * VIZ_DRUM_PARAMS.gravity;
  const bass = data.subBass + data.bass;
  for (let i = 0; i < sandCount; i++) {
    const ix = i * 3;
    const px = sandPos[ix];
    const pz = sandPos[ix + 2];
    const r = Math.sqrt(px * px + pz * pz);
    const surfaceH = drumHeightAt(r);
    const surfaceY = DRUM_TOP_Y + surfaceH;
    const prevSurfaceH = prevDrumH![i % vertCount];
    const prevSurfaceY = DRUM_TOP_Y + prevSurfaceH;
    const drumVel = safeDt > 0 ? (surfaceY - prevSurfaceY) / safeDt : 0;

    // 先施加重力 + 更新位置（无论在表面还是空中）
    sandVel[ix + 1] -= gravity * safeDt;
    sandPos[ix + 1] += sandVel[ix + 1] * safeDt;
    sandPos[ix] += sandVel[ix] * safeDt;
    sandPos[ix + 2] += sandVel[ix + 2] * safeDt;

    // 碰撞检测：仅当沙粒下落且低于鼓面时才反弹（向上飞时不阻挡）
    if (sandPos[ix + 1] <= surfaceY && sandVel[ix + 1] <= 0) {
      sandPos[ix + 1] = surfaceY;
      if (drumVel > 1.5) {
        // 鼓面向上冲击：沙粒弹起
        sandVel[ix + 1] = Math.min(drumVel * 0.9 + bass * 3.5 + Math.random() * 1.2, 18);
        sandVel[ix] += (Math.random() - 0.5) * bass * 1.2;
        sandVel[ix + 2] += (Math.random() - 0.5) * bass * 1.2;
      } else {
        // 静止跟随鼓面
        sandVel[ix + 1] = drumVel * 0.4;
        sandVel[ix] *= 0.6;
        sandVel[ix + 2] *= 0.6;
      }
    }

    // 超出鼓面范围拉回
    const newR = Math.sqrt(sandPos[ix] * sandPos[ix] + sandPos[ix + 2] * sandPos[ix + 2]);
    if (newR > DRUM_RADIUS * 0.96) {
      const scale = (DRUM_RADIUS * 0.96) / newR;
      sandPos[ix] *= scale;
      sandPos[ix + 2] *= scale;
      sandVel[ix] *= -0.3;
      sandVel[ix + 2] *= -0.3;
    }
  }
  sandPoints.geometry.attributes.position.needsUpdate = true;

  prevTime = t;
}

export function applyThemeToVizDrum(): void {
  if (!group) return;
  const theme = currentTheme();
  const ground = group.children.find(c => c instanceof THREE.Mesh && c.geometry instanceof THREE.PlaneGeometry) as THREE.Mesh | undefined;
  if (ground) (ground.material as THREE.MeshBasicMaterial).color.copy(theme.uBaseColor2).multiplyScalar(1.2);
}

export function disposeVizDrum(): void {
  if (group) {
    scene.remove(group);
    group.traverse(obj => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
      if (obj instanceof THREE.Points) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
    });
    group = null;
    drumSkin = null;
    skinBasePositions = null;
    sandPoints = null;
    sandMat = null;
    sandPos = null;
    sandVel = null;
    prevDrumH = null;
    colMagRef = null;
  }
  if (savedCam) {
    camState.distance = savedCam.distance;
    camState.azimuth = savedCam.azimuth;
    camState.elevation = savedCam.elevation;
    camState.autoSpin = savedCam.autoSpin;
    savedCam = null;
  }
}

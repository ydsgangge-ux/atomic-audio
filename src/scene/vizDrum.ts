/**
 * 可视化模式：超级巨星大鼓（Drum）
 *
 * 一个巨大的鼓，鼓皮随低音上下鼓动，鼓皮上铺着一层沙子。
 * 敲鼓（低音冲击）时沙子会被弹起跳动。
 *
 * 画质（particlesMul）与「沙子数量」滑块共同决定沙粒多少。
 *
 * 调参：sandAmount / skinAmp / gravity / spin
 */
import * as THREE from 'three';
import { scene, camState } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt } from './config.js';

export interface DrumParams {
  sandAmount: number; // 沙子数量倍率
  skinAmp: number;    // 鼓皮振幅
  gravity: number;    // 重力倍率
  spin: number;       // 鼓旋转速度
}

export const VIZ_DRUM_PARAMS: DrumParams = {
  sandAmount: 1.0,
  skinAmp: 1.0,
  gravity: 1.0,
  spin: 1.0,
};

let group: THREE.Group | null = null;
let drumSkin: THREE.Mesh | null = null;
let skinBasePositions: Float32Array | null = null;
let sandPoints: THREE.Points | null = null;
let sandPos: Float32Array | null = null;
let sandVel: Float32Array | null = null;
let sandCount = 0;
// 保存切换前的相机状态，dispose 时恢复
let savedCam: { distance: number; azimuth: number; elevation: number; autoSpin: number } | null = null;

const DRUM_RADIUS = 8;
const DRUM_HEIGHT = 6;
const DRUM_TOP_Y = DRUM_HEIGHT; // 鼓皮所在世界高度
const MAX_SAND = 3000;

// 鼓皮振动函数：返回局部 z 位移（旋转后即世界 y 方向）
// 中心振幅最大，边缘（r=R）固定为 0
function drumHeightAt(r: number, t: number, bass: number): number {
  const falloff = Math.max(0, 1 - r / DRUM_RADIUS);
  return bass * VIZ_DRUM_PARAMS.skinAmp * 1.6 * falloff * Math.sin(t * 6.0);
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
  // 木纹：纵向条纹 + 细微噪点
  float wood = 0.85 + 0.15 * sin(vUv.x * 40.0);
  float grain = 0.95 + 0.05 * sin(vUv.y * 200.0);
  vec3 body = uBodyColor * wood * grain;
  // 上下金属箍（uv.y 接近 0 或 1）
  float hoop = smoothstep(0.92, 0.97, vUv.y) + smoothstep(0.08, 0.03, vUv.y);
  // 金属箍反光
  float fres = pow(1.0 - max(0.0, dot(vNormal, vViewDir)), 2.0);
  vec3 hoopCol = uHoopColor * (0.6 + fres * 0.8);
  vec3 col = mix(body, hoopCol, clamp(hoop, 0.0, 1.0));
  // 侧面圆柱反射
  float band = smoothstep(0.5, 0.0, abs(fract(vUv.x * 8.0) - 0.5));
  col += uHoopColor * band * 0.08;
  gl_FragColor = vec4(col, 1.0);
}
`;

/* ───────── 鼓皮 shader（半透明膜，带振动明暗；顶点位移由 CPU 完成） ───────── */
const skinVS = `
varying float vH;
void main() {
  vH = position.y; // CPU 已将鼓皮高度写入 y
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const skinFS = `
uniform vec3 uSkinColor;
varying float vH;
void main() {
  float shade = 0.8 + 0.2 * smoothstep(-0.5, 0.5, vH);
  vec3 col = uSkinColor * shade;
  gl_FragColor = vec4(col, 0.92);
}
`;

export function setDrumParam(key: keyof DrumParams, value: number): void {
  VIZ_DRUM_PARAMS[key] = value;
  // sandAmount 改变激活沙粒数量（实时，无需重建）
  if (key === 'sandAmount' && sandPoints) {
    sandCount = Math.floor(MAX_SAND * VIZ_DRUM_PARAMS.sandAmount * currentVizQualityAdapt().particlesMul);
    sandCount = Math.max(50, Math.min(MAX_SAND, sandCount));
    sandPoints.geometry.setDrawRange(0, sandCount);
  }
}

export function initVizDrum(): void {
  disposeVizDrum();
  group = new THREE.Group();
  const theme = currentTheme();
  const qa = currentVizQualityAdapt();

  // 保存相机状态，调整到适合观看大鼓的角度
  savedCam = { distance: camState.distance, azimuth: camState.azimuth, elevation: camState.elevation, autoSpin: camState.autoSpin };
  camState.distance = 24;
  camState.elevation = 0.35;
  camState.autoSpin = 0.08;

  // 1. 鼓身（圆柱侧壁）
  const bodyMat = new THREE.ShaderMaterial({
    uniforms: {
      uBodyColor: { value: new THREE.Color(0x4a2a18) }, // 深木色
      uHoopColor: { value: new THREE.Color(0xb8a060) }, // 金色金属箍
    },
    vertexShader: drumBodyVS,
    fragmentShader: drumBodyFS,
    side: THREE.DoubleSide,
  });
  const body = new THREE.Mesh(
    new THREE.CylinderGeometry(DRUM_RADIUS, DRUM_RADIUS, DRUM_HEIGHT, 64, 1, true),
    bodyMat
  );
  body.position.y = DRUM_HEIGHT / 2;
  group.add(body);

  // 鼓底（封闭底面，深色）
  const bottomMat = new THREE.MeshBasicMaterial({ color: 0x2a1a10, side: THREE.DoubleSide });
  const bottom = new THREE.Mesh(
    new THREE.CircleGeometry(DRUM_RADIUS, 64),
    bottomMat
  );
  bottom.rotation.x = Math.PI / 2;
  bottom.position.y = 0;
  group.add(bottom);

  // 2. 鼓皮（顶部圆形膜，顶点位移振动）
  const skinSeg = Math.max(32, Math.floor(64 * qa.segmentsMul));
  const skinGeo = new THREE.CircleGeometry(DRUM_RADIUS, skinSeg);
  // CircleGeometry 在 xy 平面，旋转到水平（xz 平面），法线朝上
  skinGeo.rotateX(-Math.PI / 2);
  skinBasePositions = (skinGeo.attributes.position.array as Float32Array).slice();
  const skinMat = new THREE.ShaderMaterial({
    uniforms: {
      uSkinColor: { value: new THREE.Color(0xe8d8b8) }, // 米色鼓皮
    },
    vertexShader: skinVS,
    fragmentShader: skinFS,
    transparent: true,
    side: THREE.DoubleSide,
  });
  drumSkin = new THREE.Mesh(skinGeo, skinMat);
  drumSkin.position.y = DRUM_TOP_Y;
  group.add(drumSkin);

  // 3. 沙子粒子系统
  sandCount = Math.floor(MAX_SAND * VIZ_DRUM_PARAMS.sandAmount * qa.particlesMul);
  sandCount = Math.max(50, Math.min(MAX_SAND, sandCount));
  sandPos = new Float32Array(MAX_SAND * 3);
  sandVel = new Float32Array(MAX_SAND * 3);
  for (let i = 0; i < MAX_SAND; i++) {
    // 在鼓皮圆形范围内随机分布
    const ang = Math.random() * Math.PI * 2;
    const rad = Math.sqrt(Math.random()) * DRUM_RADIUS * 0.92;
    sandPos[i * 3] = Math.cos(ang) * rad;
    sandPos[i * 3 + 1] = DRUM_TOP_Y + 0.05;
    sandPos[i * 3 + 2] = Math.sin(ang) * rad;
    sandVel[i * 3] = 0;
    sandVel[i * 3 + 1] = 0;
    sandVel[i * 3 + 2] = 0;
  }
  const sandGeo = new THREE.BufferGeometry();
  sandGeo.setAttribute('position', new THREE.BufferAttribute(sandPos, 3));
  sandGeo.setDrawRange(0, sandCount);
  const sandMat = new THREE.PointsMaterial({
    color: 0xd4b896,
    size: 0.13,
    sizeAttenuation: true,
    transparent: true,
    opacity: 0.95,
  });
  sandPoints = new THREE.Points(sandGeo, sandMat);
  group.add(sandPoints);

  // 4. 地面（深色平面，衬托大鼓）
  const groundMat = new THREE.MeshBasicMaterial({ color: theme.uBaseColor2.clone().multiplyScalar(1.5) });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(120, 120), groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.01;
  group.add(ground);

  scene.add(group);
}

let prevT = 0;
let prevBass = 0;

export function updateVizDrum(
  now: number,
  dt: number,
  data: { subBass: number; bass: number; mid: number; highMid: number; brilliance: number }
): void {
  if (!group || !drumSkin || !sandPoints || !sandPos || !sandVel) return;
  const t = now * 0.001 * VIZ_DRUM_PARAMS.spin;
  const bass = data.subBass + data.bass;

  // 鼓缓慢旋转
  group.rotation.y += dt * 0.1 * VIZ_DRUM_PARAMS.spin;

  // 1. 鼓皮顶点位移（CPU 完成，沙子物理共用同一函数）
  if (skinBasePositions) {
    const pos = drumSkin.geometry.attributes.position.array as Float32Array;
    for (let i = 0; i < pos.length; i += 3) {
      const bx = skinBasePositions[i];
      const bz = skinBasePositions[i + 2];
      const r = Math.sqrt(bx * bx + bz * bz);
      const h = drumHeightAt(r, t, bass);
      pos[i + 1] = h; // y 方向（鼓皮已水平放置）
    }
    drumSkin.geometry.attributes.position.needsUpdate = true;
  }

  // 2. 沙子物理
  const gravity = 28 * VIZ_DRUM_PARAMS.gravity;
  const safeDt = Math.min(dt, 0.033);
  for (let i = 0; i < sandCount; i++) {
    const ix = i * 3;
    const px = sandPos[ix];
    const py = sandPos[ix + 1];
    const pz = sandPos[ix + 2];
    const r = Math.sqrt(px * px + pz * pz);
    const drumH = drumHeightAt(r, t, bass);
    const prevDrumH = drumHeightAt(r, prevT, prevBass);
    const surfaceY = DRUM_TOP_Y + drumH;
    const prevSurfaceY = DRUM_TOP_Y + prevDrumH;
    const drumVel = (surfaceY - prevSurfaceY) / Math.max(safeDt, 0.001);

    if (py <= surfaceY + 0.02) {
      // 在鼓皮表面：被向上鼓动时弹起
      sandPos[ix + 1] = surfaceY;
      if (drumVel > 0.5) {
        // 鼓皮向上冲击：给沙粒冲量
        sandVel[ix + 1] = drumVel * 1.4 + bass * 4.0 + Math.random() * 1.5;
        // 一点水平扰动
        sandVel[ix] += (Math.random() - 0.5) * bass * 1.5;
        sandVel[ix + 2] += (Math.random() - 0.5) * bass * 1.5;
      } else {
        // 静止在表面，跟随鼓皮
        sandVel[ix + 1] = drumVel * 0.3;
        sandVel[ix] *= 0.8;
        sandVel[ix + 2] *= 0.8;
      }
    } else {
      // 在空中：受重力
      sandVel[ix + 1] -= gravity * safeDt;
      sandPos[ix + 1] += sandVel[ix + 1] * safeDt;
      sandPos[ix] += sandVel[ix] * safeDt;
      sandPos[ix + 2] += sandVel[ix + 2] * safeDt;
      // 防止飞太远（超出鼓皮范围则拉回）
      const newR = Math.sqrt(sandPos[ix] * sandPos[ix] + sandPos[ix + 2] * sandPos[ix + 2]);
      if (newR > DRUM_RADIUS * 0.95) {
        const scale = (DRUM_RADIUS * 0.95) / newR;
        sandPos[ix] *= scale;
        sandPos[ix + 2] *= scale;
        sandVel[ix] *= -0.3;
        sandVel[ix + 2] *= -0.3;
      }
    }
  }
  sandPoints.geometry.attributes.position.needsUpdate = true;

  prevT = t;
  prevBass = bass;
}

export function applyThemeToVizDrum(): void {
  if (!group) return;
  const theme = currentTheme();
  // 地面跟随主题
  const ground = group.children.find(c => c instanceof THREE.Mesh && c.geometry instanceof THREE.PlaneGeometry) as THREE.Mesh | undefined;
  if (ground) {
    (ground.material as THREE.MeshBasicMaterial).color.copy(theme.uBaseColor2).multiplyScalar(1.5);
  }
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
    sandPos = null;
    sandVel = null;
  }
  // 恢复相机状态
  if (savedCam) {
    camState.distance = savedCam.distance;
    camState.azimuth = savedCam.azimuth;
    camState.elevation = savedCam.elevation;
    camState.autoSpin = savedCam.autoSpin;
    savedCam = null;
  }
}

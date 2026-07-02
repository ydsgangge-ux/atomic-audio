/**
 * vizArmillary.ts — 浑天仪可视化
 *
 * 复刻中国古代天文仪器"浑仪"：
 * - 多层同心环（地平环、子午环、赤道环、黄道环、四游环）按不同轴旋转
 * - 中心天球（带经纬网格的发光球体，随低音脉动）
 * - 外层星空粒子壳层（高频闪烁）
 *
 * 音频驱动：
 * - 低音 → 天球脉动 + 主环自转加速 + 鼓点时环带高光闪现
 * - 中频 → 黄道环倾角摆动
 * - 高频 → 星空闪烁 + 四游环翻滚加速
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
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

let group: THREE.Group | null = null;
let coreMat: THREE.ShaderMaterial | null = null;
let core: THREE.Mesh | null = null;
let rings: { spinGroup: THREE.Group; mat: THREE.ShaderMaterial; axis: 'y' | 'x' | 'z'; spd: number; wobble: number }[] = [];
let starMat: THREE.ShaderMaterial | null = null;
let stars: THREE.Points | null = null;
let starGeo: THREE.BufferGeometry | null = null;
let starTotal = 0;

const MAX_STARS = 2000;

/* ───────── 环带 shader ───────── */
const ringVS = `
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

const ringFS = `
uniform float uTime;
uniform float uBass;
uniform float uHighMid;
uniform float uGlow;
uniform vec3 uRingColor;
uniform vec3 uTickColor;
uniform float uPulse;
varying vec2 vUv;
varying vec3 vNormal;
varying vec3 vViewDir;
void main() {
  // 沿环周向的刻度（vUv.x 围绕主环 0~1）
  float major = step(0.93, fract(vUv.x * 12.0));   // 12 大刻度
  float minor = step(0.95, fract(vUv.x * 60.0));   // 60 小刻度
  float tick = max(major, minor * 0.6);

  // 沿管截面（vUv.y）：圆管高光，边缘暗
  float tube = sin(vUv.y * 3.14159);

  vec3 col = uRingColor * (0.35 + tube * 0.6);
  col = mix(col, uTickColor, tick * 0.85);
  // 菲涅尔边缘光
  float fres = 1.0 - max(dot(vNormal, vViewDir), 0.0);
  col += uRingColor * pow(fres, 3.0) * 0.7;
  // 低音脉动 + 鼓点高光闪
  col += uTickColor * (uBass * 0.25 + uPulse * 0.6);
  col *= uGlow * (1.0 + uHighMid * 0.35);
  gl_FragColor = vec4(col, 1.0);
}
`;

/* ───────── 中心天球 shader ───────── */
const coreVS = `
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec2 vUv;
void main() {
  vNormal = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewDir = normalize(-mv.xyz);
  vUv = uv;
  gl_Position = projectionMatrix * mv;
}
`;

const coreFS = `
uniform float uTime;
uniform float uBass;
uniform float uGlow;
uniform vec3 uCoreColor;
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec2 vUv;
void main() {
  // 经纬度网格
  float lon = abs(fract(vUv.x * 12.0) - 0.5);
  float lat = abs(fract(vUv.y * 8.0) - 0.5);
  float grid = smoothstep(0.46, 0.5, max(0.5 - lon, 0.5 - lat));

  vec3 lightDir = normalize(vec3(0.5, 0.7, 0.5));
  float diff = max(dot(vNormal, lightDir), 0.0);

  vec3 col = uCoreColor * (0.3 + diff * 0.5);
  col += uCoreColor * grid * 0.9;
  float fres = 1.0 - max(dot(vNormal, vViewDir), 0.0);
  col += uCoreColor * pow(fres, 2.0) * 0.7;
  col *= uGlow * (1.0 + uBass * 0.6);
  gl_FragColor = vec4(col, 1.0);
}
`;

/* ───────── 星空 shader ───────── */
const starVS = `
uniform float uTime;
uniform float uTreble;
uniform float uPixelRatio;
attribute float aSeed;
varying float vTwinkle;
void main() {
  vTwinkle = 0.5 + 0.5 * sin(uTime * 2.0 + aSeed * 30.0);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = (1.5 + uTreble * 3.0 * aSeed) * uPixelRatio * (50.0 / -mv.z);
}
`;

const starFS = `
uniform vec3 uStarColor;
varying float vTwinkle;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  float a = smoothstep(0.5, 0.0, d) * (0.4 + vTwinkle * 0.6);
  gl_FragColor = vec4(uStarColor, a);
}
`;

export function initVizArmillary(): void {
  disposeVizArmillary();
  group = new THREE.Group();
  const theme = currentTheme();
  const qa = currentVizQualityAdapt();

  const seg = Math.max(48, Math.floor(160 * qa.segmentsMul));
  const tubeSeg = Math.max(10, Math.floor(28 * qa.segmentsMul));
  const coreSeg = Math.max(20, Math.floor(56 * qa.segmentsMul));

  const ringColor = theme.uWarmCore.clone().multiplyScalar(2.0);
  const tickColor = theme.uCoolCore.clone().multiplyScalar(2.5);

  // 1. 中心天球
  coreMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uBass: { value: 0 },
      uGlow: { value: VIZ_ARM_PARAMS.glow },
      uCoreColor: { value: theme.uRippleColor.clone().multiplyScalar(2.0) },
    },
    vertexShader: coreVS,
    fragmentShader: coreFS,
  });
  core = new THREE.Mesh(new THREE.SphereGeometry(1.3, coreSeg, coreSeg), coreMat);
  group.add(core);

  // 2. 同心环
  rings = [];
  // radius, tube, rotX, rotZ(基线倾角), axis, spd, wobble
  const ringDefs: { r: number; t: number; rotX: number; rotZ: number; axis: 'y' | 'x' | 'z'; spd: number; wobble: number }[] = [
    { r: 6.2, t: 0.09, rotX: 0,             rotZ: 0,                       axis: 'y', spd: 0.05, wobble: 0    }, // 地平环
    { r: 5.6, t: 0.10, rotX: Math.PI / 2,   rotZ: 0,                       axis: 'y', spd: 0.12, wobble: 0    }, // 子午环
    { r: 5.0, t: 0.08, rotX: 0,             rotZ: 0,                       axis: 'y', spd: 0.02, wobble: 0    }, // 赤道环
    { r: 4.5, t: 0.08, rotX: 0,             rotZ: 23.5 * Math.PI / 180,    axis: 'y', spd: 0.08, wobble: 0.22 }, // 黄道环
    { r: 3.6, t: 0.09, rotX: Math.PI / 2,   rotZ: 0,                       axis: 'x', spd: 0.35, wobble: 0    }, // 四游环
  ];
  for (const def of ringDefs) {
    const geo = new THREE.TorusGeometry(def.r, def.t, tubeSeg, seg);
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uBass: { value: 0 },
        uHighMid: { value: 0 },
        uGlow: { value: VIZ_ARM_PARAMS.glow },
        uPulse: { value: 0 },
        uRingColor: { value: ringColor.clone() },
        uTickColor: { value: tickColor.clone() },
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
    rings.push({ spinGroup, mat, axis: def.axis, spd: def.spd, wobble: def.wobble });
  }

  // 3. 星空壳层
  starTotal = Math.floor(MAX_STARS * qa.particlesMul);
  starGeo = new THREE.BufferGeometry();
  const sPos = new Float32Array(starTotal * 3);
  const sSeed = new Float32Array(starTotal);
  for (let i = 0; i < starTotal; i++) {
    const u = Math.random();
    const v = Math.random();
    const theta = u * Math.PI * 2;
    const phi = Math.acos(2 * v - 1);
    const r = 9 + Math.random() * 2.5;
    sPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    sPos[i * 3 + 1] = r * Math.cos(phi);
    sPos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
    sSeed[i] = Math.random();
  }
  starGeo.setAttribute('position', new THREE.BufferAttribute(sPos, 3));
  starGeo.setAttribute('aSeed', new THREE.BufferAttribute(sSeed, 1));
  starMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uTreble: { value: 0 },
      uPixelRatio: { value: window.devicePixelRatio },
      uStarColor: { value: theme.uWarmCore.clone().multiplyScalar(2.0) },
    },
    vertexShader: starVS,
    fragmentShader: starFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
  });
  stars = new THREE.Points(starGeo, starMat);
  stars.geometry.setDrawRange(0, Math.floor(starTotal * VIZ_ARM_PARAMS.stars));
  group.add(stars);

  // 整体微倾（地轴感）
  group.rotation.z = 0.12;
  group.position.set(0, 8, 0);
  scene.add(group);
}

let prevBass = 0;
let pulse = 0;

export function updateVizArmillary(now: number, _dt: number, data: {
  subBass: number; bass: number; mid: number; highMid: number; brilliance: number;
}): void {
  if (!group) return;
  const t = now * 0.001;
  const dts = Math.min(_dt, 60) / 1000;
  const bass = data.subBass + data.bass;
  const mid = data.mid + data.highMid;
  const treble = data.brilliance;

  // 鼓点检测 → 环带高光脉冲
  if (bass - prevBass > 0.12 && bass > 0.3) pulse = 1.0;
  pulse *= Math.max(0.0, 1.0 - dts * 4.0);
  prevBass = bass;

  if (coreMat) {
    coreMat.uniforms.uTime.value = t;
    coreMat.uniforms.uBass.value = bass;
  }
  if (core) {
    const s = 1.0 + bass * 0.15;
    core.scale.setScalar(s);
    core.rotation.y = t * 0.2;
  }

  for (const r of rings) {
    r.mat.uniforms.uTime.value = t;
    r.mat.uniforms.uBass.value = bass;
    r.mat.uniforms.uHighMid.value = mid;
    r.mat.uniforms.uPulse.value = pulse;

    const audioBoost = 1 + bass * 0.5 + (r.axis === 'x' ? treble * 1.2 : 0);
    const w = r.spd * VIZ_ARM_PARAMS.spin * audioBoost;
    if (r.axis === 'y') r.spinGroup.rotation.y += w * dts;
    else if (r.axis === 'x') r.spinGroup.rotation.x += w * dts;
    else r.spinGroup.rotation.z += w * dts;

    if (r.wobble > 0) {
      r.spinGroup.rotation.z = Math.sin(t * 0.7) * r.wobble * VIZ_ARM_PARAMS.tilt * (1 + mid * 0.4);
    }
  }

  if (starMat) {
    starMat.uniforms.uTime.value = t;
    starMat.uniforms.uTreble.value = treble;
  }
  if (stars) stars.rotation.y = t * 0.02;

  // 整体极慢自转
  group.rotation.y += 0.02 * dts;
}

export function setArmillaryParam(key: keyof ArmillaryParams, value: number): void {
  VIZ_ARM_PARAMS[key] = value;
  if (key === 'glow') {
    if (coreMat) coreMat.uniforms.uGlow.value = value;
    for (const r of rings) r.mat.uniforms.uGlow.value = value;
  } else if (key === 'stars') {
    if (stars) stars.geometry.setDrawRange(0, Math.floor(starTotal * value));
  }
  // spin / tilt 在 update 里实时读取，无需同步 uniform
}

export function applyThemeToVizArmillary(): void {
  const theme = currentTheme();
  const ringColor = theme.uWarmCore.clone().multiplyScalar(2.0);
  const tickColor = theme.uCoolCore.clone().multiplyScalar(2.5);
  if (coreMat) coreMat.uniforms.uCoreColor.value.copy(theme.uRippleColor).multiplyScalar(2.0);
  for (const r of rings) {
    r.mat.uniforms.uRingColor.value.copy(ringColor);
    r.mat.uniforms.uTickColor.value.copy(tickColor);
  }
  if (starMat) starMat.uniforms.uStarColor.value.copy(theme.uWarmCore).multiplyScalar(2.0);
}

export function disposeVizArmillary(): void {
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
    coreMat = null;
    core = null;
    rings = [];
    starMat = null;
    stars = null;
    starGeo = null;
    starTotal = 0;
  }
  prevBass = 0;
  pulse = 0;
}

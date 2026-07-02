/**
 * vizBlackHole.ts — 星际穿越 Gargantua 风格引力透镜黑洞
 *
 * 视觉元素：
 * - 中心事件视界（纯黑球体）
 * - 无数完整椭圆环（包裹黑洞，水平宽度 = 2 × 垂直高度，形成引力透镜光网）
 * - 远处星空（左右两侧小星点，背景感）
 *
 * 音频驱动：
 * - 低音 → 整体亮度+环的脉动+流动速度
 * - 高频 → 环的抖动+星空闪烁
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentVizQualityAdapt } from './config.js';

export interface BlackHoleParams {
  glow: number;      // 整体亮度
  intake: number;    // 能量环活跃度
  spin: number;      // 旋转速度
  particles: number; // 星空密度
}

export const VIZ_BH_PARAMS: BlackHoleParams = {
  glow: 0.5,
  intake: 1.0,
  spin: 1.0,
  particles: 1.0,
};

let group: THREE.Group | null = null;
let lineMat: THREE.ShaderMaterial | null = null;
let starMat: THREE.ShaderMaterial | null = null;
let horizon: THREE.Mesh | null = null;
let energyLines: THREE.LineSegments | null = null;
let stars: THREE.Points | null = null;
let starGeo: THREE.BufferGeometry | null = null;
let starCount = 0;

const MAX_STARS = 2000;
const MAX_RINGS = 300;       // 椭圆环总数
const SEG_PER_RING = 64;     // 每环的细分段数

const commonUniforms = {
  uTime: { value: 0 },
  uBass: { value: 0 },
  uTreble: { value: 0 },
  uGlow: { value: 0.5 },
  uSpin: { value: 1.0 },
  uIntake: { value: 1.0 },
};

// 椭圆环 shader：每个环是完整闭合椭圆，水平宽度 = 2 × 垂直高度
const ringVertexShader = /* glsl */ `
uniform float uTime;
uniform float uBass;
uniform float uTreble;
uniform float uSpin;
uniform float uIntake;
attribute float aT;         // 沿环的进度 0~1
attribute float aRingId;    // 环编号
attribute float aTheta;     // 环绕Y轴的朝向角度
attribute float aPhi;       // 环平面的倾斜角度
attribute float aRadius;    // 水平半径
attribute float aWidthRatio; // 宽高比（水平/垂直），默认2.0
attribute float aOrientation; // 0=垂直立环, 1=水平平躺环
varying float vT;
varying float vRingId;

void main() {
  vT = aT;
  vRingId = aRingId;
  // 完整椭圆环：角度 0~2π
  float ang = aT * 6.2831853;
  float ca = cos(ang);
  float sa = sin(ang);
  // 椭圆：水平半径 aRadius，垂直半径 aRadius / aWidthRatio
  float vRadius = aRadius / aWidthRatio;
  vec3 local = vec3(aRadius * ca, vRadius * sa, 0.0);

  vec3 tilted;
  if (aOrientation > 0.5) {
    // 水平平躺环：绕X轴旋转90°，让椭圆平铺在赤道平面
    // local(x,y,z) -> (x, 0, y) 翻倒，再用aPhi做轻微倾斜
    float cp = cos(aPhi), sp = sin(aPhi);
    tilted = vec3(
      local.x,
      local.y * sp,
      local.y * cp
    );
  } else {
    // 垂直立环：绕Z轴倾斜 aPhi
    float cp = cos(aPhi), sp = sin(aPhi);
    tilted = vec3(
      local.x,
      local.y * cp - local.z * sp,
      local.y * sp + local.z * cp
    );
  }
  // 再绕Y轴旋转 aTheta（朝向）
  float ct = cos(aTheta), st = sin(aTheta);
  vec3 pos = vec3(
    tilted.x * ct - tilted.z * st,
    tilted.y,
    tilted.x * st + tilted.z * ct
  );
  // 高频抖动
  float jitter = sin(aT * 30.0 + uTime * 8.0 + aRingId * 5.0) * uTreble * 0.12 * uIntake;
  pos.y += jitter;
  // 整体随时间缓慢旋转
  float rotY = uTime * 0.05 * uSpin;
  float cs = cos(rotY), sn = sin(rotY);
  vec3 finalPos = vec3(
    pos.x * cs - pos.z * sn,
    pos.y,
    pos.x * sn + pos.z * cs
  );
  // 低音脉动：环呼吸
  finalPos *= 1.0 + uBass * 0.06 * uIntake;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(finalPos, 1.0);
}
`;

const ringFragmentShader = /* glsl */ `
uniform float uTime;
uniform float uBass;
uniform float uGlow;
uniform float uIntake;
varying float vT;
varying float vRingId;

void main() {
  // 沿环流动的亮带（多条流动光波）
  float flow1 = fract(vT * 2.0 - uTime * (0.6 + uBass * 1.5) * uIntake + vRingId * 0.13);
  float flow2 = fract(vT * 3.0 + uTime * (0.4 + uBass * 1.0) * uIntake - vRingId * 0.21);
  float band1 = pow(1.0 - flow1, 6.0);
  float band2 = pow(1.0 - flow2, 8.0) * 0.7;
  float band = band1 + band2;
  // 基础亮度
  float base = 0.12 + 0.08 * sin(vT * 6.28318 * 3.0 + vRingId);
  float bright = base + band * (0.8 + uBass * 1.2);
  // 颜色：金橙色调，流动处偏白热
  vec3 baseCol = vec3(0.95, 0.55, 0.15);
  vec3 hotCol  = vec3(1.0, 0.92, 0.7);
  vec3 col = mix(baseCol, hotCol, band);
  col *= bright * uGlow * 2.5;
  float alpha = (0.15 + band * 0.85) * uIntake;
  gl_FragColor = vec4(col, alpha);
}
`;

// 远处星空 shader
const starVertexShader = /* glsl */ `
uniform float uTime;
uniform float uTreble;
uniform float uPixelRatio;
attribute float aSeed;
attribute float aSide;
attribute float aY;
attribute float aZ;
attribute float aSize;
varying float vTwinkle;
void main() {
  vec3 pos = vec3(aSide * (25.0 + aSeed * 15.0), aY, aZ);
  vec4 mv = modelViewMatrix * vec4(pos, 1.0);
  gl_Position = projectionMatrix * mv;
  vTwinkle = 0.4 + 0.6 * sin(uTime * (1.0 + aSeed * 3.0) + aSeed * 10.0);
  vTwinkle *= 0.5 + uTreble * 0.7;
  gl_PointSize = aSize * uPixelRatio * (80.0 / -mv.z);
}
`;

const starFragmentShader = /* glsl */ `
varying float vTwinkle;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  float alpha = smoothstep(0.5, 0.0, d) * vTwinkle;
  vec3 col = vec3(0.85, 0.9, 1.0);
  gl_FragColor = vec4(col, alpha * 0.7);
}
`;

// 构建椭圆环几何体（LineSegments）
// 三种环：垂直立环、水平平躺环、倾斜环，包裹黑洞
function createRingGeometry(ringCount: number, segPerRing: number): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  const vertCount = ringCount * segPerRing * 2;
  const positions = new Float32Array(vertCount * 3);
  const aT = new Float32Array(vertCount);
  const aRingId = new Float32Array(vertCount);
  const aTheta = new Float32Array(vertCount);
  const aPhi = new Float32Array(vertCount);
  const aRadius = new Float32Array(vertCount);
  const aWidthRatio = new Float32Array(vertCount);
  const aOrientation = new Float32Array(vertCount);

  let idx = 0;
  // 水平环：多层叠加，每层极小角度倾斜，形成厚实的盘
  // 分 N 层，每层半径递增，phi 极小角度递进
  const horizLayers = 14;  // 水平环层数
  const horizPerLayer = 3; // 每层几个环（不同朝向）
  const horizTotal = horizLayers * horizPerLayer;
  const vertCount2 = ringCount - horizTotal;
  let horizRing = 0;

  // 先生成水平多层环
  for (let layer = 0; layer < horizLayers; layer++) {
    const layerT = layer / (horizLayers - 1);  // 0~1
    const radius = 4.2 + layerT * 5.0;          // 从内到外 4.2~9.2
    const widthRatio = 1.9 + Math.random() * 0.3;
    // 极小角度倾斜：每层 phi 在 ±0.12 弧度内，方向交替
    const basePhi = (layerT - 0.5) * 0.24;
    for (let k = 0; k < horizPerLayer; k++) {
      const theta = (horizRing / horizTotal) * Math.PI * 2 + Math.random() * 0.2;
      // 极小角度微调，让同层不同环有微差
      const phi = basePhi + (Math.random() - 0.5) * 0.05;
      const ringId = horizRing * 0.1;
      const orientation = 1;

      for (let s = 0; s < segPerRing; s++) {
        const t0 = s / segPerRing;
        const t1 = (s + 1) / segPerRing;
        positions[idx * 3] = 0; positions[idx * 3 + 1] = 0; positions[idx * 3 + 2] = 0;
        aT[idx] = t0; aRingId[idx] = ringId; aTheta[idx] = theta;
        aPhi[idx] = phi; aRadius[idx] = radius; aWidthRatio[idx] = widthRatio;
        aOrientation[idx] = orientation;
        idx++;
        positions[idx * 3] = 0; positions[idx * 3 + 1] = 0; positions[idx * 3 + 2] = 0;
        aT[idx] = t1; aRingId[idx] = ringId; aTheta[idx] = theta;
        aPhi[idx] = phi; aRadius[idx] = radius; aWidthRatio[idx] = widthRatio;
        aOrientation[idx] = orientation;
        idx++;
      }
      horizRing++;
    }
  }

  // 再生成垂直立环（剩余配额）
  for (let ring = 0; ring < vertCount2; ring++) {
    const theta = (ring / Math.max(1, vertCount2)) * Math.PI * 2 + Math.random() * 0.15;
    const radius = 3.8 + Math.random() * 6.0;
    const widthRatio = 1.8 + Math.random() * 0.6;
    const ringId = (horizTotal + ring) * 0.1;
    const orientation = 0;
    const phi = (Math.random() - 0.5) * 0.6;

    for (let s = 0; s < segPerRing; s++) {
      const t0 = s / segPerRing;
      const t1 = (s + 1) / segPerRing;
      positions[idx * 3] = 0; positions[idx * 3 + 1] = 0; positions[idx * 3 + 2] = 0;
      aT[idx] = t0; aRingId[idx] = ringId; aTheta[idx] = theta;
      aPhi[idx] = phi; aRadius[idx] = radius; aWidthRatio[idx] = widthRatio;
      aOrientation[idx] = orientation;
      idx++;
      positions[idx * 3] = 0; positions[idx * 3 + 1] = 0; positions[idx * 3 + 2] = 0;
      aT[idx] = t1; aRingId[idx] = ringId; aTheta[idx] = theta;
      aPhi[idx] = phi; aRadius[idx] = radius; aWidthRatio[idx] = widthRatio;
      aOrientation[idx] = orientation;
      idx++;
    }
  }

  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aT', new THREE.BufferAttribute(aT, 1));
  geo.setAttribute('aRingId', new THREE.BufferAttribute(aRingId, 1));
  geo.setAttribute('aTheta', new THREE.BufferAttribute(aTheta, 1));
  geo.setAttribute('aPhi', new THREE.BufferAttribute(aPhi, 1));
  geo.setAttribute('aRadius', new THREE.BufferAttribute(aRadius, 1));
  geo.setAttribute('aWidthRatio', new THREE.BufferAttribute(aWidthRatio, 1));
  geo.setAttribute('aOrientation', new THREE.BufferAttribute(aOrientation, 1));
  return geo;
}

export function initVizBlackHole(): void {
  disposeVizBlackHole();
  group = new THREE.Group();
  const qa = currentVizQualityAdapt();
  const seg = Math.max(16, Math.floor(64 * qa.segmentsMul));

  // 1. 事件视界（纯黑球）
  const horizonGeo = new THREE.SphereGeometry(3.2, seg, seg);
  const horizonMat = new THREE.MeshBasicMaterial({ color: 0x000000 });
  horizon = new THREE.Mesh(horizonGeo, horizonMat);
  group.add(horizon);

  // 2. 无数完整椭圆环（包裹黑洞）
  const ringCount = Math.max(40, Math.floor(MAX_RINGS * qa.particlesMul));
  const ringGeo = createRingGeometry(ringCount, SEG_PER_RING);
  commonUniforms.uGlow.value = VIZ_BH_PARAMS.glow;
  commonUniforms.uSpin.value = VIZ_BH_PARAMS.spin;
  commonUniforms.uIntake.value = VIZ_BH_PARAMS.intake;
  lineMat = new THREE.ShaderMaterial({
    uniforms: commonUniforms,
    vertexShader: ringVertexShader,
    fragmentShader: ringFragmentShader,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  energyLines = new THREE.LineSegments(ringGeo, lineMat);
  group.add(energyLines);

  // 3. 远处星空（左右两侧小星点）
  starCount = Math.floor(MAX_STARS * qa.particlesMul);
  starGeo = new THREE.BufferGeometry();
  const starPositions = new Float32Array(starCount * 3);
  const seeds = new Float32Array(starCount);
  const sides = new Float32Array(starCount);
  const ys = new Float32Array(starCount);
  const zs = new Float32Array(starCount);
  const sizes = new Float32Array(starCount);
  for (let i = 0; i < starCount; i++) {
    seeds[i] = Math.random();
    sides[i] = Math.random() < 0.5 ? -1 : 1;
    ys[i] = (Math.random() - 0.5) * 20;
    zs[i] = (Math.random() - 0.5) * 30 - 5;
    sizes[i] = 0.5 + Math.random() * 1.5;
    starPositions[i * 3] = 0;
    starPositions[i * 3 + 1] = 0;
    starPositions[i * 3 + 2] = 0;
  }
  starGeo.setAttribute('position', new THREE.BufferAttribute(starPositions, 3));
  starGeo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
  starGeo.setAttribute('aSide', new THREE.BufferAttribute(sides, 1));
  starGeo.setAttribute('aY', new THREE.BufferAttribute(ys, 1));
  starGeo.setAttribute('aZ', new THREE.BufferAttribute(zs, 1));
  starGeo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  starMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uTreble: { value: 0 },
      uPixelRatio: { value: window.devicePixelRatio },
    },
    vertexShader: starVertexShader,
    fragmentShader: starFragmentShader,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  stars = new THREE.Points(starGeo, starMat);
  stars.geometry.setDrawRange(0, Math.floor(starCount * VIZ_BH_PARAMS.particles));
  group.add(stars);

  group.position.set(0, 8, 0);
  scene.add(group);
}

export function updateVizBlackHole(now: number, _dt: number, data: {
  subBass: number; bass: number; mid: number; highMid: number; brilliance: number;
}): void {
  const bass = data.subBass * 0.7 + data.bass * 0.5;
  const treble = data.brilliance;
  const time = now * 0.001;

  commonUniforms.uTime.value = time;
  commonUniforms.uBass.value = bass;
  commonUniforms.uTreble.value = treble;

  if (stars?.material) {
    (stars.material as THREE.ShaderMaterial).uniforms.uTime.value = time;
    (stars.material as THREE.ShaderMaterial).uniforms.uTreble.value = treble;
  }

  if (group) {
    group.rotation.y = now * 0.00008;
    const pulse = 1.0 + bass * 0.04;
    group.scale.setScalar(pulse);
  }
}

export function setBlackHoleParam(key: keyof BlackHoleParams, value: number): void {
  VIZ_BH_PARAMS[key] = value;
  if (key === 'glow') {
    commonUniforms.uGlow.value = value;
  } else if (key === 'spin') {
    commonUniforms.uSpin.value = value;
  } else if (key === 'intake') {
    commonUniforms.uIntake.value = value;
  } else if (key === 'particles') {
    if (stars) stars.geometry.setDrawRange(0, Math.floor(starCount * value));
  }
}

export function applyThemeToVizBlackHole(): void {
  // 黑洞保持金橙色调，不使用主题颜色
}

export function disposeVizBlackHole(): void {
  if (group) {
    scene.remove(group);
    group.traverse(obj => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
      if (obj instanceof THREE.LineSegments) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
      if (obj instanceof THREE.Points) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
    });
    group = null;
    lineMat = null;
    starMat = null;
    horizon = null;
    energyLines = null;
    stars = null;
    starGeo = null;
    starCount = 0;
  }
}

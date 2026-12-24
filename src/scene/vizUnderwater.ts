/**
 * vizUnderwater.ts — 海底场景可视化
 *
 * 视觉：
 * - 暗蓝水下环境
 * - 鱼群：纺锤身体 + 三角尾鳍（InstancedMesh），沿圆周游动 + 摆尾
 * - 海底礁石轮廓
 * - 气泡：低音鼓点→大气泡(一个一个冒)，高频→小气泡串(一串串冒)
 * - 气泡循环重生（从冒泡点持续冒出），上升速度跟随音乐强度
 *
 * 调参：glow / fishCount / bubbleCount / speed
 * 注意：改变数量不 reload（避免死循环），动态调整 instanceCount/drawRange
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt } from './config.js';

export interface UnderwaterParams {
  glow: number;
  fishCount: number;
  bubbleCount: number;
  speed: number;
}

export const VIZ_UW_PARAMS: UnderwaterParams = {
  glow: 1.0,
  fishCount: 1.0,
  bubbleCount: 1.0,
  speed: 1.0,
};

let group: THREE.Group | null = null;

/* ───────── 鱼 shader ───────── */
const fishVS = `
uniform float uTime;
attribute float aPhase;
attribute float aSize;
attribute float aOffset;
attribute float aRadius;
attribute float aYBase;
attribute float aSpeed;
varying vec3 vNormal;
varying vec3 vViewDir;
varying float vHead;
void main() {
  float ang = aOffset + uTime * aSpeed * 0.3;
  float cx = cos(ang) * aRadius;
  float cz = sin(ang) * aRadius;
  float cy = aYBase + sin(uTime * 0.8 + aPhase) * 1.5;
  vec3 pos = position * aSize;
  // 摆尾（沿鱼身长度的 x 方向扭动，鱼头 +x 鱼尾 -x）
  pos.z += sin(uTime * 6.0 + aPhase + position.x * 3.0) * 0.25 * smoothstep(0.0, -0.6, position.x);
  // 朝向运动方向（切线方向）
  // 运动方向 d/dang(cos* r, sin* r) = (-sin, cos)，鱼头 +x 朝运动方向需旋转 ang + 90°
  float facing = ang + 1.5708;
  float s = sin(facing); float c = cos(facing);
  vec3 rotated = vec3(pos.x * c - pos.z * s, pos.y, pos.x * s + pos.z * c);
  vec3 worldPos = vec3(cx, cy, cz) + rotated;
  vec4 mv = modelViewMatrix * vec4(worldPos, 1.0);
  vNormal = normalize(normalMatrix * normal);
  vViewDir = normalize(-mv.xyz);
  vHead = position.x; // 鱼头 +x，鱼尾 -x
  gl_Position = projectionMatrix * mv;
}
`;
const fishFS = `
uniform vec3 uColorA;
uniform vec3 uColorB;
uniform float uGlow;
varying vec3 vNormal;
varying vec3 vViewDir;
varying float vHead;
void main(){
  // 鱼头亮，鱼尾暗
  float headLight = smoothstep(-0.6, 0.6, vHead);
  vec3 col = mix(uColorB, uColorA, headLight);
  // 菲涅尔边缘光（轻微）
  float fres = 1.0 - abs(dot(vNormal, vViewDir));
  col += uColorA * pow(fres, 2.0) * 0.25;
  col *= uGlow * 0.6;
  gl_FragColor = vec4(col, 1.0);
}
`;

let fishMat: THREE.ShaderMaterial | null = null;
let fishMesh: THREE.Mesh | null = null;
let fishGeo: THREE.InstancedBufferGeometry | null = null;
const MAX_FISH = 60;
let activeFishCount = MAX_FISH;

/* ───────── 气泡 shader ───────── */
const bubbleVS = `
uniform float uPixelRatio;
attribute float aSize;
attribute float aAlpha;
varying float vAlpha;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aSize * uPixelRatio * (80.0 / max(-mv.z, 0.1));
  vAlpha = aAlpha;
}
`;
const bubbleFS = `
uniform vec3 uColor;
varying float vAlpha;
void main(){
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  // 气泡：环状高光 + 顶部反光点
  float ring = smoothstep(0.5, 0.42, d) * smoothstep(0.28, 0.42, d);
  // 顶部高光（左上角小亮点）
  vec2 hl = c - vec2(-0.15, 0.15);
  float highlight = smoothstep(0.12, 0.0, length(hl));
  float core = smoothstep(0.25, 0.0, d) * 0.15;
  float a = (ring * 0.9 + highlight * 0.8 + core) * vAlpha;
  gl_FragColor = vec4(uColor + vec3(highlight * 0.5), a);
}
`;

let bubbleMat: THREE.ShaderMaterial | null = null;
let bubblePoints: THREE.Points | null = null;
let bubbleGeo: THREE.BufferGeometry | null = null;

const MAX_BUBBLES = 600;
const bPos = new Float32Array(MAX_BUBBLES * 3);
const bVel = new Float32Array(MAX_BUBBLES * 3);
const bSize = new Float32Array(MAX_BUBBLES);
const bLife = new Float32Array(MAX_BUBBLES);
const bMaxLife = new Float32Array(MAX_BUBBLES);
const bAlpha = new Float32Array(MAX_BUBBLES);
let nextBubble = 0;

let emitters: { x: number; z: number }[] = [];
let bigEmitCooldown = 0;
let prevBass = 0;

/* ---------- 水下氛围：焦散光斑 / 光柱 / 悬浮微粒 ---------- */
let causticMat: THREE.ShaderMaterial | null = null;
let rayMat: THREE.ShaderMaterial | null = null;
let rayGroup: THREE.Group | null = null;
let snowMat: THREE.ShaderMaterial | null = null;
let snowGeo: THREE.BufferGeometry | null = null;
let snowPoints: THREE.Points | null = null;
const MAX_SNOW = 900;
const snowPos = new Float32Array(MAX_SNOW * 3);
const snowSeed = new Float32Array(MAX_SNOW);

function spawnBubble(x: number, z: number, big: boolean, intensity: number): void {
  const i = nextBubble;
  nextBubble = (nextBubble + 1) % MAX_BUBBLES;
  bPos[i * 3] = x + (Math.random() - 0.5) * 0.4;
  bPos[i * 3 + 1] = -8 + Math.random() * 0.5;
  bPos[i * 3 + 2] = z + (Math.random() - 0.5) * 0.4;
  if (big) {
    bVel[i * 3] = (Math.random() - 0.5) * 0.3;
    bVel[i * 3 + 1] = 1.0 + Math.random() * 0.5;
    bVel[i * 3 + 2] = (Math.random() - 0.5) * 0.3;
    bSize[i] = 4.0 + Math.random() * 2.0 * intensity; // 大气泡比鱼大（鱼身长≈1.6*aSize）
    bMaxLife[i] = 6.0 + Math.random() * 2.0;
  } else {
    bVel[i * 3] = (Math.random() - 0.5) * 0.5;
    bVel[i * 3 + 1] = 2.0 + Math.random() * 1.5;
    bVel[i * 3 + 2] = (Math.random() - 0.5) * 0.5;
    bSize[i] = 1.0 + Math.random() * 0.7; // 小气泡约鱼的一半大
    bMaxLife[i] = 3.0 + Math.random() * 1.5;
  }
  bLife[i] = bMaxLife[i];
  bAlpha[i] = 0.0;
}

/** 构建鱼形几何体（纺锤身体 + 三角尾鳍），沿 x 轴朝向，头 +x */
function buildFishGeometry(): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  // 鱼身：流线型，沿 x 轴从头(+0.6)到尾根(-0.6)
  const segments = 8;
  const radialSeg = 8;
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  // 鱼身轮廓函数（x 从 0.6 头到 -0.6 尾根，半径随 x 变化）
  const bodyRadius = (x: number): number => {
    const t = (0.6 - x) / 1.2; // 0=头, 1=尾根
    return Math.sin(t * Math.PI) * 0.25 * (1.0 - t * 0.3);
  };

  for (let i = 0; i <= segments; i++) {
    const x = 0.6 - (i / segments) * 1.2;
    const r = bodyRadius(x);
    for (let j = 0; j <= radialSeg; j++) {
      const ang = (j / radialSeg) * Math.PI * 2;
      const py = Math.cos(ang) * r;
      const pz = Math.sin(ang) * r * 0.4; // 侧扁鱼形
      positions.push(x, py, pz);
      normals.push(0, Math.cos(ang), Math.sin(ang));
    }
  }
  for (let i = 0; i < segments; i++) {
    for (let j = 0; j < radialSeg; j++) {
      const a = i * (radialSeg + 1) + j;
      const b = a + 1;
      const c = a + (radialSeg + 1);
      const d = c + 1;
      indices.push(a, b, d, a, d, c);
    }
  }

  // 尾鳍：三角形（在 x = -0.6 到 -1.0）
  const tailStart = positions.length / 3;
  positions.push(-0.6, 0, 0);      // 尾根中心
  normals.push(-1, 0, 0);
  positions.push(-1.0, 0.4, 0);    // 上
  normals.push(-1, 0, 0);
  positions.push(-0.95, 0, 0.15);  // 上右
  normals.push(-1, 0, 0);
  positions.push(-0.95, 0, -0.15); // 下右
  normals.push(-1, 0, 0);
  positions.push(-1.0, -0.4, 0);   // 下
  normals.push(-1, 0, 0);
  positions.push(-0.95, 0, 0.15);  // 上左
  normals.push(-1, 0, 0);
  positions.push(-0.95, 0, -0.15); // 下左
  normals.push(-1, 0, 0);
  // 上半尾鳍
  indices.push(tailStart, tailStart + 1, tailStart + 2);
  indices.push(tailStart, tailStart + 2, tailStart + 3);
  indices.push(tailStart, tailStart + 3, tailStart + 1);
  // 下半尾鳍
  indices.push(tailStart, tailStart + 5, tailStart + 4);
  indices.push(tailStart, tailStart + 6, tailStart + 5);
  indices.push(tailStart, tailStart + 4, tailStart + 6);

  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/* ---------- 焦散光斑：两层正弦叠加取锐利亮纹，模拟水面折射的光网 ---------- */
const causticVS = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const causticFS = /* glsl */ `
uniform float uTime;
uniform vec3 uColor;
uniform float uIntensity;
varying vec2 vUv;

float causticLayer(vec2 p, float t) {
  vec2 q = p;
  float acc = 0.0;
  for (int i = 0; i < 3; i++) {
    q = q * 1.75 + vec2(sin(t * (0.6 + float(i) * 0.13)), cos(t * (0.5 + float(i) * 0.11)));
    float v = sin(q.x * 2.1 + t) + sin(q.y * 2.4 - t * 0.9) + sin((q.x + q.y) * 1.6 + t * 0.7);
    acc += 1.0 - smoothstep(0.0, 0.22, abs(v));   // 取靠近 0 的位置 → 细亮线
  }
  return acc / 3.0;
}

void main() {
  vec2 p = (vUv - 0.5) * 2.0;
  float mask = smoothstep(1.0, 0.30, length(p));  // 中心亮、边缘淡出
  float c = pow(causticLayer(p * 4.2, uTime), 2.6);
  gl_FragColor = vec4(uColor * c * mask * uIntensity, 1.0);
}
`;

/* ---------- 光柱：从水面斜射下来的体积光 ---------- */
const shaftVS = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const shaftFS = /* glsl */ `
uniform float uTime;
uniform vec3 uColor;
uniform float uOpacity;
varying vec2 vUv;
void main() {
  float edge = smoothstep(0.0, 0.46, vUv.x) * smoothstep(1.0, 0.54, vUv.x); // 横向柔边
  // 顶部最亮、向下衰减，且两端都柔化，避免出现"硬边灰板"
  float vert = smoothstep(0.04, 0.82, vUv.y) * (1.0 - smoothstep(0.90, 1.0, vUv.y));
  float bands = 0.75 + 0.25 * sin(vUv.y * 16.0 - uTime * 1.6 + vUv.x * 3.0); // 水面波纹的流动条带
  float a = edge * vert * bands * uOpacity;
  gl_FragColor = vec4(uColor * a, a);
}
`;

/* ---------- 海雪微粒：缓慢下沉的悬浮颗粒 ---------- */
const snowVS = /* glsl */ `
attribute float aSeed;
uniform float uTime;
uniform float uPixelRatio;
uniform float uSize;
varying float vFade;
void main() {
  vec3 p = position;
  p.y = mod(p.y - uTime * (0.10 + aSeed * 0.10) + 9.0, 18.0) - 9.0;
  p.x += sin(uTime * 0.35 + aSeed * 6.28) * 0.6;
  p.z += cos(uTime * 0.28 + aSeed * 3.14) * 0.6;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = uSize * (0.4 + aSeed * 0.8) * uPixelRatio * (12.0 / -mv.z);
  vFade = (0.25 + aSeed * 0.5)
        * smoothstep(-9.0, -6.0, p.y)
        * (1.0 - smoothstep(6.0, 9.0, p.y));
}
`;
const snowFS = /* glsl */ `
uniform vec3 uColor;
varying float vFade;
void main() {
  float m = smoothstep(0.5, 0.0, length(gl_PointCoord - 0.5));
  gl_FragColor = vec4(uColor * m * vFade, m * vFade);
}
`;

export function initVizUnderwater(): void {  disposeVizUnderwater();
  group = new THREE.Group();
  const theme = currentTheme();
  const qa = currentVizQualityAdapt();

  // 光柱 caustics（用户反馈中间平面突兀，已移除）

  // 2. 鱼群（InstancedBufferGeometry）
  const baseFishGeo = buildFishGeometry();
  fishGeo = new THREE.InstancedBufferGeometry();
  fishGeo.index = baseFishGeo.index;
  fishGeo.setAttribute('position', baseFishGeo.attributes.position);
  fishGeo.setAttribute('normal', baseFishGeo.attributes.normal);

  activeFishCount = Math.max(8, Math.floor(MAX_FISH * 0.4 * qa.particlesMul * VIZ_UW_PARAMS.fishCount));
  const aPhase = new Float32Array(MAX_FISH);
  const aSize = new Float32Array(MAX_FISH);
  const aOffset = new Float32Array(MAX_FISH);
  const aRadius = new Float32Array(MAX_FISH);
  const aYBase = new Float32Array(MAX_FISH);
  const aSpeed = new Float32Array(MAX_FISH);
  for (let i = 0; i < MAX_FISH; i++) {
    aPhase[i] = Math.random() * Math.PI * 2;
    aSize[i] = 1.2 + Math.random() * 1.0; // 鱼尺寸（身长约 1.6*aSize）
    aOffset[i] = Math.random() * Math.PI * 2;
    aRadius[i] = 4 + Math.random() * 10;
    aYBase[i] = -3 + Math.random() * 8;
    aSpeed[i] = (0.5 + Math.random() * 1.0) * (Math.random() < 0.5 ? 1 : -1);
  }
  fishGeo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(aPhase, 1));
  fishGeo.setAttribute('aSize', new THREE.InstancedBufferAttribute(aSize, 1));
  fishGeo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(aOffset, 1));
  fishGeo.setAttribute('aRadius', new THREE.InstancedBufferAttribute(aRadius, 1));
  fishGeo.setAttribute('aYBase', new THREE.InstancedBufferAttribute(aYBase, 1));
  fishGeo.setAttribute('aSpeed', new THREE.InstancedBufferAttribute(aSpeed, 1));
  fishGeo.instanceCount = activeFishCount;
  fishGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 50);

  fishMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uGlow: { value: VIZ_UW_PARAMS.glow },
      uColorA: { value: theme.uWarmCore.clone().multiplyScalar(2.0) },
      uColorB: { value: theme.uWarmEdge.clone().multiplyScalar(1.5) },
    },
    vertexShader: fishVS,
    fragmentShader: fishFS,
    side: THREE.DoubleSide,
  });
  fishMesh = new THREE.Mesh(fishGeo, fishMat);
  fishMesh.frustumCulled = false;
  group.add(fishMesh);

  // 3. 海底
  const floorMat = new THREE.MeshBasicMaterial({ color: 0x051018, transparent: true, opacity: 0.9 });
  const floor = new THREE.Mesh(new THREE.CircleGeometry(22, 48), floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -8.1;
  group.add(floor);
  for (let i = 0; i < 5; i++) {
    const ang = (i / 5) * Math.PI * 2;
    const r = 8 + Math.random() * 6;
    const rock = new THREE.Mesh(
      new THREE.SphereGeometry(1 + Math.random() * 1.5, 8, 6),
      new THREE.MeshBasicMaterial({ color: 0x0a1822 }),
    );
    rock.position.set(Math.cos(ang) * r, -7.5, Math.sin(ang) * r);
    rock.scale.set(1.5, 0.8, 1.5);
    group.add(rock);
  }

  // 3.5 焦散光斑（海床上流动的光网）
  causticMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uColor: { value: new THREE.Color(0.35, 0.8, 1.0) },
      uIntensity: { value: 0.45 },
    },
    vertexShader: causticVS,
    fragmentShader: causticFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const causticPlane = new THREE.Mesh(new THREE.CircleGeometry(22, 64), causticMat);
  causticPlane.rotation.x = -Math.PI / 2;
  causticPlane.position.y = -8.02;
  causticPlane.renderOrder = 1;
  group.add(causticPlane);

  // 3.6 光柱（每根用交叉双面片，从任意角度看都有体积感）
  rayMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uColor: { value: new THREE.Color(0.25, 0.62, 0.95) },
      uOpacity: { value: 0.09 },
    },
    vertexShader: shaftVS,
    fragmentShader: shaftFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  rayGroup = new THREE.Group();
  const shaftCount = 7;
  for (let i = 0; i < shaftCount; i++) {
    const ang = (i / shaftCount) * Math.PI * 2 + 0.4;
    const r = 5 + (i % 3) * 3.2;
    const h = 13 + (i % 2) * 3;
    const w = 2.2 + (i % 3) * 0.9;
    for (let k = 0; k < 2; k++) {
      const shaft = new THREE.Mesh(new THREE.PlaneGeometry(w, h), rayMat);
      shaft.position.set(Math.cos(ang) * r, 8 - h / 2, Math.sin(ang) * r);
      shaft.rotation.y = ang + Math.PI / 2 + k * Math.PI / 2;
      shaft.rotation.z = 0.12;
      rayGroup.add(shaft);
    }
  }
  group.add(rayGroup);

  // 3.7 海雪微粒
  for (let i = 0; i < MAX_SNOW; i++) {
    snowPos[i * 3] = (Math.random() - 0.5) * 36;
    snowPos[i * 3 + 1] = (Math.random() - 0.5) * 18;
    snowPos[i * 3 + 2] = (Math.random() - 0.5) * 36;
    snowSeed[i] = Math.random();
  }
  snowGeo = new THREE.BufferGeometry();
  snowGeo.setAttribute('position', new THREE.BufferAttribute(snowPos, 3));
  snowGeo.setAttribute('aSeed', new THREE.BufferAttribute(snowSeed, 1));
  snowMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uPixelRatio: { value: Math.min(window.devicePixelRatio, 2) },
      uSize: { value: 2.6 },
      uColor: { value: new THREE.Color(0.55, 0.9, 1.0) },
    },
    vertexShader: snowVS,
    fragmentShader: snowFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  snowPoints = new THREE.Points(snowGeo, snowMat);
  snowPoints.frustumCulled = false;
  snowGeo.setDrawRange(0, Math.floor(MAX_SNOW * qa.particlesMul));
  group.add(snowPoints);

  // 4. 气泡粒子
  bubbleGeo = new THREE.BufferGeometry();
  bubbleGeo.setAttribute('position', new THREE.BufferAttribute(bPos, 3));
  bubbleGeo.setAttribute('aSize', new THREE.BufferAttribute(bSize, 1));
  bubbleGeo.setAttribute('aAlpha', new THREE.BufferAttribute(bAlpha, 1));
  bubbleMat = new THREE.ShaderMaterial({
    uniforms: {
      uPixelRatio: { value: Math.min(window.devicePixelRatio, 2) },
      uColor: { value: new THREE.Color(0.8, 0.95, 1.0) },
    },
    vertexShader: bubbleVS,
    fragmentShader: bubbleFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
  });
  bubblePoints = new THREE.Points(bubbleGeo, bubbleMat);
  bubblePoints.frustumCulled = false;
  group.add(bubblePoints);

  const totalBubbles = Math.floor(MAX_BUBBLES * qa.particlesMul * VIZ_UW_PARAMS.bubbleCount);
  bubbleGeo.setDrawRange(0, totalBubbles);

  // 5. 冒泡点（至少 10 处）
  emitters = [];
  const emCount = Math.max(10, Math.floor(14 * VIZ_UW_PARAMS.bubbleCount));
  for (let i = 0; i < emCount; i++) {
    const ang = Math.random() * Math.PI * 2;
    const r = 2 + Math.random() * 14;
    emitters.push({ x: Math.cos(ang) * r, z: Math.sin(ang) * r });
  }

  group.position.set(0, 0, 0);
  scene.add(group);

  // 预填充气泡：让画面立即有气泡，分散在不同高度
  const preFill = Math.min(totalBubbles, Math.floor(totalBubbles * 0.5));
  for (let i = 0; i < preFill && emitters.length > 0; i++) {
    const em = emitters[Math.floor(Math.random() * emitters.length)];
    spawnBubble(em.x, em.z, Math.random() < 0.2, 1.0);
    // 随机分布到不同高度（不是全在底部）
    bPos[nextBubble === 0 ? MAX_BUBBLES - 1 : nextBubble - 1] = em.x + (Math.random() - 0.5) * 0.4;
    const idx = nextBubble === 0 ? MAX_BUBBLES - 1 : nextBubble - 1;
    bPos[idx * 3 + 1] = -8 + Math.random() * 15;
    bPos[idx * 3 + 2] = em.z + (Math.random() - 0.5) * 0.4;
  }
}

export function updateVizUnderwater(
  now: number,
  _dt: number,
  data: { subBass: number; bass: number; mid: number; highMid: number; brilliance: number }
): void {
  if (!group) return;
  const t = now * 0.001;
  const dts = Math.min(_dt, 60) / 1000;
  const bass = data.subBass + data.bass;
  const treble = data.brilliance;

  if (fishMat) {
    fishMat.uniforms.uTime.value = t * VIZ_UW_PARAMS.speed;
  }

  // 水下氛围：光柱随音乐变亮并缓慢摆动，焦散随音乐增强，微粒缓慢下沉
  if (rayMat) {
    rayMat.uniforms.uTime.value = t;
    rayMat.uniforms.uOpacity.value = 0.06 + bass * 0.16 + treble * 0.05;
  }
  if (rayGroup) rayGroup.rotation.y = t * 0.02;
  if (causticMat) {
    causticMat.uniforms.uTime.value = t * 0.55;
    causticMat.uniforms.uIntensity.value = 0.25 + bass * 0.55 + treble * 0.30;
  }
  if (snowMat) snowMat.uniforms.uTime.value = t;

  // 低音鼓点 → 大气泡（节流，一个一个冒），低音越强冒得越多
  const isKick = bass - prevBass > 0.08 && bass > 0.25;
  bigEmitCooldown -= dts;
  if (isKick && bigEmitCooldown <= 0 && emitters.length > 0) {
    // 低音越强，一次冒出的大气泡越多
    const burst = 1 + Math.floor(bass * 3);
    for (let k = 0; k < burst && emitters.length > 0; k++) {
      const em = emitters[Math.floor(Math.random() * emitters.length)];
      spawnBubble(em.x, em.z, true, 0.5 + bass * 0.8);
    }
    bigEmitCooldown = Math.max(0.1, 0.35 - bass * 0.2); // 低音越强冷却越短
  }
  prevBass = bass;

  // 高频 → 小气泡串，高频越强冒得越多越快
  const smallRate = (5 + treble * 60) * VIZ_UW_PARAMS.bubbleCount;
  let toEmit = smallRate * dts;
  while (toEmit > 0) {
    if (Math.random() < toEmit && emitters.length > 0) {
      const em = emitters[Math.floor(Math.random() * emitters.length)];
      spawnBubble(em.x, em.z, false, 1.0);
    }
    toEmit -= 1;
  }
  // 静默时也保持少量气泡（避免完全死寂）
  if (treble < 0.05 && bass < 0.05 && Math.random() < 1.5 * dts && emitters.length > 0) {
    const em = emitters[Math.floor(Math.random() * emitters.length)];
    spawnBubble(em.x, em.z, false, 1.0);
  }

  // 更新气泡：上升速度跟随音乐（低音+高频共同加速）
  const WATER_TOP = 8;
  const speedBoost = 1.0 + bass * 1.5 + treble * 1.2; // 音乐越激烈气泡升得越快
  const total = bubbleGeo ? bubbleGeo.drawRange.count : MAX_BUBBLES;
  for (let i = 0; i < total; i++) {
    if (bLife[i] <= 0) {
      bAlpha[i] = 0;
      continue;
    }
    bLife[i] -= dts;
    bPos[i * 3] += bVel[i * 3] * dts + Math.sin(t * 2.0 + i) * 0.15 * dts;
    bPos[i * 3 + 1] += bVel[i * 3 + 1] * speedBoost * dts; // 上升速度跟音乐
    bPos[i * 3 + 2] += bVel[i * 3 + 2] * dts + Math.cos(t * 1.7 + i) * 0.15 * dts;
    if (bSize[i] > 3.0) bSize[i] += dts * 0.3 * speedBoost; // 大气泡上升膨胀
    const fadeIn = Math.min(1, (bMaxLife[i] - bLife[i]) * 3);
    const fadeOut = Math.min(1, (WATER_TOP - bPos[i * 3 + 1]) * 0.5);
    bAlpha[i] = fadeIn * Math.max(0, fadeOut) * (bSize[i] > 3.0 ? 0.9 : 0.7);
    // 到顶后循环重生（从随机冒泡点重新冒出），不是一次性消失
    if (bPos[i * 3 + 1] > WATER_TOP || bLife[i] <= 0) {
      if (emitters.length > 0) {
        const em = emitters[Math.floor(Math.random() * emitters.length)];
        const isBig = bSize[i] > 3.0;
        bPos[i * 3] = em.x + (Math.random() - 0.5) * 0.4;
        bPos[i * 3 + 1] = -8 + Math.random() * 0.5;
        bPos[i * 3 + 2] = em.z + (Math.random() - 0.5) * 0.4;
        bLife[i] = bMaxLife[i];
        bAlpha[i] = 0.0;
        if (isBig) {
          bSize[i] = 4.0 + Math.random() * 2.0;
        } else {
          bSize[i] = 1.0 + Math.random() * 0.7;
        }
      } else {
        bLife[i] = 0;
        bAlpha[i] = 0;
      }
    }
  }
  if (bubbleGeo) {
    bubbleGeo.attributes.position.needsUpdate = true;
    bubbleGeo.attributes.aSize.needsUpdate = true;
    bubbleGeo.attributes.aAlpha.needsUpdate = true;
  }
}

export function setUnderwaterParam(key: keyof UnderwaterParams, value: number): void {
  VIZ_UW_PARAMS[key] = value;
  if (key === 'glow') {
    if (fishMat) fishMat.uniforms.uGlow.value = value;
  } else if (key === 'fishCount') {
    // 动态调整实例数（不 reload，避免死循环）
    const qa = currentVizQualityAdapt();
    activeFishCount = Math.max(10, Math.floor(MAX_FISH * qa.particlesMul * value));
    if (fishGeo) fishGeo.instanceCount = activeFishCount;
  } else if (key === 'bubbleCount') {
    const qa = currentVizQualityAdapt();
    const total = Math.floor(MAX_BUBBLES * qa.particlesMul * value);
    if (bubbleGeo) bubbleGeo.setDrawRange(0, total);
    // 重建冒泡点
    emitters = [];
    const emCount = Math.max(10, Math.floor(14 * value));
    for (let i = 0; i < emCount; i++) {
      const ang = Math.random() * Math.PI * 2;
      const r = 2 + Math.random() * 14;
      emitters.push({ x: Math.cos(ang) * r, z: Math.sin(ang) * r });
    }
  }
}

export function applyThemeToVizUnderwater(): void {
  const theme = currentTheme();
  if (fishMat) {
    fishMat.uniforms.uColorA.value.copy(theme.uWarmCore).multiplyScalar(2.0);
    fishMat.uniforms.uColorB.value.copy(theme.uWarmEdge).multiplyScalar(1.5);
  }
  if (causticMat) {
    causticMat.uniforms.uColor.value.copy(theme.uCoolCore).lerp(new THREE.Color(0.5, 0.95, 1.0), 0.6);
  }
  if (rayMat) {
    rayMat.uniforms.uColor.value.copy(theme.uCoolCore).lerp(new THREE.Color(0.30, 0.75, 1.0), 0.4);
  }
  if (snowMat) {
    snowMat.uniforms.uColor.value.copy(theme.uCoolEdge).lerp(new THREE.Color(0.7, 0.95, 1.0), 0.5);
  }
}

export function disposeVizUnderwater(): void {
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
    fishMat = null;
    fishMesh = null;
    fishGeo = null;
    causticMat = null;
    rayMat = null;
    rayGroup = null;
    snowMat = null;
    snowGeo = null;
    snowPoints = null;
    bubbleMat = null;
    bubblePoints = null;
    bubbleGeo = null;
  }
  emitters = [];
  bPos.fill(0); bVel.fill(0); bSize.fill(0); bLife.fill(0); bMaxLife.fill(0); bAlpha.fill(0);
  nextBubble = 0;
  prevBass = 0;
  bigEmitCooldown = 0;
}

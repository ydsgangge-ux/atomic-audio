/**
 * vizUnderwater.ts — 海底场景可视化
 *
 * 视觉：
 * - 暗蓝水下环境 + 上方光柱 caustics
 * - 鱼群：纺锤身体 + 三角尾鳍（InstancedMesh），沿圆周游动 + 摆尾
 * - 海底礁石轮廓
 * - 气泡：低音鼓点→大气泡(一个一个冒)，高频→小气泡串(一串串冒)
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

/* ───────── 光柱 caustics ───────── */
let causticsMat: THREE.ShaderMaterial | null = null;
const causticsVS = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const causticsFS = `
uniform float uTime;
uniform float uMid;
uniform vec3 uColor;
varying vec2 vUv;
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p){
  vec2 i = floor(p); vec2 f = fract(p);
  f = f*f*(3.0-2.0*f);
  return mix(mix(hash(i), hash(i+vec2(1,0)), f.x),
             mix(hash(i+vec2(0,1)), hash(i+vec2(1,1)), f.x), f.y);
}
void main(){
  float v = vUv.y;
  vec2 uv = vUv * 3.0;
  float n = noise(uv + uTime * 0.3) * 0.6 + noise(uv * 2.0 - uTime * 0.2) * 0.4;
  float ray = smoothstep(0.0, 0.4, v) * smoothstep(1.0, 0.5, v);
  vec3 col = uColor * n * ray * (0.6 + uMid * 0.6);
  float alpha = ray * (0.15 + n * 0.2);
  gl_FragColor = vec4(col, alpha);
}
`;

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
  // 摆尾（沿鱼身长度的 y 方向扭动）
  pos.x += sin(uTime * 6.0 + aPhase + position.y * 2.0) * 0.2 * smoothstep(0.0, -0.6, position.y);
  // 朝向运动方向
  float facing = -ang + 1.5708;
  float s = sin(facing); float c = cos(facing);
  vec3 rotated = vec3(pos.x * c - pos.z * s, pos.y, pos.x * s + pos.z * c);
  vec3 worldPos = vec3(cx, cy, cz) + rotated;
  vec4 mv = modelViewMatrix * vec4(worldPos, 1.0);
  vNormal = normalize(normalMatrix * normal);
  vViewDir = normalize(-mv.xyz);
  vHead = position.y; // 鱼头 +y，鱼尾 -y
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
  // 菲涅尔边缘光
  float fres = 1.0 - abs(dot(vNormal, vViewDir));
  col += uColorA * pow(fres, 2.0) * 0.5;
  col *= uGlow * 1.3;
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
    bSize[i] = 2.0 + Math.random() * 1.5 * intensity; // 增大气泡尺寸
    bMaxLife[i] = 6.0 + Math.random() * 2.0;
  } else {
    bVel[i * 3] = (Math.random() - 0.5) * 0.5;
    bVel[i * 3 + 1] = 2.0 + Math.random() * 1.5;
    bVel[i * 3 + 2] = (Math.random() - 0.5) * 0.5;
    bSize[i] = 0.5 + Math.random() * 0.4; // 小气泡也增大
    bMaxLife[i] = 3.0 + Math.random() * 1.5;
  }
  bLife[i] = bMaxLife[i];
  bAlpha[i] = 0.0;
}

/** 构建鱼形几何体（纺锤身体 + 三角尾鳍），沿 y 轴朝向，头 +y */
function buildFishGeometry(): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  // 鱼身：流线型，用多段截面（沿 y 从头到尾）
  const segments = 8;
  const radialSeg = 8;
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  // 鱼身轮廓函数（y 从 0.6 头到 -0.6 尾根，半径随 y 变化）
  const bodyRadius = (y: number): number => {
    // 头部圆钝，中间最宽，尾部收窄
    const t = (0.6 - y) / 1.2; // 0=头, 1=尾根
    return Math.sin(t * Math.PI) * 0.25 * (1.0 - t * 0.3);
  };

  for (let i = 0; i <= segments; i++) {
    const y = 0.6 - (i / segments) * 1.2;
    const r = bodyRadius(y);
    for (let j = 0; j <= radialSeg; j++) {
      const ang = (j / radialSeg) * Math.PI * 2;
      const px = Math.cos(ang) * r;
      const pz = Math.sin(ang) * r * 0.4; // 扁平（侧面宽，正面窄）
      positions.push(px, y, pz);
      normals.push(Math.cos(ang), 0, Math.sin(ang));
    }
  }
  // 身体索引
  for (let i = 0; i < segments; i++) {
    for (let j = 0; j < radialSeg; j++) {
      const a = i * (radialSeg + 1) + j;
      const b = a + 1;
      const c = a + (radialSeg + 1);
      const d = c + 1;
      indices.push(a, b, d, a, d, c);
    }
  }

  // 尾鳍：三角形（在 y = -0.6 到 -1.0）
  const tailStart = positions.length / 3;
  // 尾根中心点
  positions.push(0, -0.6, 0);
  normals.push(0, -1, 0);
  // 尾鳍四个角（上下左右展开成扇形）
  positions.push(0.4, -1.0, 0);   // 右
  normals.push(0, -1, 0);
  positions.push(0, -0.95, 0.15); // 上右
  normals.push(0, -1, 0);
  positions.push(0, -0.95, -0.15);// 下右
  normals.push(0, -1, 0);
  positions.push(-0.4, -1.0, 0);  // 左
  normals.push(0, -1, 0);
  positions.push(0, -0.95, 0.15); // 上左
  normals.push(0, -1, 0);
  positions.push(0, -0.95, -0.15);// 下左
  normals.push(0, -1, 0);
  // 右半尾鳍
  indices.push(tailStart, tailStart + 1, tailStart + 2);
  indices.push(tailStart, tailStart + 2, tailStart + 3);
  indices.push(tailStart, tailStart + 3, tailStart + 1);
  // 左半尾鳍
  indices.push(tailStart, tailStart + 5, tailStart + 4);
  indices.push(tailStart, tailStart + 6, tailStart + 5);
  indices.push(tailStart, tailStart + 4, tailStart + 6);

  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

export function initVizUnderwater(): void {
  disposeVizUnderwater();
  group = new THREE.Group();
  const theme = currentTheme();
  const qa = currentVizQualityAdapt();

  // 1. 光柱
  causticsMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uMid: { value: 0 },
      uColor: { value: theme.uCoolCore.clone().multiplyScalar(2.0) },
    },
    vertexShader: causticsVS,
    fragmentShader: causticsFS,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
  });
  const caustics = new THREE.Mesh(new THREE.PlaneGeometry(50, 20), causticsMat);
  caustics.position.set(0, 5, -5);
  group.add(caustics);

  // 2. 鱼群（InstancedBufferGeometry）
  const baseFishGeo = buildFishGeometry();
  fishGeo = new THREE.InstancedBufferGeometry();
  fishGeo.index = baseFishGeo.index;
  fishGeo.setAttribute('position', baseFishGeo.attributes.position);
  fishGeo.setAttribute('normal', baseFishGeo.attributes.normal);

  activeFishCount = Math.max(10, Math.floor(MAX_FISH * qa.particlesMul * VIZ_UW_PARAMS.fishCount));
  const aPhase = new Float32Array(MAX_FISH);
  const aSize = new Float32Array(MAX_FISH);
  const aOffset = new Float32Array(MAX_FISH);
  const aRadius = new Float32Array(MAX_FISH);
  const aYBase = new Float32Array(MAX_FISH);
  const aSpeed = new Float32Array(MAX_FISH);
  for (let i = 0; i < MAX_FISH; i++) {
    aPhase[i] = Math.random() * Math.PI * 2;
    aSize[i] = 0.8 + Math.random() * 1.0; // 增大鱼尺寸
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

  // 5. 冒泡点
  emitters = [];
  const emCount = Math.max(4, Math.floor(8 * VIZ_UW_PARAMS.bubbleCount));
  for (let i = 0; i < emCount; i++) {
    const ang = Math.random() * Math.PI * 2;
    const r = 2 + Math.random() * 14;
    emitters.push({ x: Math.cos(ang) * r, z: Math.sin(ang) * r });
  }

  group.position.set(0, 0, 0);
  scene.add(group);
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

  if (causticsMat) {
    causticsMat.uniforms.uTime.value = t;
    causticsMat.uniforms.uMid.value = data.mid + data.highMid;
  }
  if (fishMat) {
    fishMat.uniforms.uTime.value = t * VIZ_UW_PARAMS.speed;
  }

  // 低音鼓点 → 大气泡（节流，一个一个冒）
  const isKick = bass - prevBass > 0.12 && bass > 0.3;
  bigEmitCooldown -= dts;
  if (isKick && bigEmitCooldown <= 0 && emitters.length > 0) {
    const em = emitters[Math.floor(Math.random() * emitters.length)];
    spawnBubble(em.x, em.z, true, 0.5 + bass * 0.8);
    bigEmitCooldown = 0.25;
  }
  prevBass = bass;

  // 高频 → 小气泡串
  const smallRate = treble * 30 * VIZ_UW_PARAMS.bubbleCount;
  let toEmit = smallRate * dts;
  while (toEmit > 0) {
    if (Math.random() < toEmit && emitters.length > 0) {
      const em = emitters[Math.floor(Math.random() * emitters.length)];
      spawnBubble(em.x, em.z, false, 1.0);
    }
    toEmit -= 1;
  }
  if (treble < 0.1 && Math.random() < 0.5 * dts && emitters.length > 0) {
    const em = emitters[Math.floor(Math.random() * emitters.length)];
    spawnBubble(em.x, em.z, false, 1.0);
  }

  // 更新气泡
  const WATER_TOP = 8;
  const total = bubbleGeo ? bubbleGeo.drawRange.count : MAX_BUBBLES;
  for (let i = 0; i < total; i++) {
    if (bLife[i] <= 0) {
      bAlpha[i] = 0;
      continue;
    }
    bLife[i] -= dts;
    bPos[i * 3] += bVel[i * 3] * dts + Math.sin(t * 2.0 + i) * 0.15 * dts;
    bPos[i * 3 + 1] += bVel[i * 3 + 1] * dts;
    bPos[i * 3 + 2] += bVel[i * 3 + 2] * dts + Math.cos(t * 1.7 + i) * 0.15 * dts;
    if (bSize[i] > 1.5) bSize[i] += dts * 0.2; // 大气泡上升膨胀
    const fadeIn = Math.min(1, (bMaxLife[i] - bLife[i]) * 3);
    const fadeOut = Math.min(1, (WATER_TOP - bPos[i * 3 + 1]) * 0.5);
    bAlpha[i] = fadeIn * Math.max(0, fadeOut) * (bSize[i] > 1.5 ? 0.9 : 0.7);
    if (bPos[i * 3 + 1] > WATER_TOP || bLife[i] <= 0) {
      bLife[i] = 0;
      bAlpha[i] = 0;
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
    const emCount = Math.max(4, Math.floor(8 * value));
    for (let i = 0; i < emCount; i++) {
      const ang = Math.random() * Math.PI * 2;
      const r = 2 + Math.random() * 14;
      emitters.push({ x: Math.cos(ang) * r, z: Math.sin(ang) * r });
    }
  }
}

export function applyThemeToVizUnderwater(): void {
  const theme = currentTheme();
  if (causticsMat) causticsMat.uniforms.uColor.value.copy(theme.uCoolCore).multiplyScalar(2.0);
  if (fishMat) {
    fishMat.uniforms.uColorA.value.copy(theme.uWarmCore).multiplyScalar(2.0);
    fishMat.uniforms.uColorB.value.copy(theme.uWarmEdge).multiplyScalar(1.5);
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
    causticsMat = null;
    fishMat = null;
    fishMesh = null;
    fishGeo = null;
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

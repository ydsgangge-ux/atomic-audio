/**
 * vizUnderwater.ts — 海底场景可视化
 *
 * 视觉元素：
 * - 暗蓝水下环境 + 上方光柱（caustics）
 * - 鱼群：多条鱼沿弯曲路径游动，颜色取主题暖色
 * - 海底礁石轮廓（暗影）
 * - 水泡：多个冒泡点
 *   - 低音鼓点 → 大气泡，一个一个缓慢上升
 *   - 高频 → 小气泡，一串一串快速上升
 *
 * 调参：glow 亮度 / fishCount 鱼数量 / bubbleCount 气泡数量 / speed 鱼游速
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

/* ───────── 光柱 shader ───────── */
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
  // 自上而下渐弱的光柱
  float v = vUv.y;
  vec2 uv = vUv * 3.0;
  float n = noise(uv + uTime * 0.3) * 0.6 + noise(uv * 2.0 - uTime * 0.2) * 0.4;
  float ray = smoothstep(0.0, 0.4, v) * smoothstep(1.0, 0.5, v);
  vec3 col = uColor * n * ray * (0.6 + uMid * 0.6);
  float alpha = ray * (0.15 + n * 0.2);
  gl_FragColor = vec4(col, alpha);
}
`;

/* ───────── 鱼shader（菱形扁平体，自带头部高光）───────── */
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
varying float vPhase;
void main() {
  // 鱼绕中心圆周游动 + 上下摆动
  float ang = aOffset + uTime * aSpeed * 0.3;
  float cx = cos(ang) * aRadius;
  float cz = sin(ang) * aRadius;
  float cy = aYBase + sin(uTime * 0.8 + aPhase) * 1.5;
  // 局部位置（菱形鱼形：position.xy 已是菱形）
  vec3 pos = position * aSize;
  // 摆尾
  pos.x += sin(uTime * 6.0 + aPhase) * 0.15 * position.y;
  // 朝向运动方向（绕 y 轴转 -ang - PI/2）
  float facing = -ang + 1.5708;
  float s = sin(facing); float c = cos(facing);
  vec3 rotated = vec3(pos.x * c - pos.z * s, pos.y, pos.x * s + pos.z * c);
  vec3 worldPos = vec3(cx, cy, cz) + rotated;
  vec4 mv = modelViewMatrix * vec4(worldPos, 1.0);
  vNormal = normalize(normalMatrix * normal);
  vViewDir = normalize(-mv.xyz);
  vPhase = aPhase;
  gl_Position = projectionMatrix * mv;
}
`;
const fishFS = `
uniform vec3 uColorA;
uniform vec3 uColorB;
uniform float uGlow;
varying vec3 vNormal;
varying vec3 vViewDir;
varying float vPhase;
void main(){
  // 鱼身渐变：头部亮，尾部暗
  float headLight = smoothstep(-0.5, 0.5, vNormal.z);
  vec3 col = mix(uColorB, uColorA, headLight);
  // 条纹
  float stripe = sin(vPhase * 10.0) * 0.5 + 0.5;
  col = mix(col, uColorA * 1.3, stripe * 0.3);
  // 菲涅尔
  float fres = 1.0 - abs(dot(vNormal, vViewDir));
  col += uColorA * pow(fres, 2.0) * 0.4;
  col *= uGlow * 1.2;
  gl_FragColor = vec4(col, 1.0);
}
`;

let fishMat: THREE.ShaderMaterial | null = null;
let fishMesh: THREE.Mesh | null = null;
const MAX_FISH = 60;

/* ───────── 气泡 shader ───────── */
const bubbleVS = `
uniform float uPixelRatio;
attribute float aSize;
attribute float aAlpha;
varying float vAlpha;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aSize * uPixelRatio * (60.0 / -mv.z);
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
  // 气泡：环状高光（边缘亮，中心透明）
  float ring = smoothstep(0.5, 0.38, d) * smoothstep(0.25, 0.38, d);
  float core = smoothstep(0.18, 0.0, d) * 0.3;
  float a = (ring + core) * vAlpha;
  gl_FragColor = vec4(uColor, a);
}
`;

let bubbleMat: THREE.ShaderMaterial | null = null;
let bubblePoints: THREE.Points | null = null;
let bubbleGeo: THREE.BufferGeometry | null = null;

const MAX_BUBBLES = 600;
// 气泡数据（SoA）
const bPos = new Float32Array(MAX_BUBBLES * 3);
const bVel = new Float32Array(MAX_BUBBLES * 3);
const bSize = new Float32Array(MAX_BUBBLES);
const bLife = new Float32Array(MAX_BUBBLES);
const bMaxLife = new Float32Array(MAX_BUBBLES);
const bAlpha = new Float32Array(MAX_BUBBLES);
let nextBubble = 0;

// 冒泡点（海底固定位置）
let emitters: { x: number; z: number }[] = [];
let bigEmitCooldown = 0; // 低音大气泡节流

function spawnBubble(x: number, z: number, big: boolean, intensity: number): void {
  const i = nextBubble;
  nextBubble = (nextBubble + 1) % MAX_BUBBLES;
  bPos[i * 3] = x + (Math.random() - 0.5) * 0.3;
  bPos[i * 3 + 1] = -8 + Math.random() * 0.5;
  bPos[i * 3 + 2] = z + (Math.random() - 0.5) * 0.3;
  if (big) {
    bVel[i * 3] = (Math.random() - 0.5) * 0.3;
    bVel[i * 3 + 1] = 1.0 + Math.random() * 0.5;
    bVel[i * 3 + 2] = (Math.random() - 0.5) * 0.3;
    bSize[i] = 0.8 + Math.random() * 0.6 * intensity;
    bMaxLife[i] = 6.0 + Math.random() * 2.0;
  } else {
    bVel[i * 3] = (Math.random() - 0.5) * 0.5;
    bVel[i * 3 + 1] = 2.0 + Math.random() * 1.5;
    bVel[i * 3 + 2] = (Math.random() - 0.5) * 0.5;
    bSize[i] = 0.15 + Math.random() * 0.2;
    bMaxLife[i] = 3.0 + Math.random() * 1.5;
  }
  bLife[i] = bMaxLife[i];
  bAlpha[i] = 0.0;
}

export function initVizUnderwater(): void {
  disposeVizUnderwater();
  group = new THREE.Group();
  const theme = currentTheme();
  const qa = currentVizQualityAdapt();

  // 1. 暗背景由 scene.background 控制，这里加光柱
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

  // 2. 鱼群（菱形几何体实例化）
  // 菱形：xy 平面，head(+y) tail(-y)
  const fishShape = new THREE.Shape();
  fishShape.moveTo(0, 0.6);     // 头
  fishShape.lineTo(0.25, 0.0);
  fishShape.lineTo(0.1, -0.6);  // 尾根
  fishShape.lineTo(0.0, -0.4);
  fishShape.lineTo(-0.1, -0.6);
  fishShape.lineTo(-0.25, 0.0);
  fishShape.lineTo(0, 0.6);
  const fishGeo = new THREE.ShapeGeometry(fishShape);
  // 让法线朝 +z（用于朝向判断）
  fishGeo.computeVertexNormals();

  const fishCount = Math.max(10, Math.floor(MAX_FISH * qa.particlesMul * VIZ_UW_PARAMS.fishCount));
  const aPhase = new Float32Array(fishCount);
  const aSize = new Float32Array(fishCount);
  const aOffset = new Float32Array(fishCount);
  const aRadius = new Float32Array(fishCount);
  const aYBase = new Float32Array(fishCount);
  const aSpeed = new Float32Array(fishCount);
  for (let i = 0; i < fishCount; i++) {
    aPhase[i] = Math.random() * Math.PI * 2;
    aSize[i] = 0.6 + Math.random() * 0.8;
    aOffset[i] = Math.random() * Math.PI * 2;
    aRadius[i] = 4 + Math.random() * 10;
    aYBase[i] = -3 + Math.random() * 8;
    aSpeed[i] = (0.5 + Math.random() * 1.0) * (Math.random() < 0.5 ? 1 : -1);
  }
  fishGeo.setAttribute('aPhase', new THREE.BufferAttribute(aPhase, 1));
  fishGeo.setAttribute('aSize', new THREE.BufferAttribute(aSize, 1));
  fishGeo.setAttribute('aOffset', new THREE.BufferAttribute(aOffset, 1));
  fishGeo.setAttribute('aRadius', new THREE.BufferAttribute(aRadius, 1));
  fishGeo.setAttribute('aYBase', new THREE.BufferAttribute(aYBase, 1));
  fishGeo.setAttribute('aSpeed', new THREE.BufferAttribute(aSpeed, 1));
  // InstancedMesh 不便配合自定义 attribute 的 aOffset 动画，这里用普通 Mesh + drawRange 即可（所有鱼共享同一几何但 attribute 数组按顶点？）
  // 改用 InstancedBufferGeometry 更合适：
  const instGeo = new THREE.InstancedBufferGeometry();
  instGeo.index = fishGeo.index;
  instGeo.attributes.position = fishGeo.attributes.position;
  instGeo.attributes.normal = fishGeo.attributes.normal;
  instGeo.attributes.uv = fishGeo.attributes.uv;
  instGeo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(aPhase, 1));
  instGeo.setAttribute('aSize', new THREE.InstancedBufferAttribute(aSize, 1));
  instGeo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(aOffset, 1));
  instGeo.setAttribute('aRadius', new THREE.InstancedBufferAttribute(aRadius, 1));
  instGeo.setAttribute('aYBase', new THREE.InstancedBufferAttribute(aYBase, 1));
  instGeo.setAttribute('aSpeed', new THREE.InstancedBufferAttribute(aSpeed, 1));
  instGeo.instanceCount = fishCount;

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
  fishMesh = new THREE.Mesh(instGeo, fishMat);
  group.add(fishMesh);

  // 3. 海底礁石轮廓（暗影圆盘）
  const floorMat = new THREE.MeshBasicMaterial({ color: 0x051018, transparent: true, opacity: 0.9 });
  const floor = new THREE.Mesh(new THREE.CircleGeometry(22, 48), floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -8.1;
  group.add(floor);
  // 几块礁石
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

  // 4. 气泡粒子系统
  bubbleGeo = new THREE.BufferGeometry();
  bubbleGeo.setAttribute('position', new THREE.BufferAttribute(bPos, 3));
  bubbleGeo.setAttribute('aSize', new THREE.BufferAttribute(bSize, 1));
  bubbleGeo.setAttribute('aAlpha', new THREE.BufferAttribute(bAlpha, 1));
  bubbleMat = new THREE.ShaderMaterial({
    uniforms: {
      uPixelRatio: { value: window.devicePixelRatio },
      uColor: { value: new THREE.Color(0.7, 0.9, 1.0) },
    },
    vertexShader: bubbleVS,
    fragmentShader: bubbleFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
  });
  bubblePoints = new THREE.Points(bubbleGeo, bubbleMat);
  group.add(bubblePoints);

  // 5. 冒泡点（海底散布）
  emitters = [];
  const emCount = Math.max(4, Math.floor(8 * VIZ_UW_PARAMS.bubbleCount));
  for (let i = 0; i < emCount; i++) {
    const ang = Math.random() * Math.PI * 2;
    const r = 2 + Math.random() * 14;
    emitters.push({ x: Math.cos(ang) * r, z: Math.sin(ang) * r });
  }

  // 初始气泡数量上限根据画质
  const total = Math.floor(MAX_BUBBLES * qa.particlesMul * VIZ_UW_PARAMS.bubbleCount);
  bubbleGeo.setDrawRange(0, total);

  group.position.set(0, 0, 0);
  scene.add(group);
}

let prevBass = 0;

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

  // ── 低音鼓点 → 大气泡（一个一个，节流）──
  const isKick = bass - prevBass > 0.12 && bass > 0.3;
  bigEmitCooldown -= dts;
  if (isKick && bigEmitCooldown <= 0 && emitters.length > 0) {
    const em = emitters[Math.floor(Math.random() * emitters.length)];
    spawnBubble(em.x, em.z, true, 0.5 + bass * 0.8);
    bigEmitCooldown = 0.25; // 最低 0.25s 一个，保持"一个一个冒"
  }
  prevBass = bass;

  // ── 高频 → 小气泡串（高频越高冒得越快越多）──
  const smallRate = treble * 30 * VIZ_UW_PARAMS.bubbleCount; // 每秒期望个数
  let toEmit = smallRate * dts;
  while (toEmit > 0) {
    if (Math.random() < toEmit && emitters.length > 0) {
      const em = emitters[Math.floor(Math.random() * emitters.length)];
      spawnBubble(em.x, em.z, false, 1.0);
    }
    toEmit -= 1;
  }
  // 空闲时也偶尔冒小气泡，避免完全静止
  if (treble < 0.1 && Math.random() < 0.5 * dts && emitters.length > 0) {
    const em = emitters[Math.floor(Math.random() * emitters.length)];
    spawnBubble(em.x, em.z, false, 1.0);
  }

  // ── 更新气泡位置 ──
  // 水面在 y = 8，到顶消失
  const WATER_TOP = 8;
  const total = bubbleGeo ? bubbleGeo.drawRange.count : MAX_BUBBLES;
  for (let i = 0; i < total; i++) {
    if (bLife[i] <= 0) {
      bAlpha[i] = 0;
      continue;
    }
    bLife[i] -= dts;
    // 上升 + 横向漂移（sin 摆动）
    bPos[i * 3] += bVel[i * 3] * dts + Math.sin(t * 2.0 + i) * 0.15 * dts;
    bPos[i * 3 + 1] += bVel[i * 3 + 1] * dts;
    bPos[i * 3 + 2] += bVel[i * 3 + 2] * dts + Math.cos(t * 1.7 + i) * 0.15 * dts;
    // 大气泡上升时膨胀
    if (bSize[i] > 0.5) bSize[i] += dts * 0.15;
    // 透明度：淡入 + 接近水面淡出
    const fadeIn = Math.min(1, (bMaxLife[i] - bLife[i]) * 3);
    const fadeOut = Math.min(1, (WATER_TOP - bPos[i * 3 + 1]) * 0.5);
    bAlpha[i] = fadeIn * Math.max(0, fadeOut) * (bSize[i] > 0.5 ? 0.85 : 0.6);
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
  } else if (key === 'fishCount' || key === 'bubbleCount') {
    // 改变数量需重建场景
    setTimeout(() => location.reload(), 100);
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
    bubbleMat = null;
    bubblePoints = null;
    bubbleGeo = null;
  }
  emitters = [];
  // 重置气泡数据
  bPos.fill(0); bVel.fill(0); bSize.fill(0); bLife.fill(0); bMaxLife.fill(0); bAlpha.fill(0);
  nextBubble = 0;
  prevBass = 0;
  bigEmitCooldown = 0;
}

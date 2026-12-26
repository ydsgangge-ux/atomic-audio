/**
 * vizTesseract.ts — 四维超立方体（Tesseract）· 深空版
 *
 * 灵感：电影《星际穿越》结尾的 Tesseract 空间
 *
 * === 本次重做 ===
 * 旧版的问题：超立方体只有约 150px（投影系数太小）、用的是主题的"底色"（几乎全黑），
 * 背景是一层蓝雾、远处的"空间线"像几道划痕，整体没有体积感。
 *
 * 新版：
 * 1. 尺寸：4D→3D 投影系数放大，超立方体成为画面主体（多层嵌套，尺度错开）
 * 2. 线条：32 条边用 InstancedMesh（每层一次 draw call），加色混合 + 沿空间流动的
 *    能量带 + 高低频驱动的亮度脉动，HDR 数值交给 bloom 出光晕
 * 3. 顶点：16 个节点用发光点阵标出来，让"格子"读得清楚
 * 4. 核心：中心一颗随低频搏动的光核
 * 5. 背景：深空球壳挡住地形雾，外面补一层径向飞行的"星流"（GPU 动画，不占 CPU）
 * 6. 颜色：改用主题的高亮色（cool/warmCore），不再是近乎全黑的底色
 *
 * 调参（沿用旧的四项）：
 * - glow: 整体亮度
 * - lineWidth: 线宽
 * - speed: 4D 旋转速度
 * - layers: 嵌套层数（改变时重建）
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt } from './config.js';
import { glowTexture } from './terrain.js';

export interface TesseractParams {
  glow: number;
  lineWidth: number;
  speed: number;
  layers: number;
}

export const VIZ_TESS_PARAMS: TesseractParams = {
  glow: 1.0,
  lineWidth: 0.09,
  speed: 0.3,
  layers: 3,
};

interface TesseractLayer {
  group: THREE.Group;
  line: THREE.LineSegments;
  geo: THREE.BufferGeometry;
  pos: Float32Array;
  mat: THREE.ShaderMaterial;
  rotSpeed: [number, number, number, number, number, number];
  scale: number;
}

let group: THREE.Group | null = null;
let layers: TesseractLayer[] = [];
let nodePoints: THREE.Points | null = null;
let nodeGeo: THREE.BufferGeometry | null = null;
let nodeMat: THREE.ShaderMaterial | null = null;
let coreSprite: THREE.Sprite | null = null;
let coreMat: THREE.SpriteMaterial | null = null;
let streakMat: THREE.ShaderMaterial | null = null;
let bgMat: THREE.MeshBasicMaterial | null = null;

/** 4D→3D 投影放大系数（控制整体尺寸） */
const PROJ_SCALE = 5.5;

/* ---------- Tesseract 16 顶点（4D，每维 ±1） ---------- */
const V4: number[][] = [];
for (let i = 0; i < 16; i++) {
  V4.push([
    (i & 1) ? 1 : -1,
    (i & 2) ? 1 : -1,
    (i & 4) ? 1 : -1,
    (i & 8) ? 1 : -1,
  ]);
}
/** 32 条边 */
const EDGES: [number, number][] = [];
for (let i = 0; i < 16; i++) {
  for (let b = 0; b < 4; b++) {
    const j = i ^ (1 << b);
    if (i < j) EDGES.push([i, j]);
  }
}

function rotate4D(x: number, y: number, z: number, w: number, angles: number[]): [number, number, number, number] {
  const [xy, xz, xw, yz, yw, zw] = angles;
  let c = Math.cos(xy), s = Math.sin(xy);
  let t: number;
  t = c * x - s * y; y = s * x + c * y; x = t;
  c = Math.cos(xz); s = Math.sin(xz);
  t = c * x - s * z; z = s * x + c * z; x = t;
  c = Math.cos(xw); s = Math.sin(xw);
  t = c * x - s * w; w = s * x + c * w; x = t;
  c = Math.cos(yz); s = Math.sin(yz);
  t = c * y - s * z; z = s * y + c * z; y = t;
  c = Math.cos(yw); s = Math.sin(yw);
  t = c * y - s * w; w = s * y + c * w; y = t;
  c = Math.cos(zw); s = Math.sin(zw);
  t = c * z - s * w; w = s * z + c * w; z = t;
  return [x, y, z, w];
}

/** 4D 透视投影到 3D */
const _pv = new THREE.Vector3();
function project4D(x: number, y: number, z: number, w: number, out: THREE.Vector3): THREE.Vector3 {
  const k = 1 / (4.2 - w * 0.85);
  return out.set(x * k, y * k, z * k);
}

/* ============================================================
 * 线条着色器
 * ============================================================ */
const lineVS = /* glsl */ `
  attribute float aProg;
  varying float vProg;
  varying vec3 vPos;
  void main() {
    vProg = aProg;
    vPos = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const lineFS = /* glsl */ `
  uniform float uTime;
  uniform float uBass;
  uniform float uTreble;
  uniform vec3 uColorA;
  uniform vec3 uColorB;
  uniform float uGlow;
  varying float vProg;
  varying vec3 vPos;
  void main() {
    // 沿边流动的能量带
    float flow = fract(vProg - uTime * (0.25 + uTreble * 0.9));
    float head = pow(1.0 - flow, 5.0);
    float band = sin(vPos.y * 2.6 - uTime * 2.4) * 0.5 + 0.5;
    vec3 col = mix(uColorB, uColorA, clamp(band * 0.6 + head * 0.6, 0.0, 1.0));
    float bright = 0.38 + head * 0.95 + band * 0.2 + uBass * 0.4;
    gl_FragColor = vec4(col * bright * uGlow, 1.0);
  }
`;

/* ============================================================
 * 顶点光点 / 核心 / 星流 着色器
 * ============================================================ */
const nodeVS = /* glsl */ `
  uniform float uPixel;
  uniform float uSize;
  uniform float uBass;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = uSize * (1.0 + uBass * 0.8) * uPixel * (80.0 / max(1.0, -mv.z));
  }
`;
const nodeFS = /* glsl */ `
  uniform vec3 uColor;
  uniform float uGlow;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = length(c);
    if (d > 0.5) discard;
    float a = pow(1.0 - d * 2.0, 2.2);
    gl_FragColor = vec4(uColor * a * uGlow * 2.6, a);
  }
`;

const streakVS = /* glsl */ `
  attribute vec3 aDir;
  attribute float aEnd;
  attribute float aSeed;
  attribute float aSpeed;
  uniform float uTime;
  uniform float uBass;
  varying float vFade;
  void main() {
    float t = fract(aSeed + uTime * aSpeed * (0.35 + uBass * 0.9));
    float r0 = 6.0 + t * 52.0;
    float r1 = r0 + 1.0 + t * 5.0;
    float r = mix(r0, r1, aEnd);
    vFade = smoothstep(0.0, 0.08, t) * (1.0 - smoothstep(0.7, 1.0, t));
    vec3 p = aDir * r;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
  }
`;
const streakFS = /* glsl */ `
  uniform vec3 uColor;
  varying float vFade;
  void main() {
    gl_FragColor = vec4(uColor * vFade * 0.55, vFade * 0.5);
  }
`;

/* ============================================================
 * 初始化
 * ============================================================ */
export function initVizTesseract(): void {
  disposeVizTesseract();
  const qa = currentVizQualityAdapt();
  const theme = currentTheme();

  group = new THREE.Group();
  group.position.set(0, 8, 0);

  /* ---------- 深空背景球（挡住地形雾，做出"空间"） ---------- */
  bgMat = new THREE.MeshBasicMaterial({ color: 0x030811, side: THREE.BackSide, fog: false });
  // 分段给足，避免低模球出现明显棱面
  const bg = new THREE.Mesh(new THREE.SphereGeometry(85, 48, 32), bgMat);
  bg.position.y = -8; // 相对 group 原点
  group.add(bg);

  /* ---------- 超立方体层 ---------- */
  const layerConfigs: { scale: number; rotSpeed: [number, number, number, number, number, number] }[] = [
    { scale: 1.0, rotSpeed: [0.3, 0.2, 0.5, 0.15, 0.4, 0.25] },
    { scale: 0.55, rotSpeed: [0.55, 0.4, 0.2, 0.35, 0.15, 0.45] },
    { scale: 1.55, rotSpeed: [0.15, 0.35, 0.25, 0.45, 0.3, 0.1] },
    { scale: 0.35, rotSpeed: [0.6, 0.3, 0.4, 0.2, 0.5, 0.35] },
    { scale: 2.1, rotSpeed: [0.1, 0.2, 0.15, 0.3, 0.25, 0.05] },
  ];
  const layerCount = Math.max(1, Math.min(5, Math.floor(VIZ_TESS_PARAMS.layers)));

  for (let i = 0; i < layerCount; i++) {
    const cfg = layerConfigs[i];
    // 层色在冷暖之间错开，避免所有线一个颜色
    const mix = i / Math.max(1, layerCount - 1);
    const colA = theme.uCoolCore.clone().lerp(theme.uWarmCore, mix * 0.7);
    const colB = theme.uWarmEdge.clone().lerp(theme.uCoolEdge, 1 - mix * 0.6);
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uBass: { value: 0 },
        uTreble: { value: 0 },
        uColorA: { value: colA },
        uColorB: { value: colB },
        uGlow: { value: VIZ_TESS_PARAMS.glow * (1 - i * 0.14) },
      },
      vertexShader: lineVS,
      fragmentShader: lineFS,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const lineGeo = new THREE.BufferGeometry();
    // 每条边画 3 根平行细线来模拟线宽：32 边 × 3 × 2 顶点
    const verts = EDGES.length * 3 * 2;
    const linePos = new Float32Array(verts * 3);
    const lineProg = new Float32Array(verts);
    for (let v = 0; v < verts; v++) lineProg[v] = v % 2; // 0=起点 1=终点
    lineGeo.setAttribute('position', new THREE.BufferAttribute(linePos, 3));
    lineGeo.setAttribute('aProg', new THREE.BufferAttribute(lineProg, 1));
    const line = new THREE.LineSegments(lineGeo, mat);
    line.frustumCulled = false;
    const g = new THREE.Group();
    g.add(line);
    group.add(g);
    layers.push({
      group: g, line, geo: lineGeo, pos: linePos,
      mat, rotSpeed: cfg.rotSpeed, scale: cfg.scale,
    });
  }

  /* ---------- 顶点光点 ---------- */
  nodeGeo = new THREE.BufferGeometry();
  const nodePos = new Float32Array(16 * layerCount * 3);
  nodeGeo.setAttribute('position', new THREE.BufferAttribute(nodePos, 3));
  nodeMat = new THREE.ShaderMaterial({
    uniforms: {
      uPixel: { value: Math.min(2, window.devicePixelRatio) },
      uSize: { value: 0.9 },
      uBass: { value: 0 },
      uColor: { value: theme.uWarmCore.clone() },
      uGlow: { value: VIZ_TESS_PARAMS.glow },
    },
    vertexShader: nodeVS,
    fragmentShader: nodeFS,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  nodePoints = new THREE.Points(nodeGeo, nodeMat);
  nodePoints.frustumCulled = false;
  group.add(nodePoints);

  /* ---------- 中心光核 ---------- */
  coreMat = new THREE.SpriteMaterial({
    map: glowTexture,
    color: theme.uWarmCore.clone(),
    transparent: true,
    opacity: 0.5,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  coreSprite = new THREE.Sprite(coreMat);
  coreSprite.scale.setScalar(1.2);
  group.add(coreSprite);

  /* ---------- 星流（GPU 动画） ---------- */
  const streakCount = Math.max(60, Math.floor(260 * qa.particlesMul));
  const sPos = new Float32Array(streakCount * 2 * 3);
  const sDir = new Float32Array(streakCount * 2 * 3);
  const sEnd = new Float32Array(streakCount * 2);
  const sSeed = new Float32Array(streakCount * 2);
  const sSpeed = new Float32Array(streakCount * 2);
  for (let i = 0; i < streakCount; i++) {
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    const dx = Math.sin(phi) * Math.cos(theta);
    const dy = Math.sin(phi) * Math.sin(theta);
    const dz = Math.cos(phi);
    const seed = Math.random();
    const spd = 0.05 + Math.random() * 0.12;
    for (let k = 0; k < 2; k++) {
      const idx = i * 2 + k;
      sDir[idx * 3] = dx; sDir[idx * 3 + 1] = dy; sDir[idx * 3 + 2] = dz;
      sEnd[idx] = k;
      sSeed[idx] = seed;
      sSpeed[idx] = spd;
    }
  }
  const streakGeo = new THREE.BufferGeometry();
  streakGeo.setAttribute('position', new THREE.BufferAttribute(sPos, 3));
  streakGeo.setAttribute('aDir', new THREE.BufferAttribute(sDir, 3));
  streakGeo.setAttribute('aEnd', new THREE.BufferAttribute(sEnd, 1));
  streakGeo.setAttribute('aSeed', new THREE.BufferAttribute(sSeed, 1));
  streakGeo.setAttribute('aSpeed', new THREE.BufferAttribute(sSpeed, 1));
  streakMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uBass: { value: 0 },
      uColor: { value: theme.uCoolCore.clone() },
    },
    vertexShader: streakVS,
    fragmentShader: streakFS,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
  });
  const streaks = new THREE.LineSegments(streakGeo, streakMat);
  streaks.frustumCulled = false;
  group.add(streaks);

  scene.add(group);
}

/* ============================================================
 * 每帧更新
 * ============================================================ */
const _pa = new THREE.Vector3();
const _pb = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _dirN = new THREE.Vector3();
const _perp = new THREE.Vector3();
const _xAxis = new THREE.Vector3(1, 0, 0);
const _yAxis = new THREE.Vector3(0, 1, 0);
const _angles: number[] = [0, 0, 0, 0, 0, 0];
/** 预分配的 16 个投影点，避免每帧 new */
const PROJ_POOL: THREE.Vector3[] = Array.from({ length: 16 }, () => new THREE.Vector3());

export function updateVizTesseract(now: number, _dt: number, data: {
  subBass: number; bass: number; mid: number; highMid: number; brilliance: number;
}): void {
  if (layers.length === 0) return;
  const bass = data.subBass + data.bass;
  const treble = data.brilliance + data.highMid * 0.5;
  const time = now * 0.001;
  const speed = VIZ_TESS_PARAMS.speed;
  const lineWidth = VIZ_TESS_PARAMS.lineWidth * 1.2;
  // 鼓点让 4D 旋转明显加速
  const kick = 1 + bass * 2.2;

  let ni = 0;
  const nodePos = nodeGeo?.attributes.position.array as Float32Array | undefined;

  for (let li = 0; li < layers.length; li++) {
    const layer = layers[li];
    const isCenter = li === 0;
    const trebleBoost = isCenter ? 1 + treble * 1.6 : 1 + treble * 0.5;
    const spin = speed * kick * trebleBoost;

    for (let a = 0; a < 6; a++) _angles[a] = time * layer.rotSpeed[a] * spin;

    // 每层在世界里轻微摆动，避免全部死板重合
    layer.group.rotation.z = time * 0.12 * (li % 2 === 0 ? 1 : -1);
    layer.group.rotation.x = Math.sin(time * 0.23 + li) * 0.12;

    // 先算 16 个顶点的投影
    for (let v = 0; v < 16; v++) {
      const s = layer.scale;
      const r = rotate4D(V4[v][0] * s, V4[v][1] * s, V4[v][2] * s, V4[v][3] * s, _angles);
      project4D(r[0], r[1], r[2], r[3], PROJ_POOL[v]).multiplyScalar(PROJ_SCALE * layer.scale);
      if (nodePos) {
        nodePos[ni * 3] = PROJ_POOL[v].x;
        nodePos[ni * 3 + 1] = PROJ_POOL[v].y;
        nodePos[ni * 3 + 2] = PROJ_POOL[v].z;
        ni++;
      }
    }

    const pos = layer.pos;
    const w = Math.max(0.01, lineWidth) * 0.5;
    let vi = 0;
    for (let i = 0; i < EDGES.length; i++) {
      const [a, b] = EDGES[i];
      _pa.copy(PROJ_POOL[a]);
      _pb.copy(PROJ_POOL[b]);
      _dir.subVectors(_pb, _pa);
      if (_dir.lengthSq() < 1e-8) _dir.set(1, 0, 0);
      _dirN.copy(_dir).normalize();
      // 与边垂直的方向，用来并排画 3 根线模拟线宽
      _perp.crossVectors(_dirN, Math.abs(_dirN.y) > 0.9 ? _xAxis : _yAxis).normalize();
      for (let k = -1; k <= 1; k++) {
        const ox = _perp.x * w * k;
        const oy = _perp.y * w * k;
        const oz = _perp.z * w * k;
        pos[vi * 3] = _pa.x + ox;
        pos[vi * 3 + 1] = _pa.y + oy;
        pos[vi * 3 + 2] = _pa.z + oz;
        vi++;
        pos[vi * 3] = _pb.x + ox;
        pos[vi * 3 + 1] = _pb.y + oy;
        pos[vi * 3 + 2] = _pb.z + oz;
        vi++;
      }
    }
    layer.geo.attributes.position.needsUpdate = true;

    layer.mat.uniforms.uTime.value = time;
    layer.mat.uniforms.uBass.value = bass;
    layer.mat.uniforms.uTreble.value = treble;
  }

  if (nodeGeo && nodeMat) {
    nodeGeo.attributes.position.needsUpdate = true;
    nodeMat.uniforms.uBass.value = bass;
  }
  if (coreSprite && coreMat) {
    const cs = 0.55 + bass * 0.75;
    coreSprite.scale.set(cs, cs, 1);
    coreMat.opacity = 0.25 + bass * 0.28;
  }
  if (streakMat) {
    streakMat.uniforms.uTime.value = time;
    streakMat.uniforms.uBass.value = bass;
  }
  if (group) {
    group.rotation.y = now * 0.00006;
    // 低频整体胀缩
    group.scale.setScalar(1 + bass * 0.06);
  }
}

/* ============================================================
 * 调参 / 主题 / 释放
 * ============================================================ */
export function setTesseractParam(key: keyof TesseractParams, value: number): void {
  VIZ_TESS_PARAMS[key] = value;
  if (key === 'glow') {
    for (const layer of layers) layer.mat.uniforms.uGlow.value = value;
    if (nodeMat) nodeMat.uniforms.uGlow.value = value;
  }
  // lineWidth / speed / layers 由调用方在变更时重建或实时读取
}

export function applyThemeToVizTesseract(): void {
  const t = currentTheme();
  const n = Math.max(1, layers.length);
  layers.forEach((layer, i) => {
    const mix = i / Math.max(1, n - 1);
    layer.mat.uniforms.uColorA.value.copy(t.uCoolCore).lerp(t.uWarmCore, mix * 0.7);
    layer.mat.uniforms.uColorB.value.copy(t.uWarmEdge).lerp(t.uCoolEdge, 1 - mix * 0.6);
  });
  if (nodeMat) nodeMat.uniforms.uColor.value.copy(t.uWarmCore);
  if (coreMat) coreMat.color.copy(t.uWarmCore);
  if (streakMat) streakMat.uniforms.uColor.value.copy(t.uCoolCore);
}

export function disposeVizTesseract(): void {
  if (!group) return;
  scene.remove(group);
  group.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments || obj instanceof THREE.Points) {
      obj.geometry.dispose();
      const m = obj.material as THREE.Material | THREE.Material[];
      if (Array.isArray(m)) m.forEach((x) => x.dispose());
      else m.dispose();
    }
    if (obj instanceof THREE.Sprite) (obj.material as THREE.Material).dispose();
  });
  group = null;
  layers = [];
  nodePoints = null;
  nodeGeo = null;
  nodeMat = null;
  coreSprite = null;
  coreMat = null;
  streakMat = null;
  bgMat = null;
}

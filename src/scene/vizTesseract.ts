/**
 * vizTesseract.ts — 四维超立方体（Tesseract）可视化
 *
 * 灵感：电影《星际穿越》结尾的 Tesseract 空间
 *
 * 实现：
 * - 4D 超立方体（16 顶点）的 4D 旋转 → 3D 投影
 * - 32 条边用 Mesh（细长 Box）渲染，可控制线宽
 * - 嵌套多层 tesseract（不同尺度+不同 4D 旋转速度）
 * - 远方"空间线"用粗 Line 渲染
 *
 * 调参：
 * - glow: 整体亮度
 * - lineWidth: 线宽（0.02~0.3）
 * - speed: 旋转速度（0~2）
 * - layers: 嵌套层数（1~5）
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt } from './config.js';

export interface TesseractParams {
  glow: number;
  lineWidth: number;
  speed: number;
  layers: number;
}

export const VIZ_TESS_PARAMS: TesseractParams = {
  glow: 1.0,
  lineWidth: 0.08,
  speed: 0.3,
  layers: 3,
};

interface TesseractLayer {
  group: THREE.Group;
  edges: THREE.Mesh[];  // 每条边一个 Mesh
  mat: THREE.ShaderMaterial;
  rotSpeed: [number, number, number, number, number, number];
  scale: number;
}

let group: THREE.Group | null = null;
let layers: TesseractLayer[] = [];
let farLines: THREE.LineSegments | null = null;
let farMat: THREE.LineBasicMaterial | null = null;

// Tesseract 16 顶点（4D 坐标，每维 ±1）
const V4 = [
  [-1, -1, -1, -1], [-1, -1, -1, 1], [-1, -1, 1, -1], [-1, -1, 1, 1],
  [-1, 1, -1, -1], [-1, 1, -1, 1], [-1, 1, 1, -1], [-1, 1, 1, 1],
  [1, -1, -1, -1], [1, -1, -1, 1], [1, -1, 1, -1], [1, -1, 1, 1],
  [1, 1, -1, -1], [1, 1, -1, 1], [1, 1, 1, -1], [1, 1, 1, 1],
];

const EDGES: [number, number][] = [];
for (let i = 0; i < 16; i++) {
  for (let b = 0; b < 4; b++) {
    const j = i ^ (1 << b);
    if (i < j) EDGES.push([i, j]);
  }
}

function rotate4D(v: number[], angles: number[]): number[] {
  let [x, y, z, w] = v;
  const [xy, xz, xw, yz, yw, zw] = angles;
  let c: number, s: number;
  c = Math.cos(xy); s = Math.sin(xy); [x, y] = [c * x - s * y, s * x + c * y];
  c = Math.cos(xz); s = Math.sin(xz); [x, z] = [c * x - s * z, s * x + c * z];
  c = Math.cos(xw); s = Math.sin(xw); [x, w] = [c * x - s * w, s * x + c * w];
  c = Math.cos(yz); s = Math.sin(yz); [y, z] = [c * y - s * z, s * y + c * z];
  c = Math.cos(yw); s = Math.sin(yw); [y, w] = [c * y - s * w, s * y + c * w];
  c = Math.cos(zw); s = Math.sin(zw); [z, w] = [c * z - s * w, s * z + c * w];
  return [x, y, z, w];
}

function project4D(v: number[], distance: number = 4): THREE.Vector3 {
  const w = 1 / (distance - v[3]);
  return new THREE.Vector3(v[0] * w, v[1] * w, v[2] * w);
}

const lineVS = `
attribute float aProgress;
varying float vProgress;
void main() {
  vProgress = aProgress;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const lineFS = `
uniform float uTime;
uniform float uBass;
uniform float uTreble;
uniform vec3 uColor1;
uniform vec3 uColor2;
uniform float uGlow;
varying float vProgress;
void main() {
  // 流动光带：沿边的能量流动
  float flow = fract(vProgress - uTime * (0.2 + uTreble * 0.8));
  // 降低 glow 峰值，避免叠加变白
  float glow = pow(1.0 - flow, 6.0) * 0.6;
  vec3 col = mix(uColor2, uColor1, vProgress);
  // 用颜色本身提亮，不加纯白
  col += uColor1 * glow * (0.3 + uBass * 0.5);
  col *= uGlow;
  // 限制最大亮度，防止过曝
  col = min(col, vec3(1.2));
  float alpha = 0.5 + glow * 0.3;
  gl_FragColor = vec4(col, alpha);
}
`;

function createTesseractLayer(scale: number, rotSpeed: [number, number, number, number, number, number], color1: THREE.Color, color2: THREE.Color): TesseractLayer {
  // 每条边一个 Box Mesh，长度动态调整
  // Box 单位长度为 1，沿 X 轴，使用 Mesh + 自定义 shader
  const layerGroup = new THREE.Group();
  const edges: THREE.Mesh[] = [];
  // 用单位 BoxGeometry（1x1x1）作为模板，每条边独立缩放和定位
  const baseGeo = new THREE.BoxGeometry(1, 1, 1);
  const progresses = new Float32Array(24);  // Box 24 个顶点
  for (let i = 0; i < 24; i++) progresses[i] = 0;
  baseGeo.setAttribute('aProgress', new THREE.BufferAttribute(progresses, 1));
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uBass: { value: 0 },
      uTreble: { value: 0 },
      uColor1: { value: color1.clone() },
      uColor2: { value: color2.clone() },
      uGlow: { value: VIZ_TESS_PARAMS.glow },
    },
    vertexShader: lineVS,
    fragmentShader: lineFS,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  for (let i = 0; i < EDGES.length; i++) {
    const mesh = new THREE.Mesh(baseGeo, mat);
    layerGroup.add(mesh);
    edges.push(mesh);
  }
  return { group: layerGroup, edges, mat, rotSpeed, scale };
}

function updateLayerPositions(layer: TesseractLayer, angles: number[], lineWidth: number): void {
  for (let i = 0; i < EDGES.length; i++) {
    const [a, b] = EDGES[i];
    const va = rotate4D(V4[a].map(x => x * layer.scale), angles);
    const vb = rotate4D(V4[b].map(x => x * layer.scale), angles);
    const pa = project4D(va).multiplyScalar(layer.scale * 2);
    const pb = project4D(vb).multiplyScalar(layer.scale * 2);
    const mesh = layer.edges[i];
    const dir = new THREE.Vector3().subVectors(pb, pa);
    const len = dir.length();
    const mid = new THREE.Vector3().addVectors(pa, pb).multiplyScalar(0.5);
    mesh.position.copy(mid);
    mesh.scale.set(len, lineWidth, lineWidth);
    // 朝向：让 X 轴对齐 dir
    const q = new THREE.Quaternion();
    q.setFromUnitVectors(new THREE.Vector3(1, 0, 0), dir.clone().normalize());
    mesh.quaternion.copy(q);
  }
}

export function initVizTesseract(): void {
  disposeVizTesseract();
  group = new THREE.Group();
  const t = currentTheme();
  const c1 = t.uBaseColor1;
  const c2 = t.uBaseColor2;

  layers = [];
  const layerConfigs: { scale: number; rotSpeed: [number, number, number, number, number, number] }[] = [
    { scale: 1.0, rotSpeed: [0.3, 0.2, 0.5, 0.15, 0.4, 0.25] },
    { scale: 0.6, rotSpeed: [0.5, 0.4, 0.2, 0.35, 0.15, 0.45] },
    { scale: 1.5, rotSpeed: [0.15, 0.35, 0.25, 0.45, 0.3, 0.1] },
    { scale: 0.4, rotSpeed: [0.6, 0.3, 0.4, 0.2, 0.5, 0.35] },
    { scale: 2.0, rotSpeed: [0.1, 0.2, 0.15, 0.3, 0.25, 0.05] },
  ];
  const layerCount = Math.max(1, Math.min(5, Math.floor(VIZ_TESS_PARAMS.layers)));
  for (let i = 0; i < layerCount; i++) {
    const cfg = layerConfigs[i];
    const layer = createTesseractLayer(cfg.scale, cfg.rotSpeed, c1, c2);
    layers.push(layer);
    group.add(layer.group);
  }

  // 网格线
  const gridHelper = new THREE.GridHelper(30, 15, 0x224466, 0x112233);
  (gridHelper.material as THREE.Material).transparent = true;
  (gridHelper.material as THREE.Material).opacity = 0.3;
  gridHelper.position.y = -8;
  group.add(gridHelper);

  // 远方空间线（用粗 Line，数量根据画质调整）
  const qa = currentVizQualityAdapt();
  const farLineCount = Math.max(20, Math.floor(80 * qa.particlesMul));
  const farPositions = new Float32Array(farLineCount * 2 * 3);
  for (let i = 0; i < farLineCount; i++) {
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    const dir = new THREE.Vector3(Math.sin(phi) * Math.cos(theta), Math.sin(phi) * Math.sin(theta), Math.cos(phi));
    const start = dir.clone().multiplyScalar(15);
    const end = dir.clone().multiplyScalar(40);
    farPositions[i * 6] = start.x; farPositions[i * 6 + 1] = start.y; farPositions[i * 6 + 2] = start.z;
    farPositions[i * 6 + 3] = end.x; farPositions[i * 6 + 4] = end.y; farPositions[i * 6 + 5] = end.z;
  }
  const farGeo = new THREE.BufferGeometry();
  farGeo.setAttribute('position', new THREE.BufferAttribute(farPositions, 3));
  farMat = new THREE.LineBasicMaterial({ color: 0x336699, transparent: true, opacity: 0.5, blending: THREE.AdditiveBlending });
  farLines = new THREE.LineSegments(farGeo, farMat);
  group.add(farLines);

  group.position.set(0, 8, 0);
  scene.add(group);
}

export function updateVizTesseract(now: number, _dt: number, data: {
  subBass: number; bass: number; mid: number; highMid: number; brilliance: number;
}): void {
  const bass = data.subBass + data.bass;
  const treble = data.brilliance + data.highMid * 0.5;
  const time = now * 0.001;
  const speed = VIZ_TESS_PARAMS.speed;
  const lineWidth = VIZ_TESS_PARAMS.lineWidth;
  // 低音驱动整体速度跳动：鼓点时旋转明显加快
  const bassKick = 1.0 + bass * 1.5;
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    // 中心层（i=0）由高频额外驱动：高频强时4D旋转剧烈、线宽脉动
    const isCenter = i === 0;
    const trebleBoost = isCenter ? (1.0 + treble * 1.2) : 1.0;
    const layerSpeed = speed * bassKick * trebleBoost;
    const angles = [
      time * layer.rotSpeed[0] * layerSpeed,
      time * layer.rotSpeed[1] * layerSpeed,
      time * layer.rotSpeed[2] * layerSpeed,
      time * layer.rotSpeed[3] * layerSpeed,
      time * layer.rotSpeed[4] * layerSpeed,
      time * layer.rotSpeed[5] * layerSpeed,
    ];
    // 中心层线宽随高频脉动（降低幅度）
    const layerWidth = isCenter ? lineWidth * (1.0 + treble * 0.8) : lineWidth;
    updateLayerPositions(layer, angles, layerWidth);
    layer.mat.uniforms.uTime.value = time;
    layer.mat.uniforms.uBass.value = bass;
    layer.mat.uniforms.uTreble.value = treble;
  }
  if (group) {
    group.rotation.y = now * 0.00005;
    // 低音驱动整体缩放跳动
    const pulse = 1.0 + bass * 0.12;
    group.scale.setScalar(pulse);
  }
}

export function setTesseractParam(key: keyof TesseractParams, value: number): void {
  VIZ_TESS_PARAMS[key] = value;
  if (key === 'glow') {
    for (const layer of layers) layer.mat.uniforms.uGlow.value = value;
  } else if (key === 'layers') {
    // 改变层数需要重建
    // 由调用方触发重新初始化
  }
  // lineWidth 和 speed 在 update 时实时读取
}

export function applyThemeToVizTesseract(): void {
  if (layers.length === 0) return;
  const t = currentTheme();
  if (layers[0]) {
    layers[0].mat.uniforms.uColor1.value.copy(t.uBaseColor1);
    layers[0].mat.uniforms.uColor2.value.copy(t.uBaseColor2);
  }
  if (layers[1]) {
    layers[1].mat.uniforms.uColor1.value.copy(t.uBaseColor2);
    layers[1].mat.uniforms.uColor2.value.copy(t.uBaseColor1);
  }
}

export function disposeVizTesseract(): void {
  if (group) {
    scene.remove(group);
    group.traverse(obj => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
    });
    group = null;
    layers = [];
    farLines = null;
    farMat = null;
  }
}

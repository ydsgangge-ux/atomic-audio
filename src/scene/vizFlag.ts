/**
 * vizFlag.ts — 广场升旗可视化
 *
 * 视觉元素：
 * - 圆形广场地面（带同心圆 + 放射线纹理）
 * - 升旗台（台阶式圆柱基座）
 * - 旗杆（金属高杆）
 * - 红旗（自定义 shader，顶点位移飘动）
 *
 * 音频映射：
 * - 低音(subBass+bass) → 旗面整体大波浪起伏（鼓动幅度）
 * - 中频(mid) → 旗面横向摆动相位偏移
 * - 高频(brilliance) → 旗面边缘颤动小波纹（鞭子效应，越靠旗尾越明显）
 * - 整体音量 → 风速感（旗面飘动基础速度）
 *
 * 调参：glow / flagSize / waveAmp / spin
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt } from './config.js';

export interface FlagParams {
  glow: number;
  flagSize: number;
  waveAmp: number;
  spin: number;
}

export const VIZ_FLAG_PARAMS: FlagParams = {
  glow: 1.0,
  flagSize: 1.0,
  waveAmp: 1.0,
  spin: 1.0,
};

let group: THREE.Group | null = null;
let flagMat: THREE.ShaderMaterial | null = null;
let flagMesh: THREE.Mesh | null = null;
let plazaMat: THREE.ShaderMaterial | null = null;
let poleMat: THREE.ShaderMaterial | null = null;
let podiumMat: THREE.ShaderMaterial | null = null;

/* ───────── 旗面 shader ───────── */
// 旗面沿 +x 方向展开（uv.x=0 在旗杆侧，uv.x=1 在自由端）
const flagVS = `
uniform float uTime;
uniform float uBass;
uniform float uMid;
uniform float uTreble;
uniform float uOverall;
uniform float uAmp;
varying vec2 vUv;
varying float vWave;
varying vec3 vNormal;

// 多频波浪叠加：低音大波 + 中频中波 + 高频颤动
float waveOffset(vec2 uv, float t) {
  // 鞭子效应：离旗杆越远摆动越大
  float whip = uv.x * uv.x;
  // 低音 → 大波浪（频率低、幅度大）
  float bigWave = sin(uv.x * 6.0 - t * 2.5) * uBass * 0.9;
  // 中频 → 中等波浪 + y方向起伏
  float midWave = sin(uv.x * 10.0 + uv.y * 4.0 - t * 4.0) * uMid * 0.4;
  // 高频 → 边缘颤动（高频小波纹，只在旗尾明显）
  float highWave = sin(uv.x * 35.0 - t * 18.0) * uTreble * 0.15 * whip;
  // 基础飘动（即使无音频也微微飘）
  float baseWave = sin(uv.x * 4.0 - t * 1.5) * 0.1 * (0.5 + uOverall);
  return (bigWave + midWave + highWave + baseWave) * whip * uAmp;
}

void main() {
  vUv = uv;
  vec3 pos = position;
  // 沿 z 方向位移（旗面在 xy 平面，z 是法线方向）
  float w = waveOffset(uv, uTime);
  pos.z += w;
  vWave = w;
  // 估算法线（用偏导数）
  float eps = 0.02;
  float wX = waveOffset(uv + vec2(eps, 0.0), uTime) - w;
  float wY = waveOffset(uv + vec2(0.0, eps), uTime) - w;
  vNormal = normalize(vec3(-wX / eps, -wY / eps, 1.0));
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}
`;

const flagFS = `
uniform vec3 uColorRed;
uniform vec3 uColorStar;
uniform float uGlow;
uniform float uTime;
varying vec2 vUv;
varying float vWave;
varying vec3 vNormal;

// 画五角星（简易：用距离场判断五角星形状）
float starShape(vec2 p, float r) {
  // 大五角星（左上角，旗面 1/4 处）
  float angle = atan(p.y, p.x);
  float rad = length(p);
  // 五角星：半径随角度变化（10 段，5 尖 5 凹）
  float starR = r * (0.5 + 0.5 * abs(cos(angle * 2.5)));
  return smoothstep(starR, starR - 0.02, rad);
}

void main() {
  // 旗面明暗：波浪凸起亮，凹陷暗
  float shade = 0.7 + 0.3 * smoothstep(-0.5, 0.5, vWave);
  // 法线光照（简单兰伯特，光从 +z 上方来）
  float light = max(0.3, dot(vNormal, normalize(vec3(0.3, 0.4, 1.0))));
  vec3 col = uColorRed * shade * light * uGlow;
  // 大五角星（左上区域，旗杆侧）
  vec2 star1Pos = vUv - vec2(0.18, 0.75);
  star1Pos.x *= 1.5; // 椭圆修正
  float bigStar = starShape(star1Pos, 0.08);
  // 四颗小五角星（围绕大星，朝向大星）
  float smallStars = 0.0;
  vec2 smallPos[4];
  smallPos[0] = vec2(0.36, 0.85);
  smallPos[1] = vec2(0.42, 0.72);
  smallPos[2] = vec2(0.42, 0.58);
  smallPos[3] = vec2(0.36, 0.45);
  for (int i = 0; i < 4; i++) {
    vec2 p = vUv - smallPos[i];
    p.x *= 1.5;
    smallStars += starShape(p, 0.035);
  }
  float stars = clamp(bigStar + smallStars, 0.0, 1.0);
  col = mix(col, uColorStar * uGlow, stars);
  // 旗面边缘微微泛光（波浪大时）
  col += uColorRed * abs(vWave) * 0.2;
  gl_FragColor = vec4(col, 1.0);
}
`;

/* ───────── 广场地面 shader ───────── */
const plazaVS = `
varying vec2 vUv;
varying vec3 vWorldPos;
void main() {
  vUv = uv;
  vWorldPos = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const plazaFS = `
uniform float uTime;
uniform float uBass;
uniform float uOverall;
uniform vec3 uColor1;
uniform vec3 uColor2;
varying vec2 vUv;
varying vec3 vWorldPos;
void main() {
  // 极坐标
  float r = length(vWorldPos.xz);
  float ang = atan(vWorldPos.z, vWorldPos.x);
  // 同心圆波纹（音频驱动扩散）
  float ring = sin(r * 2.0 - uTime * 3.0) * 0.5 + 0.5;
  ring = smoothstep(0.6, 1.0, ring) * (0.3 + uBass * 0.7);
  // 放射线（12 条）
  float ray = abs(sin(ang * 6.0));
  ray = smoothstep(0.9, 1.0, ray) * 0.15;
  // 基础地砖色
  vec3 col = mix(uColor1, uColor2, smoothstep(0.0, 30.0, r));
  col += uColor2 * ring * 0.6;
  col += uColor2 * ray;
  // 中心高亮（升旗台位置）
  col += uColor1 * smoothstep(8.0, 2.0, r) * 0.5;
  gl_FragColor = vec4(col, 1.0);
}
`;

/* ───────── 旗杆金属 shader ───────── */
const poleVS = `
varying vec3 vNormal;
varying vec3 vViewDir;
void main() {
  vNormal = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewDir = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;
const poleFS = `
uniform vec3 uColor;
uniform float uGlow;
varying vec3 vNormal;
varying vec3 vViewDir;
void main() {
  // 金属高光（菲涅尔）
  float fres = 1.0 - abs(dot(vNormal, vViewDir));
  vec3 col = uColor * (0.6 + fres * 0.8) * uGlow;
  gl_FragColor = vec4(col, 1.0);
}
`;

/* ───────── 升旗台 shader ───────── */
const podiumVS = `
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
const podiumFS = `
uniform vec3 uColor;
uniform float uGlow;
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec2 vUv;
void main() {
  float fres = 1.0 - abs(dot(vNormal, vViewDir));
  // 台阶条纹
  float stripe = step(0.5, fract(vUv.y * 8.0));
  vec3 col = uColor * (0.5 + fres * 0.5) * uGlow;
  col *= 0.7 + stripe * 0.3;
  gl_FragColor = vec4(col, 1.0);
}
`;

export function initVizFlag(): void {
  disposeVizFlag();
  group = new THREE.Group();
  const theme = currentTheme();
  const qa = currentVizQualityAdapt();

  // 1. 广场地面（大圆盘）
  const plazaSeg = Math.max(32, Math.floor(96 * qa.segmentsMul));
  plazaMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uBass: { value: 0 },
      uOverall: { value: 0 },
      uColor1: { value: new THREE.Color(0.15, 0.15, 0.18) },
      uColor2: { value: new THREE.Color(0.25, 0.22, 0.2) },
    },
    vertexShader: plazaVS,
    fragmentShader: plazaFS,
  });
  const plaza = new THREE.Mesh(
    new THREE.CircleGeometry(40, plazaSeg),
    plazaMat
  );
  plaza.rotation.x = -Math.PI / 2;
  plaza.position.y = -0.01;
  group.add(plaza);

  // 2. 升旗台（三层圆柱台阶）
  podiumMat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0.4, 0.35, 0.3) },
      uGlow: { value: 0.6 },
    },
    vertexShader: podiumVS,
    fragmentShader: podiumFS,
  });
  // 复用 poleVS 作为 vertex shader（通用）
  const podiumLayers = [
    { r: 4.5, h: 0.6 },
    { r: 3.5, h: 1.0 },
    { r: 2.5, h: 1.4 },
  ];
  for (const layer of podiumLayers) {
    const podium = new THREE.Mesh(
      new THREE.CylinderGeometry(layer.r, layer.r, layer.h, 32),
      podiumMat
    );
    podium.position.y = layer.h / 2;
    group.add(podium);
  }

  // 3. 旗杆（金属高杆）
  poleMat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0.85, 0.82, 0.7) }, // 银金色
      uGlow: { value: 0.7 },
    },
    vertexShader: poleVS,
    fragmentShader: poleFS,
  });
  const POLE_HEIGHT = 22;
  const pole = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.22, POLE_HEIGHT, 16),
    poleMat
  );
  pole.position.y = 1.4 + POLE_HEIGHT / 2;
  group.add(pole);
  // 旗杆顶部金球
  const ball = new THREE.Mesh(
    new THREE.SphereGeometry(0.4, 24, 16),
    poleMat
  );
  ball.position.y = 1.4 + POLE_HEIGHT + 0.3;
  group.add(ball);

  // 4. 红旗
  const flagW = 6 * VIZ_FLAG_PARAMS.flagSize;
  const flagH = 4 * VIZ_FLAG_PARAMS.flagSize;
  const flagSegX = Math.max(40, Math.floor(80 * qa.segmentsMul));
  const flagSegY = Math.max(24, Math.floor(48 * qa.segmentsMul));
  const flagGeo = new THREE.PlaneGeometry(flagW, flagH, flagSegX, flagSegY);
  // 旗面位于旗杆顶部一侧，左边缘贴着旗杆
  // PlaneGeometry 默认在原点居中，移动到左边缘对齐旗杆
  flagGeo.translate(flagW / 2, 0, 0);
  flagMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uBass: { value: 0 },
      uMid: { value: 0 },
      uTreble: { value: 0 },
      uOverall: { value: 0 },
      uAmp: { value: VIZ_FLAG_PARAMS.waveAmp },
      uGlow: { value: VIZ_FLAG_PARAMS.glow },
      uColorRed: { value: new THREE.Color(0.9, 0.05, 0.05) },
      uColorStar: { value: new THREE.Color(1.0, 0.95, 0.4) },
    },
    vertexShader: flagVS,
    fragmentShader: flagFS,
    side: THREE.DoubleSide,
  });
  flagMesh = new THREE.Mesh(flagGeo, flagMat);
  // 旗面顶部对齐旗杆顶部下方一点
  flagMesh.position.set(0, 1.4 + POLE_HEIGHT - flagH / 2 - 0.5, 0);
  group.add(flagMesh);

  // 5. 远景装饰光点（氛围）
  const ambCount = Math.max(50, Math.floor(200 * qa.particlesMul));
  const ambPos = new Float32Array(ambCount * 3);
  for (let i = 0; i < ambCount; i++) {
    const a = Math.random() * Math.PI * 2;
    const r = 15 + Math.random() * 25;
    ambPos[i * 3] = Math.cos(a) * r;
    ambPos[i * 3 + 1] = 0.5 + Math.random() * 8;
    ambPos[i * 3 + 2] = Math.sin(a) * r;
  }
  const ambGeo = new THREE.BufferGeometry();
  ambGeo.setAttribute('position', new THREE.BufferAttribute(ambPos, 3));
  const ambMat = new THREE.PointsMaterial({
    color: 0xffd066,
    size: 0.15,
    transparent: true,
    opacity: 0.6,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const ambPoints = new THREE.Points(ambGeo, ambMat);
  ambPoints.frustumCulled = false;
  group.add(ambPoints);

  group.position.set(0, 0, 0);
  scene.add(group);
}

export function updateVizFlag(
  now: number,
  _dt: number,
  data: { subBass: number; bass: number; mid: number; highMid: number; brilliance: number }
): void {
  if (!group || !flagMat) return;
  const t = now * 0.001 * VIZ_FLAG_PARAMS.spin;
  const bass = data.subBass + data.bass;
  const mid = data.mid + data.highMid;
  const treble = data.brilliance;
  const overall = (bass + mid + treble) / 3;

  // 旗面 shader 更新
  flagMat.uniforms.uTime.value = t;
  flagMat.uniforms.uBass.value = bass;
  flagMat.uniforms.uMid.value = mid * 0.5;
  flagMat.uniforms.uTreble.value = treble;
  flagMat.uniforms.uOverall.value = overall;

  // 广场地 shader 更新
  if (plazaMat) {
    plazaMat.uniforms.uTime.value = t;
    plazaMat.uniforms.uBass.value = bass;
    plazaMat.uniforms.uOverall.value = overall;
  }

  // 旗杆随低音微微摇晃（强烈低音时）
  if (group) {
    const sway = Math.sin(t * 2) * bass * 0.02;
    group.rotation.z = sway;
  }
}

export function setFlagParam(key: keyof FlagParams, value: number): void {
  VIZ_FLAG_PARAMS[key] = value;
  if (key === 'glow') {
    if (flagMat) flagMat.uniforms.uGlow.value = value;
  } else if (key === 'waveAmp') {
    if (flagMat) flagMat.uniforms.uAmp.value = value;
  } else if (key === 'spin') {
    // spin 在 update 里读取，无需额外处理
  } else if (key === 'flagSize') {
    // 改尺寸需重建（不 reload，避免死循环）
  }
}

export function applyThemeToVizFlag(): void {
  const theme = currentTheme();
  // 广场颜色跟随主题暗色调
  if (plazaMat) {
    plazaMat.uniforms.uColor1.value.copy(theme.uBaseColor1).multiplyScalar(3.0);
    plazaMat.uniforms.uColor2.value.copy(theme.uBaseColor2).multiplyScalar(3.0);
  }
  // 升旗台颜色
  if (podiumMat) {
    podiumMat.uniforms.uColor.value.copy(theme.uWarmEdge).multiplyScalar(1.5);
  }
  // 旗杆金属色
  if (poleMat) {
    poleMat.uniforms.uColor.value.copy(theme.uWarmCore).multiplyScalar(2.0);
  }
  // 红旗颜色保持红色（不跟随主题，红旗就是红旗）
}

export function disposeVizFlag(): void {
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
    flagMat = null;
    flagMesh = null;
    plazaMat = null;
    poleMat = null;
    podiumMat = null;
  }
}

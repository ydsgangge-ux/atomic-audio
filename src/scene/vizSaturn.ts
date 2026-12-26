/**
 * vizSaturn.ts — 土星造型可视化（行星级质感版）
 *
 * === 本次重做 ===
 * 旧版只有一个平涂球 + 三圈几乎看不见的环 + 一条白色"刷子"粒子带，整体太素。
 * 新版全部换成着色器：
 *
 * 1. 星球本体
 *    - 噪声扭曲的纬度带（亮带 / 暗带 / 极冠），不再是机械正弦条纹
 *    - 世界空间平行光 + 软化晨昏线 + 轻微 wrap 补光，暗面保留细节
 *    - 环阴影：光穿过环系在球面上投下一条暗带（真实的土星标志性细节）
 *    - 风暴亮斑 + 边缘大气散射（Fresnel rim）
 * 2. 大气层：稍大一圈的背面菲涅尔壳，做出边缘光晕
 * 3. 环系：单张 RingGeometry + 密度函数
 *    - C / B / A / F 环分层，卡西尼缝、恩克缝
 *    - 细密密度波 + 径向颗粒噪声 + 角向辐条
 *    - 行星在环上的投影阴影（背光侧变暗）
 * 4. 小行星带：更细的加色冰晶粒子，差动旋转，不再糊成白刷子
 * 5. 三颗卫星：沿赤道面公转，带微光
 *
 * 调参（沿用旧的四项）：
 * - glow: 整体亮度
 * - ringOpacity: 光环不透明度
 * - asteroidCount: 小行星数量
 * - spin: 旋转速度
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt } from './config.js';
import { glowTexture } from './terrain.js';

export interface SaturnParams {
  glow: number;
  ringOpacity: number;
  asteroidCount: number;
  spin: number;
}

export const VIZ_SATURN_PARAMS: SaturnParams = {
  glow: 0.6,
  ringOpacity: 0.7,
  asteroidCount: 1.0,
  spin: 1.0,
};

/** 行星半径 / 环系内外径（世界单位） */
const PLANET_R = 3.5;
const RING_IN = 4.35;
const RING_OUT = 8.6;
/** 环面倾角（赤道面倾角，与星球轴一致）；正值让相机看到更开阔的环面 */
const TILT = 0.42;
/** 世界空间平行光方向（光从左上打来，让球面出现明确的晨昏线） */
const LIGHT_DIR = new THREE.Vector3(-0.95, 0.32, 0.35).normalize();

let group: THREE.Group | null = null;
let tilt: THREE.Group | null = null;
let planet: THREE.Mesh | null = null;
let planetMat: THREE.ShaderMaterial | null = null;
let atmoMat: THREE.ShaderMaterial | null = null;
let ringMat: THREE.ShaderMaterial | null = null;
let beltMat: THREE.ShaderMaterial | null = null;
let belt: THREE.Points | null = null;
let beltTotal = 0;
const moons: { mesh: THREE.Mesh; glow: THREE.Sprite; radius: number; speed: number; phase: number; y: number }[] = [];

const MAX_BELT = 2600;

/* ---------- 世界空间重算用的临时量 ---------- */
const qGroup = new THREE.Quaternion();
const qTilt = new THREE.Quaternion();
const qWorld = new THREE.Quaternion();
const AXIS_Y = new THREE.Vector3(0, 1, 0);
const AXIS_X = new THREE.Vector3(1, 0, 0);
const ringNormal = new THREE.Vector3(0, 1, 0);
const ringCenter = new THREE.Vector3();

/* ---------- 公共噪声 GLSL ---------- */
const NOISE_GLSL = /* glsl */ `
  float hash21(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
      mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }
  float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 4; i++) {
      v += a * vnoise(p);
      p *= 2.03;
      a *= 0.5;
    }
    return v;
  }
`;

/* ============================================================
 * 星球本体
 * ============================================================ */
const planetUniforms = {
  uTime: { value: 0 },
  uBass: { value: 0 },
  uGlow: { value: 0.6 },
  uColorBand: { value: new THREE.Color(0.45, 0.8, 0.88) },
  uColorDark: { value: new THREE.Color(0.1, 0.35, 0.55) },
  uColorPolar: { value: new THREE.Color(0.65, 0.92, 0.98) },
  uLightDir: { value: LIGHT_DIR.clone() },
  uRingNormal: { value: new THREE.Vector3(0, 1, 0) },
  uRingCenter: { value: new THREE.Vector3(0, 8, 0) },
  uRingIn: { value: RING_IN },
  uRingOut: { value: RING_OUT },
};

const planetVS = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  void main() {
    vUv = uv;
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const planetFS = /* glsl */ `
  uniform float uTime;
  uniform float uBass;
  uniform float uGlow;
  uniform vec3 uColorBand;
  uniform vec3 uColorDark;
  uniform vec3 uColorPolar;
  uniform vec3 uLightDir;
  uniform vec3 uRingNormal;
  uniform vec3 uRingCenter;
  uniform float uRingIn;
  uniform float uRingOut;
  varying vec2 vUv;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;

  ${NOISE_GLSL}

  void main() {
    // === 大气带：用噪声扭曲纬度，避免机械条纹 ===
    float lat = vUv.y;
    // 纬度方向 + 经度方向双重扭曲，破掉"同心圆"感
    float warp = (fbm(vec2(lat * 9.0, uTime * 0.02)) - 0.5) * 0.13;
    warp += (fbm(vec2(vUv.x * 7.0, lat * 13.0 + uTime * 0.01)) - 0.5) * 0.10;
    float b1 = sin((lat + warp) * 52.0) * 0.5 + 0.5;
    float b2 = sin((lat + warp) * 19.0 + 1.7) * 0.5 + 0.5;
    float b3 = fbm(vec2(lat * 26.0, uTime * 0.03));
    float bands = b1 * 0.42 + b2 * 0.4 + b3 * 0.18;
    bands = smoothstep(0.15, 0.95, bands);

    vec3 col = mix(uColorDark * 0.75, uColorBand, pow(bands, 1.4));

    // 极冠：两极逐渐泛白
    float polar = smoothstep(0.72, 0.98, abs(lat - 0.5) * 2.0);
    col = mix(col, uColorPolar, polar * 0.35);

    // 风暴亮斑（固定在大气层上的一个椭圆亮区）
    vec2 spotUv = (vUv - vec2(0.62, 0.42)) * vec2(1.0, 2.6);
    float spot = 1.0 - smoothstep(0.0, 0.11, length(spotUv));
    col += uColorPolar * spot * 0.28;

    vec3 N = normalize(vWorldNormal);
    float ndl = dot(N, normalize(uLightDir));

    // === 环在球面上的投影阴影 ===
    float ringShadow = 0.0;
    float denom = dot(uLightDir, uRingNormal);
    if (abs(denom) > 0.002) {
      float tHit = dot(uRingCenter - vWorldPos, uRingNormal) / denom;
      if (tHit > 0.0) {
        vec3 hit = vWorldPos + uLightDir * tHit;
        float hr = length(hit - uRingCenter);
        ringShadow = smoothstep(uRingIn - 0.25, uRingIn, hr) * (1.0 - smoothstep(uRingOut, uRingOut + 0.35, hr));
      }
    }
    col *= 1.0 - ringShadow * 0.45;

    // === 光照：软化晨昏线 + 轻微 wrap 补光 ===
    float lit = smoothstep(-0.28, 0.45, ndl);
    col *= 0.14 + lit * 1.0;
    col += uColorBand * pow(max(-ndl, 0.0), 3.0) * 0.05; // 暗面一点点回光

    // 边缘大气散射
    vec3 V = normalize(cameraPosition - vWorldPos);
    float rim = pow(1.0 - max(dot(N, V), 0.0), 3.2);
    col += uColorBand * rim * 0.28;
    // 临边昏暗，让球体有体积感
    col *= mix(0.78, 1.0, pow(max(dot(N, V), 0.0), 0.6));

    col *= uGlow * 0.85;
    col += uColorBand * uBass * 0.12;
    gl_FragColor = vec4(col, 1.0);
  }
`;

const atmoVS = /* glsl */ `
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  void main() {
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const atmoFS = /* glsl */ `
  uniform vec3 uColor;
  uniform float uGlow;
  uniform float uBass;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  void main() {
    vec3 V = normalize(cameraPosition - vWorldPos);
    // 只留边缘一圈，做出"大气壳"（半径放大 + 柔和衰减，避免出现硬边圆圈）
    float f = pow(1.0 - abs(dot(normalize(vWorldNormal), V)), 2.2);
    float a = f * (0.2 + uBass * 0.18) * uGlow;
    gl_FragColor = vec4(uColor * a, a);
  }
`;

/* ============================================================
 * 环系
 * ============================================================ */
const ringVS = /* glsl */ `
  varying vec3 vLocal;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  void main() {
    vLocal = position;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const ringFS = /* glsl */ `
  uniform float uTime;
  uniform float uMid;
  uniform float uOpacity;
  uniform float uGlow;
  uniform vec3 uColor;
  uniform vec3 uLightDir;
  uniform vec3 uCenter;
  uniform float uPlanetR;
  varying vec3 vLocal;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;

  ${NOISE_GLSL}

  // 环带窗函数
  float band(float r, float a, float b, float soft) {
    return smoothstep(a - soft, a + soft, r) * (1.0 - smoothstep(b - soft, b + soft, r));
  }

  void main() {
    float r = length(vLocal.xz);
    float ang = atan(vLocal.z, vLocal.x);

    // === 环系结构：C / B / A / F 环 + 卡西尼缝 + 恩克缝 ===
    float d = 0.0;
    d += band(r, 4.40, 5.00, 0.05) * 0.30;  // C 环（稀薄）
    d += band(r, 5.02, 6.90, 0.04) * 1.00;  // B 环（最亮最密）
    d += band(r, 7.18, 8.30, 0.04) * 0.62;  // A 环
    d += band(r, 8.44, 8.60, 0.02) * 0.26;  // F 环（细窄）
    d *= 1.0 - 0.96 * band(r, 6.92, 7.16, 0.014); // 卡西尼缝
    d *= 1.0 - 0.90 * band(r, 7.98, 8.05, 0.007); // 恩克缝

    // 细密密度波
    d *= 0.72 + 0.28 * sin(r * 150.0 + fbm(vec2(r * 7.0, 0.0)) * 7.0);
    // 径向颗粒
    d *= 0.78 + 0.40 * vnoise(vec2(r * 26.0, 0.5));
    // 角向辐条（缓慢转动）
    d *= 0.84 + 0.30 * vnoise(vec2(ang * 26.0, r * 0.5 + uTime * 0.03));
    // 内外边缘柔化
    d *= smoothstep(4.35, 4.5, r) * (1.0 - smoothstep(8.5, 8.62, r));

    // === 行星投影：背光侧被行星挡住的环变暗 ===
    vec3 rel = vWorldPos - uCenter;
    float along = dot(rel, normalize(uLightDir));
    vec3 perp = rel - normalize(uLightDir) * along;
    float perpDist = length(perp);
    float shadow = (1.0 - smoothstep(uPlanetR * 0.86, uPlanetR * 1.06, perpDist))
                 * smoothstep(0.25, -0.6, along);
    d *= 1.0 - shadow * 0.85;

    float alpha = clamp(d * uOpacity, 0.0, 0.88);

    // 环尘受光很平，用光的入射角做一个整体亮度
    float lit = 0.55 + 0.45 * abs(dot(normalize(uLightDir), normalize(vWorldNormal)));
    vec3 col = uColor * (0.9 + uMid * 0.4) * uGlow * 1.0 * lit;
    // 内侧靠近星球处更亮（散射）
    col += uColor * smoothstep(6.0, 4.4, r) * 0.25 * uGlow;

    gl_FragColor = vec4(col, alpha);
  }
`;

/* ============================================================
 * 小行星带
 * ============================================================ */
const beltVS = /* glsl */ `
  uniform float uTime;
  uniform float uTreble;
  uniform float uPixelRatio;
  uniform float uSpin;
  attribute float aSeed;
  attribute float aRadius;
  attribute float aAngle;
  attribute float aSpeed;
  attribute float aHeight;
  attribute float aSize;
  attribute float aBright;
  varying float vFade;
  varying float vBright;
  void main() {
    float ang = aAngle + uTime * aSpeed * uSpin * (0.5 + uTreble * 2.2);
    float expand = uTreble * 3.5 * aSeed;
    float r = aRadius + expand;
    vec3 pos = vec3(cos(ang) * r, aHeight, sin(ang) * r);
    vFade = 1.0 - expand / 5.0;
    vBright = aBright * (0.75 + 0.5 * sin(uTime * 3.0 + aSeed * 40.0));
    vec4 mv = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = aSize * uPixelRatio * (90.0 / max(1.0, -mv.z));
  }
`;

const beltFS = /* glsl */ `
  uniform vec3 uColor;
  varying float vFade;
  varying float vBright;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = length(c);
    if (d > 0.5) discard;
    // 中心亮核 + 边缘柔化，避免硬边白点
    float a = smoothstep(0.5, 0.0, d);
    a *= a;
    gl_FragColor = vec4(uColor * (0.45 + vBright * 0.75), a * vFade * vBright * 0.85);
  }
`;

/* ============================================================
 * 初始化
 * ============================================================ */
export function initVizSaturn(): void {
  disposeVizSaturn();
  const theme = currentTheme();
  const qa = currentVizQualityAdapt();
  const seg = Math.max(20, Math.floor(96 * qa.segmentsMul));

  group = new THREE.Group();
  group.position.set(0, 8, 0);
  // 赤道面倾角：星球自转轴与环面法线共用这个倾角
  tilt = new THREE.Group();
  tilt.rotation.x = TILT;
  group.add(tilt);

  /* ---------- 1. 星球 ---------- */
  planetUniforms.uGlow.value = VIZ_SATURN_PARAMS.glow;
  applyPlanetColors(theme);
  planetMat = new THREE.ShaderMaterial({
    uniforms: planetUniforms,
    vertexShader: planetVS,
    fragmentShader: planetFS,
  });
  planet = new THREE.Mesh(new THREE.SphereGeometry(PLANET_R, seg, Math.max(16, seg >> 1)), planetMat);
  tilt.add(planet);

  /* ---------- 2. 大气壳 ---------- */
  atmoMat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: theme.uCoolCore.clone() },
      uGlow: { value: VIZ_SATURN_PARAMS.glow },
      uBass: { value: 0 },
    },
    vertexShader: atmoVS,
    fragmentShader: atmoFS,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.BackSide,
  });
  const atmo = new THREE.Mesh(new THREE.SphereGeometry(PLANET_R * 1.26, Math.max(24, seg >> 1), 24), atmoMat);
  tilt.add(atmo);

  /* ---------- 3. 环系（单张环面 + 密度函数） ---------- */
  const ringGeo = new THREE.RingGeometry(RING_IN, RING_OUT, Math.max(160, Math.floor(320 * qa.segmentsMul)), 1);
  // RingGeometry 默认在 XY 面，直接烘进几何体，保证局部坐标 xz 就是环平面
  ringGeo.rotateX(-Math.PI / 2);
  ringMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uMid: { value: 0 },
      uOpacity: { value: VIZ_SATURN_PARAMS.ringOpacity },
      uGlow: { value: VIZ_SATURN_PARAMS.glow },
      uColor: { value: theme.uCoolCore.clone() },
      uLightDir: planetUniforms.uLightDir,
      uCenter: planetUniforms.uRingCenter,
      uPlanetR: { value: PLANET_R },
    },
    vertexShader: ringVS,
    fragmentShader: ringFS,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const ringMesh = new THREE.Mesh(ringGeo, ringMat);
  tilt.add(ringMesh);

  /* ---------- 4. 小行星带 ---------- */
  beltTotal = Math.floor(MAX_BELT * qa.particlesMul);
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array(beltTotal * 3);
  const seeds = new Float32Array(beltTotal);
  const radii = new Float32Array(beltTotal);
  const angles = new Float32Array(beltTotal);
  const speeds = new Float32Array(beltTotal);
  const heights = new Float32Array(beltTotal);
  const sizes = new Float32Array(beltTotal);
  const brights = new Float32Array(beltTotal);
  for (let i = 0; i < beltTotal; i++) {
    // 主体在 10.2~14.2，另留一小撮更外的稀疏粒子
    const outer = Math.random() < 0.04;
    seeds[i] = Math.random();
    radii[i] = outer ? 15.5 + Math.random() * 3.0 : 10.2 + Math.random() * 4.0;
    angles[i] = Math.random() * Math.PI * 2;
    speeds[i] = (0.05 + Math.random() * 0.12) * (outer ? 0.7 : 1.0);
    heights[i] = (Math.random() - 0.5) * (outer ? 1.6 : 0.45);
    sizes[i] = 0.25 + Math.random() * 0.7;
    brights[i] = 0.25 + Math.random() * 0.5;
  }
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
  geo.setAttribute('aRadius', new THREE.BufferAttribute(radii, 1));
  geo.setAttribute('aAngle', new THREE.BufferAttribute(angles, 1));
  geo.setAttribute('aSpeed', new THREE.BufferAttribute(speeds, 1));
  geo.setAttribute('aHeight', new THREE.BufferAttribute(heights, 1));
  geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  geo.setAttribute('aBright', new THREE.BufferAttribute(brights, 1));
  beltMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uTreble: { value: 0 },
      uColor: { value: theme.uRippleColor.clone() },
      uPixelRatio: { value: Math.min(2, window.devicePixelRatio) },
      uSpin: { value: VIZ_SATURN_PARAMS.spin },
    },
    vertexShader: beltVS,
    fragmentShader: beltFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  belt = new THREE.Points(geo, beltMat);
  belt.geometry.setDrawRange(0, Math.floor(beltTotal * VIZ_SATURN_PARAMS.asteroidCount));
  tilt.add(belt);

  /* ---------- 5. 卫星 ---------- */
  const moonDefs = [
    { radius: 10.2, size: 0.26, speed: 0.05, phase: 0.4, y: 0.0 },
    { radius: 12.6, size: 0.18, speed: 0.033, phase: 2.1, y: 0.35 },
    { radius: 15.4, size: 0.34, speed: 0.022, phase: 4.0, y: -0.4 },
  ];
  for (const def of moonDefs) {
    const mat = new THREE.MeshBasicMaterial({ color: theme.uWarmCore.clone() });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(def.size, 12, 10), mat);
    const glowMat = new THREE.SpriteMaterial({
      map: glowTexture,
      color: theme.uCoolCore.clone(),
      transparent: true,
      opacity: 0.18,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const glow = new THREE.Sprite(glowMat);
    glow.scale.setScalar(def.size * 2.6);
    mesh.add(glow);
    (mesh.material as THREE.MeshBasicMaterial).color.multiplyScalar(0.75);
    tilt!.add(mesh);
    moons.push({ mesh, glow, radius: def.radius, speed: def.speed, phase: def.phase, y: def.y });
  }

  scene.add(group);
}

/* ---------- 主题配色映射 ---------- */
function applyPlanetColors(theme: ReturnType<typeof currentTheme>): void {
  // 亮带 ≈ 冷核心色偏暖，暗带 ≈ 冷边缘色压暗，极冠 ≈ 暖核心色
  planetUniforms.uColorBand.value.copy(theme.uCoolCore).lerp(theme.uWarmCore, 0.25).multiplyScalar(0.72);
  planetUniforms.uColorDark.value.copy(theme.uCoolEdge).multiplyScalar(0.45);
  planetUniforms.uColorPolar.value.copy(theme.uWarmCore);
  if (atmoMat) atmoMat.uniforms.uColor.value.copy(theme.uCoolCore);
  if (ringMat) ringMat.uniforms.uColor.value.copy(theme.uCoolCore).lerp(theme.uWarmCore, 0.4);
  if (beltMat) beltMat.uniforms.uColor.value.copy(theme.uRippleColor);
  for (const m of moons) {
    (m.mesh.material as THREE.MeshBasicMaterial).color.copy(theme.uWarmCore).multiplyScalar(0.75);
    (m.glow.material as THREE.SpriteMaterial).color.copy(theme.uCoolCore);
  }
}

/* ============================================================
 * 每帧更新
 * ============================================================ */
export function updateVizSaturn(now: number, _dt: number, data: {
  subBass: number; bass: number; mid: number; highMid: number; brilliance: number;
}): void {
  const bass = data.subBass + data.bass;
  const mid = data.mid + data.highMid;
  const treble = data.brilliance;
  const t = now * 0.001;

  planetUniforms.uTime.value = t;
  planetUniforms.uBass.value = bass;
  if (ringMat) {
    ringMat.uniforms.uTime.value = t;
    ringMat.uniforms.uMid.value = mid;
  }
  if (beltMat) {
    beltMat.uniforms.uTime.value = t;
    beltMat.uniforms.uTreble.value = treble;
  }
  if (atmoMat) atmoMat.uniforms.uBass.value = bass;

  if (!group || !tilt) return;

  // 整体缓慢自转 + 星球自转（低频时轻微胀缩）
  group.rotation.y = now * 0.0001;
  if (planet) {
    planet.rotation.y = now * 0.00035;
    planet.scale.setScalar(1.0 + bass * 0.05);
  }

  // === 每帧把环面在世界空间的法线 / 圆心喂给着色器（用于环阴影）===
  qGroup.setFromAxisAngle(AXIS_Y, group.rotation.y);
  qTilt.setFromAxisAngle(AXIS_X, TILT);
  qWorld.copy(qGroup).multiply(qTilt);
  ringNormal.copy(AXIS_Y).applyQuaternion(qWorld);
  ringCenter.set(group.position.x, group.position.y, group.position.z);
  planetUniforms.uRingNormal.value.copy(ringNormal);
  planetUniforms.uRingCenter.value.copy(ringCenter);

  // === 卫星公转 ===
  for (const m of moons) {
    const ang = t * m.speed * 6.0 * VIZ_SATURN_PARAMS.spin + m.phase;
    m.mesh.position.set(Math.cos(ang) * m.radius, m.y, Math.sin(ang) * m.radius);
  }
}

/* ============================================================
 * 调参 / 主题 / 释放
 * ============================================================ */
export function setSaturnParam(key: keyof SaturnParams, value: number): void {
  VIZ_SATURN_PARAMS[key] = value;
  if (key === 'glow') {
    planetUniforms.uGlow.value = value;
    if (ringMat) ringMat.uniforms.uGlow.value = value;
    if (atmoMat) atmoMat.uniforms.uGlow.value = value;
  } else if (key === 'ringOpacity') {
    if (ringMat) ringMat.uniforms.uOpacity.value = value;
  } else if (key === 'asteroidCount') {
    if (belt) belt.geometry.setDrawRange(0, Math.floor(beltTotal * value));
  } else if (key === 'spin') {
    if (beltMat) beltMat.uniforms.uSpin.value = value;
  }
}

export function applyThemeToVizSaturn(): void {
  applyPlanetColors(currentTheme());
}

export function disposeVizSaturn(): void {
  if (!group) return;
  scene.remove(group);
  group.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Points) {
      obj.geometry.dispose();
      const m = obj.material as THREE.Material | THREE.Material[];
      if (Array.isArray(m)) m.forEach((x) => x.dispose());
      else m.dispose();
    }
    if (obj instanceof THREE.Sprite) {
      (obj.material as THREE.Material).dispose();
    }
  });
  group = null;
  tilt = null;
  planet = null;
  planetMat = null;
  atmoMat = null;
  ringMat = null;
  beltMat = null;
  belt = null;
  beltTotal = 0;
  moons.length = 0;
}

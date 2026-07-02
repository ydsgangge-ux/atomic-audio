/**
 * vizSaturn.ts — 土星造型可视化
 *
 * 视觉元素：
 * - 土星本体（带大气条纹的球体 shader）
 * - 多层光环（RingGeometry，密度分层）
 * - 小行星带粒子（在轨道上运行，并向外扩散）
 *
 * 调参：
 * - glow: 整体亮度
 * - ringOpacity: 光环不透明度
 * - asteroidCount: 小行星数量
 * - spin: 旋转速度
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt } from './config.js';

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

let group: THREE.Group | null = null;
let planetMat: THREE.ShaderMaterial | null = null;
let planet: THREE.Mesh | null = null;
let rings: { mesh: THREE.Mesh; mat: THREE.ShaderMaterial }[] = [];
let asteroidMat: THREE.ShaderMaterial | null = null;
let asteroids: THREE.Points | null = null;
let asteroidGeo: THREE.BufferGeometry | null = null;
let asteroidTotal = 0;

const MAX_ASTEROIDS = 5000;

const planetUniforms = {
  uTime: { value: 0 },
  uBass: { value: 0 },
  uGlow: { value: 0.35 },
  uColor1: { value: new THREE.Color(0.85, 0.65, 0.35) },
  uColor2: { value: new THREE.Color(0.65, 0.45, 0.25) },
};

const planetVS = `
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec2 vUv;
void main() {
  vNormal = normalize(normalMatrix * normal);
  vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
  vViewDir = normalize(-mvPos.xyz);
  vUv = uv;
  gl_Position = projectionMatrix * mvPos;
}
`;

const planetFS = `
uniform float uTime;
uniform float uBass;
uniform float uGlow;
uniform vec3 uColor1;
uniform vec3 uColor2;
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec2 vUv;
void main() {
  // 大气条纹（多层叠加，更细腻）
  float bands1 = sin(vUv.y * 28.0 + uTime * 0.3) * 0.5 + 0.5;
  float bands2 = sin(vUv.y * 13.0 - uTime * 0.15) * 0.5 + 0.5;
  float bands = mix(bands1, bands2, 0.3);
  bands = mix(bands, 1.0, 0.35);
  vec3 col = mix(uColor2, uColor1, bands);
  // 主光源（右上方）
  vec3 lightDir = normalize(vec3(0.5, 0.7, 0.5));
  float diff = max(dot(vNormal, lightDir), 0.0);
  // 环境光基底
  col *= 0.45 + diff * 0.75;
  // 边缘菲涅尔光晕（rim light）
  float rim = 1.0 - max(dot(vNormal, vViewDir), 0.0);
  rim = pow(rim, 2.5);
  col += uColor1 * rim * 0.5;
  // 整体亮度
  col *= uGlow * 1.6;
  // 低音脉动
  col += uColor1 * uBass * 0.2;
  gl_FragColor = vec4(col, 1.0);
}
`;

const ringVS = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const ringFS = `
uniform float uTime;
uniform float uMid;
uniform float uOpacity;
uniform float uGlow;
uniform vec3 uColor1;
varying vec2 vUv;
float hash(float n) { return fract(sin(n) * 43758.5453); }
void main() {
  float r = vUv.x;
  // 同心圆密度变化（卡西尼缝等）
  float bands = sin(r * 60.0) * 0.5 + 0.5;
  float bands2 = sin(r * 120.0) * 0.5 + 0.5;
  float gap1 = smoothstep(0.35, 0.37, r) * smoothstep(0.39, 0.37, r);
  float gap2 = smoothstep(0.65, 0.67, r) * smoothstep(0.69, 0.67, r);
  float density = (bands * 0.7 + bands2 * 0.3) * (1.0 - gap1 - gap2);
  float alpha = density * uOpacity;
  // 提亮：颜色乘以更强的系数
  vec3 col = uColor1 * (0.8 + uMid * 0.8) * uGlow * 1.5;
  // 内圈更亮（靠近星球处反光强）
  float innerGlow = smoothstep(0.5, 0.0, r) * 0.5;
  col += uColor1 * innerGlow * uGlow;
  gl_FragColor = vec4(col, alpha);
}
`;

const asteroidVS = `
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
varying float vFade;
void main() {
  float ang = aAngle + uTime * aSpeed * uSpin * (0.5 + uTreble * 2.0);
  // 高频触发时部分小行星向外扩散
  float expand = uTreble * 4.0 * aSeed;
  float r = aRadius + expand;
  vec3 pos = vec3(cos(ang) * r, aHeight, sin(ang) * r);
  vFade = 1.0 - expand / 6.0;
  vec4 mv = modelViewMatrix * vec4(pos, 1.0);
  gl_Position = projectionMatrix * mv;
  // 粒子缩小，避免叠加变白
  gl_PointSize = aSize * uPixelRatio * (40.0 / -mv.z);
}
`;

const asteroidFS = `
uniform vec3 uColor;
varying float vFade;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  // 硬边小点，不做柔化光晕
  float alpha = smoothstep(0.5, 0.35, d) * vFade * 0.6;
  gl_FragColor = vec4(uColor, alpha);
}
`;

export function initVizSaturn(): void {
  disposeVizSaturn();
  group = new THREE.Group();
  const theme = currentTheme();
  const qa = currentVizQualityAdapt();
  const seg = Math.max(16, Math.floor(64 * qa.segmentsMul));

  // 1. 土星本体（颜色取主题 uBaseColor1/uBaseColor2）
  planetUniforms.uGlow.value = VIZ_SATURN_PARAMS.glow;
  planetUniforms.uColor1.value.copy(theme.uBaseColor1).multiplyScalar(3.0);
  planetUniforms.uColor2.value.copy(theme.uBaseColor2).multiplyScalar(3.0);
  planetMat = new THREE.ShaderMaterial({
    uniforms: planetUniforms,
    vertexShader: planetVS,
    fragmentShader: planetFS,
  });
  planet = new THREE.Mesh(new THREE.SphereGeometry(3.5, seg, seg), planetMat);
  group.add(planet);

  // 光源：点光源照亮球体和光环，环境光保留暗部细节
  const ambient = new THREE.AmbientLight(0x404050, 0.6);
  group.add(ambient);
  const sunLight = new THREE.DirectionalLight(0xffffff, 1.2);
  sunLight.position.set(8, 6, 5);
  group.add(sunLight);
  const rimLight = new THREE.DirectionalLight(0x88aaff, 0.4);
  rimLight.position.set(-8, -3, -5);
  group.add(rimLight);

  // 2. 多层光环（颜色取主题 uBaseColor1）
  rings = [];
  const ringConfigs = [
    { inner: 4.2, outer: 5.5 },
    { inner: 5.6, outer: 7.0 },
    { inner: 7.2, outer: 8.5 },
  ];
  for (const cfg of ringConfigs) {
    const geo = new THREE.RingGeometry(cfg.inner, cfg.outer, 128, 1);
    const pos = geo.attributes.position;
    const uv = geo.attributes.uv;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getY(i);
      const r = Math.sqrt(x * x + z * z);
      uv.setXY(i, (r - cfg.inner) / (cfg.outer - cfg.inner), 0);
    }
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uMid: { value: 0 },
        uOpacity: { value: VIZ_SATURN_PARAMS.ringOpacity },
        uGlow: { value: VIZ_SATURN_PARAMS.glow },
        uColor1: { value: theme.uBaseColor1.clone().multiplyScalar(3.0) },
      },
      vertexShader: ringVS,
      fragmentShader: ringFS,
      transparent: true,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -0.4;
    group.add(mesh);
    rings.push({ mesh, mat });
  }

  // 3. 小行星带（数量根据画质档位缩放）
  asteroidTotal = Math.floor(MAX_ASTEROIDS * qa.particlesMul);
  asteroidGeo = new THREE.BufferGeometry();
  const positions = new Float32Array(asteroidTotal * 3);
  const seeds = new Float32Array(asteroidTotal);
  const radii = new Float32Array(asteroidTotal);
  const angles = new Float32Array(asteroidTotal);
  const speeds = new Float32Array(asteroidTotal);
  const heights = new Float32Array(asteroidTotal);
  const sizes = new Float32Array(asteroidTotal);
  for (let i = 0; i < asteroidTotal; i++) {
    seeds[i] = Math.random();
    radii[i] = 9 + Math.random() * 4;
    angles[i] = Math.random() * Math.PI * 2;
    speeds[i] = 0.05 + Math.random() * 0.1;
    heights[i] = (Math.random() - 0.5) * 0.8;
    sizes[i] = 0.5 + Math.random() * 1.0;
    positions[i * 3] = 0;
    positions[i * 3 + 1] = 0;
    positions[i * 3 + 2] = 0;
  }
  asteroidGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  asteroidGeo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
  asteroidGeo.setAttribute('aRadius', new THREE.BufferAttribute(radii, 1));
  asteroidGeo.setAttribute('aAngle', new THREE.BufferAttribute(angles, 1));
  asteroidGeo.setAttribute('aSpeed', new THREE.BufferAttribute(speeds, 1));
  asteroidGeo.setAttribute('aHeight', new THREE.BufferAttribute(heights, 1));
  asteroidGeo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  asteroidMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uTreble: { value: 0 },
      uColor: { value: theme.uRippleColor.clone() },
      uPixelRatio: { value: window.devicePixelRatio },
      uSpin: { value: VIZ_SATURN_PARAMS.spin },
    },
    vertexShader: asteroidVS,
    fragmentShader: asteroidFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
  });
  asteroids = new THREE.Points(asteroidGeo, asteroidMat);
  asteroids.rotation.x = -0.4;
  asteroids.geometry.setDrawRange(0, Math.floor(asteroidTotal * VIZ_SATURN_PARAMS.asteroidCount));
  group.add(asteroids);

  group.position.set(0, 8, 0);
  scene.add(group);
}

export function updateVizSaturn(now: number, _dt: number, data: {
  subBass: number; bass: number; mid: number; highMid: number; brilliance: number;
}): void {
  const bass = data.subBass + data.bass;
  const mid = data.mid + data.highMid;
  const treble = data.brilliance;
  planetUniforms.uTime.value = now * 0.001;
  planetUniforms.uBass.value = bass;
  for (const r of rings) {
    r.mat.uniforms.uTime.value = now * 0.001;
    r.mat.uniforms.uMid.value = mid;
  }
  if (asteroidMat) {
    asteroidMat.uniforms.uTime.value = now * 0.001;
    asteroidMat.uniforms.uTreble.value = treble;
  }
  if (group) {
    group.rotation.y = now * 0.0001;
    if (planet) {
      const s = 1.0 + bass * 0.08;
      planet.scale.setScalar(s);
      planet.rotation.y = now * 0.0003;
    }
  }
}

export function setSaturnParam(key: keyof SaturnParams, value: number): void {
  VIZ_SATURN_PARAMS[key] = value;
  if (key === 'glow') {
    planetUniforms.uGlow.value = value;
    for (const r of rings) r.mat.uniforms.uGlow.value = value;
  } else if (key === 'ringOpacity') {
    for (const r of rings) r.mat.uniforms.uOpacity.value = value;
  } else if (key === 'asteroidCount') {
    if (asteroids) asteroids.geometry.setDrawRange(0, Math.floor(asteroidTotal * value));
  } else if (key === 'spin') {
    if (asteroidMat) asteroidMat.uniforms.uSpin.value = value;
  }
}

export function applyThemeToVizSaturn(): void {
  const theme = currentTheme();
  // 星球颜色 = 主窗口颜色（uBaseColor1/2，提亮 3x）
  planetUniforms.uColor1.value.copy(theme.uBaseColor1).multiplyScalar(3.0);
  planetUniforms.uColor2.value.copy(theme.uBaseColor2).multiplyScalar(3.0);
  // 光环颜色跟随星球
  for (const r of rings) {
    r.mat.uniforms.uColor1.value.copy(theme.uBaseColor1).multiplyScalar(3.0);
  }
  // 小行星颜色 = 光波颜色（uRippleColor）
  if (asteroidMat) asteroidMat.uniforms.uColor.value.copy(theme.uRippleColor);
}

export function disposeVizSaturn(): void {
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
    planetMat = null;
    planet = null;
    rings = [];
    asteroidMat = null;
    asteroids = null;
    asteroidGeo = null;
    asteroidTotal = 0;
  }
}

/**
 * vizSphere.ts — 玻璃水球可视化模式
 *
 * 分层结构（让水和漩涡真正可见）：
 * 1. 外层玻璃壳：几乎透明，只有 Fresnel 边缘发光（DoubleSide）
 * 2. 内层水体：球壳内表面画高对比螺旋漩涡纹（discard 水面以上）
 * 3. 水面圆盘：在水位线处画波纹 + 泡沫白边
 * 4. 漩涡核心：中心发光点
 *
 * 水位：水占下面 2/3（local y < waterLevel）
 * 音频驱动：
 * - 低音 → 漩涡旋转速度 + 球体脉动
 * - 中频 → 水面波动 + 漩涡条纹数量
 * - 高频 → 水花飞溅亮点
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';

let group: THREE.Group | null = null;
let glassMat: THREE.ShaderMaterial | null = null;
let waterMat: THREE.ShaderMaterial | null = null;
let surfaceMat: THREE.ShaderMaterial | null = null;
let coreMat: THREE.ShaderMaterial | null = null;

const RADIUS = 10;
// 水位线（local y）：水占下面 2/3 → 水面在球心上方 RADIUS/3 ≈ 3.33
const WATER_LEVEL = RADIUS / 3;

const uniforms = {
  uTime: { value: 0 },
  uBass: { value: 0 },
  uMid: { value: 0 },
  uHighMid: { value: 0 },
  uTreble: { value: 0 },
  uGlow: { value: 0.85 },
  uRippleColor: { value: new THREE.Color() },
  uWaterDeep: { value: new THREE.Color(0.02, 0.12, 0.28) },
  uWaterBright: { value: new THREE.Color(0.15, 0.6, 0.9) },
  uVortexColor: { value: new THREE.Color(0.6, 0.95, 1.0) },
};

/* ───────── 玻璃壳 shader ───────── */
const glassVS = `
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec3 vLocalPos;
void main() {
  vLocalPos = position;
  vNormal = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewDir = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;

const glassFS = `
uniform float uGlow;
uniform vec3 uRippleColor;
uniform float uBass;
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec3 vLocalPos;
void main() {
  float fres = pow(1.0 - abs(dot(vNormal, vViewDir)), 2.2);
  // 玻璃几乎透明，只有边缘发光（亮度按 HDR 混合安全范围收敛）
  vec3 col = uRippleColor * fres * (0.35 + uBass * 0.25) * clamp(uGlow, 0.3, 1.2);
  // 水位线处的玻璃折射边（高亮一条环）
  float line = smoothstep(0.15, 0.0, abs(vLocalPos.y - ${WATER_LEVEL.toFixed(2)}));
  col += uRippleColor * line * 0.35 * clamp(uGlow, 0.3, 1.2);
  col = min(col, vec3(1.15));
  float alpha = fres * 0.7 + line * 0.4 + 0.04;
  gl_FragColor = vec4(col, alpha);
}
`;

/* ───────── 水体（内壳）shader ───────── */
const waterVS = `
varying vec3 vLocalPos;
varying vec3 vNormal;
varying vec3 vViewDir;
void main() {
  vLocalPos = position;
  vNormal = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewDir = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;

const waterFS = `
uniform float uTime;
uniform float uBass;
uniform float uMid;
uniform float uHighMid;
uniform float uTreble;
uniform float uGlow;
uniform vec3 uWaterDeep;
uniform vec3 uWaterBright;
uniform vec3 uVortexColor;
uniform vec3 uRippleColor;
varying vec3 vLocalPos;
varying vec3 vNormal;
varying vec3 vViewDir;

// 简易噪声
float hash(vec3 p){ return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
float noise(vec3 p){
  vec3 i = floor(p); vec3 f = fract(p);
  f = f*f*(3.0-2.0*f);
  float n = mix(mix(mix(hash(i), hash(i+vec3(1,0,0)), f.x),
                     mix(hash(i+vec3(0,1,0)), hash(i+vec3(1,1,0)), f.x), f.y),
                 mix(mix(hash(i+vec3(0,0,1)), hash(i+vec3(1,0,1)), f.x),
                     mix(hash(i+vec3(0,1,1)), hash(i+vec3(1,1,1)), f.x), f.y), f.z);
  return n;
}

void main(){
  // 水位以上 discard（露出空气）
  if (vLocalPos.y > ${WATER_LEVEL.toFixed(2)}) discard;

  vec3 p = vLocalPos;
  // 极坐标（绕 y 轴）
  float angle = atan(p.x, p.z);
  float r = length(p.xz);             // 到中心轴距离
  float depth = (${WATER_LEVEL.toFixed(2)} - p.y) / ${WATER_LEVEL.toFixed(2)}; // 0=水面 1=深处

  // ─ 漩涡条纹（对数螺旋，越靠中心越密）──
  float speed = 0.6 + uBass * 4.0;
  float arms = 3.0 + uMid * 3.0;      // 螺旋臂数
  // 对数螺旋：angle + log(r) * k，中心 r→0 时 log 趋 -inf，条纹密集
  float spiralPhase = angle * arms + log(max(r, 0.15)) * 3.5 - uTime * speed;
  // 主螺旋条纹（硬边亮线）
  float spiral = sin(spiralPhase);
  float spiralLine = smoothstep(0.3, 0.9, spiral);
  // 次级细纹
  float spiral2 = sin(spiralPhase * 2.0 + 1.5) * 0.5 + 0.5;
  spiralLine = max(spiralLine, spiral2 * 0.4);

  // 中心漩涡眼（r 小处更亮）
  float eye = smoothstep(3.0, 0.0, r);
  // 旋转拖尾
  float swirl = sin(angle * 2.0 - uTime * speed * 1.5 + r * 0.8) * 0.5 + 0.5;

  // ─ 水体颜色 ──
  // 深处深蓝，水面亮青
  vec3 baseCol = mix(uWaterBright, uWaterDeep, depth);
  // 漩涡条纹叠加（亮色）
  vec3 col = baseCol;
  col = mix(col, uVortexColor, spiralLine * (0.45 + eye * 0.35));
  // 中心眼高亮
  col += uVortexColor * eye * (0.30 + uBass * 0.40);
  // 拖尾纹理
  col += uWaterBright * swirl * 0.15 * (1.0 - eye);

  // ─ 水面附近泡沫 ──
  float surfaceProx = smoothstep(2.5, 0.0, ${WATER_LEVEL.toFixed(2)} - p.y);
  float foam = noise(vec3(p.x * 0.8, p.z * 0.8, uTime * 1.2)) * surfaceProx;
  col = mix(col, vec3(0.9, 0.95, 1.0), foam * 0.35);

  // ─ 高频水花 ──
  float splash = noise(p * 1.5 + uTime * 3.0);
  col += vec3(1.0) * smoothstep(0.75, 0.95, splash) * uTreble * 0.3;

  // ─ 边缘菲涅尔（让球体有体积感）──
  float fres = 1.0 - abs(dot(vNormal, vViewDir));
  col += uRippleColor * pow(fres, 3.0) * 0.2;

  // 亮度控制：走后处理时是在线性 HDR 里混合，颜色超过 ~1 就会各通道分别爆掉
  // （发白 + 彩虹色边），这里做能量收敛 + 上限钳制
  col *= clamp(uGlow, 0.3, 1.0) * (0.45 + uBass * 0.10);
  // 按最大通道等比归一（而不是逐通道硬钳）：否则单通道先饱和会把色相拉偏成彩虹边
  float m = max(col.r, max(col.g, col.b));
  if (m > 1.0) col /= m;

  // 水体半透明，让漩涡叠加可见
  float alpha = 0.85;
  gl_FragColor = vec4(col, alpha);
}
`;

/* ───────── 水面圆盘 shader ───────── */
const surfaceVS = `
varying vec2 vUv;
varying vec3 vLocalPos;
void main() {
  vUv = uv;
  vLocalPos = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const surfaceFS = `
uniform float uTime;
uniform float uMid;
uniform float uHighMid;
uniform float uGlow;
uniform vec3 uRippleColor;
varying vec2 vUv;
varying vec3 vLocalPos;

float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p){
  vec2 i = floor(p); vec2 f = fract(p);
  f = f*f*(3.0-2.0*f);
  return mix(mix(hash(i), hash(i+vec2(1,0)), f.x),
             mix(hash(i+vec2(0,1)), hash(i+vec2(1,1)), f.x), f.y);
}

void main(){
  vec2 c = vUv - 0.5;
  float r = length(c) * 2.0;  // 0 中心 ~ 1 边缘
  // 同心波纹（中频驱动）
  float wave = sin(r * 20.0 - uTime * 3.0) * 0.5 + 0.5;
  wave *= smoothstep(1.0, 0.0, r);
  // 漩涡拖尾（中心旋转纹理）
  float angle = atan(c.y, c.x);
  float swirl = sin(angle * 4.0 + r * 8.0 - uTime * 2.0) * 0.5 + 0.5;
  // 泡沫噪声
  float foam = noise(vUv * 18.0 + uTime * 0.8) * 0.5 + 0.5;
  foam = smoothstep(0.4, 0.7, foam);

  vec3 col = uRippleColor * 0.4;
  col += vec3(0.8, 0.9, 1.0) * wave * (0.3 + uMid * 0.5);
  col += uRippleColor * swirl * 0.2;
  // 边缘泡沫白边
  float edge = smoothstep(0.85, 1.0, r);
  col = mix(col, vec3(0.95, 0.98, 1.0), edge * 0.8);
  col += vec3(1.0) * foam * 0.15 * uHighMid;

  col *= clamp(uGlow, 0.3, 1.2) * 0.5;
  col = min(col, vec3(1.15));
  // 中心透明（能看到水下漩涡），边缘不透明
  float alpha = mix(0.3, 0.85, r) * (0.7 + wave * 0.3);
  gl_FragColor = vec4(col, alpha);
}
`;

/* ───────── 漩涡核心 shader ───────── */
const coreVS = `
varying vec3 vNormal;
varying vec3 vViewDir;
void main() {
  vNormal = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewDir = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;

const coreFS = `
uniform float uTime;
uniform float uBass;
uniform float uGlow;
uniform vec3 uVortexColor;
varying vec3 vNormal;
varying vec3 vViewDir;
void main(){
  float fres = 1.0 - abs(dot(vNormal, vViewDir));
  float pulse = 0.6 + uBass * 0.8 + sin(uTime * 4.0) * 0.1;
  vec3 col = uVortexColor * (0.35 + fres * 0.5) * pulse * clamp(uGlow, 0.3, 1.2) * 0.6;
  col = min(col, vec3(1.15));
  gl_FragColor = vec4(col, 1.0);
}
`;

export function initVizSphere(): void {
  disposeVizSphere();
  group = new THREE.Group();
  const t = currentTheme();
  uniforms.uGlow.value = t.uGlowIntensity ?? 0.85;
  uniforms.uRippleColor.value.copy(t.uRippleColor);
  uniforms.uWaterBright.value.copy(t.uCoolCore).multiplyScalar(0.45).add(new THREE.Color(0.02, 0.12, 0.22));
  uniforms.uVortexColor.value.copy(t.uRippleColor).multiplyScalar(0.6).add(new THREE.Color(0.1, 0.22, 0.3));

  // 1. 玻璃壳（外层，半径 RADIUS）
  glassMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: glassVS,
    fragmentShader: glassFS,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.NormalBlending,
  });
  const glass = new THREE.Mesh(new THREE.IcosahedronGeometry(RADIUS, 6), glassMat);
  group.add(glass);

  // 2. 水体内壳（半径略小，让玻璃有厚度感）
  waterMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: waterVS,
    fragmentShader: waterFS,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
    blending: THREE.NormalBlending,
  });
  const water = new THREE.Mesh(new THREE.IcosahedronGeometry(RADIUS * 0.96, 6), waterMat);
  group.add(water);

  // 3. 水面圆盘（在水位线高度）
  // 圆盘半径 = sqrt(R² - waterLevel²)
  const surfaceR = Math.sqrt(RADIUS * RADIUS - WATER_LEVEL * WATER_LEVEL);
  surfaceMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: surfaceVS,
    fragmentShader: surfaceFS,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.NormalBlending,
  });
  const surface = new THREE.Mesh(new THREE.CircleGeometry(surfaceR, 64), surfaceMat);
  surface.rotation.x = -Math.PI / 2;
  surface.position.y = WATER_LEVEL;
  group.add(surface);

  // 4. 漩涡核心（中心发光小球）
  coreMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: coreVS,
    fragmentShader: coreFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const core = new THREE.Mesh(new THREE.SphereGeometry(0.8, 24, 24), coreMat);
  core.position.y = -2; // 水下偏中
  group.add(core);

  group.position.set(0, 8, 0);
  scene.add(group);
}

export function updateVizSphere(
  now: number,
  _dt: number,
  data: { subBass: number; bass: number; mid: number; highMid: number; brilliance: number }
): void {
  if (!group) return;
  uniforms.uTime.value = now * 0.001;
  uniforms.uBass.value = data.bass;
  uniforms.uMid.value = data.mid;
  uniforms.uHighMid.value = data.highMid;
  uniforms.uTreble.value = data.brilliance;
  // 低音脉动
  const s = 1.0 + data.bass * 0.06;
  group.scale.setScalar(s);
  // 整体极慢自转，让漩涡有立体感
  group.rotation.y += 0.0015;
}

export function applyThemeToVizSphere(): void {
  if (!group) return;
  const t = currentTheme();
  uniforms.uGlow.value = t.uGlowIntensity ?? 0.85;
  uniforms.uRippleColor.value.copy(t.uRippleColor);
  uniforms.uWaterBright.value.copy(t.uCoolCore).multiplyScalar(0.45).add(new THREE.Color(0.02, 0.12, 0.22));
  uniforms.uVortexColor.value.copy(t.uRippleColor).multiplyScalar(0.6).add(new THREE.Color(0.1, 0.22, 0.3));
}

export function disposeVizSphere(): void {
  if (group) {
    scene.remove(group);
    group.traverse(obj => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
    });
    group = null;
    glassMat = null;
    waterMat = null;
    surfaceMat = null;
    coreMat = null;
  }
}

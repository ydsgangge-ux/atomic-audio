/**
 * terrain.ts — ShaderMaterial 驱动的高密度频谱地形
 *
 * 核心架构（对标原版 sonic-topography）：
 *   - CPU 每帧只更新 ~20 个 audio uniform，不更新任何柱体矩阵
 *   - GPU 顶点着色器并行计算 25600 根柱子的高度（按频段空间分布）
 *   - GPU 片段着色器并行计算颜色（顶面/侧面区分 + 双调色板 + 边缘发光）
 *   - 涟漪在 GPU 里算，10 个并发
 *
 * 8 频段空间分布模式（原版同款）：
 *   subBass  — 中心隆起（smoothstep 25→0）
 *   bass     — 噪声块状聚集
 *   lowMid   — 全图缓慢流动
 *   mid      — 对角线河流
 *   highMid  — 散射尖刺
 *   presence/brilliance/air — 闪烁火花
 *
 * 无音频时也有 simplex noise 海面起伏，画面不死寂。
 */
import * as THREE from 'three';
import { currentTheme } from './themes.js';
import { scene } from './sceneSetup.js';
import { currentPreset, getVizMode } from './config.js';
import type { AudioData } from './audio.js';

// 画质档位决定网格密度/柱宽（切换档位需刷新页面重建几何）
const _preset = currentPreset();
export const GRID_SIZE = _preset.gridSize;
export const SPACING = _preset.spacing;
export const BAR_W = _preset.barW;
export const DISC_RADIUS = (GRID_SIZE * SPACING) / 2; // 圆盘半径

// 圆盘布局：只保留半径内的柱子（圆/球形外观，去掉方形边角）
const discPositions: THREE.Vector2[] = [];
{
  const offset = DISC_RADIUS;
  const r2 = DISC_RADIUS * DISC_RADIUS;
  for (let x = 0; x < GRID_SIZE; x++) {
    for (let z = 0; z < GRID_SIZE; z++) {
      const px = x * SPACING - offset;
      const pz = z * SPACING - offset;
      if (px * px + pz * pz <= r2) {
        discPositions.push(new THREE.Vector2(px, pz));
      }
    }
  }
}
export const COUNT = discPositions.length; // 圆盘内柱子数 ~ π/4 * GRID_SIZE² ≈ 65000

/* ---------- 软发光纹理（供 sprite / 原子吐息背鳍使用） ---------- */
function createGlowTexture(): THREE.Texture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.25, 'rgba(255,255,255,0.55)');
  grad.addColorStop(0.6, 'rgba(255,255,255,0.15)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}
export const glowTexture = createGlowTexture();

/* ---------- 涟漪系统（传给着色器，16 个并发） ---------- */
export const RIPPLE_SLOTS = 16;
export interface Ripple {
  pos: THREE.Vector2;
  time: number;       // 触发时刻（秒，clock.getElapsedTime）
  strength: number;
  isActive: number;   // 0 or 1
  rippleType: number; // 0=普通, 1=水滴（高频/原子吐息）
}
const ripples: Ripple[] = new Array(RIPPLE_SLOTS).fill(null).map(() => ({
  pos: new THREE.Vector2(),
  time: -100,
  strength: 0,
  isActive: 0,
  rippleType: 0,
}));
let rippleIndex = 0;

export function addRipple(x: number, z: number, strength: number, isWhite = false): void {
  // 全局光波开关：倍率=0 时拦截所有来源（鼓点/高频/原子吐息/流星）
  if (rippleCountMul <= 0) return;
  const idx = rippleIndex;
  ripples[idx] = {
    pos: new THREE.Vector2(x, z),
    time: clockTime,
    strength,
    isActive: 1,
    rippleType: isWhite ? 1 : 0,
  };
  rippleIndex = (idx + 1) % RIPPLE_SLOTS;
}

// 水滴数量倍率（1.0 = 默认，>1 触发更密集）
let rippleCountMul = 1.0;
export function setRippleCountMul(v: number): void { rippleCountMul = v; }
export function getRippleCountMul(): number { return rippleCountMul; }

let clockTime = 0;
export function setClockTime(t: number): void {
  clockTime = t;
}

/* ---------- 顶点着色器（高度计算在 GPU） ---------- */
const vertexShader = /* glsl */ `
  uniform float uTime;
  uniform float uSubBass;
  uniform float uBass;
  uniform float uLowMid;
  uniform float uMid;
  uniform float uHighMid;
  uniform float uPresence;
  uniform float uBrilliance;
  uniform float uAir;
  uniform float uSmoothness;
  uniform float uDensity;
  uniform float uEnergy;
  uniform float uEchoBoost;
  uniform float uBassBoost;    // 低音强度倍率（调参面板）
  uniform float uTrebleBoost;  // 高频强度倍率（调参面板）
  uniform float uIdleAmp;      // 空闲起伏幅度（调参面板）
  uniform float uDiscR; // 圆盘半径（用于边缘衰减）

  struct Ripple {
    vec2 pos;
    float time;
    float strength;
    float isActive;
    float rippleType;
  };
  uniform Ripple uRipples[16];

  varying vec2 vUv;
  varying float vElevation;
  varying float vDistance;
  varying vec2 vRippleAnim;
  varying vec3 vNormal;
  varying float vRelativeY;
  varying vec2 vInstancePos;
  varying float vEchoWave;

  // Simplex noise
  vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec2 mod289(vec2 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec3 permute(vec3 x) { return mod289(((x*34.0)+1.0)*x); }
  float snoise(vec2 v) {
    const vec4 C = vec4(0.211324865405187, 0.366025403784439, -0.577350269189626, 0.024390243902439);
    vec2 i = floor(v + dot(v, C.yy));
    vec2 x0 = v - i + dot(i, C.xx);
    vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
    vec4 x12 = x0.xyxy + C.xxzz; x12.xy -= i1;
    i = mod289(i);
    vec3 p = permute(permute(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
    vec3 m = max(0.5 - vec3(dot(x0,x0), dot(x12.xy,x12.xy), dot(x12.zw,x12.zw)), 0.0);
    m = m*m; m = m*m;
    vec3 x = 2.0 * fract(p * C.www) - 1.0;
    vec3 h = abs(x) - 0.5;
    vec3 ox = floor(x + 0.5);
    vec3 a0 = x - ox;
    m *= 1.79284291400159 - 0.85373472095314 * (a0*a0 + h*h);
    vec3 g;
    g.x = a0.x * x0.x + h.x * x0.y;
    g.yz = a0.yz * x12.xz + h.yz * x12.yw;
    return 130.0 * dot(m, g);
  }

  float random(vec2 st) {
    return fract(sin(dot(st.xy, vec2(12.9898, 78.233))) * 43758.5453123);
  }

  void main() {
    vUv = uv;
    vNormal = normal;

    vec4 instancePos = instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
    vec2 pos2D = instancePos.xz;
    vInstancePos = pos2D;

    float centerDist = length(pos2D);
    vDistance = centerDist;

    float rnd = random(pos2D);

    // 1. 待机状态：极慢的全局呼吸（无 simplex 噪声，杜绝噪点频闪）
    // 整个圆盘缓慢上下，像呼吸；不用高频 noise 避免画面脏
    float globalFalloff = smoothstep(uDiscR, uDiscR * 0.55, centerDist);
    float breath = (sin(uTime * 0.5) * 0.5 + 0.5) * 0.15;
    float idleElevation = breath * globalFalloff * uIdleAmp;

    // 2. 8 频段空间分布
    // subBass：低音炮振膜 — 整个圆盘均匀脉动（不局限于中心）
    // 中心略强（1.2x），边缘略弱（0.7x），但整体跟着 subBass 上下跳
    float subPulse = mix(0.7, 1.2, smoothstep(uDiscR, 0.0, centerDist));
    float subLift = uSubBass * uBassBoost * subPulse * 4.5;

    // bass：噪声块状聚集（中环）
    float bassNoise = snoise(pos2D * 0.1 - vec2(0.0, uTime * 0.2));
    float bassRegion = smoothstep(uDiscR * 0.65, 5.0, centerDist + bassNoise * 5.0);
    float bassLift = uBass * bassRegion * (smoothstep(0.0, 1.0, rnd + uDensity * 0.5)) * 4.0;

    // lowMid：全图缓慢流动
    float lowMidNoise = snoise(pos2D * 0.05 + vec2(uTime * 0.1, 0.0));
    float lowMidLift = uLowMid * (lowMidNoise * 0.5 + 0.5) * 2.5;

    // mid：对角线河流
    float riverFlow = sin(pos2D.x * 0.2 + pos2D.y * 0.2 + snoise(pos2D * 0.1) * 2.0 - uTime * 2.0);
    float midLift = uMid * max(0.0, riverFlow) * 3.0;

    // highMid：散射尖刺（独立随机柱子突起，5% 概率，更高更孤立）
    float highMidRegion = smoothstep(uDiscR * 0.18, uDiscR * 0.82, centerDist);
    float highMidLift = 0.0;
    if (fract(rnd * 17.31) > 0.95) {  // 5% 概率（原 20%），更孤立
      highMidLift = uHighMid * uTrebleBoost * highMidRegion * (0.6 + fract(rnd * 7.7) * 0.8) * 4.5;
    }

    float audioElevation = subLift + bassLift + lowMidLift + midLift + highMidLift;

    // energy 尖峰（孤立超高柱）
    if (rnd > 0.992) {  // 0.8% 概率（原 1%）
      audioElevation += uEnergy * 6.5;
    }
    audioElevation *= globalFalloff;

    float elevation = idleElevation + audioElevation;

    // 3. 涟漪（细而清晰的同心圆环，像水滴落入水面）
    float rippleElevation = 0.0;
    float rippleIntensityNormal = 0.0;
    float rippleIntensityWhite = 0.0;
    float speed = 12.0;       // 扩散速度（降低，让波纹看得更久）
    float width = 1.2;        // 波纹宽度（变细，更清晰）

    for (int i = 0; i < 16; i++) {
      if (uRipples[i].isActive > 0.0) {
        float dist = length(pos2D - uRipples[i].pos);
        float timeSince = uTime - uRipples[i].time;
        float curSpeed = speed;
        float curWidth = width;
        float curFadeDist = 20.0;  // 衰减距离（增大，波纹传得更远）
        float elevationScale = 2.5; // 高度（降低，避免波纹过强盖过地形）
        if (uRipples[i].rippleType > 0.5) {
          curSpeed = 18.0;
          curWidth = 0.8;
          curFadeDist = 10.0;
          elevationScale = 1.0;
        }
        float waveRadius = timeSince * curSpeed;
        float d = dist - waveRadius;
        // 更窄的波峰 + 双边衰减让波纹像真实水波
        float rippleWave = exp(-d*d / curWidth);
        float fade = exp(-waveRadius / curFadeDist);
        float rPulse = rippleWave * fade * uRipples[i].strength;
        rippleElevation += rPulse * elevationScale;
        if (uRipples[i].rippleType > 0.5) {
          rippleIntensityWhite += rPulse;
        } else {
          rippleIntensityNormal += rPulse;
        }
      }
    }

    elevation += rippleElevation;
    vRippleAnim = vec2(clamp(rippleIntensityNormal, 0.0, 1.0), clamp(rippleIntensityWhite, 0.0, 1.0));

    // 程序化水波纹已移除（之前是 6 个虚拟波源随时间乱动，与音频脱节）。
    // 现在水波纹只由 addRipple 触发（鼓点 / 高频瞬态），与音频同步。
    vEchoWave = 0.0;

    vElevation = elevation;

    float yPos = position.y + 0.5; // 0 to 1
    vRelativeY = yPos;

    float totalHeight = 1.0 + elevation;
    vec3 pos = position;
    pos.y = -0.5 + yPos * totalHeight;

    vec4 worldPosition = instanceMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * viewMatrix * worldPosition;
  }
`;

/* ---------- 片段着色器（暗基底 + 仅波峰发光，对标原版电影感） ---------- */
const fragmentShader = /* glsl */ `
  uniform float uTime;
  uniform float uPresence;
  uniform float uBrilliance;
  uniform float uAir;
  uniform float uWarmth;
  uniform float uBrightness;
  uniform float uSharpness;

  uniform vec3 uBaseColor1;
  uniform vec3 uBaseColor2;
  uniform vec3 uFogColor;
  uniform vec3 uCoolCore;
  uniform vec3 uCoolEdge;
  uniform vec3 uWarmCore;
  uniform vec3 uWarmEdge;
  uniform vec3 uRippleColor;   // 所有涟漪共用颜色（鼓点 + 高频 + 水滴）
  uniform float uGlowIntensity;
  uniform float uEchoBoost;

  varying vec2 vUv;
  varying float vElevation;
  varying float vDistance;
  varying vec2 vRippleAnim;
  varying vec3 vNormal;
  varying float vRelativeY;
  varying vec2 vInstancePos;
  varying float vEchoWave;

  float random(vec2 st) {
    return fract(sin(dot(st.xy, vec2(12.9898, 78.233))) * 43758.5453123);
  }

  void main() {
    bool isTop = vNormal.y > 0.5;
    float distFromTop = 1.0 - vRelativeY;
    float rnd = random(vInstancePos);
    float centerDist = length(vInstancePos);
    // 归一化高度（更保守，让发光更集中在波峰）
    float normElevation = clamp(vElevation / 10.0, 0.0, 1.0);
    // 波峰权重：只有高处才发光，低处几乎全黑
    float peakWeight = smoothstep(0.05, 0.6, normElevation);

    // 双调色板混合
    vec3 coolCore = uCoolCore;
    vec3 coolEdge = uCoolEdge;
    vec3 warmCore = uWarmCore;
    vec3 warmEdge = uWarmEdge;
    float warmBlend = smoothstep(0.0, 1.0, uWarmth * 1.5 + (0.5 - centerDist / 80.0));
    vec3 zoneCore = mix(coolCore, warmCore, warmBlend);
    vec3 zoneEdge = mix(coolEdge, warmEdge, warmBlend);
    vec3 targetGlow = mix(zoneCore, zoneEdge, fract(rnd * 11.0));

    // 亮度衰减：远处变暗（圆盘半径 ~55）
    float distFade = 1.0 - smoothstep(15.0, 50.0, centerDist);

    // 核心发光：仅在波峰处，且强度受 uGlowIntensity 控制
    vec3 currentGlow = targetGlow * peakWeight * uGlowIntensity * distFade;

    // 涟漪覆盖
    currentGlow = mix(currentGlow, uRippleColor, vRippleAnim.x * 0.7);
    currentGlow = mix(currentGlow, uRippleColor, vRippleAnim.y * 0.8);

    // 侧面/底部颜色：极暗，几乎不可见
    vec3 bodyColor = uBaseColor1 * 0.3;
    // 侧面微微带一点 uBaseColor2 的色调
    bodyColor = mix(bodyColor, uBaseColor2 * 0.15, vRelativeY * distFade);

    vec3 finalColor;

    if (isTop) {
      // 顶面：暗基底 + 波峰发光
      // 基础顶面颜色非常暗
      vec3 topBase = uBaseColor1 * 0.5;
      // 只有波峰处才有颜色
      finalColor = mix(topBase, currentGlow, peakWeight);

      // 顶面边缘发光（只在波峰处）
      float edgeX = smoothstep(0.08, 0.02, vUv.x) + smoothstep(0.92, 0.98, vUv.x);
      float edgeY = smoothstep(0.08, 0.02, vUv.y) + smoothstep(0.92, 0.98, vUv.y);
      float edge = min(edgeX + edgeY, 1.0);
      finalColor += currentGlow * edge * 0.4 * peakWeight;

      // presence 微闪烁（只在波峰处 + 有音频时才触发，避免 idle 频闪）
      if (uPresence > 0.01) {
        float flashChance = smoothstep(0.3, 1.0, uPresence);
        if (fract(rnd * 53.0) > 0.98 - flashChance * 0.08) {
          float flashSync = sin(uTime * 40.0 + rnd * 100.0) * 0.5 + 0.5;
          finalColor += mix(vec3(0.8, 0.85, 1.0), vec3(0.3, 0.7, 0.9), rnd)
            * flashSync * uPresence * (0.5 + uSharpness) * peakWeight * 0.6;
        }
      }

      // brilliance 微火花（只在波峰处 + 有音频时才触发）
      if (uBrilliance > 0.01 && edge > 0.5 && fract(rnd * 89.0 + uTime * 2.0) > 0.98) {
        finalColor += vec3(0.7, 0.8, 1.0) * uBrilliance * 1.5 * peakWeight;
      }
    } else {
      // 侧面：极暗，只有靠近顶部才有微弱溢光
      float sideGlow = smoothstep(0.3, 0.0, distFromTop) * normElevation * peakWeight;
      finalColor = mix(bodyColor, currentGlow * 0.5, sideGlow);

      // 顶部边框溢光（极微弱）
      float rimGlow = smoothstep(0.05, 0.0, distFromTop) * normElevation * peakWeight;
      finalColor += currentGlow * rimGlow * 0.5;
    }

    // 涟漪叠加（只在波峰区域可见）
    finalColor += uRippleColor * vRippleAnim.x * 0.3 * peakWeight;
    finalColor += uRippleColor * vRippleAnim.y * 0.5 * peakWeight;

    // 水滴波纹高光（用 uRippleColor，不再硬编码白光）
    float echoGlow = vEchoWave * uEchoBoost;
    finalColor += uRippleColor * echoGlow * 0.7 * mix(0.3, 1.0, peakWeight);

    // 空气透视 / 雾化（更暗的雾化）
    float aerialFog = smoothstep(15.0, 48.0, vDistance);
    vec3 atmosphericColor = uBaseColor1 * 0.4;
    finalColor = mix(finalColor, atmosphericColor, aerialFog * 0.5);

    // 远景淡出（贴合圆盘边缘）
    float alphaFade = 1.0 - smoothstep(40.0, 55.0, vDistance);
    float alphaBlend = 1.0 - alphaFade;
    finalColor = mix(finalColor, uFogColor, alphaBlend * 0.6);

    gl_FragColor = vec4(finalColor, alphaFade);
  }
`;

/* ---------- ShaderMaterial 创建 ---------- */
const rippleUniformArray: THREE.Vector2[] = [];
for (let i = 0; i < RIPPLE_SLOTS; i++) rippleUniformArray.push(new THREE.Vector2());

const uniforms: Record<string, THREE.IUniform> = {
  uTime: { value: 0 },
  uSubBass: { value: 0 },
  uBass: { value: 0 },
  uLowMid: { value: 0 },
  uMid: { value: 0 },
  uHighMid: { value: 0 },
  uPresence: { value: 0 },
  uBrilliance: { value: 0 },
  uAir: { value: 0 },
  uSmoothness: { value: 0.5 },
  uDensity: { value: 0 },
  uEnergy: { value: 0 },
  uWarmth: { value: 0 },
  uBrightness: { value: 0 },
  uSharpness: { value: 0 },
  uBaseColor1: { value: currentTheme().uBaseColor1.clone() },
  uBaseColor2: { value: currentTheme().uBaseColor2.clone() },
  uFogColor: { value: currentTheme().uFogColor.clone() },
  uCoolCore: { value: currentTheme().uCoolCore.clone() },
  uCoolEdge: { value: currentTheme().uCoolEdge.clone() },
  uWarmCore: { value: currentTheme().uWarmCore.clone() },
  uWarmEdge: { value: currentTheme().uWarmEdge.clone() },
  uRippleColor: { value: currentTheme().uRippleColor.clone() },
  uGlowIntensity: { value: currentTheme().uGlowIntensity },
  uEchoBoost: { value: currentTheme().uEchoBoost },
  uBassBoost: { value: 1.0 },
  uTrebleBoost: { value: 1.0 },
  uIdleAmp: { value: 1.0 },
  uDiscR: { value: DISC_RADIUS },
  uRipples: { value: ripples },
};

const material = new THREE.ShaderMaterial({
  uniforms,
  vertexShader,
  fragmentShader,
  transparent: true,
});

/* ---------- 地形 InstancedMesh ---------- */
const barGeo = new THREE.BoxGeometry(BAR_W, 1, BAR_W);
barGeo.translate(0, 0.5, 0);
export const bars = new THREE.InstancedMesh(barGeo, material, COUNT);
bars.frustumCulled = false;
// 非 pillars 模式下隐藏柱子（其他模式由 vizSphere/vizRing/vizParticles 渲染）
if (getVizMode() !== 'pillars') bars.visible = false;
scene.add(bars);

// 初始化每根柱子的位置（圆盘布局）
{
  const tempMatrix = new THREE.Matrix4();
  for (let i = 0; i < discPositions.length; i++) {
    const p = discPositions[i];
    tempMatrix.makeTranslation(p.x, 0.5, p.y);
    bars.setMatrixAt(i, tempMatrix);
  }
  bars.instanceMatrix.needsUpdate = true;
}

/* ---------- 星空背景 ---------- */
const STAR_COUNT = 420;
const starPos = new Float32Array(STAR_COUNT * 3);
for (let i = 0; i < STAR_COUNT; i++) {
  const r = 50 + Math.random() * 60;
  const theta = Math.random() * Math.PI * 2;
  starPos[i * 3] = Math.cos(theta) * r;
  starPos[i * 3 + 1] = Math.random() * 40;
  starPos[i * 3 + 2] = Math.sin(theta) * r;
}
const starGeo = new THREE.BufferGeometry();
starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
const stars = new THREE.Points(
  starGeo,
  new THREE.PointsMaterial({ color: 0xffffff, size: 0.4, transparent: true, opacity: 0.6, sizeAttenuation: true }),
);
scene.add(stars);

export function updateStars(dt: number): void {
  stars.rotation.y += 0.00002 * dt;
}

/** 其他可视化模式（如烟花）可以隐藏这套共享星空，避免和自身夜空打架 */
export function setStarsVisible(v: boolean): void {
  stars.visible = v;
}

/* ---------- 主题切换时更新 uniform ---------- */
// 用户实时调参的覆盖值（undefined = 用主题默认值）
const overrides: { glow?: number; echo?: number; rotation?: number; rippleColor?: THREE.Color } = {};

export function applyThemeToTerrain(): void {
  const t = currentTheme();
  (uniforms.uBaseColor1.value as THREE.Color).copy(t.uBaseColor1);
  (uniforms.uBaseColor2.value as THREE.Color).copy(t.uBaseColor2);
  (uniforms.uFogColor.value as THREE.Color).copy(t.uFogColor);
  (uniforms.uCoolCore.value as THREE.Color).copy(t.uCoolCore);
  (uniforms.uCoolEdge.value as THREE.Color).copy(t.uCoolEdge);
  (uniforms.uWarmCore.value as THREE.Color).copy(t.uWarmCore);
  (uniforms.uWarmEdge.value as THREE.Color).copy(t.uWarmEdge);
  // 涟漪色：优先用户覆盖，否则用主题的 uRippleColor2（保留各主题独有的涟漪色）
  (uniforms.uRippleColor.value as THREE.Color).copy(overrides.rippleColor ?? t.uRippleColor2);
  // 应用用户覆盖值，否则用主题默认值
  uniforms.uGlowIntensity.value = overrides.glow ?? t.uGlowIntensity;
  uniforms.uEchoBoost.value = overrides.echo ?? t.uEchoBoost;
}

/** 实时调整发光强度（0-2） */
export function setGlowOverride(v: number): void {
  overrides.glow = v;
  uniforms.uGlowIntensity.value = v;
}

/** 实时调整水波纹强度（0-1.5） */
export function setEchoOverride(v: number): void {
  overrides.echo = v;
  uniforms.uEchoBoost.value = v;
}

/** 实时调整光波颜色（所有涟漪共用） */
export function setRippleColor2Override(hex: string): void {
  overrides.rippleColor = new THREE.Color(hex);
  (uniforms.uRippleColor.value as THREE.Color).set(hex);
}

/** 实时调整低音强度倍率（0-3） */
export function setBassBoost(v: number): void { uniforms.uBassBoost.value = v; }
/** 实时调整高频强度倍率（0-3） */
export function setTrebleBoost(v: number): void { uniforms.uTrebleBoost.value = v; }
/** 实时调整空闲起伏幅度（0-2） */
export function setIdleAmp(v: number): void { uniforms.uIdleAmp.value = v; }

/** 清除所有覆盖值（恢复主题默认） */
export function clearOverrides(): void {
  overrides.glow = undefined;
  overrides.echo = undefined;
  overrides.rotation = undefined;
  overrides.rippleColor = undefined;
  applyThemeToTerrain();
}

/* ---------- 主更新函数 ---------- */
/**
 * 每帧调用。只更新 uniform，不动矩阵。
 * @param now performance.now()
 * @param dt 帧间隔（毫秒）
 * @param data 音频数据
 */
export function updateTerrain(now: number, _dt: number, data: AudioData): void {
  uniforms.uTime.value = clockTime;
  uniforms.uSubBass.value = data.subBass;
  uniforms.uBass.value = data.bass;
  uniforms.uLowMid.value = data.lowMid;
  uniforms.uMid.value = data.mid;
  uniforms.uHighMid.value = data.highMid;
  uniforms.uPresence.value = data.presence;
  uniforms.uBrilliance.value = data.brilliance;
  uniforms.uAir.value = data.air;
  uniforms.uEnergy.value = data.energy;
  uniforms.uWarmth.value = data.warmth;
  uniforms.uBrightness.value = data.brightness;
  uniforms.uSharpness.value = data.sharpness;
  uniforms.uSmoothness.value = data.smoothness;
  uniforms.uDensity.value = data.density;
}

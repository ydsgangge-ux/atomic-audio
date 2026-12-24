/**
 * vizTron.ts v4 — 《创：战纪》光轮隧道
 *
 * 视觉结构（一层层往里）：
 *   1. 隧道内壁 —— 平底 + 竖墙 + 拱顶的「地铁截面」，沿纵深拉成一条管道。
 *        整条管道只有 1 个 draw call，几何是「截面 × 2 个深度切片」，
 *        所有花纹（纵向肋线 / 横向环带 / 地面网格 / 能量流）都在片元着色器里
 *        按世界坐标算，因此花纹随透视自然收敛，纵深压缩感是真实的。
 *        线宽用 fwidth() 做解析抗锯齿，远处线条自动变宽变暗 → 不闪摩尔纹，
 *        自然糊成「隧道深处的一团光」。
 *   2. 结构环   —— InstancedBufferGeometry，单次绘制。环在纵深里的位置、
 *        拖影、低频胀缩全部由顶点着色器用 uniform 推进，CPU 只写 uniform。
 *        双线框（内细外粗）+ 四角高光 + 沿环旋转的扫描点 = 经典 Tron 光门。
 *   3. 速度线   —— 实例化的径向细条，从灭点朝相机飞散，由高频驱动数量与闪烁。
 *   4. 地平线辉光 —— 灭点处一道横向光带 + 收敛光核，低频脉动。
 *   5. HUD 车头 —— 相机子节点（油箱 / 车把 / 仪表盘），沿用 v2/v3。
 *
 * 音乐联动（全部指数平滑，不抖）：
 *   低频 subBass+bass → 推进速度脉冲、整体亮度、环的粗细与胀缩
 *   中频 mid          → 地面网格 / 肋线亮度、能量流密度
 *   高频 brilliance   → 速度线数量与闪烁频率、环上扫描点的转速
 *
 * 性能取舍：
 *   - 4 个 draw call（内壁 / 环 / 速度线 / 辉光）+ HUD 3 个
 *   - 每帧只写 uniform，不 new 对象、不重建几何、不写实例矩阵
 *   - 环数量 / 速度线数量 / 内壁细分 / 网格密度按 getQuality() 分档
 */
import * as THREE from 'three';
import { scene, camera, dynamicsState } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { getQuality } from './config.js';

export interface TronParams {
  speed: number;        // 基础车速倍率 (0~3)
  glow: number;         // 整体亮度 (0.2~2)
  tunnelWidth: number;  // 隧道宽度 (8~20)
  gridGlow: number;     // 网格 / 肋线亮度 (0.2~2)
  fogDepth: number;     // 雾纵深（越大看得越远）(0.3~2.5)
  reactive: number;     // 音乐响应强度 (0~2)
}

export const VIZ_TRON_PARAMS: TronParams = {
  speed: 1.0,
  glow: 1.0,
  tunnelWidth: 14,
  gridGlow: 1.0,
  fogDepth: 1.0,
  reactive: 1.0,
};

// ── 隧道几何常量 ──
const CENTER_Y   = 3.0;             // 隧道轴线高度 = 相机高度 → 灭点落在画面中央
const HALF_H     = 3.5;             // 隧道半高（底部到轴线的距离）
const CAM_Z      = 8.0;             // 相机 z（本模式相机由自己控制）
const TUNNEL_LEN = 160;             // 纵深，同时也是环 / 网格的循环周期
const STREAK_SPAN = TUNNEL_LEN / 4; // 速度线循环周期（必须整除 TUNNEL_LEN，否则取模处会跳变）
const INNER_SCALE = 0.90;           // 结构环内缘相对截面轮廓的收缩比

// ── 画质分档：低档也要能跑起来 ──
interface TronQuality {
  ringCount: number;    // 纵深里同时在飞的环数
  trailLayers: number;  // 每个环的拖影层数
  sectionSeg: number;   // 截面细分（内壁 + 环共用）
  streaks: number;      // 速度线实例上限
  longCount: number;    // 绕截面一圈的纵向肋线条数（必须整数 → 闭合无缝）
  bandCount: number;    // 纵深方向横向环带总数（整数 → 取模滚动无缝）
}

const TRON_QUALITY: Record<string, TronQuality> = {
  low:     { ringCount: 10, trailLayers: 1, sectionSeg: 72,  streaks: 30,  longCount: 18, bandCount: 44 },
  medium:  { ringCount: 15, trailLayers: 2, sectionSeg: 96,  streaks: 54,  longCount: 24, bandCount: 60 },
  high:    { ringCount: 21, trailLayers: 2, sectionSeg: 128, streaks: 84,  longCount: 30, bandCount: 76 },
  ultra:   { ringCount: 27, trailLayers: 3, sectionSeg: 156, streaks: 116, longCount: 36, bandCount: 92 },
  insane:  { ringCount: 33, trailLayers: 3, sectionSeg: 184, streaks: 148, longCount: 42, bandCount: 108 },
};

let quality: TronQuality = TRON_QUALITY.high;

// ── 场景节点 ──
let group: THREE.Group | null = null;     // 世界节点：隧道 / 结构环 / 速度线 / 辉光
let bikeGroup: THREE.Group | null = null; // 相机子节点：HUD 车头

// ── 材质引用（uniform 更新 / 主题切换用）──
let wallMat: THREE.ShaderMaterial | null = null;
let shellMat: THREE.ShaderMaterial | null = null;
let ringMat: THREE.ShaderMaterial | null = null;
let streakMat: THREE.ShaderMaterial | null = null;
let coreMat: THREE.ShaderMaterial | null = null;
let handleMats: THREE.ShaderMaterial[] = [];
let tankMat: THREE.ShaderMaterial | null = null;
let dashMat: THREE.ShaderMaterial | null = null;

// ── 运动状态 ──
let scrollOffset = 0;   // 已行进距离（世界单位，按 TUNNEL_LEN 取模）
let travelSpeed = 0;    // 当前行进速度（世界单位 / 秒）
let smoothBass = 0;
let smoothMid = 0;
let smoothHigh = 0;
let kickShake = 0;
let prevBass = 0;

// 主题调色（init / applyTheme 时算好，避免每帧 new Color）
const palette = {
  c1: new THREE.Color(0.35, 0.88, 1.0),  // 近处主色
  c2: new THREE.Color(0.10, 0.45, 1.0),  // 远处冷色
  c3: new THREE.Color(0.65, 1.0, 0.95),  // 能量 / 高光强调色
  shell: new THREE.Color(0.02, 0.03, 0.05), // 外壳内胆（极暗）
};

// =================================================================
//  GLSL
// =================================================================

/** 世界坐标 vertex shader（隧道外壳用） */
const worldVS = /* glsl */`
varying vec2 vUv;
varying vec3 vWorldPos;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

/** UV-only vertex shader（HUD / 辉光面片用） */
const uvVS = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

// ── 隧道内壁 ──
const wallVS = /* glsl */`
uniform float uCamZ;
varying vec2  vUv;
varying vec3  vWorldPos;
varying float vDepth;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vDepth = uCamZ - wp.z;                 // 相机前方距离（负 = 在相机后面）
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const wallFS = /* glsl */`
precision highp float;

uniform float uTime;
uniform float uScroll;
uniform float uLen;
uniform float uBass;
uniform float uMid;
uniform float uHigh;
uniform float uGlow;
uniform float uGrid;
uniform float uFog;
uniform float uSpeed;
uniform float uBandDensity;
uniform float uLongCount;
uniform float uCenterY;
uniform float uHalfH;
uniform float uHalfW;
uniform vec3  uColor1;
uniform vec3  uColor2;
uniform vec3  uColor3;

varying vec2  vUv;
varying vec3  vWorldPos;
varying float vDepth;

/**
 * 一条发光细线。coord 以「格」为单位，aa 是该坐标系的像素导数。
 * 线宽小于一个像素时自动加宽并按比例变暗（能量守恒），
 * 于是远处不会闪摩尔纹，只会自然糊成光雾。
 * 芯（core）刻意压一档、晕（halo）留一点 —— 出「青色芯 + 柔和晕」而不是纯白实心。
 */
float tronLine(float coord, float halfW, float aa) {
  float d = abs(fract(coord + 0.5) - 0.5);
  float w = max(halfW, aa * 0.8);
  float core = 1.0 - smoothstep(0.0, w, d);
  float halo = 1.0 - smoothstep(0.0, w * 6.0, d);
  float e = halfW / w;
  return core * e * 0.85 + halo * 0.22 * e;
}

/** 软饱和：峰值软压到 k 以内，低亮度基本保持线性（不做纯白烧屏） */
vec3 softCap(vec3 c, float k) {
  return k * (1.0 - exp(-max(c, 0.0) / k));
}

void main() {
  float depth = vDepth;
  float t = clamp(depth / uLen, 0.0, 1.0);

  // ── 纵向肋线：绕截面均布（整数条 → 首尾闭合无缝）──
  float uc  = vUv.x * uLongCount;
  float auc = fwidth(uc) + 1e-5;
  float rib  = tronLine(uc, 0.022, auc);              // 细肋
  float ribM = tronLine(uc / 5.0, 0.008, auc / 5.0);  // 每 5 条一根主肋

  // ── 横向环带：随行进距离滚动（z - scroll → 朝相机推进）──
  float zc  = (vWorldPos.z - uScroll) * uBandDensity;
  float azc = fwidth(zc) + 1e-5;
  float band  = tronLine(zc, 0.020, azc);
  float bandM = tronLine(zc / 4.0, 0.008, azc / 4.0);

  // ── 地板权重：地面是满网格，越往拱顶越克制（Tron 的通道感全靠这块地）──
  float up = clamp((vWorldPos.y - (uCenterY - uHalfH)) / (2.0 * uHalfH), 0.0, 1.0);
  float floorW = 1.0 - 0.78 * smoothstep(0.10, 0.72, up);
  // 侧壁：靠墙处稍微偏暖，形成一条若有若无的边缘高光
  float sideW = smoothstep(0.62, 1.0, abs(vWorldPos.x) / max(uHalfW, 0.001));

  float grid = (rib * 0.75 + ribM * 1.15 + band * 0.50 + bandM * 0.85) * floorW;

  // ── 能量流：沿肋线高速奔向相机的亮头（中频驱动）──
  float flow = fract(zc * 0.55 - uTime * (0.5 + uSpeed * 1.6));
  float head = pow(flow, 24.0);
  float energy = head * (rib * 0.9 + ribM * 0.55) * (0.30 + uMid * 1.9);

  // ── 体积雾：近处清晰，远处衰减并融入光雾（uFog 越大看得越远）──
  float fogK  = 0.012 / max(uFog, 0.2);
  float fog   = exp(-max(depth, 0.0) * fogK);
  float nearF = smoothstep(-3.0, 4.0, depth);
  float farF  = 1.0 - smoothstep(uLen * 0.60, uLen * 0.96, depth);

  // ── 配色：近处主色 → 远处深冷 → 侧壁偏暖 ──
  vec3 base = mix(uColor1, uColor2, smoothstep(0.0, 0.70, t));
  base = mix(base, uColor3, sideW * 0.18);

  float lines = grid * (0.62 + uBass * 0.85 + uSpeed * 0.28);

  // 增益 1.0：网格是"骨架"，峰值交给软饱和压住，避免整屏烧白
  vec3 col = base * lines * uGlow * uGrid;
  col += uColor3 * energy * uGlow * 0.55;
  col += base * pow(t, 2.5) * 0.12;              // 纵深里的一点自发光
  col += uColor2 * pow(t, 4.0) * uHigh * 0.07;   // 高频：远处空气里的细碎电光

  col *= fog * nearF * farF;

  // 加性混合：衰减、软饱和全部放在 RGB 里，alpha 给 1
  gl_FragColor = vec4(softCap(col, 1.60), 1.0);
}`;

// ── 结构环（实例化，纵深循环全在顶点着色器里完成）──
const ringVS = /* glsl */`
uniform float uCamZ;
uniform float uLen;
uniform float uScroll;
uniform float uTrailGap;
uniform float uPulse;
attribute float aPhase;   // 环的基础循环相位 0~1
attribute float aTrail;   // 拖影层序号 0/1/2
attribute float aSeed;    // 每环随机种子
varying vec2  vRingUv;
varying float vDepth;
varying float vAlpha;
varying float vSeed;

void main() {
  vRingUv = uv;
  vSeed = aSeed;

  // 相位随行进距离推进：uScroll 增大 → 相位减小 → 环朝相机飞来
  float phase = fract(aPhase - uScroll / uLen);
  float z = uCamZ + 2.5 - phase * uLen;
  z -= aTrail * uTrailGap;                       // 拖影层叠在主环后面（更远）

  vDepth = uCamZ - z;

  // 近端淡出（避免贴脸糊屏）+ 远端淡出（避免凭空出现），拖影层再乘透明度
  float nearF = smoothstep(-3.0, 10.0, vDepth);
  float farF  = 1.0 - smoothstep(uLen * 0.55, uLen * 0.95, vDepth);
  // 纵深层次：越远的环越暗（否则整屏一个亮度，没有雾感）
  float distFade = exp(-max(vDepth, 0.0) * 0.0095);
  float trailFade = aTrail < 0.5 ? 1.0 : (aTrail < 1.5 ? 0.40 : 0.16);
  vAlpha = nearF * farF * distFade * trailFade;

  // 低频：环整体轻微胀缩，每环按种子错开 → 层层推进的冲击波
  float pulse = uPulse * (0.55 + 0.45 * sin(aSeed * 6.28318 + 1.5708));
  vec3 p = position * vec3(1.0 + pulse, 1.0 + pulse, 1.0);
  p.z = z;
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(p, 1.0);
}`;

const ringFS = /* glsl */`
precision highp float;
uniform float uTime;
uniform float uBass;
uniform float uHigh;
uniform float uGlow;
uniform float uGrid;
uniform float uThick;
uniform float uLen;
uniform vec3  uColor1;
uniform vec3  uColor2;
varying vec2  vRingUv;
varying float vDepth;
varying float vAlpha;
varying float vSeed;

/** 带宽方向剖面上的一条线：v 是横跨带宽的坐标（0 内缘 → 1 外缘） */
float frameLine(float v, float center, float halfW, float aa) {
  float w = max(halfW, aa * 0.9);
  float d = abs(v - center);
  float core = 1.0 - smoothstep(0.0, w, d);
  float halo = 1.0 - smoothstep(0.0, w * 5.0, d);
  return core * 0.9 + halo * 0.18;
}

/** 软饱和：峰值软压到 k 以内，避免最亮的环被 bloom 烧成纯白 */
vec3 softCap(vec3 c, float k) {
  return k * (1.0 - exp(-max(c, 0.0) / k));
}

void main() {
  float across = vRingUv.x;
  float aa = fwidth(across) + 1e-5;

  // 双线框：内细外粗，低频时整体变粗（脉冲感）
  float innerL = frameLine(across, 0.14, 0.030 + uThick * 0.045, aa);
  float outerL = frameLine(across, 0.86, 0.045 + uThick * 0.060, aa);
  float frame  = innerL * 0.75 + outerL * 1.15;

  // 沿环周向：四角更亮（拱顶与墙角的结构感）+ 高速旋转的扫描点
  float ang = vRingUv.y * 6.28318;
  float corner = pow(abs(cos(ang * 2.0)), 8.0);
  float scan = pow(0.5 + 0.5 * sin(ang * 3.0 - uTime * (1.6 + uHigh * 7.0) + vSeed * 6.28318), 18.0);

  float t = clamp(vDepth / uLen, 0.0, 1.0);
  vec3 col = mix(uColor1, uColor2, smoothstep(0.0, 0.65, t));
  col *= (0.70 + uBass * 0.62) * uGlow * uGrid * (0.85 + corner * 0.35);

  float mask = frame * (0.45 + corner * 0.70) + scan * uHigh * 0.60;
  // 强度全放在 RGB，alpha 固定 1：这样软饱和能精确控峰值（gain 是"上软饱和前"的增益）
  vec3 rgb = softCap(col * mask * vAlpha * 2.20, 1.60);
  gl_FragColor = vec4(rgb, 1.0);
}`;

// ── 速度线（径向飞散的细条，单次实例化绘制）──
const streakVS = /* glsl */`
uniform float uCamZ;
uniform float uScroll;
uniform float uSpan;
uniform float uCenterY;
uniform float uSpeed;
uniform float uTime;
uniform float uHigh;
uniform float uDensity;

attribute float aAngle;    // 径向角度
attribute float aRadius;   // 距隧道轴线的半径
attribute float aPhase;    // 循环相位
attribute float aLen;      // 长度倍率
attribute float aWidth;    // 宽度（世界单位）
attribute float aSeed;     // 随机种子

varying vec2  vUv;
varying float vAlpha;
varying float vSeed;

void main() {
  vUv = uv;
  vSeed = aSeed;
  vAlpha = 0.0;

  // 密度门控：aSeed 落在 [0, uDensity] 的实例才出现（高频越强，线越多）
  if (aSeed > uDensity) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  float t = fract(aPhase - uScroll / uSpan);
  float z = uCamZ + 4.0 - t * uSpan;
  float depth = uCamZ - z;

  // 贴近相机时淡出（别糊脸），出生点也淡入（别凭空冒出来）
  float nearF  = smoothstep(2.5, 7.0, depth);
  float spawnF = 1.0 - smoothstep(uSpan * 0.60, uSpan * 0.95, depth);
  // 高频：每条线按自己的频率闪
  float flick = 0.55 + 0.45 * sin(uTime * (5.0 + uHigh * 22.0) + aSeed * 50.0);
  vAlpha = nearF * spawnF * flick;

  // 径向细条：长轴指向灭点方向 → 屏幕上就是一条朝外射的速度线
  vec3 radial  = vec3(cos(aAngle), sin(aAngle), 0.0);
  vec3 tangent = vec3(-sin(aAngle), cos(aAngle), 0.0);
  float len = aLen * (1.2 + uSpeed * 2.6);

  vec3 world = vec3(0.0, uCenterY, z)
             + radial  * (aRadius + position.x * len)
             + tangent * (position.y * aWidth);

  gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(world, 1.0);
}`;

const streakFS = /* glsl */`
precision highp float;
uniform float uGlow;
uniform float uGrid;
uniform vec3  uColor1;
uniform vec3  uColor3;
varying vec2  vUv;
varying float vAlpha;
varying float vSeed;

/** 软饱和：峰值软压到 k 以内 */
vec3 softCap(vec3 c, float k) {
  return k * (1.0 - exp(-max(c, 0.0) / k));
}

void main() {
  // 沿长度方向两头收口，中间最亮
  float along  = vUv.x;
  float taper  = smoothstep(0.0, 0.30, along) * (1.0 - smoothstep(0.55, 1.0, along));
  float across = pow(1.0 - abs(vUv.y * 2.0 - 1.0), 2.0);
  vec3 col = mix(uColor1, uColor3, clamp(0.45 + 0.35 * sin(vSeed * 40.0), 0.0, 1.0));
  // 强度放 RGB、alpha 固定 1；软饱和保证不会有一根线烧成纯白
  vec3 rgb = softCap(col * uGlow * uGrid * 1.40 * taper * across * vAlpha, 1.60);
  gl_FragColor = vec4(rgb, 1.0);
}`;

// ── 地平线辉光（灭点处的收敛光带）──
const coreFS = /* glsl */`
precision highp float;
uniform float uTime;
uniform float uBass;
uniform float uGlow;
uniform vec3  uColor1;
uniform vec3  uColor2;
varying vec2 vUv;

/** 软饱和：峰值软压到 k 以内 */
vec3 softCap(vec3 c, float k) {
  return k * (1.0 - exp(-max(c, 0.0) / k));
}

void main() {
  // 直接在「世界偏移」里算光斑：面片 42×26，vUv-0.5 乘回去就是相对灭点的世界距离。
  // 这样光斑在面片边缘必然衰减到 0，不会出现矩形硬边（外壳收口处也不会露出切割线）。
  vec2 w = (vUv - 0.5) * vec2(42.0, 26.0);

  float r = length(w * vec2(1.0, 1.5));
  float core = exp(-r * r * 0.045);            // 收敛光核（半径 ≈ 4 世界单位）
  float halo = exp(-r * r * 0.012) * 0.25;     // 外扩光晕
  // 横向光带：地面网格与远处收敛成的那道地平线
  float bar = exp(-pow(w.y * 1.6, 2.0)) * exp(-pow(w.x * 0.22, 4.0));

  vec3 col = uColor1 * (core * 1.05 + halo * 0.85)
           + uColor2 * bar * 0.60
           + mix(uColor2, vec3(1.0), 0.4) * core * 0.34;
  col *= 0.80 + uBass * 0.35;
  // 收边：保证面片边缘彻底归零
  col *= (1.0 - smoothstep(0.34, 0.50, abs(vUv.x - 0.5))) * (1.0 - smoothstep(0.34, 0.50, abs(vUv.y - 0.5)));
  gl_FragColor = vec4(softCap(col * uGlow, 1.60), 1.0);
}`;

// ── 隧道外壳（不透明的极暗内胆，把背景挡在隧道外面）──
const shellFS = /* glsl */`
precision highp float;
uniform vec3  uColor;
uniform float uCenterY;
uniform float uHalfH;
varying vec2 vUv;
varying vec3 vWorldPos;

void main() {
  // 极暗的内胆 + 极轻的上下渐变：地面略亮、拱顶更暗，给隧道"闭塞感"分层
  float up = clamp((vWorldPos.y - (uCenterY - uHalfH)) / (2.0 * uHalfH), 0.0, 1.0);
  vec3 col = uColor * (1.30 - 0.85 * up);
  gl_FragColor = vec4(col, 1.0);
}`;

// ── HUD: 油箱顶面（倾斜梯形，中央棱线发光，两侧速度条纹）──
const tankFS = /* glsl */`
precision highp float;
uniform float uTime;
uniform float uSpeed;
uniform float uBass;
uniform vec3  uColor1;
uniform vec3  uColor2;
uniform float uGlow;
varying vec2 vUv;

void main() {
  float y  = vUv.y;                     // 0 = 近（画面下）→ 1 = 远
  float cx = abs(vUv.x - 0.5);

  // 梯形轮廓：近宽远窄，四边全部软收边 —— 任何方向都不会出现矩形硬边或"平板"
  float halfW = mix(0.46, 0.26, y);
  float edgeX = smoothstep(halfW, halfW - 0.15, cx);
  float edgeY = smoothstep(0.0, 0.18, y) * (1.0 - smoothstep(0.60, 0.95, y));
  float shape = edgeX * edgeY;
  if (shape < 0.01) discard;

  // 中央棱线 + 两侧流动条纹（都锁在轮廓内，两端自然衰减）
  float ridge = smoothstep(0.020, 0.0, cx) * shape;

  float stripe = smoothstep(0.013, 0.0, abs(cx - 0.24)) * shape;
  float flow   = fract(y * 2.6 - uTime * uSpeed * 1.5);
  stripe *= smoothstep(0.30, 0.0, flow) * (0.30 + 0.70 * edgeY);

  vec3 col  = vec3(0.030, 0.040, 0.070) * shape;
  col += uColor2 * 0.10 * shape;
  col += uColor1 * ridge  * uGlow * 1.10;
  col += uColor1 * stripe * uGlow * 1.50;
  col *= 1.0 + uBass * 0.22;

  // 半透明但不板结：底色最多 42%，并且边缘已归零
  float alpha = clamp(shape * 0.42 + ridge * 0.45 + stripe * 0.45, 0.0, 0.85);
  if (alpha < 0.01) discard;
  gl_FragColor = vec4(col, alpha);
}`;

// ── HUD: 仪表盘（速度计 + 指针）──
const dashFS = /* glsl */`
precision highp float;
uniform float uTime;
uniform float uSpeed;
uniform float uBass;
uniform vec3  uColor1;
uniform vec3  uColor2;
uniform float uGlow;
varying vec2 vUv;

void main() {
  vec2  c = vUv - 0.5;
  float d = length(c);
  if (d > 0.5) discard;

  float angle = atan(c.y, c.x);

  float ring = smoothstep(0.025, 0.0, abs(d - 0.46));
  float fill = smoothstep(0.44, 0.42, d) * 0.2;

  float speedAngle = (-3.14159 * 0.75) + clamp(uSpeed, 0.0, 1.0) * 1.5 * 3.14159;
  float diff = mod(angle - speedAngle + 6.28318 * 2.0, 6.28318);
  if (diff > 3.14159) diff = 6.28318 - diff;
  float needle = smoothstep(0.055, 0.01, diff)
    * smoothstep(0.46, 0.22, d)
    * smoothstep(0.04,  0.12, d);

  float tickAngle = mod((angle + 3.14159) / 3.14159 * 6.0, 1.0);
  float tick = smoothstep(0.04, 0.0, min(tickAngle, 1.0 - tickAngle))
    * smoothstep(0.022, 0.0, abs(d - 0.38)) * 0.65;

  vec3 col  = uColor2 * fill;
  col += uColor1 * ring   * uGlow;
  col += uColor1 * needle * uGlow * 1.9;
  col += uColor2 * tick   * 0.55;
  col *= 1.0 + uBass * 0.4;

  float alpha = max(ring, max(fill * 0.8, max(needle, tick)));
  gl_FragColor = vec4(col, alpha);
}`;

// ── HUD: 车把（TubeGeometry 用的 shader）──
const handleVS = /* glsl */`
varying vec3 vNormal;
varying vec3 vView;
varying vec2 vUv;
void main() {
  vUv     = uv;
  vNormal = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vView   = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}`;

const handleFS = /* glsl */`
precision highp float;
uniform float uTime;
uniform float uSpeed;
uniform float uBass;
uniform vec3  uColor1;
uniform float uGlow;
varying vec3 vNormal;
varying vec3 vView;
varying vec2 vUv;

void main() {
  float rim  = pow(1.0 - max(dot(vNormal, vView), 0.0), 2.2);
  float flow = fract(vUv.x - uTime * uSpeed * 0.38);
  float flowG = pow(1.0 - flow, 3.0) * 0.55;
  vec3 col = vec3(0.038, 0.046, 0.08);
  col += uColor1 * rim   * uGlow;
  col += uColor1 * flowG * uGlow;
  col *= 1.0 + uBass * 0.28;
  gl_FragColor = vec4(col, 1.0);
}`;

// =================================================================
//  几何构建
// =================================================================

/**
 * 生成隧道截面轮廓：平底 + 竖墙 + 半椭圆拱顶（地铁截面），
 * 再按弧长均匀重采样，使 uv.x 与真实弧长成正比 →
 * 纵向肋线绕一圈的间距是均匀的，不会被拉伸。
 */
function buildSectionProfile(a: number, b: number, seg: number): Float32Array {
  const archC = -b + 2 * b * 0.42;   // 起拱线高度
  const raw: number[] = [];
  const push = (x: number, y: number) => { raw.push(x, y); };

  const FL = 20, WL = 10, AL = 72;
  // 地板（左 → 右）
  for (let i = 0; i < FL; i++) { const t = i / FL; push(-a + 2 * a * t, -b); }
  // 右墙（下 → 上）
  for (let i = 0; i < WL; i++) { const t = i / WL; push(a, -b + (archC + b) * t); }
  // 拱顶（右 → 左，半椭圆）
  const ry = b - archC;
  for (let i = 0; i < AL; i++) {
    const th = (i / AL) * Math.PI;
    push(a * Math.cos(th), archC + ry * Math.sin(th));
  }
  // 左墙（上 → 下）
  for (let i = 0; i < WL; i++) { const t = i / WL; push(-a, archC - (archC + b) * t); }

  // 弧长表（闭合）
  const n = raw.length / 2;
  const cum = new Float32Array(n + 1);
  let total = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    total += Math.hypot(raw[j * 2] - raw[i * 2], raw[j * 2 + 1] - raw[i * 2 + 1]);
    cum[i + 1] = total;
  }

  // 均匀重采样（最后一个点回到起点，保证闭合）
  const out = new Float32Array((seg + 1) * 2);
  let k = 0;
  for (let i = 0; i <= seg; i++) {
    const target = (i / seg) * total;
    while (k < n - 1 && cum[k + 1] < target) k++;
    const segLen = cum[k + 1] - cum[k];
    const f = segLen > 1e-6 ? (target - cum[k]) / segLen : 0;
    const j = (k + 1) % n;
    out[i * 2]     = raw[k * 2]     + (raw[j * 2]     - raw[k * 2])     * f;
    out[i * 2 + 1] = raw[k * 2 + 1] + (raw[j * 2 + 1] - raw[k * 2 + 1]) * f;
  }
  return out;
}

/**
 * 隧道内壁：沿截面轮廓扫出的管体。
 * 纵深方向不需要细分 —— 所有花纹都在片元着色器里按世界坐标算，
 * 透视本身就会把它们压到灭点上。
 */
function makeWallGeometry(profile: Float32Array, zNear: number, zFar: number): THREE.BufferGeometry {
  const seg = profile.length / 2 - 1;
  const pos = new Float32Array((seg + 1) * 2 * 3);
  const uv = new Float32Array((seg + 1) * 2 * 2);
  const idx = new Uint16Array(seg * 6);

  for (let i = 0; i <= seg; i++) {
    const x = profile[i * 2];
    const y = profile[i * 2 + 1];
    const v = i * 2;
    pos[v * 3] = x;     pos[v * 3 + 1] = y;     pos[v * 3 + 2] = zNear;
    pos[v * 3 + 3] = x; pos[v * 3 + 4] = y;     pos[v * 3 + 5] = zFar;
    uv[v * 2] = i / seg;     uv[v * 2 + 1] = 0;
    uv[v * 2 + 2] = i / seg; uv[v * 2 + 3] = 1;
  }
  for (let i = 0; i < seg; i++) {
    const v = i * 2;
    const o = i * 6;
    idx[o] = v; idx[o + 1] = v + 2; idx[o + 2] = v + 1;
    idx[o + 3] = v + 1; idx[o + 4] = v + 2; idx[o + 5] = v + 3;
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  return g;
}

/**
 * 结构环：与内壁同一条截面轮廓，取 INNER_SCALE~1.0 的一圈细带。
 * uv.x 编码带宽方向（0 内缘 → 1 外缘），uv.y 编码绕环角度。
 * 环在纵深里的位置由顶点着色器算，所以几何静止、可被实例化复用。
 */
function makeRingGeometry(profile: Float32Array): THREE.InstancedBufferGeometry {
  const seg = profile.length / 2 - 1;
  const pos = new Float32Array((seg + 1) * 2 * 3);
  const uv = new Float32Array((seg + 1) * 2 * 2);
  const idx = new Uint16Array(seg * 6);

  for (let i = 0; i <= seg; i++) {
    const t = i / seg;
    const xi = profile[i * 2]     * INNER_SCALE;
    const yi = profile[i * 2 + 1] * INNER_SCALE;
    const xo = profile[i * 2];
    const yo = profile[i * 2 + 1];
    const v = i * 2;
    pos[v * 3] = xi;     pos[v * 3 + 1] = yi;     pos[v * 3 + 2] = 0;
    pos[v * 3 + 3] = xo; pos[v * 3 + 4] = yo;     pos[v * 3 + 5] = 0;
    uv[v * 2] = 0;       uv[v * 2 + 1] = t;
    uv[v * 2 + 2] = 1;   uv[v * 2 + 3] = t;
  }
  for (let i = 0; i < seg; i++) {
    const v = i * 2;
    const o = i * 6;
    idx[o] = v; idx[o + 1] = v + 2; idx[o + 2] = v + 1;
    idx[o + 3] = v + 1; idx[o + 4] = v + 2; idx[o + 5] = v + 3;
  }

  const total = quality.ringCount * quality.trailLayers;
  const aPhase = new Float32Array(total);
  const aTrail = new Float32Array(total);
  const aSeed  = new Float32Array(total);
  let k = 0;
  for (let i = 0; i < quality.ringCount; i++) {
    const seed = Math.random();
    for (let t = 0; t < quality.trailLayers; t++) {
      aPhase[k] = i / quality.ringCount;
      aTrail[k] = t;
      aSeed[k]  = seed;
      k++;
    }
  }

  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.setAttribute('aPhase', new THREE.InstancedBufferAttribute(aPhase, 1));
  g.setAttribute('aTrail', new THREE.InstancedBufferAttribute(aTrail, 1));
  g.setAttribute('aSeed',  new THREE.InstancedBufferAttribute(aSeed, 1));
  g.instanceCount = total;
  return g;
}

/** 速度线：一堆实例化的径向细条，位置 / 长度全在顶点着色器里算 */
function makeStreakGeometry(count: number): THREE.InstancedBufferGeometry {
  const base = new THREE.PlaneGeometry(1, 1);

  const aAngle  = new Float32Array(count);
  const aRadius = new Float32Array(count);
  const aPhase  = new Float32Array(count);
  const aLen    = new Float32Array(count);
  const aWidth  = new Float32Array(count);
  const aSeed   = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    aAngle[i]  = Math.random() * Math.PI * 2;
    aRadius[i] = 1.0 + Math.pow(Math.random(), 0.75) * 4.6;  // 偏通道中也别贴壁
    aPhase[i]  = Math.random();
    aLen[i]    = 0.55 + Math.random() * 0.9;
    aWidth[i]  = 0.018 + Math.random() * 0.05;
    aSeed[i]   = Math.random();
  }

  const g = new THREE.InstancedBufferGeometry();
  g.index = base.index;
  g.setAttribute('position', base.getAttribute('position'));
  g.setAttribute('uv', base.getAttribute('uv'));
  g.setAttribute('aAngle',  new THREE.InstancedBufferAttribute(aAngle, 1));
  g.setAttribute('aRadius', new THREE.InstancedBufferAttribute(aRadius, 1));
  g.setAttribute('aPhase',  new THREE.InstancedBufferAttribute(aPhase, 1));
  g.setAttribute('aLen',    new THREE.InstancedBufferAttribute(aLen, 1));
  g.setAttribute('aWidth',  new THREE.InstancedBufferAttribute(aWidth, 1));
  g.setAttribute('aSeed',   new THREE.InstancedBufferAttribute(aSeed, 1));
  g.instanceCount = count;
  return g;
}

/** 一侧车把（CatmullRomCurve3 + TubeGeometry） */
function makeHandlebar(
  side: number,
  c1: THREE.Color,
  glow: number
): { mesh: THREE.Mesh; mat: THREE.ShaderMaterial } {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:  { value: 0 },
      uSpeed: { value: 0 },
      uBass:  { value: 0 },
      uColor1:{ value: c1.clone() },
      uGlow:  { value: glow },
    },
    vertexShader:   handleVS,
    fragmentShader: handleFS,
    transparent: false,
    depthWrite: true,
  });

  // 从中央向外侧弯曲，略微向前倾（驾驶者视角）
  const s = side;
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(s * 0.11,  0.0,   0.0),
    new THREE.Vector3(s * 0.28,  0.022, -0.042),
    new THREE.Vector3(s * 0.44,  0.030, -0.082),
    new THREE.Vector3(s * 0.60,  0.010, -0.165),
    new THREE.Vector3(s * 0.72, -0.032, -0.248),
  ]);
  const geo  = new THREE.TubeGeometry(curve, 14, 0.024, 8, false);
  const mesh = new THREE.Mesh(geo, mat);
  return { mesh, mat };
}

/** 所有世界 + HUD 材质（glow / 主题切换时统一遍历） */
function allMats(): THREE.ShaderMaterial[] {
  return [wallMat, shellMat, ringMat, streakMat, coreMat, ...handleMats, tankMat, dashMat]
    .filter((m): m is THREE.ShaderMaterial => !!m);
}

/**
 * 主题配色：主色取主题冷核心色，远处偏向深冷青（Tron 的隧道深处永远是青蓝），
 * 强调色取暖核心色 —— 这样默认的青白主题就是标准 Tron，而别的主题也能染色。
 */
function computePalette(): void {
  const theme = currentTheme();
  const cool = theme.uCoolCore;
  const edge = theme.uCoolEdge;
  const warm = theme.uWarmCore;

  // 归一化到「最亮通道 = 1」，避免暗主题把线条压得看不见
  const vivid = (c: THREE.Color, k: number, out: THREE.Color) => {
    const m = Math.max(c.r, c.g, c.b, 1e-4);
    out.setRGB(c.r * k / m, c.g * k / m, c.b * k / m);
    return out;
  };

  vivid(cool, 1.00, palette.c1);
  // 远处：主题冷边缘色往青蓝拉一点
  vivid(edge, 0.95, palette.c2);
  palette.c2.lerp(new THREE.Color(0.12, 0.62, 1.0), 0.35);
  // 强调：主题暖核心色
  vivid(warm, 1.00, palette.c3);

  // 外壳内胆：主题背景色压到极暗（0.006~0.06），带一点点冷色倾向
  palette.shell.copy(theme.uBaseColor1).multiplyScalar(2.4);
  palette.shell.lerp(palette.c2, 0.05);
  palette.shell.r = Math.min(0.06, Math.max(0.006, palette.shell.r));
  palette.shell.g = Math.min(0.06, Math.max(0.006, palette.shell.g));
  palette.shell.b = Math.min(0.06, Math.max(0.008, palette.shell.b));
}

// =================================================================
//  init
// =================================================================
export function initVizTron(): void {
  disposeVizTron();

  quality = TRON_QUALITY[getQuality()] ?? TRON_QUALITY.high;
  computePalette();

  const glowV  = VIZ_TRON_PARAMS.glow;
  const gridV  = VIZ_TRON_PARAMS.gridGlow;
  const fogV   = VIZ_TRON_PARAMS.fogDepth;
  const halfW  = VIZ_TRON_PARAMS.tunnelWidth / 2;

  const profile = buildSectionProfile(halfW, HALF_H, quality.sectionSeg);
  const bandDensity = quality.bandCount / TUNNEL_LEN;

  // ── 世界场景组 ──
  group = new THREE.Group();
  scene.add(group);

  // ──────────────────────────────────────────────────────────────
  //  1. 隧道内壁：地面满网格 + 竖墙肋线 + 拱顶横向环带
  // ──────────────────────────────────────────────────────────────
  wallMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:        { value: 0 },
      uScroll:      { value: 0 },
      uCamZ:        { value: CAM_Z },
      uLen:         { value: TUNNEL_LEN },
      uBass:        { value: 0 },
      uMid:         { value: 0 },
      uHigh:        { value: 0 },
      uGlow:        { value: glowV },
      uGrid:        { value: gridV },
      uFog:         { value: fogV },
      uSpeed:       { value: 0 },
      uBandDensity: { value: bandDensity },
      uLongCount:   { value: quality.longCount },
      uCenterY:     { value: CENTER_Y },
      uHalfH:       { value: HALF_H },
      uHalfW:       { value: halfW },
      uColor1:      { value: palette.c1.clone() },
      uColor2:      { value: palette.c2.clone() },
      uColor3:      { value: palette.c3.clone() },
    },
    vertexShader: wallVS,
    fragmentShader: wallFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  // zNear 放到相机后面 2.5 单位，避免相机前后出现管道截口
  const wallGeo = makeWallGeometry(profile, CAM_Z + 2.5, CAM_Z + 2.5 - TUNNEL_LEN);

  // ──────────────────────────────────────────────────────────────
  //  1.0 隧道外壳（不透明极暗内胆，与内壁共用同一份几何，外扩 4%）
  //      作用：把星空 / clearColor 挡在隧道之外，拱顶与四角不会"露天"；
  //      它先写深度，所有加性光效都在它里面，所以互相不打架。
  // ──────────────────────────────────────────────────────────────
  shellMat = new THREE.ShaderMaterial({
    uniforms: {
      uColor:   { value: palette.shell.clone() },
      uCenterY: { value: CENTER_Y },
      uHalfH:   { value: HALF_H },
    },
    vertexShader: worldVS,
    fragmentShader: shellFS,
    transparent: false,
    depthWrite: true,
    side: THREE.DoubleSide,
  });
  const shellMesh = new THREE.Mesh(wallGeo, shellMat);
  shellMesh.position.y = CENTER_Y;
  shellMesh.scale.set(1.04, 1.04, 1.0);   // 只把截面外扩，别动深度切片
  shellMesh.frustumCulled = false;
  group.add(shellMesh);

  const wallMesh = new THREE.Mesh(wallGeo, wallMat);
  wallMesh.position.y = CENTER_Y;
  wallMesh.frustumCulled = false;
  group.add(wallMesh);

  // ──────────────────────────────────────────────────────────────
  //  2. 结构环（实例化：纵深循环 + 拖影 + 脉冲全在 GPU 上）
  // ──────────────────────────────────────────────────────────────
  ringMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:     { value: 0 },
      uCamZ:     { value: CAM_Z },
      uLen:      { value: TUNNEL_LEN },
      uScroll:   { value: 0 },
      uTrailGap: { value: 0.6 },
      uPulse:    { value: 0 },
      uThick:    { value: 0 },
      uBass:     { value: 0 },
      uHigh:     { value: 0 },
      uGlow:     { value: glowV },
      uGrid:     { value: gridV },
      uColor1:   { value: palette.c1.clone() },
      uColor2:   { value: palette.c2.clone() },
    },
    vertexShader: ringVS,
    fragmentShader: ringFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const ringMesh = new THREE.Mesh(makeRingGeometry(profile), ringMat);
  ringMesh.position.y = CENTER_Y;
  ringMesh.frustumCulled = false;
  group.add(ringMesh);

  // ──────────────────────────────────────────────────────────────
  //  3. 速度线：径向飞散的细条（高频驱动数量与闪烁）
  // ──────────────────────────────────────────────────────────────
  streakMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:    { value: 0 },
      uCamZ:    { value: CAM_Z },
      uScroll:  { value: 0 },
      uSpan:    { value: STREAK_SPAN },
      uCenterY: { value: CENTER_Y },
      uSpeed:   { value: 0 },
      uHigh:    { value: 0 },
      uDensity: { value: 0.4 },
      uGlow:    { value: glowV },
      uGrid:    { value: gridV },
      uColor1:  { value: palette.c1.clone() },
      uColor3:  { value: palette.c3.clone() },
    },
    vertexShader: streakVS,
    fragmentShader: streakFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const streakMesh = new THREE.Mesh(makeStreakGeometry(quality.streaks), streakMat);
  // 注意：速度线的世界坐标已由顶点着色器算好（含 uCenterY），这里不能再加偏移
  streakMesh.frustumCulled = false;
  group.add(streakMesh);

  // ──────────────────────────────────────────────────────────────
  //  4. 地平线辉光（灭点处收敛的光核 + 横向光带）
  // ──────────────────────────────────────────────────────────────
  coreMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:   { value: 0 },
      uBass:   { value: 0 },
      uGlow:   { value: glowV },
      uColor1: { value: palette.c1.clone() },
      uColor2: { value: palette.c2.clone() },
    },
    vertexShader: uvVS,
    fragmentShader: coreFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const coreMesh = new THREE.Mesh(new THREE.PlaneGeometry(42, 26), coreMat);
  coreMesh.position.set(0, CENTER_Y, CAM_Z + 2.5 - TUNNEL_LEN + 6);
  coreMesh.frustumCulled = false;
  group.add(coreMesh);

  // ──────────────────────────────────────────────────────────────
  //  5. HUD 车头：作为 camera 的子节点（原点 = 相机位置）
  // ──────────────────────────────────────────────────────────────
  bikeGroup = new THREE.Group();
  camera.add(bikeGroup);
  scene.add(camera);

  // A. 油箱顶面
  tankMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:   { value: 0 },
      uSpeed:  { value: 0 },
      uBass:   { value: 0 },
      uColor1: { value: palette.c1.clone() },
      uColor2: { value: palette.c2.clone() },
      uGlow:   { value: glowV },
    },
    vertexShader: uvVS,
    fragmentShader: tankFS,
    transparent: true,
    // 不写深度：半透明像素（尤其边缘）绝不能挡住隧道，否则会变成一块"看不见的板"
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const tankMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.60, 0.80), tankMat);
  tankMesh.position.set(0, -0.50, -1.50);
  tankMesh.rotation.x = 0.58;
  bikeGroup.add(tankMesh);

  // B. 车把
  handleMats = [];
  ([-1, 1] as number[]).forEach(side => {
    const { mesh, mat } = makeHandlebar(side, palette.c1, glowV);
    mesh.position.set(0, -0.15, -1.55);
    handleMats.push(mat);
    bikeGroup!.add(mesh);
  });

  // C. 仪表盘
  dashMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:   { value: 0 },
      uSpeed:  { value: 0 },
      uBass:   { value: 0 },
      uColor1: { value: palette.c1.clone() },
      uColor2: { value: palette.c2.clone() },
      uGlow:   { value: glowV },
    },
    vertexShader: uvVS,
    fragmentShader: dashFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const dashMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.34, 0.34), dashMat);
  dashMesh.position.set(0, -0.26, -1.57);
  bikeGroup.add(dashMesh);

  // 雾（把远景星空等背景元素压暗，隧道尽头只剩辉光）
  scene.fog = new THREE.FogExp2(new THREE.Color(currentTheme().uBaseColor1).getHex(), 0.02);

  // 相机复位：站在隧道轴线上，略低于轴线俯视地面网格
  camera.position.set(0, CENTER_Y, CAM_Z);
  camera.lookAt(0, CENTER_Y - 0.55, -60);
  camera.fov = 76;
  camera.updateProjectionMatrix();

  // 状态重置
  scrollOffset = 0;
  travelSpeed  = 0;
  smoothBass   = 0;
  smoothMid    = 0;
  smoothHigh   = 0;
  kickShake    = 0;
  prevBass     = 0;
}

// =================================================================
//  update（每帧调用）
// =================================================================
export function updateVizTron(
  now: number,
  dt: number,
  data: { subBass: number; bass: number; mid: number; highMid: number; brilliance: number }
): void {
  if (!group) return;

  const now2   = now * 0.001;
  const dtSec  = Math.min(0.05, Math.max(0, dt / 1000));
  const rx     = Math.max(0, VIZ_TRON_PARAMS.reactive);   // 音乐响应强度

  const bassRaw = Math.min(1.8, Math.max(0, data.subBass + data.bass));
  const highRaw = Math.min(1.5, Math.max(0, data.brilliance + data.highMid * 0.5));

  // ── 频段平滑：低频慢（推动速度，不能抖），中高频稍快 ──
  smoothBass += (bassRaw - smoothBass) * (1 - Math.exp(-dtSec * 7.5));
  smoothMid  += (data.mid - smoothMid) * (1 - Math.exp(-dtSec * 9));
  smoothHigh += (highRaw - smoothHigh) * (1 - Math.exp(-dtSec * 11));

  // ── 鼓点检测（低频突增）──
  const delta = bassRaw - prevBass;
  if (delta > 0.12) kickShake = Math.min(1, kickShake + delta * 1.9);
  prevBass = bassRaw;
  kickShake *= Math.exp(-dtSec * 7.5);

  // ── 行进速度：基础常速 + 低频推进（音乐停了隧道也不会冻住）──
  const targetSpeed = VIZ_TRON_PARAMS.speed * (13 + smoothBass * 22 * rx) + kickShake * 16;
  travelSpeed += (targetSpeed - travelSpeed) * (1 - Math.exp(-dtSec * 5));
  // 取模防止 fract() 精度退化；TUNNEL_LEN 是环 / 网格 / 速度线循环周期的公倍数
  scrollOffset = (scrollOffset + travelSpeed * dtSec) % TUNNEL_LEN;

  const speedNorm = Math.min(1, travelSpeed / 50);

  // ── 内壁 ──
  if (wallMat) {
    const u = wallMat.uniforms;
    u.uTime.value   = now2;
    u.uScroll.value = scrollOffset;
    u.uBass.value   = Math.min(1.6, smoothBass * rx);
    u.uMid.value    = Math.min(1.4, smoothMid * rx);
    u.uHigh.value   = Math.min(1.4, smoothHigh * rx);
    u.uSpeed.value  = speedNorm;
    u.uFog.value    = VIZ_TRON_PARAMS.fogDepth;
    u.uGrid.value   = VIZ_TRON_PARAMS.gridGlow;
  }
  // ── 结构环 ──
  if (ringMat) {
    const u = ringMat.uniforms;
    u.uTime.value     = now2;
    u.uScroll.value   = scrollOffset;
    u.uBass.value     = Math.min(1.6, smoothBass * rx);
    u.uHigh.value     = Math.min(1.4, smoothHigh * rx);
    u.uGrid.value     = VIZ_TRON_PARAMS.gridGlow;
    u.uTrailGap.value = 0.30 + speedNorm * 2.2;                 // 越快拖影越长
    u.uPulse.value    = Math.min(0.060, (smoothBass * 0.030 + kickShake * 0.045) * rx);
    u.uThick.value    = Math.min(1.2, (smoothBass * 0.75 + kickShake * 0.65) * rx);
  }
  // ── 速度线：高频决定数量与闪烁，速度决定长度 ──
  if (streakMat) {
    const u = streakMat.uniforms;
    u.uTime.value    = now2;
    u.uScroll.value  = scrollOffset;
    u.uSpeed.value   = speedNorm;
    u.uHigh.value    = Math.min(1.4, smoothHigh * rx);
    u.uGrid.value    = VIZ_TRON_PARAMS.gridGlow;
    u.uDensity.value = Math.min(1, 0.28 + smoothHigh * 0.62 * rx);
  }
  // ── 地平线辉光 ──
  if (coreMat) {
    const u = coreMat.uniforms;
    u.uTime.value = now2;
    u.uBass.value = Math.min(1.6, smoothBass * rx);
    u.uColor1.value.copy(palette.c1);
    u.uColor2.value.copy(palette.c2);
  }

  // ── HUD uniform ──
  for (const m of handleMats) {
    m.uniforms.uTime.value  = now2;
    m.uniforms.uSpeed.value = speedNorm;
    m.uniforms.uBass.value  = smoothBass;
  }
  if (tankMat) {
    tankMat.uniforms.uTime.value  = now2;
    tankMat.uniforms.uSpeed.value = speedNorm;
    tankMat.uniforms.uBass.value  = smoothBass;
  }
  if (dashMat) {
    dashMat.uniforms.uTime.value  = now2;
    dashMat.uniforms.uSpeed.value = speedNorm;
    dashMat.uniforms.uBass.value  = smoothBass;
  }

  // ── bikeGroup 轻微颠簸（相机坐标系内）──
  if (bikeGroup) {
    const bounceFreq = 4.0 + speedNorm * 5.0;
    const bounceAmp  = 0.004 + speedNorm * 0.006;
    bikeGroup.position.y = Math.sin(now2 * bounceFreq) * bounceAmp - kickShake * 0.015;
    bikeGroup.rotation.x = kickShake * 0.04;   // 鼓点时车头前倾
  }

  // ── 相机：沿隧道轴线，只做轻微晃动（保证灭点稳定在画面中央）──
  const swayX = Math.sin(now2 * 1.1) * 0.10 + (Math.random() - 0.5) * kickShake * 0.18;
  const swayY = Math.sin(now2 * 0.83) * 0.06 + (Math.random() - 0.5) * kickShake * 0.12;
  camera.position.set(swayX, CENTER_Y + swayY, CAM_Z);
  camera.lookAt(swayX * 0.3, CENTER_Y - 0.55 + swayY * 0.3, -60);

  // 低频推进感：FOV 随速度扩张，鼓点再顶一下；外加一点镜头滚转
  camera.fov = 76 + speedNorm * 5 + kickShake * 6;
  camera.rotateZ(Math.sin(now2 * 0.6) * 0.012 + (Math.random() - 0.5) * kickShake * 0.03);
  camera.updateProjectionMatrix();

  // 全局震动（供 atomicBreath 等其他系统使用）
  if (kickShake > 0.28) {
    dynamicsState.shake = Math.max(dynamicsState.shake, kickShake * 0.25);
  }
}

// =================================================================
//  工具函数
// =================================================================

export function setTronParam(key: keyof TronParams, value: number): void {
  VIZ_TRON_PARAMS[key] = value;
  for (const m of allMats()) {
    const u = m.uniforms;
    if (key === 'glow' && u.uGlow) u.uGlow.value = value;
    else if (key === 'gridGlow' && u.uGrid) u.uGrid.value = value;
    else if (key === 'fogDepth' && u.uFog) u.uFog.value = value;
    // speed / reactive 在 update 里每帧读取；tunnelWidth 需要重建几何（调用方负责刷新）
  }
}

export function applyThemeToVizTron(): void {
  computePalette();
  for (const m of allMats()) {
    if (m.uniforms.uColor1) m.uniforms.uColor1.value.copy(palette.c1);
    if (m.uniforms.uColor2) m.uniforms.uColor2.value.copy(palette.c2);
    if (m.uniforms.uColor3) m.uniforms.uColor3.value.copy(palette.c3);
    if (m.uniforms.uColor) m.uniforms.uColor.value.copy(palette.shell);
  }
  if (scene.fog instanceof THREE.FogExp2) {
    scene.fog.color.setHex(new THREE.Color(currentTheme().uBaseColor1).getHex());
  }
}

export function disposeVizTron(): void {
  // bikeGroup 挂在 camera 上，需要从 camera 移除
  if (bikeGroup) {
    camera.remove(bikeGroup);
    bikeGroup.traverse(obj => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        if (Array.isArray(obj.material)) obj.material.forEach(m => m.dispose());
        else (obj.material as THREE.Material).dispose();
      }
    });
    bikeGroup = null;
  }
  // camera 在 init 时加入 scene，这里移除以恢复其他模式的状态
  scene.remove(camera);
  if (group) {
    scene.remove(group);
    group.traverse(obj => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.InstancedMesh) {
        obj.geometry.dispose();
        if (Array.isArray(obj.material)) obj.material.forEach(m => m.dispose());
        else (obj.material as THREE.Material).dispose();
      }
    });
    group = null;
  }
  wallMat = null;
  shellMat = null;
  ringMat = null;
  streakMat = null;
  coreMat = null;
  handleMats = [];
  tankMat = null;
  dashMat = null;
}

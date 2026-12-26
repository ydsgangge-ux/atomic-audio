/**
 * vizRing.ts — 扬声器振膜（大口径低音单元）可视化
 *
 * 构造（按真实低音炮由外到内四层）：
 *   1. 障板（baffle）—— 近纯黑哑光平面，不吃高光、不吃菲涅尔，只留极轻微方向性明暗。
 *   2. 橡胶悬边（surround）—— 宽约 16% 半径的半圆卷边，深黑哑光；前推时被压平 → 明暗移动。
 *   3. 金属锥盆（cone）—— 深银灰半哑金属 + 密集同心肋纹，肋线在光下是细高光。
 *   4. 防尘罩（dust cap）—— 占口径 38% 的光滑半球，最亮，顶部一团柔和光斑。
 *
 * 关键：整个单元是**相机子节点**（camera.add），永远正对观众、屏幕占比固定，
 * 不会被轨道相机的自转带着转（此前"转圈圈"就是相机 autoSpin 造成的）。
 * 只保留一个常量 3/4 倾角（yaw 15° / pitch 2.9°）：让轴向推拉能看出位移，
 * 又不至于像在绕圈。
 * 光照写在**视野空间**：光源跟着镜头走，屏幕上的高光位置稳定。
 *
 * 位移全部在顶点着色器里由解析高度场 heightAt(r, θ) 算，法线对该场求导：
 *   · 活塞行程（低频）：整块膜沿轴向前后推拉，满量程 = 膜片半径的 26%，
 *     外缘只跟一半 → 前推时盆面更鼓、斜率变化带来高光带横扫；
 *     同时径向外扩（悬边被拉着走）、障板投影暗环同步变宽变深
 *   · 锥盆呼吸（中频）：sin(πt) 整体鼓起，无行波相位（不做"涟漪"）
 *   · 肋纹 / 表面微颤（高频）：极小幅抖动，肋纹间距随冲程拉伸
 *
 * 冲程驱动（"跟得上音乐"的关键，见 updateVizRing）：
 *   · 自适应归一化：以最近的低频峰值为参考，任何电平的歌都映射到 0~1 行程
 *   · 鼓点检测用"快包络 - 慢包络"，连续低音里也能一拍一拍地分辨 onset
 *   · 冲程 = 少量基础推出 + 较多鼓点冲击，每次鼓点推出去、约 100ms 内收回来
 *
 * 性能（high 档 ≥120FPS 的关键）：
 *   · 分区权重、四层材质底色、高光/菲涅尔权重、压边暗缝、障板阴影环
 *     ——全部在**顶点着色器**按 r 算好，用 varying 传下来；片元只做插值与几次乘加
 *   · 片元里 0 个 pow、0 个 exp、0 个 smoothstep：高光用乘法链（16/64 阶混合），
 *     软饱和用有理式 x/(1+x)，菲涅尔用 f^4（3 次乘法）
 *   · 单 mesh、单 draw call，每帧只写 uniform；屏幕占比约 53%(膜)/66%(含障板) 画面高
 */
import * as THREE from 'three';
import { scene, camera } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { getQuality } from './config.js';

// ── 归一化几何常量（局部单位，膜片半径 = 1.0）──
const R_CAP = 0.38;          // 防尘罩半径（口径的 38%）
const R_CONE_EDG = 0.84;     // 锥盆外缘 / 悬边内缘
const R_FILM = 1.00;         // 悬边外缘 = 膜片总半径
const R_BAFFLE = 1.24;       // 障板外缘（留足空间给"投影暗环"呼吸）
const CONE_DEPTH = 0.155;    // 锥盆落差（盆心最高）
const CAP_H = 0.095;         // 防尘罩半球高度
const ROLL_H = 0.058;        // 悬边卷边高度
const RIB_H = 0.0080;        // 肋纹凸棱高度
const BAFFLE_Z = 0.016;      // 障板相对悬边外缘的下沉量
const PISTON_TRAVEL = 0.260; // 活塞满行程 = 膜片半径的 26%
                             // （真实低音炮约 5~10%，但正对镜头时轴向位移在透视里
                             //   只折算成几%的尺寸变化，必须夸张才"看得出在推"）
const PISTON_EXPAND = 0.100; // 满冲程时膜片径向涨大 10%（悬边被拉着走）
const EDGE_FOLLOW = 0.50;    // 锥盆外缘跟随比例（冲程越大盆面越"鼓"）

// ── 挂在相机前的固定位置与尺度 ──
// 距离 26 + 尺度 8.2：膜片直径 ≈ 画面高度 58%
const CAM_DIST = 26;
const SPEAKER_SCALE = 8.2;
const YAW = 0.26;            // 常量倾角（≈15°）：固定 3/4 视角，让轴向推拉看得出位移
const PITCH = 0.05;

// ── 画质分档：角向分段 × 锥盆径向环数（肋纹分辨率）× 肋纹条数 ──
interface RingQuality {
  segs: number;
  coneRings: number;
  ribCount: number;
}
const RING_QUALITY: Record<string, RingQuality> = {
  low:     { segs: 64,  coneRings: 44,  ribCount: 9 },
  medium:  { segs: 96,  coneRings: 58,  ribCount: 11 },
  high:    { segs: 128, coneRings: 72,  ribCount: 12 },
  ultra:   { segs: 160, coneRings: 96,  ribCount: 15 },
  insane:  { segs: 224, coneRings: 120, ribCount: 18 },
};

let mesh: THREE.Mesh | null = null;
let mat: THREE.ShaderMaterial | null = null;

// ── 平滑后的音乐量（起振快 / 回落慢）──
let smoothPiston = 0;
let smoothWave = 0;
let smoothTremor = 0;
let kick = 0;
/** 低频自适应参考峰值（快速跟随、极慢回落） */
let peakRef = 0.6;
/** 低频慢包络（鼓点检测的对照基线） */
let slowBass = 0.6;

/** 主题调色（init / applyTheme 时算好，避免每帧 new Color） */
const palette = {
  key: new THREE.Color(0.55, 0.85, 0.90),   // 亮边 / 主题色
  spec: new THREE.Color(1, 1, 1),           // 高光染色（偏冷白，保住"银盆"）
};

/** GLSL 常量：与上面的 TS 常量共用同一份数值，避免两边写岔 */
const f3 = (v: number): string => v.toFixed(3);
const CONST_GLSL = /* glsl */ `
const float CAP_R         = ${f3(R_CAP)};
const float CONE_EDG      = ${f3(R_CONE_EDG)};
const float FILM_R        = ${f3(R_FILM)};
const float BAFFLE_R      = ${f3(R_BAFFLE)};
const float CONE_DEPTH    = ${f3(CONE_DEPTH)};
const float CAP_H         = ${f3(CAP_H)};
const float ROLL_H        = ${f3(ROLL_H)};
const float RIB_H         = ${f3(RIB_H)};
const float BAFFLE_Z      = ${f3(BAFFLE_Z)};
const float PISTON_TRAVEL = ${f3(PISTON_TRAVEL)};
const float PISTON_EXPAND = ${f3(PISTON_EXPAND)};
const float EDGE_FOLLOW   = ${f3(EDGE_FOLLOW)};
`;

/**
 * 顶点着色器：位移 + 解析法线 + **所有分区材质参数**（片元只做插值）
 * 光照在视野空间进行（normalMatrix / modelViewMatrix），光源随镜头走。
 */
const vertexShader = /* glsl */ `
precision highp float;

uniform float uTime;
uniform float uPiston;  // 0~1.1 低频活塞强度（×PISTON_TRAVEL = 轴向行程）
uniform float uWave;    // 0~1 中频锥盆呼吸
uniform float uTremor;  // 0~1 高频微颤
uniform float uRibN;    // 肋纹条数

varying vec3  vN;       // 视野空间法线
varying vec3  vPosView; // 视野空间位置
varying vec3  vBase;    // 分区底色
varying vec3  vMatA;    // x: 漫反射底, y: 漫反射增益, z: 高光强度
varying vec2  vMatB;    // x: 高光锐度(0 软 / 1 锐), y: 菲涅尔权重
varying float vSeam;    // 压边暗缝
varying float vShadow;  // 障板上的投影暗环

${CONST_GLSL}

/** 膜片高度场：局部 +Z 朝向观众；(r, θ, t) 的解析函数，法线可直接求导 */
float heightAt(float rIn, float th) {
  float r = max(rIn, 0.0);
  float h = 0.0;

  if (r < CONE_EDG) {
    float t = clamp((r - CAP_R) / (CONE_EDG - CAP_R), 0.0, 1.0);

    // 锥盆基线（盆心最高，向外收到悬边）
    h = CONE_DEPTH * (1.0 - t);

    // 防尘罩：大号半球，边缘与锥盆齐平
    if (r < CAP_R) {
      float k = r / CAP_R;
      h += CAP_H * sqrt(max(0.0, 1.0 - k * k));
    }

    // 活塞：整块膜（含防尘罩）沿轴向推拉；外缘只跟一半 → 前推时盆面明显变鼓、
    // 盆面斜率改变 → 高光带横扫（这是"在动"最直接的视觉证据）
    h += uPiston * PISTON_TRAVEL * (1.0 - (1.0 - EDGE_FOLLOW) * t * t);

    // 同心肋纹：间距随行程轻微拉伸、振幅随中频轻微起伏（无行波相位）
    float ribEnv = smoothstep(0.0, 0.08, t) * (1.0 - smoothstep(0.92, 1.0, t));
    float ribCoord = t * uRibN * 6.28318 * (1.0 + 0.14 * uPiston);
    float crest = pow(0.5 + 0.5 * cos(ribCoord), 1.5);
    h += RIB_H * (1.0 + 0.30 * uWave) * crest * ribEnv;

    // 锥盆呼吸（中频）
    h += uWave * 0.012 * sin(t * 3.14159);

    // 高频微颤
    h += uTremor * 0.0035 * sin(t * 62.0 + uTime * 30.0) * ribEnv;

  } else if (r <= FILM_R) {
    // 橡胶悬边：半圆卷边；前推时被压平，内缘跟膜走、外缘钉死在障板上
    float x = (r - CONE_EDG) / (FILM_R - CONE_EDG);
    h = ROLL_H * sin(x * 3.14159) * (1.0 - 0.78 * uPiston);
    h += uPiston * PISTON_TRAVEL * EDGE_FOLLOW * (1.0 - smoothstep(0.0, 1.0, x));

  } else {
    // 障板：纯黑哑光平面，完全不动
    float x = clamp((r - FILM_R) / (BAFFLE_R - FILM_R), 0.0, 1.0);
    h = -BAFFLE_Z * smoothstep(0.0, 0.10, x);
  }

  return h;
}

void main() {
  float r  = max(length(position.xy), 0.0);
  float th = atan(position.y, position.x);

  float h = heightAt(r, th);

  // 解析法线：对高度场在 (r, θ) 上做中心差分
  float eps = 0.003;
  float hr = (heightAt(r + eps, th) - heightAt(r - eps, th)) / (2.0 * eps);
  float ht = (heightAt(r, th + eps) - heightAt(r, th - eps)) / (2.0 * eps);
  hr = clamp(hr, -4.0, 4.0);
  ht = clamp(ht, -4.0, 4.0);

  vec3 tangentR = vec3(cos(th), sin(th), hr);
  vec3 tangentT = vec3(-r * sin(th), r * cos(th), ht);
  vec3 nLocal = normalize(cross(tangentR, tangentT) + vec3(0.0, 0.0, 1e-5));

  // 径向外扩：悬边外缘钉死在障板上（权重→0），越往盆心涨得越多。
  // 正对镜头时纯轴向位移只有几%的透视变化，加上这一项"整块膜涨大"才看得出推拉。
  float expW = 1.0 - smoothstep(0.86, 1.02, r);
  float expand = 1.0 + PISTON_EXPAND * uPiston * expW;

  vec4 mv = modelViewMatrix * vec4(position.xy * expand, h, 1.0);
  vPosView = mv.xyz;
  vN = normalize(normalMatrix * nLocal);
  gl_Position = projectionMatrix * mv;

  // ───────────── 以下全部只依赖 r：算一次，片元直接插值 ─────────────
  float wCapAll = 1.0 - smoothstep(CAP_R - 0.006, CAP_R + 0.006, r);
  float wConeAll = 1.0 - smoothstep(CONE_EDG - 0.006, CONE_EDG + 0.006, r);
  float wFilm = 1.0 - smoothstep(FILM_R - 0.006, FILM_R + 0.006, r);
  float wSurr = max(0.0, wFilm - wConeAll);
  float wBaffle = max(0.0, 1.0 - wFilm);
  float wCone = max(0.0, wConeAll - wCapAll);
  float wCap = wCapAll;

  // 四层底色（线性值，炭黑级）：障板近黑 < 悬边深黑 < 锥盆深银灰 < 防尘罩最亮
  vBase = vec3(0.0022, 0.0024, 0.0028) * wBaffle
        + vec3(0.0110, 0.0115, 0.0120) * wSurr
        + vec3(0.0400, 0.0425, 0.0480) * wCone
        + vec3(0.0600, 0.0625, 0.0700) * wCap;

  // 材质响应：障板极扁平（只有一点方向性）、金属更吃漫反射与高光
  vMatA = vec3(
    0.16 * wBaffle + 0.28 * wSurr + 0.28 * wCone + 0.26 * wCap,   // 漫反射底
    0.55 * wBaffle + 1.00 * wSurr + 1.25 * wCone + 1.20 * wCap,   // 漫反射增益
    0.015 * wBaffle + 0.30 * wSurr + 0.55 * wCone + 0.72 * wCap   // 高光强度
  );
  vMatB = vec2(
    wCone + wCap,                                                  // 高光锐度
    0.00 * wBaffle + 0.07 * wSurr + 0.12 * wCone + 0.09 * wCap     // 菲涅尔
  );

  // 压边暗缝：锥盆/悬边胶合缝、悬边/障板压边、防尘罩边缘
  float sCone = 1.0 - smoothstep(0.0, 0.010, abs(r - CONE_EDG));
  float sFilm = 1.0 - smoothstep(0.0, 0.007, abs(r - FILM_R));
  float sCap  = 1.0 - smoothstep(0.0, 0.006, abs(r - CAP_R));
  vSeam = max(max(sCone, sFilm), 0.55 * sCap);

  // 障板上的投影暗环：宽度随活塞行程变化（"膜在动、框不动"最直观的线索）
  float sw = 0.045 + 0.190 * uPiston;
  float sd = r - (FILM_R + 0.004);
  vShadow = (1.0 - smoothstep(0.0, sw, abs(sd - sw * 0.5))) * step(0.0, sd) * wBaffle;
}
`;

/**
 * 片元着色器：插值 + 几次乘加。
 * 无 pow / 无 exp / 无 smoothstep —— high 档 120FPS 的关键。
 */
const fragmentShader = /* glsl */ `
precision highp float;

uniform vec3  uLightDir;   // 视野空间主光方向（跟着镜头走）
uniform vec3  uColor1;     // 主题色（亮边）
uniform vec3  uSpecTint;   // 高光染色（预混好，避免逐像素 mix）
uniform float uBright;     // 0~1.2 低频驱动的增益
uniform float uGain;       // 主题发光强度的整体增益

varying vec3  vN;
varying vec3  vPosView;
varying vec3  vBase;
varying vec3  vMatA;
varying vec2  vMatB;
varying float vSeam;
varying float vShadow;

void main() {
  vec3 N = normalize(vN);
  if (!gl_FrontFacing) N = -N;
  vec3 V  = normalize(-vPosView);
  vec3 Hv = normalize(uLightDir + V);

  // 半兰伯特：用平方代替 pow(·,1.9)
  float d = clamp(dot(N, uLightDir) * 0.5 + 0.5, 0.0, 1.0);
  float diff = d * d;
  vec3 col = vBase * (vMatA.x + vMatA.y * diff);

  // 高光：乘法链取 16 阶 / 64 阶，按分区混合（代替可变的 pow）
  float s = max(dot(N, Hv), 0.0);
  float s2 = s * s;
  float s4 = s2 * s2;
  float s8 = s4 * s4;
  float s16 = s8 * s8;
  float s32 = s16 * s16;
  float raw = mix(s8, s32, vMatB.x) * (0.35 + 0.65 * diff);
  // 有理软饱和 raw/(1+raw)：峰值永远 ≤ 0.5，乘增益后也不会烧白
  float spec = raw / (1.0 + raw) * vMatA.z * (1.70 + 1.30 * uBright);
  col += uSpecTint * spec;

  // 菲涅尔细边：f^4，用 mix 而不是加亮
  float f = 1.0 - clamp(dot(N, V), 0.0, 1.0);
  float f2 = f * f;
  col = mix(col, uColor1, f2 * f2 * vMatB.y);

  // 障板投影暗环 + 压边暗缝
  col *= 1.0 - 0.88 * vShadow;
  col *= 1.0 - 0.55 * vSeam;
  // 推出去时整块膜整体提亮一档（正面打光，冲程越大越吃光）
  col *= 1.0 + 0.32 * uBright;
  col *= uGain;

  gl_FragColor = vec4(clamp(col, vec3(0.0), vec3(4.0)), 1.0);
}
`;

/**
 * 径向网格：四段拼接（防尘罩 / 锥盆 / 悬边 / 障板）。
 * 防尘罩 pow(u,0.8) 靠边更密；锥盆等距（肋纹均匀）；障板 pow(u,1.7) 内缘更密
 * （投影暗环的梯度才平滑）。角向 segs 列、取模收口 → 水密。
 */
function buildFilmGeometry(q: RingQuality): THREE.BufferGeometry {
  const { segs, coneRings } = q;
  const capRings = Math.max(8, Math.round(coneRings * 0.16));
  const surrRings = Math.max(6, Math.round(coneRings * 0.11));
  const baffleRings = 8;

  const radii: number[] = [];
  const R0 = 0.004;
  for (let i = 0; i < capRings; i++) {
    radii.push(R0 + (R_CAP - R0) * Math.pow(i / capRings, 0.80));
  }
  for (let i = 0; i < coneRings; i++) {
    radii.push(R_CAP + (R_CONE_EDG - R_CAP) * (i / coneRings));
  }
  for (let i = 0; i < surrRings; i++) {
    radii.push(R_CONE_EDG + (R_FILM - R_CONE_EDG) * (i / surrRings));
  }
  for (let i = 0; i <= baffleRings; i++) {
    radii.push(R_FILM + (R_BAFFLE - R_FILM) * Math.pow(i / baffleRings, 1.7));
  }

  const nR = radii.length;
  const vertCount = nR * segs;
  const pos = new Float32Array(vertCount * 3);
  for (let i = 0; i < nR; i++) {
    const r = radii[i];
    for (let j = 0; j < segs; j++) {
      const a = (j / segs) * Math.PI * 2;
      const k = (i * segs + j) * 3;
      pos[k] = Math.cos(a) * r;
      pos[k + 1] = Math.sin(a) * r;
      pos[k + 2] = 0;
    }
  }

  const quadCount = (nR - 1) * segs;
  const idx = vertCount > 65535 ? new Uint32Array(quadCount * 6) : new Uint16Array(quadCount * 6);
  let o = 0;
  for (let i = 0; i < nR - 1; i++) {
    for (let j = 0; j < segs; j++) {
      const j2 = (j + 1) % segs;
      const a0 = i * segs + j;
      const a1 = i * segs + j2;
      const b0 = (i + 1) * segs + j;
      const b1 = (i + 1) * segs + j2;
      idx[o++] = a0; idx[o++] = b0; idx[o++] = b1;
      idx[o++] = a0; idx[o++] = b1; idx[o++] = a1;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  return geo;
}

/** 主题配色：主题色归一化到最亮通道 = 1；高光染色偏冷白，别把银盆染成彩盆 */
function computePalette(): void {
  const t = currentTheme();
  const c = t.uCoolCore;
  const m = Math.max(c.r, c.g, c.b, 1e-4);
  palette.key.setRGB(c.r / m, c.g / m, c.b / m);
  palette.spec.copy(palette.key).lerp(new THREE.Color(1, 1, 1), 0.60);
}

export function initVizRing(): void {
  disposeVizRing();

  const q = RING_QUALITY[getQuality()] ?? RING_QUALITY.high;
  computePalette();

  mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uPiston: { value: 0 },
      uWave: { value: 0 },
      uTremor: { value: 0 },
      uRibN: { value: q.ribCount },
      uBright: { value: 0 },
      // 视野空间固定主光：左上前方
      uLightDir: { value: new THREE.Vector3(-0.40, 0.48, 0.78).normalize() },
      uColor1: { value: palette.key.clone() },
      uSpecTint: { value: palette.spec.clone() },
      uGain: { value: 0.93 + 0.09 * Math.min(1.4, currentTheme().uGlowIntensity ?? 1.0) },
    },
    vertexShader,
    fragmentShader,
    side: THREE.DoubleSide,
  });

  mesh = new THREE.Mesh(buildFilmGeometry(q), mat);
  mesh.scale.setScalar(SPEAKER_SCALE);
  // 挂在相机前：父级每帧跟着轨道相机走，永远正对观众、屏幕占比固定
  mesh.position.set(0, 0, -CAM_DIST);
  // 相机子节点的局部 +Z 已经指向镜头（相机看 -Z），所以只需叠一个常量倾角
  mesh.rotation.set(PITCH, YAW, 0);
  // 位移在顶点着色器里做，包围盒不可靠 → 关掉视锥剔除
  mesh.frustumCulled = false;
  camera.add(mesh);
  scene.add(camera);   // 相机要在场景图里，子节点才会被渲染

  smoothPiston = 0;
  smoothWave = 0;
  smoothTremor = 0;
  kick = 0;
  peakRef = 0.6;
  slowBass = 0.6;
}

export function updateVizRing(now: number, dt: number, data: {
  subBass: number; bass: number; lowMid: number; mid: number;
  highMid: number; presence: number; brilliance: number; air: number;
}): void {
  if (!mat) return;

  const nowSec = now * 0.001;
  const dtSec = Math.min(0.05, Math.max(0, dt / 1000));

  // 低频取加权平均（求和会长期顶到上限）
  const bassRaw = Math.min(1.2, Math.max(0, data.subBass * 0.62 + data.bass * 0.52));
  const waveRaw = Math.min(1.2, Math.max(0, data.mid * 0.75 + data.lowMid * 0.35));
  const tremorRaw = Math.min(1.4, Math.max(0,
    data.brilliance * 1.00 + data.air * 0.75 + data.presence * 0.30));

  // 自适应归一化（关键）：拿"最近的低频峰值"当参考，把任何电平的歌都映射到
  // 0~1 的可见行程。不这么做时 bassRaw 常年在 0.9~1.1，膜被钉在最外面，
  // 看着就是"完全没起伏"。
  if (bassRaw > peakRef) peakRef += (bassRaw - peakRef) * (1 - Math.exp(-dtSec * 5));
  else peakRef += (bassRaw - peakRef) * (1 - Math.exp(-dtSec * 0.30));
  peakRef = Math.max(0.30, peakRef);
  const bassNorm = Math.min(1.15, bassRaw / peakRef);

  // 活塞：起振极快、回落偏快 —— 真振膜是"被推出去、靠折环拉回来"，
  // 快速回落才能一拍一拍地看见推拉；慢回落会让膜一直卡在最外面
  const atk = 1 - Math.exp(-dtSec * 42);
  const rel = 1 - Math.exp(-dtSec * 9.5);
  smoothPiston += (bassNorm - smoothPiston) * (bassNorm > smoothPiston ? atk : rel);
  smoothWave += (waveRaw - smoothWave) * (1 - Math.exp(-dtSec * 11));
  smoothTremor += (tremorRaw - smoothTremor) * (1 - Math.exp(-dtSec * 12));

  // 鼓点检测：用"快包络 - 慢包络"的差值，而不是相邻帧差。
  // 连续低音时相邻帧几乎不变（差值≈0），鼓点根本检测不出来——这正是
  // "低音一直在、膜却像定格"的第二个原因。
  slowBass += (bassNorm - slowBass) * (1 - Math.exp(-dtSec * 3.3));
  const onset = Math.max(0, bassNorm - slowBass);
  if (onset > 0.010) kick = Math.min(1, kick + onset * 7.0);
  kick *= Math.exp(-dtSec * 11);

  // 轻度 gamma>1：安静段更贴合、鼓点才顶满
  const pistonCurve = Math.pow(Math.min(1.10, Math.max(0, smoothPiston)), 1.15);

  // 最终冲程 = 少量"基础推出" + 较多"鼓点冲击"。
  // 只用低频电平的话，连续的低音会让膜一直顶在最外面（看起来静止）；
  // 让每次鼓点的 onset 主导，才能一拍一拍地看见推—回。
  const pistonOut = Math.min(1.10, 0.08 + 0.34 * pistonCurve + 0.70 * kick);

  const u = mat.uniforms;
  u.uTime.value = nowSec;
  // 上限 1.10 → 行程 ≈ 0.29 局部 = 膜片半径的 29%（低频爆点）
  u.uPiston.value = pistonOut;
  u.uWave.value = Math.min(1.0, smoothWave * 0.80);
  u.uTremor.value = Math.min(1.0, smoothTremor * 0.60);
  // 亮度跟着冲程走（推出去时更吃光），鼓点瞬间整体闪一下
  u.uBright.value = Math.min(1.20, 0.86 * pistonOut + 0.30 * smoothWave);

  // 整体一个极小的尺寸脉冲（≤1.6%）：鼓点瞬间"往前顶了一下"的错觉
  if (mesh) mesh.scale.setScalar(SPEAKER_SCALE * (1 + 0.016 * kick));
}

export function applyThemeToVizRing(): void {
  if (!mat) return;
  computePalette();
  mat.uniforms.uColor1.value.copy(palette.key);
  mat.uniforms.uSpecTint.value.copy(palette.spec);
  mat.uniforms.uGain.value = 0.93 + 0.09 * Math.min(1.4, currentTheme().uGlowIntensity ?? 1.0);
}

export function disposeVizRing(): void {
  if (!mesh) return;
  mesh.removeFromParent();          // 父级是 camera
  mesh.geometry.dispose();
  (mesh.material as THREE.Material).dispose();
  mesh = null;
  mat = null;
  scene.remove(camera);             // 恢复其他模式的场景状态
}

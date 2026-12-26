/**
 * vizBrick.ts — 光砖矩阵（全屏发光小方块 · 音频联动）
 *
 * 从原来的"掌机赛车 LED 点阵"改成了铺满屏幕的发光立方体矩阵：
 *
 * 1. 铺满画面：按相机 FOV + 窗口比例自动算列数，方块墙始终刚好填满可视范围
 * 2. 频谱映射：横向从左到右 = 低频 → 高频，每列方块的厚度 / 亮度跟着对应频段跳
 * 3. 鼓点冲击波：低频起音时从中心扩散一圈径向波，扫过的方块被点爆并染上涟漪色
 * 4. 扫描线：一条缓慢下扫的亮线，静音时也有运动感
 * 5. 双层景深：前排方块最亮，后排更暗更大，拉开前后层次
 * 6. 所有方块用 InstancedMesh 一次性绘制，每帧只写实例矩阵和实例颜色
 *
 * 调参（沿用旧的三项）：
 * - speed: 波动 / 扫描线速度
 * - glow: 整体亮度
 * - scale: 方块尺寸（改变时重建）
 */
import * as THREE from 'three';
import { scene, camera, dynamicsState } from './sceneSetup.js';
import { currentTheme } from './themes.js';

export interface BrickParams {
  speed: number;
  glow: number;
  scale: number;
}

export const VIZ_BRICK_PARAMS: BrickParams = {
  speed: 1.0,
  glow: 1.0,
  scale: 1.0,
};

/** 行数（列数按窗口比例自动算） */
const ROWS = 15;
/** 景深层数 */
const LAYERS = 2;
/** 方块墙到相机的距离（放远一点，透视更干净） */
const CAM_DIST = 4.0;
/** 方块占格子的比例（留出间隙） */
const CUBE_FILL = 0.56;

let group: THREE.Group | null = null;
let inst: THREE.InstancedMesh | null = null;
let boxGeo: THREE.BoxGeometry | null = null;
let cubeMat: THREE.MeshBasicMaterial | null = null;

let cols = 21;
let total = 0;
/** 单个方块边长（重建时写入） */
let cubeSize = 0.1;

/* ---------- 每个实例的静态数据 ---------- */
let px = new Float32Array(0);
let py = new Float32Array(0);
let pz = new Float32Array(0);
let colFrac = new Float32Array(0); // 0=左（低频） 1=右（高频）
let layerIdx = new Uint8Array(0);
let rand = new Float32Array(0);

const dummy = new THREE.Object3D();
const tmpColor = new THREE.Color();
const cWarm = new THREE.Color();
const cCool = new THREE.Color();
const cHot = new THREE.Color();

/* ---------- 音频 / 节奏状态 ---------- */
let prevBass = 0;
let waveStart = -99999;
let waveStrength = 0;

/** 把主题色提饱和，避免整面墙糊成白色 */
const hslTmp = { h: 0, s: 0, l: 0 };
function punch(c: THREE.Color): void {
  c.getHSL(hslTmp);
  c.setHSL(hslTmp.h, Math.min(1, hslTmp.s * 0.7 + 0.6), Math.min(0.5, hslTmp.l * 0.8 + 0.1));
}

let resizeHandler: (() => void) | null = null;

/** 取当前窗口可视尺寸（用于铺满屏幕） */
function viewSize(): { w: number; h: number } {
  const fov = (camera.fov * Math.PI) / 180;
  const h = 2 * CAM_DIST * Math.tan(fov / 2);
  const aspect = window.innerWidth / Math.max(1, window.innerHeight);
  return { w: h * aspect, h };
}

/* ============================================================
 * 初始化
 * ============================================================ */
export function initVizBrick(): void {
  disposeVizBrick();

  const scale = VIZ_BRICK_PARAMS.scale;
  const { w, h } = viewSize();
  cols = Math.max(8, Math.round(ROWS * (w / h)));
  total = cols * ROWS * LAYERS;

  // 格子尺寸
  const cell = (h / ROWS) * scale;
  const cube = cell * CUBE_FILL;
  // 让整面墙刚好填满屏幕，并留一点溢出避免边缘露空
  const startX = -((cols - 1) * cell) / 2;
  const startY = -((ROWS - 1) * cell) / 2;

  px = new Float32Array(total);
  py = new Float32Array(total);
  pz = new Float32Array(total);
  colFrac = new Float32Array(total);
  layerIdx = new Uint8Array(total);
  rand = new Float32Array(total);

  let i = 0;
  for (let l = 0; l < LAYERS; l++) {
    const z = -CAM_DIST - l * 0.85;
    const layerScale = 1 + l * 0.28; // 后排铺得更开
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < cols; c++) {
        px[i] = (startX + c * cell) * layerScale;
        py[i] = (startY + r * cell) * layerScale;
        pz[i] = z;
        colFrac[i] = cols > 1 ? c / (cols - 1) : 0.5;
        layerIdx[i] = l;
        rand[i] = Math.random();
        i++;
      }
    }
  }

  boxGeo = new THREE.BoxGeometry(1, 1, 1);
  cubeMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    toneMapped: false,
    fog: false,
  });
  inst = new THREE.InstancedMesh(boxGeo, cubeMat, total);
  inst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  inst.frustumCulled = false;
  // 初始颜色先填一遍，创建 instanceColor 缓冲
  for (let k = 0; k < total; k++) inst.setColorAt(k, tmpColor.setRGB(0, 0, 0));
  if (inst.instanceColor) inst.instanceColor.setUsage(THREE.DynamicDrawUsage);

  group = new THREE.Group();
  group.add(inst);

  // 深色背板：把场景挡在后面，让方块墙真正"铺满全屏"
  const backMat = new THREE.MeshBasicMaterial({
    color: 0x03060a,
    transparent: true,
    opacity: 0.94,
    depthWrite: false,
    fog: false,
  });
  const backdrop = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), backMat);
  backdrop.position.z = -CAM_DIST - 1.7;
  backdrop.scale.set(w * 2.6, h * 2.6, 1);
  backdrop.renderOrder = -1;
  group.add(backdrop);

  camera.add(group);
  if (!scene.children.includes(camera)) scene.add(camera);

  prevBass = 0;
  waveStart = -99999;
  waveStrength = 0;

  // 记录方块尺寸给每帧用，并先画一帧静态画面
  cubeSize = cube;
  updateVizBrick(performance.now(), 16, {
    subBass: 0, bass: 0, mid: 0, highMid: 0, brilliance: 0,
  });

  // 窗口尺寸变化时重建，保证始终铺满
  resizeHandler = () => {
    window.requestAnimationFrame(() => initVizBrick());
  };
  window.addEventListener('resize', resizeHandler);
}

/* ============================================================
 * 每帧更新
 * ============================================================ */
export function updateVizBrick(
  now: number,
  _dt: number,
  data: { subBass: number; bass: number; mid: number; highMid: number; brilliance: number },
): void {
  if (!inst) return;

  const speed = VIZ_BRICK_PARAMS.speed;
  const glow = VIZ_BRICK_PARAMS.glow;
  const theme = currentTheme();
  // 提饱和：主题色本身偏灰，直接铺满会糊成白墙
  cWarm.copy(theme.uWarmCore);
  cCool.copy(theme.uCoolCore);
  cHot.copy(theme.uRippleColor);
  punch(cWarm);
  punch(cCool);
  punch(cHot);

  // 五个频段：低 → 高
  const bands = [data.subBass, data.bass, data.mid, data.highMid, data.brilliance];
  const bass = data.subBass + data.bass;

  // === 鼓点冲击波 ===
  const bassDelta = bass - prevBass;
  prevBass = bass;
  if (bassDelta > 0.12) {
    waveStart = now;
    waveStrength = Math.min(1.4, Math.max(0.6, bass));
  }
  const waveAge = now - waveStart;
  const waveRadius = (waveAge / 1000) * 0.75 * speed;
  const waveAmp = Math.max(0, 1 - waveAge / 1500) * waveStrength;

  // === 扫描线（自上而下缓慢扫过）===
  const scan = ((now * 0.00007 * speed) % 1 + 1) % 1;
  const t = now * 0.001;

  for (let i = 0; i < total; i++) {
    const cf = colFrac[i];
    const l = layerIdx[i];
    const rnd = rand[i];

    // 频谱插值：该列位置对应的频段强度
    const fb = cf * 4;
    const bi = Math.min(3, Math.floor(fb));
    const bf = fb - bi;
    let amp = bands[bi] * (1 - bf) + bands[bi + 1] * bf;
    // 高频段本身能量低，稍微提一下
    amp *= 1 + cf * 0.8;
    // 按行做斜向调制，避免整列一起亮糊成"灯柱"
    const rIdx = Math.floor((i % (ROWS * cols)) / cols);
    const rowFrac = ROWS > 1 ? rIdx / (ROWS - 1) : 0.5;
    amp *= 0.55 + 0.45 * (0.5 + 0.5 * Math.sin(rowFrac * 7.0 + cf * 8.5 + t * 0.9));

    // 静止时的微弱呼吸
    const idle = 0.03 + 0.04 * Math.sin(t * 1.6 + rnd * 6.28 + cf * 4.0);

    // 冲击波：按到中心的距离算环状贡献
    const dx = px[i];
    const dy = py[i];
    const dist = Math.sqrt(dx * dx + dy * dy) / (ROWS * cubeSize * 0.5);
    const dw = (dist - waveRadius) * 6.0;
    const wave = waveAmp * Math.exp(-dw * dw);

    // 扫描线：靠近扫描位置的方块提亮
    const scanY = py[i] / (ROWS * cubeSize) + 0.5;
    let scanHit = 0;
    if (Math.abs(scanY - scan) < 0.05) scanHit = 0.35 * (1 - Math.abs(scanY - scan) / 0.05);

    // 综合能量（放大增益，让一般音量也有明显位移）
    const e = Math.min(2.8, idle + amp * (1.7 + rnd * 0.9) + wave * 1.7 + scanHit);

    // === 实例矩阵：厚度朝镜头方向伸出 + 尺寸随音量胀缩 ===
    const depth = cubeSize * (0.25 + e * 0.95);
    // 静音时方块缩小（露出更多黑色间隙），有声音时快速长大
    const wide = cubeSize * (0.55 + Math.min(0.52, e * 0.28));
    // 整块朝镜头方向推进，音量越大越"顶"出来
    dummy.position.set(px[i], py[i], pz[i] + depth * 0.5 + e * cubeSize * 0.85);
    dummy.scale.set(wide, wide, depth);
    dummy.updateMatrix();
    inst.setMatrixAt(i, dummy.matrix);

    // === 实例颜色：低频暖、高频冷，命中染涟漪色 ===
    tmpColor.copy(cWarm).lerp(cCool, cf);
    tmpColor.lerp(cHot, Math.min(1, wave * 1.1 + e * 0.25));
    const bright = Math.min(0.62, (0.015 + e * 0.22) * glow * (l === 0 ? 1 : 0.2));
    tmpColor.multiplyScalar(bright);
    inst.setColorAt(i, tmpColor);
  }

  inst.instanceMatrix.needsUpdate = true;
  if (inst.instanceColor) inst.instanceColor.needsUpdate = true;

  // 低频轻微镜头震动
  if (bass > 0.75) {
    dynamicsState.shake = Math.max(dynamicsState.shake, (bass - 0.75) * 0.12);
  }
}

/* ============================================================
 * 调参 / 主题 / 释放
 * ============================================================ */
export function setBrickParam(key: keyof BrickParams, value: number): void {
  VIZ_BRICK_PARAMS[key] = value;
  if (key === 'scale') initVizBrick();
}

export function applyThemeToVizBrick(): void {
  // 颜色每帧从主题读取，这里不需要额外处理（保留接口一致性）
}

export function disposeVizBrick(): void {
  if (resizeHandler) {
    window.removeEventListener('resize', resizeHandler);
    resizeHandler = null;
  }
  if (group) {
    camera.remove(group);
    group = null;
  }
  if (inst) {
    inst.dispose();
    inst = null;
  }
  if (boxGeo) {
    boxGeo.dispose();
    boxGeo = null;
  }
  if (cubeMat) {
    cubeMat.dispose();
    cubeMat = null;
  }
  total = 0;
}

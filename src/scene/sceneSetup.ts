/**
 * sceneSetup.ts — 渲染器、场景、相机、雾、拖拽轨道控制、环境染色
 *
 * 重要设计决策：
 * - 全场景用 MeshBasicMaterial / SpriteMaterial / LineBasicMaterial，
 *   这些材质不受光源影响，性能最优。
 * - 旧版本里加 PointLight 想配合特效打光，但材质类型选错完全无效，
 *   这一版去掉无效光源，改用 fog/clearColor 染色实现"环境被特效染色"
 *   （哥斯拉电影里蓄力时天空被映成蓝色，就是这个思路）。
 * - 渲染器开 ACES Filmic tone mapping + sRGB 输出 + 像素比钳制，
 *   画质接近电影级，性能仍可控。
 */
import * as THREE from 'three';
import { DEPTH, reduceMotion, currentPreset } from './config.js';
import { currentTheme } from './themes.js';

/** WebGL 渲染器（GPU 加速） */
export const renderer = (() => {
  const r = new THREE.WebGLRenderer({
    antialias: true,
    powerPreference: 'high-performance',
    alpha: false,
  });
  r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2) * currentPreset().pixelRatio);
  r.setSize(window.innerWidth, window.innerHeight);
  r.toneMapping = THREE.ACESFilmicToneMapping;
  r.toneMappingExposure = 1.15;
  r.outputColorSpace = THREE.SRGBColorSpace;
  r.domElement.style.touchAction = 'none';
  return r;
})();

/** 3D 场景 */
export const scene = new THREE.Scene();
scene.background = new THREE.Color(currentTheme().uBaseColor1);
scene.fog = new THREE.Fog(currentTheme().uFogColor, 20, 55);

/** 透视相机（更宽的 FOV 匹配截图视角） */
export const camera = new THREE.PerspectiveCamera(
  62,
  window.innerWidth / window.innerHeight,
  0.1,
  200,
);

/** 相机状态（轨道参数 + 自动旋转速度） */
export const camState = {
  distance: 32,
  azimuth: 0,
  elevation: 0.42,
  autoSpin: reduceMotion ? 0 : 0.05,
};

/** 动态状态（镜头震动 + FOV punch，由特效模块写入） */
export const dynamicsState = { shake: 0, fovPunch: 0, timeScale: 1 };

/** 相机注视点（更靠前，让地形中心更突出） */
const lookTarget = new THREE.Vector3(0, 1.2, -DEPTH * 0.2);

/** 根据轨道参数更新相机位置 */
export function updateCameraPosition(): void {
  const r = camState.distance;
  const x = Math.sin(camState.azimuth) * r * Math.cos(camState.elevation);
  const z = Math.cos(camState.azimuth) * r * Math.cos(camState.elevation) - DEPTH * 0.15;
  const y = 2.5 + r * Math.sin(camState.elevation);
  camera.position.set(x, y, z);
  camera.lookAt(lookTarget);
}

/**
 * 低频驱动的镜头呼吸 + 特效叠加的震动 / FOV punch。
 * @param bass 0..1 的低频强度
 *
 * 幅度已大幅压低：FOV 呼吸 ±1.5°（原版 ±5°），
 * shake 只在原子吐息释放瞬间触发，平时为 0。
 */
export function applyCameraDynamics(bass: number): void {
  camera.fov = 62 - bass * 1.5 - dynamicsState.fovPunch;
  dynamicsState.fovPunch *= 0.85;
  camera.updateProjectionMatrix();
  if (dynamicsState.shake > 0.002) {
    camera.position.x += (Math.random() - 0.5) * dynamicsState.shake;
    camera.position.y += (Math.random() - 0.5) * dynamicsState.shake * 0.6;
    dynamicsState.shake *= 0.85;
  }
}

/**
 * 临时把雾色 / 背景色往某个颜色染过去。
 * amount=0 时完全是主题原色，amount=1 时完全变成目标色。
 * 用于哥斯拉蓄力 / 释放时环境被染成电光蓝。
 */
export function tintEnvironment(color: THREE.Color, amount: number): void {
  const base = new THREE.Color(currentTheme().uFogColor);
  const tinted = base.clone().lerp(color, Math.min(1, Math.max(0, amount)));
  scene.fog!.color.copy(tinted);
  renderer.setClearColor(tinted, 1);
}

/** 恢复主题原色 */
export function resetEnvironmentTint(): void {
  const theme = currentTheme();
  scene.background = new THREE.Color(theme.uBaseColor1);
  scene.fog!.color = new THREE.Color(theme.uFogColor);
  renderer.setClearColor(theme.uBaseColor1, 1);
}

/** 初始化拖拽轨道 + 滚轮缩放 + 窗口 resize 监听 */
export function initCameraControls(domElement: HTMLElement): void {
  let isDragging = false;
  let lastPointer = { x: 0, y: 0 };

  domElement.addEventListener('pointerdown', (e: PointerEvent) => {
    isDragging = true;
    lastPointer = { x: e.clientX, y: e.clientY };
  });
  window.addEventListener('pointerup', () => {
    isDragging = false;
  });
  window.addEventListener('pointermove', (e: PointerEvent) => {
    if (!isDragging) return;
    const dx = e.clientX - lastPointer.x;
    const dy = e.clientY - lastPointer.y;
    lastPointer = { x: e.clientX, y: e.clientY };
    camState.azimuth -= dx * 0.0035;
    camState.elevation = Math.min(1.1, Math.max(0.08, camState.elevation + dy * 0.0025));
  });
  domElement.addEventListener(
    'wheel',
    (e: WheelEvent) => {
      camState.distance = Math.min(50, Math.max(10, camState.distance + e.deltaY * 0.02));
      e.preventDefault();
    },
    { passive: false },
  );

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });
}

resetEnvironmentTint();
updateCameraPosition();

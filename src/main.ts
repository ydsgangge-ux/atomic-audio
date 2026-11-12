/**
 * main.ts — 应用入口
 *
 * 职责：
 * 1. 挂载 Three.js 渲染器到 DOM
 * 2. 初始化后处理管线
 * 3. 绑定 UI 按钮（系统音频 / 麦克风 / Demo / 原子吐息 / 主题切换 / 灵敏度 / 旋转）
 * 4. 主渲染循环：采样频谱 → 更新地形 → 更新粒子 → 更新原子吐息 → 后处理渲染
 * 5. 状态指示灯 + EQ 实时读数联动
 *
 * 适配新的 8 频段音频数据结构 AudioData。
 */
import './scene/sceneSetup.js';
import {
  renderer, scene, camera, camState, updateCameraPosition,
  applyCameraDynamics, dynamicsState, initCameraControls,
} from './scene/sceneSetup.js';
import {
  updateTerrain, updateStars, addRipple, applyThemeToTerrain, setClockTime,
  setGlowOverride, setEchoOverride, clearOverrides,
  setRippleColor2Override, setRippleCountMul, getRippleCountMul,
  setBassBoost, setTrebleBoost, setIdleAmp,
} from './scene/terrain.js';
import { transientConfig } from './scene/audio.js';
import { spawnMeteor, updateMeteors, updateSparks } from './scene/particles.js';
import {
  isBreathActive, triggerAtomicBreath, updateAtomicBreath,
  updateBreathEffectRings, checkClimax,
} from './scene/atomicBreath.js';
import { initPostFX, updatePostFX, render, applyQualityToPostFX } from './scene/postFX.js';
import { setQualityLevel, getQuality, type QualityLevel, getVizMode, setVizMode, type VizMode } from './scene/config.js';
import { initVizSphere, updateVizSphere, applyThemeToVizSphere, disposeVizSphere } from './scene/vizSphere.js';
import { initVizRing, updateVizRing, applyThemeToVizRing, disposeVizRing } from './scene/vizRing.js';
import { initVizParticles, updateVizParticles, applyThemeToVizParticles, disposeVizParticles } from './scene/vizParticles.js';
import { initVizBlackHole, updateVizBlackHole, applyThemeToVizBlackHole, disposeVizBlackHole, setBlackHoleParam, VIZ_BH_PARAMS } from './scene/vizBlackHole.js';
import { initVizSaturn, updateVizSaturn, applyThemeToVizSaturn, disposeVizSaturn, setSaturnParam, VIZ_SATURN_PARAMS } from './scene/vizSaturn.js';
import { initVizSmoke, updateVizSmoke, applyThemeToVizSmoke, disposeVizSmoke, setSmokeParam, VIZ_SMOKE_PARAMS } from './scene/vizSmoke.js';
import { initVizTesseract, updateVizTesseract, applyThemeToVizTesseract, disposeVizTesseract, setTesseractParam, VIZ_TESS_PARAMS } from './scene/vizTesseract.js';
import { initVizTron, updateVizTron, applyThemeToVizTron, disposeVizTron, setTronParam, VIZ_TRON_PARAMS } from './scene/vizTron.js';
import { initVizFireworks, updateVizFireworks, applyThemeToVizFireworks, disposeVizFireworks, setFireworksParam, VIZ_FW_PARAMS } from './scene/vizFireworks.js';
import { initVizBrick, updateVizBrick, applyThemeToVizBrick, disposeVizBrick, setBrickParam, VIZ_BRICK_PARAMS } from './scene/vizBrick.js';
import { initVizArmillary, updateVizArmillary, applyThemeToVizArmillary, disposeVizArmillary, setArmillaryParam, VIZ_ARM_PARAMS } from './scene/vizArmillary.js';
import { initVizStage, updateVizStage, applyThemeToVizStage, disposeVizStage, setStageParam, VIZ_STAGE_PARAMS } from './scene/vizStage.js';
import { initVizUnderwater, updateVizUnderwater, applyThemeToVizUnderwater, disposeVizUnderwater, setUnderwaterParam, VIZ_UW_PARAMS } from './scene/vizUnderwater.js';
import { initVizFlag, updateVizFlag, applyThemeToVizFlag, disposeVizFlag, setFlagParam, VIZ_FLAG_PARAMS } from './scene/vizFlag.js';
import { initVizKaleidoscope, updateVizKaleidoscope, applyThemeToVizKaleidoscope, disposeVizKaleidoscope, setKalParam, VIZ_KAL_PARAMS } from './scene/vizKaleidoscope.js';
import { initVizKaleido, updateVizKaleido, applyThemeToVizKaleido, disposeVizKaleido, setKaleidoParam, VIZ_KALEIDO_PARAMS } from './scene/vizKaleido.js';
import { initVizKaleidoMotion, updateVizKaleidoMotion, applyThemeToVizKaleidoMotion, disposeVizKaleidoMotion, setKaleidoMotionParam, VIZ_KALEIDO_MOTION_PARAMS } from './scene/vizKaleidoMotion.js';
import {
  audioState, onStatusChange, setSensitivity, startSystemAudio,
  startMic, stopMic, startDemo, stopDemo, sampleSpectrum, detectTransients,
} from './scene/audio.js';
import { currentTheme, setThemeById, getThemeId, listThemes } from './scene/themes.js';

/* ---------- 1. 挂载渲染器 ---------- */
const sceneRoot = document.getElementById('scene-root');
if (!sceneRoot) throw new Error('#scene-root not found');
sceneRoot.appendChild(renderer.domElement);

/* ---------- 2. 初始化后处理 ---------- */
initPostFX();

/* ---------- 2.5 初始化可视化模式（pillars 模式由 terrain.ts 自动初始化） ---------- */
// 在 init 之前从 localStorage 恢复参数（确保 layers 等初始化时参数生效）
{
  const PARAMS_KEY = 'atomic-audio-viz-params';
  let saved: Record<string, Record<string, number>> = {};
  try { saved = JSON.parse(localStorage.getItem(PARAMS_KEY) || '{}'); } catch { /* ignore */ }
  const m = getVizMode();
  if (m === 'blackhole' && saved.blackhole) Object.assign(VIZ_BH_PARAMS, saved.blackhole);
  else if (m === 'saturn' && saved.saturn) Object.assign(VIZ_SATURN_PARAMS, saved.saturn);
  else if (m === 'smoke' && saved.smoke) Object.assign(VIZ_SMOKE_PARAMS, saved.smoke);
  else if (m === 'tesseract' && saved.tesseract) Object.assign(VIZ_TESS_PARAMS, saved.tesseract);
  else if (m === 'tron' && saved.tron) Object.assign(VIZ_TRON_PARAMS, saved.tron);
  else if (m === 'fireworks' && saved.fireworks) Object.assign(VIZ_FW_PARAMS, saved.fireworks);
  else if (m === 'brick' && saved.brick) Object.assign(VIZ_BRICK_PARAMS, saved.brick);
  else if (m === 'armillary' && saved.armillary) Object.assign(VIZ_ARM_PARAMS, saved.armillary);
  else if (m === 'stage' && saved.stage) Object.assign(VIZ_STAGE_PARAMS, saved.stage);
  else if (m === 'underwater' && saved.underwater) Object.assign(VIZ_UW_PARAMS, saved.underwater);
  else if (m === 'flag' && saved.flag) Object.assign(VIZ_FLAG_PARAMS, saved.flag);
  else if (m === 'kaleidoscope' && saved.kaleidoscope) Object.assign(VIZ_KAL_PARAMS, saved.kaleidoscope);
  else if (m === 'kaleido' && saved.kaleido) Object.assign(VIZ_KALEIDO_PARAMS, saved.kaleido);
  else if (m === 'kaleidoMotion' && saved.kaleidoMotion) Object.assign(VIZ_KALEIDO_MOTION_PARAMS, saved.kaleidoMotion);
}
const _initViz = getVizMode();
if (_initViz === 'sphere') initVizSphere();
else if (_initViz === 'ring') initVizRing();
else if (_initViz === 'particles') initVizParticles();
else if (_initViz === 'blackhole') initVizBlackHole();
else if (_initViz === 'saturn') initVizSaturn();
else if (_initViz === 'smoke') initVizSmoke();
else if (_initViz === 'tesseract') initVizTesseract();
else if (_initViz === 'tron') initVizTron();
else if (_initViz === 'fireworks') initVizFireworks();
else if (_initViz === 'brick') initVizBrick();
else if (_initViz === 'armillary') initVizArmillary();
else if (_initViz === 'stage') initVizStage();
else if (_initViz === 'underwater') initVizUnderwater();
else if (_initViz === 'flag') initVizFlag();
else if (_initViz === 'kaleidoscope') initVizKaleidoscope();
else if (_initViz === 'kaleido') initVizKaleido();
else if (_initViz === 'kaleidoMotion') initVizKaleidoMotion();

/** 主题切换时同步应用到当前可视化模式 */
function applyThemeToCurrentViz(): void {
  const m = getVizMode();
  if (m === 'sphere') applyThemeToVizSphere();
  else if (m === 'ring') applyThemeToVizRing();
  else if (m === 'particles') applyThemeToVizParticles();
  else if (m === 'blackhole') applyThemeToVizBlackHole();
  else if (m === 'saturn') applyThemeToVizSaturn();
  else if (m === 'smoke') applyThemeToVizSmoke();
  else if (m === 'tesseract') applyThemeToVizTesseract();
  else if (m === 'tron') applyThemeToVizTron();
  else if (m === 'fireworks') applyThemeToVizFireworks();
  else if (m === 'brick') applyThemeToVizBrick();
  else if (m === 'armillary') applyThemeToVizArmillary();
  else if (m === 'stage') applyThemeToVizStage();
  else if (m === 'underwater') applyThemeToVizUnderwater();
  else if (m === 'flag') applyThemeToVizFlag();
  else if (m === 'kaleidoscope') applyThemeToVizKaleidoscope();
  else if (m === 'kaleido') applyThemeToVizKaleido();
  else if (m === 'kaleidoMotion') applyThemeToVizKaleidoMotion();
  // pillars 模式由 applyThemeToTerrain 处理
  applyThemeToTerrain();
}

/* ---------- 3. 初始化相机控制 ---------- */
initCameraControls(renderer.domElement);

/* ---------- 4. UI 元素引用 ---------- */
const $ = (id: string) => document.getElementById(id);
const btnSystem = $('btn-system');
const btnMic = $('btn-mic');
const btnDemo = $('btn-demo');
const btnBreath = $('btn-breath');
const swatches = $('swatches');
const sensSlider = $('sens-slider') as HTMLInputElement | null;
const rotSlider = $('rot-slider') as HTMLInputElement | null;
const statusDot = $('status-dot');
const statusText = $('status-text');
const eqBass = $('eq-bass');
const eqMid = $('eq-mid');
const eqTreble = $('eq-treble');
const loading = $('loading');

/* ---------- 5. 主题切换色块 ---------- */
function renderSwatches(): void {
  if (!swatches) return;
  swatches.innerHTML = '';
  const currentId = getThemeId();
  for (const theme of listThemes()) {
    const sw = document.createElement('div');
    sw.className = 'swatch' + (theme.id === currentId ? ' active' : '');
    sw.title = theme.name;
    // 用 coolCore 颜色做色块预览
    const c = theme.uCoolCore;
    const hex = '#' + [c.r, c.g, c.b]
      .map((v) => Math.round(v * 255).toString(16).padStart(2, '0'))
      .join('');
    sw.style.background = hex;
    sw.addEventListener('click', () => {
      setThemeById(theme.id);
      applyThemeToCurrentViz();
      renderSwatches();
    });
    swatches.appendChild(sw);
  }
}
renderSwatches();

/* ---------- 6. 按钮事件 ---------- */
async function setActiveButton(active: 'system' | 'mic' | 'demo' | null): Promise<void> {
  [btnSystem, btnMic, btnDemo].forEach((b) => b?.classList.remove('active'));
  if (active === 'system' && btnSystem) btnSystem.classList.add('active');
  if (active === 'mic' && btnMic) btnMic.classList.add('active');
  if (active === 'demo' && btnDemo) btnDemo.classList.add('active');
}

btnSystem?.addEventListener('click', async () => {
  const ok = await startSystemAudio();
  if (ok) {
    setActiveButton('system');
  } else {
    await startMic();
    setActiveButton('mic');
  }
});

btnMic?.addEventListener('click', async () => {
  if (audioState.sourceType === 'mic') {
    stopMic();
    setActiveButton(null);
  } else {
    await startMic();
    setActiveButton('mic');
  }
});

btnDemo?.addEventListener('click', () => {
  if (audioState.sourceType === 'demo') {
    stopDemo();
    setActiveButton(null);
  } else {
    startDemo();
    setActiveButton('demo');
  }
});

btnBreath?.addEventListener('click', () => {
  if (!isBreathActive()) {
    triggerAtomicBreath(0, -12);
  }
});

sensSlider?.addEventListener('input', () => {
  setSensitivity(parseFloat(sensSlider.value));
});

rotSlider?.addEventListener('input', () => {
  camState.autoSpin = parseFloat(rotSlider.value);
});
// 注：调参面板的滑块同步逻辑在文件末尾（非壁纸模式时启用）

/* ---------- 7. 状态指示联动 ---------- */
onStatusChange((source) => {
  const labels: Record<string, string> = {
    idle: '待机',
    system: '系统音频',
    mic: '麦克风',
    demo: 'Demo 节奏',
    error: '音频错误',
  };
  if (statusText) statusText.textContent = labels[source] || source;
  if (statusDot) {
    if (source === 'idle' || source === 'error') {
      statusDot.classList.remove('live');
    } else {
      statusDot.classList.add('live');
    }
  }
});

/* ---------- 8. 移除加载遮罩 + 启动时尝试自动连接系统音频 ---------- */
/** 关闭加载遮罩。不依赖音频采集结果，避免采集无响应时永久卡在加载页 */
function hideLoading(): void {
  if (!loading) return;
  (loading as HTMLElement).style.opacity = '0';
  setTimeout(() => loading.remove(), 500);
}
// 场景初始化完成即可进入，不等系统音频
requestAnimationFrame(hideLoading);
setTimeout(hideLoading, 1200);

(async () => {
  await new Promise((r) => setTimeout(r, 500));
  const ok = await startSystemAudio();
  if (ok) setActiveButton('system');
})();

/* ---------- 9. 主渲染循环 ---------- */
let lastFrameTime = performance.now();
let meteorSpawnTimer = 0;

/** 光波种类掩码：bit0=鼓点, bit1=高频, bit2=流星落地, bit3=原子吐息 */
let rippleMask = 0b1111;
export function getRippleMask(): number { return rippleMask; }
let clockAccum = 0;

function loop(): void {
  const now = performance.now();
  const rawDt = now - lastFrameTime;
  lastFrameTime = now;
  const dt = rawDt * dynamicsState.timeScale;
  const dtk = dt / 16.67;
  clockAccum += dt / 1000;
  setClockTime(clockAccum);

  // === 音频采样（8 频段） ===
  const data = sampleSpectrum();
  const { kicked, sparked } = detectTransients(data.legacyBass, data.legacyTreble, now);

  // 光波触发：鼓点（中心 bit0）/ 高频（外围 bit1）
  // 光波数量倍率 = 单次触发的光波数：<1 按概率生成 1 个，>=1 生成 N 个
  // 每帧最多触发一次（kicked 优先），避免同时出现 7-8 个光波
  const mul = getRippleCountMul();
  const mask = getRippleMask();
  const kickOk = kicked && (mask & 1);
  const sparkOk = sparked && (mask & 2);
  if (mul > 0 && (kickOk || sparkOk)) {
    // <1 时按概率决定是否触发；>=1 时必定触发
    const shouldTrigger = mul >= 1 ? true : Math.random() < mul;
    if (shouldTrigger) {
      const dropCount = mul >= 1 ? Math.max(1, Math.round(mul)) : 1;
      // kicked 优先用中心区域，sparked 用外围环带
      const isCenter = kickOk;
      for (let d = 0; d < dropCount; d++) {
        const angle = Math.random() * Math.PI * 2;
        const dist = isCenter ? Math.random() * 8 : 20 + Math.random() * 15;
        const strength = isCenter
          ? Math.min(data.legacyBass * 3.0, 4.0)
          : Math.min(data.legacyTreble * 1.5, 1.5);
        addRipple(Math.cos(angle) * dist, Math.sin(angle) * dist, strength);
      }
    }
  }
  // 流星：高频瞬态触发
  if (sparked) {
    meteorSpawnTimer += 1;
    if (transientConfig.meteorEnabled && meteorSpawnTimer % 3 === 0) spawnMeteor();
  }
  if (transientConfig.meteorEnabled && data.legacyTreble > 0.2 && Math.random() < transientConfig.meteorIdleProbability) spawnMeteor();

  // === 更新场景 ===
  const _viz = getVizMode();
  if (_viz === 'sphere') updateVizSphere(now, dt, data);
  else if (_viz === 'ring') updateVizRing(now, dt, data);
  else if (_viz === 'particles') updateVizParticles(now, dt, data);
  else if (_viz === 'blackhole') updateVizBlackHole(now, dt, data);
  else if (_viz === 'saturn') updateVizSaturn(now, dt, data);
  else if (_viz === 'smoke') updateVizSmoke(now, dt, data);
  else if (_viz === 'tesseract') updateVizTesseract(now, dt, data);
  else if (_viz === 'tron') updateVizTron(now, dt, data);
  else if (_viz === 'fireworks') updateVizFireworks(now, dt, data);
  else if (_viz === 'brick') updateVizBrick(now, dt, data);
  else if (_viz === 'armillary') updateVizArmillary(now, dt, data);
  else if (_viz === 'stage') updateVizStage(now, dt, data);
  else if (_viz === 'underwater') updateVizUnderwater(now, dt, data);
  else if (_viz === 'flag') updateVizFlag(now, dt, data);
  else if (_viz === 'kaleidoscope') updateVizKaleidoscope(now, dt, data);
  else if (_viz === 'kaleido') updateVizKaleido(now, dt, data);
  else if (_viz === 'kaleidoMotion') updateVizKaleidoMotion(now, dt, data);
  else updateTerrain(now, dt, data);
  updateStars(dt);
  updateMeteors(dtk);
  updateSparks(dt, dtk);

  // === 原子吐息（仅 pillars 模式触发，新 4 个模式禁用） ===
  const _vizForBreath = getVizMode();
  if (_vizForBreath === 'pillars' || _vizForBreath === 'sphere' || _vizForBreath === 'ring' || _vizForBreath === 'particles') {
    checkClimax(data.legacyBass, data.legacyTreble, now);
  }
  updateAtomicBreath(now, dt);
  updateBreathEffectRings(dtk);

  // === 相机动态 ===
  camState.azimuth += camState.autoSpin * 0.001 * dt;
  // tron / brick 模式：相机由 HUD 模式控制，跳过轨道相机
  if (_viz !== 'tron' && _viz !== 'brick') {
    updateCameraPosition();
    applyCameraDynamics(data.legacyBass);
  }

  // === 后处理 ===
  const breathIntensity = isBreathActive() ? 0.6 : 0;
  updatePostFX(now, breathIntensity);
  render();

  // === UI 读数更新 ===
  if (eqBass) (eqBass as HTMLElement).style.width = `${Math.min(100, data.legacyBass * 100)}%`;
  if (eqMid) (eqMid as HTMLElement).style.width = `${Math.min(100, data.legacyMid * 100)}%`;
  if (eqTreble) (eqTreble as HTMLElement).style.width = `${Math.min(100, data.legacyTreble * 100)}%`;

  requestAnimationFrame(loop);
}

requestAnimationFrame(loop);

/* ---------- 10. Electron 托盘 IPC + 壁纸模式 ---------- */
const desktop = (window as unknown as {
  atomicDesktop?: {
    isElectron: boolean;
    isWallpaperMode: boolean;
    onSetTheme: (cb: (id: string) => void) => void;
    onTriggerBreath: (cb: () => void) => void;
  };
}).atomicDesktop;

if (desktop?.isWallpaperMode) {
  // 壁纸模式：隐藏所有 UI 覆盖层，只保留 3D 场景和闪屏特效
  ['hud-top', 'dock', 'swatches', 'side-panel'].forEach((id) => {
    document.getElementById(id)?.style.setProperty('display', 'none');
  });
}

if (desktop?.onSetTheme) {
  desktop.onSetTheme((id: string) => {
    setThemeById(id);
    applyThemeToCurrentViz();
    renderSwatches();
  });
}

if (desktop?.onTriggerBreath) {
  desktop.onTriggerBreath(() => {
    if (!isBreathActive()) triggerAtomicBreath(0, -12);
  });
}

/* ---------- 11. 右键菜单 + 调参面板 ---------- */
const contextMenu = $('context-menu');
const tunePanel = $('tune-panel');

// 壁纸模式下禁用右键菜单和调参面板（UI 已隐藏）
if (!desktop?.isWallpaperMode) {
  // 右键弹出菜单
  window.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (!contextMenu) return;
    contextMenu.classList.add('visible');
    // 防止超出屏幕
    const x = Math.min(e.clientX, window.innerWidth - 200);
    const y = Math.min(e.clientY, window.innerHeight - 260);
    contextMenu.style.left = x + 'px';
    contextMenu.style.top = y + 'px';
  });

  // 点击其他地方关闭菜单
  window.addEventListener('click', (e) => {
    if (!contextMenu) return;
    if (!contextMenu.contains(e.target as Node)) {
      contextMenu.classList.remove('visible');
    }
  });

  // 调参面板开关
  $('ctx-tune')?.addEventListener('click', () => {
    tunePanel?.classList.toggle('visible');
    contextMenu?.classList.remove('visible');
  });

  // 触发原子吐息
  $('ctx-breath')?.addEventListener('click', () => {
    if (!isBreathActive()) triggerAtomicBreath(0, -12);
    contextMenu?.classList.remove('visible');
  });

  // 主题列表
  const themesList = $('ctx-themes-list');
  const themesToggle = $('ctx-themes-toggle');
  themesToggle?.addEventListener('click', () => {
    if (themesList) themesList.style.display = themesList.style.display === 'none' ? 'block' : 'none';
  });

  if (themesList) {
    themesList.innerHTML = '';
    for (const theme of listThemes()) {
      const chip = document.createElement('div');
      chip.className = 'ctx-theme-chip';
      chip.dataset.themeId = theme.id;
      const c = theme.uCoolCore;
      const hex = '#' + [c.r, c.g, c.b]
        .map((v) => Math.round(v * 255).toString(16).padStart(2, '0'))
        .join('');
      chip.innerHTML = `<div class="ctx-dot" style="background:${hex}"></div><span>${theme.name}</span>`;
      chip.addEventListener('click', () => {
        setThemeById(theme.id);
        applyThemeToCurrentViz();
        renderSwatches();
        updateTuneSlidersFromTheme();
        contextMenu?.classList.remove('visible');
      });
      themesList.appendChild(chip);
    }
  }

  // 重置调参
  $('ctx-reset-tune')?.addEventListener('click', () => {
    clearOverrides();
    updateTuneSlidersFromTheme();
    contextMenu?.classList.remove('visible');
  });

  // 应用为动态壁纸
  $('ctx-wallpaper')?.addEventListener('click', async () => {
    contextMenu?.classList.remove('visible');
    const api = (window as any).atomicDesktop;
    if (!api?.applyWallpaper) {
      alert('动态壁纸功能仅在 Electron 桌面版可用');
      return;
    }
    const result = await api.applyWallpaper();
    if (!result.ok) {
      alert('嵌入壁纸失败：' + (result.error || '未知错误'));
    }
  });

  // 监听壁纸激活（主进程嵌入成功后通知渲染进程隐藏 UI）
  (window as any).atomicDesktop?.onWallpaperActive?.(() => {
    document.getElementById('dock')!.style.display = 'none';
    document.getElementById('swatches')!.style.display = 'none';
    document.getElementById('side-panel')!.style.display = 'none';
    document.getElementById('tune-panel')!.style.display = 'none';
    document.getElementById('context-menu')!.style.display = 'none';
  });

  // 调参滑块
  const tuneGlow = $('tune-glow') as HTMLInputElement | null;
  const tuneEcho = $('tune-echo') as HTMLInputElement | null;
  const tuneSens = $('tune-sens') as HTMLInputElement | null;
  const tuneRot = $('tune-rot') as HTMLInputElement | null;
  const valGlow = $('val-glow');
  const valEcho = $('val-echo');
  const valSens = $('val-sens');
  const valRot = $('val-rot');

  tuneGlow?.addEventListener('input', () => {
    const v = parseFloat(tuneGlow.value);
    setGlowOverride(v);
    if (valGlow) valGlow.textContent = v.toFixed(2);
  });

  tuneEcho?.addEventListener('input', () => {
    const v = parseFloat(tuneEcho.value);
    setEchoOverride(v);
    if (valEcho) valEcho.textContent = v.toFixed(2);
  });

  tuneSens?.addEventListener('input', () => {
    const v = parseFloat(tuneSens.value);
    setSensitivity(v);
    if (valSens) valSens.textContent = v.toFixed(2);
    // 同步左下角滑块
    if (sensSlider) sensSlider.value = String(v);
  });

  tuneRot?.addEventListener('input', () => {
    const v = parseFloat(tuneRot.value);
    camState.autoSpin = v;
    if (valRot) valRot.textContent = v.toFixed(2);
    // 同步左下角滑块
    if (rotSlider) rotSlider.value = String(v);
  });

  // 水滴颜色
  const tuneRippleColor = $('tune-ripple-color') as HTMLInputElement | null;
  const valRippleColor = $('val-ripple-color');
  tuneRippleColor?.addEventListener('input', () => {
    const hex = tuneRippleColor.value;
    setRippleColor2Override(hex);
    if (valRippleColor) valRippleColor.textContent = hex.toUpperCase();
  });

  // 水滴数量
  const tuneRippleCount = $('tune-ripple-count') as HTMLInputElement | null;
  const valRippleCount = $('val-ripple-count');
  tuneRippleCount?.addEventListener('input', () => {
    const v = parseFloat(tuneRippleCount.value);
    setRippleCountMul(v);
    if (valRippleCount) valRippleCount.textContent = v.toFixed(1);
  });

  // 低音强度
  const tuneBass = $('tune-bass') as HTMLInputElement | null;
  const valBass = $('val-bass');
  tuneBass?.addEventListener('input', () => {
    const v = parseFloat(tuneBass.value);
    setBassBoost(v);
    if (valBass) valBass.textContent = v.toFixed(2);
  });

  // 高频强度
  const tuneTreble = $('tune-treble') as HTMLInputElement | null;
  const valTreble = $('val-treble');
  tuneTreble?.addEventListener('input', () => {
    const v = parseFloat(tuneTreble.value);
    setTrebleBoost(v);
    if (valTreble) valTreble.textContent = v.toFixed(2);
  });

  // 波纹开关
  const tuneRippleOn = $('tune-ripple-on') as HTMLInputElement | null;
  const valRippleOn = $('val-ripple-on');
  tuneRippleOn?.addEventListener('input', () => {
    const v = parseInt(tuneRippleOn.value, 10);
    // 位含义固定：bit0=鼓点, bit1=高频, bit2=流星, bit3=原子吐息
    // 滑块顺序（高频太频繁，放到最后才开启，与原子吐息互换）：
    //   v=0 → 全关
    //   v=1 → 鼓点                     = 0b0001
    //   v=2 → 鼓点 + 流星               = 0b0101
    //   v=3 → 鼓点 + 流星 + 原子吐息     = 0b1101
    //   v=4 → 鼓点 + 流星 + 原子吐息 + 高频 = 0b1111
    const MASK_MAP = [0b0000, 0b0001, 0b0101, 0b1101, 0b1111];
    rippleMask = MASK_MAP[v] ?? 0;
    if (valRippleOn) valRippleOn.textContent = String(v);
  });

  // 波纹灵敏度（bass 阈值）
  const tuneBassThr = $('tune-bass-thr') as HTMLInputElement | null;
  const valBassThr = $('val-bass-thr');
  tuneBassThr?.addEventListener('input', () => {
    const v = parseFloat(tuneBassThr.value);
    transientConfig.bassThreshold = v;
    if (valBassThr) valBassThr.textContent = v.toFixed(2);
  });

  // 波纹间隔
  const tuneBassInt = $('tune-bass-int') as HTMLInputElement | null;
  const valBassInt = $('val-bass-int');
  tuneBassInt?.addEventListener('input', () => {
    const v = parseFloat(tuneBassInt.value);
    transientConfig.bassIntervalMs = v;
    if (valBassInt) valBassInt.textContent = String(Math.round(v));
  });

  // 流星开关
  const tuneMeteorOn = $('tune-meteor-on') as HTMLInputElement | null;
  const valMeteorOn = $('val-meteor-on');
  tuneMeteorOn?.addEventListener('input', () => {
    const on = tuneMeteorOn.value === '1';
    transientConfig.meteorEnabled = on;
    if (valMeteorOn) valMeteorOn.textContent = on ? '开' : '关';
  });

  // 流星概率
  const tuneMeteorProb = $('tune-meteor-prob') as HTMLInputElement | null;
  const valMeteorProb = $('val-meteor-prob');
  tuneMeteorProb?.addEventListener('input', () => {
    const v = parseFloat(tuneMeteorProb.value);
    transientConfig.trebleProbability = v;
    if (valMeteorProb) valMeteorProb.textContent = v.toFixed(2);
  });

  // 空闲起伏
  const tuneIdle = $('tune-idle') as HTMLInputElement | null;
  const valIdle = $('val-idle');
  tuneIdle?.addEventListener('input', () => {
    const v = parseFloat(tuneIdle.value);
    setIdleAmp(v);
    if (valIdle) valIdle.textContent = v.toFixed(2);
  });

  // 视角距离
  const tuneCamDist = $('tune-cam-dist') as HTMLInputElement | null;
  const valCamDist = $('val-cam-dist');
  tuneCamDist?.addEventListener('input', () => {
    const v = parseFloat(tuneCamDist.value);
    camState.distance = v;
    if (valCamDist) valCamDist.textContent = String(Math.round(v));
  });

  // 水平角度
  const tuneCamAzi = $('tune-cam-azi') as HTMLInputElement | null;
  const valCamAzi = $('val-cam-azi');
  tuneCamAzi?.addEventListener('input', () => {
    const v = parseFloat(tuneCamAzi.value);
    camState.azimuth = v;
    if (valCamAzi) valCamAzi.textContent = Math.round(v * 180 / Math.PI) + '°';
  });

  // 垂直仰角
  const tuneCamEle = $('tune-cam-ele') as HTMLInputElement | null;
  const valCamEle = $('val-cam-ele');
  tuneCamEle?.addEventListener('input', () => {
    const v = parseFloat(tuneCamEle.value);
    camState.elevation = v;
    if (valCamEle) valCamEle.textContent = Math.round(v * 180 / Math.PI) + '°';
  });

  // 画质档位（切换后需刷新以重建几何）
  const tuneQuality = $('tune-quality') as HTMLSelectElement | null;
  const valQuality = $('val-quality');
  // 初始化为当前档位
  if (tuneQuality) tuneQuality.value = getQuality();
  tuneQuality?.addEventListener('change', () => {
    const q = tuneQuality.value as QualityLevel;
    setQualityLevel(q);
    applyQualityToPostFX();
    const labelMap: Record<QualityLevel, string> = { low: '低', medium: '中', high: '高', ultra: '极致', insane: '发烧' };
    if (valQuality) valQuality.textContent = labelMap[q];
    // 几何参数（网格密度/柱宽/像素比）需刷新页面才能生效
    setTimeout(() => location.reload(), 200);
  });

  // 可视化模式切换（需刷新以重建场景）
  const tuneViz = $('tune-viz') as HTMLSelectElement | null;
  const valViz = $('val-viz');
  if (tuneViz) tuneViz.value = getVizMode();
  tuneViz?.addEventListener('change', () => {
    const m = tuneViz.value as VizMode;
    setVizMode(m);
    const vizLabel: Record<VizMode, string> = {
      pillars: '柱状阵列', sphere: '呼吸球', ring: '频谱光环', particles: '粒子云',
      blackhole: '黑洞', saturn: '土星', smoke: '烟雾', tesseract: '四维空间',
      tron: '光轮隧道', fireworks: '烟花夜空', brick: '掌机赛车',
      armillary: '浑天仪', stage: '舞台灯光秀', underwater: '海底场景', flag: '广场升旗', kaleidoscope: '万花筒', kaleido: '新万花筒', kaleidoMotion: '运动万花筒',
    };
    if (valViz) valViz.textContent = vizLabel[m];
    // 切换专属调参面板的显隐
    document.querySelectorAll<HTMLElement>('[data-viz]').forEach(el => {
      el.style.display = el.dataset.viz === m ? '' : 'none';
    });
    // 切换模式需刷新页面重建场景
    setTimeout(() => location.reload(), 200);
  });

  // 重置按钮
  $('tune-reset-btn')?.addEventListener('click', () => {
    clearOverrides();
    updateTuneSlidersFromTheme();
    // 重置光波数量到默认 1.0
    setRippleCountMul(1.0);
    if (tuneRippleCount) tuneRippleCount.value = '1.0';
    if (valRippleCount) valRippleCount.textContent = '1.0';
    // 重置低音/高频/空闲
    setBassBoost(1.0); setTrebleBoost(1.0); setIdleAmp(1.0);
    if (tuneBass) tuneBass.value = '1.0'; if (valBass) valBass.textContent = '1.00';
    if (tuneTreble) tuneTreble.value = '1.0'; if (valTreble) valTreble.textContent = '1.00';
    if (tuneIdle) tuneIdle.value = '1.0'; if (valIdle) valIdle.textContent = '1.00';
    // 重置波纹/流星参数
    transientConfig.rippleEnabled = true;
    transientConfig.meteorEnabled = true;
    transientConfig.bassThreshold = 0.16;
    transientConfig.bassIntervalMs = 220;
    transientConfig.trebleProbability = 0.4;
    transientConfig.meteorIdleProbability = 0.02;
    if (tuneRippleOn) { tuneRippleOn.value = '4'; rippleMask = 0b1111; } if (valRippleOn) valRippleOn.textContent = '4';
    if (tuneMeteorOn) tuneMeteorOn.value = '1'; if (valMeteorOn) valMeteorOn.textContent = '开';
    if (tuneBassThr) tuneBassThr.value = '0.16'; if (valBassThr) valBassThr.textContent = '0.16';
    if (tuneBassInt) tuneBassInt.value = '220'; if (valBassInt) valBassInt.textContent = '220';
    if (tuneMeteorProb) tuneMeteorProb.value = '0.4'; if (valMeteorProb) valMeteorProb.textContent = '0.40';
    // 重置相机
    camState.distance = 32; camState.azimuth = 0; camState.elevation = 0.42;
    if (tuneCamDist) tuneCamDist.value = '32'; if (valCamDist) valCamDist.textContent = '32';
    if (tuneCamAzi) tuneCamAzi.value = '0'; if (valCamAzi) valCamAzi.textContent = '0°';
    if (tuneCamEle) tuneCamEle.value = '0.42'; if (valCamEle) valCamEle.textContent = '24°';
    // 重置光波颜色到主题默认
    const t = currentTheme();
    const hex = '#' + t.uRippleColor2.getHexString();
    if (tuneRippleColor) tuneRippleColor.value = hex;
    if (valRippleColor) valRippleColor.textContent = hex.toUpperCase();
  });

  // 切换主题时同步调参滑块到主题默认值
  function updateTuneSlidersFromTheme(): void {
    const t = currentTheme();
    if (tuneGlow) { tuneGlow.value = String(t.uGlowIntensity); if (valGlow) valGlow.textContent = t.uGlowIntensity.toFixed(2); }
    if (tuneEcho) { tuneEcho.value = String(t.uEchoBoost); if (valEcho) valEcho.textContent = t.uEchoBoost.toFixed(2); }
    // 同步水滴颜色到主题默认
    const hex = '#' + t.uRippleColor2.getHexString();
    if (tuneRippleColor) tuneRippleColor.value = hex;
    if (valRippleColor) valRippleColor.textContent = hex.toUpperCase();
  }
  updateTuneSlidersFromTheme();

  /* ===== 新增 4 个模式专属调参 ===== */
  // 启动时显示当前模式的面板
  {
    const curMode = getVizMode();
    document.querySelectorAll<HTMLElement>('[data-viz]').forEach(el => {
      el.style.display = el.dataset.viz === curMode ? '' : 'none';
    });
  }

  // 参数持久化（localStorage）
  const PARAMS_KEY = 'atomic-audio-viz-params';
  function loadVizParams(): Record<string, Record<string, number>> {
    try { return JSON.parse(localStorage.getItem(PARAMS_KEY) || '{}'); } catch { return {}; }
  }
  function saveVizParam(mode: string, key: string, value: number): void {
    const all = loadVizParams();
    if (!all[mode]) all[mode] = {};
    all[mode][key] = value;
    try { localStorage.setItem(PARAMS_KEY, JSON.stringify(all)); } catch { /* ignore */ }
  }

  // 通用：为 range input 绑定 input 事件，同步显示值并调用回调
  function bindRange(id: string, valId: string, fmt: (v: number) => string, cb: (v: number) => void): void {
    const el = $(id) as HTMLInputElement | null;
    const val = $(valId);
    if (!el) return;
    el.addEventListener('input', () => {
      const v = parseFloat(el.value);
      if (val) val.textContent = fmt(v);
      cb(v);
    });
  }

  // 黑洞
  bindRange('tune-bh-glow', 'val-bh-glow', v => v.toFixed(2), v => { setBlackHoleParam('glow', v); saveVizParam('blackhole', 'glow', v); });
  bindRange('tune-bh-intake', 'val-bh-intake', v => v.toFixed(2), v => { setBlackHoleParam('intake', v); saveVizParam('blackhole', 'intake', v); });
  bindRange('tune-bh-spin', 'val-bh-spin', v => v.toFixed(2), v => { setBlackHoleParam('spin', v); saveVizParam('blackhole', 'spin', v); });
  bindRange('tune-bh-particles', 'val-bh-particles', v => v.toFixed(2), v => { setBlackHoleParam('particles', v); saveVizParam('blackhole', 'particles', v); });

  // 土星
  bindRange('tune-sat-glow', 'val-sat-glow', v => v.toFixed(2), v => { setSaturnParam('glow', v); saveVizParam('saturn', 'glow', v); });
  bindRange('tune-sat-ring', 'val-sat-ring', v => v.toFixed(2), v => { setSaturnParam('ringOpacity', v); saveVizParam('saturn', 'ringOpacity', v); });
  bindRange('tune-sat-ast', 'val-sat-ast', v => v.toFixed(2), v => { setSaturnParam('asteroidCount', v); saveVizParam('saturn', 'asteroidCount', v); });
  bindRange('tune-sat-spin', 'val-sat-spin', v => v.toFixed(2), v => { setSaturnParam('spin', v); saveVizParam('saturn', 'spin', v); });

  // 烟雾
  bindRange('tune-smk-glow', 'val-smk-glow', v => v.toFixed(2), v => { setSmokeParam('glow', v); saveVizParam('smoke', 'glow', v); });
  bindRange('tune-smk-density', 'val-smk-density', v => v.toFixed(2), v => { setSmokeParam('density', v); saveVizParam('smoke', 'density', v); });
  bindRange('tune-smk-speed', 'val-smk-speed', v => v.toFixed(2), v => { setSmokeParam('speed', v); saveVizParam('smoke', 'speed', v); });
  bindRange('tune-smk-hue', 'val-smk-hue', v => v.toFixed(2), v => { setSmokeParam('hue', v); saveVizParam('smoke', 'hue', v); });
  bindRange('tune-smk-spread', 'val-smk-spread', v => v.toFixed(2), v => { setSmokeParam('hueSpread', v); saveVizParam('smoke', 'hueSpread', v); });

  // 四维空间
  bindRange('tune-tess-glow', 'val-tess-glow', v => v.toFixed(2), v => { setTesseractParam('glow', v); saveVizParam('tesseract', 'glow', v); });
  bindRange('tune-tess-width', 'val-tess-width', v => v.toFixed(2), v => { setTesseractParam('lineWidth', v); saveVizParam('tesseract', 'lineWidth', v); });
  bindRange('tune-tess-speed', 'val-tess-speed', v => v.toFixed(2), v => { setTesseractParam('speed', v); saveVizParam('tesseract', 'speed', v); });
  bindRange('tune-tess-layers', 'val-tess-layers', v => String(Math.round(v)), v => {
    setTesseractParam('layers', Math.round(v));
    saveVizParam('tesseract', 'layers', Math.round(v));
    // 改变层数需重建场景
    setTimeout(() => location.reload(), 100);
  });

  // 光轮隧道
  bindRange('tune-tron-speed', 'val-tron-speed', v => v.toFixed(2), v => { setTronParam('speed', v); saveVizParam('tron', 'speed', v); });
  bindRange('tune-tron-glow', 'val-tron-glow', v => v.toFixed(2), v => { setTronParam('glow', v); saveVizParam('tron', 'glow', v); });
  bindRange('tune-tron-width', 'val-tron-width', v => v.toFixed(0), v => {
    setTronParam('tunnelWidth', Math.round(v));
    saveVizParam('tron', 'tunnelWidth', Math.round(v));
    setTimeout(() => location.reload(), 100);
  });

  // 烟花夜空
  bindRange('tune-fw-glow', 'val-fw-glow', v => v.toFixed(2), v => { setFireworksParam('glow', v); saveVizParam('fireworks', 'glow', v); });
  bindRange('tune-fw-rate', 'val-fw-rate', v => v.toFixed(2), v => { setFireworksParam('launchRate', v); saveVizParam('fireworks', 'launchRate', v); });
  bindRange('tune-fw-grav', 'val-fw-grav', v => v.toFixed(2), v => { setFireworksParam('gravity', v); saveVizParam('fireworks', 'gravity', v); });

  // 掌机赛车
  bindRange('tune-brick-speed', 'val-brick-speed', v => v.toFixed(2), v => { setBrickParam('speed', v); saveVizParam('brick', 'speed', v); });
  bindRange('tune-brick-glow', 'val-brick-glow', v => v.toFixed(2), v => { setBrickParam('glow', v); saveVizParam('brick', 'glow', v); });
  bindRange('tune-brick-scale', 'val-brick-scale', v => v.toFixed(2), v => { setBrickParam('scale', v); saveVizParam('brick', 'scale', v); });

  // 浑天仪
  bindRange('tune-arm-glow', 'val-arm-glow', v => v.toFixed(2), v => { setArmillaryParam('glow', v); saveVizParam('armillary', 'glow', v); });
  bindRange('tune-arm-spin', 'val-arm-spin', v => v.toFixed(2), v => { setArmillaryParam('spin', v); saveVizParam('armillary', 'spin', v); });
  bindRange('tune-arm-tilt', 'val-arm-tilt', v => v.toFixed(2), v => { setArmillaryParam('tilt', v); saveVizParam('armillary', 'tilt', v); });
  bindRange('tune-arm-stars', 'val-arm-stars', v => v.toFixed(2), v => { setArmillaryParam('stars', v); saveVizParam('armillary', 'stars', v); });

  // 舞台灯光秀
  bindRange('tune-stg-glow', 'val-stg-glow', v => v.toFixed(2), v => { setStageParam('glow', v); saveVizParam('stage', 'glow', v); });
  bindRange('tune-stg-beams', 'val-stg-beams', v => v.toFixed(2), v => { setStageParam('beams', v); saveVizParam('stage', 'beams', v); });
  bindRange('tune-stg-speed', 'val-stg-speed', v => v.toFixed(2), v => { setStageParam('speed', v); saveVizParam('stage', 'speed', v); });
  bindRange('tune-stg-strobe', 'val-stg-strobe', v => v.toFixed(2), v => { setStageParam('strobe', v); saveVizParam('stage', 'strobe', v); });

  // 海底场景
  bindRange('tune-uw-glow', 'val-uw-glow', v => v.toFixed(2), v => { setUnderwaterParam('glow', v); saveVizParam('underwater', 'glow', v); });
  bindRange('tune-uw-fish', 'val-uw-fish', v => v.toFixed(2), v => { setUnderwaterParam('fishCount', v); saveVizParam('underwater', 'fishCount', v); });
  bindRange('tune-uw-bubble', 'val-uw-bubble', v => v.toFixed(2), v => { setUnderwaterParam('bubbleCount', v); saveVizParam('underwater', 'bubbleCount', v); });
  bindRange('tune-uw-speed', 'val-uw-speed', v => v.toFixed(2), v => { setUnderwaterParam('speed', v); saveVizParam('underwater', 'speed', v); });

  // 广场升旗
  bindRange('tune-flag-glow', 'val-flag-glow', v => v.toFixed(2), v => { setFlagParam('glow', v); saveVizParam('flag', 'glow', v); });
  bindRange('tune-flag-size', 'val-flag-size', v => v.toFixed(2), v => { setFlagParam('flagSize', v); saveVizParam('flag', 'flagSize', v); });
  bindRange('tune-flag-wave', 'val-flag-wave', v => v.toFixed(2), v => { setFlagParam('waveAmp', v); saveVizParam('flag', 'waveAmp', v); });
  bindRange('tune-flag-spin', 'val-flag-spin', v => v.toFixed(2), v => { setFlagParam('spin', v); saveVizParam('flag', 'spin', v); });

  // 万花筒
  bindRange('tune-kal-symmetry', 'val-kal-symmetry', v => v.toFixed(0), v => { setKalParam('symmetry', v); saveVizParam('kaleidoscope', 'symmetry', v); });
  bindRange('tune-kal-speed', 'val-kal-speed', v => v.toFixed(2), v => { setKalParam('rotationSpeed', v); saveVizParam('kaleidoscope', 'rotationSpeed', v); });
  bindRange('tune-kal-complexity', 'val-kal-complexity', v => v.toFixed(2), v => { setKalParam('complexity', v); saveVizParam('kaleidoscope', 'complexity', v); });
  bindRange('tune-kal-glow', 'val-kal-glow', v => v.toFixed(2), v => { setKalParam('glow', v); saveVizParam('kaleidoscope', 'glow', v); });

  // 新万花筒
  bindRange('tune-kld-segments', 'val-kld-segments', v => v.toFixed(0), v => { setKaleidoParam('segments', v); saveVizParam('kaleido', 'segments', v); });
  bindRange('tune-kld-speed', 'val-kld-speed', v => v.toFixed(2), v => { setKaleidoParam('speed', v); saveVizParam('kaleido', 'speed', v); });
  bindRange('tune-kld-glow', 'val-kld-glow', v => v.toFixed(2), v => { setKaleidoParam('glow', v); saveVizParam('kaleido', 'glow', v); });
  bindRange('tune-kld-density', 'val-kld-density', v => v.toFixed(2), v => { setKaleidoParam('density', v); saveVizParam('kaleido', 'density', v); });
  bindRange('tune-kld-hue', 'val-kld-hue', v => v.toFixed(2), v => { setKaleidoParam('hueBase', v); saveVizParam('kaleido', 'hueBase', v); });

  // 运动万花筒（在 vizKaleido 基础上多两个参数：背景图案 + 螺旋缠绕）
  bindRange('tune-kldm-segments', 'val-kldm-segments', v => v.toFixed(0), v => { setKaleidoMotionParam('segments', v); saveVizParam('kaleidoMotion', 'segments', v); });
  bindRange('tune-kldm-speed', 'val-kldm-speed', v => v.toFixed(2), v => { setKaleidoMotionParam('speed', v); saveVizParam('kaleidoMotion', 'speed', v); });
  bindRange('tune-kldm-glow', 'val-kldm-glow', v => v.toFixed(2), v => { setKaleidoMotionParam('glow', v); saveVizParam('kaleidoMotion', 'glow', v); });
  bindRange('tune-kldm-density', 'val-kldm-density', v => v.toFixed(2), v => { setKaleidoMotionParam('density', v); saveVizParam('kaleidoMotion', 'density', v); });
  bindRange('tune-kldm-hue', 'val-kldm-hue', v => v.toFixed(2), v => { setKaleidoMotionParam('hueBase', v); saveVizParam('kaleidoMotion', 'hueBase', v); });
  bindRange('tune-kldm-pattern', 'val-kldm-pattern', v => v.toFixed(0), v => { setKaleidoMotionParam('patternMode', v); saveVizParam('kaleidoMotion', 'patternMode', v); });
  bindRange('tune-kldm-twist', 'val-kldm-twist', v => v.toFixed(1), v => { setKaleidoMotionParam('spiralTwist', v); saveVizParam('kaleidoMotion', 'spiralTwist', v); });

  // 从 localStorage 恢复参数并应用到当前模式 + 更新 UI 滑块
  {
    const saved = loadVizParams();
    const mode = getVizMode();
    const params = saved[mode] || {};
    const applyAndSync: { mode: string; key: string; sliderId: string; valId: string; setter: (k: string, v: number) => void; fmt: (v: number) => string; }[] = [
      { mode: 'blackhole', key: 'glow', sliderId: 'tune-bh-glow', valId: 'val-bh-glow', setter: (k, v) => setBlackHoleParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'blackhole', key: 'intake', sliderId: 'tune-bh-intake', valId: 'val-bh-intake', setter: (k, v) => setBlackHoleParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'blackhole', key: 'spin', sliderId: 'tune-bh-spin', valId: 'val-bh-spin', setter: (k, v) => setBlackHoleParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'blackhole', key: 'particles', sliderId: 'tune-bh-particles', valId: 'val-bh-particles', setter: (k, v) => setBlackHoleParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'saturn', key: 'glow', sliderId: 'tune-sat-glow', valId: 'val-sat-glow', setter: (k, v) => setSaturnParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'saturn', key: 'ringOpacity', sliderId: 'tune-sat-ring', valId: 'val-sat-ring', setter: (k, v) => setSaturnParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'saturn', key: 'asteroidCount', sliderId: 'tune-sat-ast', valId: 'val-sat-ast', setter: (k, v) => setSaturnParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'saturn', key: 'spin', sliderId: 'tune-sat-spin', valId: 'val-sat-spin', setter: (k, v) => setSaturnParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'smoke', key: 'glow', sliderId: 'tune-smk-glow', valId: 'val-smk-glow', setter: (k, v) => setSmokeParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'smoke', key: 'density', sliderId: 'tune-smk-density', valId: 'val-smk-density', setter: (k, v) => setSmokeParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'smoke', key: 'speed', sliderId: 'tune-smk-speed', valId: 'val-smk-speed', setter: (k, v) => setSmokeParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'smoke', key: 'hue', sliderId: 'tune-smk-hue', valId: 'val-smk-hue', setter: (k, v) => setSmokeParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'smoke', key: 'hueSpread', sliderId: 'tune-smk-spread', valId: 'val-smk-spread', setter: (k, v) => setSmokeParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'tesseract', key: 'glow', sliderId: 'tune-tess-glow', valId: 'val-tess-glow', setter: (k, v) => setTesseractParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'tesseract', key: 'lineWidth', sliderId: 'tune-tess-width', valId: 'val-tess-width', setter: (k, v) => setTesseractParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'tesseract', key: 'speed', sliderId: 'tune-tess-speed', valId: 'val-tess-speed', setter: (k, v) => setTesseractParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'tesseract', key: 'layers', sliderId: 'tune-tess-layers', valId: 'val-tess-layers', setter: (k, v) => setTesseractParam(k as any, v), fmt: v => String(Math.round(v)) },
      { mode: 'tron', key: 'speed', sliderId: 'tune-tron-speed', valId: 'val-tron-speed', setter: (k, v) => setTronParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'tron', key: 'glow', sliderId: 'tune-tron-glow', valId: 'val-tron-glow', setter: (k, v) => setTronParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'tron', key: 'tunnelWidth', sliderId: 'tune-tron-width', valId: 'val-tron-width', setter: (k, v) => setTronParam(k as any, v), fmt: v => v.toFixed(0) },
      { mode: 'fireworks', key: 'glow', sliderId: 'tune-fw-glow', valId: 'val-fw-glow', setter: (k, v) => setFireworksParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'fireworks', key: 'launchRate', sliderId: 'tune-fw-rate', valId: 'val-fw-rate', setter: (k, v) => setFireworksParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'fireworks', key: 'gravity', sliderId: 'tune-fw-grav', valId: 'val-fw-grav', setter: (k, v) => setFireworksParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'brick', key: 'speed', sliderId: 'tune-brick-speed', valId: 'val-brick-speed', setter: (k, v) => setBrickParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'brick', key: 'glow', sliderId: 'tune-brick-glow', valId: 'val-brick-glow', setter: (k, v) => setBrickParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'brick', key: 'scale', sliderId: 'tune-brick-scale', valId: 'val-brick-scale', setter: (k, v) => setBrickParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'armillary', key: 'glow', sliderId: 'tune-arm-glow', valId: 'val-arm-glow', setter: (k, v) => setArmillaryParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'armillary', key: 'spin', sliderId: 'tune-arm-spin', valId: 'val-arm-spin', setter: (k, v) => setArmillaryParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'armillary', key: 'tilt', sliderId: 'tune-arm-tilt', valId: 'val-arm-tilt', setter: (k, v) => setArmillaryParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'armillary', key: 'stars', sliderId: 'tune-arm-stars', valId: 'val-arm-stars', setter: (k, v) => setArmillaryParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'stage', key: 'glow', sliderId: 'tune-stg-glow', valId: 'val-stg-glow', setter: (k, v) => setStageParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'stage', key: 'beams', sliderId: 'tune-stg-beams', valId: 'val-stg-beams', setter: (k, v) => setStageParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'stage', key: 'speed', sliderId: 'tune-stg-speed', valId: 'val-stg-speed', setter: (k, v) => setStageParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'stage', key: 'strobe', sliderId: 'tune-stg-strobe', valId: 'val-stg-strobe', setter: (k, v) => setStageParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'underwater', key: 'glow', sliderId: 'tune-uw-glow', valId: 'val-uw-glow', setter: (k, v) => setUnderwaterParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'underwater', key: 'fishCount', sliderId: 'tune-uw-fish', valId: 'val-uw-fish', setter: (k, v) => setUnderwaterParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'underwater', key: 'bubbleCount', sliderId: 'tune-uw-bubble', valId: 'val-uw-bubble', setter: (k, v) => setUnderwaterParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'underwater', key: 'speed', sliderId: 'tune-uw-speed', valId: 'val-uw-speed', setter: (k, v) => setUnderwaterParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'flag', key: 'glow', sliderId: 'tune-flag-glow', valId: 'val-flag-glow', setter: (k, v) => setFlagParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'flag', key: 'flagSize', sliderId: 'tune-flag-size', valId: 'val-flag-size', setter: (k, v) => setFlagParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'flag', key: 'waveAmp', sliderId: 'tune-flag-wave', valId: 'val-flag-wave', setter: (k, v) => setFlagParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'flag', key: 'spin', sliderId: 'tune-flag-spin', valId: 'val-flag-spin', setter: (k, v) => setFlagParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'kaleidoscope', key: 'symmetry', sliderId: 'tune-kal-symmetry', valId: 'val-kal-symmetry', setter: (k, v) => setKalParam(k as any, v), fmt: v => v.toFixed(0) },
      { mode: 'kaleidoscope', key: 'rotationSpeed', sliderId: 'tune-kal-speed', valId: 'val-kal-speed', setter: (k, v) => setKalParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'kaleidoscope', key: 'complexity', sliderId: 'tune-kal-complexity', valId: 'val-kal-complexity', setter: (k, v) => setKalParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'kaleidoscope', key: 'glow', sliderId: 'tune-kal-glow', valId: 'val-kal-glow', setter: (k, v) => setKalParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'kaleido', key: 'segments', sliderId: 'tune-kld-segments', valId: 'val-kld-segments', setter: (k, v) => setKaleidoParam(k as any, v), fmt: v => v.toFixed(0) },
      { mode: 'kaleido', key: 'speed', sliderId: 'tune-kld-speed', valId: 'val-kld-speed', setter: (k, v) => setKaleidoParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'kaleido', key: 'glow', sliderId: 'tune-kld-glow', valId: 'val-kld-glow', setter: (k, v) => setKaleidoParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'kaleido', key: 'density', sliderId: 'tune-kld-density', valId: 'val-kld-density', setter: (k, v) => setKaleidoParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'kaleido', key: 'hueBase', sliderId: 'tune-kld-hue', valId: 'val-kld-hue', setter: (k, v) => setKaleidoParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'kaleidoMotion', key: 'segments', sliderId: 'tune-kldm-segments', valId: 'val-kldm-segments', setter: (k, v) => setKaleidoMotionParam(k as any, v), fmt: v => v.toFixed(0) },
      { mode: 'kaleidoMotion', key: 'speed', sliderId: 'tune-kldm-speed', valId: 'val-kldm-speed', setter: (k, v) => setKaleidoMotionParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'kaleidoMotion', key: 'glow', sliderId: 'tune-kldm-glow', valId: 'val-kldm-glow', setter: (k, v) => setKaleidoMotionParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'kaleidoMotion', key: 'density', sliderId: 'tune-kldm-density', valId: 'val-kldm-density', setter: (k, v) => setKaleidoMotionParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'kaleidoMotion', key: 'hueBase', sliderId: 'tune-kldm-hue', valId: 'val-kldm-hue', setter: (k, v) => setKaleidoMotionParam(k as any, v), fmt: v => v.toFixed(2) },
      { mode: 'kaleidoMotion', key: 'patternMode', sliderId: 'tune-kldm-pattern', valId: 'val-kldm-pattern', setter: (k, v) => setKaleidoMotionParam(k as any, v), fmt: v => v.toFixed(0) },
      { mode: 'kaleidoMotion', key: 'spiralTwist', sliderId: 'tune-kldm-twist', valId: 'val-kldm-twist', setter: (k, v) => setKaleidoMotionParam(k as any, v), fmt: v => v.toFixed(1) },
    ];
    for (const item of applyAndSync) {
      if (item.mode !== mode) continue;
      const v = params[item.key];
      if (v === undefined) continue;
      item.setter(item.key, v);
      const slider = $(item.sliderId) as HTMLInputElement | null;
      const valEl = $(item.valId);
      if (slider) slider.value = String(v);
      if (valEl) valEl.textContent = item.fmt(v);
    }
  }

  // 左下角滑块同步到调参面板（setSensitivity 已在前面绑定，这里只同步 UI）
  sensSlider?.addEventListener('input', () => {
    const v = parseFloat(sensSlider.value);
    if (tuneSens) tuneSens.value = String(v);
    if (valSens) valSens.textContent = v.toFixed(2);
  });
  rotSlider?.addEventListener('input', () => {
    const v = parseFloat(rotSlider.value);
    if (tuneRot) tuneRot.value = String(v);
    if (valRot) valRot.textContent = v.toFixed(2);
  });
}

// 暴露给原版 sonic-topography 兼容层（如有需要）
export { currentTheme };

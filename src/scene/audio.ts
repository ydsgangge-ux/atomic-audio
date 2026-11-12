/**
 * audio.ts — 系统音频捕获 + 麦克风回退 + Demo 节奏
 *
 * 三种音频来源（都不需要账号/播放器）：
 *   system — Electron desktopCapturer 捕获系统正在播放的声音（默认）
 *   mic    — 浏览器麦克风（非 Electron 环境回退）
 *   demo   — 内置 96 BPM 鼓点 + pad
 *
 * 核心升级：8 频段频谱分析 + 音色特征（warmth/brightness/sharpness/smoothness/density/spectralCentroid）
 * 对标原版 sonic-topography 的 AudioEngine，让 ShaderMaterial 能基于完整音频特征做空间分布渲染。
 */
import { COLS, FFT_SIZE, currentPreset } from './config.js';

export type AudioSourceType = 'idle' | 'system' | 'mic' | 'demo' | 'error';

/** 8 频段频谱 + 音色特征，传给 terrain 着色器 */
export interface AudioData {
  /** 8 频段振幅 0-1 */
  subBass: number;
  bass: number;
  lowMid: number;
  mid: number;
  highMid: number;
  presence: number;
  brilliance: number;
  air: number;
  /** 整体能量 0-1 */
  energy: number;
  /** 暖度 0-1（低频占比） */
  warmth: number;
  /** 亮度 0-1（高频占比） */
  brightness: number;
  /** 锐度 0-1（亮度突变） */
  sharpness: number;
  /** 平滑度 0-1（频谱稳定度） */
  smoothness: number;
  /** 密度 0-1（活跃频段比例） */
  density: number;
  /** 频谱质心 0-1 */
  spectralCentroid: number;
  /** 老三段（兼容老代码） */
  legacyBass: number;
  legacyMid: number;
  legacyTreble: number;
  /** 历史列（用于滚动地形，长度 COLS） */
  colMag: Float32Array;
}

let audioCtx: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let freqData: Uint8Array | null = null;
let prevData: Float32Array = new Float32Array(512);
let sensitivity = 1.1;
let micStream: MediaStream | null = null;
let micSourceNode: MediaStreamAudioSourceNode | null = null;
let systemStream: MediaStream | null = null;
let systemSourceNode: MediaStreamAudioSourceNode | null = null;
let demoNodes: { master: GainNode; padOscs: OscillatorNode[]; lfo: OscillatorNode } | null = null;
let demoTimers: number[] = [];

export const audioState: { sourceType: AudioSourceType } = { sourceType: 'idle' };
let statusListener: ((s: AudioSourceType) => void) | null = null;

/** 平滑后的音频数据（防止跳变） */
const smoothed: AudioData = {
  subBass: 0, bass: 0, lowMid: 0, mid: 0, highMid: 0, presence: 0, brilliance: 0, air: 0,
  energy: 0, warmth: 0, brightness: 0, sharpness: 0, smoothness: 0, density: 0, spectralCentroid: 0,
  legacyBass: 0, legacyMid: 0, legacyTreble: 0,
  colMag: new Float32Array(COLS),
};

let prevBrightness = 0;

export function onStatusChange(fn: (s: AudioSourceType) => void): void {
  statusListener = fn;
}

function notify(): void {
  if (statusListener) statusListener(audioState.sourceType);
}

export function setSensitivity(v: number): void {
  sensitivity = v;
}

function ensureAudioContext(): AudioContext {
  if (!audioCtx) {
    const Ctor = window.AudioContext || (window as any).webkitAudioContext;
    audioCtx = new Ctor();
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = currentPreset().fftSize;
    analyser.smoothingTimeConstant = 0.78;
    freqData = new Uint8Array(analyser.frequencyBinCount);
    prevData = new Float32Array(analyser.frequencyBinCount);
  }
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}

export function stopAllSources(): void {
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
  if (micSourceNode) {
    try { micSourceNode.disconnect(); } catch (e) { /* ignore */ }
    micSourceNode = null;
  }
  if (systemStream) {
    systemStream.getTracks().forEach((t) => t.stop());
    systemStream = null;
  }
  if (systemSourceNode) {
    try { systemSourceNode.disconnect(); } catch (e) { /* ignore */ }
    systemSourceNode = null;
  }
  stopDemo();
}

/* ---------- 系统音频（Electron 专属）：Windows 喇叭输出 loopback ---------- */
/**
 * 主进程已注册 setDisplayMediaRequestHandler，返回 audioSource: 'loopback'。
 * 渲染进程调用标准 getDisplayMedia 即可拿到系统正在播放的声音，无需用户操作。
 */
export async function startSystemAudio(): Promise<boolean> {
  try {
    const bridge = (window as any).atomicDesktop;
    if (!bridge || !bridge.isElectron) return false;
    const ctx = ensureAudioContext();
    stopAllSources();
    silentCheckCount = 0;

    // getDisplayMedia + 主进程 loopback handler（官方推荐写法）
    try {
      // 加超时保护：桌面捕获偶发无响应（如 DXGI 初始化失败）时 Promise 会一直挂起
      let timedOut = false;
      const gdm = navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: true,
      });
      // 超时后才返回的流要及时释放，避免泄漏
      gdm.then((s) => { if (timedOut) s.getTracks().forEach((t) => t.stop()); }).catch(() => {});
      const stream = await Promise.race([
        gdm,
        new Promise<null>((resolve) => setTimeout(() => { timedOut = true; resolve(null); }, 4000)),
      ]);
      if (!stream) {
        console.warn('[audio] getDisplayMedia timeout, skip system audio');
        return false;
      }
      // 立即停掉并移除视频轨道（我们只要音频）
      stream.getVideoTracks().forEach((t) => { t.stop(); stream.removeTrack(t); });
      const audioTracks = stream.getAudioTracks();
      if (audioTracks.length > 0) {
        systemStream = new MediaStream(audioTracks);
        systemSourceNode = ctx.createMediaStreamSource(systemStream);
        systemSourceNode.connect(analyser!);
        audioState.sourceType = 'system';
        notify();
        // 延迟检测：1.5s 内若一直静默则切回 idle（用户没放歌的情况）
        setTimeout(() => checkStreamAlive(), 500);
        return true;
      }
      stream.getTracks().forEach((t) => t.stop());
    } catch (errA) {
      console.warn('[audio] getDisplayMedia failed:', errA);
    }

    return false;
  } catch (err) {
    console.warn('system audio error', err);
    return false;
  }
}

/** 检查系统音频流是否真的有声音，没声音就切回 idle。
 *  连续检测 3 次（每次间隔 500ms），都静默才判定失败。
 *  避免启动时还没放歌就被误判切回 idle。
 */
let silentCheckCount = 0;
function checkStreamAlive(): void {
  if (audioState.sourceType !== 'system' || !analyser || !freqData) return;
  analyser.getByteFrequencyData(freqData);
  let sum = 0;
  for (let i = 0; i < freqData.length; i++) sum += freqData[i];
  const avg = sum / freqData.length;
  if (avg < 1.0) {
    silentCheckCount++;
    if (silentCheckCount < 3) {
      // 还没静默够 3 次，继续检测
      setTimeout(() => checkStreamAlive(), 500);
      return;
    }
    console.warn('[audio] loopback stream is silent for 1.5s, switching to idle');
    stopAllSources();
    audioState.sourceType = 'idle';
    notify();
  } else {
    silentCheckCount = 0;
  }
}

/* ---------- 麦克风 ---------- */
export async function startMic(): Promise<void> {
  try {
    ensureAudioContext();
    stopAllSources();
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    micSourceNode = audioCtx!.createMediaStreamSource(micStream);
    micSourceNode.connect(analyser!);
    audioState.sourceType = 'mic';
    notify();
  } catch (err) {
    console.warn('mic error', err);
    audioState.sourceType = 'error';
    notify();
  }
}

export function stopMic(): void {
  if (audioState.sourceType === 'mic') {
    stopAllSources();
    audioState.sourceType = 'idle';
    notify();
  }
}

/* ---------- Demo 节奏 ---------- */
export function startDemo(): void {
  const ctx = ensureAudioContext();
  stopAllSources();
  const master = ctx.createGain();
  master.gain.value = 0.55;
  master.connect(analyser!);
  master.connect(ctx.destination);
  const padGain = ctx.createGain();
  padGain.gain.value = 0.16;
  padGain.connect(master);
  const padOscs = [0, -7, 5].map((semi) => {
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.value = 110 * Math.pow(2, semi / 12);
    o.connect(padGain);
    o.start();
    return o;
  });
  const lfo = ctx.createOscillator();
  lfo.frequency.value = 0.07;
  const lfoGain = ctx.createGain();
  lfoGain.gain.value = 0.07;
  lfo.connect(lfoGain);
  lfoGain.connect(padGain.gain);
  lfo.start();
  const noiseBuffer = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const nd = noiseBuffer.getChannelData(0);
  for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;

  function kick(): void {
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(120, t);
    osc.frequency.exponentialRampToValueAtTime(40, t + 0.12);
    g.gain.setValueAtTime(0.9, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.28);
    osc.connect(g); g.connect(master);
    osc.start(t); osc.stop(t + 0.3);
  }
  function hat(): void {
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer; src.loop = true;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 6000;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.32, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.06);
    src.connect(hp); hp.connect(g); g.connect(master);
    src.start(t); src.stop(t + 0.08);
  }
  const bpm = 96;
  const interval = (60 / bpm) * 1000;
  let beat = 0;
  const id = window.setInterval(() => {
    kick();
    if (beat % 2 === 1) setTimeout(hat, interval * 0.5);
    if (Math.random() < 0.6) setTimeout(hat, interval * 0.25);
    beat++;
  }, interval);
  demoTimers.push(id);
  demoNodes = { master, padOscs, lfo };
  audioState.sourceType = 'demo';
  notify();
}

export function stopDemo(): void {
  demoTimers.forEach((id) => clearInterval(id));
  demoTimers = [];
  if (demoNodes) {
    try {
      demoNodes.padOscs.forEach((o) => o.stop());
      demoNodes.lfo.stop();
      demoNodes.master.disconnect();
    } catch (e) { /* ignore */ }
    demoNodes = null;
  }
  if (audioState.sourceType === 'demo') {
    audioState.sourceType = 'idle';
    notify();
  }
}

/* ---------- 8 频段频谱采样（对标原版 AudioEngine） ---------- */
/**
 * 对标原版频段切分（FFT_SIZE=2048, frequencyBinCount=1024）：
 *   bin 0-1   : subBass  (≈20-60Hz)
 *   bin 2-3   : bass     (≈60-120Hz)
 *   bin 4-7   : lowMid   (≈120-250Hz)
 *   bin 8-18  : mid      (≈250-500Hz)
 *   bin 19-46 : highMid  (≈500-2kHz)
 *   bin 47-93 : presence (≈2-4kHz)
 *   bin 94-186: brilliance (≈4-8kHz)
 *   bin 187+  : air      (≈8kHz+)
 */
export function sampleSpectrum(): AudioData {
  const colMag = new Float32Array(COLS);

  if (audioState.sourceType !== 'idle' && audioState.sourceType !== 'error' && analyser && freqData) {
    analyser.getByteFrequencyData(freqData);
    const binCount = freqData.length;
    const usable = Math.floor(binCount * 0.55);

    // 1. 计算 colMag（柱子列映射，对数尺度）
    for (let c = 0; c < COLS; c++) {
      const idx = Math.min(usable - 1, Math.floor(Math.pow(c / (COLS - 1), 1.7) * (usable - 1)));
      colMag[c] = Math.min(1, (freqData[idx] / 255) * 1.3 * sensitivity);
    }

    // 2. 8 频段累加 + 音色特征
    let energySum = 0, centroidNum = 0, centroidDen = 0, jumpVolatility = 0;
    let s1 = 0, s2 = 0, s3 = 0, s4 = 0, s5 = 0, s6 = 0, s7 = 0, s8 = 0;

    for (let i = 0; i < binCount; i++) {
      const val = (freqData[i] / 255) * sensitivity;
      energySum += val;
      centroidNum += i * val;
      centroidDen += val;
      jumpVolatility += Math.abs(val - (prevData[i] || 0));
      prevData[i] = val;
      if (i <= 1) s1 += val;
      else if (i <= 3) s2 += val;
      else if (i <= 7) s3 += val;
      else if (i <= 18) s4 += val;
      else if (i <= 46) s5 += val;
      else if (i <= 93) s6 += val;
      else if (i <= 186) s7 += val;
      else s8 += val;
    }

    const subBass = s1 / 2;
    const bass = s2 / 2;
    const lowMid = s3 / 4;
    const mid = s4 / 11;
    const highMid = s5 / 28;
    const presence = s6 / 47;
    const brilliance = s7 / 93;
    const air = s8 / 186;
    const energy = energySum / binCount;

    // 老三段（兼容）
    const legacyBass = (s1 + s2 + s3) / 8;
    const legacyMid = (s4 + s5) / 39;
    const legacyTreble = (s6 + s7 + s8) / 326;

    // 音色特征
    const warmth = energySum > 0 ? (s1 + s2 + s3 + s4) / energySum : 0;
    const brightness = energySum > 0 ? (s6 + s7 + s8) / energySum : 0;
    const sharpness = Math.max(0, brightness - prevBrightness) * 10;
    prevBrightness = brightness;
    const smoothnessVal = Math.max(0, 1 - (jumpVolatility / binCount) * 2);
    const activeThreshold = energy * 1.5;
    let activeBands = 0;
    if (subBass > activeThreshold) activeBands++;
    if (bass > activeThreshold) activeBands++;
    if (lowMid > activeThreshold) activeBands++;
    if (mid > activeThreshold) activeBands++;
    if (highMid > activeThreshold) activeBands++;
    if (presence > activeThreshold) activeBands++;
    if (brilliance > activeThreshold) activeBands++;
    if (air > activeThreshold) activeBands++;
    const density = activeBands / 8;
    const spectralCentroid = centroidDen > 0 ? centroidNum / centroidDen / binCount : 0;

    // 指数平滑（防跳变）
    const dt = 0.15;
    smoothed.subBass += (subBass - smoothed.subBass) * dt;
    smoothed.bass += (bass - smoothed.bass) * dt;
    smoothed.lowMid += (lowMid - smoothed.lowMid) * dt;
    smoothed.mid += (mid - smoothed.mid) * dt;
    smoothed.highMid += (highMid - smoothed.highMid) * dt;
    smoothed.presence += (presence - smoothed.presence) * dt;
    smoothed.brilliance += (brilliance - smoothed.brilliance) * dt;
    smoothed.air += (air - smoothed.air) * dt;
    smoothed.energy += (energy - smoothed.energy) * dt;
    smoothed.warmth += (warmth - smoothed.warmth) * dt;
    smoothed.brightness += (brightness - smoothed.brightness) * dt;
    smoothed.sharpness += (sharpness - smoothed.sharpness) * dt;
    smoothed.smoothness += (smoothnessVal - smoothed.smoothness) * dt;
    smoothed.density += (density - smoothed.density) * dt;
    smoothed.spectralCentroid += (spectralCentroid - smoothed.spectralCentroid) * dt;
    smoothed.legacyBass += (legacyBass - smoothed.legacyBass) * dt;
    smoothed.legacyMid += (legacyMid - smoothed.legacyMid) * dt;
    smoothed.legacyTreble += (legacyTreble - smoothed.legacyTreble) * dt;
    smoothed.colMag = colMag;

    return { ...smoothed, colMag };
  } else {
    // 待机状态：轻微正弦波动，画面不死寂
    const t = performance.now() * 0.001;
    for (let c = 0; c < COLS; c++) {
      colMag[c] = 0.07 + 0.05 * Math.sin(t * 0.6 + c * 0.18) + 0.025 * Math.sin(t * 0.23 - c * 0.05);
    }
    const dt = 0.05;
    smoothed.energy += (0.05 - smoothed.energy) * dt;
    smoothed.colMag = colMag;
    return { ...smoothed, colMag };
  }
}

/* ---------- 瞬态检测（鼓点 / 高频冲击） ---------- */
const bassHistory: number[] = [];
let lastKickTime = 0;
let lastHatTime = 0;

/** 瞬态检测参数（可由调参面板实时调整） */
export const transientConfig = {
  /** 波纹总开关 */
  rippleEnabled: true,
  /** 鼓点触发 bass 阈值（0-1，越低越灵敏） */
  bassThreshold: 0.16,
  /** 鼓点最小间隔（毫秒） */
  bassIntervalMs: 220,
  /** 流星总开关 */
  meteorEnabled: true,
  /** 高频触发 treble 阈值 */
  trebleThreshold: 0.4,
  /** 高频最小间隔（毫秒） */
  trebleIntervalMs: 180,
  /** 高频触发概率（0-1） */
  trebleProbability: 0.4,
  /** 空闲时随机流星概率 */
  meteorIdleProbability: 0.02,
};

export interface TransientResult {
  kicked: boolean;
  sparked: boolean;
}

export function detectTransients(bass: number, treble: number, now: number): TransientResult {
  bassHistory.push(bass);
  if (bassHistory.length > 40) bassHistory.shift();
  const avg = bassHistory.reduce((a, b) => a + b, 0) / bassHistory.length;
  let kicked = false;
  let sparked = false;
  // 鼓点：bass 瞬间高于历史均值 32% + 达到阈值 + 距上次 ≥ 间隔
  if (transientConfig.rippleEnabled &&
      bass > avg * 1.32 + 0.05 && bass > transientConfig.bassThreshold &&
      now - lastKickTime > transientConfig.bassIntervalMs) {
    kicked = true;
    lastKickTime = now;
  }
  // 高频瞬态：treble 达阈值 + 距上次 ≥ 间隔 + 概率命中
  if (transientConfig.rippleEnabled &&
      treble > transientConfig.trebleThreshold &&
      now - lastHatTime > transientConfig.trebleIntervalMs &&
      Math.random() < transientConfig.trebleProbability) {
    sparked = true;
    lastHatTime = now;
  }
  return { kicked, sparked };
}

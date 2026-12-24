/**
 * postFX.ts — 电影级后处理管线
 *
 * 管线顺序（从下到上）：
 *   1. RenderPass        — 场景渲染到 MSAA 多重采样帧缓冲（samples 由画质档位决定）
 *   2. CinematicBloom    — 自定义辉光：软膝亮部提取 → 5 级降采样 → 变形宽银幕横向光条
 *   3. ShaderPass(冲击波) — 节拍 / 原子吐息触发的环形折射与白闪（无事件时自动禁用，零开销）
 *   4. ShaderPass(色差)   — 屏幕边缘 RGB 通道分离，吐息时瞬间拉满
 *   5. ShaderPass(暗角)   — 四角压暗，聚焦中心
 *   6. ShaderPass(胶片颗粒) — 轻微噪点，模拟 IMAX 胶片质感
 *   7. OutputPass        — ACES 色调映射 + sRGB 输出
 *   8. ShaderPass(调色)   — 显示空间调色：黑位提亮 / 冷暖分离 / 对比 / 饱和 + 抖动去色带
 *
 * 关键修复：composer 使用自定义 WebGLRenderTarget 并开启 samples（MSAA）。
 * three 的 composer 默认帧缓冲不带多重采样，导致走完后处理后画面边缘全是锯齿，
 * renderer 的 antialias:true 对 composer 完全无效。
 */
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { SSAOPass } from 'three/examples/jsm/postprocessing/SSAOPass.js';
import { Pass, FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { POSTFX_ENABLED, currentPreset, reduceMotion } from './config.js';
import { renderer, scene, camera } from './sceneSetup.js';

let composer: EffectComposer | null = null;
let bloomPass: CinematicBloomPass | null = null;
let shockPass: ShaderPass | null = null;
let chromaticPass: ShaderPass | null = null;
let vignettePass: ShaderPass | null = null;
let grainPass: ShaderPass | null = null;
let gradePass: ShaderPass | null = null;
let ssaoPass: SSAOPass | null = null;

const FULLSCREEN_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/** 创建半精度离屏渲染目标（保留 HDR 亮度，供辉光使用） */
function makeRT(w: number, h: number, samples = 0): THREE.WebGLRenderTarget {
  const rt = new THREE.WebGLRenderTarget(
    Math.max(1, Math.floor(w)),
    Math.max(1, Math.floor(h)),
    {
      type: THREE.HalfFloatType,
      depthBuffer: false,
      stencilBuffer: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      samples,
    },
  );
  return rt;
}

/* ============================================================
 * 电影级 Bloom（软膝亮部提取 + 5 级降采样 + 横向光条）
 * ============================================================ */

/** 亮部提取：软膝阈值，避免阈值边缘出现硬边 */
const BLOOM_BRIGHT_FRAG = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform float uThreshold;
  uniform float uKnee;
  varying vec2 vUv;
  void main() {
    vec3 c = texture2D(tDiffuse, vUv).rgb;
    // 坏像素（NaN / Inf）过滤：场景里任一像素出现 NaN，降采样会把它扩散成整块黑斑
    c = vec3(
      (c.r == c.r) ? clamp(c.r, 0.0, 64.0) : 0.0,
      (c.g == c.g) ? clamp(c.g, 0.0, 64.0) : 0.0,
      (c.b == c.b) ? clamp(c.b, 0.0, 64.0) : 0.0
    );
    float br = max(c.r, max(c.g, c.b));
    float knee = max(uKnee, 0.0001);
    float soft = clamp(br - uThreshold + knee, 0.0, 2.0 * knee);
    soft = soft * soft / (4.0 * knee + 0.0001);
    float w = max(soft, br - uThreshold) / max(br, 0.0001);
    gl_FragColor = vec4(c * w, 1.0);
  }
`;

/** 13 抽样降采样（COD 风格），比直接 box 采样更少闪烁 */
const BLOOM_DOWN_FRAG = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform vec2 uTexel;
  varying vec2 vUv;
  vec3 tap(vec2 o) { return texture2D(tDiffuse, vUv + o * uTexel).rgb; }
  void main() {
    vec3 a = tap(vec2(-2.0,  2.0));
    vec3 b = tap(vec2( 0.0,  2.0));
    vec3 c = tap(vec2( 2.0,  2.0));
    vec3 d = tap(vec2(-2.0,  0.0));
    vec3 e = tap(vec2( 0.0,  0.0));
    vec3 f = tap(vec2( 2.0,  0.0));
    vec3 g = tap(vec2(-2.0, -2.0));
    vec3 h = tap(vec2( 0.0, -2.0));
    vec3 i = tap(vec2( 2.0, -2.0));
    vec3 j = tap(vec2(-1.0,  1.0));
    vec3 k = tap(vec2( 1.0,  1.0));
    vec3 l = tap(vec2(-1.0, -1.0));
    vec3 m = tap(vec2( 1.0, -1.0));
    vec3 col = e * 0.125
             + (a + c + g + i) * 0.03125
             + (b + d + f + h) * 0.0625
             + (j + k + l + m) * 0.125;
    gl_FragColor = vec4(col, 1.0);
  }
`;

/** 变形宽银幕横向光条：只在水平方向长距离扩散 */
const BLOOM_STREAK_FRAG = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform vec2 uTexel;
  varying vec2 vUv;
  void main() {
    vec3 sum = vec3(0.0);
    float wsum = 0.0;
    for (int i = -9; i <= 9; i++) {
      float x = float(i);
      float w = exp(-abs(x) * 0.18);
      sum += texture2D(tDiffuse, vUv + vec2(x * uTexel.x * 12.0, 0.0)).rgb * w;
      wsum += w;
    }
    gl_FragColor = vec4(sum / wsum, 1.0);
  }
`;

/** 合成：原图 + 多级辉光（半径控制扩散权重）+ 横向光条 */
const BLOOM_COMPOSITE_FRAG = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform sampler2D tBloom0;
  uniform sampler2D tBloom1;
  uniform sampler2D tBloom2;
  uniform sampler2D tBloom3;
  uniform sampler2D tBloom4;
  uniform sampler2D tStreak;
  uniform float uStrength;
  uniform float uRadius;
  uniform float uStreak;
  uniform float uGain;
  uniform vec3 uStreakTint;
  varying vec2 vUv;
  void main() {
    vec3 base = texture2D(tDiffuse, vUv).rgb;
    vec3 l0 = texture2D(tBloom0, vUv).rgb;
    vec3 l1 = texture2D(tBloom1, vUv).rgb;
    vec3 l2 = texture2D(tBloom2, vUv).rgb;
    vec3 l3 = texture2D(tBloom3, vUv).rgb;
    vec3 l4 = texture2D(tBloom4, vUv).rgb;
    // 半径越大，越多的小层级参与 → 光晕越宽越柔
    float k = 1.2 - 0.9 * clamp(uRadius, 0.0, 1.0);
    float w0 = 1.0;
    float w1 = exp(-k);
    float w2 = exp(-2.0 * k);
    float w3 = exp(-3.0 * k);
    float w4 = exp(-4.0 * k);
    float ws = w0 + w1 + w2 + w3 + w4;
    vec3 bloom = (l0 * w0 + l1 * w1 + l2 * w2 + l3 * w3 + l4 * w4) / ws;
    vec3 streak = texture2D(tStreak, vUv).rgb * uStreakTint;
    // uGain 为全局能量增益：多级辉光叠加时若按强度直乘会整体过曝发白
    gl_FragColor = vec4(base + bloom * uStrength * uGain + streak * uStrength * uStreak * 0.22, 1.0);
  }
`;

const BLOOM_MIPS = 5;
/**
 * 辉光全局能量增益。
 * 多级降采样后的辉光在亮度上是"扩散但守恒"的，直接乘 bloomStrength 会把整屏推白，
 * 这里用一个固定增益把量级拉回观感合适的区间（强度仍由画质档位控制）。
 */
const BLOOM_GAIN = 0.45;

/** 自定义辉光 Pass：一次构建，尺寸/参数可在运行时调整 */
class CinematicBloomPass extends Pass {
  strength: number;
  radius: number;
  threshold: number;
  streak: number;
  readonly streakTint = new THREE.Color(0.6, 0.76, 1.0);

  private mips: THREE.WebGLRenderTarget[] = [];
  private streakRT: THREE.WebGLRenderTarget;
  private brightMat: THREE.ShaderMaterial;
  private downMat: THREE.ShaderMaterial;
  private streakMat: THREE.ShaderMaterial;
  private compositeMat: THREE.ShaderMaterial;
  private fsQuad: FullScreenQuad;

  constructor(
    width: number,
    height: number,
    strength: number,
    radius: number,
    threshold: number,
    streak: number,
  ) {
    super();
    this.strength = strength;
    this.radius = radius;
    this.threshold = threshold;
    this.streak = streak;

    this.brightMat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        uThreshold: { value: threshold },
        uKnee: { value: Math.max(0.05, threshold * 0.6) },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: BLOOM_BRIGHT_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.downMat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        uTexel: { value: new THREE.Vector2(1, 1) },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: BLOOM_DOWN_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.streakMat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        uTexel: { value: new THREE.Vector2(1, 1) },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: BLOOM_STREAK_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.compositeMat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        tBloom0: { value: null },
        tBloom1: { value: null },
        tBloom2: { value: null },
        tBloom3: { value: null },
        tBloom4: { value: null },
        tStreak: { value: null },
        uStrength: { value: strength },
        uRadius: { value: radius },
        uStreak: { value: streak },
        uGain: { value: BLOOM_GAIN },
        uStreakTint: { value: this.streakTint },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: BLOOM_COMPOSITE_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.fsQuad = new FullScreenQuad(this.brightMat);
    this.streakRT = makeRT(1, 1);
    this.setSize(width, height);
  }

  setSize(width: number, height: number): void {
    if (this.mips.length === 0) {
      for (let i = 0; i < BLOOM_MIPS; i++) this.mips.push(makeRT(1, 1));
    }
    for (let i = 0; i < BLOOM_MIPS; i++) {
      const s = Math.pow(2, i + 1);
      this.mips[i].setSize(Math.max(1, Math.floor(width / s)), Math.max(1, Math.floor(height / s)));
    }
    this.streakRT.setSize(
      Math.max(1, Math.floor(width / 8)),
      Math.max(1, Math.floor(height / 8)),
    );
  }

  render(
    targetRenderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    const oldAutoClear = targetRenderer.autoClear;
    targetRenderer.autoClear = false;

    // 1. 亮部提取 → mip0（1/2 分辨率）
    this.brightMat.uniforms.tDiffuse.value = readBuffer.texture;
    this.brightMat.uniforms.uThreshold.value = this.threshold;
    this.brightMat.uniforms.uKnee.value = Math.max(0.05, this.threshold * 0.6);
    this.fsQuad.material = this.brightMat;
    targetRenderer.setRenderTarget(this.mips[0]);
    targetRenderer.clear();
    this.fsQuad.render(targetRenderer);

    // 2. 逐级降采样
    this.fsQuad.material = this.downMat;
    for (let i = 1; i < BLOOM_MIPS; i++) {
      const src = this.mips[i - 1];
      this.downMat.uniforms.tDiffuse.value = src.texture;
      (this.downMat.uniforms.uTexel.value as THREE.Vector2).set(1 / src.width, 1 / src.height);
      targetRenderer.setRenderTarget(this.mips[i]);
      targetRenderer.clear();
      this.fsQuad.render(targetRenderer);
    }

    // 3. 横向光条（取 1/8 层级做长距离水平扩散）
    const streakSrc = this.mips[2];
    this.streakMat.uniforms.tDiffuse.value = streakSrc.texture;
    (this.streakMat.uniforms.uTexel.value as THREE.Vector2).set(
      1 / streakSrc.width,
      1 / streakSrc.height,
    );
    this.fsQuad.material = this.streakMat;
    targetRenderer.setRenderTarget(this.streakRT);
    targetRenderer.clear();
    this.fsQuad.render(targetRenderer);

    // 4. 合成到下一个缓冲
    const u = this.compositeMat.uniforms;
    u.tDiffuse.value = readBuffer.texture;
    u.tBloom0.value = this.mips[0].texture;
    u.tBloom1.value = this.mips[1].texture;
    u.tBloom2.value = this.mips[2].texture;
    u.tBloom3.value = this.mips[3].texture;
    u.tBloom4.value = this.mips[4].texture;
    u.tStreak.value = this.streakRT.texture;
    u.uStrength.value = this.strength;
    u.uRadius.value = this.radius;
    u.uStreak.value = this.streak;
    this.fsQuad.material = this.compositeMat;
    targetRenderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.fsQuad.render(targetRenderer);

    targetRenderer.autoClear = oldAutoClear;
  }

  dispose(): void {
    for (const m of this.mips) m.dispose();
    this.mips = [];
    this.streakRT.dispose();
    this.brightMat.dispose();
    this.downMat.dispose();
    this.streakMat.dispose();
    this.compositeMat.dispose();
    this.fsQuad.dispose();
  }
}

/* ============================================================
 * 冲击波 / 白闪（节拍、原子吐息驱动）
 * ============================================================ */

const ShockShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uShock: { value: 0 },
    uFlash: { value: 0 },
    uRingR: { value: 0.05 },
    uAspect: { value: 1 },
    uFlashTint: { value: new THREE.Color(0.75, 0.88, 1.0) },
  },
  vertexShader: FULLSCREEN_VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uShock;
    uniform float uFlash;
    uniform float uRingR;
    uniform float uAspect;
    uniform vec3 uFlashTint;
    varying vec2 vUv;
    void main() {
      vec2 dir = vUv - 0.5;
      dir.x *= uAspect;
      float r = length(dir);
      vec2 ndir = dir / max(r, 0.0001);
      // 向外扩散的窄环，产生"空气被推开"的折射
      float ring = exp(-pow((r - uRingR) * 6.0, 2.0));
      vec2 offset = ndir * ring * uShock * 0.009;
      vec2 uv = vUv + vec2(offset.x / uAspect, offset.y);
      vec4 color = texture2D(tDiffuse, clamp(uv, vec2(0.001), vec2(0.999)));
      // 中心更强的高光闪
      float center = 1.0 - smoothstep(0.0, 0.75, r);
      color.rgb += uFlashTint * uFlash * (0.35 + 0.65 * center);
      gl_FragColor = color;
    }
  `,
};

/** 冲击波运行时状态（指数衰减，与帧率无关） */
let shock = 0;
let flash = 0;
let ringR = 0.05;
let lastTickTime = 0;

/**
 * 触发一次镜头冲击波。
 * @param strength 形变强度 0..1（鼓点建议 0.25~0.6，吐息 1.0）
 * @param flashAmount 白闪强度 0..1（默认 0，避免频繁闪屏）
 */
export function triggerPostPulse(strength = 0.4, flashAmount = 0): void {
  if (reduceMotion) return;
  shock = Math.min(1.2, Math.max(shock, strength));
  if (flashAmount > 0) flash = Math.min(1, Math.max(flash, flashAmount));
  ringR = 0.05;
}

/* ============================================================
 * 色差 / 暗角 / 颗粒 / 调色
 * ============================================================ */

/* ---------- 色差着色器（RGB 通道分离） ---------- */
const ChromaticAberrationShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uAmount: { value: 0.0 },
    uTime: { value: 0 },
  },
  vertexShader: FULLSCREEN_VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uAmount;
    uniform float uTime;
    varying vec2 vUv;
    void main() {
      vec2 dir = vUv - 0.5;
      float dist = length(dir);
      // 边缘色差更强，中心几乎无色差
      float strength = uAmount * dist * dist;
      vec2 offset = dir * strength;
      float r = texture2D(tDiffuse, vUv + offset).r;
      float g = texture2D(tDiffuse, vUv).g;
      float b = texture2D(tDiffuse, vUv - offset).b;
      gl_FragColor = vec4(r, g, b, 1.0);
    }
  `,
};

/* ---------- 暗角着色器（四角变暗） ---------- */
const VignetteShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uIntensity: { value: 0.45 },
  },
  vertexShader: FULLSCREEN_VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uIntensity;
    varying vec2 vUv;
    void main() {
      vec4 color = texture2D(tDiffuse, vUv);
      float dist = distance(vUv, vec2(0.5));
      float vignette = smoothstep(0.85, 0.35, dist);
      color.rgb *= mix(1.0, vignette, uIntensity);
      gl_FragColor = color;
    }
  `,
};

/* ---------- 胶片颗粒着色器（轻微噪点） ---------- */
const FilmGrainShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uTime: { value: 0 },
    uIntensity: { value: 0.02 },
  },
  vertexShader: FULLSCREEN_VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uIntensity;
    varying vec2 vUv;
    float rand(vec2 co) {
      return fract(sin(dot(co, vec2(12.9898, 78.233))) * 43758.5453);
    }
    void main() {
      vec4 color = texture2D(tDiffuse, vUv);
      float grain = rand(vUv + uTime * 0.001) - 0.5;
      color.rgb += grain * uIntensity;
      gl_FragColor = color;
    }
  `,
};

/* ---------- 调色着色器（显示空间，OutputPass 之后） ---------- */
const GradeShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uTime: { value: 0 },
    uContrast: { value: 1.06 },
    uSaturation: { value: 1.04 },
    uLift: { value: 0.022 },
    uCool: { value: 0.02 },
    uWarm: { value: 0.02 },
    uDither: { value: 1.0 },
  },
  vertexShader: FULLSCREEN_VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uResolution;
    uniform float uTime;
    uniform float uContrast;
    uniform float uSaturation;
    uniform float uLift;
    uniform float uCool;
    uniform float uWarm;
    uniform float uDither;
    varying vec2 vUv;
    // 本 Pass 排在 OutputPass 之后、直接输出到屏幕，因此必须自己做 linear → sRGB 编码
    // （three 只有在渲染到默认帧缓冲时才在 OutputPass 内做这步转换）
    vec3 lin2srgb(vec3 c) {
      c = max(c, vec3(0.0));
      return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
    }
    void main() {
      vec3 c = lin2srgb(texture2D(tDiffuse, vUv).rgb);
      // 黑位提亮：不让暗部糊成一片死黑
      c += uLift * (1.0 - c);
      float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
      // 冷暖分离：暗部偏冷、高光偏暖，经典电影调色
      c += uCool * (1.0 - luma) * vec3(-0.25, 0.02, 0.40);
      c += uWarm * luma * vec3(0.35, 0.05, -0.22);
      // 对比（以中灰为轴）
      c = (c - 0.5) * uContrast + 0.5;
      c = max(c, 0.0);
      // 饱和度
      float g = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c = mix(vec3(g), c, uSaturation);
      // 抖动：消除暗部渐变色带
      float n = fract(sin(dot(vUv * uResolution + fract(uTime) * 71.0, vec2(12.9898, 78.233))) * 43758.5453);
      c += (n - 0.5) / 255.0 * uDither;
      gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
    }
  `,
};

/* ============================================================
 * 初始化与运行时更新
 * ============================================================ */

/** 初始化后处理管线 */
export function initPostFX(): EffectComposer | null {
  const preset = currentPreset();
  if (!POSTFX_ENABLED || !preset.postFX) return null;

  const pr = renderer.getPixelRatio();
  const w = Math.max(1, Math.floor(window.innerWidth * pr));
  const h = Math.max(1, Math.floor(window.innerHeight * pr));

  // 关键：自定义 MSAA 帧缓冲（composer 默认缓冲不支持多重采样 → 锯齿）
  const mainRT = new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    samples: preset.msaa,
  });
  mainRT.texture.name = 'AtomicAudio.composer.rt1';

  composer = new EffectComposer(renderer, mainRT);
  composer.setPixelRatio(1);
  composer.setSize(w, h);
  composer.addPass(new RenderPass(scene, camera));

  // SSAO 环境光遮蔽（仅发烧档启用，模拟柱子间阴影互遮，增加体积感）
  if (preset.ssao) {
    ssaoPass = new SSAOPass(scene, camera, window.innerWidth, window.innerHeight);
    ssaoPass.kernelRadius = 16;
    ssaoPass.minDistance = 0.002;
    ssaoPass.maxDistance = 0.1;
    composer.addPass(ssaoPass);
  }

  bloomPass = new CinematicBloomPass(
    w,
    h,
    preset.bloomStrength,
    preset.bloomRadius,
    preset.bloomThreshold,
    preset.bloomStreak,
  );
  composer.addPass(bloomPass);

  shockPass = new ShaderPass(ShockShader);
  shockPass.uniforms.uAspect.value = w / h;
  shockPass.enabled = false;
  composer.addPass(shockPass);

  chromaticPass = new ShaderPass(ChromaticAberrationShader);
  composer.addPass(chromaticPass);

  vignettePass = new ShaderPass(VignetteShader);
  vignettePass.uniforms.uIntensity.value = preset.vignette;
  composer.addPass(vignettePass);

  grainPass = new ShaderPass(FilmGrainShader);
  // 胶片颗粒强度由画质档位决定（默认全档 0，杜绝噪点）
  grainPass.uniforms.uIntensity.value = preset.grain;
  composer.addPass(grainPass);

  composer.addPass(new OutputPass());

  // 调色放在色调映射之后（显示空间），参数最直观
  gradePass = new ShaderPass(GradeShader);
  gradePass.uniforms.uContrast.value = preset.gradeContrast;
  gradePass.uniforms.uSaturation.value = preset.gradeSaturation;
  gradePass.uniforms.uLift.value = preset.gradeLift;
  gradePass.uniforms.uResolution.value.set(w, h);
  composer.addPass(gradePass);

  // resize 同步（用 window 尺寸 × 渲染器像素比，避免与 sceneSetup 的监听顺序耦合）
  window.addEventListener('resize', () => {
    if (!composer) return;
    const rpr = renderer.getPixelRatio();
    const rw = Math.max(1, Math.floor(window.innerWidth * rpr));
    const rh = Math.max(1, Math.floor(window.innerHeight * rpr));
    composer.setSize(rw, rh);
    bloomPass?.setSize(rw, rh);
    if (ssaoPass) ssaoPass.setSize(window.innerWidth, window.innerHeight);
    if (shockPass) shockPass.uniforms.uAspect.value = rw / rh;
    if (gradePass) gradePass.uniforms.uResolution.value.set(rw, rh);
  });

  return composer;
}



/**
 * 每帧更新后处理参数。
 * @param time 当前时间（毫秒）
 * @param breathIntensity 原子吐息强度 0..1（控制色差强度）
 */
export function updatePostFX(time: number, breathIntensity = 0): void {
  const dtSec = lastTickTime > 0 ? Math.min(0.05, Math.max(0, (time - lastTickTime) / 1000)) : 0.016;
  lastTickTime = time;
  const preset = currentPreset();

  // 冲击波衰减（与帧率无关的指数衰减）
  shock *= Math.exp(-dtSec * 6.5);
  flash *= Math.exp(-dtSec * 9.0);
  ringR += dtSec * 1.15;
  if (shock < 0.002) shock = 0;
  if (flash < 0.002) flash = 0;

  if (shockPass) {
    const active = shock > 0 || flash > 0;
    shockPass.enabled = active;
    if (active) {
      shockPass.uniforms.uShock.value = shock;
      shockPass.uniforms.uFlash.value = flash;
      shockPass.uniforms.uRingR.value = ringR;
    }
  }

  if (chromaticPass) {
    chromaticPass.uniforms.uTime.value = time * 0.001;
    // 色差：仅极致档启用，或原子吐息 / 冲击波瞬间
    const baseCA = preset.chromaticAberration ? 0.0015 : 0.0;
    chromaticPass.uniforms.uAmount.value = baseCA + breathIntensity * 0.025 + shock * 0.012;
  }

  if (grainPass) grainPass.uniforms.uTime.value = time;
  if (gradePass) gradePass.uniforms.uTime.value = time * 0.001;
}

/** 运行时应用画质档位（仅调整后处理参数，几何需 terrain.ts 重建；MSAA 需重启生效） */
export function applyQualityToPostFX(): void {
  const preset = currentPreset();
  if (bloomPass) {
    bloomPass.strength = preset.bloomStrength;
    bloomPass.radius = preset.bloomRadius;
    bloomPass.threshold = preset.bloomThreshold;
    bloomPass.streak = preset.bloomStreak;
  }
  if (grainPass) {
    grainPass.uniforms.uIntensity.value = preset.grain;
  }
  if (vignettePass) {
    vignettePass.uniforms.uIntensity.value = preset.vignette;
  }
  if (gradePass) {
    gradePass.uniforms.uContrast.value = preset.gradeContrast;
    gradePass.uniforms.uSaturation.value = preset.gradeSaturation;
    gradePass.uniforms.uLift.value = preset.gradeLift;
  }
}

/** 渲染一帧（用后处理管线） */
export function render(): void {
  // 检测万花筒模式（通过全局变量）
  const kalCamera = (globalThis as any).__kalCamera;
  if (kalCamera) {
    // 万花筒模式：用正交相机渲染，跳过 composer
    renderer.render(scene, kalCamera);
  } else if (composer) {
    composer.render();
  } else {
    renderer.render(scene, camera);
  }
}

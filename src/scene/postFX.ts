/**
 * postFX.ts — IMAX 级后处理
 *
 * 后处理管线（从下到上）：
 *   1. RenderPass        — 把场景渲染到帧缓冲
 *   2. UnrealBloomPass   — 辉光光晕（让光柱 / 背鳍 / 柱顶光晕辉煌震撼）
 *   3. ShaderPass(色差)   — 释放瞬间屏幕边缘色差失真
 *   4. ShaderPass(暗角)   — 屏幕四角变暗，聚焦中心
 *   5. ShaderPass(胶片颗粒) — 轻微噪点，模拟 IMAX 胶片质感
 *   6. OutputPass        — 色调映射 + 输出到屏幕
 *
 * 全部 GPU 着色器实现，性能开销可控。
 * 释放原子吐息时，色差强度会瞬间拉满，配合屏幕白闪产生"冲击波"观感。
 */
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { SSAOPass } from 'three/examples/jsm/postprocessing/SSAOPass.js';
import { POSTFX_ENABLED, BLOOM_STRENGTH, BLOOM_RADIUS, BLOOM_THRESHOLD, currentPreset } from './config.js';
import { renderer, scene, camera } from './sceneSetup.js';

let composer: EffectComposer | null = null;
let bloomPass: UnrealBloomPass | null = null;
let chromaticPass: ShaderPass | null = null;
let vignettePass: ShaderPass | null = null;
let grainPass: ShaderPass | null = null;
let ssaoPass: SSAOPass | null = null;

/* ---------- 色差着色器（RGB 通道分离） ---------- */
const ChromaticAberrationShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uAmount: { value: 0.0 },
    uTime: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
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
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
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
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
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

/** 初始化后处理管线 */
export function initPostFX(): EffectComposer | null {
  const preset = currentPreset();
  if (!POSTFX_ENABLED || !preset.postFX) return null;

  composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));

  // SSAO 环境光遮蔽（仅发烧档启用，模拟柱子间阴影互遮，增加体积感）
  if (preset.ssao) {
    ssaoPass = new SSAOPass(scene, camera, window.innerWidth, window.innerHeight);
    ssaoPass.kernelRadius = 16;
    ssaoPass.minDistance = 0.002;
    ssaoPass.maxDistance = 0.1;
    composer.addPass(ssaoPass);
  }

  bloomPass = new UnrealBloomPass(
    new THREE.Vector2(window.innerWidth, window.innerHeight),
    preset.bloomStrength,
    preset.bloomRadius,
    preset.bloomThreshold,
  );
  composer.addPass(bloomPass);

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

  // resize 同步
  window.addEventListener('resize', () => {
    composer!.setSize(window.innerWidth, window.innerHeight);
    bloomPass!.setSize(window.innerWidth, window.innerHeight);
    if (ssaoPass) ssaoPass.setSize(window.innerWidth, window.innerHeight);
  });

  return composer;
}

/**
 * 每帧更新后处理参数。
 * @param time 当前时间（毫秒）
 * @param breathIntensity 原子吐息强度 0..1（控制色差强度）
 */
export function updatePostFX(time: number, breathIntensity = 0): void {
  if (!chromaticPass || !grainPass) return;
  chromaticPass.uniforms.uTime.value = time * 0.001;
  // 色差：仅极致档启用，或原子吐息瞬间
  const preset = currentPreset();
  const baseCA = preset.chromaticAberration ? 0.0015 : 0.0;
  chromaticPass.uniforms.uAmount.value = baseCA + breathIntensity * 0.025;
  grainPass.uniforms.uTime.value = time;
}

/** 运行时应用画质档位（仅调整后处理参数，几何需 terrain.ts 重建） */
export function applyQualityToPostFX(): void {
  const preset = currentPreset();
  if (bloomPass) {
    bloomPass.strength = preset.bloomStrength;
    bloomPass.radius = preset.bloomRadius;
    bloomPass.threshold = preset.bloomThreshold;
  }
  if (grainPass) {
    grainPass.uniforms.uIntensity.value = preset.grain;
  }
  if (vignettePass) {
    vignettePass.uniforms.uIntensity.value = preset.vignette;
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

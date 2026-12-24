/**
 * vizKaleidoscope.ts — 真·万花筒（光学模拟版）
 *
 * 之前几版都是"放射花纹"，不像万花筒，因为它缺了真实光路的三个要素：
 *   1. 镜面折叠   — 真实万花筒是 2~3 片镜子围成三角棱镜，画面被镜像复制 N 个扇区
 *   2. 纵深       — 珠子躺在管子深处，越靠中心（越远）珠子越小越密，无限反射感
 *   3. 圆窗       — 从目镜看出去是圆形视野，圆外是黑筒壁
 *
 * 本实现按这三点重建：
 *   - 极坐标折叠：角度按 2π/N 取模后对半镜像，得到真正的对称扇区
 *   - 源平面反向映射：x = 扇区内角度（横向珠子排布），y = 1/r（径向 = 纵深），
 *     并按时间滚动 → 管子旋转时珠子从深处向外流过
 *   - 玻璃珠着色：珠体 + 中心亮核 + 边缘高光环 + 闪烁，颜色取自主题
 *   - 圆窗 + 筒壁 + 镜缝高光 + 霜面颗粒
 *
 * 音频：低频 → 珠子更亮更大、滚动加速；中频 → 珠子密度；高频 → 星屑闪烁。
 */
import * as THREE from 'three';
import { scene } from './sceneSetup.js';
import { currentTheme } from './themes.js';

export interface KaleidoscopeParams {
  symmetry: number;      // 对称段数 4~16
  rotationSpeed: number; // 旋转速度
  complexity: number;    // 珠子密度
  glow: number;          // 发光强度
}

export const VIZ_KAL_PARAMS: KaleidoscopeParams = {
  symmetry: 8,
  rotationSpeed: 0.5,
  complexity: 1.0,
  glow: 1.2,
};

let kalMat: THREE.ShaderMaterial | null = null;
let kalMesh: THREE.Mesh | null = null;
let kalOrthoCam: THREE.OrthographicCamera | null = null;

const kalUniforms = {
  uTime: { value: 0 },
  uSymmetry: { value: 8 },
  uRotationSpeed: { value: 0.5 },
  uComplexity: { value: 1.0 },
  uGlow: { value: 1.2 },
  uBass: { value: 0 },
  uMid: { value: 0 },
  uTreble: { value: 0 },
  uAspect: { value: 1 },
  uColor1: { value: new THREE.Color() },
  uColor2: { value: new THREE.Color() },
  uColor3: { value: new THREE.Color() },
};

const vertexShader = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const fragmentShader = /* glsl */ `
precision highp float;

uniform float uTime;
uniform float uSymmetry;
uniform float uRotationSpeed;
uniform float uComplexity;
uniform float uGlow;
uniform float uBass;
uniform float uMid;
uniform float uTreble;
uniform vec3  uColor1;
uniform vec3  uColor2;
uniform vec3  uColor3;
uniform float uAspect;
varying vec2 vUv;

#define TAU 6.28318530718

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

/* 玻璃珠层：3x3 邻域采样，避免珠子被格子裁切 */
vec3 beads(vec2 p, float t, float dens) {
  vec3 acc = vec3(0.0);
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 cell = floor(p) + vec2(float(x), float(y));
      float h = hash21(cell);
      // 格内随机偏移 → 珠子不是规整网格
      vec2 c = cell + 0.5 + (vec2(hash21(cell + 3.1), hash21(cell + 7.7)) - 0.5) * 0.62;
      float d = length(p - c);
      // 随机大小；密度越高珠子越小越多
      float rad = mix(0.17, 0.40, hash21(cell + 11.3)) * (1.0 / dens);
      if (d < rad * 1.4) {
        float body = smoothstep(rad, rad * 0.52, d);
        float core = smoothstep(rad * 0.55, 0.0, d);
        // 玻璃边缘的亮环（折射高光）
        float rim = smoothstep(rad * 1.02, rad * 0.66, d) * smoothstep(rad * 0.34, rad * 0.78, d);
        vec3 col = mix(uColor1, uColor2, hash21(cell + 21.7));
        col = mix(col, uColor3, step(0.74, hash21(cell + 33.1)));
        float twk = 0.62 + 0.38 * sin(t * (1.1 + h * 2.4) + h * 41.0);
        acc += col * (body * 0.52 + core * 0.85) * twk;
        acc += vec3(0.92, 0.96, 1.0) * rim * 0.30;
        acc += vec3(1.0) * pow(core, 3.0) * 0.55;
      }
    }
  }
  return acc;
}

void main() {
  // 中心坐标（x 乘宽高比 → 圆窗在屏幕上保持正圆）
  vec2 p = (vUv - 0.5) * 2.0;
  p.x *= uAspect;
  float r = length(p);

  /* ---------- 1. 镜面折叠 ---------- */
  float N = max(4.0, floor(uSymmetry + 0.5));
  float seg = TAU / N;
  float ang = atan(p.y, p.x) + uTime * uRotationSpeed * 0.42;
  float a = mod(ang, seg);
  a = abs(a - seg * 0.5);            // 对半镜像 → 真万花筒的对称
  float wedge = a / (seg * 0.5);     // 0..1，扇区内归一化角度

  /* ---------- 2. 纵深映射 ---------- */
  float depth = 1.0 / max(r, 0.045);              // 越靠中心越深
  float scroll = uTime * (0.30 + uRotationSpeed * 0.55 + uBass * 1.1);
  float dens = clamp(uComplexity, 0.4, 3.0);
  vec2 src = vec2(wedge * 3.2 * dens, depth * 1.25 - scroll);

  /* ---------- 3. 珠子 ---------- */
  vec3 col = beads(src, uTime, dens) * uGlow;
  // 深处（中心）整体压暗，形成管子的纵深感
  col *= mix(0.42, 1.0, smoothstep(0.02, 0.30, r));

  /* ---------- 4. 镜缝高光 ---------- */
  float seam = smoothstep(0.05, 0.0, wedge) + smoothstep(0.95, 1.0, wedge);
  col += mix(uColor2, vec3(1.0), 0.45) * seam * 0.20 * (0.55 + uBass * 1.2);

  /* ---------- 5. 星屑（高频） ---------- */
  float sp = hash21(floor(src * 26.0));
  col += vec3(0.85, 0.95, 1.0) * step(0.988, sp) * uTreble * 1.1;

  /* ---------- 6. 圆窗 + 筒壁 ---------- */
  const float CR = 0.92;
  float inside = smoothstep(CR + 0.012, CR - 0.012, r);
  float ring = smoothstep(CR - 0.030, CR - 0.004, r) * inside;
  vec3 wall = uColor1 * 0.045;                    // 筒壁几乎全黑
  col = mix(wall, col, inside);
  col += vec3(1.0) * ring * 0.16 * (0.45 + uBass);

  /* ---------- 7. 霜面颗粒 + 柔和色调映射 ---------- */
  col *= 0.975 + 0.025 * hash21(vUv * vec2(937.0, 731.0) + uTime);
  col = col / (1.0 + col * 0.75);
  col *= 1.18;                                    // 提亮回饱和

  gl_FragColor = vec4(max(col, 0.0), 1.0);
}
`;

/** 同步参数到 uniform */
function syncParams(): void {
  kalUniforms.uSymmetry.value = VIZ_KAL_PARAMS.symmetry;
  kalUniforms.uRotationSpeed.value = VIZ_KAL_PARAMS.rotationSpeed;
  kalUniforms.uComplexity.value = VIZ_KAL_PARAMS.complexity;
  kalUniforms.uGlow.value = VIZ_KAL_PARAMS.glow;
}

function resize(): void {
  if (!kalOrthoCam || !kalMesh) return;
  const aspect = window.innerWidth / window.innerHeight;
  kalOrthoCam.left = -aspect;
  kalOrthoCam.right = aspect;
  kalOrthoCam.top = 1;
  kalOrthoCam.bottom = -1;
  kalOrthoCam.updateProjectionMatrix();
  kalUniforms.uAspect.value = aspect;
  kalMesh.scale.set(aspect, 1, 1);
}

export function initVizKaleidoscope(): void {
  kalOrthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  kalOrthoCam.position.z = 2;

  kalMat = new THREE.ShaderMaterial({
    uniforms: kalUniforms,
    vertexShader,
    fragmentShader,
    depthTest: false,
    depthWrite: false,
  });

  kalMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), kalMat);
  kalMesh.frustumCulled = false;
  scene.add(kalMesh);

  // postFX 检测到这个全局变量后会改用正交相机直接渲染（跳过 composer）
  (globalThis as any).__kalCamera = kalOrthoCam;

  syncParams();
  applyThemeToVizKaleidoscope();
  resize();
  window.addEventListener('resize', resize);
}

export function updateVizKaleidoscope(now: number, _dt: number, data?: any): void {
  if (!kalMat) return;
  kalUniforms.uTime.value = now * 0.001;
  const bass = data?.bass ?? 0;
  const mid = data?.mid ?? 0;
  const treble = data?.treble ?? 0;
  // 轻平滑，避免珠子亮度抖动
  kalUniforms.uBass.value += (bass - kalUniforms.uBass.value) * 0.18;
  kalUniforms.uMid.value += (mid - kalUniforms.uMid.value) * 0.15;
  kalUniforms.uTreble.value += (treble - kalUniforms.uTreble.value) * 0.25;
}

export function applyThemeToVizKaleidoscope(): void {
  const th = currentTheme();
  kalUniforms.uColor1.value.copy(th.uCoolCore);
  kalUniforms.uColor2.value.copy(th.uWarmCore);
  kalUniforms.uColor3.value.copy(th.uWarmEdge);
}

export function setKalParam(key: keyof KaleidoscopeParams, value: number): void {
  (VIZ_KAL_PARAMS as any)[key] = value;
  syncParams();
}

export function disposeVizKaleidoscope(): void {
  window.removeEventListener('resize', resize);
  if ((globalThis as any).__kalCamera === kalOrthoCam) {
    delete (globalThis as any).__kalCamera;
  }
  if (kalMesh) {
    scene.remove(kalMesh);
    kalMesh.geometry.dispose();
    kalMesh = null;
  }
  if (kalMat) {
    kalMat.dispose();
    kalMat = null;
  }
  kalOrthoCam = null;
}

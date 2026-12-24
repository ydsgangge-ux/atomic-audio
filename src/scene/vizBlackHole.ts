/**
 * vizBlackHole.ts — 史瓦西黑洞（引力透镜光线步进版）
 *
 * 旧实现是"黑球 + 300 条椭圆线框 + 星点"，看起来就是一堆旋转的线条。
 * 这里改成真正的物理光路：一个铺满屏幕的 quad，每个像素都从相机出发
 * 沿引力场积分光子轨迹（加速度 a = -1.5 · h² · r / |r|⁵，h 为角动量），
 * 于是事件视界、光子环、吸积盘被"弯"到黑洞上方的弧、被透镜扭曲的星空
 * 全部是积分出来的结果，而不是画出来的线。
 *
 * 视觉元素：
 * - 事件视界（黑洞阴影）：落入 r < rs 的光线 → 纯黑
 * - 吸积盘：两次穿越盘面（正面 + 被引力抬到上方的背面）自然形成
 * - 相对论集束：靠近观察者一侧的盘面明显更亮更蓝
 * - 开普勒剪切：内圈转得快，湍流被拉成螺旋纹
 *
 * 音频驱动：低音 → 盘亮度 + 轻微内径脉动；高频 → 湍流细节 + 星点闪烁
 */
import * as THREE from 'three';
import { scene, camera } from './sceneSetup.js';
import { getQuality } from './config.js';

export interface BlackHoleParams {
  glow: number;      // 整体亮度
  intake: number;    // 吸积盘强度（原"能量弧活跃度"）
  spin: number;      // 盘旋转速度
  particles: number; // 星空密度
}

export const VIZ_BH_PARAMS: BlackHoleParams = {
  glow: 0.5,
  intake: 1.0,
  spin: 1.0,
  particles: 1.0,
};

let group: THREE.Group | null = null;
let quad: THREE.Mesh | null = null;
let mat: THREE.ShaderMaterial | null = null;

/* ---------- 物理与调参常量 ---------- */
/** 事件视界半径（世界单位，黑洞质量线性缩放） */
const RS = 1.0;
/** 吸积盘内外半径 */
const DISK_IN = 2.6;
const DISK_OUT = 9.6;
/** 盘面法线（略微倾斜：让默认视角接近"侧看"，出现星际穿越那种扁平盘 + 顶部拱形） */
const DISK_NORMAL = new THREE.Vector3(0.0, 0.86, -0.5).normalize();
/** 黑洞所在位置 */
const BH_POS = new THREE.Vector3(0, 3.2, -1.0);

/** 每个画质档的光线步进次数（步数越多，透镜缠绕与光子环越准，越吃 GPU） */
const STEP_BY_QUALITY: Record<string, number> = {
  low: 44,
  medium: 62,
  high: 88,
  ultra: 118,
  insane: 100,
};

/* ---------- uniforms ---------- */
const uniforms = {
  uTime: { value: 0 },
  uBass: { value: 0 },
  uTreble: { value: 0 },
  uGlow: { value: 0.5 },
  uSpin: { value: 1.0 },
  uIntake: { value: 1.0 },
  uStars: { value: 1.0 },
  uBHPos: { value: BH_POS.clone() },
  uDiskNormal: { value: DISK_NORMAL.clone() },
  uDiskE1: { value: new THREE.Vector3(1, 0, 0) },
  uDiskE2: { value: new THREE.Vector3(0, 0, 1) },
  uCamPos: { value: new THREE.Vector3() },
  uCamWorld: { value: new THREE.Matrix4() },
  uProjInv: { value: new THREE.Matrix4() },
};

// 盘面基向量：由法线构造一组正交基，供极坐标采样使用
{
  const n = DISK_NORMAL;
  const ref = Math.abs(n.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
  const e1 = new THREE.Vector3().crossVectors(n, ref).normalize();
  const e2 = new THREE.Vector3().crossVectors(n, e1).normalize();
  uniforms.uDiskE1.value.copy(e1);
  uniforms.uDiskE2.value.copy(e2);
}

const VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    // 直接输出裁剪空间坐标 → 无论相机在哪，这个 quad 都铺满屏幕
    gl_Position = vec4(position.xy, 1.0, 1.0);
  }
`;

const FRAG = /* glsl */ `
  uniform float uTime;
  uniform float uBass;
  uniform float uTreble;
  uniform float uGlow;
  uniform float uSpin;
  uniform float uIntake;
  uniform float uStars;
  uniform vec3 uBHPos;
  uniform vec3 uDiskNormal;
  uniform vec3 uDiskE1;
  uniform vec3 uDiskE2;
  uniform vec3 uCamPos;
  uniform mat4 uCamWorld;
  uniform mat4 uProjInv;
  varying vec2 vUv;

  const float RS = ${RS.toFixed(4)};
  const float DISK_IN = ${DISK_IN.toFixed(4)};
  const float DISK_OUT = ${DISK_OUT.toFixed(4)};

  /* ---------- 噪声 ---------- */
  float hash13(vec3 p3) {
    p3 = fract(p3 * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  float vnoise(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    float n000 = hash13(i + vec3(0.0, 0.0, 0.0));
    float n100 = hash13(i + vec3(1.0, 0.0, 0.0));
    float n010 = hash13(i + vec3(0.0, 1.0, 0.0));
    float n110 = hash13(i + vec3(1.0, 1.0, 0.0));
    float n001 = hash13(i + vec3(0.0, 0.0, 1.0));
    float n101 = hash13(i + vec3(1.0, 0.0, 1.0));
    float n011 = hash13(i + vec3(0.0, 1.0, 1.0));
    float n111 = hash13(i + vec3(1.0, 1.0, 1.0));
    return mix(
      mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
      mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y),
      f.z
    );
  }

  float fbm(vec3 p) {
    float a = 0.5;
    float s = 0.0;
    for (int i = 0; i < 4; i++) {
      s += a * vnoise(p);
      p *= 2.03;
      a *= 0.5;
    }
    return s;
  }

  /* ---------- 星空（方向采样，会被引力透镜自然弯折） ---------- */
  vec3 starField(vec3 dir) {
    vec3 col = vec3(0.0);
    float th = 0.988 - uStars * 0.014;
    for (int i = 0; i < 2; i++) {
      float sc = 70.0 + float(i) * 120.0;
      vec3 p = dir * sc;
      vec3 ip = floor(p);
      vec3 fp = fract(p) - 0.5;
      float h = hash13(ip + float(i) * 11.7);
      if (h > th) {
        float d = length(fp);
        float s = smoothstep(0.20, 0.0, d);
        float tw = 0.55 + 0.45 * sin(uTime * 2.2 + h * 63.0) * (0.6 + uTreble * 0.8);
        vec3 tint = mix(vec3(0.80, 0.88, 1.0), vec3(1.0, 0.92, 0.78), fract(h * 37.0));
        col += tint * s * tw * 0.9;
      }
    }
    // 暗淡星云：频率压低，避免透镜后被"复制"成明显的同心等高线
    float neb = fbm(dir * 1.5 + 5.0);
    col += vec3(0.035, 0.055, 0.12) * pow(max(neb, 0.0), 3.0) * 0.55;
    return col;
  }

  /* ---------- 吸积盘发光 ---------- */
  vec3 diskShade(vec3 rel, vec3 rayDir) {
    vec3 n = uDiskNormal;
    float hgt = dot(rel, n);
    vec3 radial = rel - hgt * n;
    float rr = length(radial);
    if (rr < DISK_IN || rr > DISK_OUT) return vec3(0.0);

    vec3 rdir = radial / max(rr, 1e-4);
    float phi = atan(dot(rdir, uDiskE2), dot(rdir, uDiskE1));

    // 开普勒角速度：内圈快、外圈慢 → 湍流被剪切成螺旋纹
    float omega = 2.6 / pow(max(rr, 1.2), 1.5) * uSpin;
    float ang = phi + uTime * omega;
    vec2 cs = vec2(cos(ang), sin(ang));

    // 两级噪声：粗团块 + 细纹，避免盘面糊成一块
    float turb = fbm(vec3(cs * rr * 0.62, rr * 0.38 + uTime * 0.22));
    float fine = fbm(vec3(cs * rr * 1.9, rr * 1.1 - uTime * 0.45));
    // 相位里塞进强噪声，把规则同心条打散成不规则湍流带（否则像等高线）
    float lanes = 0.60 + 0.40 * sin(rr * 6.5 + turb * 11.0 + fine * 4.0 - uTime * 2.2 * uSpin);

    float t = clamp((rr - DISK_IN) / (DISK_OUT - DISK_IN), 0.0, 1.0);
    float edge = smoothstep(0.0, 0.06, t) * (1.0 - smoothstep(0.55, 1.0, t));
    float dens = edge * (0.18 + turb * 1.15) * (0.6 + fine * 0.9) * lanes;

    // 相对论集束：物质朝观察者运动的侧面被强烈增亮（并偏蓝）
    vec3 orb = cross(n, rdir);
    float mu = dot(normalize(orb), -rayDir);
    float beam = clamp(1.0 + 0.75 * mu, 0.25, 2.4);
    dens *= pow(beam, 1.7);

    // 温度梯度：内圈白热 → 中段橙 → 外缘暗红
    vec3 hot = vec3(1.0, 0.97, 0.92);
    vec3 warm = vec3(1.0, 0.66, 0.26);
    vec3 cool = vec3(0.62, 0.20, 0.06);
    vec3 col = mix(hot, warm, smoothstep(0.0, 0.40, t));
    col = mix(col, cool, smoothstep(0.40, 1.0, t));
    col = mix(col, vec3(0.78, 0.90, 1.0), clamp(mu, 0.0, 1.0) * 0.22);

    return col * dens;
  }

  void main() {
    // 屏幕坐标 → 世界空间光线
    vec2 ndc = vUv * 2.0 - 1.0;
    vec4 eye = uProjInv * vec4(ndc, 0.5, 1.0);
    vec3 dirEye = normalize(eye.xyz / eye.w);
    vec3 dir = normalize(mat3(uCamWorld) * dirEye);
    vec3 ro = uCamPos;

    // 以黑洞为中心的坐标系
    vec3 q = ro - uBHPos;
    vec3 v = dir;
    vec3 hvec = cross(q, v);
    float h2 = dot(hvec, hvec);

    vec3 col = vec3(0.0);
    float alpha = 0.0;
    bool captured = false;

    for (int i = 0; i < STEPS; i++) {
      float r = length(q);
      // 相机离黑洞约 30~40 单位，逃逸半径必须大于起始距离，否则光线来不及被弯折
      if (r > 46.0) break;
      if (r < RS * 1.02) { captured = true; break; }

      // 远处步长大、近处步长小（保证靠近光子球时轨迹足够精细）
      float dt = clamp(r * 0.075, 0.02, 0.45);
      vec3 acc = -1.5 * h2 * q / max(pow(r, 5.0), 1e-5);
      vec3 q2 = q + v * dt + 0.5 * acc * dt * dt;
      float r2 = length(q2);
      vec3 acc2 = -1.5 * h2 * q2 / max(pow(max(r2, 0.25), 5.0), 1e-5);
      vec3 v2 = v + 0.5 * (acc + acc2) * dt;

      // 盘面穿越：符号翻转即穿过一次，插值出交点后叠加发光
      float s0 = dot(q, uDiskNormal);
      float s1 = dot(q2, uDiskNormal);
      if (s0 * s1 < 0.0) {
        float f = s0 / (s0 - s1);
        vec3 hit = mix(q, q2, f);
        vec3 hitDir = normalize(mix(v, v2, f));
        // 只有真正落在盘体半径内才算遮挡，否则会把盘平面延长线上的星空也压黑
        vec3 hitRadial = hit - dot(hit, uDiskNormal) * uDiskNormal;
        float hitR = length(hitRadial);
        if (hitR > DISK_IN && hitR < DISK_OUT) {
          float gain = uGlow * (1.5 + uBass * 2.0) * max(uIntake, 0.0);
          col += diskShade(hit, hitDir) * gain * (1.0 - alpha);
          alpha = min(1.0, alpha + 0.55);
        }
      }

      q = q2;
      v = v2;
      if (alpha > 0.97) break;
    }

    // 逃逸的光线才能看到星空（被吞掉的方向 → 纯黑，即黑洞阴影）
    if (!captured) {
      col += starField(normalize(v)) * (1.0 - alpha);
    }

    gl_FragColor = vec4(col, 1.0);
  }
`;

export function initVizBlackHole(): void {
  disposeVizBlackHole();
  group = new THREE.Group();

  const steps = STEP_BY_QUALITY[getQuality()] ?? 88;
  uniforms.uGlow.value = VIZ_BH_PARAMS.glow;
  uniforms.uSpin.value = VIZ_BH_PARAMS.spin;
  uniforms.uIntake.value = VIZ_BH_PARAMS.intake;
  uniforms.uStars.value = VIZ_BH_PARAMS.particles;

  mat = new THREE.ShaderMaterial({
    uniforms,
    defines: { STEPS: String(steps) },
    vertexShader: VERT,
    fragmentShader: FRAG,
    depthTest: false,
    depthWrite: false,
    transparent: false,
  });

  quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  quad.frustumCulled = false;
  quad.renderOrder = -1000;
  group.add(quad);

  group.position.copy(BH_POS);
  scene.add(group);
}

export function updateVizBlackHole(now: number, _dt: number, data: {
  subBass: number; bass: number; mid: number; highMid: number; brilliance: number;
}): void {
  const time = now * 0.001;
  uniforms.uTime.value = time;
  uniforms.uBass.value = data.subBass * 0.7 + data.bass * 0.55;
  uniforms.uTreble.value = data.brilliance;

  // 相机矩阵：把当前轨道相机喂给光线步进（相机绕行时黑洞视差是真实的）
  camera.updateMatrixWorld();
  uniforms.uCamPos.value.copy(camera.position);
  uniforms.uCamWorld.value.copy(camera.matrixWorld);
  uniforms.uProjInv.value.copy(camera.projectionMatrixInverse);
}

export function setBlackHoleParam(key: keyof BlackHoleParams, value: number): void {
  VIZ_BH_PARAMS[key] = value;
  if (key === 'glow') uniforms.uGlow.value = value;
  else if (key === 'spin') uniforms.uSpin.value = value;
  else if (key === 'intake') uniforms.uIntake.value = value;
  else if (key === 'particles') uniforms.uStars.value = value;
}

export function applyThemeToVizBlackHole(): void {
  // 黑洞保持自身的黑体金橙配色，不跟随主题
}

export function disposeVizBlackHole(): void {
  if (group) {
    scene.remove(group);
    group.traverse((obj) => {
      if (obj instanceof THREE.Mesh) obj.geometry.dispose();
    });
    group = null;
  }
  if (mat) {
    mat.dispose();
    mat = null;
  }
  quad = null;
}

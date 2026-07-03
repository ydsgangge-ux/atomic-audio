/**
 * vizFlag.ts — 广场升旗可视化
 *
 * 视觉元素：
 * - 圆形广场地面（带同心圆 + 放射线纹理）
 * - 升旗台（台阶式圆柱基座）
 * - 旗杆（金属高杆）
 * - 红旗（自定义 shader，顶点位移飘动）
 *
 * 音频映射：
 * - 低音(subBass+bass) → 旗面整体大波浪起伏（鼓动幅度）
 * - 中频(mid) → 旗面横向摆动相位偏移
 * - 高频(brilliance) → 旗面边缘颤动小波纹（鞭子效应，越靠旗尾越明显）
 * - 整体音量 → 风速感（旗面飘动基础速度）
 *
 * 调参：glow / flagSize / waveAmp / spin
 */
import * as THREE from 'three';
import { scene, camState, camera, renderer } from './sceneSetup.js';
import { currentTheme } from './themes.js';
import { currentVizQualityAdapt } from './config.js';

export interface FlagParams {
  glow: number;
  flagSize: number;
  waveAmp: number;
  spin: number;
}

export const VIZ_FLAG_PARAMS: FlagParams = {
  glow: 1.0,
  flagSize: 1.0,
  waveAmp: 1.0,
  spin: 1.0,
};

let group: THREE.Group | null = null;
let flagMat: THREE.ShaderMaterial | null = null;
let flagMesh: THREE.Mesh | null = null;
let plazaMat: THREE.ShaderMaterial | null = null;
let poleMat: THREE.ShaderMaterial | null = null;
let podiumMat: THREE.ShaderMaterial | null = null;
let flagBasePositions: Float32Array | null = null; // 保存旗面原始顶点位置
let sunLight: THREE.DirectionalLight | null = null; // 太阳光（产生阴影）
let savedShadowEnabled = false;
// 保存切换前的相机状态，dispose 时恢复
let savedCam: { distance: number; azimuth: number; elevation: number; autoSpin: number } | null = null;

/* ───────── 旗面 shader（自然风吹：行进波 + 多频叠加 + 鞭子效应） ───────── */
// 旗面沿 +x 方向展开（uv.x=0 在旗杆侧固定，uv.x=1 在自由端摆动最大）
const flagVS = `
uniform float uTime;
uniform float uBass;
uniform float uMid;
uniform float uTreble;
uniform float uOverall;
uniform float uAmp;
varying vec2 vUv;
varying float vWave;
varying vec3 vNormal;

// 自然风浪：多个不同频率/速度/方向的行波叠加
// 模拟真实风：主风流（低频大波）+ 阵风（中频）+ 湍流（高频小波纹）
float waveOffset(vec2 uv, float t) {
  // 鞭子效应：离旗杆越远摆动越大（幂函数让旗尾摆得最猛）
  float whip = pow(uv.x, 1.5);
  // 旗杆侧几乎不动（留 5% 固定）
  float fixed = smoothstep(0.0, 0.05, uv.x);

  // 主风流：低频大波（从旗杆向旗尾行进，低音驱动幅度）
  float mainWave = sin(uv.x * 3.5 - t * 2.2 + uv.y * 0.8) * (0.5 + uBass * 0.9);
  // 阵风：中频中波（稍微偏 y 方向，让旗面有立体扭动）
  float gust = sin(uv.x * 7.0 - t * 3.8 + uv.y * 2.5) * (0.25 + uMid * 0.4);
  // 湍流：高频小波纹（旗尾最明显，模拟边缘颤动）
  float turb = sin(uv.x * 18.0 - t * 9.0 + uv.y * 6.0) * (0.08 + uTreble * 0.18) * whip;
  // 静默时基础飘动（风一直吹，幅度小）
  float baseWave = sin(uv.x * 2.5 - t * 1.2) * 0.12 * (0.4 + uOverall * 0.6);
  // y 方向轻微上下（让旗面不只是 z 方向鼓动）
  float yWave = sin(uv.x * 4.0 - t * 1.8) * 0.05 * whip;

  return (mainWave + gust + turb + baseWave) * whip * fixed * uAmp;
}

// y 方向位移（让旗面有上下飘动感，不只是 z 鼓动）
float yOffset(vec2 uv, float t) {
  float whip = pow(uv.x, 1.5);
  float fixed = smoothstep(0.0, 0.05, uv.x);
  return sin(uv.x * 4.0 - t * 1.8 + uv.y * 1.5) * 0.08 * whip * fixed * uAmp;
}

void main() {
  vUv = uv;
  vec3 pos = position;
  // z 方向位移（主要鼓动方向）
  float w = waveOffset(uv, uTime);
  pos.z += w;
  // y 方向轻微位移（上下飘动）
  pos.y += yOffset(uv, uTime);
  vWave = w;
  // 估算法线（用偏导数）
  float eps = 0.02;
  float wX = waveOffset(uv + vec2(eps, 0.0), uTime) - w;
  float wY = waveOffset(uv + vec2(0.0, eps), uTime) - w;
  vNormal = normalize(vec3(-wX / eps, -wY / eps, 1.0));
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}
`;

const flagFS = `
uniform vec3 uColorRed;
uniform float uGlow;
varying vec2 vUv;
varying float vWave;
varying vec3 vNormal;

void main() {
  // 法线光照（简单兰伯特，光从右上前方来）
  float light = max(0.35, dot(vNormal, normalize(vec3(0.4, 0.5, 1.0))));
  // 波浪凸起亮、凹陷暗（双面一致）
  float shade = 0.65 + 0.35 * smoothstep(-0.4, 0.4, vWave);
  vec3 col = uColorRed * shade * light * uGlow;
  // 旗面边缘高光（波浪大时）
  col += uColorRed * abs(vWave) * 0.15 * uGlow;
  gl_FragColor = vec4(col, 1.0);
}
`;

/* ───────── 广场地面 shader（纯网格地板，无波纹） ───────── */
const plazaVS = `
varying vec3 vWorldPos;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;
const plazaFS = `
uniform vec3 uFloorColor;
varying vec3 vWorldPos;
void main() {
  vec2 g = abs(fract(vWorldPos.xz * 0.5) - 0.5);
  float grid = smoothstep(0.46, 0.5, max(g.x, g.y));
  vec3 col = uFloorColor * (0.12 + grid * 0.08);
  gl_FragColor = vec4(col, 1.0);
}
`;

/* ───────── 旗杆不锈钢 shader（哑光金属，无发光、无摇晃） ───────── */
const poleVS = `
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec2 vUv;
void main() {
  vNormal = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewDir = normalize(-mv.xyz);
  vUv = uv;
  gl_Position = projectionMatrix * mv;
}
`;
const poleFS = `
uniform vec3 uColor;
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec2 vUv;
void main() {
  // 银灰不锈钢：菲涅尔边缘高光（亮度控制在 1.0 以内，避免触发 bloom 泛光）
  float fres = 1.0 - abs(dot(vNormal, vViewDir));
  fres = pow(fres, 3.0);
  // 沿圆柱周向的反光带
  float band = abs(fract(vUv.x * 6.0) - 0.5);
  float bandLight = smoothstep(0.35, 0.0, band);
  // 沿杆身纵向的细高光线
  float stripe = smoothstep(0.48, 0.5, abs(fract(vUv.y * 20.0) - 0.5)) * 0.1;
  // 总亮度不超过 0.85，不触发 bloom
  vec3 col = uColor * (0.45 + stripe + fres * 0.2 + bandLight * 0.15);
  gl_FragColor = vec4(col, 1.0);
}
`;

/* ───────── 升旗台 shader（同不锈钢风格，台阶纹理） ───────── */
const podiumVS = `
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec2 vUv;
void main() {
  vNormal = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewDir = normalize(-mv.xyz);
  vUv = uv;
  gl_Position = projectionMatrix * mv;
}
`;
const podiumFS = `
uniform vec3 uColor;
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec2 vUv;
void main() {
  float fres = 1.0 - abs(dot(vNormal, vViewDir));
  // 台阶水平条纹
  float stripe = step(0.5, fract(vUv.y * 8.0));
  vec3 col = uColor * (0.5 + fres * 0.3);
  col *= 0.7 + stripe * 0.3;
  gl_FragColor = vec4(col, 1.0);
}
`;

export function initVizFlag(): void {
  disposeVizFlag();
  group = new THREE.Group();
  const theme = currentTheme();
  const qa = currentVizQualityAdapt();

  // 保存相机状态，调整到适合观看升旗的角度（拉远 + 抬高仰角，确保旗面在视野内）
  savedCam = { distance: camState.distance, azimuth: camState.azimuth, elevation: camState.elevation, autoSpin: camState.autoSpin };
  camState.distance = 60;
  camState.elevation = 0.35;
  camState.autoSpin = 0;

  // 启用阴影渲染
  savedShadowEnabled = renderer.shadowMap.enabled;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  // 太阳光（方向光），产生旗杆和红旗的阴影
  sunLight = new THREE.DirectionalLight(0xffffff, 1.2);
  sunLight.position.set(15, 30, 12);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.camera.near = 1;
  sunLight.shadow.camera.far = 80;
  sunLight.shadow.camera.left = -25;
  sunLight.shadow.camera.right = 25;
  sunLight.shadow.camera.top = 35;
  sunLight.shadow.camera.bottom = -5;
  sunLight.shadow.bias = -0.0005;
  group.add(sunLight);
  group.add(sunLight.target);

  // 1. 广场地面（大平面，看不到边缘，纯网格无波纹）
  plazaMat = new THREE.ShaderMaterial({
    uniforms: {
      uFloorColor: { value: theme.uBaseColor2.clone().multiplyScalar(2.0) },
    },
    vertexShader: plazaVS,
    fragmentShader: plazaFS,
  });
  const plaza = new THREE.Mesh(
    new THREE.PlaneGeometry(200, 200, 1, 1),
    plazaMat
  );
  plaza.rotation.x = -Math.PI / 2;
  plaza.position.y = 0;
  group.add(plaza);

  // 阴影接收平面（透明 ShadowMaterial，只显示阴影，叠在广场上方一点点）
  const shadowPlane = new THREE.Mesh(
    new THREE.PlaneGeometry(200, 200),
    new THREE.ShadowMaterial({ opacity: 0.45 })
  );
  shadowPlane.rotation.x = -Math.PI / 2;
  shadowPlane.position.y = 0.02;
  shadowPlane.receiveShadow = true;
  group.add(shadowPlane);

  // 2. 升旗台（三层圆柱台阶，不锈钢质感）
  podiumMat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0.72, 0.74, 0.76) }, // 银灰不锈钢
    },
    vertexShader: podiumVS,
    fragmentShader: podiumFS,
  });
  const podiumLayers = [
    { r: 4.5, h: 0.6 },
    { r: 3.5, h: 1.0 },
    { r: 2.5, h: 1.4 },
  ];
  for (const layer of podiumLayers) {
    const podium = new THREE.Mesh(
      new THREE.CylinderGeometry(layer.r, layer.r, layer.h, 32),
      podiumMat
    );
    podium.position.y = layer.h / 2;
    podium.castShadow = true;
    podium.receiveShadow = true;
    group.add(podium);
  }

  // 3. 旗杆（银灰不锈钢，强高光反光，不发光不自发光）
  poleMat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0.6, 0.62, 0.65) }, // 银灰不锈钢
    },
    vertexShader: poleVS,
    fragmentShader: poleFS,
  });
  const POLE_HEIGHT = 24.5; // 原28，缩短1/8
  const pole = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.22, POLE_HEIGHT, 32),
    poleMat
  );
  pole.position.y = 1.4 + POLE_HEIGHT / 2;
  pole.castShadow = true;
  group.add(pole);
  // 旗杆顶部不锈钢球
  const ball = new THREE.Mesh(
    new THREE.SphereGeometry(0.4, 32, 24),
    poleMat
  );
  ball.position.y = 1.4 + POLE_HEIGHT + 0.3;
  ball.castShadow = true;
  group.add(ball);

  // 4. 红旗（纯红 MeshStandardMaterial，简单可靠）
  const flagW = 9 * VIZ_FLAG_PARAMS.flagSize;
  const flagH = 6 * VIZ_FLAG_PARAMS.flagSize;
  const flagSegX = Math.max(40, Math.floor(60 * qa.segmentsMul));
  const flagSegY = Math.max(24, Math.floor(40 * qa.segmentsMul));
  const flagGeo = new THREE.PlaneGeometry(flagW, flagH, flagSegX, flagSegY);
  // 旗面左边缘贴着旗杆（uv.x=0 在旗杆侧）
  flagGeo.translate(flagW / 2, 0, 0);
  // 保存原始顶点位置用于飘动计算
  flagBasePositions = (flagGeo.attributes.position.array as Float32Array).slice();
  // 红色材质（MeshBasicMaterial 不受光照影响，保证可见）
  flagMat = new THREE.MeshBasicMaterial({
    color: 0xd20808,
    side: THREE.DoubleSide,
  }) as unknown as THREE.ShaderMaterial;
  flagMesh = new THREE.Mesh(flagGeo, flagMat);
  flagMesh.castShadow = true; // 红旗产生阴影
  // 旗面顶部对齐旗杆顶部下方一点
  flagMesh.position.set(0, 1.4 + POLE_HEIGHT - flagH / 2 - 0.3, 0);
  group.add(flagMesh);

  // 5. 远景装饰光点（氛围）
  const ambCount = Math.max(50, Math.floor(200 * qa.particlesMul));
  const ambPos = new Float32Array(ambCount * 3);
  for (let i = 0; i < ambCount; i++) {
    const a = Math.random() * Math.PI * 2;
    const r = 15 + Math.random() * 25;
    ambPos[i * 3] = Math.cos(a) * r;
    ambPos[i * 3 + 1] = 0.5 + Math.random() * 8;
    ambPos[i * 3 + 2] = Math.sin(a) * r;
  }
  const ambGeo = new THREE.BufferGeometry();
  ambGeo.setAttribute('position', new THREE.BufferAttribute(ambPos, 3));
  const ambMat = new THREE.PointsMaterial({
    color: 0xffd066,
    size: 0.15,
    transparent: true,
    opacity: 0.6,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const ambPoints = new THREE.Points(ambGeo, ambMat);
  ambPoints.frustumCulled = false;
  group.add(ambPoints);

  group.position.set(0, 0, 0);
  scene.add(group);
}

export function updateVizFlag(
  now: number,
  _dt: number,
  data: { subBass: number; bass: number; mid: number; highMid: number; brilliance: number }
): void {
  if (!group || !flagMesh) return;
  const t = now * 0.001 * VIZ_FLAG_PARAMS.spin;
  const bass = data.subBass + data.bass;
  const mid = data.mid + data.highMid;
  const treble = data.brilliance;
  const overall = (bass + mid + treble) / 3;

  // 直接修改旗面顶点做飘动（简单可靠，不依赖 shader）
  const geo = flagMesh.geometry;
  const pos = geo.attributes.position.array as Float32Array;
  if (flagBasePositions) {
    for (let i = 0; i < pos.length; i += 3) {
      const baseX = flagBasePositions[i];
      const baseY = flagBasePositions[i + 1];
      // uv.x 在 flagBasePositions 里反映为 baseX（已 translate，左边缘=0）
      const u = baseX / (9 * VIZ_FLAG_PARAMS.flagSize); // 0~1，0=旗杆侧
      const whip = Math.pow(u, 1.5);                    // 鞭子效应
      const fixed = Math.min(1, u / 0.05);              // 旗杆侧固定
      // 多频波浪叠加
      const mainWave = Math.sin(u * 3.5 - t * 2.2) * (0.5 + bass * 0.9);
      const gust = Math.sin(u * 7.0 - t * 3.8 + baseY * 0.4) * (0.25 + mid * 0.4);
      const turb = Math.sin(u * 18.0 - t * 9.0) * (0.08 + treble * 0.18) * whip;
      const baseWave = Math.sin(u * 2.5 - t * 1.2) * 0.12 * (0.4 + overall * 0.6);
      const w = (mainWave + gust + turb + baseWave) * whip * fixed * VIZ_FLAG_PARAMS.waveAmp;
      pos[i + 2] = w;                                   // z 方向位移
      pos[i + 1] = flagBasePositions[i + 1] + Math.sin(u * 4.0 - t * 1.8) * 0.08 * whip * fixed * VIZ_FLAG_PARAMS.waveAmp;
    }
    geo.attributes.position.needsUpdate = true;
    geo.computeVertexNormals();
  }
}

export function setFlagParam(key: keyof FlagParams, value: number): void {
  VIZ_FLAG_PARAMS[key] = value;
  // glow 参数对 MeshStandardMaterial 无效，保留接口兼容
  // waveAmp / spin 在 update 里读取
  // flagSize 改尺寸需重建
}

export function applyThemeToVizFlag(): void {
  const theme = currentTheme();
  // 广场地面跟随主题暗色调（同舞台灯光秀）
  if (plazaMat) {
    plazaMat.uniforms.uFloorColor.value.copy(theme.uBaseColor2).multiplyScalar(2.0);
  }
  // 升旗台 / 旗杆：不锈钢灰色，不跟随主题
  // 红旗：保持红色，不跟随主题
}

export function disposeVizFlag(): void {
  if (group) {
    scene.remove(group);
    group.traverse(obj => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
      if (obj instanceof THREE.Points) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
    });
    group = null;
    flagMat = null;
    flagMesh = null;
    plazaMat = null;
    poleMat = null;
    podiumMat = null;
    sunLight = null;
  }
  // 恢复阴影设置
  renderer.shadowMap.enabled = savedShadowEnabled;
  // 恢复相机状态
  if (savedCam) {
    camState.distance = savedCam.distance;
    camState.azimuth = savedCam.azimuth;
    camState.elevation = savedCam.elevation;
    camState.autoSpin = savedCam.autoSpin;
    savedCam = null;
  }
}

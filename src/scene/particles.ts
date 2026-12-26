/**
 * particles.ts — 流星 + 火花粒子系统
 *
 * - 流星：从高空随机落向地形某点，落地触发涟漪 + 火花爆裂
 * - 火花：放射状粒子，用于流星落地 / 原子吐息消散
 * 全部用对象池 + Mesh 复用，避免频繁 GC。
 *
 * 适配新 shader 驱动 terrain：不再读取 currentHeights/colX/rowZ，
 * 流星落点直接在地面平面上随机选位置。
 */
import * as THREE from 'three';
import { currentTheme } from './themes.js';
import { scene } from './sceneSetup.js';
import { addRipple, GRID_SIZE, SPACING, getRippleCountMul } from './terrain.js';
import { getRippleMask } from '../main.js';

interface Meteor {
  x: number;
  z: number;
  y: number;
  vy: number;
  mesh: THREE.Mesh;
}

const meteorGeo = new THREE.SphereGeometry(0.13, 8, 8);
const meteors: Meteor[] = [];

/** 舞台等模式会关掉流星/火花，避免地面出现散落的暗色碎点（看起来像黑圈） */
let particlesEnabled = true;
export function setParticlesEnabled(v: boolean): void { particlesEnabled = v; }

export function spawnMeteor(): void {
  if (!particlesEnabled) return;
  const half = (GRID_SIZE * SPACING) / 2;
  const x = (Math.random() - 0.5) * GRID_SIZE * SPACING * 0.85;
  const z = (Math.random() - 0.5) * GRID_SIZE * SPACING * 0.85;
  const mat = new THREE.MeshBasicMaterial({
    color: currentTheme().uCoolEdge,
    transparent: true,
  });
  const mesh = new THREE.Mesh(meteorGeo, mat);
  scene.add(mesh);
  meteors.push({ x, z, y: 16 + Math.random() * 4, vy: -(0.34 + Math.random() * 0.12), mesh });
  void half;
}

interface Spark {
  mesh: THREE.Mesh;
  vx: number;
  vz: number;
  vy: number;
  life: number;
  maxLife: number;
}

const sparkGeo = new THREE.IcosahedronGeometry(0.07, 0);
const sparks: Spark[] = [];

export function spawnBurst(x: number, y: number, z: number, color: number): void {
  if (!particlesEnabled) return;
  for (let i = 0; i < 14; i++) {
    const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 1 });
    const mesh = new THREE.Mesh(sparkGeo, mat);
    mesh.position.set(x, y, z);
    scene.add(mesh);
    const ang = Math.random() * Math.PI * 2;
    const speed = 0.05 + Math.random() * 0.09;
    sparks.push({
      mesh,
      vx: Math.cos(ang) * speed,
      vz: Math.sin(ang) * speed,
      vy: 0.08 + Math.random() * 0.08,
      life: 0,
      maxLife: 500 + Math.random() * 300,
    });
  }
}

export function updateMeteors(dtk: number): void {
  for (let i = meteors.length - 1; i >= 0; i--) {
    const m = meteors[i];
    m.y += m.vy * dtk;
    m.mesh.position.set(m.x, m.y, m.z);
    if (m.y <= 0.3) {
      spawnBurst(m.x, 0.3, m.z, currentTheme().uCoolEdge.getHex());
      // 光波种类掩码 bit2 = 流星落地涟漪
      if ((getRippleMask() & 4) && getRippleCountMul() > 0) addRipple(m.x, m.z, 1.5);
      scene.remove(m.mesh);
      (m.mesh.material as THREE.MeshBasicMaterial).dispose();
      meteors.splice(i, 1);
    }
  }
}

export function updateSparks(dt: number, dtk: number): void {
  for (let i = sparks.length - 1; i >= 0; i--) {
    const s = sparks[i];
    s.life += dt;
    s.vy -= 0.0029 * dtk;
    s.mesh.position.x += s.vx * dtk;
    s.mesh.position.y += s.vy * dtk;
    s.mesh.position.z += s.vz * dtk;
    const lr = s.life / s.maxLife;
    (s.mesh.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 1 - lr);
    const sc = Math.max(0.001, 1 - lr * 0.6);
    s.mesh.scale.set(sc, sc, sc);
    if (s.life >= s.maxLife) {
      scene.remove(s.mesh);
      (s.mesh.material as THREE.MeshBasicMaterial).dispose();
      sparks.splice(i, 1);
    }
  }
}

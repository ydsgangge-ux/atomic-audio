// scripts/dev-electron.mjs
// 同时启动 Vite dev server 和 Electron 主进程
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const electronPath = require('electron');

let viteProc = null;
let electronProc = null;

function killAll() {
  if (viteProc) viteProc.kill();
  if (electronProc) electronProc.kill();
  process.exit(0);
}

process.on('SIGINT', killAll);
process.on('SIGTERM', killAll);

// 1. 启动 Vite dev server
viteProc = spawn('npm.cmd', ['run', 'dev'], {
  stdio: 'inherit',
  shell: true,
});

// 等 Vite 起来后再启动 Electron
setTimeout(() => {
  electronProc = spawn(electronPath, ['.'], {
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, NODE_ENV: 'development' },
  });

  electronProc.on('close', killAll);
}, 3000);

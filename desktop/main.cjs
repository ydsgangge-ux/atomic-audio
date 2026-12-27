/**
 * Electron 主进程
 *
 * 职责：
 * 1. 创建窗口（普通模式 1280×800 / 壁纸模式全屏无边框）
 * 2. 注册 setDisplayMediaRequestHandler，抓取 Windows 喇叭输出 loopback 音频
 * 3. 壁纸模式：通过 PowerShell + user32.dll 把窗口嵌入 WorkerW 桌面壁纸层
 * 4. 系统托盘：右键菜单切换主题 / 触发原子吐息 / 切换模式 / 退出
 * 5. dev 模式加载 Vite dev server，prod 模式加载打包后的 dist/index.html
 */
const { app, BrowserWindow, session, Tray, Menu, nativeImage, screen, ipcMain, desktopCapturer } = require('electron');
const path = require('node:path');
const { embedIntoWallpaper, makeTrayIconPng } = require('./wallpaper.cjs');

const isDev = !app.isPackaged;
const isWallpaperMode = process.argv.includes('--wallpaper');
let mainWindow = null;
let tray = null;
/** 运行时是否已嵌入壁纸层（右键"应用为动态壁纸"触发） */
let runtimeWallpaper = false;

/* ---------- 主题列表（与 themes.ts 同步） ---------- */
const THEMES = [
  { id: 'neon', name: '霓虹紫' },
  { id: 'nocturnal', name: '深夜' },
  { id: 'echo', name: '音域回响' },
  { id: 'ember', name: '余烬' },
  { id: 'arctic', name: '极地' },
  { id: 'verdant', name: '青翠' },
];

function createWindow() {
  const display = screen.getPrimaryDisplay();
  const { width, height } = display.size;

  mainWindow = new BrowserWindow({
    width: isWallpaperMode ? width : 1280,
    height: isWallpaperMode ? height : 800,
    x: isWallpaperMode ? 0 : undefined,
    y: isWallpaperMode ? 0 : undefined,
    frame: isWallpaperMode ? false : undefined,
    resizable: !isWallpaperMode,
    skipTaskbar: isWallpaperMode,
    show: !isWallpaperMode,
    backgroundColor: '#07121d',
    title: 'Atomic Audio',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const distIndex = path.join(__dirname, '..', 'dist', 'index.html');
  if (isDev) {
    // dev：先连 Vite dev server；连不上（例如直接双击 bat 启动、没开 dev server）
    // 就自动回退到构建好的 dist，避免出现只有背景色的空窗口
    mainWindow.loadURL('http://localhost:5173').then(() => {
      if (!isWallpaperMode) {
        mainWindow.webContents.openDevTools({ mode: 'detach' });
      }
    }).catch(() => {
      console.warn('[dev] 未检测到 Vite dev server，回退加载 dist/index.html');
      mainWindow.loadFile(distIndex).catch((err) => {
        console.error('[load] dist 加载失败，请先运行 npm run build：', err.message);
      });
    });
  } else {
    mainWindow.loadFile(distIndex);
  }

  // 壁纸模式：加载完成后嵌入 WorkerW
  if (isWallpaperMode) {
    mainWindow.once('ready-to-show', async () => {
      try {
        const hwnd = mainWindow.getNativeWindowHandle();
        await embedIntoWallpaper(hwnd);
        mainWindow.show();
        // 四周外扩：Chromium 的客户区比原生窗口小一截（无边框转换后的内缩），
        // 只外扩 2px 盖不住，这里直接放大 60px，多出的部分会被桌面父窗口裁掉
        mainWindow.setBounds({ x: -40, y: -40, width: width + 80, height: height + 80 });
        console.log('[wallpaper] embedded OK');
      } catch (err) {
        console.error('[wallpaper] embed failed, fallback to fullscreen:', err.message);
        // 降级：普通全屏置底
        mainWindow.setAlwaysOnTop(false);
        mainWindow.show();
        mainWindow.setBounds({ x: 0, y: 0, width, height });
      }
    });
  }

  // 屏幕分辨率变化时重新调整大小（壁纸模式）
  if (isWallpaperMode) {
    screen.on('display-metrics-changed', () => {
      if (!mainWindow) return;
      const { width: w, height: h } = screen.getPrimaryDisplay().size;
      mainWindow.setBounds({ x: -40, y: -40, width: w + 80, height: h + 80 });
    });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/* ---------- 运行时壁纸嵌入（右键"应用为动态壁纸"触发） ---------- */

/**
 * 把当前窗口嵌入桌面壁纸层（运行时切换，不重启进程）。
 * 隐藏边框/任务栏，铺满屏幕，嵌入 WorkerW。
 * 嵌入后窗口关闭 = app 退出（用户要求"关窗口也就关闭"）。
 */
async function applyRuntimeWallpaper() {
  if (!mainWindow || runtimeWallpaper) return { ok: true, already: true };
  try {
    const display = screen.getPrimaryDisplay();
    const { width, height } = display.size;
    // 去掉窗口边框，铺满屏幕，隐藏任务栏图标
    mainWindow.setFullScreen(false);
    mainWindow.setSimpleFullScreen(false);
    try { mainWindow.setHasShadow(false); } catch (_) {}
    mainWindow.setBounds({ x: 0, y: 0, width, height });
    mainWindow.setSkipTaskbar(true);
    mainWindow.setAlwaysOnTop(false);
    // 嵌入 WorkerW
    const hwnd = mainWindow.getNativeWindowHandle();
    await embedIntoWallpaper(hwnd);
    // 嵌入后用 DIP 再铺一次（外扩 60px，盖住 Chromium 客户区内缩，多出部分被父窗口裁掉）
    mainWindow.setBounds({ x: -40, y: -40, width: width + 80, height: height + 80 });
    runtimeWallpaper = true;
    // 通知渲染进程隐藏 UI（dock/swatches/tune-panel）
    mainWindow.webContents.send('wallpaper-active');
    // 重建托盘菜单（加"退出动态壁纸"）
    if (tray) rebuildTrayMenu();
    console.log('[wallpaper] runtime embed OK');
    return { ok: true };
  } catch (err) {
    console.error('[wallpaper] runtime embed failed:', err.message);
    // 降级：置底全屏（至少能当壁纸用）
    try {
      mainWindow.setSkipTaskbar(true);
      mainWindow.setAlwaysOnTop(false);
      const { width: w, height: h } = screen.getPrimaryDisplay().size;
      mainWindow.setBounds({ x: 0, y: 0, width: w, height: h });
      runtimeWallpaper = true;
      mainWindow.webContents.send('wallpaper-active');
      if (tray) rebuildTrayMenu();
      return { ok: true, degraded: true, error: err.message };
    } catch (e) {
      return { ok: false, error: err.message };
    }
  }
}

/** 退出动态壁纸 = 关闭 app */
function exitRuntimeWallpaper() {
  app.quit();
}

/* ---------- 系统托盘 ---------- */
function createTray() {
  try {
    // 32x32 高分辨率图标，在任务栏和通知区域都清晰
    const iconPng = makeTrayIconPng(32);
    const icon = nativeImage.createFromBuffer(iconPng, { scaleFactor: 1.0 });
    tray = new Tray(icon);
    tray.setToolTip('Atomic Audio — 原子音频（右键菜单 / 双击切模式）');
    console.log('[tray] created, isWallpaperMode=' + isWallpaperMode);

  rebuildTrayMenu();

  // 双击托盘 = 切换模式（仅非运行时壁纸模式）
  tray.on('double-click', () => {
    if (runtimeWallpaper) { app.quit(); return; }
    const args = isWallpaperMode ? ['.'] : ['.', '--wallpaper'];
    app.relaunch({ args });
    app.quit();
  });
  // 左键单击也弹出菜单（有些用户习惯左键）
  tray.on('click', () => {
    tray.popUpContextMenu();
  });
  } catch (err) {
    console.error('[tray] failed:', err.message);
  }
}

/** 重建托盘右键菜单（运行时壁纸状态变化后调用） */
function rebuildTrayMenu() {
  if (!tray) return;
  const items = [
    { label: 'Atomic Audio', enabled: false },
    { type: 'separator' },
    {
      label: '主题',
      submenu: THEMES.map((t) => ({
        label: t.name,
        click: () => sendToRenderer('set-theme', t.id),
      })),
    },
    { label: '触发原子吐息', click: () => sendToRenderer('trigger-breath') },
    { type: 'separator' },
  ];

  if (runtimeWallpaper) {
    // 运行时壁纸模式：提供退出
    items.push({ label: '退出动态壁纸', click: () => exitRuntimeWallpaper() });
  } else {
    items.push({
      label: isWallpaperMode ? '切换到窗口模式' : '切换到壁纸模式',
      click: () => {
        const args = isWallpaperMode ? ['.'] : ['.', '--wallpaper'];
        app.relaunch({ args });
        app.quit();
      },
    });
  }
  items.push({ label: '退出', click: () => app.quit() });

  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function sendToRenderer(channel, ...args) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args);
  }
}

/* ---------- 系统音频 loopback：Windows 喇叭输出直采 ---------- */
app.whenReady().then(() => {
  console.log('[app] ready, isWallpaperMode=' + isWallpaperMode);

  // desktopCapturer IPC handler（渲染进程通过 preload 调用）
  ipcMain.handle('desktop-capturer-get-sources', async (_event, opts) => {
    try {
      const sources = await desktopCapturer.getSources(opts);
      console.log('[audio] desktopCapturer sources count=' + sources.length);
      // 返回精简数据（含 id 和 name，screen 源用于 loopback）
      return sources.map((s) => ({ id: s.id, name: s.name, display_id: s.display_id }));
    } catch (err) {
      console.error('[audio] desktopCapturer error:', err.message);
      return [];
    }
  });

  // setDisplayMediaRequestHandler：渲染进程调 getDisplayMedia 时触发
  // 官方写法：callback({ video: source, audio: 'loopback' })
  // 渲染进程会立即停掉视频轨道，只用音频。
  session.defaultSession.setDisplayMediaRequestHandler(
    async (_request, callback) => {
      console.log('[audio] handler triggered');
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'] });
        console.log('[audio] got screen sources=' + sources.length);
        callback({
          video: sources[0],
          audio: 'loopback',
        });
      } catch (err) {
        console.error('[audio] handler error:', err.message);
        callback({ audio: 'loopback' });
      }
    },
    { useSystemPicker: false },
  );

  // 渲染进程（preload）启动时同步查询是否壁纸模式：preload 的 process.argv 拿不到自定义参数
  ipcMain.on('get-wallpaper-mode', (event) => {
    event.returnValue = isWallpaperMode || runtimeWallpaper;
  });

  // 运行时壁纸嵌入（右键"应用为动态壁纸"触发）
  ipcMain.handle('apply-wallpaper', async () => {
    return await applyRuntimeWallpaper();
  });
  // 退出动态壁纸
  ipcMain.handle('exit-wallpaper', () => {
    exitRuntimeWallpaper();
    return { ok: true };
  });

  createWindow();
  createTray();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// 阻止托盘模式下完全退出（保留托盘）
app.on('before-quit', () => {
  if (tray) tray.destroy();
});

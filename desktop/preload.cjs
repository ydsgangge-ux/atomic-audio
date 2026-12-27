/**
 * Electron preload 脚本
 *
 * 暴露能力：
 * 1. isElectron：标识当前运行在 Electron 环境
 * 2. isWallpaperMode：是否为壁纸模式（UI 据此隐藏控制面板）
 * 3. onSetTheme(cb)：监听托盘菜单主题切换
 * 4. onTriggerBreath(cb)：监听托盘菜单原子吐息触发
 *
 * 系统音频采集通过标准 getDisplayMedia API 完成，
 * 主进程已注册 setDisplayMediaRequestHandler 返回 loopback 音频源。
 */
const { contextBridge, ipcRenderer } = require('electron');

// 注意：preload 里的 process.argv 拿不到应用自定义参数（--wallpaper），
// 必须向主进程同步询问一次，否则壁纸模式下 UI 不会隐藏。
const isWallpaperMode = process.argv.includes('--wallpaper')
  || ipcRenderer.sendSync('get-wallpaper-mode') === true;

contextBridge.exposeInMainWorld('atomicDesktop', {
  /** 当前是否运行在 Electron 环境里 */
  isElectron: true,
  /** 是否为壁纸模式（窗口已嵌入桌面壁纸层） */
  isWallpaperMode,
  /** 监听托盘菜单的主题切换命令 */
  onSetTheme: (cb) => {
    ipcRenderer.on('set-theme', (_event, id) => cb(id));
  },
  /** 监听托盘菜单的原子吐息触发命令 */
  onTriggerBreath: (cb) => {
    ipcRenderer.on('trigger-breath', () => cb());
  },
  /** 应用为动态壁纸（当前窗口嵌入桌面壁纸层），返回是否成功 */
  applyWallpaper: () => ipcRenderer.invoke('apply-wallpaper'),
  /** 退出动态壁纸（关闭 app） */
  exitWallpaper: () => ipcRenderer.invoke('exit-wallpaper'),
  /** 监听壁纸激活（主进程嵌入成功后通知渲染进程隐藏 UI） */
  onWallpaperActive: (cb) => {
    ipcRenderer.on('wallpaper-active', () => cb());
  },
});

// desktopCapturer 必须通过 IPC 调用主进程（它只能在主进程用）
contextBridge.exposeInMainWorld('electronAPI', {
  desktopCapturer: {
    getSources: (opts) => ipcRenderer.invoke('desktop-capturer-get-sources', opts),
  },
});

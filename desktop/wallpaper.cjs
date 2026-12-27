/**
 * wallpaper.cjs — Windows 动态壁纸嵌入工具
 *
 * 原理：把 Electron 窗口嵌到 Windows 桌面的 WorkerW 层后面，
 * 这样窗口显示在桌面图标下方，实现动态壁纸效果。
 *
 * 流程：
 * 1. 找到 Progman（桌面背景窗口）
 * 2. 向 Progman 发送消息 0x052C，让它创建一个 WorkerW 兄弟窗口
 * 3. 找到 SHELLDLL_DefView 后面的 WorkerW
 * 4. SetParent 把目标窗口嵌到 WorkerW 下
 *
 * 通过 PowerShell + Add-Type 调用 user32.dll，不需要额外 native 依赖。
 */
const { execFile } = require('node:child_process');
const zlib = require('node:zlib');

/* ---------- 嵌入壁纸层 ---------- */

const EMBED_PS = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class Win32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern IntPtr FindWindowW(string className, string windowName);
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern IntPtr FindWindowExW(IntPtr parent, IntPtr childAfter, string className, string windowName);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern IntPtr SendMessageTimeoutW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern IntPtr SetParent(IntPtr child, IntPtr parent);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern IntPtr GetParent(IntPtr child);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern int GetWindowLongW(IntPtr h, int index);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern int SetWindowLongW(IntPtr h, int index, int value);
  [DllImport("user32.dll")]
  public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern int GetClassNameW(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  public static string Cls(IntPtr h) {
    var sb = new StringBuilder(256);
    GetClassNameW(h, sb, 256);
    return sb.ToString();
  }
}
"@

# NOTE: in PowerShell 5, passing $null to a .NET string parameter becomes "" (empty),
# which makes FindWindow look for an empty *title*. Must pass [NullString]::Value instead.
$target = [IntPtr][Int64]$env:TARGET_HWND
$progman = [Win32]::FindWindowW("Progman", [NullString]::Value)
if ($progman -eq [IntPtr]::Zero) { throw "Progman not found" }

# Ask Progman to create/promote the wallpaper WorkerW layer (0x052C).
$res = [IntPtr]::Zero
[Win32]::SendMessageTimeoutW($progman, 0x052C, [IntPtr]::Zero, [IntPtr]::Zero, 0, 1000, [ref]$res) | Out-Null
Start-Sleep -Milliseconds 350

$worker = [IntPtr]::Zero

# Win11: WorkerW can be a direct child of Progman.
$worker = [Win32]::FindWindowExW($progman, [IntPtr]::Zero, "WorkerW", [NullString]::Value)

# Classic: WorkerW is the top-level window right after the one hosting SHELLDLL_DefView.
if ($worker -eq [IntPtr]::Zero) {
  $script:found = [IntPtr]::Zero
  $cb = [Win32+EnumWindowsProc]{
    param($h, $l)
    $def = [Win32]::FindWindowExW($h, [IntPtr]::Zero, "SHELLDLL_DefView", [NullString]::Value)
    if ($def -ne [IntPtr]::Zero) {
      $w = [Win32]::FindWindowExW([IntPtr]::Zero, $h, "WorkerW", [NullString]::Value)
      if ($w -ne [IntPtr]::Zero) { $script:found = $w; return $false }
    }
    return $true
  }
  [Win32]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
  $worker = $script:found
}

# Last resort: paint directly inside Progman.
if ($worker -eq [IntPtr]::Zero) { $worker = $progman }

# A top-level popup window cannot become a child directly (SetParent silently fails).
# Strip POPUP/CAPTION/THICKFRAME/SYSMENU and add WS_CHILD first.
$style = [Win32]::GetWindowLongW($target, -16)
$dropMask = 0x80000000 -bor 0x00C00000 -bor 0x00040000 -bor 0x00080000 -bor 0x00010000 -bor 0x00020000
$newStyle = ($style -band (-bnot $dropMask)) -bor 0x40000000 -bor 0x10000000
[Win32]::SetWindowLongW($target, -16, $newStyle) | Out-Null

[Win32]::SetParent($target, $worker) | Out-Null
# SetParent returns the *previous* parent (0 for a top-level window), so verify via GetParent.
$now = [Win32]::GetParent($target)
if ($now -ne $worker) {
  throw ("SetParent failed: target parent=" + $now + " expected=" + $worker)
}
# SWP_NOSIZE|SWP_NOMOVE|SWP_NOACTIVATE|SWP_FRAMECHANGED|SWP_SHOWWINDOW
# 注意：这里不要改窗口尺寸。原生改尺寸会让 Chromium 的渲染视口和真实窗口不同步，
# 画面会缩在中间、四周露出旧壁纸。尺寸统一交给主进程用 setBounds（DIP）设置。
[Win32]::SetWindowPos($target, [IntPtr]::Zero, 0, 0, 0, 0, 0x0003 -bor 0x0010 -bor 0x0020 -bor 0x0040) | Out-Null
Write-Output "OK"
`;

/**
 * 把指定窗口句柄嵌入到 Windows 桌面壁纸层（WorkerW）后面。
 * @param {Buffer|bigint|number} hwnd 窗口句柄
 * @returns {Promise<void>}
 */
function embedIntoWallpaper(hwnd) {
  return new Promise((resolve, reject) => {
    let hwndStr;
    if (Buffer.isBuffer(hwnd)) {
      // Electron 的 getNativeWindowHandle 返回小端 Buffer
      hwndStr = hwnd.readBigUInt64LE(0).toString();
    } else if (typeof hwnd === 'bigint') {
      hwndStr = hwnd.toString();
    } else {
      hwndStr = String(hwnd);
    }

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', EMBED_PS],
      {
        env: { ...process.env, TARGET_HWND: hwndStr },
        windowsHide: true,
        timeout: 10000,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${err.message}\n${stderr.toString()}`));
        } else if (stdout.toString().trim() === 'OK') {
          resolve();
        } else {
          reject(new Error(`Unexpected output: ${stdout}\n${stderr}`));
        }
      },
    );
  });
}

/* ---------- 托盘图标生成 ---------- */

// CRC32 实现（PNG 需要）
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * 生成一个 size×size 的青色圆点 PNG（用于托盘图标）。
 * @param {number} size 图标尺寸（默认 16）
 * @returns {Buffer} PNG buffer
 */
function makeTrayIconPng(size = 16) {
  // RGBA 像素数据，每行前加 1 字节 filter（0=none）
  const rowSize = size * 4 + 1;
  const raw = Buffer.alloc(rowSize * size);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const outerR = size / 2 - 0.5;
  const innerR = outerR * 0.55;

  for (let y = 0; y < size; y++) {
    raw[y * rowSize] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const off = y * rowSize + 1 + x * 4;
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      let r, g, b, a;
      if (dist > outerR) {
        r = g = b = a = 0;
      } else if (dist < innerR) {
        // 中心高亮白
        r = 220; g = 255; b = 255; a = 255;
      } else {
        // 外圈青
        const t = (dist - innerR) / (outerR - innerR);
        r = Math.round(80 * (1 - t) + 40 * t);
        g = Math.round(220 * (1 - t) + 180 * t);
        b = 255;
        a = 255;
      }
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = a;
    }
  }

  const compressed = zlib.deflateSync(raw);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

module.exports = { embedIntoWallpaper, makeTrayIconPng };

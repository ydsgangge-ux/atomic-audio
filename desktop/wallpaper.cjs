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
using System.Runtime.InteropServices;
using System.Collections.Generic;
public class Win32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern IntPtr FindWindowW(string className, string windowName);
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern IntPtr FindWindowExW(IntPtr parent, IntPtr childAfter, string className, string windowName);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern IntPtr SendMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern int GetClassNameW(IntPtr hWnd, System.Text.StringBuilder lpClassName, int nMaxCount);
  public static string GetCls(IntPtr h) {
    var sb = new System.Text.StringBuilder(256);
    GetClassNameW(h, sb, 256);
    return sb.ToString();
  }
}
"@
$target = [IntPtr][Int64]"$env:TARGET_HWND"
$progman = [Win32]::FindWindowW("Progman", $null)
if ($progman -eq [IntPtr]::Zero) { throw "Progman not found" }
# 0x052C = 让 Progman 在图标层后插入新的壁纸层 WorkerW
[Win32]::SendMessageW($progman, 0x052C, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
# 先尝试直接从 Progman 找 SHELLDLL_DefView
$defView = [Win32]::FindWindowExW($progman, [IntPtr]::Zero, "SHELLDLL_DefView", $null)
# 某些 Windows 版本 DefView 不在 Progman 下，枚举所有顶层窗口找
if ($defView -eq [IntPtr]::Zero) {
  $found = [IntPtr]::Zero
  $proc = [Win32+EnumWindowsProc]{
    param($h, $l)
    $cls = [Win32]::GetCls($h)
    if ($cls -eq "SHELLDLL_DefView") { $script:found = $h; return $false }
    return $true
  }
  [Win32]::EnumWindows($proc, [IntPtr]::Zero) | Out-Null
  $defView = $found
}
if ($defView -eq [IntPtr]::Zero) { throw "SHELLDLL_DefView not found" }
# 找 DefView 后面的 WorkerW（用 FindWindowEx 枚举兄弟窗口）
$workerW = [Win32]::FindWindowExW([IntPtr]::Zero, $defView, "WorkerW", $null)
# 仍找不到则枚举所有 WorkerW
if ($workerW -eq [IntPtr]::Zero) {
  $candidates = New-Object System.Collections.Generic.List[object]
  $proc2 = [Win32+EnumWindowsProc]{
    param($h, $l)
    $cls = [Win32]::GetCls($h)
    if ($cls -eq "WorkerW") { $script:candidates.Add($h) | Out-Null }
    return $true
  }
  [Win32]::EnumWindows($proc2, [IntPtr]::Zero) | Out-Null
  if ($candidates.Count -gt 0) { $workerW = $candidates[0] }
}
if ($workerW -eq [IntPtr]::Zero) { throw "WorkerW not found" }
$result = [Win32]::SetParent($target, $workerW)
if ($result -eq [IntPtr]::Zero) {
  throw "SetParent failed: " + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
}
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

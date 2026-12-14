const { app, BrowserWindow, Tray, Menu, ipcMain, shell, Notification, nativeImage } = require('electron');
const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

const APP_URL = 'https://studifyca.github.io/Studify/';
const APP_HOST = 'studifyca.github.io';

let win = null, blockerWin = null, tray = null, quitting = false, tracker = null, trayHinted = false;

if (!app.requestSingleInstanceLock()) { app.quit(); }
app.on('second-instance', () => showWin());

/* ---------------- usage storage ---------------- */
const usageFile = () => path.join(app.getPath('userData'), 'usage.json');
let usage = { days: {}, sites: {} };
function loadUsage() {
  try {
    usage = JSON.parse(fs.readFileSync(usageFile(), 'utf8'));
    if (!usage.days) usage.days = {};
    if (!usage.sites) usage.sites = {};
  } catch (e) { usage = { days: {}, sites: {} }; }
}
function saveUsage() {
  try {
    const keys = Object.keys(usage.days).sort();
    while (keys.length > 31) delete usage.days[keys.shift()];
    const skeys = Object.keys(usage.sites).sort();
    while (skeys.length > 31) delete usage.sites[skeys.shift()];
    fs.writeFileSync(usageFile(), JSON.stringify(usage));
  } catch (e) {}
}
function dayKey() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }

/* ---------------- foreground window + browser URL tracker (PowerShell + UIAutomation) ---------------- */
const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class SW {
  [StructLayout(LayoutKind.Sequential)] public struct LII { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LII p);
  public static uint IdleSec() { LII i = new LII(); i.cbSize = (uint)Marshal.SizeOf(i); GetLastInputInfo(ref i); return ((uint)Environment.TickCount - i.dwTime) / 1000; }
}
"@
$browsers = @('chrome','msedge','brave','opera','vivaldi','firefox')
$editCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
function Get-BrowserUrl([IntPtr]$hwnd) {
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($null -eq $root) { return '' }
    $edits = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)
    foreach ($ed in $edits) {
      $nm = $ed.Current.Name
      if ($nm -match 'Address|Search|URL|Location') {
        $vp = $null
        if ($ed.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
          $v = $vp.Current.Value
          if ($v) { return ($v -replace '[\r\n|]', '') }
        }
      }
    }
  } catch {}
  return ''
}
$lastHwnd = [IntPtr]::Zero
$lastUrl = ''
$tick = 0
while ($true) {
  $h = [SW]::GetForegroundWindow()
  $p = [uint32]0
  [void][SW]::GetWindowThreadProcessId($h, [ref]$p)
  $sb = New-Object System.Text.StringBuilder 256
  [void][SW]::GetWindowText($h, $sb, 256)
  $n = ''
  try { $n = (Get-Process -Id $p).ProcessName } catch {}
  $t = $sb.ToString() -replace '[\r\n|]', ' '
  $idle = [SW]::IdleSec()
  $url = ''
  if ($n -and ($browsers -contains $n.ToLower())) {
    if ($h -ne $lastHwnd -or ($tick % 2 -eq 0)) {
      $u = Get-BrowserUrl $h
      if ($u) { $lastUrl = $u } else { $lastUrl = '' }
      $lastHwnd = $h
    }
    $url = $lastUrl
  } else {
    $lastHwnd = $h
    $lastUrl = ''
  }
  $hNum = $h.ToInt64()
  [Console]::Out.WriteLine("$p|$idle|$n|$hNum|$url|$t")
  [Console]::Out.Flush()
  $tick++
  Start-Sleep -Seconds 2
}
`;

function extractHost(rawUrl) {
  if (!rawUrl) return '';
  let u = String(rawUrl).trim();
  if (!/^https?:\/\//i.test(u)) {
    if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(u)) u = 'https://' + u;
    else return '';
  }
  try {
    return new URL(u).hostname.replace(/^www\./i, '').toLowerCase();
  } catch (e) { return ''; }
}

let lastTick = 0, lastSave = 0, buf = '';
function startTracker() {
  if (process.platform !== 'win32' || tracker) return;
  const f = path.join(app.getPath('userData'), 'tracker.ps1');
  try { fs.writeFileSync(f, '\uFEFF' + PS_SCRIPT, 'utf8'); } catch (e) { return; }
  tracker = spawn('powershell.exe', ['-NoProfile', '-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f], { windowsHide: true });
  tracker.stdout.setEncoding('utf8');
  tracker.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); onLine(line); }
  });
  tracker.on('exit', () => { tracker = null; if (!quitting) setTimeout(startTracker, 5000); });
  tracker.on('error', () => { tracker = null; });
}

function onLine(line) {
  const parts = line.split('|');
  if (parts.length < 6) return;
  const pid = Number(parts[0]), idle = Number(parts[1]) || 0, name = (parts[2] || '').trim();
  const hwnd = Number(parts[3]) || 0, rawUrl = (parts[4] || '').trim(), title = parts.slice(5).join('|').trim();
  const now = Date.now();
  const dt = lastTick ? Math.min(5, Math.max(0, (now - lastTick) / 1000)) : 2;
  lastTick = now;
  if (!name) return;
  const low = name.toLowerCase();
  const self = pid === process.pid || low === 'studify ca' || low === 'electron';
  const host = extractHost(rawUrl);
  if (idle < 300) {
    const k = dayKey();
    usage.days[k] = usage.days[k] || {};
    usage.days[k][low] = (usage.days[k][low] || 0) + dt;
    if (host) {
      usage.sites[k] = usage.sites[k] || {};
      usage.sites[k][host] = (usage.sites[k][host] || 0) + dt;
    }
  }
  if (now - lastSave > 30000) { lastSave = now; saveUsage(); }
  if (win && !win.isDestroyed()) {
    const isBlocker = !!(blockerWin && !blockerWin.isDestroyed() && (title.includes('Studify Focus Lock') || blockerWin.isFocused()));
    win.webContents.send('studify:active', {
      proc: low, title: title.slice(0, 140), url: rawUrl.slice(0, 220), host, hwnd, self, isBlocker, idle, dt
    });
  }
}

/* ---------------- full-screen black overlay blocker ---------------- */
let blockerClosing = false;
function blockerHtml(opts) {
  const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const target = esc(opts.site ? `${opts.site} (${opts.app || 'Browser'})` : (opts.app || 'Distracting app'));
  const title = esc(opts.title || '');
  const soundOn = opts.sound !== false;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Studify Focus Lock</title><style>
    *{box-sizing:border-box;user-select:none}
    body{margin:0;height:100vh;background:#020617;color:#f8fafc;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center;text-align:center;padding:32px}
    .box{max-width:560px;background:#0f172a;border:1.5px solid #ef4444;border-radius:24px;padding:36px 32px;box-shadow:0 24px 80px rgba(0,0,0,.75)}
    .ico{font-size:52px;margin-bottom:12px}
    h1{margin:0 0 10px;font-size:30px;font-weight:800;color:#fff}
    .tag{display:inline-block;padding:6px 14px;border-radius:99px;background:rgba(239,68,68,.18);color:#fca5a5;border:1px solid rgba(239,68,68,.45);font-size:14px;font-weight:700;margin-bottom:14px}
    p{margin:0 0 24px;color:#cbd5e1;font-size:15px;line-height:1.55}
    .btn{padding:14px 30px;border:0;border-radius:99px;background:#6366f1;color:#fff;font-size:15px;font-weight:700;cursor:pointer;box-shadow:0 10px 24px rgba(99,102,241,.45)}
    .btn:hover{filter:brightness(1.1)}
  </style></head><body><div class="box">
    <div class="ico">⛔</div>
    <h1>Focus Broken</h1>
    <div class="tag">Blocked: ${target}</div>
    <p>${title ? title + '<br/><br/>' : ''}You switched to another app while your study timer was running. Distracting apps are blocked.<br/>Go back to Studify to resume or end your session.</p>
    <button class="btn" onclick="window.close()">Back to Studify</button>
  </div>
  <script>
    if (${soundOn}) {
      try {
        const ac = new (window.AudioContext || window.webkitAudioContext)();
        const o = ac.createOscillator(), g = ac.createGain();
        o.type = 'sine'; o.frequency.value = 660;
        g.gain.setValueAtTime(0.18, ac.currentTime);
        g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + 0.45);
        o.connect(g); g.connect(ac.destination); o.start(); o.stop(ac.currentTime + 0.45);
      } catch(e) {}
    }
  </script></body></html>`;
}

function showBlocker(opts = {}) {
  blockerClosing = false;
  if (blockerWin && !blockerWin.isDestroyed()) {
    blockerWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(blockerHtml(opts)));
    blockerWin.setAlwaysOnTop(true, 'screen-saver');
    blockerWin.show();
    blockerWin.focus();
    return true;
  }
  blockerWin = new BrowserWindow({
    title: 'Studify Focus Lock',
    fullscreen: true,
    alwaysOnTop: true,
    frame: false,
    skipTaskbar: true,
    backgroundColor: '#020617',
    resizable: false,
    minimizable: false,
    movable: false,
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  blockerWin.setAlwaysOnTop(true, 'screen-saver');
  blockerWin.setVisibleOnAllWorkspaces(true);
  blockerWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(blockerHtml(opts)));
  blockerWin.on('blur', () => {
    if (!blockerClosing && !quitting && blockerWin && !blockerWin.isDestroyed() && (!win || !win.isFocused())) {
      setTimeout(() => {
        if (!blockerClosing && !quitting && blockerWin && !blockerWin.isDestroyed()) {
          try { blockerWin.setAlwaysOnTop(true, 'screen-saver'); blockerWin.show(); blockerWin.focus(); } catch (e) {}
        }
      }, 150);
    }
  });
  blockerWin.on('close', () => { blockerClosing = true; });
  blockerWin.on('closed', () => {
    blockerWin = null;
    blockerClosing = false;
    if (!quitting) showWin();
  });
  return true;
}

function hideBlocker() {
  blockerClosing = true;
  if (blockerWin && !blockerWin.isDestroyed()) {
    try { blockerWin.destroy(); } catch (e) {}
    blockerWin = null;
  }
  return true;
}

function minimizeHwnd(hwnd) {
  if (process.platform !== 'win32' || !hwnd || isNaN(hwnd)) return false;
  const cmd = `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class M{[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);}'; [void][M]::ShowWindow([IntPtr]${Math.trunc(hwnd)}, 6)`;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true }, () => {});
  return true;
}

const PROTECTED_PROCS = new Set(['explorer', 'dwm', 'csrss', 'taskmgr', 'svchost', 'studify ca', 'electron', 'chrome', 'msedge', 'firefox', 'brave', 'opera', 'vivaldi']);
function closeBlockedProc(proc) {
  if (process.platform !== 'win32' || !proc) return false;
  const clean = String(proc).toLowerCase().replace(/[^a-z0-9 ._-]/g, '');
  if (!clean || PROTECTED_PROCS.has(clean)) return false;
  execFile('taskkill.exe', ['/IM', `${clean}.exe`, '/F'], { windowsHide: true }, () => {});
  return true;
}

/* ---------------- window / tray ---------------- */
function showWin() {
  if (!win) return createWin();
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}
function createWin() {
  win = new BrowserWindow({
    width: 1200, height: 820, minWidth: 420, minHeight: 600,
    title: 'Studify CA', backgroundColor: '#03093a', autoHideMenuBar: true,
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: false
    }
  });
  win.setMenuBarVisibility(false);
  win.loadURL(APP_URL);
  win.webContents.on('did-fail-load', (_e, code, _d, url, isMain) => {
    if (isMain && code !== -3) win.loadFile(path.join(__dirname, 'offline.html'));
  });
  const isApp = (u) => { try { return new URL(u).hostname === APP_HOST; } catch (e) { return false; } };
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('file:')) return;
    if (!isApp(url)) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); }
  });
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault(); win.hide();
    if (!trayHinted && Notification.isSupported()) {
      trayHinted = true;
      new Notification({ title: 'Studify CA is still running', body: 'It keeps tracking in the tray. Right-click the tray icon to quit.' }).show();
    }
  });
  win.on('closed', () => { win = null; });
}
function createTray() {
  let img = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
  if (!img.isEmpty()) img = img.resize({ width: 16, height: 16 });
  tray = new Tray(img);
  tray.setToolTip('Studify CA');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Studify CA', click: showWin },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } }
  ]));
  tray.on('click', showWin);
}

/* ---------------- IPC ---------------- */
ipcMain.handle('studify:usage', () => {
  const k = dayKey();
  const src = usage.days[k] || {};
  const ssrc = usage.sites[k] || {};
  const apps = {}, sites = {};
  Object.keys(src).forEach((n) => { apps[n] = Math.round(src[n]); });
  Object.keys(ssrc).forEach((n) => { sites[n] = Math.round(ssrc[n]); });
  return { day: k, apps, sites };
});
ipcMain.handle('studify:notify', (_e, title, body) => {
  if (Notification.isSupported()) {
    const n = new Notification({ title: String(title || '').slice(0, 80), body: String(body || '').slice(0, 200), icon: path.join(__dirname, 'icon.png') });
    n.on('click', showWin); n.show();
  }
  return true;
});
ipcMain.handle('studify:setauto', (_e, v) => { try { app.setLoginItemSettings({ openAtLogin: !!v, args: ['--hidden'] }); } catch (e) {} return true; });
ipcMain.handle('studify:getauto', () => { try { return app.getLoginItemSettings().openAtLogin; } catch (e) { return false; } });
ipcMain.handle('studify:focus', () => { showWin(); return true; });
ipcMain.handle('studify:block', (_e, opts) => showBlocker(opts || {}));
ipcMain.handle('studify:unblock', () => hideBlocker());
ipcMain.handle('studify:minwin', (_e, hwnd) => minimizeHwnd(hwnd));
ipcMain.handle('studify:closeapp', (_e, proc) => closeBlockedProc(proc));

/* ---------------- start ---------------- */
app.whenReady().then(() => {
  loadUsage();
  createTray();
  createWin();
  if (process.argv.includes('--hidden') && win) win.hide();
  startTracker();
});
app.on('before-quit', () => { quitting = true; saveUsage(); hideBlocker(); try { if (tracker) tracker.kill(); } catch (e) {} });
app.on('window-all-closed', () => { /* stay alive in tray */ });

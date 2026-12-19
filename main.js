const { app, BrowserWindow, ipcMain, shell, Notification } = require('electron');
const { spawn, execFile } = require('child_process');
const https = require('https');
const path = require('path');
const fs = require('fs');

const APP_URL = 'https://studify.studifyca-official.workers.dev/';
const APP_HOST = 'studify.studifyca-official.workers.dev';

let win = null, blockerWin = null, quitting = false, tracker = null;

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
  win.webContents.session.clearCache().catch(() => {}).finally(() => {
    if (win && !win.isDestroyed()) win.loadURL(APP_URL);
  });
  win.webContents.on('did-fail-load', (_e, code, _d, url, isMain) => {
    if (isMain && code !== -3) win.loadFile(path.join(__dirname, 'offline.html'));
  });
  const isApp = (u) => { try { return new URL(u).hostname === APP_HOST; } catch (e) { return false; } };
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('file:')) return;
    if (!isApp(url)) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); }
  });
  win.on('close', () => {
    quitting = true;
    hideBlocker();
  });
  win.on('closed', () => { win = null; });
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

/* ---------------- in-app auto-updater ---------------- */
let updCache = null, updBusy = false;
function cmpVer(a, b) {
  const pa = String(a || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}
function sendUpd(payload) {
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('studify:update', payload); } catch (e) {}
  }
}
function httpsGetStream(url, redirectsLeft = 6, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'StudifyCA-Desktop/' + app.getVersion(), Accept: 'application/vnd.github+json' }
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        return resolve(httpsGetStream(nextUrl, redirectsLeft - 1, timeoutMs));
      }
      if (res.statusCode >= 400) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      resolve(res);
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('Request timed out')); });
    req.on('error', reject);
  });
}
const PKG = (() => { try { return require('./package.json'); } catch (e) { return {}; } })();
const LOCAL_BUILD = Number(PKG.buildNumber) || 6;
async function checkDesktopUpdate() {
  const current = app.getVersion() || '1.0.0';
  const res = await httpsGetStream('https://api.github.com/repos/StudifyCA/studify-desktop/releases/latest');
  const raw = await new Promise((resolve, reject) => {
    let s = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { s += c; });
    res.on('end', () => resolve(s));
    res.on('error', reject);
  });
  const rel = JSON.parse(raw);
  const asset = (rel.assets || []).find((a) => /Studify-CA-Setup\.exe$/i.test(a.name || '')) || (rel.assets || [])[0];
  if (!asset || !asset.browser_download_url) return { available: false, current };
  const mb = String(rel.body || '').match(/appBuild:(\d+)/i) || String(rel.tag_name || '').match(/v1\.0\.(\d+)/i);
  const remoteBuild = mb ? parseInt(mb[1], 10) : 0;
  const mv = String(rel.body || '').match(/appVersion:([0-9]+\.[0-9]+\.[0-9]+)/i);
  const latest = (mv && mv[1]) || current;
  const available = !!(remoteBuild ? remoteBuild > LOCAL_BUILD : cmpVer(latest, current) > 0);
  updCache = { available, current, latest, build: remoteBuild, localBuild: LOCAL_BUILD, tag: rel.tag_name || '', url: asset.browser_download_url, size: asset.size || 0 };
  return updCache;
}
async function installDesktopUpdate(force = false) {
  if (updBusy) return { ok: false, error: 'Update already in progress' };
  updBusy = true;
  try {
    const info = (updCache && (updCache.available || (force && updCache.url))) ? updCache : await checkDesktopUpdate();
    if (!info || (!info.available && !force) || !info.url) { updBusy = false; return { ok: false, error: 'No newer update available' }; }
    const setupPath = path.join(app.getPath('temp'), `Studify-CA-Setup-${info.latest}-b${info.build || 0}.exe`);
    const partPath = setupPath + '.part';
    try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch (e) {}
    sendUpd({ state: 'downloading', percent: 0, version: info.latest });
    const res = await httpsGetStream(info.url, 6, 120000);
    const total = Number(res.headers['content-length']) || info.size || 0;
    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(partPath);
      let got = 0, lastPct = -1;
      res.on('data', (chunk) => {
        got += chunk.length;
        if (total > 0) {
          const pct = Math.min(99, Math.floor((got * 100) / total));
          if (pct !== lastPct && (pct - lastPct >= 2 || pct >= 99)) {
            lastPct = pct;
            sendUpd({ state: 'downloading', percent: pct, version: info.latest });
          }
        }
      });
      res.pipe(ws);
      ws.on('finish', () => ws.close(resolve));
      ws.on('error', reject);
      res.on('error', reject);
    });
    const st = fs.statSync(partPath);
    if (st.size < 1024 * 1024) throw new Error('Downloaded installer incomplete');
    try { if (fs.existsSync(setupPath)) fs.unlinkSync(setupPath); } catch (e) {}
    fs.renameSync(partPath, setupPath);
    sendUpd({ state: 'installing', percent: 100, version: info.latest });
    hideBlocker();
    try { if (tracker) { tracker.kill(); tracker = null; } } catch (e) {}
    const exePath = app.getPath('exe');
    const installDir = path.dirname(exePath);
    const exeName = path.basename(exePath, '.exe').replace(/'/g, "''");
    const logPath = path.join(app.getPath('temp'), 'studify-update.log');
    const psScript = path.join(app.getPath('temp'), 'studify-run-update.ps1');
    const q = (s) => String(s || '').replace(/'/g, "''");
    const psBody = [
      `$log = '${q(logPath)}'`,
      `Set-Content -Path $log -Value ("$(Get-Date -Format 'HH:mm:ss') Updater started") -ErrorAction SilentlyContinue`,
      `function Log($m) { Add-Content -Path $log -Value ("$(Get-Date -Format 'HH:mm:ss') " + $m) -ErrorAction SilentlyContinue }`,
      `$exe = '${q(exePath)}'`,
      `$dir = '${q(installDir)}'`,
      `$setup = '${q(setupPath)}'`,
      `for ($i = 0; $i -lt 20; $i++) {`,
      `  Start-Sleep -Milliseconds 300`,
      `  if (-not (Get-Process -Name '${exeName}' -ErrorAction SilentlyContinue)) { break }`,
      `}`,
      `Get-Process -Name '${exeName}' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue`,
      `Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      `Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -like '*Studify CA\\tracker.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      `for ($i = 0; $i -lt 20; $i++) {`,
      `  try { $fs = [IO.File]::Open($exe, 'Open', 'ReadWrite', 'None'); $fs.Close(); break } catch { Start-Sleep -Milliseconds 300 }`,
      `}`,
      `Unblock-File -Path $setup -ErrorAction SilentlyContinue`,
      `Log 'Launching one-click installer'`,
      `$p = Start-Process -FilePath $setup -Wait -PassThru`,
      `Log ('Installer exit code: ' + $p.ExitCode)`,
      `Start-Sleep -Seconds 1`,
      `$defExe = Join-Path $env:LOCALAPPDATA 'Programs\\studify-ca-desktop\\Studify CA.exe'`,
      `if (-not (Test-Path $exe) -and (Test-Path $defExe)) { $exe = $defExe; $dir = Split-Path $defExe }`,
      `if (Test-Path $exe) {`,
      `  $ws = New-Object -ComObject WScript.Shell`,
      `  $sm = Join-Path ([Environment]::GetFolderPath('Programs')) 'Studify CA.lnk'`,
      `  $dk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Studify CA.lnk'`,
      `  foreach ($lnk in @($sm, $dk)) {`,
      `    if (-not (Test-Path $lnk)) {`,
      `      try {`,
      `        $sc = $ws.CreateShortcut($lnk)`,
      `        $sc.TargetPath = $exe`,
      `        $sc.WorkingDirectory = $dir`,
      `        $sc.IconLocation = "$exe,0"`,
      `        $sc.Save()`,
      `        Log ('Created shortcut: ' + $lnk)`,
      `      } catch { Log ('Shortcut err: ' + $_) }`,
      `    }`,
      `  }`,
      `  if (-not (Get-Process -Name '${exeName}' -ErrorAction SilentlyContinue)) {`,
      `    Log 'Relaunching Studify CA'`,
      `    Start-Process -FilePath $exe`,
      `  }`,
      `} else { Log 'ERROR: Studify CA.exe not found after install' }`
    ].join('\r\n');
    fs.writeFileSync(psScript, '\uFEFF' + psBody, 'utf8');
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', psScript], {
      detached: true, stdio: 'ignore', windowsHide: true
    }).unref();
    setTimeout(() => { quitting = true; app.quit(); }, 350);
    return { ok: true, version: info.latest };
  } catch (e) {
    updBusy = false;
    sendUpd({ state: 'error', percent: 0, error: String(e && e.message || 'Update failed') });
    return { ok: false, error: String(e && e.message || 'Update failed') };
  }
}
ipcMain.handle('studify:checkupdate', async () => {
  try { return await checkDesktopUpdate(); } catch (e) { return { available: false, current: app.getVersion(), error: String(e && e.message || 'Check failed') }; }
});
ipcMain.handle('studify:installupdate', (_e, force) => installDesktopUpdate(!!force));

/* ---------------- start ---------------- */
app.whenReady().then(() => {
  loadUsage();
  createWin();
  if (process.argv.includes('--hidden') && win) win.minimize();
  startTracker();
});
app.on('before-quit', () => { quitting = true; saveUsage(); hideBlocker(); try { if (tracker) tracker.kill(); } catch (e) {} });
app.on('window-all-closed', () => { quitting = true; app.quit(); });

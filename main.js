const { app, BrowserWindow, Tray, Menu, ipcMain, shell, Notification, nativeImage } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const APP_URL = 'https://studifyca.github.io/Studify/';
const APP_HOST = 'studifyca.github.io';

let win = null, tray = null, quitting = false, tracker = null, trayHinted = false;

if (!app.requestSingleInstanceLock()) { app.quit(); }
app.on('second-instance', () => showWin());

/* ---------------- usage storage ---------------- */
const usageFile = () => path.join(app.getPath('userData'), 'usage.json');
let usage = { days: {} };
function loadUsage() { try { usage = JSON.parse(fs.readFileSync(usageFile(), 'utf8')); if (!usage.days) usage = { days: {} }; } catch (e) { usage = { days: {} }; } }
function saveUsage() {
  try {
    const keys = Object.keys(usage.days).sort();
    while (keys.length > 31) delete usage.days[keys.shift()];
    fs.writeFileSync(usageFile(), JSON.stringify(usage));
  } catch (e) {}
}
function dayKey() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }

/* ---------------- foreground window tracker (PowerShell) ---------------- */
const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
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
  [Console]::Out.WriteLine("$p|$idle|$n|$t")
  [Console]::Out.Flush()
  Start-Sleep -Seconds 2
}
`;

let lastTick = 0, lastSave = 0, buf = '';
function startTracker() {
  if (process.platform !== 'win32' || tracker) return;
  const f = path.join(app.getPath('userData'), 'tracker.ps1');
  try { fs.writeFileSync(f, '﻿' + PS_SCRIPT, 'utf8'); } catch (e) { return; }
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
  if (parts.length < 4) return;
  const pid = Number(parts[0]), idle = Number(parts[1]) || 0, name = (parts[2] || '').trim(), title = parts.slice(3).join('|').trim();
  const now = Date.now();
  const dt = lastTick ? Math.min(5, Math.max(0, (now - lastTick) / 1000)) : 2;
  lastTick = now;
  if (!name) return;
  const low = name.toLowerCase();
  const self = pid === process.pid || low === 'studify ca' || low === 'electron';
  if (idle < 300) {
    const k = dayKey();
    usage.days[k] = usage.days[k] || {};
    usage.days[k][low] = (usage.days[k][low] || 0) + dt;
  }
  if (now - lastSave > 30000) { lastSave = now; saveUsage(); }
  if (win && !win.isDestroyed()) win.webContents.send('studify:active', { proc: low, title: title.slice(0, 120), self, idle, dt });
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
      backgroundThrottling: false          // keep the study timer exact when the window is behind other apps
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
    e.preventDefault(); win.hide();                       // keep running in the tray so tracking continues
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
  const apps = {};
  Object.keys(src).forEach((n) => { apps[n] = Math.round(src[n]); });
  return { day: k, apps };
});
ipcMain.handle('studify:notify', (_e, title, body) => {
  if (Notification.isSupported()) {
    const n = new Notification({ title: title.slice(0, 80), body: body.slice(0, 200), icon: path.join(__dirname, 'icon.png') });
    n.on('click', showWin); n.show();
  }
  return true;
});
ipcMain.handle('studify:setauto', (_e, v) => { try { app.setLoginItemSettings({ openAtLogin: !!v, args: ['--hidden'] }); } catch (e) {} return true; });
ipcMain.handle('studify:getauto', () => { try { return app.getLoginItemSettings().openAtLogin; } catch (e) { return false; } });
ipcMain.handle('studify:focus', () => { showWin(); return true; });

/* ---------------- start ---------------- */
app.whenReady().then(() => {
  loadUsage();
  createTray();
  createWin();
  if (process.argv.includes('--hidden') && win) win.hide();
  startTracker();
});
app.on('before-quit', () => { quitting = true; saveUsage(); try { if (tracker) tracker.kill(); } catch (e) {} });
app.on('window-all-closed', () => { /* stay alive in tray */ });

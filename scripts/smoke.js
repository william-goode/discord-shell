'use strict';

// Smoke test for the shell. Run it through scripts/smoke.sh, which starts a
// bare Electron on this file. It loads the real app with a throwaway profile,
// so it only ever sees Discord's login page, and checks the plumbing: page
// load, hotkeys, the controls strip, stylesheet injection and removal, zoom,
// and drag regions.
//
// Unlike the app, this harness does run script in the page, to build a
// stand-in for Discord's layout and read computed styles back.

const { app, Menu, screen } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const outDir = path.join(__dirname, '..', 'out');
fs.mkdirSync(outDir, { recursive: true });
app.setPath('userData', path.join(outDir, 'profile'));

// Class names as Discord ships them today: prefix, underscore, six-character hash.
const LAYOUT =
  '<div class="base_pog62O">' +
  '<div class="bar_3zSH5d"><div class="leading_3zSH5d leadingGrow_3zSH5d"></div><div class="trailing_3zSH5d"></div></div>' +
  '<div class="content_pog62O"><div class="sidebar_pog62O">' +
  '<nav class="wrapper_5dqHTG guilds_pog62O"></nav>' +
  '<div class="sidebarList_pog62O sidebarListRounded_pog62O"></div>' +
  '<div class="sidebarResizeHandle_pog62O"></div>' +
  '<section class="panels_pog62O"></section>' +
  '</div><div class="page_pog62O"></div></div></div>';

const HIT_NAMES = { 0: 'nowhere', 1: 'client', 2: 'caption', 8: 'minimize', 9: 'maximize', 12: 'top', 20: 'close' };
const WINDOW_CONTROLS_WIDTH = 138; // as in app/main.js
const CONTROLS_WIDTH = 64;
const TOP_BAR_HEIGHT = 32;

const result = { checks: {}, notes: {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Menus are counted instead of shown, so nothing is left open on screen.
let menuPopups = 0;
Menu.prototype.popup = function popup() {
  menuPopups += 1;
};

function finish(code) {
  fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(result, null, 2));
  app.exit(code);
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'state.json'), 'utf8'));
  } catch {
    return {};
  }
}

// ------------------------------------------------- talking to the real window
//
// Each helper runs a short PowerShell script against the window's handle.
// They are asynchronous on purpose: the window answers on this process's main
// thread, so blocking here would deadlock. Points are physical screen pixels.

const PRELUDE = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential)] public struct ProbePoint { public int X; public int Y; }
public static class Probe {
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hWnd, ref ProbePoint point);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static IntPtr Pack(int x, int y) { return (IntPtr)(((y & 0xFFFF) << 16) | (x & 0xFFFF)); }
  public static IntPtr PackClient(IntPtr hWnd, int x, int y) {
    ProbePoint p; p.X = x; p.Y = y; ScreenToClient(hWnd, ref p); return Pack(p.X, p.Y);
  }
}
"@
[void][Probe]::SetProcessDPIAware()
`;

function powershell(win, body) {
  const hwnd = win.getNativeWindowHandle().readBigUInt64LE(0).toString();
  const script = `${PRELUDE}\n$h = [IntPtr]${hwnd}\n${body}\n`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { encoding: 'utf8', timeout: 60000 },
      (err, stdout) => (err ? reject(err) : resolve(stdout.trim())),
    );
  });
}

// What the window says each point is (WM_NCHITTEST).
async function hitTest(win, points) {
  const list = points.map((p) => `@(${p.x},${p.y})`).join(',');
  const out = await powershell(
    win,
    `$hits = @(); foreach ($p in @(${list})) { $hits += [Probe]::SendMessage($h, 0x84, [IntPtr]::Zero, [Probe]::Pack($p[0], $p[1])).ToInt64() }; $hits -join ','`,
  );
  return out.split(',').map((code) => HIT_NAMES[Number(code)] || `code ${code}`);
}

// A right-click on the caption, as the window receives it: the press arrives as
// a non-client message, and the release as a client one because the window
// captures the mouse in between.
function rightClickCaption(win, p) {
  return powershell(
    win,
    `[void][Probe]::PostMessage($h, 0xA4, [IntPtr]2, [Probe]::Pack(${p.x}, ${p.y}))
[void][Probe]::PostMessage($h, 0x205, [IntPtr]::Zero, [Probe]::PackClient($h, ${p.x}, ${p.y}))
Start-Sleep -Milliseconds 700
[void][Probe]::PostMessage($h, 0x1F, [IntPtr]::Zero, [IntPtr]::Zero) # WM_CANCELMODE closes any native menu`,
  );
}

// A left click inside the client area: move, press, release.
function leftClick(win, p) {
  return powershell(
    win,
    `$l = [Probe]::PackClient($h, ${p.x}, ${p.y})
[void][Probe]::PostMessage($h, 0x200, [IntPtr]::Zero, $l)
Start-Sleep -Milliseconds 150
[void][Probe]::PostMessage($h, 0x201, [IntPtr]1, $l)
Start-Sleep -Milliseconds 80
[void][Probe]::PostMessage($h, 0x202, [IntPtr]::Zero, $l)
Start-Sleep -Milliseconds 600`,
  );
}

// A picture of the window's rectangle of the screen.
function captureWindow(win, file) {
  const rect = screen.dipToScreenRect(win, win.getBounds());
  return powershell(
    win,
    `Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap ${rect.width}, ${rect.height}
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen(${rect.x}, ${rect.y}, 0, 0, $bmp.Size)
$bmp.Save('${file.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`,
  );
}

// ------------------------------------------------------------------ the run

async function run(win) {
  const contents = win.webContents;
  const { checks, notes } = result;
  await new Promise((resolve) => contents.once('did-finish-load', resolve));
  await sleep(5000); // let the login page settle

  notes.url = contents.getURL();
  notes.userAgent = contents.getUserAgent();
  checks.loadedDiscord = new URL(contents.getURL()).hostname === 'discord.com';
  checks.userAgentHasNoElectronToken = !/electron/i.test(contents.getUserAgent());

  const page = (js) => contents.executeJavaScript(js, true);
  const press = async (key) => {
    contents.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers: ['control'] });
    contents.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers: ['control'] });
    await sleep(700);
  };
  const shown = (selector) =>
    page(`getComputedStyle(document.querySelector('#smoke-probe ${selector}')).display !== 'none'`);

  // The stand-in is parked low in the window: Discord's own stylesheet makes a
  // bar's contents no-drag, which at the top would mask the strip under test.
  await page(
    `(() => { const host = document.createElement('div'); host.id = 'smoke-probe'; ` +
      `host.style.cssText = 'position:fixed;left:0;top:70%;width:300px'; ` +
      `host.innerHTML = ${JSON.stringify(LAYOUT)}; document.body.appendChild(host); })()`,
  );
  win.focus();

  // Base sheet: drag strip, and room in the top bar for the native window
  // controls and the shell's controls strip.
  notes.dragStrip = await page(
    `(() => { const s = getComputedStyle(document.documentElement, '::before'); ` +
      `return { region: s.getPropertyValue('app-region') || s.getPropertyValue('-webkit-app-region'), height: s.height, width: s.width }; })()`,
  );
  checks.dragStripStyled = notes.dragStrip.region === 'drag';
  notes.barPaddingEnd = await page(
    `getComputedStyle(document.querySelector('#smoke-probe [class^="bar_"]')).paddingInlineEnd`,
  );
  notes.windowControlsWidth = await page(`innerWidth - navigator.windowControlsOverlay.getTitlebarAreaRect().width`);
  checks.barClearsControls =
    notes.windowControlsWidth > 0 &&
    parseFloat(notes.barPaddingEnd) >= notes.windowControlsWidth + CONTROLS_WIDTH + 12;
  checks.windowControlsWidthAsAssumed = Math.abs(notes.windowControlsWidth - WINDOW_CONTROLS_WIDTH) <= 2;

  // Controls strip: where it is, and what its buttons show.
  const [strip] = win.contentView.children;
  const stripPage = (js) => strip.webContents.executeJavaScript(js, true);
  const pressed = () =>
    stripPage(`[...document.querySelectorAll('button')].map((b) => b.id + '=' + b.getAttribute('aria-pressed')).join(' ')`);
  const [contentWidth] = win.getContentSize();
  notes.controlsStrip = strip.getBounds();
  checks.controlsStripPlaced =
    notes.controlsStrip.width === CONTROLS_WIDTH &&
    notes.controlsStrip.height === TOP_BAR_HEIGHT &&
    notes.controlsStrip.y === 0 &&
    notes.controlsStrip.x + CONTROLS_WIDTH + WINDOW_CONTROLS_WIDTH === contentWidth;
  checks.buttonsStartPressed = (await pressed()) === 'servers=true channels=true';

  // Collapse toggles by hotkey, on and off again.
  checks.listsShownInitially = (await shown('[class*="guilds_"]')) && (await shown('[class*="sidebarList_"]'));
  await press('1');
  checks.ctrl1HidesServers = !(await shown('[class*="guilds_"]')) && (await shown('[class*="sidebarList_"]'));
  checks.ctrl1Persisted = readState().serversCollapsed === true;
  checks.hotkeyUpdatesButton = (await pressed()) === 'servers=false channels=true';
  await press('2');
  checks.ctrl2HidesChannels =
    !(await shown('[class*="sidebarList_"]')) && !(await shown('[class*="sidebarResizeHandle_"]'));
  checks.ctrl2Persisted = readState().channelsCollapsed === true;
  checks.panelsUntouched = await shown('[class*="panels_"]');
  await press('1');
  await press('2');
  checks.togglingBackRestoresLists = (await shown('[class*="guilds_"]')) && (await shown('[class*="sidebarList_"]'));

  // Zoom, which the controls strip follows.
  await press('=');
  checks.ctrlEqualsZoomsIn = Math.abs(contents.getZoomFactor() - 1.1) < 0.001 && readState().zoom === 1.1;
  checks.controlsStripFollowsZoom =
    strip.getBounds().width === Math.round(CONTROLS_WIDTH * 1.1) &&
    strip.getBounds().height === Math.round(TOP_BAR_HEIGHT * 1.1);
  await press('0');
  checks.ctrl0ResetsZoom = Math.abs(contents.getZoomFactor() - 1) < 0.001;

  // The real window: hit-testing, clicks on the strip's buttons, a right-click
  // on the drag region, and a picture.
  win.setAlwaysOnTop(true);
  win.moveTop();
  await sleep(800);
  const area = win.getContentBounds();
  const at = (dx, dy) => screen.dipToScreenPoint({ x: Math.round(area.x + dx), y: Math.round(area.y + dy) });
  const mid = area.width / 2;
  const stripMid = notes.controlsStrip.x + CONTROLS_WIDTH / 2;
  const points = {
    y1: at(mid, 1), y3: at(mid, 3), y5: at(mid, 5), y7: at(mid, 7), y9: at(mid, 9), y12: at(mid, 12),
    y16: at(mid, 16), y20: at(mid, 20),
    body: at(mid, 300),
    stripAtDragHeight: at(stripMid, 9), // within the fallback drag strip's band, but the view is not draggable
    leftOfStrip: at(notes.controlsStrip.x - 20, 9),
    minimize: at(area.width - 115, 16), maximize: at(area.width - 69, 16), close: at(area.width - 23, 16),
  };
  const hits = await hitTest(win, Object.values(points));
  notes.hitTest = Object.fromEntries(Object.keys(points).map((label, i) => [label, hits[i]]));
  notes.bounds = { window: win.getBounds(), content: area, scale: screen.getDisplayMatching(area).scaleFactor };
  checks.topStripDrags = notes.hitTest.y9 === 'caption' && notes.hitTest.leftOfStrip === 'caption';
  checks.controlsStripIsNotDraggable = notes.hitTest.stripAtDragHeight === 'client';
  checks.bodyIsClient = notes.hitTest.body === 'client';
  checks.nativeWindowControls =
    notes.hitTest.minimize === 'minimize' && notes.hitTest.maximize === 'maximize' && notes.hitTest.close === 'close';

  const serversButton = at(notes.controlsStrip.x + 16, 16);
  const channelsButton = at(notes.controlsStrip.x + 48, 16);
  await leftClick(win, serversButton);
  checks.clickHidesServers = !(await shown('[class*="guilds_"]')) && readState().serversCollapsed === true;
  await leftClick(win, channelsButton);
  checks.clickHidesChannels = !(await shown('[class*="sidebarList_"]')) && readState().channelsCollapsed === true;
  checks.clickUpdatesButtons = (await pressed()) === 'servers=false channels=false';
  checks.keyboardReturnsToDiscord = contents.isFocused();
  await captureWindow(win, path.join(outDir, 'window-collapsed.png'));
  await leftClick(win, serversButton);
  await leftClick(win, channelsButton);
  checks.clickingAgainRestoresLists =
    (await shown('[class*="guilds_"]')) && (await shown('[class*="sidebarList_"]')) && readState().serversCollapsed === false;

  const popupsBefore = menuPopups;
  await rightClickCaption(win, points.y9);
  checks.rightClickOnDragRegionOpensMenu = menuPopups === popupsBefore + 1;

  await page(`document.getElementById('smoke-probe').remove()`);
  await captureWindow(win, path.join(outDir, 'window.png'));
}

setTimeout(() => {
  result.error = 'timed out';
  finish(2);
}, 180000);

app.once('browser-window-created', (_event, win) => {
  run(win).then(
    () => finish(Object.values(result.checks).every(Boolean) ? 0 : 1),
    (err) => {
      result.error = String((err && err.stack) || err);
      finish(2);
    },
  );
});

require('../app/main.js');

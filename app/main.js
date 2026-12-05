'use strict';

// Frameless shell around the official Discord web app.
//
// The page itself is never scripted: the only thing injected into it is CSS,
// and every control (hotkeys, the right-click menu on the top bar) is handled
// here in the main process. The layout map at the left end of the top bar is a
// separate view with the shell's own page, drawn over Discord's.

const {
  app,
  BrowserWindow,
  Menu,
  WebContentsView,
  clipboard,
  desktopCapturer,
  ipcMain,
  screen,
  session,
  shell,
} = require('electron');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const APP_URL = 'https://discord.com/app';
const APP_HOST = 'discord.com';
const APP_USER_MODEL_ID = 'local.discord-shell';
const SHORTCUT_NAME = 'Discord Shell.lnk';
const BACKGROUND = '#1a1a1e';
const TOP_BAR_HEIGHT = 32; // Discord's --custom-app-top-bar-height, in CSS px
// The layout map: its view's width in CSS px (app/controls/index.html draws
// to it), and its distance in DIPs from the window's left edge, which keeps it
// off the window's resize border.
const CONTROLS_WIDTH = 60;
const CONTROLS_INSET = 6;
const ZOOM_STEP = 1.1;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2;
const MAX_LOG_BYTES = 1024 * 1024;
// Screen-share audio: everything Windows plays except the shell's own sound,
// so the voice call is not fed back into the stream. This is Chromium's
// device id (kLoopbackWithoutChromeId); Electron passes it through but its
// docs list only 'loopback' and 'loopbackWithMute', so recheck it whenever
// the Electron version moves.
const SHARE_AUDIO = 'loopbackWithoutChrome';
// Window-share audio: only the sound of the window's process and its children,
// as Discord's desktop client does it. Chromium's device id is
// 'applicationLoopback:<pid>' with a decimal pid; it crashes the audio service
// on anything else, so the pid is checked before use. Like SHARE_AUDIO, it is
// not in Electron's docs: recheck it whenever the Electron version moves.
const APPLICATION_AUDIO_PREFIX = 'applicationLoopback:';
const PID_LOOKUP_TIMEOUT_MS = 3000;

const DEFAULT_STATE = {
  bounds: null,
  maximized: false,
  serversCollapsed: false,
  channelsCollapsed: false,
  zoom: 1,
};

// Granted to any origin: harmless, and embedded players need fullscreen.
const PERMISSIONS_ANY_ORIGIN = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write']);
// Granted to Discord's own origin only.
const PERMISSIONS_DISCORD = new Set([
  'media',
  'display-capture',
  'notifications',
  'clipboard-read',
  'speaker-selection',
  'mediaKeySystem',
]);

let win = null;
let controls = null;
let state = { ...DEFAULT_STATE };
const cssKeys = new Map();
let cssQueue = Promise.resolve();

// ---------------------------------------------------------------- logging

function logPath() {
  return path.join(app.getPath('userData'), 'shell.log');
}

function log(level, message, context) {
  const suffix = context ? ` ${JSON.stringify(context)}` : '';
  try {
    fs.appendFileSync(logPath(), `${new Date().toISOString()} ${level.toUpperCase()} ${message}${suffix}\n`);
  } catch {
    // The log is the only place to report this, so there is nothing to do.
  }
}

function prepareLog() {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  try {
    if (fs.statSync(logPath()).size > MAX_LOG_BYTES) fs.rmSync(logPath());
  } catch (err) {
    if (err.code !== 'ENOENT') log('warn', 'log rotation failed', { error: String(err) });
  }
}

// ------------------------------------------------------------------ state

function statePath() {
  return path.join(app.getPath('userData'), 'state.json');
}

function loadState() {
  try {
    return { ...DEFAULT_STATE, ...JSON.parse(fs.readFileSync(statePath(), 'utf8')) };
  } catch (err) {
    if (err.code !== 'ENOENT') log('warn', 'state file unreadable, using defaults', { error: String(err) });
    return { ...DEFAULT_STATE };
  }
}

function saveState() {
  try {
    fs.writeFileSync(statePath(), JSON.stringify(state, null, 2));
  } catch (err) {
    log('error', 'state file not written', { path: statePath(), error: String(err) });
  }
}

// Saved bounds are reused only if they still land on a connected display.
function restoredBounds(bounds) {
  if (!bounds) return {};
  const area = screen.getDisplayMatching(bounds).workArea;
  const overlapX = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
  const overlapY = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
  if (overlapX >= 100 && overlapY >= 100) return bounds;
  log('warn', 'saved window position is off screen, keeping size only', { bounds });
  return { width: bounds.width, height: bounds.height };
}

// -------------------------------------------------------------------- urls

function isDiscordApp(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === APP_HOST;
  } catch {
    return false;
  }
}

function openExternally(url) {
  if (/^(https?|mailto):/i.test(url)) {
    shell.openExternal(url).catch((err) => log('error', 'external open failed', { url, error: String(err) }));
  } else {
    log('warn', 'blocked navigation to unsupported url', { url });
  }
}

// Everything that is not the Discord app opens in the default browser.
function guardNavigation(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    if (isDiscordApp(url) && new URL(url).pathname.startsWith('/popout')) {
      return { action: 'allow', overrideBrowserWindowOptions: { backgroundColor: BACKGROUND } };
    }
    openExternally(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (isDiscordApp(url)) return;
    event.preventDefault();
    openExternally(url);
  });
}

// --------------------------------------------------------------------- css

function readSheet(name) {
  return fs.readFileSync(path.join(__dirname, 'css', `${name}.css`), 'utf8');
}

// Brings the injected stylesheets in line with the current state. Sheets are
// read from disk each time, so an edited file applies on the next reload.
function syncCss() {
  const wanted = {
    base: true,
    'voice-chat-below': true,
    'servers-collapsed': state.serversCollapsed,
    'channels-collapsed': state.channelsCollapsed,
  };
  cssQueue = cssQueue
    .then(async () => {
      for (const [name, on] of Object.entries(wanted)) {
        if (on && !cssKeys.has(name)) {
          cssKeys.set(name, await win.webContents.insertCSS(readSheet(name), { cssOrigin: 'user' }));
        } else if (!on && cssKeys.has(name)) {
          await win.webContents.removeInsertedCSS(cssKeys.get(name));
          cssKeys.delete(name);
        }
      }
    })
    .catch((err) => log('error', 'stylesheet sync failed', { wanted, error: String(err) }));
}

// A new document starts with nothing injected.
function resetCss() {
  cssQueue = cssQueue.then(() => cssKeys.clear());
  syncCss();
}

// ----------------------------------------------------------------- actions

function toggle(key) {
  state[key] = !state[key];
  saveState();
  syncCss();
  sendControlsState();
  log('info', 'toggled', { [key]: state[key] });
}

function applyZoom() {
  win.webContents.setZoomFactor(state.zoom);
  // The native window controls sit over Discord's top bar, which scales with zoom.
  win.setTitleBarOverlay({ height: Math.round(TOP_BAR_HEIGHT * state.zoom) });
  layoutControls();
}

function setZoom(factor) {
  state.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(factor * 100) / 100));
  saveState();
  applyZoom();
}

function reload() {
  if (isDiscordApp(win.webContents.getURL())) win.webContents.reload();
  else win.loadURL(APP_URL);
}

const HOTKEYS = {
  'Ctrl+1': () => toggle('serversCollapsed'),
  'Ctrl+2': () => toggle('channelsCollapsed'),
  'Ctrl+=': () => setZoom(state.zoom * ZOOM_STEP),
  'Ctrl++': () => setZoom(state.zoom * ZOOM_STEP),
  'Ctrl+-': () => setZoom(state.zoom / ZOOM_STEP),
  'Ctrl+0': () => setZoom(1),
  'Ctrl+R': reload,
  F5: reload,
  F12: () => win.webContents.toggleDevTools(),
};

function onInput(event, input) {
  if (input.type !== 'keyDown' || input.alt || input.meta) return;
  const key = input.key.length === 1 ? input.key.toUpperCase() : input.key;
  const action = HOTKEYS[(input.control ? 'Ctrl+' : '') + key];
  if (!action) return;
  event.preventDefault();
  action();
}

// Shown on right-click of the top bar (any drag region).
function shellMenu() {
  return Menu.buildFromTemplate([
    {
      label: 'Server list',
      type: 'checkbox',
      checked: !state.serversCollapsed,
      accelerator: 'Ctrl+1',
      registerAccelerator: false,
      click: HOTKEYS['Ctrl+1'],
    },
    {
      label: 'Channel list',
      type: 'checkbox',
      checked: !state.channelsCollapsed,
      accelerator: 'Ctrl+2',
      registerAccelerator: false,
      click: HOTKEYS['Ctrl+2'],
    },
    { type: 'separator' },
    { label: 'Zoom in', accelerator: 'Ctrl+=', registerAccelerator: false, click: HOTKEYS['Ctrl+='] },
    { label: 'Zoom out', accelerator: 'Ctrl+-', registerAccelerator: false, click: HOTKEYS['Ctrl+-'] },
    { label: 'Reset zoom', accelerator: 'Ctrl+0', registerAccelerator: false, click: HOTKEYS['Ctrl+0'] },
    { type: 'separator' },
    { label: 'Reload', accelerator: 'Ctrl+R', registerAccelerator: false, click: reload },
    { label: 'Developer tools', accelerator: 'F12', registerAccelerator: false, click: HOTKEYS.F12 },
  ]);
}

// Native menu for the places where Discord shows none of its own.
function onContextMenu(_event, params) {
  const items = [];
  for (const suggestion of params.dictionarySuggestions) {
    items.push({ label: suggestion, click: () => win.webContents.replaceMisspelling(suggestion) });
  }
  if (params.misspelledWord) {
    items.push({
      label: 'Add to dictionary',
      click: () => win.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord),
    });
    items.push({ type: 'separator' });
  }
  if (params.linkURL) items.push({ label: 'Copy link', click: () => clipboard.writeText(params.linkURL) });
  if (params.isEditable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' });
  else if (params.selectionText) items.push({ role: 'copy' });
  if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
}

// ------------------------------------------------------------- layout map

// A small diagram of the window, drawn over the left end of Discord's top bar:
// its first two cells show and toggle the server list and the channel list.
// It floats over the bar and moves nothing in Discord's layout. The bar is a
// drag region, but a child view is not part of it, so the cells take clicks.

function sendControlsState() {
  if (!controls) return;
  controls.webContents.send('controls:state', {
    serversCollapsed: state.serversCollapsed,
    channelsCollapsed: state.channelsCollapsed,
  });
}

// Follows the page zoom, as the top bar it sits on does.
function layoutControls() {
  if (!controls) return;
  controls.setBounds({
    x: CONTROLS_INSET,
    y: 0,
    width: Math.round(CONTROLS_WIDTH * state.zoom),
    height: Math.round(TOP_BAR_HEIGHT * state.zoom),
  });
  controls.webContents.setZoomFactor(state.zoom);
}

function createControls() {
  controls = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'controls', 'preload.js'),
      partition: 'shell-controls',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  controls.setBackgroundColor('#00000000');
  controls.webContents.on('did-finish-load', () => {
    layoutControls();
    sendControlsState();
  });
  controls.webContents
    .loadFile(path.join(__dirname, 'controls', 'index.html'))
    .catch((err) => log('error', 'layout map failed to load', { error: String(err) }));
  win.contentView.addChildView(controls);
  layoutControls();
}

function onControlsToggle(event, list) {
  if (!controls || event.sender !== controls.webContents) return;
  if (list === 'servers') toggle('serversCollapsed');
  else if (list === 'channels') toggle('channelsCollapsed');
  else log('warn', 'unknown list from layout map', { list });
  win.webContents.focus(); // the click took the keyboard; hand it back to Discord
}

// ----------------------------------------------------------------- session

function permitted(permission, origin) {
  return PERMISSIONS_ANY_ORIGIN.has(permission) || (PERMISSIONS_DISCORD.has(permission) && isDiscordApp(origin));
}

// The process that owns a window, from the HWND in a desktopCapturer window id
// ("window:<hwnd>:<n>"). Electron does not expose it and the app has no native
// code, so PowerShell asks user32. The script goes base64-encoded, which spares
// it Windows' command-line quoting.
function windowPid(sourceId) {
  return new Promise((resolve, reject) => {
    const match = /^window:(\d+):/.exec(sourceId);
    if (!match) {
      reject(new Error('not a window id'));
      return;
    }
    const script = [
      'Add-Type -Namespace DiscordShell -Name User32 -MemberDefinition',
      `'[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint pid);';`,
      '$p = [uint32]0;',
      `[void][DiscordShell.User32]::GetWindowThreadProcessId([System.IntPtr][int64]${match[1]}, [ref]$p);`,
      '$p',
    ].join(' ');
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
    execFile(powershell, args, { timeout: PID_LOOKUP_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      const text = stdout.trim();
      const pid = Number(text);
      // GetWindowThreadProcessId leaves 0 for a handle that is not a window.
      if (!/^\d+$/.test(text) || pid === 0 || pid > 0xffffffff) reject(new Error(`no process for window: ${JSON.stringify(text)}`));
      else resolve(pid);
    });
  });
}

// The audio for a granted share: a window carries its own application's sound,
// a screen everything but the shell's. Never rejects: a failed lookup falls
// back to the screen's audio rather than failing the share.
async function shareAudio(source) {
  if (!source.id.startsWith('window:')) return { id: SHARE_AUDIO, mode: 'system-without-shell' };
  try {
    const pid = await windowPid(source.id);
    // The shell's own window: its sound is the voice call, so leave it out.
    if (pid === process.pid) throw new Error('window belongs to the shell');
    return { id: `${APPLICATION_AUDIO_PREFIX}${pid}`, mode: 'application', pid };
  } catch (err) {
    log('warn', 'window audio unavailable, sharing system audio without the shell', {
      source: source.name,
      error: String(err),
    });
    return { id: SHARE_AUDIO, mode: 'system-without-shell' };
  }
}

// Screen share: a native menu listing screens and windows stands in for the
// browser's picker.
function onDisplayMediaRequest(request, callback) {
  let answered = false;
  const answer = async (source) => {
    if (answered) return;
    answered = true; // before the lookup, so the menu's cancel cannot overtake it
    const audio = source && request.audioRequested ? await shareAudio(source) : null;
    try {
      callback(source ? { video: source, ...(audio ? { audio: audio.id } : {}) } : null);
      if (source) {
        log('info', 'screen share granted', {
          source: source.name,
          audio: audio ? audio.mode : 'none',
          ...(audio && audio.pid ? { pid: audio.pid } : {}),
        });
      }
    } catch (err) {
      log('error', 'screen share answer rejected', { source: source && source.name, error: String(err) });
    }
  };
  desktopCapturer
    .getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } })
    .then((sources) => {
      const items = sources.map((source) => ({ label: source.name, click: () => answer(source) }));
      // The close callback can run before the click handler, so cancel a beat later.
      Menu.buildFromTemplate(items).popup({ window: win, callback: () => setTimeout(() => answer(null), 100) });
    })
    .catch((err) => {
      log('error', 'screen share sources unavailable', { error: String(err) });
      answer(null);
    });
}

function setUpSession() {
  const ses = session.defaultSession;
  ses.setPermissionCheckHandler((_contents, permission, origin) => permitted(permission, origin));
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    const origin = details.requestingUrl || contents.getURL();
    const ok = permitted(permission, origin);
    if (!ok) log('warn', 'permission request denied', { permission, origin });
    callback(ok);
  });
  ses.setDisplayMediaRequestHandler(onDisplayMediaRequest);
}

// ------------------------------------------------------------------ window

function iconPath() {
  const candidate = path.join(path.dirname(process.execPath), 'icon.ico');
  return fs.existsSync(candidate) ? candidate : undefined;
}

function showLoadError(code, description) {
  const html =
    `<body style="margin:0;height:100vh;display:grid;place-content:center;text-align:center;` +
    `font:14px system-ui;background:${BACKGROUND};color:#c7c8ce">` +
    `<p>Could not load Discord: ${description} (${code}).</p><p>Press Ctrl+R to retry.</p></body>`;
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1000,
    height: 800,
    ...restoredBounds(state.bounds),
    show: false,
    backgroundColor: BACKGROUND,
    icon: iconPath(),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: 'rgba(0,0,0,0)', symbolColor: '#949ba4', height: TOP_BAR_HEIGHT },
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true },
  });

  const contents = win.webContents;
  contents.on('before-input-event', onInput);
  contents.on('zoom-changed', (_event, direction) => {
    setZoom(direction === 'in' ? state.zoom * ZOOM_STEP : state.zoom / ZOOM_STEP);
  });
  contents.on('dom-ready', () => {
    applyZoom();
    resetCss();
  });
  contents.on('context-menu', onContextMenu);
  contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 is an aborted load, not a failure
    log('error', 'page load failed', { url, code, description });
    showLoadError(code, description);
  });
  contents.on('render-process-gone', (_event, details) => {
    log('error', 'renderer process gone', { reason: details.reason, exitCode: details.exitCode });
  });

  createControls();
  // Nothing of the shell's should float over a fullscreen video.
  for (const name of ['enter-full-screen', 'enter-html-full-screen']) win.on(name, () => controls.setVisible(false));
  for (const name of ['leave-full-screen', 'leave-html-full-screen']) win.on(name, () => controls.setVisible(true));

  win.on('system-context-menu', (event) => {
    event.preventDefault();
    shellMenu().popup({ window: win });
  });
  win.on('close', () => {
    state.maximized = win.isMaximized();
    state.bounds = win.getNormalBounds();
    saveState();
  });
  win.on('closed', () => {
    win = null;
    controls = null;
  });

  if (state.maximized) win.maximize();
  win.show();
  win.loadURL(APP_URL);
}

function focusWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
}

// ---------------------------------------------------------------- shortcut

// Start Menu shortcut carrying the same AppUserModelID as the running window,
// so a taskbar pin groups with it and notifications are attributed to it.
function installShortcut() {
  const target = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', SHORTCUT_NAME);
  const icon = iconPath();
  const ok = shell.writeShortcutLink(target, {
    target: process.execPath,
    cwd: path.dirname(process.execPath),
    description: 'Discord web app in a frameless window',
    appUserModelId: APP_USER_MODEL_ID,
    ...(icon ? { icon, iconIndex: 0 } : {}),
  });
  log(ok ? 'info' : 'error', 'start menu shortcut', { target, written: ok });
  return ok;
}

// ----------------------------------------------------------------- startup

function start() {
  log('info', 'starting', { version: app.getVersion(), electron: process.versions.electron });
  state = loadState();
  setUpSession();
  ipcMain.on('controls:toggle', onControlsToggle);
  createWindow();
}

prepareLog();
app.setAppUserModelId(APP_USER_MODEL_ID);
Menu.setApplicationMenu(null);

// Present as the Chromium build this is, without the Electron and app tokens.
app.userAgentFallback = app.userAgentFallback
  .split(' ')
  .filter((token) => !token.startsWith('Electron/') && !token.startsWith(`${app.getName()}/`))
  .join(' ');

if (process.argv.includes('--install-shortcut')) {
  app.whenReady().then(() => app.exit(installShortcut() ? 0 : 1));
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', focusWindow);
  app.on('web-contents-created', (_event, contents) => guardNavigation(contents));
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(start);
}

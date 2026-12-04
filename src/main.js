const {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  shell,
  Menu,
  Tray,
  Notification,
  clipboard,
  powerSaveBlocker,
  nativeImage,
  net,
} = require('electron');
const path = require('path');
const fs = require('fs');

const IS_MAC = process.platform === 'darwin';
const AVERNA_URL = 'https://averna.uz/';
const ALLOWED_HOSTS = new Set(['averna.uz', 'www.averna.uz']);
const GITHUB_RELEASES_API = 'https://api.github.com/repos/AsadbekAnvarov/averna-desktop/releases/latest';
const GITHUB_RELEASES_PAGE = 'https://github.com/AsadbekAnvarov/averna-desktop/releases';

const NORMAL_TITLEBAR_HEIGHT = 42;
const EXAM_TITLEBAR_HEIGHT = 36;
const STUDY_DRAWER_WIDTH = 344;

// Single instance lock so clicking the icon focuses the existing Averna window
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let mainWindow = null;
let webView = null;
let tray = null;
let isQuitting = false;

let overlayVisible = false;
let drawerOpen = false;
let currentZoom = 1.0;

// Exam Mode state
let examMode = false;
let examPin = '';
let examStrictClose = true;
let examProtectScreen = true;
let examStartedAt = null;
let examDurationMin = 0; // 0 = stopwatch, >0 = countdown minutes
let examFocusLosses = 0;
let powerBlockerId = null;
let preExamBounds = null;
let preExamMaximized = false;

// Update & reminder state
let updateInfo = null;
let lastReminderDate = '';

// Parse CLI flags: --exam --pin=2026 --timer=60 --mock
function parseCliArgs(argv) {
  const result = { exam: false, pin: '', timer: 0, mock: false };
  for (const arg of argv) {
    if (arg === '--exam') result.exam = true;
    else if (arg === '--mock') result.mock = true;
    else if (arg.startsWith('--pin=')) result.pin = arg.slice(6).trim();
    else if (arg.startsWith('--timer=')) {
      const n = parseInt(arg.slice(8), 10);
      if (!Number.isNaN(n) && n >= 0) result.timer = n;
    }
  }
  return result;
}

const cliFlags = parseCliArgs(process.argv);

function getUserFile(filename) {
  return path.join(app.getPath('userData'), filename);
}

function readJsonFile(filename, fallback) {
  try {
    const raw = fs.readFileSync(getUserFile(filename), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? { ...fallback, ...parsed } : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonFile(filename, data) {
  try {
    fs.writeFileSync(getUserFile(filename), JSON.stringify(data, null, 2), 'utf8');
  } catch {
    // Ignore write failures
  }
}

const DEFAULT_PREFS = {
  minimizeToTray: false,
  speakingReminder: true,
};

let userPrefs = DEFAULT_PREFS;

function loadWindowState() {
  const data = readJsonFile('window-state.json', { width: 1360, height: 860, isMaximized: false });
  if (typeof data.width !== 'number' || typeof data.height !== 'number') {
    return { width: 1360, height: 860, isMaximized: false };
  }
  return data;
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed() || examMode) return;
  const isMaximized = mainWindow.isMaximized();
  const bounds = isMaximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
  writeJsonFile('window-state.json', { ...bounds, isMaximized });
}

function isAvernaUrl(urlString) {
  try {
    const u = new URL(urlString);
    return (u.protocol === 'https:' || u.protocol === 'http:') && ALLOWED_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function isAuthHelperUrl(urlString) {
  try {
    const u = new URL(urlString);
    const allowedAuthHosts = ['accounts.google.com', 'oauth.telegram.org', 'github.com'];
    return u.protocol === 'https:' && allowedAuthHosts.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch {
    return false;
  }
}

function safeOpenExternal(urlString) {
  try {
    const u = new URL(urlString);
    if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:') {
      shell.openExternal(urlString);
    }
  } catch {
    // Ignore invalid URL
  }
}

function sendToShell(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function layoutWebView() {
  if (!mainWindow || mainWindow.isDestroyed() || !webView) return;
  if (overlayVisible) {
    webView.setVisible(false);
    webView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    return;
  }
  const [contentWidth, contentHeight] = mainWindow.getContentSize();
  const topOffset = examMode ? EXAM_TITLEBAR_HEIGHT : NORMAL_TITLEBAR_HEIGHT;
  const rightOffset = !examMode && drawerOpen ? STUDY_DRAWER_WIDTH : 0;

  webView.setVisible(true);
  webView.setBounds({
    x: 0,
    y: topOffset,
    width: Math.max(0, contentWidth - rightOffset),
    height: Math.max(0, contentHeight - topOffset),
  });
}

function getShellState() {
  const wc = webView ? webView.webContents : null;
  return {
    appVersion: app.getVersion(),
    url: wc ? wc.getURL() : AVERNA_URL,
    title: (wc && wc.getTitle()) || 'Averna',
    canGoBack: wc && wc.navigationHistory ? wc.navigationHistory.canGoBack() : false,
    canGoForward: wc && wc.navigationHistory ? wc.navigationHistory.canGoForward() : false,
    zoomPercent: Math.round(currentZoom * 100),
    isMaximized: mainWindow ? mainWindow.isMaximized() : false,
    isMac: IS_MAC,
    drawerOpen,
    examMode,
    examHasPin: Boolean(examPin),
    examStartedAt,
    examDurationMin,
    examFocusLosses,
    prefs: userPrefs,
    updateInfo,
  };
}

function pushNavState() {
  sendToShell('shell:nav-state', getShellState());
}

function setOverlay(visible) {
  overlayVisible = Boolean(visible);
  layoutWebView();
}

function setDrawer(open) {
  if (examMode) {
    drawerOpen = false;
  } else {
    drawerOpen = Boolean(open);
  }
  layoutWebView();
  pushNavState();
}

function navigateToPath(subPath) {
  if (!webView) return;
  const target = subPath.startsWith('http') ? subPath : `https://averna.uz${subPath.startsWith('/') ? subPath : '/' + subPath}`;
  if (!isAvernaUrl(target)) return;
  setOverlay(false);
  sendToShell('shell:offline', { offline: false });
  webView.webContents.loadURL(target);
}

function applyZoom(nextZoom) {
  currentZoom = Math.min(1.5, Math.max(0.7, Math.round(nextZoom * 10) / 10));
  if (webView) {
    webView.webContents.setZoomFactor(currentZoom);
  }
  pushNavState();
}

function enterExamModeInternal({
  pin = '',
  strictClose = true,
  protectScreen = true,
  clearClipboard = true,
  durationMin = 0,
  openMockExams = false,
} = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };

  preExamMaximized = mainWindow.isMaximized();
  preExamBounds = preExamMaximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();

  examMode = true;
  drawerOpen = false;
  examPin = String(pin || '').trim();
  examStrictClose = Boolean(strictClose);
  examProtectScreen = Boolean(protectScreen);
  examDurationMin = Number(durationMin) > 0 ? Number(durationMin) : 0;
  examStartedAt = Date.now();
  examFocusLosses = 0;

  if (clearClipboard) {
    try {
      clipboard.clear();
    } catch {
      // Ignore clipboard issues
    }
  }

  // Prevent screen capture/recording in Exam Mode
  try {
    mainWindow.setContentProtection(examProtectScreen);
  } catch {
    // Ignore on unsupported platforms
  }

  // Prevent display from sleeping during exam
  if (powerBlockerId === null) {
    powerBlockerId = powerSaveBlocker.start('prevent-display-sleep');
  }

  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  mainWindow.setFullScreen(true);
  mainWindow.setKiosk(true);

  if (openMockExams && webView) {
    webView.webContents.loadURL('https://averna.uz/learning/mock-exam');
  }

  setOverlay(false);
  layoutWebView();
  pushNavState();
  rebuildTrayMenu();
  return { ok: true };
}

function exitExamModeInternal() {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };

  examMode = false;
  examPin = '';
  examStrictClose = false;
  examProtectScreen = false;
  examStartedAt = null;
  examDurationMin = 0;
  examFocusLosses = 0;

  try {
    mainWindow.setContentProtection(false);
  } catch {
    // Ignore
  }

  if (powerBlockerId !== null && powerSaveBlocker.isStarted(powerBlockerId)) {
    powerSaveBlocker.stop(powerBlockerId);
  }
  powerBlockerId = null;

  mainWindow.setKiosk(false);
  mainWindow.setFullScreen(false);
  mainWindow.setAlwaysOnTop(false);

  if (preExamMaximized) {
    mainWindow.maximize();
  } else if (preExamBounds) {
    mainWindow.setBounds(preExamBounds);
  }

  setOverlay(false);
  layoutWebView();
  pushNavState();
  rebuildTrayMenu();
  return { ok: true };
}

function handleShortcut(event, input) {
  const key = (input.key || '').toLowerCase();
  const ctrl = input.control || input.meta;
  const shift = input.shift;
  const alt = input.alt;

  // Toggle Exam Mode: Ctrl+Shift+E / Cmd+Shift+E
  if (ctrl && shift && key === 'e' && input.type === 'keyDown') {
    event.preventDefault();
    if (examMode) {
      if (!examPin) {
        exitExamModeInternal();
      } else {
        setOverlay(true);
        sendToShell('shell:open-exam-unlock');
      }
    } else {
      setOverlay(true);
      sendToShell('shell:open-exam-setup');
    }
    return;
  }

  // Toggle Study Panel: Ctrl+Shift+N / Cmd+Shift+N (Normal Mode only)
  if (ctrl && shift && key === 'n' && input.type === 'keyDown' && !examMode) {
    event.preventDefault();
    setDrawer(!drawerOpen);
    return;
  }

  // Block DevTools (Windows/Linux + macOS Cmd+Opt+I/J/C)
  if (
    key === 'f12' ||
    (ctrl && shift && (key === 'i' || key === 'j' || key === 'c')) ||
    (IS_MAC && input.meta && alt && (key === 'i' || key === 'j' || key === 'c')) ||
    (ctrl && key === 'u')
  ) {
    event.preventDefault();
    return;
  }

  // Exam Mode strict shortcuts lockdown (Windows + macOS)
  if (examMode && input.type === 'keyDown') {
    const isQuitShortcut =
      (alt && key === 'f4') || (IS_MAC && input.meta && (key === 'q' || key === 'h' || key === 'm'));
    const blockedExamKeys =
      key === 'f5' ||
      key === 'printscreen' ||
      (ctrl && (key === 'r' || key === 'n' || key === 't' || key === 'w' || key === 'p')) ||
      (alt && (key === 'arrowleft' || key === 'arrowright')) ||
      (IS_MAC && input.meta && (key === '[' || key === ']')) ||
      isQuitShortcut;
    if (blockedExamKeys) {
      event.preventDefault();
      if (isQuitShortcut) {
        setOverlay(true);
        sendToShell('shell:open-exam-unlock');
      } else {
        sendToShell('shell:toast', 'Действие заблокировано в Exam Mode');
      }
      return;
    }
  }

  // Zoom shortcuts (both modes for reading comfort)
  if (ctrl && input.type === 'keyDown') {
    if (key === '=' || key === '+') {
      event.preventDefault();
      applyZoom(currentZoom + 0.1);
    } else if (key === '-') {
      event.preventDefault();
      applyZoom(currentZoom - 0.1);
    } else if (key === '0') {
      event.preventDefault();
      applyZoom(1.0);
    }
  }
}

// Semver comparison (e.g. "1.2.0" > "1.1.0")
function isNewerVersion(remoteTag, currentVersion) {
  const clean = (v) =>
    String(v || '')
      .replace(/^v/i, '')
      .split('.')
      .map((n) => parseInt(n, 10) || 0);
  const r = clean(remoteTag);
  const c = clean(currentVersion);
  for (let i = 0; i < 3; i++) {
    if ((r[i] || 0) > (c[i] || 0)) return true;
    if ((r[i] || 0) < (c[i] || 0)) return false;
  }
  return false;
}

async function checkForUpdates(manual = false) {
  try {
    const res = await net.fetch(GITHUB_RELEASES_API, {
      headers: { 'User-Agent': `Averna-Desktop/${app.getVersion()}` },
    });
    if (!res.ok) {
      return { ok: false, hasUpdate: false, message: 'Не удалось проверить обновления' };
    }
    const data = await res.json();
    const latestTag = data.tag_name || '';
    const hasUpdate = isNewerVersion(latestTag, app.getVersion());
    updateInfo = hasUpdate
      ? {
          version: latestTag,
          url: data.html_url || GITHUB_RELEASES_PAGE,
        }
      : null;
    pushNavState();
    return {
      ok: true,
      hasUpdate,
      latestVersion: latestTag,
      url: data.html_url || GITHUB_RELEASES_PAGE,
      message: hasUpdate
        ? `Доступна новая версия ${latestTag}!`
        : manual
          ? `У вас последняя версия (v${app.getVersion()})`
          : '',
    };
  } catch {
    return { ok: false, hasUpdate: false, message: 'Нет соединения для проверки обновлений' };
  }
}

function showNativeNotification(title, body, targetPath = null) {
  if (!Notification.isSupported()) return;
  const n = new Notification({
    title,
    body,
    icon: path.join(__dirname, '../assets/icon.png'),
  });
  n.on('click', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      if (targetPath && !examMode) {
        navigateToPath(targetPath);
      }
    }
  });
  n.show();
}

// Check Fergana time (Asia/Tashkent, UTC+5) every 60s for 18:50 Speaking Club reminder
function startReminderLoop() {
  setInterval(() => {
    if (!userPrefs.speakingReminder || examMode) return;
    try {
      const now = new Date();
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Tashkent',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(now);
      const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
      const todayKey = `${get('year')}-${get('month')}-${get('day')}`;
      const hhmm = `${get('hour')}:${get('minute')}`;
      if (hhmm === '18:50' && lastReminderDate !== todayKey) {
        lastReminderDate = todayKey;
        showNativeNotification(
          '🎤 Speaking Club через 10 минут!',
          'Ежедневная практика Speaking (19:00–21:00) скоро начнётся. Нажмите, чтобы открыть Averna.',
          '/learning/speaking'
        );
      }
    } catch {
      // Ignore timezone formatting errors
    }
  }, 60 * 1000);
}

function rebuildTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    {
      label: 'Открыть Averna',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    { type: 'separator' },
    {
      label: "Today's Session",
      enabled: !examMode,
      click: () => {
        mainWindow?.show();
        navigateToPath('/dashboard');
      },
    },
    {
      label: 'Reading',
      enabled: !examMode,
      click: () => {
        mainWindow?.show();
        navigateToPath('/learning/reading');
      },
    },
    {
      label: 'Writing',
      enabled: !examMode,
      click: () => {
        mainWindow?.show();
        navigateToPath('/learning/writing');
      },
    },
    {
      label: 'Speaking',
      enabled: !examMode,
      click: () => {
        mainWindow?.show();
        navigateToPath('/learning/speaking');
      },
    },
    {
      label: 'Mock Exams',
      enabled: !examMode,
      click: () => {
        mainWindow?.show();
        navigateToPath('/learning/mock-exam');
      },
    },
    {
      label: 'AI Coach',
      enabled: !examMode,
      click: () => {
        mainWindow?.show();
        navigateToPath('/coach');
      },
    },
    { type: 'separator' },
    {
      label: examMode ? '🔓 Выйти из Exam Mode' : '🔒 Включить Exam Mode',
      click: () => {
        if (!mainWindow) return;
        mainWindow.show();
        mainWindow.focus();
        if (examMode) {
          if (!examPin) exitExamModeInternal();
          else {
            setOverlay(true);
            sendToShell('shell:open-exam-unlock');
          }
        } else {
          setOverlay(true);
          sendToShell('shell:open-exam-setup');
        }
      },
    },
    { type: 'separator' },
    {
      label: 'Выйти из Averna',
      click: () => {
        if (examMode && examStrictClose) {
          mainWindow?.show();
          setOverlay(true);
          sendToShell('shell:open-exam-unlock');
          return;
        }
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  try {
    const iconPath = path.join(__dirname, '../assets/logo-small.png');
    const img = nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18 });
    tray = new Tray(img);
    tray.setToolTip('Averna — IELTS Learning Centre');
    tray.on('click', () => {
      if (!mainWindow) return;
      if (mainWindow.isVisible()) {
        mainWindow.focus();
      } else {
        mainWindow.show();
        mainWindow.focus();
      }
    });
    rebuildTrayMenu();
  } catch {
    // Tray optional if OS environment lacks tray support
  }
}

function createWindow() {
  Menu.setApplicationMenu(null);

  userPrefs = readJsonFile('prefs.json', DEFAULT_PREFS);
  const saved = loadWindowState();

  mainWindow = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    x: saved.x,
    y: saved.y,
    minWidth: 960,
    minHeight: 620,
    frame: false,
    titleBarStyle: IS_MAC ? 'hiddenInset' : 'hidden',
    trafficLightPosition: IS_MAC ? { x: 14, y: 13 } : undefined,
    backgroundColor: '#04070d',
    title: 'Averna',
    icon: path.join(__dirname, '../assets/icon.png'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (saved.isMaximized && !cliFlags.exam) {
    mainWindow.maximize();
  }

  mainWindow.loadFile(path.join(__dirname, 'shell.html'));

  webView = new WebContentsView({
    webPreferences: {
      partition: 'persist:averna',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });

  webView.setBackgroundColor('#04070d');
  mainWindow.contentView.addChildView(webView);

  // Microphone & media permissions for IELTS Speaking tests on averna.uz
  const ses = webView.webContents.session;
  ses.setPermissionRequestHandler((wc, permission, callback) => {
    const url = wc.getURL();
    if (isAvernaUrl(url)) {
      const allowed = ['media', 'audioCapture', 'mediaKeySystem', 'clipboard-sanitized-write'];
      if (!examMode) allowed.push('notifications');
      if (allowed.includes(permission)) return callback(true);
    }
    callback(false);
  });

  ses.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
    if (isAvernaUrl(requestingOrigin)) {
      return ['media', 'audioCapture', 'notifications'].includes(permission);
    }
    return false;
  });

  mainWindow.webContents.on('before-input-event', handleShortcut);
  webView.webContents.on('before-input-event', handleShortcut);

  webView.webContents.on('context-menu', (event) => {
    if (examMode) event.preventDefault();
  });

  webView.webContents.setWindowOpenHandler(({ url }) => {
    if (examMode) {
      sendToShell('shell:toast', 'Новые окна заблокированы в Exam Mode');
      return { action: 'deny' };
    }
    if (isAvernaUrl(url)) {
      webView.webContents.loadURL(url);
      return { action: 'deny' };
    }
    safeOpenExternal(url);
    return { action: 'deny' };
  });

  webView.webContents.on('will-navigate', (event, url) => {
    if (isAvernaUrl(url)) return;
    if (examMode) {
      event.preventDefault();
      sendToShell('shell:toast', 'Внешние сайты заблокированы в Exam Mode');
      return;
    }
    if (!isAuthHelperUrl(url)) {
      event.preventDefault();
      safeOpenExternal(url);
    }
  });

  webView.webContents.on('did-start-loading', () => sendToShell('shell:loading', true));
  webView.webContents.on('did-stop-loading', () => {
    sendToShell('shell:loading', false);
    pushNavState();
  });
  webView.webContents.on('did-navigate', () => {
    sendToShell('shell:offline', { offline: false });
    pushNavState();
  });
  webView.webContents.on('did-navigate-in-page', () => pushNavState());
  webView.webContents.on('page-title-updated', () => pushNavState());

  webView.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    setOverlay(true);
    sendToShell('shell:offline', {
      offline: true,
      errorCode,
      errorDescription,
      url: validatedURL,
    });
  });

  // Exam Integrity Guard: detect window focus loss during Exam Mode
  mainWindow.on('blur', () => {
    if (examMode && !overlayVisible && mainWindow && !mainWindow.isDestroyed()) {
      examFocusLosses += 1;
      pushNavState();
      sendToShell('shell:toast', `⚠️ Зафиксирована потеря фокуса (${examFocusLosses})`);
      setTimeout(() => {
        if (examMode && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.focus();
        }
      }, 150);
    }
  });

  mainWindow.on('resize', layoutWebView);
  mainWindow.on('maximize', () => {
    layoutWebView();
    pushNavState();
  });
  mainWindow.on('unmaximize', () => {
    layoutWebView();
    pushNavState();
  });
  mainWindow.on('enter-full-screen', layoutWebView);
  mainWindow.on('leave-full-screen', layoutWebView);

  mainWindow.on('close', (event) => {
    if (examMode && examStrictClose) {
      event.preventDefault();
      setOverlay(true);
      sendToShell('shell:open-exam-unlock');
      return;
    }
    if (!isQuitting && userPrefs.minimizeToTray && tray) {
      event.preventDefault();
      saveWindowState();
      mainWindow.hide();
      return;
    }
    saveWindowState();
  });

  mainWindow.once('ready-to-show', () => {
    layoutWebView();
    mainWindow.show();
    const initialUrl = cliFlags.mock ? 'https://averna.uz/learning/mock-exam' : AVERNA_URL;
    webView.webContents.loadURL(initialUrl);

    if (cliFlags.exam) {
      enterExamModeInternal({
        pin: cliFlags.pin,
        strictClose: true,
        protectScreen: true,
        clearClipboard: true,
        durationMin: cliFlags.timer,
        openMockExams: false,
      });
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    webView = null;
  });
}

// IPC Handlers
ipcMain.handle('window:minimize', () => {
  if (mainWindow && !examMode) mainWindow.minimize();
});

ipcMain.handle('window:toggle-maximize', () => {
  if (!mainWindow || examMode) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
  pushNavState();
});

ipcMain.handle('window:close', () => {
  if (!mainWindow) return;
  if (examMode && examStrictClose) {
    setOverlay(true);
    sendToShell('shell:open-exam-unlock');
    return;
  }
  mainWindow.close();
});

ipcMain.handle('nav:back', () => {
  if (!webView || examMode) return;
  if (webView.webContents.navigationHistory?.canGoBack()) {
    webView.webContents.navigationHistory.goBack();
  }
});

ipcMain.handle('nav:forward', () => {
  if (!webView || examMode) return;
  if (webView.webContents.navigationHistory?.canGoForward()) {
    webView.webContents.navigationHistory.goForward();
  }
});

ipcMain.handle('nav:reload', () => {
  if (!webView) return;
  if (examMode) {
    sendToShell('shell:toast', 'Перезагрузка отключена в Exam Mode');
    return;
  }
  setOverlay(false);
  sendToShell('shell:offline', { offline: false });
  webView.webContents.reload();
});

ipcMain.handle('nav:home', () => {
  if (!webView || examMode) return;
  navigateToPath('/');
});

ipcMain.handle('nav:goto', (_e, subPath) => {
  if (!webView || examMode) return;
  navigateToPath(subPath);
});

ipcMain.handle('nav:retry', () => {
  if (!webView) return;
  setOverlay(false);
  sendToShell('shell:offline', { offline: false });
  const target = webView.webContents.getURL() || AVERNA_URL;
  webView.webContents.loadURL(isAvernaUrl(target) ? target : AVERNA_URL);
});

ipcMain.handle('zoom:step', (_e, delta) => applyZoom(currentZoom + delta));
ipcMain.handle('zoom:reset', () => applyZoom(1.0));
ipcMain.handle('overlay:set', (_e, visible) => setOverlay(visible));
ipcMain.handle('drawer:set', (_e, open) => setDrawer(open));

ipcMain.handle('exam:enter', (_e, opts) => enterExamModeInternal(opts));
ipcMain.handle('exam:exit', (_e, enteredPin) => {
  if (examPin && String(enteredPin || '').trim() !== examPin) {
    return { ok: false, error: 'Неверный PIN-код. Попробуйте ещё раз.' };
  }
  return exitExamModeInternal();
});

ipcMain.handle('shell:get-state', () => getShellState());

ipcMain.handle('notes:load', () => {
  const data = readJsonFile('averna-notes.json', { text: '' });
  return typeof data.text === 'string' ? data.text : '';
});

ipcMain.handle('notes:save', (_e, text) => {
  writeJsonFile('averna-notes.json', { text: String(text || ''), updatedAt: Date.now() });
  return { ok: true };
});

ipcMain.handle('prefs:update', (_e, patch) => {
  userPrefs = { ...userPrefs, ...(patch || {}) };
  writeJsonFile('prefs.json', userPrefs);
  pushNavState();
  return userPrefs;
});

ipcMain.handle('updates:check', (_e, manual) => checkForUpdates(Boolean(manual)));
ipcMain.handle('updates:open', (_e, url) => safeOpenExternal(url || GITHUB_RELEASES_PAGE));

ipcMain.handle('notify:show', (_e, { title, body }) => {
  showNativeNotification(title, body);
});

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on('before-quit', (event) => {
  if (examMode && examStrictClose) {
    event.preventDefault();
    setOverlay(true);
    sendToShell('shell:open-exam-unlock');
    return;
  }
  isQuitting = true;
});

app.whenReady().then(() => {
  createWindow();
  createTray();
  startReminderLoop();
  // Quietly check GitHub Releases 5 seconds after launch
  setTimeout(() => checkForUpdates(false), 5000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else if (mainWindow) {
      mainWindow.show();
    }
  });
});

app.on('window-all-closed', () => {
  if (!IS_MAC) {
    app.quit();
  }
});

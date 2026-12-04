const { app, BrowserWindow, WebContentsView, ipcMain, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');

const IS_MAC = process.platform === 'darwin';
const AVERNA_URL = 'https://averna.uz/';
const ALLOWED_HOSTS = new Set(['averna.uz', 'www.averna.uz']);
const NORMAL_TITLEBAR_HEIGHT = 42;
const EXAM_TITLEBAR_HEIGHT = 36;

// Single instance lock so clicking the icon focuses the open Averna window
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let mainWindow = null;
let webView = null;
let overlayVisible = false;
let examMode = false;
let examPin = '';
let examStrictClose = true;
let examStartedAt = null;
let preExamBounds = null;
let preExamMaximized = false;
let currentZoom = 1.0;

function getStateFile() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState() {
  try {
    const raw = fs.readFileSync(getStateFile(), 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data.width === 'number' && typeof data.height === 'number') {
      return data;
    }
  } catch {
    // Use defaults
  }
  return { width: 1360, height: 860, isMaximized: false };
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed() || examMode) return;
  try {
    const isMaximized = mainWindow.isMaximized();
    const bounds = isMaximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    fs.writeFileSync(
      getStateFile(),
      JSON.stringify({ ...bounds, isMaximized }, null, 2),
      'utf8'
    );
  } catch {
    // Ignore write errors
  }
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
    const allowedAuthHosts = [
      'accounts.google.com',
      'oauth.telegram.org',
      'github.com',
    ];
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
  webView.setVisible(true);
  webView.setBounds({
    x: 0,
    y: topOffset,
    width: Math.max(0, contentWidth),
    height: Math.max(0, contentHeight - topOffset),
  });
}

function pushNavState() {
  if (!webView) return;
  const wc = webView.webContents;
  sendToShell('shell:nav-state', {
    url: wc.getURL(),
    title: wc.getTitle() || 'Averna',
    canGoBack: wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack(),
    canGoForward: wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward(),
    zoomPercent: Math.round(currentZoom * 100),
    isMaximized: mainWindow ? mainWindow.isMaximized() : false,
    isMac: IS_MAC,
    examMode,
    examHasPin: Boolean(examPin),
    examStartedAt,
  });
}

function handleShortcut(event, input) {
  const key = (input.key || '').toLowerCase();
  const ctrl = input.control || input.meta;
  const shift = input.shift;
  const alt = input.alt;

  // Toggle / request Exam Mode with Ctrl+Shift+E from anywhere (shell or webView)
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
    const isQuitShortcut = (alt && key === 'f4') || (IS_MAC && input.meta && (key === 'q' || key === 'h' || key === 'm'));
    const blockedExamKeys =
      key === 'f5' ||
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

  // Zoom shortcuts (work in both modes for reading comfort!)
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

function applyZoom(nextZoom) {
  currentZoom = Math.min(1.5, Math.max(0.7, Math.round(nextZoom * 10) / 10));
  if (webView) {
    webView.webContents.setZoomFactor(currentZoom);
  }
  pushNavState();
}

function setOverlay(visible) {
  overlayVisible = Boolean(visible);
  layoutWebView();
}

function enterExamModeInternal({ pin = '', strictClose = true, openMockExams = false } = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };

  preExamMaximized = mainWindow.isMaximized();
  preExamBounds = preExamMaximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();

  examMode = true;
  examPin = String(pin || '').trim();
  examStrictClose = Boolean(strictClose);
  examStartedAt = Date.now();

  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  mainWindow.setFullScreen(true);
  mainWindow.setKiosk(true);

  if (openMockExams && webView) {
    webView.webContents.loadURL('https://averna.uz/learning/mock-exam');
  }

  setOverlay(false);
  layoutWebView();
  pushNavState();
  return { ok: true };
}

function exitExamModeInternal() {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };

  examMode = false;
  examPin = '';
  examStrictClose = false;
  examStartedAt = null;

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
  return { ok: true };
}

function createWindow() {
  Menu.setApplicationMenu(null);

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

  if (saved.isMaximized) {
    mainWindow.maximize();
  }

  mainWindow.loadFile(path.join(__dirname, 'shell.html'));

  // Create WebContentsView for averna.uz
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

  // Allow microphone & media permissions for IELTS Speaking tests on averna.uz
  const ses = webView.webContents.session;
  ses.setPermissionRequestHandler((wc, permission, callback) => {
    const url = wc.getURL();
    if (isAvernaUrl(url)) {
      const allowed = ['media', 'audioCapture', 'mediaKeySystem', 'clipboard-sanitized-write'];
      if (!examMode) {
        allowed.push('notifications');
      }
      if (allowed.includes(permission)) {
        return callback(true);
      }
    }
    callback(false);
  });

  ses.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
    if (isAvernaUrl(requestingOrigin)) {
      return ['media', 'audioCapture', 'notifications'].includes(permission);
    }
    return false;
  });

  // Keyboard shortcuts & Exam Mode lockdown on both shell and webView
  mainWindow.webContents.on('before-input-event', handleShortcut);
  webView.webContents.on('before-input-event', handleShortcut);

  // Context menu lockdown in Exam Mode (keeps left-click highlighting intact)
  webView.webContents.on('context-menu', (event) => {
    if (examMode) {
      event.preventDefault();
    }
  });

  // Popup / new window control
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

  // Navigation guard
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

  // Loading & navigation indicators
  webView.webContents.on('did-start-loading', () => {
    sendToShell('shell:loading', true);
  });

  webView.webContents.on('did-stop-loading', () => {
    sendToShell('shell:loading', false);
    pushNavState();
  });

  webView.webContents.on('did-navigate', () => {
    sendToShell('shell:offline', { offline: false });
    pushNavState();
  });

  webView.webContents.on('did-navigate-in-page', () => {
    pushNavState();
  });

  webView.webContents.on('page-title-updated', () => {
    pushNavState();
  });

  // Offline / network error handling (ignore ERR_ABORTED = -3)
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

  // Window layout & close protection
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
    saveWindowState();
  });

  mainWindow.once('ready-to-show', () => {
    layoutWebView();
    mainWindow.show();
    webView.webContents.loadURL(AVERNA_URL);
  });

  // Clean up on closed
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
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow.maximize();
  }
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
  if (!webView) return;
  if (examMode) return;
  setOverlay(false);
  sendToShell('shell:offline', { offline: false });
  webView.webContents.loadURL(AVERNA_URL);
});

ipcMain.handle('nav:retry', () => {
  if (!webView) return;
  setOverlay(false);
  sendToShell('shell:offline', { offline: false });
  const target = webView.webContents.getURL() || AVERNA_URL;
  webView.webContents.loadURL(isAvernaUrl(target) ? target : AVERNA_URL);
});

ipcMain.handle('zoom:step', (_e, delta) => {
  applyZoom(currentZoom + delta);
});

ipcMain.handle('zoom:reset', () => {
  applyZoom(1.0);
});

ipcMain.handle('overlay:set', (_e, visible) => {
  setOverlay(visible);
});

ipcMain.handle('exam:enter', (_e, opts) => {
  return enterExamModeInternal(opts);
});

ipcMain.handle('exam:exit', (_e, enteredPin) => {
  if (examPin && String(enteredPin || '').trim() !== examPin) {
    return { ok: false, error: 'Неверный PIN-код. Попробуйте ещё раз.' };
  }
  return exitExamModeInternal();
});

ipcMain.handle('shell:get-state', () => {
  return {
    examMode,
    examHasPin: Boolean(examPin),
    examStartedAt,
    zoomPercent: Math.round(currentZoom * 100),
    isMaximized: mainWindow ? mainWindow.isMaximized() : false,
    isMac: IS_MAC,
  };
});

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.on('before-quit', (event) => {
  if (examMode && examStrictClose) {
    event.preventDefault();
    setOverlay(true);
    sendToShell('shell:open-exam-unlock');
  }
});

app.whenReady().then(() => {
  createWindow();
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

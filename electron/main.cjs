// Electron main process: window, secure token storage and network transport.
// All Yandex requests go through here so the renderer is not limited by CORS
// and the OAuth token never has to live in page JavaScript.
const { app, BrowserWindow, ipcMain, safeStorage, session, shell, nativeTheme } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const desktop = require('./desktop.cjs');
const updater = require('./updater.cjs');
const hotkeys = require('./hotkeys.cjs');
const { setupLan } = require('./lan.cjs');
const { setupTogether } = require('./together.cjs');
const { requestLimit, fetchBytes } = require('./fetching.cjs');

// A portable audit build must never adopt the installed player's data or own its links.
const preview = app.isPackaged && require('../package.json').oniPreview === true;
// The app was called Wave before it became Oni; keep its data folder so the sign-in,
// history and settings survive the rename.
app.setPath('userData', preview ? path.join(app.getPath('appData'), 'Oni Preview') : process.env.WAVE_USER_DATA || path.join(app.getPath('appData'), 'Wave'));
// Automated UI test: silent, and the renderer won't send wave feedback to the real account.
const TEST_MODE = process.env.WAVE_E2E === '1';
if (TEST_MODE) app.commandLine.appendSwitch('mute-audio');

// Must match build.appId so the taskbar ties the window to the installed shortcut.
if (process.platform === 'win32') app.setAppUserModelId(preview ? 'local.wave.preview' : 'local.wave.player');

// In-memory session (no "persist:" prefix): Yandex cookies never reach the disk.
const LOGIN_PARTITION = 'yandex-login';
const OAUTH_CLIENT_ID = '23cabbbdc6cd418abb4b39c32c41195d'; // official Yandex Music client
/** Oni's own app at oauth.yandex.ru (made by the user): only its folder on Yandex Disk, for the shared history. */
const DISK_CLIENT_ID = 'e3a9ad75307d4369a7b9250d0be40af2';
const DEFAULT_CLIENT = 'YandexMusicAndroid/24023621';

let mainWindow = null;
let token = null;
let diskToken = null;
/** Tests only: '1' fails requests immediately, 'stall' leaves the account check pending. */
const testNetwork = TEST_MODE && process.env.WAVE_E2E_OFFLINE;
let networkDown = testNetwork === 'stall' ? 'stall' : testNetwork === '1';

// ------------------------------------------------------------------ error log

const LOG_LIMIT = 1024 * 1024;
const logDir = () => path.join(app.getPath('userData'), 'logs');
const logFile = () => path.join(logDir(), 'wave.log');

function writeLog(level, source, message) {
  try {
    fs.mkdirSync(logDir(), { recursive: true });
    const file = logFile();
    // Keep one previous file so the log never grows without bound.
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_LIMIT) fs.renameSync(file, path.join(logDir(), 'wave.old.log'));
    fs.appendFileSync(file, `${new Date().toISOString()} [${level}] ${source}: ${String(message).slice(0, 8000)}\n`);
  } catch {
    /* logging must never take the app down */
  }
}

desktop.setLogger((level, message) => writeLog(level, 'shell', message));
process.on('uncaughtException', (e) => writeLog('error', 'main', e?.stack || e));
process.on('unhandledRejection', (e) => writeLog('error', 'main', e?.stack || e));

// ---------------------------------------------------------------- token store

const tokenFile = () => path.join(app.getPath('userData'), 'token.bin');

function loadToken() {
  try {
    const raw = fs.readFileSync(tokenFile());
    token = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : raw.toString('utf8');
  } catch {
    // Development and tests only: an installed app always signs in through Yandex,
    // so whoever runs it uses their own account and "Sign out" really signs out.
    token = (!app.isPackaged && process.env.YANDEX_MUSIC_TOKEN) || null;
  }
}

function saveToken(value) {
  token = value;
  if (!value) {
    fs.rmSync(tokenFile(), { force: true });
    // Forget the Yandex web session too, or the next sign-in silently reuses the same account.
    session.fromPartition(LOGIN_PARTITION).clearStorageData().catch(() => {});
    return;
  }
  const data = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(value) : Buffer.from(value, 'utf8');
  fs.writeFileSync(tokenFile(), data);
}

// Yandex Disk (src/sync): a token of its own, kept the same way.
const diskTokenFile = () => path.join(app.getPath('userData'), 'disk-token.bin');

function loadDiskToken() {
  // The development token can point to the live archive. Even an isolated end-to-end
  // run may publish audio, so require a separate test account and a disposable profile.
  if (TEST_MODE) {
    diskToken = (!app.isPackaged && process.env.WAVE_USER_DATA && process.env.ONI_TEST_DISK_TOKEN) || null;
    return;
  }
  try {
    const raw = fs.readFileSync(diskTokenFile());
    diskToken = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : raw.toString('utf8');
  } catch {
    diskToken = (!app.isPackaged && process.env.YANDEX_DISK_TOKEN) || null;
  }
}

function saveDiskToken(value) {
  diskToken = value;
  if (!value) return fs.rmSync(diskTokenFile(), { force: true });
  fs.writeFileSync(diskTokenFile(), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(value) : Buffer.from(value, 'utf8'));
}

// ------------------------------------------------------------------ transport

function needsAuth(url) {
  const host = new URL(url).hostname;
  return host === 'api.music.yandex.net' || host.endsWith('.music.yandex.net') || host.endsWith('.music.yandex.ru');
}

async function request(req) {
  const url = new URL(req.url);
  // A connected device with a silent account server must still be able to open its downloads.
  if (networkDown === 'stall' && url.pathname === '/account/status') return new Promise(() => {});
  if (networkDown) throw new TypeError('fetch failed');
  for (const [k, v] of Object.entries(req.query || {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const headers = { ...req.headers };
  if (needsAuth(url.href)) {
    if (token) headers.Authorization = `OAuth ${token}`;
    headers['X-Yandex-Music-Client'] ??= DEFAULT_CLIENT;
  } else if (url.hostname === 'cloud-api.yandex.net' && diskToken) headers.Authorization = `OAuth ${diskToken}`;

  let body;
  if (req.form) {
    body = new URLSearchParams();
    for (const [k, v] of Object.entries(req.form)) body.set(k, String(v));
  } else if (req.json !== undefined) {
    body = JSON.stringify(req.json);
    headers['Content-Type'] = 'application/json';
  } else if (req.body !== undefined) {
    body = req.body;
  } else if (req.multipart) {
    const { field, filename, contentType, data } = req.multipart;
    body = new FormData();
    body.set(field, new Blob([data], { type: contentType }), filename);
  }

  const method = req.method || (body ? 'POST' : 'GET');
  // A read not answered (the connection dropped: "fetch failed") is tried twice more — through a VPN
  // Yandex's servers now and then drop one (the user's picture of a friend's uploads, 27.10.2026).
  // A write is not: it may have been done.
  let resp;
  let text;
  for (let i = 1; ; i++) {
    try {
      // One limit for the answer and its reading.
      resp = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(requestLimit(url.href, body !== undefined)) });
      text = await resp.text();
      break;
    } catch (e) {
      // Silence was waited for long enough already: not twice more.
      if (method === 'GET' && i < 3 && !networkDown && e?.name !== 'TimeoutError') continue;
      throw e;
    }
  }
  let data = text;
  if (req.responseType !== 'text') {
    try {
      data = JSON.parse(text);
    } catch {
      /* keep text */
    }
  }
  return { status: resp.status, ok: resp.ok, data };
}

// ---------------------------------------------------------------- OAuth login

/**
 * lang: the interface language ('ru' | 'en'); the Yandex sign-in page follows it, not the system's.
 * The same window gives the Disk token, with Oni's own client and its own store.
 */
function login(lang, clientId = OAUTH_CLIENT_ID, save = saveToken) {
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      width: 480,
      height: 720,
      parent: mainWindow,
      modal: true,
      title: 'Вход в Яндекс',
      backgroundColor: '#111',
      autoHideMenuBar: true,
      webPreferences: { partition: LOGIN_PARTITION },
    });
    const language = lang === 'en' ? 'en-US,en;q=0.9' : 'ru-RU,ru;q=0.9';
    win.webContents.session.webRequest.onBeforeSendHeaders((details, callback) => {
      callback({ requestHeaders: { ...details.requestHeaders, 'Accept-Language': language } });
    });
    let done = false;
    const check = (target) => {
      const m = /[#&?]access_token=([^&]+)/.exec(target);
      if (m && !done) {
        done = true;
        save(decodeURIComponent(m[1]));
        resolve(true);
        win.close();
      }
    };
    for (const ev of ['will-redirect', 'will-navigate', 'did-navigate', 'did-navigate-in-page']) {
      win.webContents.on(ev, (_e, target) => check(target));
    }
    win.on('closed', () => !done && resolve(false));
    win.loadURL(`https://oauth.yandex.ru/authorize?response_type=token&client_id=${clientId}`);
  });
}

// ---------------------------------------------------------------------- window

// Native caption buttons are drawn on top of the page and do not inherit its CSS.
const caption = (light) => ({ color: '#00000000', symbolColor: light ? '#0d0c0c' : '#e8e8f0', height: 44 });
ipcMain.on('wave:shell:light-theme', (event, light) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
  nativeTheme.themeSource = light === true ? 'light' : 'dark';
  mainWindow.setTitleBarOverlay(caption(light === true));
});

function createWindow() {
  nativeTheme.themeSource = 'dark';
  mainWindow = new BrowserWindow({
    ...desktop.windowBounds({ width: 1320, height: 840 }),
    minWidth: 960,
    minHeight: 620,
    title: 'Oni',
    show: false,
    backgroundColor: '#00000000',
    backgroundMaterial: 'acrylic',
    titleBarStyle: 'hidden',
    titleBarOverlay: caption(false),
    icon: desktop.asset('icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  desktop.attachWindow(mainWindow);
  // Started with Windows: it stays in the tray until opened from there.
  mainWindow.once('ready-to-show', () => !desktop.startedHidden && mainWindow.show());
  // A crashed renderer leaves an empty see-through window: log it and load the page again.
  // Crashing again and again, it waits longer each time (up to a minute): loaded again at once, a page
  // that crashes at its start kept the computer busy doing only that.
  let crashes = 0;
  let crashedAt = 0;
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    writeLog('error', 'renderer', `process gone: ${details.reason} (exit ${details.exitCode})`);
    if (details.reason === 'clean-exit' || mainWindow.isDestroyed()) return;
    crashes = Date.now() - crashedAt > 5 * 60_000 ? 1 : crashes + 1;
    crashedAt = Date.now();
    setTimeout(() => !mainWindow.isDestroyed() && mainWindow.webContents.reload(), crashes === 1 ? 0 : Math.min(60_000, 1000 * 2 ** crashes));
  });
  mainWindow.on('unresponsive', () => writeLog('warn', 'renderer', 'window is not responding'));
  desktop.keepHome(mainWindow.webContents);
  if (process.env.VITE_DEV_URL) mainWindow.loadURL(process.env.VITE_DEV_URL);
  else mainWindow.loadFile(desktop.renderer);
}

/**
 * Yandex's audio CDN sends no CORS headers, and Web Audio (the equalizer) only hears a
 * cross-origin stream when it is CORS-enabled — otherwise it gets silence. Add the header
 * to those responses; the page loads audio with crossOrigin="anonymous".
 */
function allowAudioAnalysis() {
  const filter = { urls: ['https://*.strm.yandex.net/*', 'https://*.strm.yandex.ru/*', 'https://*.storage.yandex.net/*'] };
  session.defaultSession.webRequest.onHeadersReceived(filter, (details, callback) => {
    const headers = { ...details.responseHeaders };
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'access-control-allow-origin')) headers['Access-Control-Allow-Origin'] = ['*'];
    callback({ responseHeaders: headers });
  });
}

// ------------------------------------------------------------ offline files

// Downloaded tracks (src/player/offline.ts): encrypted by the page, kept here.
const offlineDir = () => path.join(app.getPath('userData'), 'offline');
function offlinePath(name) {
  // Only our own "<track id>.oni" files and their covers ("<track id>.jpg"): nothing like "../x"
  // gets out of the folder.
  if (!/^[\w-]+\.(oni|jpg)$/.test(String(name))) throw new Error('bad file name');
  return path.join(offlineDir(), name);
}

ipcMain.handle('wave:files:write', async (_e, name, data) => {
  await fs.promises.mkdir(offlineDir(), { recursive: true });
  // Whole or not at all: a write cut short (Oni closed, the disk full) never leaves half a file under
  // the real name.
  const target = offlinePath(name);
  const part = `${target}.part`;
  await fs.promises.writeFile(part, Buffer.from(data));
  await fs.promises.rename(part, target);
});
ipcMain.handle('wave:files:read', async (_e, name) => {
  const b = await fs.promises.readFile(offlinePath(name));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
});
ipcMain.handle('wave:files:remove', (_e, name) => fs.promises.rm(offlinePath(name), { force: true }));
ipcMain.handle('wave:files:list', async () => {
  // No folder yet is no files; a folder that could not be read is an error, not "no files".
  const names = await fs.promises.readdir(offlineDir()).catch((e) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  // What a write cut short left, and a file removed meanwhile, are not in the list.
  const found = await Promise.all(
    names.map(async (name) => {
      const full = path.join(offlineDir(), name);
      if (name.endsWith('.part')) {
        await fs.promises.rm(full, { force: true }).catch(() => {});
        return null;
      }
      const stat = await fs.promises.stat(full).catch((e) => {
        if (e.code === 'ENOENT') return null;
        throw e;
      });
      return stat && { name, size: stat.size };
    }),
  );
  return found.filter(Boolean);
});
ipcMain.handle('wave:fetch-bytes', async (_e, url) => {
  if (networkDown) throw new TypeError('fetch failed');
  if (new URL(url).protocol !== 'https:') throw new Error('https only');
  // A server not reached is tried twice more: through a VPN some of Yandex's are now and then
  // (27.10.2026); an answer, even a refusal, is final.
  for (let i = 1; ; i++) {
    try {
      return await fetchBytes(url);
    } catch (e) {
      if (!e?.answered && e?.name !== 'TimeoutError' && i < 3 && !networkDown) continue;
      throw e;
    }
  }
});
// Tests only: requests fail as with no network, to check the offline mode.
ipcMain.on('wave:test:network', (_e, up) => {
  if (TEST_MODE) networkDown = !up;
});

ipcMain.handle('ym:request', (_e, req) => request(req));
ipcMain.handle('ym:token:has', () => Boolean(token));
ipcMain.on('wave:test-mode', (e) => (e.returnValue = TEST_MODE));
ipcMain.handle('ym:token:set', (_e, value) => saveToken(value ? String(value).trim() : null));
ipcMain.handle('ym:login', (_e, lang) => login(lang));
ipcMain.handle('disk:token:has', () => Boolean(diskToken));
ipcMain.handle('disk:token:set', (_e, value) => saveDiskToken(value ? String(value).trim() : null));
ipcMain.handle('disk:login', (_e, lang) => login(lang, DISK_CLIENT_ID, saveDiskToken));
setupLan(() => mainWindow, { testMode: TEST_MODE, writeLog });
setupTogether(() => mainWindow, { testMode: TEST_MODE, writeLog });
ipcMain.on('wave:log', (_e, entry) => writeLog(entry?.level || 'error', entry?.source || 'ui', entry?.message));
ipcMain.handle('wave:logs:open', () => {
  if (!fs.existsSync(logFile())) writeLog('info', 'main', 'log opened');
  return shell.openPath(logFile());
});

// oni:// links ("Share" gives a web page that opens them, src/ui/links.ts): a browser starts Oni with
// the link as an argument. The first start keeps it until the page asks; a second start, while Oni
// runs, hands it over and quits (single instance).
const linkIn = (argv) => argv.find((a) => /^oni:/i.test(a)) || null;
let launchLink = linkIn(process.argv);
// The text fields' own menu (src/ui/editMenu.ts): Electron has none, and without a keyboard nothing
// could be pasted. The page's own commands, as Ctrl+X/C/V/A do them.
ipcMain.on('wave:edit', (e, action) => {
  if (['cut', 'copy', 'paste', 'selectAll'].includes(action)) e.sender[action]();
});
ipcMain.handle('wave:link:take', () => {
  const link = launchLink;
  launchLink = null;
  return link;
});
/** The scheme belongs to this Oni: the installer registers it too ("protocols" in package.json), the
 * portable one has only this; the last Oni started gets the links. Not from a dev or test run.
 * The portable one unpacks itself whole on every start (13-16 s before a link got to the running Oni,
 * the user): while it runs, links go to its unpacked copy, which only hands them over; when it quits
 * (the copy is deleted then), back to the portable file. */
const portable = process.env.PORTABLE_EXECUTABLE_FILE;
function registerLinks(running) {
  if (!app.isPackaged || TEST_MODE || preview) return;
  app.setAsDefaultProtocolClient('oni', portable && !running ? portable : process.execPath, []);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    desktop.showWindow();
    const link = linkIn(argv);
    if (link && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('wave:link', link);
  });
  app.whenReady().then(() => {
    registerLinks(true);
    allowAudioAnalysis();
    loadToken();
    loadDiskToken();
    createWindow();
    hotkeys.init(desktop.command, (level, message) => writeLog(level, 'hotkeys', message));
    updater.init(
      (level, message) => writeLog(level, 'update', message),
      (state) => mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.send('wave:update', state),
    );
  });
  app.on('window-all-closed', () => app.quit());
  if (portable) app.on('will-quit', () => registerLinks(false));
}

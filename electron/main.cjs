"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, net, protocol, screen, shell, Tray } = require("electron");
const { execFile } = require("node:child_process");
const { scanInstalledPrograms, uninstall } = require("./registry.cjs");
const { DESCRIPTIONS, REPO_ALLOWLIST, mergeWithCatalog } = require("./catalog.cjs");
const { attachIcons, CACHE_VERSION: ICON_CACHE_VERSION } = require("./icons.cjs");
const { overrideKeyFor, migrateOverrides, screenshotFileName } = require("./overrideKeys.cjs");

const MEDIA_SCHEME = "appdeck-media";
const MEDIA_HOST = "screenshots";
const MAX_DESCRIPTION_LENGTH = 4000;
const MAX_SCREENSHOT_BYTES = 25 * 1024 * 1024;
const SCREENSHOT_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
/** data:image/png;base64,... — the only clipboard payload the paste handler accepts. */
const CLIPBOARD_DATA_URL = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/;
const UNINSTALL_POLL_INTERVAL_MS = 2000;
const UNINSTALL_POLL_TIMEOUT_MS = 90_000;
const NOT_IN_INDEX = "Программа не найдена в индексе. Обновите индекс.";

// The dev renderer runs on http://localhost, where Chromium blocks file:// images.
// Screenshots are served through this scheme instead; webSecurity stays enabled.
protocol.registerSchemesAsPrivileged([
  { scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true } },
]);

/* ------------------------------------------------------------------ */
/* Launch target resolution                                            */
/* ------------------------------------------------------------------ */

/** Resolves a launchable executable from whatever the registry gave us. */
async function resolveLaunchTarget(program) {
  const candidates = [];

  // 1. Executable from the index; strip ",0" icon index from DisplayIcon-derived paths.
  if (typeof program.executable === "string" && program.executable.trim()) {
    candidates.push(program.executable.replace(/,\s*\d+\s*$/, ""));
  }

  // 2. Install location: if it is a folder, find the exe inside (up to 2 levels).
  if (typeof program.installLocation === "string" && program.installLocation.trim()) {
    const base = program.installLocation;
    let stat = null;
    try { stat = await fs.promises.stat(base); } catch { /* gone */ }

    if (stat?.isFile()) {
      candidates.push(base);
    } else if (stat?.isDirectory()) {
      const exes = [];
      const skip = new Set(["uninstall", "uninst", "resources", "locales", "drivers",
        "redist", "runtimes", "eula", "help", "plugins", "bin64-old"]);
      const looksLikeLauncher = (p) => {
        const name = path.basename(p).toLowerCase();
        if (/unins|uninstall|setup|installer|update|crash|elevat|vc_redist/.test(name)) return false;
        return true;
      };
      const scan = async (dir, depth) => {
        if (depth > 2 || exes.length > 100) return;
        let items;
        try { items = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const item of items) {
          const full = path.join(dir, item.name);
          if (item.isDirectory()) {
            if (!skip.has(item.name.toLowerCase())) await scan(full, depth + 1);
          } else if (item.name.toLowerCase().endsWith(".exe")) {
            exes.push(full);
          }
        }
      };
      await scan(base, 0);

      if (exes.length) {
        // Prefer an exe whose name resembles the folder or the program name; never an uninstaller.
        const good = exes.filter(looksLikeLauncher);
        const pool = good.length ? good : exes;
        const stem = path.basename(base).toLowerCase().replace(/[^a-zа-я0-9]/gi, "");
        const stemMatch = pool.find((p) => path.basename(p).toLowerCase().includes(stem.slice(0, 6)));
        const nameStem = String(program.name ?? "").toLowerCase().replace(/[^a-zа-я0-9]/gi, "");
        const nameMatch = pool.find((p) => path.basename(p).toLowerCase().includes(nameStem.slice(0, 6)));
        candidates.push(nameMatch ?? stemMatch ?? pool[0]);
      }
    }
  }

  for (const candidate of candidates) {
    try {
      const stat = await fs.promises.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch { /* try next */ }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* MSI + Start Menu fallbacks                                          */
/* ------------------------------------------------------------------ */

/** Cache of MSI fallback lookups keyed by product code: rescan must stay fast. */
const MSI_INFO_CACHE = new Map();

/** Pulls the {GUID} product code out of "MsiExec.exe /X{GUID}". */
function msiProductCode(program) {
  const match = /MsiExec\.exe\s+\/[XIN]\s*\{([0-9A-Fa-f-]{36})\}/i.exec(String(program.uninstallString ?? ""));
  return match ? "{" + match[1] + "}" : null;
}

/** Asks Windows Installer where the product was installed. Empty string on any failure. */
function msiInstallLocation(productCode) {
  return new Promise((resolve) => {
    const script = "(New-Object -ComObject WindowsInstaller.Installer).ProductInfo('" + productCode + "','InstallLocation')";
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 15_000, windowsHide: true },
      (error, stdout) => resolve(error ? "" : String(stdout ?? "").trim()));
  });
}

function normalizeName(value) {
  return String(value ?? "").toLowerCase().replace(/[^a-zа-я0-9]/gi, "");
}

/**
 * Finds a Start Menu shortcut whose name resembles the program name.
 * Returns { target, cwd }: the target exe (only when it is a real app, not a
 * shim or an MSI icon stub) and the shortcut's working directory, which for
 * MSI-installed apps points at the actual application folder.
 */
async function findShortcutTarget(programName) {
  const roots = [
    process.env.APPDATA ? path.join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs") : null,
    process.env.PROGRAMDATA ? path.join(process.env.PROGRAMDATA, "Microsoft", "Windows", "Start Menu", "Programs") : null,
  ].filter(Boolean);
  const stem = normalizeName(programName).slice(0, 8);
  if (!stem) return null;

  const links = [];
  const scan = async (dir, depth) => {
    if (depth > 3 || links.length > 200) return;
    let items;
    try { items = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const item of items) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) await scan(full, depth + 1);
      else if (item.name.toLowerCase().endsWith(".lnk")) links.push(full);
    }
  };
  for (const root of roots) await scan(root, 0);

  const matches = links.filter((link) => {
    if (/unins|uninstall/i.test(link)) return false;
    const base = normalizeName(path.basename(link, ".lnk"));
    // A non-latin shortcut name normalizes to "": it must never match everything.
    if (!base) return false;
    if (base === stem) return true;
    // Substring matching only for reasonably long names ("A" would match every app).
    return base.length >= 4 && (base.includes(stem) || stem.includes(base));
  });

  // Icon stubs and shims live under the Windows folder and must not become the app executable.
  const isSystemPath = (value) => {
    const windowsDir = process.env.WINDIR || process.env.SystemRoot || "C:\\Windows";
    return String(value ?? "").toLowerCase().startsWith(windowsDir.toLowerCase());
  };

  let cwd = null;
  for (const link of matches) {
    try {
      const shortcut = shell.readShortcutLink(link);
      if (!cwd && shortcut.cwd && fs.existsSync(shortcut.cwd)) cwd = shortcut.cwd;
      const target = shortcut.target;
      if (target && target.toLowerCase().endsWith(".exe") && fs.existsSync(target) && !isSystemPath(target)) {
        return { target, cwd: shortcut.cwd ?? cwd };
      }
    } catch { /* broken or non-file shortcut */ }
  }
  return cwd ? { target: null, cwd } : null;
}

/**
 * MSI-registered programs often have no InstallLocation/executable in the uninstall key.
 * Asks Windows Installer for the real folder, then falls back to the Start Menu shortcut
 * (its working directory included: MSI shortcuts point at icon stubs but know the app folder).
 * Results are cached: the answers never change between rescans.
 */
async function enrichMissingPaths(programs) {
  for (const program of programs) {
    const hasLocation = typeof program.installLocation === "string" && program.installLocation.trim();
    const hasExecutable = typeof program.executable === "string" && program.executable.trim();
    if (hasLocation && hasExecutable) continue;
    const code = msiProductCode(program);
    if (!code) continue;

    let info = MSI_INFO_CACHE.get(code);
    if (!info) {
      info = { location: await msiInstallLocation(code), shortcut: null };
      if (!info.location) info.shortcut = await findShortcutTarget(program.name);
      MSI_INFO_CACHE.set(code, info);
    }
    const shortcut = info.shortcut;
    if (!hasLocation && info.location && fs.existsSync(info.location)) {
      program.installLocation = info.location;
    } else if (!hasLocation && shortcut?.cwd && fs.existsSync(shortcut.cwd)) {
      program.installLocation = shortcut.cwd;
    }
    if (!hasExecutable && shortcut?.target && fs.existsSync(shortcut.target)) {
      program.executable = shortcut.target;
    }
  }
  return programs;
}
let mainWindow = null;
let quickWindow = null;
let tray = null;
/** Last scan result. Every IPC handler validates requests against this list. */
let lastScan = [];
/** Lazy cache of overrides.json: { [programId]: { description?, screenshot? } }. */
let overridesCache = null;
const uninstallWatchers = new Set();

/* ------------------------------------------------------------------ */
/* User overrides (description + screenshot) stored in userData        */
/* ------------------------------------------------------------------ */

function overridesFile() {
  return path.join(app.getPath("userData"), "overrides.json");
}

function screenshotsDir() {
  return path.join(app.getPath("userData"), "screenshots");
}

function sanitizeOverrides(data) {
  const clean = Object.create(null);
  if (!data || typeof data !== "object" || Array.isArray(data)) return clean;
  for (const [programId, value] of Object.entries(data)) {
    if (!value || typeof value !== "object") continue;
    const entry = {};
    if (typeof value.description === "string" && value.description.trim()) {
      entry.description = value.description.slice(0, MAX_DESCRIPTION_LENGTH);
    }
    if (typeof value.screenshot === "string" && value.screenshot) {
      entry.screenshot = path.basename(value.screenshot);
    }
    if (Object.keys(entry).length > 0) clean[programId] = entry;
  }
  return clean;
}

function loadOverrides() {
  if (overridesCache) return overridesCache;
  const file = overridesFile();
  let raw = null;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    // No file yet: first run.
  }
  if (raw === null) {
    overridesCache = Object.create(null);
    return overridesCache;
  }
  try {
    overridesCache = sanitizeOverrides(JSON.parse(raw));
  } catch {
    // Broken JSON must not crash the app. Keep the file aside so nothing is lost silently.
    try {
      fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    } catch {
      // Ignore: the next save replaces the file anyway.
    }
    overridesCache = Object.create(null);
  }
  return overridesCache;
}

/** Atomic save: write a temp file next to the target, then rename over it. */
function saveOverrides() {
  const file = overridesFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(loadOverrides(), null, 2)}\n`, "utf8");
  fs.renameSync(temporary, file);
}

/**
 * Applies a change to one record and persists it; rolls the cache back on failure.
 * `key` is overrideKeyFor(program): the registry key, or the name-based id as a fallback.
 */
function commitOverride(key, mutate) {
  const overrides = loadOverrides();
  const previous = overrides[key];
  const next = { ...(previous ?? {}) };
  mutate(next);
  if (Object.keys(next).length > 0) overrides[key] = next;
  else delete overrides[key];
  try {
    saveOverrides();
  } catch (error) {
    if (previous) overrides[key] = previous;
    else delete overrides[key];
    throw error;
  }
}

/**
 * Old versions stored edits under the name-based program id. Moves them to the registry key
 * (matched by name), deletes the old records and saves once. Runs on every scan; after the
 * first one there is nothing left to move.
 */
function migrateLegacyOverrides(programs) {
  const overrides = loadOverrides();
  const { moved, discardedScreenshots } = migrateOverrides(overrides, programs);
  if (moved.length === 0) return;
  try {
    saveOverrides();
  } catch {
    // Disk write failed: the in-memory result is already consistent and the next scan
    // (or the next successful save) persists it.
    return;
  }
  const stillUsed = new Set(Object.values(overrides).map((entry) => entry.screenshot).filter(Boolean));
  for (const fileName of discardedScreenshots) {
    if (!stillUsed.has(fileName)) removeScreenshotFile(fileName);
  }
}

/** URL the renderer can load. Null when the stored file no longer exists. */
function screenshotUrl(fileName) {
  if (typeof fileName !== "string" || !fileName) return null;
  const name = path.basename(fileName);
  try {
    const stat = fs.statSync(path.join(screenshotsDir(), name));
    if (!stat.isFile()) return null;
    // ?v= changes whenever the file is replaced, so the renderer never shows a cached image.
    return `${MEDIA_SCHEME}://${MEDIA_HOST}/${encodeURIComponent(name)}?v=${Math.round(stat.mtimeMs)}`;
  } catch {
    return null;
  }
}

function removeScreenshotFile(fileName) {
  if (typeof fileName !== "string" || !fileName) return;
  try {
    fs.unlinkSync(path.join(screenshotsDir(), path.basename(fileName)));
  } catch {
    // Already gone.
  }
}

/** Overlays the user's description and screenshot on a scanned program. */
function applyOverrides(program) {
  const next = { ...program };
  delete next.description;
  delete next.screenshot;
  const entry = loadOverrides()[overrideKeyFor(program)];
  if (!entry) return next;
  if (typeof entry.description === "string") next.description = entry.description;
  const screenshot = screenshotUrl(entry.screenshot);
  if (screenshot) next.screenshot = screenshot;
  return next;
}

function registerMediaProtocol() {
  protocol.handle(MEDIA_SCHEME, (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== MEDIA_HOST) return new Response("Not found", { status: 404 });
      // basename() drops any directory part, so the request cannot leave the screenshots folder.
      const name = path.basename(decodeURIComponent(url.pathname));
      if (!SCREENSHOT_EXTENSIONS.has(path.extname(name).toLowerCase())) {
        return new Response("Not found", { status: 404 });
      }
      const directory = screenshotsDir();
      const file = path.join(directory, name);
      if (!file.startsWith(directory + path.sep) || !fs.existsSync(file)) {
        return new Response("Not found", { status: 404 });
      }
      return net.fetch(pathToFileURL(file).toString());
    } catch {
      return new Response("Bad request", { status: 400 });
    }
  });
}

/* ------------------------------------------------------------------ */
/* Index cache: quick launch opens instantly, without a registry scan  */
/* ------------------------------------------------------------------ */

function indexCacheFile() {
  return path.join(app.getPath("userData"), "index-cache.json");
}

function saveIndexCache(list) {
  try {
    const file = indexCacheFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Versioned payload: an icon-extraction change invalidates the whole cache.
    fs.writeFileSync(file, JSON.stringify({ version: ICON_CACHE_VERSION, programs: list }), "utf8");
  } catch {
    // Cache is an optimization only; a failed write is not fatal.
  }
}

function loadIndexCache() {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexCacheFile(), "utf8"));
    if (!parsed) return null;
    // A cache from an older icon extraction is still a usable list: show it
    // instantly and let a background rescan refresh icons.
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed.programs)) return parsed.programs;
    return null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Window + scan                                                       */
/* ------------------------------------------------------------------ */

function iconFile() {
  // A packaged app keeps the icon in resources (extraResources); dev falls back to build/.
  const candidates = [
    path.join(process.resourcesPath, "icon.ico"),
    path.join(__dirname, "../build/icon.ico"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  // Nothing bundled: the executable's own icon still works for tray and windows.
  return process.execPath;
}

function createWindow() {
  const windowIcon = iconFile();

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1000,
    minHeight: 700,
    backgroundColor: "#121212",
    title: "AppDeck",
    icon: windowIcon,
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#121212", symbolColor: "#c7cede", height: 40 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

/** Compact launcher: icon grid with a search field, no registry scan on open. */
function quickPreferencesFile() {
  return path.join(app.getPath("userData"), "quick-window.json");
}

function loadQuickBounds() {
  try {
    const bounds = JSON.parse(fs.readFileSync(quickPreferencesFile(), "utf8"));
    if (Number.isFinite(bounds.x) && Number.isFinite(bounds.y) && Number.isFinite(bounds.width) && Number.isFinite(bounds.height)) {
      return bounds;
    }
  } catch {
    // First run: no saved geometry.
  }
  return null;
}

function saveQuickBounds(bounds) {
  try {
    fs.mkdirSync(path.dirname(quickPreferencesFile()), { recursive: true });
    fs.writeFileSync(quickPreferencesFile(), JSON.stringify(bounds));
  } catch {
    // Geometry is a convenience only.
  }
}

function createQuickWindow() {
  if (quickWindow && !quickWindow.isDestroyed()) return quickWindow;

  const workArea = screen.getPrimaryDisplay().workArea;
  const saved = loadQuickBounds();
  const bounds = saved ?? {
    width: Math.min(1720, Math.round(workArea.width * 0.9)),
    height: Math.min(1280, Math.round(workArea.height * 0.9)),
  };

  quickWindow = new BrowserWindow({
    ...bounds,
    minWidth: 520,
    minHeight: 420,
    frame: false,
    roundedCorners: true,
    // Windows 11 system material behind the page: the Start-menu glass look.
    backgroundMaterial: "acrylic",
    backgroundColor: "#00000000",
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    title: "AppDeck — быстрый запуск",
    icon: iconFile(),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (!saved) quickWindow.center();

  const persistBounds = () => {
    if (quickWindow && !quickWindow.isDestroyed()) saveQuickBounds(quickWindow.getBounds());
  };
  quickWindow.on("resize", persistBounds);
  quickWindow.on("move", persistBounds);

  if (process.env.VITE_DEV_SERVER_URL) {
    quickWindow.loadURL(`${process.env.VITE_DEV_SERVER_URL}#quick`);
  } else {
    quickWindow.loadFile(path.join(__dirname, "../dist/index.html"), { hash: "quick" });
  }

  // The panel deliberately stays open when focus moves elsewhere: it is a
  // launcher the user may keep on screen while opening several programs.
  // While focused it floats above everything; after that it behaves like a
  // normal window so opened apps are not covered.
  quickWindow.on("focus", () => {
    if (quickWindow && !quickWindow.isDestroyed()) quickWindow.setAlwaysOnTop(true);
  });
  quickWindow.on("blur", () => {
    if (quickWindow && !quickWindow.isDestroyed()) quickWindow.setAlwaysOnTop(false);
  });
  quickWindow.on("show", () => {
    if (quickWindow && !quickWindow.isDestroyed()) quickWindow.webContents.send("quick:focus-search");
  });
  quickWindow.on("closed", () => {
    quickWindow = null;
  });
  return quickWindow;
}

function showQuickWindow() {
  const win = createQuickWindow();
  // Foreground rights belong to whoever received the click; ask Windows to
  // hand focus over anyway, otherwise the panel shows without keyboard focus.
  app.focus({ steal: true });
  win.show();
  win.focus();
  // Focus can be denied while another process owns the foreground; retry once.
  setTimeout(() => {
    if (win && !win.isDestroyed() && win.isVisible()) win.focus();
  }, 150);
}

function toggleQuickWindow() {
  const win = createQuickWindow();
  if (win.isVisible()) {
    win.hide();
    return;
  }
  showQuickWindow();
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  mainWindow.show();
  mainWindow.focus();
}

function assertTrustedSender(event) {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Недоверенный источник команды");
  }
}

/** Commands available from both the main and the quick-launch window. */
function assertKnownSender(event) {
  const fromMain = mainWindow && event.sender === mainWindow.webContents;
  const fromQuick = quickWindow && !quickWindow.isDestroyed() && event.sender === quickWindow.webContents;
  if (!fromMain && !fromQuick) {
    throw new Error("Недоверенный источник команды");
  }
}

function findScanned(predicate) {
  return lastScan.find(predicate) ?? null;
}

/** Registry scan → catalog categories → icons → user overrides. */
async function runScan() {
  const scanned = await enrichMissingPaths(mergeWithCatalog(await scanInstalledPrograms()));
  migrateLegacyOverrides(scanned);
  const withIcons = await attachIcons(scanned);
  lastScan = withIcons.map(applyOverrides);
  saveIndexCache(lastScan);
  return lastScan;
}

let scanInFlight = null;

/** One scan at a time: concurrent callers share the same promise. */
function startScanOnce() {
  if (!scanInFlight) {
    scanInFlight = runScan()
      .catch(() => lastScan)
      .finally(() => {
        scanInFlight = null;
      });
  }
  return scanInFlight;
}

/**
 * After an uninstaller starts, polls the registry until the program disappears,
 * then rescans and pushes the new list to the window. Gives up after the timeout:
 * a slow uninstaller simply leaves the manual «Обновить» button.
 */
function watchUninstall(programId) {
  if (uninstallWatchers.has(programId)) return;
  uninstallWatchers.add(programId);
  const startedAt = Date.now();

  const tick = async () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      uninstallWatchers.delete(programId);
      return;
    }
    try {
      const installed = await scanInstalledPrograms();
      if (!installed.some((entry) => entry.id === programId)) {
        uninstallWatchers.delete(programId);
        await runScan();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("registry:updated", lastScan);
        }
        return;
      }
    } catch {
      // A failed poll is not fatal; try again on the next tick.
    }
    if (Date.now() - startedAt >= UNINSTALL_POLL_TIMEOUT_MS) {
      uninstallWatchers.delete(programId);
      return;
    }
    setTimeout(tick, UNINSTALL_POLL_INTERVAL_MS);
  };

  setTimeout(tick, UNINSTALL_POLL_INTERVAL_MS);
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

ipcMain.handle("registry:scan", async (event) => {
  assertTrustedSender(event);
  return runScan();
});

ipcMain.handle("app:launch", async (event, programId) => {
  assertKnownSender(event);
  const program = findScanned((entry) => entry.id === programId);
  if (!program) return { ok: false, error: NOT_IN_INDEX };

  const target = await resolveLaunchTarget(program);
  if (!target) {
    return { ok: false, error: "Не найден исполняемый файл — откройте папку вручную" };
  }
  const error = await shell.openPath(target);
  return error ? { ok: false, error } : { ok: true };
});

ipcMain.handle("app:reveal", async (event, installLocation) => {
  assertTrustedSender(event);
  const allowed = findScanned((entry) => entry.installLocation === installLocation);
  if (!allowed || !installLocation) return { ok: false, error: "Путь не найден в проиндексированных приложениях" };
  shell.showItemInFolder(installLocation);
  return { ok: true };
});

ipcMain.handle("app:web-search", async (event, query) => {
  assertTrustedSender(event);
  if (typeof query !== "string" || query.length > 300) return { ok: false, error: "Некорректный поисковый запрос" };
  await shell.openExternal(`https://www.google.com/search?q=${encodeURIComponent(query)}`);
  return { ok: true };
});

ipcMain.handle("app:open-external", async (event, url) => {
  assertTrustedSender(event);
  if (typeof url !== "string" || !REPO_ALLOWLIST.has(url)) {
    return { ok: false, error: "Ссылка отсутствует в проверенном каталоге" };
  }
  await shell.openExternal(url);
  return { ok: true };
});

ipcMain.handle("app:uninstall", async (event, programId) => {
  assertTrustedSender(event);
  if (typeof programId !== "string") return { ok: false, error: "Некорректный идентификатор программы" };

  const program = findScanned((entry) => entry.id === programId)
    ?? (await scanInstalledPrograms()).find((entry) => entry.id === programId);
  if (!program) return { ok: false, error: "Программа не найдена в реестре. Обновите индекс." };

  // Single confirmation lives in the renderer (UninstallDialog, text from the spec).
  // This handler is only reachable after the user pressed «Удалить» there.
  try {
    // registry.cjs re-reads UninstallString and uses child_process.spawn, never shell.open.
    const result = await uninstall(program);
    if (result.started === true) watchUninstall(program.id);
    return { ok: true, started: result.started, pid: result.pid };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Не удалось запустить uninstaller" };
  }
});

ipcMain.handle("app:find-alternatives", async (event, programName) => {
  assertTrustedSender(event);
  if (typeof programName !== "string") return [];
  // TODO: в Electron-версии вместо статического списка — запрос к API поиска
  // или локальной базе соответствий. Сейчас возвращаем проверенный каталог.
  return DESCRIPTIONS[programName]?.alternatives ?? [];
});

ipcMain.handle("app:update-description", async (event, programId, text) => {
  assertTrustedSender(event);
  if (typeof programId !== "string" || !programId || typeof text !== "string") {
    return { ok: false, error: "Некорректные данные описания" };
  }
  if (text.length > MAX_DESCRIPTION_LENGTH) {
    return { ok: false, error: `Описание длиннее ${MAX_DESCRIPTION_LENGTH} символов` };
  }
  const program = findScanned((entry) => entry.id === programId);
  if (!program) return { ok: false, error: NOT_IN_INDEX };

  // An empty text removes the user's edit and brings back the catalog description.
  const description = text.trim();
  try {
    commitOverride(overrideKeyFor(program), (entry) => {
      if (description) entry.description = description;
      else delete entry.description;
    });
  } catch {
    return { ok: false, error: "Не удалось сохранить описание на диск" };
  }

  if (description) program.description = description;
  else delete program.description;
  return { ok: true, description: description || null };
});

ipcMain.handle("app:choose-screenshot", async (event, programId) => {
  assertTrustedSender(event);
  if (typeof programId !== "string" || !programId) {
    return { ok: false, error: "Некорректный идентификатор программы" };
  }
  const program = findScanned((entry) => entry.id === programId);
  if (!program) return { ok: false, error: NOT_IN_INDEX };

  const selection = await dialog.showOpenDialog(mainWindow, {
    title: `Скриншот для ${program.name}`,
    properties: ["openFile"],
    filters: [{ name: "Изображения", extensions: ["png", "jpg", "jpeg", "webp"] }],
  });
  if (selection.canceled || !selection.filePaths || !selection.filePaths[0]) {
    return { ok: false, error: "cancelled" };
  }

  const source = selection.filePaths[0];
  const extension = path.extname(source).toLowerCase();
  if (!SCREENSHOT_EXTENSIONS.has(extension)) {
    return { ok: false, error: "Поддерживаются только PNG, JPG и WebP" };
  }

  try {
    const stat = await fs.promises.stat(source);
    if (!stat.isFile()) return { ok: false, error: "Выбранный объект не является файлом" };
    if (stat.size > MAX_SCREENSHOT_BYTES) return { ok: false, error: "Файл больше 25 МБ" };

    // Copy into userData: the card must survive the user moving or deleting the original.
    const directory = screenshotsDir();
    await fs.promises.mkdir(directory, { recursive: true });
    const key = overrideKeyFor(program);
    const fileName = screenshotFileName(loadOverrides(), key, programId, extension);
    const target = path.join(directory, fileName);
    const temporary = `${target}.${process.pid}.tmp`;
    await fs.promises.copyFile(source, temporary);
    await fs.promises.rename(temporary, target);
    const now = new Date();
    await fs.promises.utimes(target, now, now);

    const previousFile = loadOverrides()[key]?.screenshot;
    commitOverride(key, (entry) => {
      entry.screenshot = fileName;
    });
    if (previousFile && previousFile !== fileName) removeScreenshotFile(previousFile);

    const screenshot = screenshotUrl(fileName);
    if (!screenshot) return { ok: false, error: "Не удалось сохранить скриншот" };
    // lastScan may have been replaced while the dialog was open.
    const current = findScanned((entry) => entry.id === programId);
    if (current) current.screenshot = screenshot;
    return { ok: true, screenshot };
  } catch {
    return { ok: false, error: "Не удалось сохранить скриншот" };
  }
});

// Paste from the clipboard: the renderer sends a data URL, main decodes it and
// stores the image exactly like the file dialog does (same folder, same override).
ipcMain.handle("app:save-screenshot-clipboard", async (event, programId, dataUrl) => {
  assertTrustedSender(event);
  if (typeof programId !== "string" || !programId) {
    return { ok: false, error: "Некорректный идентификатор программы" };
  }
  const program = findScanned((entry) => entry.id === programId);
  if (!program) return { ok: false, error: NOT_IN_INDEX };
  if (typeof dataUrl !== "string") return { ok: false, error: "В буфере обмена нет изображения" };

  const match = CLIPBOARD_DATA_URL.exec(dataUrl);
  if (!match) {
    return { ok: false, error: "В буфере обмена нет поддерживаемого изображения (PNG, JPEG или WebP)" };
  }
  const extension = match[1] === "jpeg" ? ".jpg" : `.${match[1]}`;
  let buffer;
  try {
    buffer = Buffer.from(match[2], "base64");
  } catch {
    return { ok: false, error: "Не удалось прочитать изображение из буфера" };
  }
  if (buffer.length === 0) return { ok: false, error: "Изображение в буфере пустое" };
  if (buffer.length > MAX_SCREENSHOT_BYTES) return { ok: false, error: "Изображение больше 25 МБ" };

  try {
    const directory = screenshotsDir();
    await fs.promises.mkdir(directory, { recursive: true });
    const key = overrideKeyFor(program);
    const fileName = screenshotFileName(loadOverrides(), key, programId, extension);
    const target = path.join(directory, fileName);
    const temporary = `${target}.${process.pid}.tmp`;
    await fs.promises.writeFile(temporary, buffer);
    await fs.promises.rename(temporary, target);
    const now = new Date();
    await fs.promises.utimes(target, now, now);

    const previousFile = loadOverrides()[key]?.screenshot;
    commitOverride(key, (entry) => {
      entry.screenshot = fileName;
    });
    if (previousFile && previousFile !== fileName) removeScreenshotFile(previousFile);

    const screenshot = screenshotUrl(fileName);
    if (!screenshot) return { ok: false, error: "Не удалось сохранить скриншот" };
    const current = findScanned((entry) => entry.id === programId);
    if (current) current.screenshot = screenshot;
    return { ok: true, screenshot };
  } catch {
    return { ok: false, error: "Не удалось сохранить скриншот из буфера" };
  }
});

ipcMain.handle("app:remove-screenshot", async (event, programId) => {
  assertTrustedSender(event);
  if (typeof programId !== "string" || !programId) {
    return { ok: false, error: "Некорректный идентификатор программы" };
  }
  const program = findScanned((entry) => entry.id === programId);
  if (!program) return { ok: false, error: NOT_IN_INDEX };

  const key = overrideKeyFor(program);
  const previousFile = loadOverrides()[key]?.screenshot;
  try {
    commitOverride(key, (entry) => {
      delete entry.screenshot;
    });
  } catch {
    return { ok: false, error: "Не удалось сохранить изменения на диск" };
  }
  removeScreenshotFile(previousFile);
  delete program.screenshot;
  return { ok: true };
});

ipcMain.handle("quick:open", (event) => {
  assertKnownSender(event);
  toggleQuickWindow();
});

ipcMain.handle("quick:close", (event) => {
  if (quickWindow && !quickWindow.isDestroyed() && event.sender === quickWindow.webContents) {
    quickWindow.hide();
  }
});

ipcMain.handle("quick:open-main", (event) => {
  assertKnownSender(event);
  if (quickWindow && !quickWindow.isDestroyed()) quickWindow.hide();
  showMainWindow();
});

// The launcher shows the last known list instantly; a scan only runs when nothing is cached.
ipcMain.handle("registry:current", async (event) => {
  assertKnownSender(event);
  if (lastScan.length) return lastScan;
  const cached = loadIndexCache();
  if (cached) {
    lastScan = cached;
    // Refresh in the background; the panel updates itself when the scan ends.
    startScanOnce().then((fresh) => {
      if (quickWindow && !quickWindow.isDestroyed()) quickWindow.webContents.send("registry:updated", fresh);
    });
    return cached;
  }
  return startScanOnce();
});

function autoStartEnabled() {
  return app.getLoginItemSettings({ args: ["--hidden"] }).openAtLogin;
}

function setAutoStart(enabled) {
  app.setLoginItemSettings({ openAtLogin: enabled, args: ["--hidden"] });
}

function trayTemplate() {
  return [
    { label: "Быстрый запуск", click: toggleQuickWindow },
    { label: "AppDeck", click: showMainWindow },
    { type: "separator" },
    {
      label: "Запускать при входе в Windows",
      type: "checkbox",
      checked: autoStartEnabled(),
      click: (item) => {
        setAutoStart(item.checked);
        if (tray) tray.setContextMenu(Menu.buildFromTemplate(trayTemplate()));
      },
    },
    { type: "separator" },
    { label: "Выход", click: () => app.quit() },
  ];
}

function createTray() {
  try {
    tray = new Tray(iconFile());
    tray.setToolTip("AppDeck");
    tray.on("click", toggleQuickWindow);
    tray.setContextMenu(Menu.buildFromTemplate(trayTemplate()));
  } catch {
    // The tray is optional: some shells do not expose it.
  }
}

// A second launch focuses the existing instance instead of starting another one.
// Everything else lives inside the lock branch: after app.quit() the ready
// event could still fire and briefly create a window that dies with the process.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showQuickWindow();
  });

  app.whenReady().then(() => {
    registerMediaProtocol();
    createTray();
    // Global launcher shortcut; if another app owns it, registration just fails.
    globalShortcut.register("Ctrl+Alt+Space", toggleQuickWindow);

    // Normal launches open the launcher itself; autostart at login stays in the tray.
    if (!process.argv.includes("--hidden")) {
      showQuickWindow();
    }

    app.on("activate", () => {
      toggleQuickWindow();
    });
  });
}

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
});

app.on("window-all-closed", () => {
  // Windows: the app lives in the tray; quitting happens from its menu.
  if (process.platform === "darwin" || !tray) app.quit();
});
"use strict";

/**
 * Extracts application icons through the Windows shell (IShellItemImageFactory):
 * the same 256px icon Explorer shows, with a proper alpha channel and the right
 * icon for installers that embed several icon groups (ExtractAssociatedIcon
 * returned a shared wrong icon for whole app families).
 * Sources, in order of preference:
 *   1. The registry DisplayIcon value (an .exe or .ico path).
 *   2. The executable from the index (registry.cjs field), if it is an .exe/.ico.
 *   3. Fallback: the main .exe inside the install folder (scanned up to 2 levels deep;
 *      uninstallers and service folders are excluded, the name-matching exe wins).
 * PNGs are cached in %USERPROFILE%\.app-library\icons\<id>.png. Renderer receives data: URLs.
 * Programs without an icon get `icon: null` and the UI shows a letter placeholder.
 */
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ICON_DIR = path.join(process.env.USERPROFILE || os.homedir(), ".app-library", "icons");
const SUPPORTED_EXTENSIONS = new Set([".exe", ".ico"]);

/** Bumped whenever the extraction changes: stale cached PNGs are regenerated. */
const CACHE_VERSION = "4";

const CS_CODE = `using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public static class ShellImage
{
    [StructLayout(LayoutKind.Sequential)]
    public struct SIZE { public int cx; public int cy; }

    [Flags]
    public enum SIIGBF : uint
    {
        RESIZETOFIT = 0,
        BIGGERSIZEOK = 0x1,
        MEMORYONLY = 0x2,
        ICONONLY = 0x4,
        THUMBNAILONLY = 0x8,
        INCACHEONLY = 0x10
    }

    [ComImport]
    [Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItemImageFactory
    {
        void GetImage(SIZE size, SIIGBF flags, out IntPtr phbm);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void SHCreateItemFromParsingName(string pszPath, IntPtr pbc, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);

    [DllImport("gdi32.dll")]
    static extern bool DeleteObject(IntPtr hObject);

    [DllImport("gdi32.dll")]
    static extern IntPtr CreateCompatibleDC(IntPtr hdc);

    [DllImport("gdi32.dll")]
    static extern bool DeleteDC(IntPtr hdc);

    [StructLayout(LayoutKind.Sequential)]
    public struct BITMAPINFOHEADER
    {
        public uint biSize;
        public int biWidth;
        public int biHeight;
        public ushort biPlanes;
        public ushort biBitCount;
        public uint biCompression;
        public uint biSizeImage;
        public int biXPelsPerMeter;
        public int biYPelsPerMeter;
        public uint biClrUsed;
        public uint biClrImportant;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct BITMAPINFO
    {
        public BITMAPINFOHEADER bmiHeader;
        public uint bmiColors;
    }

    [DllImport("gdi32.dll")]
    static extern int GetDIBits(IntPtr hdc, IntPtr hbmp, uint uStartScan, uint cScanLines, [Out] byte[] lpvBits, ref BITMAPINFO lpbmi, uint uUsage);

    public static Bitmap GetIcon(string path, int size)
    {
        Guid iid = new Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b");
        object item;
        SHCreateItemFromParsingName(path, IntPtr.Zero, ref iid, out item);
        var factory = (IShellItemImageFactory)item;
        IntPtr hbitmap;
        factory.GetImage(new SIZE { cx = size, cy = size }, SIIGBF.ICONONLY | SIIGBF.BIGGERSIZEOK, out hbitmap);
        if (hbitmap == IntPtr.Zero) return null;
        try
        {
            BITMAPINFO info = new BITMAPINFO();
            info.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
            info.bmiHeader.biWidth = size;
            info.bmiHeader.biHeight = -size; // top-down rows
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = 0; // BI_RGB
            byte[] bits = new byte[size * size * 4];
            IntPtr hdc = CreateCompatibleDC(IntPtr.Zero);
            int lines = GetDIBits(hdc, hbitmap, 0, (uint)size, bits, ref info, 0);
            DeleteDC(hdc);
            if (lines == 0) return null;

            // The shell returns premultiplied BGRA; PNG needs straight alpha.
            for (int i = 0; i < bits.Length; i += 4)
            {
                byte a = bits[i + 3];
                if (a == 0)
                {
                    bits[i] = 0;
                    bits[i + 1] = 0;
                    bits[i + 2] = 0;
                }
                else if (a != 255)
                {
                    bits[i] = (byte)Math.Min(255, bits[i] * 255 / a);
                    bits[i + 1] = (byte)Math.Min(255, bits[i + 1] * 255 / a);
                    bits[i + 2] = (byte)Math.Min(255, bits[i + 2] * 255 / a);
                }
            }

            Bitmap result = new Bitmap(size, size, PixelFormat.Format32bppArgb);
            BitmapData data = result.LockBits(new Rectangle(0, 0, size, size), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
            Marshal.Copy(bits, 0, data.Scan0, bits.Length);
            result.UnlockBits(data);
            return result;
        }
        finally
        {
            DeleteObject(hbitmap);
        }
    }
}`;

const PS_SCRIPT = [
  "Add-Type -AssemblyName System.Drawing",
  `$code = @'\n${CS_CODE}\n'@`,
  "Add-Type -TypeDefinition $code -ReferencedAssemblies System.Drawing",
  "$bmp = [ShellImage]::GetIcon($env:APPDECK_SRC, 256)",
  "if ($null -eq $bmp) { exit 2 }",
  "$bmp.Save($env:APPDECK_OUT, [System.Drawing.Imaging.ImageFormat]::Png)",
  "$bmp.Dispose()",
].join("\n");

// -EncodedCommand avoids every quoting issue with paths that contain spaces.
const ENCODED_SCRIPT = Buffer.from(PS_SCRIPT, "utf16le").toString("base64");

/** Folders that never contain the main executable. */
const SKIP_DIR_NAMES = new Set([
  "uninstall", "uninst", "resources", "locales", "drivers", "redist", "runtimes",
  "eula", "help", "plugins", "bin64-old", "bin32-old", "logs", "cache",
]);

/** Executable names that are service/installer files, not launchers. */
const NON_LAUNCHER_PATTERN = /unins|uninstall|setup|installer|update|crash|elevat|vc_redist|bootstrapper|crashreport/;

function normalizeStem(value) {
  return String(value ?? "").toLowerCase().replace(/[^a-z\u0430-\u044f\u04510-9]/gi, "");
}

/** DisplayIcon looks like `"C:\\App\\app.exe,0"`. Returns an existing file or null. */
/**
 * MSI installers register icon stubs like C:\Windows\Installer\{GUID}\app.exe:
 * their icon is a generic installer placeholder shared by unrelated apps.
 */
function isInstallerStub(file) {
  return /[\\/]windows[\\/]installer[\\/]/i.test(String(file ?? ""));
}

function resolveDisplayIcon(displayIcon, installLocation) {
  if (!displayIcon) return null;
  // Strip the ",0" icon index first: `"C:\App\app.exe",0` otherwise keeps a stray quote.
  let value = String(displayIcon).trim().replace(/,\s*-?\d+$/, "").replace(/^"|"$/g, "").trim();
  value = value.replace(/%([^%]+)%/g, (match, name) => process.env[name] ?? match);
  if (!value) return null;
  if (!path.isAbsolute(value) && installLocation) value = path.join(installLocation, value);
  if (isInstallerStub(value)) return null;
  if (!SUPPORTED_EXTENSIONS.has(path.extname(value).toLowerCase())) return null;
  return fs.existsSync(value) ? value : null;
}

/**
 * Picks the exe from the resolved launch target: strips the ",0" icon index, resolves
 * relative paths against the install folder and accepts only .exe/.ico that exist.
 */
function resolveExecutable(program) {
  let value = typeof program.executable === "string" ? program.executable.trim() : "";
  if (!value) return null;
  value = value.replace(/,\s*-?\d+$/, "").replace(/^"|"$/g, "").trim();
  if (!value) return null;
  if (!path.isAbsolute(value) && program.installLocation) value = path.join(program.installLocation, value);
  if (isInstallerStub(value)) return null;
  if (!SUPPORTED_EXTENSIONS.has(path.extname(value).toLowerCase())) return null;
  return fs.existsSync(value) ? value : null;
}

/**
 * Scans the install folder for a launcher exe (depth 2, service folders skipped).
 * Prefers an exe whose name resembles the program name, then the folder name,
 * then the first non-installer exe found. Returns an existing file or null.
 */
function findLauncherExe(installLocation, programName) {
  if (typeof installLocation !== "string" || !installLocation.trim()) return null;
  let stat;
  try { stat = fs.statSync(installLocation); } catch { return null; }
  if (!stat.isDirectory()) return null;

  const exes = [];
  const scan = (dir, depth) => {
    if (depth > 2 || exes.length > 100) return;
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const item of items) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        if (!SKIP_DIR_NAMES.has(item.name.toLowerCase())) scan(full, depth + 1);
      } else if (item.name.toLowerCase().endsWith(".exe")) {
        exes.push({ path: full, depth });
      }
    }
  };
  scan(installLocation, 0);
  if (!exes.length) return null;

  const good = exes.filter((entry) => !NON_LAUNCHER_PATTERN.test(path.basename(entry.path).toLowerCase()));
  const pool = good.length ? good : exes;
  // Console companions (`app-cli.exe`) often carry a shared generic icon: keep
  // them only when no GUI executable exists at all.
  const gui = pool.filter((entry) => !/[-_ ]cli$/i.test(path.basename(entry.path, ".exe")));
  const preferred = gui.length ? gui : pool;
  const stem = normalizeStem(programName).slice(0, 6);
  const folderStem = normalizeStem(path.basename(installLocation)).slice(0, 6);
  const baseOf = (p) => normalizeStem(path.basename(p, ".exe"));
  // Highest score wins: name similarity first, then the shallowest folder.
  const scored = preferred.map((entry) => {
    const base = baseOf(entry.path);
    let score = 0;
    if (base === stem || base === folderStem) score += 5;
    else if (stem && base.includes(stem)) score += 2;
    else if (folderStem && base.includes(folderStem)) score += 2;
    score -= entry.depth * 2;
    return { path: entry.path, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0].path;
}

/**
 * Resolves an icon source for a program: DisplayIcon, then the launch target,
 * then a scan of the install folder. Returns an existing file or null.
 */
function resolveIconSource(program) {
  return (
    resolveDisplayIcon(program.displayIcon, program.installLocation) ??
    resolveExecutable(program) ??
    findLauncherExe(program.installLocation, program.name)
  );
}

function iconFileName(id) {
  const safe = String(id).replace(/[^a-z0-9\u0430-\u044f\u0451_-]+/gi, "-").slice(0, 120);
  return `${safe || "app"}.png`;
}

function extractOne(program) {
  const outPath = path.join(ICON_DIR, iconFileName(program.id));
  if (fs.existsSync(outPath)) return Promise.resolve(outPath);

  const source = resolveIconSource(program);
  if (!source) return Promise.resolve(null);

  fs.mkdirSync(ICON_DIR, { recursive: true });
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", ENCODED_SCRIPT],
      {
        windowsHide: true,
        timeout: 15000,
        env: { ...process.env, APPDECK_SRC: source, APPDECK_OUT: outPath },
      },
      (error) => resolve(!error && fs.existsSync(outPath) ? outPath : null)
    );
  });
}

function toDataUrl(file) {
  return `data:image/png;base64,${fs.readFileSync(file).toString("base64")}`;
}

/** Drops cached PNGs produced by an older extraction and stamps the new version. */
function ensureCacheVersion() {
  const marker = path.join(ICON_DIR, ".cache-version");
  try {
    if (fs.readFileSync(marker, "utf8").trim() === CACHE_VERSION) return;
  } catch {
    // No marker yet: any existing PNGs come from an unknown version.
  }
  fs.mkdirSync(ICON_DIR, { recursive: true });
  for (const file of fs.readdirSync(ICON_DIR)) {
    if (file.endsWith(".png")) {
      try {
        fs.rmSync(path.join(ICON_DIR, file));
      } catch {
        // A locked file is simply regenerated next run.
      }
    }
  }
  fs.writeFileSync(marker, CACHE_VERSION);
}

/** Runs a small pool so hundreds of PowerShell starts do not run at once. */
async function attachIcons(programs, { concurrency = 4 } = {}) {
  if (process.platform !== "win32") {
    return programs.map((program) => ({ ...program, icon: null }));
  }

  ensureCacheVersion();

  const results = new Array(programs.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < programs.length) {
      const index = next;
      next += 1;
      try {
        const file = await extractOne(programs[index]);
        results[index] = file ? toDataUrl(file) : null;
      } catch {
        results[index] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, programs.length) }, worker));
  return programs.map((program, index) => ({ ...program, icon: results[index] }));
}

module.exports = { attachIcons, resolveIconSource, resolveDisplayIcon, findLauncherExe, iconFileName, ICON_DIR, CACHE_VERSION };

export {};

type AppDeckResult = { ok: boolean; error?: string };

declare global {
  interface Window {
    appDeck?: {
      scan: () => Promise<unknown[]>;
      launch: (programId: string) => Promise<AppDeckResult>;
      reveal: (installLocation: string) => Promise<AppDeckResult>;
      webSearch: (query: string) => Promise<AppDeckResult>;
      openExternal: (url: string) => Promise<AppDeckResult>;
      uninstall: (programId: string) => Promise<AppDeckResult & { cancelled?: boolean }>;
      // TODO: в Electron заменить статический список на API поиска или локальную базу соответствий.
      findAlternatives: (programName: string) => Promise<string[]>;
      /** Empty text removes the user's edit; `description` is then null. */
      updateDescription: (programId: string, text: string) => Promise<AppDeckResult & { description?: string | null }>;
      /** `error: "cancelled"` when the file dialog was dismissed. */
      chooseScreenshot: (programId: string) => Promise<AppDeckResult & { screenshot?: string }>;
      /** `dataUrl` is an image from the clipboard; main decodes and saves it as PNG. */
      saveScreenshotFromClipboard: (programId: string, dataUrl: string) => Promise<AppDeckResult & { screenshot?: string }>;
      removeScreenshot: (programId: string) => Promise<AppDeckResult>;
      /** Fires when main rescans after an uninstall. Returns an unsubscribe function. */
      onRegistryUpdated: (callback: (programs: unknown[]) => void) => () => void;
      /** Opens (or toggles) the compact quick-launch window. */
      quickOpen: () => Promise<void>;
      /** Hides the quick-launch window (callable from it). */
      quickClose: () => Promise<void>;
      /** Opens the full AppDeck window and hides the launcher. */
      quickOpenMain: () => Promise<void>;
      /** Last known index: instant list for the launcher, scans only when nothing is cached. */
      currentRegistry: () => Promise<unknown[]>;
      onQuickFocusSearch: (callback: () => void) => () => void;
      platform: string;
    };
  }
}

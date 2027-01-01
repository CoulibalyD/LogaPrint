import { BrowserWindow } from 'electron';
import { withTimeout } from './with-timeout';

/**
 * Garde UNE fenêtre de rendu de tickets prête entre deux impressions : créer puis détruire un
 * processus Chromium à chaque ticket coûte cher sur un PC de comptoir.
 */
let idleWindow: BrowserWindow | null = null;

function createThermalWindow(): BrowserWindow {
  return new BrowserWindow({
    show: false,
    width: 302,
    height: 76,
    useContentSize: true,
    skipTaskbar: true,
    backgroundColor: '#ffffff',
    paintWhenInitiallyHidden: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
}

/** Prend la fenêtre prête, ou en crée une si elle est occupée (autre imprimante) ou inutilisable. */
export function acquireThermalWindow(widthPx: number, heightPx: number): BrowserWindow {
  const candidate = idleWindow;
  idleWindow = null;
  let win: BrowserWindow;
  if (candidate && !candidate.isDestroyed() && !candidate.webContents.isCrashed()) {
    win = candidate;
  } else {
    if (candidate && !candidate.isDestroyed()) candidate.destroy();
    win = createThermalWindow();
  }
  win.setContentSize(widthPx, heightPx);
  return win;
}

/** Rend la fenêtre. `reusable: false` après une erreur : elle est détruite, jamais réutilisée. */
export async function releaseThermalWindow(win: BrowserWindow, reusable: boolean): Promise<void> {
  if (win.isDestroyed()) return;
  if (reusable && !idleWindow) {
    try {
      // Le ticket du client ne reste pas chargé en mémoire
      await withTimeout(win.loadURL('about:blank'), 5_000, 'Fenêtre de rendu figée.');
      if (!idleWindow && !win.isDestroyed()) {
        idleWindow = win;
        return;
      }
    } catch {
      // Fenêtre inutilisable : détruite ci-dessous
    }
  }
  if (!win.isDestroyed()) win.destroy();
}

/** Prépare la fenêtre au démarrage pour que le premier ticket ne l'attende pas. */
export async function warmUpThermalWindow(): Promise<void> {
  if (idleWindow) return;
  await releaseThermalWindow(createThermalWindow(), true);
}

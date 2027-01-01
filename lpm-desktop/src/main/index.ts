import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, shell, Tray, WebFrameMain } from 'electron';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AgentSettingsUpdate,
  ALL_PRINT_FORMATS,
  IPC_CHANNELS,
  PrintCurrentPageRequest,
  PrintFormat,
  PrintHtmlRequest,
  PrintPdfRequest,
  PrintResult,
  ServerConfigState,
  ServerTestResult,
  WorkstationPrinterState,
} from '../shared/types';
import {
  extractOrigin,
  normalizeServerUrl,
  resolveWorkstationStorageDir,
  sanitizePort,
  WorkstationConfigStore,
} from './config-store';
import {
  prepareThermalPrinting,
  printCurrentWebContentsSilently,
  printHtmlSilently,
} from './html-printer';
import { LocalPrintHttpServer } from './local-http-server';
import { AppLogger } from './logger';
import { detectPdfEngine, printPdfSilently } from './pdf-printer';
import { PerPrinterPrintQueue } from './print-queue';
import { PrintWaker } from './print-waker';
import { RawElectronPrinter, resolveWorkstationPrinters } from './printer-classifier';
import { StepTimer } from './step-timer';
import { buildTestPageHtml } from './test-pages';
import { warmUpThermalWindow } from './thermal-window-pool';
import { clearWindowsProbeCache, probeWindowsPrinters } from './windows-printer-probe';
import {
  canPrintThermalViaSumatra,
  clearWindowsPaperFormsCache,
  warmUpWindowsPaperForms,
} from './windows-thermal-printer';

// Limites de sécurité IPC / HTTP pour éviter toute saturation mémoire accidentelle
const MAX_HTML_PAYLOAD_BYTES = 30 * 1024 * 1024; // 30 Mo
const MAX_PDF_BASE64_CHARS = 70 * 1024 * 1024; // ~50 Mo PDF brut

let mainWindow: BrowserWindow | null = null;
let printerUtilityWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;

let configStore: WorkstationConfigStore;
let storageScope: 'machine' | 'user' | 'custom' = 'user';
let logger: AppLogger;
let localHttpServer: LocalPrintHttpServer;
const printQueue = new PerPrinterPrintQueue();
const printWaker = new PrintWaker({
  wake: async (timer) => {
    const state = await getWorkstationPrinterState(false);
    timer.mark('printerState');
    const target = resolveTargetPrinter(state, 'THERMAL_80');
    if ('error' in target) return;
    await prepareThermalPrinting(target.printerName, timer);
  },
  logger: {
    info: (message, meta) => logger.info(message, meta),
    warn: (message, meta) => logger.warn(message, meta),
  },
});

const ASSETS_DIR = path.resolve(__dirname, '../../assets');
const SETUP_HTML_PATH = path.join(ASSETS_DIR, 'setup.html');
const TRAY_ICON_PATH = path.join(ASSETS_DIR, 'tray-icon.png');
const SETUP_FILE_URL = pathToFileURL(SETUP_HTML_PATH).href;

function parseCliServerUrl(): string | undefined {
  for (const arg of process.argv) {
    if (arg.startsWith('--server-url=')) {
      return arg.slice('--server-url='.length).trim();
    }
  }
  return (
    process.env.LOGAPRINT_SERVER_URL?.trim() ||
    process.env.LPM_SERVER_URL?.trim() ||
    undefined
  );
}

function parseCliPort(): number | undefined {
  for (const arg of process.argv) {
    if (arg.startsWith('--port=')) {
      return sanitizePort(arg.slice('--port='.length).trim());
    }
  }
  const envPort = process.env.LOGAPRINT_PORT?.trim();
  return envPort ? sanitizePort(envPort) : undefined;
}

function shouldStartInBackground(): boolean {
  return (
    process.argv.includes('--background') ||
    process.argv.includes('--tray') ||
    process.env.LOGAPRINT_BACKGROUND === '1'
  );
}

function isValidFormat(format: unknown): format is PrintFormat {
  return typeof format === 'string' && (ALL_PRINT_FORMATS as readonly string[]).includes(format);
}

function isSetupFrame(frame: WebFrameMain | null): boolean {
  if (!frame?.url) return false;
  return frame.url === SETUP_FILE_URL || frame.url.startsWith(`${SETUP_FILE_URL}?`);
}

function isAuthorizedPrinterFrame(frame: WebFrameMain | null): boolean {
  if (!frame?.url) return false;
  if (isSetupFrame(frame)) return true;

  const configuredUrl = configStore.load().serverUrl;
  if (!configuredUrl) return false;

  const allowedOrigin = extractOrigin(configuredUrl);
  const senderOrigin = extractOrigin(frame.url);
  return Boolean(allowedOrigin && senderOrigin && allowedOrigin === senderOrigin);
}

/**
 * Maintient un WebContents caché léger afin que `getPrintersAsync()` reste disponible
 * à tout moment même lorsque l'utilisateur ferme la fenêtre (mode agent d'arrière-plan).
 */
function ensurePrinterUtilityWindow(): BrowserWindow {
  if (printerUtilityWindow && !printerUtilityWindow.isDestroyed()) {
    return printerUtilityWindow;
  }
  printerUtilityWindow = new BrowserWindow({
    show: false,
    width: 100,
    height: 100,
    skipTaskbar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  void printerUtilityWindow.loadURL('about:blank');
  printerUtilityWindow.on('closed', () => {
    printerUtilityWindow = null;
  });
  return printerUtilityWindow;
}

async function getRawElectronPrinters(): Promise<RawElectronPrinter[]> {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return await mainWindow.webContents.getPrintersAsync();
  }
  const utilWin = ensurePrinterUtilityWindow();
  return await utilWin.webContents.getPrintersAsync();
}

async function getWorkstationPrinterState(forceRefresh = false): Promise<WorkstationPrinterState> {
  const rawPrinters = await getRawElectronPrinters();
  const printerNames = rawPrinters.map((p) => p.name);
  const probeMap = await probeWindowsPrinters({ forceRefresh, printerNames });
  const cfg = configStore.load();

  const { printers, resolved } = resolveWorkstationPrinters(rawPrinters, cfg.overrides, probeMap);
  const pdfEngineInfo = detectPdfEngine();
  // Sans effet si les formats de cette imprimante sont déjà connus
  warmUpWindowsPaperForms(resolved.THERMAL_80.printerName);

  return {
    appVersion: app.getVersion(),
    platform: process.platform,
    workstationName: os.hostname(),
    pdfEngineReady: pdfEngineInfo.ready,
    pdfEngine: pdfEngineInfo.engine,
    printers,
    overrides: cfg.overrides,
    resolved,
  };
}

function resolveTargetPrinter(
  state: WorkstationPrinterState,
  format: PrintFormat,
  explicitOverride?: string,
): { printerName: string; source: 'manual' | 'auto' | 'default_fallback' } | { error: PrintResult } {
  if (explicitOverride && explicitOverride.trim()) {
    const found = state.printers.find((p) => p.name === explicitOverride.trim());
    if (!found) {
      return {
        error: {
          success: false,
          format,
          errorCode: 'PRINTER_NOT_FOUND',
          errorMessage: `L'imprimante demandée « ${explicitOverride} » n'existe pas sur ce poste.`,
        },
      };
    }
    return { printerName: found.name, source: 'manual' };
  }

  const res = state.resolved[format];
  if (!res.printerName || res.source === 'none') {
    const labels: Record<PrintFormat, string> = {
      THERMAL_80: 'imprimante thermique 80 mm',
      A4: 'imprimante A4',
      LABEL_ROLL: 'étiqueteuse 50×30 mm',
    };
    return {
      error: {
        success: false,
        format,
        errorCode: 'NO_PRINTER_FOR_FORMAT',
        errorMessage: `Aucune ${labels[format]} n'a été détectée sur ce poste (${state.workstationName}). Sélectionnez-en une dans les paramètres imprimantes.`,
      },
    };
  }

  return { printerName: res.printerName, source: res.source };
}

/** `totalMs` et `steps` comptent aussi l'attente avant l'impression, absente de `durationMs`. */
function logPrintOutcome(kind: string, result: PrintResult, timer?: StepTimer): void {
  const meta = {
    kind,
    format: result.format,
    printer: result.printerUsed,
    source: result.selectionSource,
    engine: result.engine,
    paper: result.paperUsed,
    durationMs: result.durationMs,
    totalMs: timer?.totalMs(),
    steps: timer?.steps(),
    errorCode: result.errorCode,
  };
  if (result.success) {
    logger.info('Impression réussie', meta);
  } else {
    logger.error(result.errorMessage || 'Échec impression', meta);
  }
}

async function executeHtmlPrint(request: PrintHtmlRequest, sourceLabel: string): Promise<PrintResult> {
  const timer = new StepTimer();
  if (!request || !isValidFormat(request.format)) {
    return {
      success: false,
      format: 'A4',
      errorCode: 'INVALID_PAYLOAD',
      errorMessage: 'Format d’impression HTML invalide.',
    };
  }

  const totalBytes = Array.isArray(request.htmlPages) && request.htmlPages.length > 0
    ? request.htmlPages.reduce((sum, p) => sum + (typeof p === 'string' ? Buffer.byteLength(p, 'utf8') : 0), 0)
    : typeof request.html === 'string'
      ? Buffer.byteLength(request.html, 'utf8')
      : -1;

  if (totalBytes <= 0 || totalBytes > MAX_HTML_PAYLOAD_BYTES) {
    return {
      success: false,
      format: request.format,
      errorCode: 'INVALID_PAYLOAD',
      errorMessage: 'Le document HTML est vide, invalide ou dépasse la taille maximale autorisée (30 Mo).',
    };
  }

  if (request.format === 'THERMAL_80') printWaker.noteActivity();
  const state = await getWorkstationPrinterState(false);
  timer.mark('printerState');
  const target = resolveTargetPrinter(state, request.format, request.options?.printerNameOverride);
  if ('error' in target) {
    logPrintOutcome(sourceLabel, target.error);
    return target.error;
  }

  const result = await printQueue.enqueueFor(target.printerName, async () => {
    timer.mark('queue');
    return await printHtmlSilently({
      format: request.format,
      html: request.html,
      htmlPages: request.htmlPages,
      printerName: target.printerName,
      selectionSource: target.source,
      options: request.options,
      timer,
    });
  });
  if (request.format === 'THERMAL_80') printWaker.noteActivity();
  logPrintOutcome(sourceLabel, result, timer);
  return result;
}

async function executePdfPrint(request: PrintPdfRequest, sourceLabel: string): Promise<PrintResult> {
  const timer = new StepTimer();
  if (!request || !isValidFormat(request.format)) {
    return {
      success: false,
      format: 'A4',
      errorCode: 'INVALID_PAYLOAD',
      errorMessage: 'Format d’impression PDF invalide.',
    };
  }

  if (typeof request.pdfBase64 !== 'string' || request.pdfBase64.length > MAX_PDF_BASE64_CHARS) {
    return {
      success: false,
      format: request.format,
      errorCode: 'INVALID_PAYLOAD',
      errorMessage: 'Le PDF fourni est invalide ou dépasse la taille maximale autorisée (~50 Mo).',
    };
  }

  const state = await getWorkstationPrinterState(false);
  timer.mark('printerState');
  const target = resolveTargetPrinter(state, request.format, request.options?.printerNameOverride);
  if ('error' in target) {
    logPrintOutcome(sourceLabel, target.error);
    return target.error;
  }

  const result = await printQueue.enqueueFor(target.printerName, async () => {
    timer.mark('queue');
    return await printPdfSilently({
      format: request.format,
      pdfBase64: request.pdfBase64,
      printerName: target.printerName,
      selectionSource: target.source,
      options: request.options,
    });
  });
  timer.mark('print');
  logPrintOutcome(sourceLabel, result, timer);
  return result;
}

async function executeTestPrint(
  format: PrintFormat,
  printerNameOverride: string | undefined,
  sourceLabel: string,
): Promise<PrintResult> {
  if (!isValidFormat(format)) {
    return {
      success: false,
      format: 'A4',
      errorCode: 'INVALID_PAYLOAD',
      errorMessage: 'Format de test invalide.',
    };
  }

  const timer = new StepTimer();
  const state = await getWorkstationPrinterState(true);
  timer.mark('printerState');
  const target = resolveTargetPrinter(state, format, printerNameOverride);
  if ('error' in target) {
    logPrintOutcome(sourceLabel, target.error);
    return target.error;
  }

  const html = buildTestPageHtml(format, {
    workstationName: state.workstationName,
    printerName: target.printerName,
    appTitle: configStore.load().appTitle || 'LogaPrint',
  });

  const result = await printQueue.enqueueFor(target.printerName, async () => {
    timer.mark('queue');
    return await printHtmlSilently({
      format,
      html,
      printerName: target.printerName,
      selectionSource: target.source,
      timer,
    });
  });
  logPrintOutcome(sourceLabel, result, timer);
  return result;
}

async function testServerReachability(rawUrl: string): Promise<ServerTestResult> {
  let normalizedUrl: string;
  try {
    normalizedUrl = normalizeServerUrl(rawUrl);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  return await new Promise<ServerTestResult>((resolve) => {
    const target = new URL(normalizedUrl);
    const client = target.protocol === 'https:' ? https : http;
    const req = client.request(
      target,
      { method: 'HEAD', timeout: 5000, rejectUnauthorized: false },
      (res) => {
        res.resume();
        resolve({
          ok: true,
          statusCode: res.statusCode,
          normalizedUrl,
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, normalizedUrl, error: 'Délai dépassé (serveur LAN injoignable).' });
    });

    req.on('error', (err) => {
      resolve({
        ok: false,
        normalizedUrl,
        error: `Impossible de joindre ${normalizedUrl} (${err.message}).`,
      });
    });

    req.end();
  });
}

function getServerConfigState(): ServerConfigState {
  const cfg = configStore.load();
  const activePort = localHttpServer?.getPort() ?? cfg.localPort;
  return {
    serverUrl: cfg.serverUrl,
    appTitle: cfg.appTitle || 'LogaPrint',
    workstationName: os.hostname(),
    appVersion: app.getVersion(),
    localPort: activePort,
    agentUrl: `http://127.0.0.1:${activePort}`,
    agentRunning: Boolean(localHttpServer?.isRunning()),
    allowedOrigins: cfg.allowedOrigins,
    allowPrivateLanOrigins: cfg.allowPrivateLanOrigins,
    openAtLogin: cfg.openAtLogin,
    storageScope,
    configPath: configStore.getConfigPath(),
  };
}

function syncLoginItemSetting(openAtLogin: boolean): void {
  // Active uniquement sur l'exécutable packagé (évite d'enregistrer electron.exe en dev)
  if (!app.isPackaged) {
    return;
  }
  if (process.platform === 'win32' || process.platform === 'darwin') {
    try {
      app.setLoginItemSettings({
        openAtLogin,
        args: ['--background'],
      });
    } catch (err) {
      logger.warn('Impossible de mettre à jour le démarrage automatique OS', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function showMainWindow(): BrowserWindow {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow({ show: true });
  }
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  return mainWindow!;
}

function openSetupScreen(reason?: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    // Fenêtre fermée : n'ouvre que la configuration, sans charger l'application derrière
    createMainWindow({ show: true, load: false });
  }
  const win = showMainWindow();
  const query = reason ? { reason } : undefined;
  void win.loadFile(SETUP_HTML_PATH, { query });
}

function loadAppOrSetup(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    showMainWindow(); // charge déjà l'application (ou la configuration au premier lancement)
    return;
  }
  const win = showMainWindow();
  const { serverUrl } = configStore.load();
  if (!serverUrl) {
    openSetupScreen('first_run');
    return;
  }
  void win.loadURL(serverUrl);
}

async function openLogsDirectory(): Promise<{ ok: boolean; path?: string; error?: string }> {
  try {
    const dir = logger.getLogDir();
    fs.mkdirSync(dir, { recursive: true });
    const errMsg = await shell.openPath(dir);
    if (errMsg) {
      return { ok: false, path: dir, error: errMsg };
    }
    return { ok: true, path: dir };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function refreshTrayMenu(): void {
  if (!tray) return;
  const cfg = configStore.load();
  const activePort = localHttpServer?.getPort() ?? cfg.localPort;
  const statusLabel = localHttpServer?.isRunning()
    ? `Agent actif — http://127.0.0.1:${activePort}`
    : 'Agent HTTP arrêté';

  const items: Electron.MenuItemConstructorOptions[] = [
    { label: `${cfg.appTitle || 'LogaPrint'} v${app.getVersion()}`, enabled: false },
    { label: statusLabel, enabled: false },
    { type: 'separator' },
    {
      label: 'Configurer les imprimantes & le poste…',
      click: () => openSetupScreen('manual'),
    },
  ];

  if (cfg.serverUrl) {
    items.push({
      label: `Ouvrir ${cfg.appTitle || 'l’application web'}`,
      click: () => loadAppOrSetup(),
    });
  }

  items.push(
    {
      label: 'Rafraîchir la détection USB',
      click: () => {
        clearWindowsProbeCache();
        clearWindowsPaperFormsCache();
        void getWorkstationPrinterState(true);
      },
    },
    {
      label: 'Ouvrir le dossier des logs',
      click: () => void openLogsDirectory(),
    },
    { type: 'separator' },
    {
      label: 'Démarrer automatiquement avec Windows / macOS',
      type: 'checkbox',
      checked: cfg.openAtLogin,
      click: (menuItem) => {
        configStore.setAgentSettings({ openAtLogin: menuItem.checked });
        syncLoginItemSetting(menuItem.checked);
        refreshTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: 'Quitter LogaPrint',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  );

  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function createSystemTray(): void {
  try {
    const icon = fs.existsSync(TRAY_ICON_PATH)
      ? nativeImage.createFromPath(TRAY_ICON_PATH).resize({ width: 18, height: 18 })
      : nativeImage.createEmpty();

    tray = new Tray(icon);
    tray.setToolTip('LogaPrint — Service d’impression silencieuse actif');
    tray.on('double-click', () => openSetupScreen('manual'));
    refreshTrayMenu();
  } catch (err) {
    logger.warn('Impossible de créer l’icône System Tray', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function buildAppMenu(): void {
  const appTitle = configStore.load().appTitle || 'LogaPrint';
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: appTitle,
      submenu: [
        {
          label: `Ouvrir ${appTitle}`,
          click: () => loadAppOrSetup(),
        },
        {
          label: 'Configuration poste (Agent, Serveur & Imprimantes)',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => openSetupScreen('manual'),
        },
        { type: 'separator' },
        {
          label: 'Rafraîchir la détection des imprimantes',
          click: () => {
            clearWindowsProbeCache();
            clearWindowsPaperFormsCache();
            void getWorkstationPrinterState(true);
          },
        },
        {
          label: 'Ouvrir le dossier des logs (Support)',
          click: () => void openLogsDirectory(),
        },
        { type: 'separator' },
        {
          label: 'Réduire en arrière-plan (barre des tâches)',
          click: () => mainWindow?.hide(),
        },
        {
          label: 'Quitter LogaPrint',
          accelerator: 'CmdOrCtrl+Q',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ],
    },
    {
      label: 'Édition',
      submenu: [
        { role: 'undo', label: 'Annuler' },
        { role: 'redo', label: 'Rétablir' },
        { type: 'separator' },
        { role: 'cut', label: 'Couper' },
        { role: 'copy', label: 'Copier' },
        { role: 'paste', label: 'Coller' },
        { role: 'selectAll', label: 'Tout sélectionner' },
      ],
    },
    {
      label: 'Affichage',
      submenu: [
        // Volontairement CmdOrCtrl+R et NON F5 : laisse F5 libre pour les raccourcis métier (ex. Loga Pharma)
        { role: 'reload', label: 'Actualiser', accelerator: 'CmdOrCtrl+R' },
        { role: 'forceReload', label: 'Recharger sans cache', accelerator: 'CmdOrCtrl+Shift+R' },
        { type: 'separator' },
        { role: 'resetZoom', label: 'Zoom 100 %' },
        { role: 'zoomIn', label: 'Agrandir' },
        { role: 'zoomOut', label: 'Réduire' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Plein écran' },
        {
          label: 'Outils de développement (Support)',
          accelerator: 'F12',
          click: () => mainWindow?.webContents.toggleDevTools(),
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpcHandlers(): void {
  // --- Bridge Imprimantes (accessible par l'app autorisée + setup.html) ---
  ipcMain.handle(IPC_CHANNELS.PRINTER_GET_STATE, async (event, opts?: { forceRefresh?: boolean }) => {
    if (!isAuthorizedPrinterFrame(event.senderFrame)) {
      throw new Error('UNAUTHORIZED_ORIGIN');
    }
    return await getWorkstationPrinterState(Boolean(opts?.forceRefresh));
  });

  ipcMain.handle(
    IPC_CHANNELS.PRINTER_SET_OVERRIDE,
    async (event, format: PrintFormat, printerName: string | null) => {
      if (!isAuthorizedPrinterFrame(event.senderFrame)) {
        throw new Error('UNAUTHORIZED_ORIGIN');
      }
      if (!isValidFormat(format)) {
        throw new Error(`Format invalide : ${String(format)}`);
      }
      configStore.setPrinterOverride(format, printerName);
      logger.info('Surcharge imprimante modifiée (IPC)', { format, printerName });
      return await getWorkstationPrinterState(false);
    },
  );

  ipcMain.handle(IPC_CHANNELS.PRINTER_RESET_OVERRIDES, async (event) => {
    if (!isAuthorizedPrinterFrame(event.senderFrame)) {
      throw new Error('UNAUTHORIZED_ORIGIN');
    }
    configStore.resetPrinterOverrides();
    logger.info('Surcharges imprimantes réinitialisées en Auto (IPC)');
    return await getWorkstationPrinterState(true);
  });

  ipcMain.handle(IPC_CHANNELS.PRINTER_PRINT_HTML, async (event, request: PrintHtmlRequest): Promise<PrintResult> => {
    if (!isAuthorizedPrinterFrame(event.senderFrame)) {
      return {
        success: false,
        format: isValidFormat(request?.format) ? request.format : 'A4',
        errorCode: 'UNAUTHORIZED_ORIGIN',
        errorMessage: 'Origine non autorisée à imprimer.',
      };
    }
    return await executeHtmlPrint(request, 'ipc-html');
  });

  ipcMain.handle(
    IPC_CHANNELS.PRINTER_PRINT_CURRENT_PAGE,
    async (event, request?: PrintCurrentPageRequest): Promise<PrintResult> => {
      const format: PrintFormat = isValidFormat(request?.format) ? request.format : 'A4';
      if (!isAuthorizedPrinterFrame(event.senderFrame)) {
        return {
          success: false,
          format,
          errorCode: 'UNAUTHORIZED_ORIGIN',
          errorMessage: 'Origine non autorisée à imprimer.',
        };
      }

      const state = await getWorkstationPrinterState(false);
      const target = resolveTargetPrinter(state, format, request?.options?.printerNameOverride);
      if ('error' in target) {
        logPrintOutcome('ipc-current-page', target.error);
        return target.error;
      }

      const result = await printQueue.enqueueFor(target.printerName, async () => {
        return await printCurrentWebContentsSilently({
          webContents: event.sender,
          format,
          printerName: target.printerName,
          selectionSource: target.source,
          options: request?.options,
        });
      });
      logPrintOutcome('ipc-current-page', result);
      return result;
    },
  );

  ipcMain.handle(IPC_CHANNELS.PRINTER_PRINT_PDF, async (event, request: PrintPdfRequest): Promise<PrintResult> => {
    if (!isAuthorizedPrinterFrame(event.senderFrame)) {
      return {
        success: false,
        format: isValidFormat(request?.format) ? request.format : 'A4',
        errorCode: 'UNAUTHORIZED_ORIGIN',
        errorMessage: 'Origine non autorisée à imprimer.',
      };
    }
    return await executePdfPrint(request, 'ipc-pdf');
  });

  ipcMain.handle(IPC_CHANNELS.PRINTER_PREPARE_RECEIPT, (event): void => {
    if (isAuthorizedPrinterFrame(event.senderFrame)) printWaker.request();
  });

  ipcMain.handle(
    IPC_CHANNELS.PRINTER_PRINT_TEST,
    async (event, format: PrintFormat, printerNameOverride?: string): Promise<PrintResult> => {
      if (!isAuthorizedPrinterFrame(event.senderFrame)) {
        return {
          success: false,
          format: isValidFormat(format) ? format : 'A4',
          errorCode: 'UNAUTHORIZED_ORIGIN',
          errorMessage: 'Origine non autorisée.',
        };
      }
      return await executeTestPrint(format, printerNameOverride, 'ipc-test');
    },
  );

  ipcMain.handle(IPC_CHANNELS.PRINTER_OPEN_SETUP, async (event) => {
    if (!isAuthorizedPrinterFrame(event.senderFrame)) {
      throw new Error('UNAUTHORIZED_ORIGIN');
    }
    openSetupScreen('manual');
  });

  // --- Bridge Configuration Poste (STRICTEMENT réservé à assets/setup.html) ---
  ipcMain.handle(IPC_CHANNELS.SETUP_GET_CONFIG, async (event): Promise<ServerConfigState> => {
    if (!isSetupFrame(event.senderFrame)) {
      throw new Error('UNAUTHORIZED_ORIGIN');
    }
    return getServerConfigState();
  });

  ipcMain.handle(IPC_CHANNELS.SETUP_TEST_URL, async (event, rawUrl: string): Promise<ServerTestResult> => {
    if (!isSetupFrame(event.senderFrame)) {
      throw new Error('UNAUTHORIZED_ORIGIN');
    }
    return await testServerReachability(rawUrl);
  });

  ipcMain.handle(IPC_CHANNELS.SETUP_SAVE_AND_LAUNCH, async (event, rawUrl: string) => {
    if (!isSetupFrame(event.senderFrame)) {
      throw new Error('UNAUTHORIZED_ORIGIN');
    }
    try {
      const saved = configStore.setServerUrl(rawUrl);
      logger.info('Adresse serveur enregistrée', { serverUrl: saved.serverUrl });
      refreshTrayMenu();
      if (saved.serverUrl && mainWindow && !mainWindow.isDestroyed()) {
        await mainWindow.loadURL(saved.serverUrl);
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.SETUP_SAVE_AGENT_SETTINGS,
    async (event, settings: AgentSettingsUpdate) => {
      if (!isSetupFrame(event.senderFrame)) {
        throw new Error('UNAUTHORIZED_ORIGIN');
      }
      try {
        const saved = configStore.setAgentSettings({
          allowedOrigins: settings?.allowedOrigins,
          allowPrivateLanOrigins: settings?.allowPrivateLanOrigins,
          openAtLogin: settings?.openAtLogin,
        });
        syncLoginItemSetting(saved.openAtLogin);
        refreshTrayMenu();
        logger.info('Paramètres agent local mis à jour', {
          allowPrivateLanOrigins: saved.allowPrivateLanOrigins,
          allowedOriginsCount: saved.allowedOrigins.length,
          openAtLogin: saved.openAtLogin,
        });
        return { ok: true, config: getServerConfigState() };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.SETUP_OPEN_LOGS, async (event) => {
    if (!isSetupFrame(event.senderFrame)) {
      throw new Error('UNAUTHORIZED_ORIGIN');
    }
    return await openLogsDirectory();
  });
}

function createMainWindow(options?: { show?: boolean; load?: boolean }): void {
  const preloadPath = path.resolve(__dirname, '../preload/index.js');
  const appTitle = configStore.load().appTitle || 'LogaPrint';
  const show = options?.show !== false;

  mainWindow = new BrowserWindow({
    title: appTitle,
    show,
    width: 1200,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#f8fafc',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (show && configStore.load().serverUrl) {
    mainWindow.maximize();
  }

  // Liens externes -> navigateur système ; popups même origine -> fenêtre LogaPrint avec bridge
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const allowedOrigin = extractOrigin(configStore.load().serverUrl);
    const targetOrigin = extractOrigin(url);
    if (allowedOrigin && targetOrigin === allowedOrigin) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          webPreferences: {
            preload: preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDesc, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    if (errorCode === -3) return;
    if (validatedURL && validatedURL.startsWith(SETUP_FILE_URL)) return;
    logger.warn('Serveur LAN injoignable', { errorCode, errorDesc, validatedURL });
    openSetupScreen('unreachable');
  });

  // La page signale une saisie non enregistrée : sans cette question, Electron refuserait la
  // fermeture sans rien afficher.
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    if (!mainWindow) return;
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      title: appTitle,
      message: 'Une saisie n’est pas enregistrée.',
      detail: 'Si vous continuez, elle sera perdue.',
      buttons: ['Rester', 'Quitter sans enregistrer'],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice === 1) event.preventDefault();
  });

  // Fermer la fenêtre libère l'application web (mémoire, processeur). L'agent HTTP et l'icône
  // restent actifs : voir `window-all-closed`.
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  if (show && options?.load !== false) {
    const { serverUrl } = configStore.load();
    if (serverUrl) {
      void mainWindow.loadURL(serverUrl);
    } else {
      void mainWindow.loadFile(SETUP_HTML_PATH, { query: { reason: 'first_run' } });
    }
  }
}

async function startLocalHttpAgent(): Promise<void> {
  localHttpServer = new LocalPrintHttpServer({
    getConfig: () => configStore.load(),
    getAppVersion: () => app.getVersion(),
    getState: (forceRefresh) => getWorkstationPrinterState(forceRefresh),
    setOverride: async (format, printerName) => {
      configStore.setPrinterOverride(format, printerName);
      logger.info('Surcharge imprimante modifiée (HTTP)', { format, printerName });
      return await getWorkstationPrinterState(false);
    },
    resetOverrides: async () => {
      configStore.resetPrinterOverrides();
      logger.info('Surcharges imprimantes réinitialisées en Auto (HTTP)');
      return await getWorkstationPrinterState(true);
    },
    printHtml: (request) => executeHtmlPrint(request, 'http-html'),
    printPdf: (request) => executePdfPrint(request, 'http-pdf'),
    printTestPage: (format, override) => executeTestPrint(format, override, 'http-test'),
    prepareReceiptPrint: () => printWaker.request(),
    openSetup: () => openSetupScreen('manual'),
    logger,
  });

  const targetPort = configStore.load().localPort;
  try {
    await localHttpServer.start(targetPort);
  } catch (err) {
    logger.error('Impossible de démarrer l’agent HTTP local', {
      port: targetPort,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// Empêche l'ouverture de 2 instances sur le même comptoir Windows
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // Un double-clic sur l'icône LogaPrint réaffiche la fenêtre (ou l'écran de configuration)
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else {
      loadAppOrSetup();
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
    void localHttpServer?.stop();
  });

  app.whenReady().then(async () => {
    const resolvedStorage = resolveWorkstationStorageDir({
      userDataDir: app.getPath('userData'),
    });
    storageScope = resolvedStorage.scope;
    logger = new AppLogger(resolvedStorage.storageDir);

    const seedConfigPath = path.join(path.dirname(process.execPath), 'default-config.json');
    configStore = new WorkstationConfigStore({
      storageDir: resolvedStorage.storageDir,
      seedConfigPath,
      overrideServerUrl: parseCliServerUrl(),
      overrideLocalPort: parseCliPort(),
    });

    const cfg = configStore.load();
    logger.info('Démarrage LogaPrint', {
      version: app.getVersion(),
      platform: process.platform,
      workstation: os.hostname(),
      storageScope,
      storageDir: resolvedStorage.storageDir,
      localPort: cfg.localPort,
      background: shouldStartInBackground(),
      serverUrl: cfg.serverUrl || '(mode agent Chrome/Edge)',
    });

    syncLoginItemSetting(cfg.openAtLogin);
    ensurePrinterUtilityWindow();
    await startLocalHttpAgent();

    // Préchauffe la sonde Windows en arrière-plan (cache 30 min invalidé si USB change)
    // puis lit les formats papier de l'imprimante ticket et prépare la fenêtre de rendu.
    void getWorkstationPrinterState(true).catch(() => undefined);
    if (canPrintThermalViaSumatra()) {
      void warmUpThermalWindow().catch(() => undefined);
    }

    buildAppMenu();
    registerIpcHandlers();
    createSystemTray();

    if (!shouldStartInBackground()) {
      createMainWindow({ show: true });
    }

    app.on('activate', () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        loadAppOrSetup();
      } else {
        mainWindow.show();
      }
    });
  });

  // En mode agent arrière-plan (Tray actif), la fermeture de fenêtre ne quitte PAS LogaPrint
  app.on('window-all-closed', () => {
    if (!tray && process.platform !== 'darwin') {
      app.quit();
    }
  });
}

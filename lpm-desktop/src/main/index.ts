import { app, BrowserWindow, ipcMain, Menu, shell, WebFrameMain } from 'electron';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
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
import { extractOrigin, normalizeServerUrl, WorkstationConfigStore } from './config-store';
import { printCurrentWebContentsSilently, printHtmlSilently } from './html-printer';
import { AppLogger } from './logger';
import { detectPdfEngine, printPdfSilently } from './pdf-printer';
import { PerPrinterPrintQueue } from './print-queue';
import { RawElectronPrinter, resolveWorkstationPrinters } from './printer-classifier';
import { buildTestPageHtml } from './test-pages';
import { clearWindowsProbeCache, probeWindowsPrinters } from './windows-printer-probe';

// Limites de sécurité IPC pour éviter toute saturation mémoire accidentelle
const MAX_HTML_PAYLOAD_BYTES = 30 * 1024 * 1024; // 30 Mo
const MAX_PDF_BASE64_CHARS = 70 * 1024 * 1024; // ~50 Mo PDF brut

let mainWindow: BrowserWindow | null = null;
let configStore: WorkstationConfigStore;
let logger: AppLogger;
const printQueue = new PerPrinterPrintQueue();

const ASSETS_DIR = path.resolve(__dirname, '../../assets');
const SETUP_HTML_PATH = path.join(ASSETS_DIR, 'setup.html');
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

async function getWorkstationPrinterState(forceRefresh = false): Promise<WorkstationPrinterState> {
  const wc = mainWindow?.webContents;
  const rawPrinters: RawElectronPrinter[] = wc ? await wc.getPrintersAsync() : [];
  const probeMap = await probeWindowsPrinters({ forceRefresh });
  const cfg = configStore.load();

  const { printers, resolved } = resolveWorkstationPrinters(rawPrinters, cfg.overrides, probeMap);
  const pdfEngineInfo = detectPdfEngine();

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

function logPrintOutcome(kind: string, result: PrintResult): void {
  const meta = {
    kind,
    format: result.format,
    printer: result.printerUsed,
    source: result.selectionSource,
    engine: result.engine,
    durationMs: result.durationMs,
    errorCode: result.errorCode,
  };
  if (result.success) {
    logger.info('Impression réussie', meta);
  } else {
    logger.error(result.errorMessage || 'Échec impression', meta);
  }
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

function openSetupScreen(reason?: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const query = reason ? { reason } : undefined;
  void mainWindow.loadFile(SETUP_HTML_PATH, { query });
}

function loadAppOrSetup(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const { serverUrl } = configStore.load();
  if (!serverUrl) {
    openSetupScreen('first_run');
    return;
  }
  void mainWindow.loadURL(serverUrl);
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
          label: 'Configuration poste (Serveur & Imprimantes)',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => openSetupScreen('manual'),
        },
        { type: 'separator' },
        {
          label: 'Rafraîchir la détection des imprimantes',
          click: () => {
            clearWindowsProbeCache();
            void getWorkstationPrinterState(true);
          },
        },
        {
          label: 'Ouvrir le dossier des logs (Support)',
          click: () => void openLogsDirectory(),
        },
        { type: 'separator' },
        { role: 'quit', label: 'Quitter' },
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
        { role: 'reload', label: 'Actualiser', accelerator: 'F5' },
        { role: 'forceReload', label: 'Recharger sans cache' },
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
      logger.info('Surcharge imprimante modifiée', { format, printerName });
      return await getWorkstationPrinterState(false);
    },
  );

  ipcMain.handle(IPC_CHANNELS.PRINTER_RESET_OVERRIDES, async (event) => {
    if (!isAuthorizedPrinterFrame(event.senderFrame)) {
      throw new Error('UNAUTHORIZED_ORIGIN');
    }
    configStore.resetPrinterOverrides();
    logger.info('Surcharges imprimantes réinitialisées en Auto');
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

    if (!request || !isValidFormat(request.format)) {
      return {
        success: false,
        format: 'A4',
        errorCode: 'INVALID_PAYLOAD',
        errorMessage: 'Format d’impression HTML invalide.',
      };
    }

    if (typeof request.html !== 'string' || Buffer.byteLength(request.html, 'utf8') > MAX_HTML_PAYLOAD_BYTES) {
      return {
        success: false,
        format: request.format,
        errorCode: 'INVALID_PAYLOAD',
        errorMessage: 'Le document HTML est invalide ou dépasse la taille maximale autorisée (30 Mo).',
      };
    }

    const state = await getWorkstationPrinterState(false);
    const target = resolveTargetPrinter(state, request.format, request.options?.printerNameOverride);
    if ('error' in target) {
      logPrintOutcome('html', target.error);
      return target.error;
    }

    const result = await printQueue.enqueueFor(target.printerName, async () => {
      return await printHtmlSilently({
        format: request.format,
        html: request.html,
        printerName: target.printerName,
        selectionSource: target.source,
        options: request.options,
      });
    });
    logPrintOutcome('html', result);
    return result;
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
        logPrintOutcome('current-page', target.error);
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
      logPrintOutcome('current-page', result);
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
    const target = resolveTargetPrinter(state, request.format, request.options?.printerNameOverride);
    if ('error' in target) {
      logPrintOutcome('pdf', target.error);
      return target.error;
    }

    const result = await printQueue.enqueueFor(target.printerName, async () => {
      return await printPdfSilently({
        format: request.format,
        pdfBase64: request.pdfBase64,
        printerName: target.printerName,
        selectionSource: target.source,
        options: request.options,
      });
    });
    logPrintOutcome('pdf', result);
    return result;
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
      if (!isValidFormat(format)) {
        return {
          success: false,
          format: 'A4',
          errorCode: 'INVALID_PAYLOAD',
          errorMessage: 'Format de test invalide.',
        };
      }

      const state = await getWorkstationPrinterState(true);
      const target = resolveTargetPrinter(state, format, printerNameOverride);
      if ('error' in target) {
        logPrintOutcome('test-page', target.error);
        return target.error;
      }

      const html = buildTestPageHtml(format, {
        workstationName: state.workstationName,
        printerName: target.printerName,
        appTitle: configStore.load().appTitle || 'LogaPrint',
      });

      const result = await printQueue.enqueueFor(target.printerName, async () => {
        return await printHtmlSilently({
          format,
          html,
          printerName: target.printerName,
          selectionSource: target.source,
        });
      });
      logPrintOutcome('test-page', result);
      return result;
    },
  );

  ipcMain.handle(IPC_CHANNELS.PRINTER_OPEN_SETUP, async (event) => {
    if (!isAuthorizedPrinterFrame(event.senderFrame)) {
      throw new Error('UNAUTHORIZED_ORIGIN');
    }
    openSetupScreen('manual');
  });

  // --- Bridge Configuration Serveur (STRICTEMENT réservé à assets/setup.html) ---
  ipcMain.handle(IPC_CHANNELS.SETUP_GET_CONFIG, async (event): Promise<ServerConfigState> => {
    if (!isSetupFrame(event.senderFrame)) {
      throw new Error('UNAUTHORIZED_ORIGIN');
    }
    const cfg = configStore.load();
    return {
      serverUrl: cfg.serverUrl,
      appTitle: cfg.appTitle || 'LogaPrint',
      workstationName: os.hostname(),
      appVersion: app.getVersion(),
    };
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
      if (mainWindow && !mainWindow.isDestroyed()) {
        await mainWindow.loadURL(saved.serverUrl);
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(IPC_CHANNELS.SETUP_OPEN_LOGS, async (event) => {
    if (!isSetupFrame(event.senderFrame)) {
      throw new Error('UNAUTHORIZED_ORIGIN');
    }
    return await openLogsDirectory();
  });
}

function createMainWindow(): void {
  const preloadPath = path.resolve(__dirname, '../preload/index.js');
  const appTitle = configStore.load().appTitle || 'LogaPrint';

  mainWindow = new BrowserWindow({
    title: appTitle,
    width: 1366,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#f8fafc',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.maximize();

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

  // Si le serveur LAN est injoignable (ex. démarrage Docker ou changement IP)
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDesc, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    // -3 = ERR_ABORTED (navigation normale interrompue par une redirection)
    if (errorCode === -3) return;
    if (validatedURL && validatedURL.startsWith(SETUP_FILE_URL)) return;
    logger.warn('Serveur LAN injoignable', { errorCode, errorDesc, validatedURL });
    openSetupScreen('unreachable');
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  loadAppOrSetup();
}

// Empêche l'ouverture de 2 instances sur le même comptoir Windows
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    const userDataDir = app.getPath('userData');
    logger = new AppLogger(userDataDir);

    const seedConfigPath = path.join(path.dirname(process.execPath), 'default-config.json');
    configStore = new WorkstationConfigStore({
      storageDir: userDataDir,
      seedConfigPath,
      overrideServerUrl: parseCliServerUrl(),
    });

    const cfg = configStore.load();
    logger.info('Démarrage LogaPrint', {
      version: app.getVersion(),
      platform: process.platform,
      workstation: os.hostname(),
      appTitle: cfg.appTitle,
      serverUrl: cfg.serverUrl || '(non configuré)',
    });

    // Préchauffe la sonde Windows en arrière-plan (évite la latence .NET à froid sur la 1re impression)
    void probeWindowsPrinters({ forceRefresh: true });

    buildAppMenu();
    registerIpcHandlers();
    createMainWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}

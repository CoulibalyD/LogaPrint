import { contextBridge, ipcRenderer } from 'electron';
import type {
  AgentSettingsUpdate,
  LpmPrinterBridge,
  LpmSetupBridge,
  PrintCurrentPageRequest,
  PrintFormat,
  PrintHtmlRequest,
  PrintPdfRequest,
} from '../shared/types';

// Constantes inlinées volontairement : dans Electron avec sandbox: true,
// le script preload ne doit faire aucun require() de fichier local relatif.
const CHANNELS = {
  PRINTER_GET_STATE: 'lpm:printer:get-state',
  PRINTER_SET_OVERRIDE: 'lpm:printer:set-override',
  PRINTER_RESET_OVERRIDES: 'lpm:printer:reset-overrides',
  PRINTER_PRINT_HTML: 'lpm:printer:print-html',
  PRINTER_PRINT_CURRENT_PAGE: 'lpm:printer:print-current-page',
  PRINTER_PRINT_PDF: 'lpm:printer:print-pdf',
  PRINTER_PRINT_TEST: 'lpm:printer:print-test',
  PRINTER_PREPARE_RECEIPT: 'lpm:printer:prepare-receipt',
  PRINTER_OPEN_SETUP: 'lpm:printer:open-setup',
  SETUP_GET_CONFIG: 'lpm:setup:get-config',
  SETUP_TEST_URL: 'lpm:setup:test-url',
  SETUP_SAVE_AND_LAUNCH: 'lpm:setup:save-and-launch',
  SETUP_SAVE_AGENT_SETTINGS: 'lpm:setup:save-agent-settings',
  SETUP_OPEN_LOGS: 'lpm:setup:open-logs',
} as const;

const printerBridge: LpmPrinterBridge = {
  isDesktopApp: true,
  version: '2.0.4',
  getState: (options) => ipcRenderer.invoke(CHANNELS.PRINTER_GET_STATE, options),
  setOverride: (format: PrintFormat, printerName: string | null) =>
    ipcRenderer.invoke(CHANNELS.PRINTER_SET_OVERRIDE, format, printerName),
  resetOverrides: () => ipcRenderer.invoke(CHANNELS.PRINTER_RESET_OVERRIDES),
  printHtml: (request: PrintHtmlRequest) => ipcRenderer.invoke(CHANNELS.PRINTER_PRINT_HTML, request),
  printCurrentPage: (request?: PrintCurrentPageRequest) =>
    ipcRenderer.invoke(CHANNELS.PRINTER_PRINT_CURRENT_PAGE, request),
  printPdf: (request: PrintPdfRequest) => ipcRenderer.invoke(CHANNELS.PRINTER_PRINT_PDF, request),
  printTestPage: (format: PrintFormat, printerNameOverride?: string) =>
    ipcRenderer.invoke(CHANNELS.PRINTER_PRINT_TEST, format, printerNameOverride),
  prepareReceiptPrint: () => ipcRenderer.invoke(CHANNELS.PRINTER_PREPARE_RECEIPT),
  openServerSetup: () => ipcRenderer.invoke(CHANNELS.PRINTER_OPEN_SETUP),
};

// Expose le nom officiel `window.logaPrint` et conserve `window.lpmPrinter`
// comme alias 100 % rétrocompatible pour les intégrations existantes.
contextBridge.exposeInMainWorld('logaPrint', printerBridge);
contextBridge.exposeInMainWorld('lpmPrinter', printerBridge);

// Exposé uniquement pour la page interne setup.html (vérifié aussi côté main process)
if (window.location.protocol === 'file:') {
  const setupBridge: LpmSetupBridge = {
    getServerConfig: () => ipcRenderer.invoke(CHANNELS.SETUP_GET_CONFIG),
    testServerUrl: (rawUrl: string) => ipcRenderer.invoke(CHANNELS.SETUP_TEST_URL, rawUrl),
    saveServerUrlAndLaunch: (rawUrl: string) =>
      ipcRenderer.invoke(CHANNELS.SETUP_SAVE_AND_LAUNCH, rawUrl),
    saveAgentSettings: (settings: AgentSettingsUpdate) =>
      ipcRenderer.invoke(CHANNELS.SETUP_SAVE_AGENT_SETTINGS, settings),
    openLogsFolder: () => ipcRenderer.invoke(CHANNELS.SETUP_OPEN_LOGS),
  };
  contextBridge.exposeInMainWorld('lpmSetup', setupBridge);
}

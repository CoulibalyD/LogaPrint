/**
 * Contrat partagé entre le lanceur bureau Electron (lpm-desktop)
 * et le frontend Next.js (Loga Pharma - LPM).
 */

export type PrintFormat = 'THERMAL_80' | 'A4' | 'LABEL_ROLL';

export type LabelMode = 'ROLL_50x30' | 'SHEET_A4';

export type PrinterCategory = PrintFormat | 'UNKNOWN';

export type PrinterSelectionSource = 'manual' | 'auto' | 'default_fallback' | 'none';

export interface PaperSizeMm {
  widthMm: number;
  heightMm: number;
  source: 'windows_probe' | 'electron_options' | 'unknown';
}

export interface DetectedPrinter {
  /** Nom système Windows/OS exact (passé à deviceName / SumatraPDF / lp) */
  name: string;
  /** Nom lisible affiché à l'utilisateur */
  displayName: string;
  /** Description ou nom du pilote remonté par Electron */
  description: string;
  /** Nom du pilote Windows (si sondé via PowerShell/.NET) */
  driverName?: string;
  /** Port Windows (ex: USB001, IP_192.168.1.20) */
  portName?: string;
  /** Imprimante par défaut configurée dans l'OS */
  isDefault: boolean;
  /** True si imprimante virtuelle (Microsoft Print to PDF, Fax, OneNote, XPS...) */
  isVirtual: boolean;
  /** Code statut brut OS (0 = prête sous Windows) */
  statusCode: number;
  /** Indique si l'imprimante semble hors-ligne ou en erreur */
  isOffline: boolean;
  /** Dimensions papier du pilote OS en millimètres (si disponibles) */
  paperSizeMm?: PaperSizeMm;
  /** Catégorie auto-détectée par le moteur de classification */
  detectedCategory: PrinterCategory;
  /** Score de confiance de la détection (0 à 100) */
  confidence: number;
  /** Raisons détaillées (utile au support en officine) */
  detectionReasons: string[];
}

export interface FormatResolution {
  format: PrintFormat;
  printerName: string | null;
  printer: DetectedPrinter | null;
  source: PrinterSelectionSource;
  /** Avertissement si une imprimante forcée manuellement n'est plus connectée */
  warning?: string;
}

export type PrinterOverrides = Partial<Record<PrintFormat, string | null>>;

export interface WorkstationPrinterState {
  appVersion: string;
  platform: string;
  workstationName: string;
  pdfEngineReady: boolean;
  pdfEngine: 'sumatrapdf' | 'cups-lp' | 'electron-fallback';
  printers: DetectedPrinter[];
  overrides: PrinterOverrides;
  resolved: Record<PrintFormat, FormatResolution>;
}

export interface PrintHtmlOptions {
  /** Largeur papier thermique en mm (défaut : 80 ; mettre 58 pour rouleau 58 mm) */
  paperWidthMm?: number;
  /** Avance papier supplémentaire en bas du ticket thermique en mm (défaut : 8) */
  thermalBottomFeedMm?: number;
  /** Mode paysage */
  landscape?: boolean;
  /** Nombre d'exemplaires (défaut : 1) */
  copies?: number;
  /** Forcer une imprimante spécifique uniquement pour cette impression */
  printerNameOverride?: string;
  /** Nom lisible du job d'impression */
  jobName?: string;
}

export interface PrintPdfOptions {
  /**
   * Mise à l'échelle PDF :
   * - 'noscale' : 1:1 exact en mm (recommandé pour étiquettes 50x30 et planches A4 4x10)
   * - 'fit'     : ajuste à la zone imprimable
   * - 'shrink'  : réduit uniquement si le document dépasse
   */
  scale?: 'noscale' | 'fit' | 'shrink';
  /**
   * Orientation explicite :
   * - 'auto' (défaut) : respecte la MediaBox native du PDF (évite la double rotation SumatraPDF)
   * - 'portrait'      : force le portrait
   * - 'landscape'     : force le paysage
   */
  orientation?: 'auto' | 'portrait' | 'landscape';
  /** @deprecated Préférez `orientation`. Ignoré si le PDF est déjà nativement en paysage. */
  landscape?: boolean;
  /** Nombre d'exemplaires (défaut : 1) */
  copies?: number;
  /** Forcer une imprimante spécifique uniquement pour cette impression */
  printerNameOverride?: string;
  /** Nom lisible du job d'impression */
  jobName?: string;
}

export interface PrintHtmlRequest {
  format: PrintFormat;
  html: string;
  /** Optionnel : lot de souches/tickets HTML distincts (imprimés séquentiellement avec découpe propre) */
  htmlPages?: string[];
  options?: PrintHtmlOptions;
}

export interface PrintPdfRequest {
  format: PrintFormat;
  /** Contenu PDF encodé en base64 (sans préfixe data:application/pdf;base64,) */
  pdfBase64: string;
  options?: PrintPdfOptions;
}

export interface PrintCurrentPageRequest {
  format?: PrintFormat;
  options?: Pick<
    PrintHtmlOptions,
    'landscape' | 'copies' | 'printerNameOverride' | 'jobName' | 'paperWidthMm' | 'thermalBottomFeedMm'
  >;
}

export type PrintErrorCode =
  | 'NO_PRINTER_FOR_FORMAT'
  | 'PRINTER_NOT_FOUND'
  | 'PRINT_FAILED'
  | 'PDF_ENGINE_UNAVAILABLE'
  | 'INVALID_PAYLOAD'
  | 'TIMEOUT'
  | 'UNAUTHORIZED_ORIGIN';

export interface PrintResult {
  success: boolean;
  format: PrintFormat;
  printerUsed?: string;
  selectionSource?: PrinterSelectionSource;
  engine?:
    | 'electron-html'
    | 'electron-current-page'
    | 'sumatrapdf'
    | 'cups-lp'
    | 'electron-pdf-fallback'
    | 'windows-gdi'
    | 'browser-fallback';
  /** Format papier réellement demandé au pilote (tickets Windows), pour le diagnostic */
  paperUsed?: string;
  durationMs?: number;
  errorCode?: PrintErrorCode;
  errorMessage?: string;
}

export interface LpmPrinterBridge {
  readonly isDesktopApp: true;
  readonly version: string;
  getState(options?: { forceRefresh?: boolean }): Promise<WorkstationPrinterState>;
  setOverride(format: PrintFormat, printerName: string | null): Promise<WorkstationPrinterState>;
  resetOverrides(): Promise<WorkstationPrinterState>;
  printHtml(request: PrintHtmlRequest): Promise<PrintResult>;
  printCurrentPage?(request?: PrintCurrentPageRequest): Promise<PrintResult>;
  printPdf(request: PrintPdfRequest): Promise<PrintResult>;
  printTestPage(format: PrintFormat, printerNameOverride?: string): Promise<PrintResult>;
  /** Réveille LogaPrint à l'affichage d'un ticket, avant l'impression. N'imprime rien. */
  prepareReceiptPrint?(): Promise<void>;
  openServerSetup(): Promise<void>;
}

export interface ServerConfigState {
  serverUrl: string;
  appTitle: string;
  workstationName: string;
  appVersion: string;
  localPort: number;
  agentUrl: string;
  agentRunning: boolean;
  allowedOrigins: string[];
  allowPrivateLanOrigins: boolean;
  openAtLogin: boolean;
  storageScope: 'machine' | 'user' | 'custom';
  configPath: string;
}

export interface AgentSettingsUpdate {
  allowedOrigins?: string[];
  allowPrivateLanOrigins?: boolean;
  openAtLogin?: boolean;
}

export interface ServerTestResult {
  ok: boolean;
  statusCode?: number;
  normalizedUrl?: string;
  error?: string;
}

export interface LpmSetupBridge {
  getServerConfig(): Promise<ServerConfigState>;
  testServerUrl(rawUrl: string): Promise<ServerTestResult>;
  saveServerUrlAndLaunch(rawUrl: string): Promise<{ ok: boolean; error?: string }>;
  saveAgentSettings(settings: AgentSettingsUpdate): Promise<{ ok: boolean; config?: ServerConfigState; error?: string }>;
  openLogsFolder(): Promise<{ ok: boolean; path?: string; error?: string }>;
}

export const ALL_PRINT_FORMATS: readonly PrintFormat[] = ['THERMAL_80', 'A4', 'LABEL_ROLL'] as const;

export const IPC_CHANNELS = {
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

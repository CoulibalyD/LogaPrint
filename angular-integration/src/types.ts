/**
 * Contrat TypeScript partagé côté frontend Angular pour le pont d'impression
 * silencieux multi-formats exposé par le lanceur bureau Electron (lpm-desktop).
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
    name: string;
    displayName: string;
    description: string;
    driverName?: string;
    portName?: string;
    isDefault: boolean;
    isVirtual: boolean;
    statusCode: number;
    isOffline: boolean;
    paperSizeMm?: PaperSizeMm;
    detectedCategory: PrinterCategory;
    confidence: number;
    detectionReasons: string[];
}

export interface FormatResolution {
    format: PrintFormat;
    printerName: string | null;
    printer: DetectedPrinter | null;
    source: PrinterSelectionSource;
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
    /** Largeur papier thermique en mm (défaut : 80 ; 58 pour mini-thermique) */
    paperWidthMm?: number;
    /** Avance papier supplémentaire en bas du ticket thermique en mm (défaut : 8) */
    thermalBottomFeedMm?: number;
    landscape?: boolean;
    copies?: number;
    printerNameOverride?: string;
    jobName?: string;
    /**
     * Si true (défaut), bascule sur window.print() lorsque le format demandé n'a aucune
     * imprimante détectée sur le poste.
     */
    fallbackToBrowserOnMissingPrinter?: boolean;
    /** Si true, bascule sur window.print() même en cas d'échec du spooler Electron */
    fallbackToBrowserOnError?: boolean;
}

export type LogaPrintTransportMode = 'electron-bridge' | 'local-http-agent' | 'browser-fallback';

export interface LogaPrintClientConfig {
    /** URL de l'agent local HTTP LogaPrint (défaut : 'http://127.0.0.1:17022') */
    agentUrl?: string;
    /** Active la détection automatique de l'agent local HTTP depuis Chrome / Edge (défaut : true) */
    enableLocalHttpAgent?: boolean;
    /** Timeout du ping /health en ms (défaut : 450) */
    probeTimeoutMs?: number;
    /** Timeout d'une requête d'impression HTTP en ms (défaut : 35000) */
    requestTimeoutMs?: number;
}

export interface LogaPrintAvailability {
    available: boolean;
    mode: LogaPrintTransportMode;
    version?: string;
    agentUrl?: string;
}

export interface PrintPdfOptions {
    /** 'noscale' recommandé pour préserver les dimensions exactes en mm des étiquettes et A4 */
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
    copies?: number;
    printerNameOverride?: string;
    jobName?: string;
    fallbackToBrowserOnMissingPrinter?: boolean;
    fallbackToBrowserOnError?: boolean;
}

export interface PrintLabelPdfOptions extends PrintPdfOptions {
    /**
     * - 'ROLL_50x30' : route vers l'étiqueteuse (LABEL_ROLL)
     * - 'SHEET_A4'   : route vers l'imprimante A4 (planche 4×10)
     */
    labelMode: LabelMode;
}

export interface PrintHtmlRequest {
    format: PrintFormat;
    html: string;
    /** Lot explicite de souches thermiques imprimées séquentiellement avec découpe propre */
    htmlPages?: string[];
    options?: Pick<
        PrintHtmlOptions,
        'paperWidthMm' | 'thermalBottomFeedMm' | 'landscape' | 'copies' | 'printerNameOverride' | 'jobName'
    >;
}

export interface PrintPdfRequest {
    format: PrintFormat;
    pdfBase64: string;
    options?: Pick<
        PrintPdfOptions,
        'scale' | 'orientation' | 'landscape' | 'copies' | 'printerNameOverride' | 'jobName'
    >;
}

export interface PrintCurrentPageRequest {
    format?: PrintFormat;
    options?: Pick<
        PrintHtmlOptions,
        'paperWidthMm' | 'thermalBottomFeedMm' | 'landscape' | 'copies' | 'printerNameOverride' | 'jobName'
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
    openServerSetup(): Promise<void>;
}

export type PdfInput = Blob | ArrayBuffer | Uint8Array | string;

declare global {
    interface Window {
        logaPrint?: LpmPrinterBridge;
        lpmPrinter?: LpmPrinterBridge;
    }
}

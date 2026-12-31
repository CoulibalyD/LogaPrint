/**
 * Façade centrale d'impression côté client (pur TypeScript, compatible ES5, 0 dépendance framework).
 *
 * Double transport transparent :
 * 1. Pont Electron (`window.logaPrint` / `window.lpmPrinter`) si ouvert dans la fenêtre LogaPrint.
 * 2. Agent HTTP local (`http://127.0.0.1:17022`) si ouvert dans Chrome / Edge (arrière-plan Windows).
 * 3. Repli automatique navigateur (`window.print()` via iframe caché) si LogaPrint est absent.
 */

import { printHtmlViaBrowser, printPdfViaBrowser } from './browser-fallback';
import {
    LabelMode,
    LogaPrintAvailability,
    LogaPrintClientConfig,
    LogaPrintTransportMode,
    LpmPrinterBridge,
    PdfInput,
    PrintFormat,
    PrintHtmlOptions,
    PrintLabelPdfOptions,
    PrintPdfOptions,
    PrintResult,
    WorkstationPrinterState
} from './types';

const DEFAULT_AGENT_URL = 'http://127.0.0.1:17022';
const DEFAULT_PROBE_TIMEOUT_MS = 450;
const DEFAULT_REQUEST_TIMEOUT_MS = 35000;
const PROBE_CACHE_TTL_MS = 10000;

interface InternalClientConfig {
    agentUrl: string;
    enableLocalHttpAgent: boolean;
    probeTimeoutMs: number;
    requestTimeoutMs: number;
}

const clientConfig: InternalClientConfig = {
    agentUrl: DEFAULT_AGENT_URL,
    enableLocalHttpAgent: true,
    probeTimeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS
};

let cachedAgentAvailable: boolean | null = null;
let cachedAgentVersion: string | undefined;
let cachedAgentTimestamp = 0;

function getElectronBridge(): LpmPrinterBridge | null {
    if (typeof window === 'undefined') {
        return null;
    }
    const bridge = window.logaPrint || window.lpmPrinter;
    return bridge && bridge.isDesktopApp === true ? bridge : null;
}

export function configureLogaPrint(config: LogaPrintClientConfig): void {
    if (typeof config.agentUrl === 'string' && config.agentUrl.trim()) {
        clientConfig.agentUrl = config.agentUrl.trim().replace(/\/+$/, '');
    }
    if (typeof config.enableLocalHttpAgent === 'boolean') {
        clientConfig.enableLocalHttpAgent = config.enableLocalHttpAgent;
    }
    if (typeof config.probeTimeoutMs === 'number' && config.probeTimeoutMs > 0) {
        clientConfig.probeTimeoutMs = config.probeTimeoutMs;
    }
    if (typeof config.requestTimeoutMs === 'number' && config.requestTimeoutMs > 0) {
        clientConfig.requestTimeoutMs = config.requestTimeoutMs;
    }
    resetLocalAgentProbeCache();
}

export function resetLocalAgentProbeCache(): void {
    cachedAgentAvailable = null;
    cachedAgentVersion = undefined;
    cachedAgentTimestamp = 0;
}

export function getTransportMode(): LogaPrintTransportMode {
    if (getElectronBridge()) {
        return 'electron-bridge';
    }
    if (clientConfig.enableLocalHttpAgent && cachedAgentAvailable === true) {
        return 'local-http-agent';
    }
    return 'browser-fallback';
}

export function isDesktopPrintAvailable(): boolean {
    return getTransportMode() !== 'browser-fallback';
}

async function fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number
): Promise<Response> {
    if (typeof fetch !== 'function') {
        throw new Error('fetch indisponible');
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
        return await fetch(url, {
            ...init,
            signal: controller ? controller.signal : undefined
        });
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

async function probeLocalHttpAgent(forceRefresh = false): Promise<{
    available: boolean;
    version?: string;
}> {
    if (typeof window === 'undefined' || !clientConfig.enableLocalHttpAgent || typeof fetch !== 'function') {
        return { available: false };
    }

    const now = Date.now();
    if (!forceRefresh && cachedAgentAvailable !== null && now - cachedAgentTimestamp < PROBE_CACHE_TTL_MS) {
        return { available: cachedAgentAvailable, version: cachedAgentVersion };
    }

    try {
        const res = await fetchWithTimeout(
            `${clientConfig.agentUrl}/health`,
            { method: 'GET', mode: 'cors', cache: 'no-store' },
            clientConfig.probeTimeoutMs
        );
        if (!res.ok) {
            cachedAgentAvailable = false;
            cachedAgentVersion = undefined;
            cachedAgentTimestamp = Date.now();
            return { available: false };
        }
        const data = (await res.json()) as { ok?: boolean; version?: string };
        const ok = Boolean(data && data.ok);
        cachedAgentAvailable = ok;
        cachedAgentVersion = ok ? data.version : undefined;
        cachedAgentTimestamp = Date.now();
        return { available: ok, version: cachedAgentVersion };
    } catch {
        cachedAgentAvailable = false;
        cachedAgentVersion = undefined;
        cachedAgentTimestamp = Date.now();
        return { available: false };
    }
}

async function requestLocalAgent<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    endpoint: string,
    body?: unknown
): Promise<T> {
    const headers: Record<string, string> = {
        'X-LogaPrint-Client': 'web'
    };
    const init: RequestInit = {
        method,
        mode: 'cors',
        cache: 'no-store',
        headers
    };
    if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
    }

    const res = await fetchWithTimeout(
        `${clientConfig.agentUrl}${endpoint}`,
        init,
        clientConfig.requestTimeoutMs
    );

    const parsed = (await res.json().catch(() => null)) as T | null;
    if (parsed !== null) {
        return parsed;
    }
    if (!res.ok) {
        throw new Error(`Erreur agent LogaPrint HTTP ${res.status}`);
    }
    return {} as T;
}

/**
 * Résout la cible physique à partir du mode d'étiquette :
 * - Planche A4 (4×10) -> imprimante A4
 * - Rouleau 50×30 mm  -> étiqueteuse LABEL_ROLL
 */
export function resolveFormatForLabelMode(labelMode: LabelMode): PrintFormat {
    return labelMode === 'SHEET_A4' ? 'A4' : 'LABEL_ROLL';
}

/**
 * Convertit un Uint8Array en base64 par blocs (compatible ES5 sans dépassement de pile).
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const end = Math.min(i + chunkSize, bytes.length);
        const chars: string[] = [];
        for (let j = i; j < end; j++) {
            chars.push(String.fromCharCode(bytes[j]));
        }
        binary += chars.join('');
    }
    return btoa(binary);
}

export function base64ToUint8Array(base64: string): Uint8Array {
    const cleaned = base64.replace(/^data:application\/pdf;base64,/i, '').trim();
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

function readBlobAsArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
    if (typeof (blob as any).arrayBuffer === 'function') {
        return (blob as any).arrayBuffer();
    }
    return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (): void => resolve(reader.result as ArrayBuffer);
        reader.onerror = (): void => reject(reader.error || new Error('Impossible de lire le fichier PDF.'));
        reader.readAsArrayBuffer(blob);
    });
}

async function normalizePdfToBase64AndBlob(input: PdfInput): Promise<{ base64: string; blob: Blob }> {
    if (typeof input === 'string') {
        const cleaned = input.replace(/^data:application\/pdf;base64,/i, '').trim();
        const decodedBytes = base64ToUint8Array(cleaned);
        return {
            base64: cleaned,
            blob: new Blob([decodedBytes.buffer as ArrayBuffer], { type: 'application/pdf' })
        };
    }

    if (input instanceof Blob) {
        const ab = await readBlobAsArrayBuffer(input);
        const blobBytes = new Uint8Array(ab);
        return {
            base64: uint8ArrayToBase64(blobBytes),
            blob: input.type === 'application/pdf' ? input : new Blob([ab], { type: 'application/pdf' })
        };
    }

    if (input instanceof Uint8Array) {
        return {
            base64: uint8ArrayToBase64(input),
            blob: new Blob([input.slice().buffer], { type: 'application/pdf' })
        };
    }

    const bufferBytes = new Uint8Array(input);
    return {
        base64: uint8ArrayToBase64(bufferBytes),
        blob: new Blob([input], { type: 'application/pdf' })
    };
}

function shouldFallbackToBrowser(
    result: PrintResult,
    options?: { fallbackToBrowserOnMissingPrinter?: boolean; fallbackToBrowserOnError?: boolean }
): boolean {
    if (result.success) {
        return false;
    }
    if (result.errorCode === 'NO_PRINTER_FOR_FORMAT') {
        return options?.fallbackToBrowserOnMissingPrinter ?? true;
    }
    return options?.fallbackToBrowserOnError ?? false;
}

function mergeHtmlPagesForBrowserFallback(htmlPages: string[]): string {
    if (htmlPages.length <= 1) {
        return htmlPages[0] || '';
    }
    return htmlPages.join('<div class="receipt-page-break" style="page-break-before:always;"></div>');
}

export const printerService = {
    configure(config: LogaPrintClientConfig): void {
        configureLogaPrint(config);
    },

    getTransportMode(): LogaPrintTransportMode {
        return getTransportMode();
    },

    isDesktopAvailable(): boolean {
        return isDesktopPrintAvailable();
    },

    async checkAvailability(forceRefresh = false): Promise<LogaPrintAvailability> {
        const bridge = getElectronBridge();
        if (bridge) {
            return {
                available: true,
                mode: 'electron-bridge',
                version: bridge.version
            };
        }

        const probe = await probeLocalHttpAgent(forceRefresh);
        if (probe.available) {
            return {
                available: true,
                mode: 'local-http-agent',
                version: probe.version,
                agentUrl: clientConfig.agentUrl
            };
        }

        return {
            available: false,
            mode: 'browser-fallback'
        };
    },

    async getWorkstationState(forceRefresh = false): Promise<WorkstationPrinterState | null> {
        const bridge = getElectronBridge();
        if (bridge) {
            return await bridge.getState({ forceRefresh });
        }

        const probe = await probeLocalHttpAgent(forceRefresh);
        if (!probe.available) {
            return null;
        }

        const query = forceRefresh ? '?forceRefresh=1' : '';
        return await requestLocalAgent<WorkstationPrinterState>('GET', `/api/v1/state${query}`);
    },

    async setWorkstationOverride(
        format: PrintFormat,
        printerName: string | null
    ): Promise<WorkstationPrinterState | null> {
        const bridge = getElectronBridge();
        if (bridge) {
            return await bridge.setOverride(format, printerName);
        }

        const probe = await probeLocalHttpAgent(false);
        if (!probe.available) {
            return null;
        }

        return await requestLocalAgent<WorkstationPrinterState>('PUT', '/api/v1/overrides', {
            format,
            printerName
        });
    },

    async resetWorkstationOverrides(): Promise<WorkstationPrinterState | null> {
        const bridge = getElectronBridge();
        if (bridge) {
            return await bridge.resetOverrides();
        }

        const probe = await probeLocalHttpAgent(false);
        if (!probe.available) {
            return null;
        }

        return await requestLocalAgent<WorkstationPrinterState>('DELETE', '/api/v1/overrides');
    },

    async openDesktopServerSetup(): Promise<void> {
        const bridge = getElectronBridge();
        if (bridge) {
            await bridge.openServerSetup();
            return;
        }

        const probe = await probeLocalHttpAgent(false);
        if (probe.available) {
            await requestLocalAgent('POST', '/api/v1/setup/open');
        }
    },

    async printTestPage(format: PrintFormat, printerNameOverride?: string): Promise<PrintResult> {
        const bridge = getElectronBridge();
        if (bridge) {
            return await bridge.printTestPage(format, printerNameOverride);
        }

        const probe = await probeLocalHttpAgent(false);
        if (probe.available) {
            return await requestLocalAgent<PrintResult>('POST', '/api/v1/print/test', {
                format,
                printerNameOverride
            });
        }

        return {
            success: false,
            format,
            errorCode: 'PRINT_FAILED',
            errorMessage: 'Le test silencieux nécessite LogaPrint actif sur ce poste Windows.'
        };
    },

    async printCurrentPageNative(
        format: PrintFormat = 'A4',
        options?: PrintHtmlOptions
    ): Promise<PrintResult | null> {
        const bridge = getElectronBridge();
        if (!bridge || typeof bridge.printCurrentPage !== 'function') {
            return null;
        }
        return await bridge.printCurrentPage({
            format,
            options: options
                ? {
                    paperWidthMm: options.paperWidthMm,
                    thermalBottomFeedMm: options.thermalBottomFeedMm,
                    landscape: options.landscape,
                    copies: options.copies,
                    printerNameOverride: options.printerNameOverride,
                    jobName: options.jobName
                }
                : undefined
        });
    },

    async printHtml(
        format: PrintFormat,
        html: string,
        options?: PrintHtmlOptions & { htmlPages?: string[] }
    ): Promise<PrintResult> {
        const fallbackHtml =
            options && options.htmlPages && options.htmlPages.length > 0
                ? mergeHtmlPagesForBrowserFallback(options.htmlPages)
                : html;

        const cleanOptions = options
            ? {
                paperWidthMm: options.paperWidthMm,
                thermalBottomFeedMm: options.thermalBottomFeedMm,
                landscape: options.landscape,
                copies: options.copies,
                printerNameOverride: options.printerNameOverride,
                jobName: options.jobName
            }
            : undefined;

        const bridge = getElectronBridge();
        if (bridge) {
            const result = await bridge.printHtml({
                format,
                html,
                htmlPages: options?.htmlPages,
                options: cleanOptions
            });
            if (shouldFallbackToBrowser(result, options)) {
                return await printHtmlViaBrowser(format, fallbackHtml);
            }
            return result;
        }

        const probe = await probeLocalHttpAgent(false);
        if (probe.available) {
            try {
                const result = await requestLocalAgent<PrintResult>('POST', '/api/v1/print/html', {
                    format,
                    html,
                    htmlPages: options?.htmlPages,
                    options: cleanOptions
                });
                if (shouldFallbackToBrowser(result, options)) {
                    return await printHtmlViaBrowser(format, fallbackHtml);
                }
                return result;
            } catch {
                resetLocalAgentProbeCache();
                return await printHtmlViaBrowser(format, fallbackHtml);
            }
        }

        return await printHtmlViaBrowser(format, fallbackHtml);
    },

    async printPdf(format: PrintFormat, pdfInput: PdfInput, options?: PrintPdfOptions): Promise<PrintResult> {
        const { base64, blob } = await normalizePdfToBase64AndBlob(pdfInput);
        const cleanOptions = options
            ? {
                scale: options.scale,
                orientation: options.orientation,
                landscape: options.landscape,
                copies: options.copies,
                printerNameOverride: options.printerNameOverride,
                jobName: options.jobName
            }
            : undefined;

        const bridge = getElectronBridge();
        if (bridge) {
            const result = await bridge.printPdf({
                format,
                pdfBase64: base64,
                options: cleanOptions
            });
            if (shouldFallbackToBrowser(result, options)) {
                return await printPdfViaBrowser(format, blob);
            }
            return result;
        }

        const probe = await probeLocalHttpAgent(false);
        if (probe.available) {
            try {
                const result = await requestLocalAgent<PrintResult>('POST', '/api/v1/print/pdf', {
                    format,
                    pdfBase64: base64,
                    options: cleanOptions
                });
                if (shouldFallbackToBrowser(result, options)) {
                    return await printPdfViaBrowser(format, blob);
                }
                return result;
            } catch {
                resetLocalAgentProbeCache();
                return await printPdfViaBrowser(format, blob);
            }
        }

        return await printPdfViaBrowser(format, blob);
    },

    async printReceiptHtml(htmlOrPages: string | string[], options?: PrintHtmlOptions): Promise<PrintResult> {
        const isArray = Array.isArray(htmlOrPages);
        return await this.printHtml('THERMAL_80', isArray ? '' : htmlOrPages, {
            paperWidthMm: 80,
            thermalBottomFeedMm: 8,
            ...options,
            htmlPages: isArray ? htmlOrPages : undefined
        });
    },

    async printA4Html(html: string, options?: PrintHtmlOptions): Promise<PrintResult> {
        return await this.printHtml('A4', html, options);
    },

    async printA4Pdf(pdfInput: PdfInput, options?: PrintPdfOptions): Promise<PrintResult> {
        return await this.printPdf('A4', pdfInput, {
            scale: 'noscale',
            orientation: 'auto',
            ...options
        });
    },

    async printLabelPdf(pdfInput: PdfInput, options: PrintLabelPdfOptions): Promise<PrintResult> {
        const targetFormat = resolveFormatForLabelMode(options.labelMode);
        return await this.printPdf(targetFormat, pdfInput, {
            scale: 'noscale',
            orientation: 'auto',
            ...options
        });
    }
};

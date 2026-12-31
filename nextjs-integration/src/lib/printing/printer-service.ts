/**
 * Façade centrale d'impression côté client Next.js pour Loga Pharma (LPM).
 *
 * Fonctionnement :
 * - Si LPM tourne dans le lanceur bureau Electron (`window.lpmPrinter`) :
 *   impression silencieuse (0 popup) routée automatiquement selon le format
 *   (`THERMAL_80`, `A4`, `LABEL_ROLL`).
 * - Sinon (Chrome / Edge / Safari / tablette) :
 *   repli automatique et transparent vers `window.print()` via iframe caché.
 *
 * IMPORTANT Next.js : appeler uniquement depuis du code Client ('use client').
 */

import { printHtmlViaBrowser, printPdfViaBrowser } from './browser-fallback';
import {
  LabelMode,
  LpmPrinterBridge,
  PdfInput,
  PrintFormat,
  PrintHtmlOptions,
  PrintLabelPdfOptions,
  PrintPdfOptions,
  PrintResult,
  WorkstationPrinterState,
} from './types';

function getBridge(): LpmPrinterBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = window.logaPrint || window.lpmPrinter;
  return bridge && bridge.isDesktopApp === true ? bridge : null;
}

export function isDesktopPrintAvailable(): boolean {
  return getBridge() !== null;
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
 * Convertit un Uint8Array en base64 par blocs (sans dépasser la taille de pile JS
 * sur les gros PDF d'inventaire ou de balance tiers).
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined' && typeof window === 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const cleaned = base64.replace(/^data:application\/pdf;base64,/i, '').trim();
  if (typeof Buffer !== 'undefined' && typeof window === 'undefined') {
    return new Uint8Array(Buffer.from(cleaned, 'base64'));
  }
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function normalizePdfToBase64AndBlob(input: PdfInput): Promise<{ base64: string; blob: Blob }> {
  if (typeof input === 'string') {
    const cleaned = input.replace(/^data:application\/pdf;base64,/i, '').trim();
    const bytes = base64ToUint8Array(cleaned);
    return {
      base64: cleaned,
      blob: new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
    };
  }

  if (input instanceof Blob) {
    const ab = await input.arrayBuffer();
    const bytes = new Uint8Array(ab);
    return {
      base64: uint8ArrayToBase64(bytes),
      blob: input.type === 'application/pdf' ? input : new Blob([ab], { type: 'application/pdf' }),
    };
  }

  if (input instanceof Uint8Array) {
    return {
      base64: uint8ArrayToBase64(input),
      blob: new Blob([input.slice().buffer], { type: 'application/pdf' }),
    };
  }

  // ArrayBuffer
  const bytes = new Uint8Array(input);
  return {
    base64: uint8ArrayToBase64(bytes),
    blob: new Blob([input], { type: 'application/pdf' }),
  };
}

function shouldFallbackToBrowser(
  result: PrintResult,
  options?: { fallbackToBrowserOnMissingPrinter?: boolean; fallbackToBrowserOnError?: boolean },
): boolean {
  if (result.success) return false;
  if (result.errorCode === 'NO_PRINTER_FOR_FORMAT') {
    return options?.fallbackToBrowserOnMissingPrinter ?? true;
  }
  return options?.fallbackToBrowserOnError ?? false;
}

export const printerService = {
  isDesktopAvailable(): boolean {
    return isDesktopPrintAvailable();
  },

  async getWorkstationState(forceRefresh = false): Promise<WorkstationPrinterState | null> {
    const bridge = getBridge();
    if (!bridge) return null;
    return await bridge.getState({ forceRefresh });
  },

  async setWorkstationOverride(
    format: PrintFormat,
    printerName: string | null,
  ): Promise<WorkstationPrinterState | null> {
    const bridge = getBridge();
    if (!bridge) return null;
    return await bridge.setOverride(format, printerName);
  },

  async resetWorkstationOverrides(): Promise<WorkstationPrinterState | null> {
    const bridge = getBridge();
    if (!bridge) return null;
    return await bridge.resetOverrides();
  },

  async openDesktopServerSetup(): Promise<void> {
    const bridge = getBridge();
    if (!bridge) return;
    await bridge.openServerSetup();
  },

  async printTestPage(format: PrintFormat, printerNameOverride?: string): Promise<PrintResult> {
    const bridge = getBridge();
    if (!bridge) {
      return {
        success: false,
        format,
        errorCode: 'PRINT_FAILED',
        errorMessage: "Le test silencieux nécessite le lanceur bureau Loga Pharma.",
      };
    }
    return await bridge.printTestPage(format, printerNameOverride);
  },

  /**
   * Imprime directement la page Web courante via le WebContents actif d'Electron
   * (0 fichier temporaire, 0 CORS sur les polices locales) si supporté par LogaPrint >= 1.1.
   * Retourne null si le bridge natif `printCurrentPage` n'est pas disponible.
   */
  async printCurrentPageNative(
    format: PrintFormat = 'A4',
    options?: PrintHtmlOptions,
  ): Promise<PrintResult | null> {
    const bridge = getBridge();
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
            jobName: options.jobName,
          }
        : undefined,
    });
  },

  /**
   * Imprime un document HTML vers le format physique ciblé (`THERMAL_80`, `A4`, `LABEL_ROLL`).
   */
  async printHtml(format: PrintFormat, html: string, options?: PrintHtmlOptions): Promise<PrintResult> {
    const bridge = getBridge();
    if (!bridge) {
      return await printHtmlViaBrowser(format, html);
    }

    const result = await bridge.printHtml({
      format,
      html,
      options: options
        ? {
            paperWidthMm: options.paperWidthMm,
            thermalBottomFeedMm: options.thermalBottomFeedMm,
            landscape: options.landscape,
            copies: options.copies,
            printerNameOverride: options.printerNameOverride,
            jobName: options.jobName,
          }
        : undefined,
    });

    if (shouldFallbackToBrowser(result, options)) {
      return await printHtmlViaBrowser(format, html);
    }

    return result;
  },

  /**
   * Imprime un PDF (Blob, ArrayBuffer, Uint8Array ou base64) vers le format physique ciblé.
   */
  async printPdf(format: PrintFormat, pdfInput: PdfInput, options?: PrintPdfOptions): Promise<PrintResult> {
    const { base64, blob } = await normalizePdfToBase64AndBlob(pdfInput);
    const bridge = getBridge();
    if (!bridge) {
      return await printPdfViaBrowser(format, blob);
    }

    const result = await bridge.printPdf({
      format,
      pdfBase64: base64,
      options: options
        ? {
            scale: options.scale,
            landscape: options.landscape,
            copies: options.copies,
            printerNameOverride: options.printerNameOverride,
            jobName: options.jobName,
          }
        : undefined,
    });

    if (shouldFallbackToBrowser(result, options)) {
      return await printPdfViaBrowser(format, blob);
    }

    return result;
  },

  // --- Helpers métier Loga Pharma (à brancher directement dans vos pages LPM) ---

  /**
   * Tickets de vente, bons de promesse, reçus d'encaissement / règlement, Tickets X et Z.
   * Remplace window.print() dans buildReceiptHtml / useReceiptPrint.
   */
  async printReceiptHtml(html: string, options?: PrintHtmlOptions): Promise<PrintResult> {
    return await this.printHtml('THERMAL_80', html, {
      paperWidthMm: 80,
      thermalBottomFeedMm: 8,
      ...options,
    });
  },

  /**
   * Documents A4 HTML (buildA4DocumentHtml : commandes, réceptions, factures, inventaires...).
   */
  async printA4Html(html: string, options?: PrintHtmlOptions): Promise<PrintResult> {
    return await this.printHtml('A4', html, options);
  },

  /**
   * Documents A4 PDF générés avec @react-pdf/renderer (factures, alertes, balances, stocks...).
   */
  async printA4Pdf(pdfInput: PdfInput, options?: PrintPdfOptions): Promise<PrintResult> {
    return await this.printPdf('A4', pdfInput, {
      scale: 'noscale',
      ...options,
    });
  },

  /**
   * Étiquettes produits PDF (@react-pdf/renderer).
   * Route automatiquement :
   *  - labelMode === 'ROLL_50x30' -> étiqueteuse 50×30 mm (LABEL_ROLL)
   *  - labelMode === 'SHEET_A4'   -> imprimante A4 (planche 4×10)
   */
  async printLabelPdf(pdfInput: PdfInput, options: PrintLabelPdfOptions): Promise<PrintResult> {
    const targetFormat = resolveFormatForLabelMode(options.labelMode);
    return await this.printPdf(targetFormat, pdfInput, {
      scale: 'noscale',
      ...options,
    });
  },

  /**
   * Helper direct pour @react-pdf/renderer :
   * Exemple :
   *   await printerService.printReactPdf(
   *     () => pdf(<FacturePdf data={facture} />).toBlob(),
   *     'A4'
   *   );
   */
  async printReactPdf(
    renderToBlob: () => Promise<Blob>,
    target: PrintFormat | { labelMode: LabelMode },
    options?: PrintPdfOptions,
  ): Promise<PrintResult> {
    const blob = await renderToBlob();
    if (typeof target === 'string') {
      return await this.printPdf(target, blob, { scale: 'noscale', ...options });
    }
    return await this.printLabelPdf(blob, { ...options, labelMode: target.labelMode });
  },
};

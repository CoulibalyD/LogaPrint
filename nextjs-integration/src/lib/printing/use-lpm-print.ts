'use client';

import { useCallback, useEffect, useState } from 'react';
import { printerService } from './printer-service';
import {
  LabelMode,
  LogaPrintTransportMode,
  PdfInput,
  PrintFormat,
  PrintHtmlOptions,
  PrintLabelPdfOptions,
  PrintPdfOptions,
  PrintResult,
  WorkstationPrinterState,
} from './types';

export interface UseLpmPrintReturn {
  /** 'desktop' = LogaPrint actif (Electron ou agent HTTP Chrome/Edge) ; 'browser' = repli window.print() */
  mode: 'desktop' | 'browser';
  /** Mode de transport exact : 'electron-bridge' | 'local-http-agent' | 'browser-fallback' */
  transportMode: LogaPrintTransportMode;
  isPrinting: boolean;
  lastResult: PrintResult | null;
  lastError: string | null;
  clearError: () => void;
  printReceiptHtml: (htmlOrPages: string | string[], options?: PrintHtmlOptions) => Promise<PrintResult>;
  printA4Html: (html: string, options?: PrintHtmlOptions) => Promise<PrintResult>;
  printA4Pdf: (pdfInput: PdfInput, options?: PrintPdfOptions) => Promise<PrintResult>;
  printLabelPdf: (pdfInput: PdfInput, options: PrintLabelPdfOptions) => Promise<PrintResult>;
  printReactPdf: (
    renderToBlob: () => Promise<Blob>,
    target: PrintFormat | { labelMode: LabelMode },
    options?: PrintPdfOptions,
  ) => Promise<PrintResult>;
}

/**
 * Hook principal d'impression à utiliser dans vos pages Next.js
 * (Caisse/Vente, Facturation, Commandes, Étiquettes, Inventaire...).
 * Fonctionne à la fois dans Chrome/Edge (agent HTTP local) et dans la fenêtre LogaPrint.
 * Sans mismatch d'hydratation SSR.
 */
export function useLpmPrint(): UseLpmPrintReturn {
  const [transportMode, setTransportMode] = useState<LogaPrintTransportMode>('browser-fallback');
  const [isPrinting, setIsPrinting] = useState(false);
  const [lastResult, setLastResult] = useState<PrintResult | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    void printerService.checkAvailability(false).then((info) => {
      if (mounted) {
        setTransportMode(info.mode);
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  const runJob = useCallback(async (job: () => Promise<PrintResult>): Promise<PrintResult> => {
    setIsPrinting(true);
    setLastError(null);
    try {
      const result = await job();
      setLastResult(result);
      if (!result.success) {
        setLastError(result.errorMessage || "Échec de l'impression.");
      }
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const fallbackErr: PrintResult = {
        success: false,
        format: 'A4',
        errorCode: 'PRINT_FAILED',
        errorMessage: msg,
      };
      setLastResult(fallbackErr);
      setLastError(msg);
      return fallbackErr;
    } finally {
      setIsPrinting(false);
    }
  }, []);

  const printReceiptHtml = useCallback(
    (htmlOrPages: string | string[], options?: PrintHtmlOptions) =>
      runJob(() => printerService.printReceiptHtml(htmlOrPages, options)),
    [runJob],
  );

  const printA4Html = useCallback(
    (html: string, options?: PrintHtmlOptions) =>
      runJob(() => printerService.printA4Html(html, options)),
    [runJob],
  );

  const printA4Pdf = useCallback(
    (pdfInput: PdfInput, options?: PrintPdfOptions) =>
      runJob(() => printerService.printA4Pdf(pdfInput, options)),
    [runJob],
  );

  const printLabelPdf = useCallback(
    (pdfInput: PdfInput, options: PrintLabelPdfOptions) =>
      runJob(() => printerService.printLabelPdf(pdfInput, options)),
    [runJob],
  );

  const printReactPdf = useCallback(
    (
      renderToBlob: () => Promise<Blob>,
      target: PrintFormat | { labelMode: LabelMode },
      options?: PrintPdfOptions,
    ) => runJob(() => printerService.printReactPdf(renderToBlob, target, options)),
    [runJob],
  );

  const clearError = useCallback(() => setLastError(null), []);

  return {
    mode: transportMode === 'browser-fallback' ? 'browser' : 'desktop',
    transportMode,
    isPrinting,
    lastResult,
    lastError,
    clearError,
    printReceiptHtml,
    printA4Html,
    printA4Pdf,
    printLabelPdf,
    printReactPdf,
  };
}

export interface UseWorkstationPrintersReturn {
  isDesktop: boolean;
  transportMode: LogaPrintTransportMode;
  isLoading: boolean;
  state: WorkstationPrinterState | null;
  error: string | null;
  refresh: (forceRefresh?: boolean) => Promise<void>;
  setOverride: (format: PrintFormat, printerName: string | null) => Promise<void>;
  resetOverrides: () => Promise<void>;
  printTestPage: (format: PrintFormat, printerNameOverride?: string) => Promise<PrintResult>;
}

/**
 * Hook de gestion des imprimantes du poste physique courant
 * (fonctionne aussi bien dans Chrome/Edge avec l'agent local que dans Electron).
 */
export function useWorkstationPrinters(): UseWorkstationPrintersReturn {
  const [transportMode, setTransportMode] = useState<LogaPrintTransportMode>('browser-fallback');
  const [isLoading, setIsLoading] = useState(false);
  const [state, setState] = useState<WorkstationPrinterState | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (forceRefresh = false) => {
    setIsLoading(true);
    setError(null);
    try {
      const availability = await printerService.checkAvailability(forceRefresh);
      setTransportMode(availability.mode);
      if (!availability.available) {
        setState(null);
        return;
      }
      const next = await printerService.getWorkstationState(forceRefresh);
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh(false);
  }, [refresh]);

  const setOverride = useCallback(async (format: PrintFormat, printerName: string | null) => {
    setError(null);
    try {
      const next = await printerService.setWorkstationOverride(format, printerName);
      if (next) setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const resetOverrides = useCallback(async () => {
    setError(null);
    try {
      const next = await printerService.resetWorkstationOverrides();
      if (next) setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const printTestPage = useCallback(async (format: PrintFormat, printerNameOverride?: string) => {
    return await printerService.printTestPage(format, printerNameOverride);
  }, []);

  return {
    isDesktop: transportMode !== 'browser-fallback',
    transportMode,
    isLoading,
    state,
    error,
    refresh,
    setOverride,
    resetOverrides,
    printTestPage,
  };
}

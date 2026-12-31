'use client';

import { useCallback, useEffect, useState } from 'react';
import { isDesktopPrintAvailable, printerService } from './printer-service';
import {
  LabelMode,
  PdfInput,
  PrintFormat,
  PrintHtmlOptions,
  PrintLabelPdfOptions,
  PrintPdfOptions,
  PrintResult,
  WorkstationPrinterState,
} from './types';

export interface UseLpmPrintReturn {
  /** 'desktop' = lanceur Electron silencieux ; 'browser' = repli window.print() */
  mode: 'desktop' | 'browser';
  isPrinting: boolean;
  lastResult: PrintResult | null;
  lastError: string | null;
  clearError: () => void;
  printReceiptHtml: (html: string, options?: PrintHtmlOptions) => Promise<PrintResult>;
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
 * Sans mismatch d'hydratation SSR.
 */
export function useLpmPrint(): UseLpmPrintReturn {
  const [mode, setMode] = useState<'desktop' | 'browser'>('browser');
  const [isPrinting, setIsPrinting] = useState(false);
  const [lastResult, setLastResult] = useState<PrintResult | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  useEffect(() => {
    setMode(isDesktopPrintAvailable() ? 'desktop' : 'browser');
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
    (html: string, options?: PrintHtmlOptions) =>
      runJob(() => printerService.printReceiptHtml(html, options)),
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
    mode,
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
 * (utilisé par PrinterSettingsModal et PrinterStatusBadge).
 */
export function useWorkstationPrinters(): UseWorkstationPrintersReturn {
  const [isDesktop, setIsDesktop] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [state, setState] = useState<WorkstationPrinterState | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (forceRefresh = false) => {
    if (!isDesktopPrintAvailable()) {
      setIsDesktop(false);
      setState(null);
      return;
    }
    setIsDesktop(true);
    setIsLoading(true);
    setError(null);
    try {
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
    isDesktop,
    isLoading,
    state,
    error,
    refresh,
    setOverride,
    resetOverrides,
    printTestPage,
  };
}

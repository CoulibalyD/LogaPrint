import { BrowserWindow, WebContents } from 'electron';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PrintFormat, PrintHtmlOptions, PrintResult, PrinterSelectionSource } from '../shared/types';

const PX_PER_INCH = 96;
const MM_PER_INCH = 25.4;
const MICRONS_PER_MM = 1000;

function mmToPx(mm: number): number {
  return Math.max(60, Math.round((mm / MM_PER_INCH) * PX_PER_INCH));
}

function pxToMicrons(px: number): number {
  return Math.ceil((px / PX_PER_INCH) * MM_PER_INCH * MICRONS_PER_MM);
}

/**
 * Calcule les dimensions (width/height en microns) pour un ticket thermique continu.
 * Évite à la fois la découpe en milieu de ticket et les bandes blanches excessives.
 */
export function computeThermalPageSizeMicrons(
  contentHeightPx: number,
  paperWidthMm = 80,
  bottomFeedMm = 8,
): { width: number; height: number } {
  const safeWidthMm = Math.min(120, Math.max(40, paperWidthMm));
  const safeFeedMm = Math.min(40, Math.max(0, bottomFeedMm));
  const rawHeightMicrons = pxToMicrons(Math.max(10, contentHeightPx)) + safeFeedMm * MICRONS_PER_MM;

  // Bornes de sécurité Chromium : min 40 mm, max 3000 mm (3 m)
  const clampedHeight = Math.min(3_000_000, Math.max(40_000, rawHeightMicrons));
  return {
    width: Math.round(safeWidthMm * MICRONS_PER_MM),
    height: Math.round(clampedHeight),
  };
}

export interface SilentHtmlPrintParams {
  format: PrintFormat;
  html: string;
  printerName: string;
  selectionSource: PrinterSelectionSource;
  options?: PrintHtmlOptions;
}

export interface SilentCurrentPagePrintParams {
  webContents: WebContents;
  format: PrintFormat;
  printerName: string;
  selectionSource: PrinterSelectionSource;
  options?: PrintHtmlOptions;
}

/**
 * Imprime silencieusement le WebContents courant (sans fichier temporaire file://).
 * Évite tout blocage CORS sur les polices locales (@font-face) et garantit un rendu
 * strictement identique à `window.print()` avec toutes les règles `@media print`.
 */
export async function printCurrentWebContentsSilently(
  params: SilentCurrentPagePrintParams,
): Promise<PrintResult> {
  const startedAt = Date.now();
  const { webContents, format, printerName, selectionSource, options } = params;

  if (!webContents || webContents.isDestroyed()) {
    return {
      success: false,
      format,
      printerUsed: printerName,
      selectionSource,
      engine: 'electron-current-page',
      errorCode: 'PRINT_FAILED',
      errorMessage: 'Fenêtre source fermée avant impression.',
    };
  }

  try {
    const copies = Math.min(20, Math.max(1, Math.floor(options?.copies ?? 1)));
    const printOptions: Electron.WebContentsPrintOptions = {
      silent: true,
      printBackground: true,
      deviceName: printerName,
      copies,
      landscape: Boolean(options?.landscape),
    };

    if (format === 'THERMAL_80') {
      const paperWidthMm = options?.paperWidthMm ?? 80;
      const contentHeightPx: number = await webContents.executeJavaScript(
        `
        (() => {
          const bodyRect = document.body ? document.body.getBoundingClientRect().height : 0;
          const docEl = document.documentElement;
          return Math.ceil(Math.max(
            bodyRect,
            document.body ? document.body.scrollHeight : 0,
            docEl ? docEl.scrollHeight : 0
          ));
        })();
        `,
        true,
      );
      printOptions.margins = { marginType: 'none' };
      printOptions.pageSize = computeThermalPageSizeMicrons(
        contentHeightPx,
        paperWidthMm,
        options?.thermalBottomFeedMm ?? 8,
      );
    } else if (format === 'LABEL_ROLL') {
      printOptions.margins = { marginType: 'none' };
      printOptions.pageSize = { width: 50_000, height: 30_000 };
    } else {
      printOptions.margins = { marginType: 'default' };
      printOptions.pageSize = 'A4';
    }

    const result = await new Promise<{ success: boolean; failureReason: string }>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve({ success: false, failureReason: 'TIMEOUT' });
        }
      }, 30_000);

      webContents.print(printOptions, (success, failureReason) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ success, failureReason: failureReason || '' });
        }
      });
    });

    const durationMs = Date.now() - startedAt;

    if (!result.success) {
      const isTimeout = result.failureReason === 'TIMEOUT';
      return {
        success: false,
        format,
        printerUsed: printerName,
        selectionSource,
        engine: 'electron-current-page',
        durationMs,
        errorCode: isTimeout ? 'TIMEOUT' : 'PRINT_FAILED',
        errorMessage: isTimeout
          ? `Délai d'impression dépassé sur « ${printerName} ». Vérifiez que l'imprimante est allumée.`
          : `Échec de l'impression sur « ${printerName} » : ${result.failureReason || 'erreur inconnue'}`,
      };
    }

    return {
      success: true,
      format,
      printerUsed: printerName,
      selectionSource,
      engine: 'electron-current-page',
      durationMs,
    };
  } catch (err) {
    return {
      success: false,
      format,
      printerUsed: printerName,
      selectionSource,
      engine: 'electron-current-page',
      durationMs: Date.now() - startedAt,
      errorCode: 'PRINT_FAILED',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Imprime du HTML silencieusement via une BrowserWindow Chromium cachée.
 * Utilise un fichier temporaire (au lieu d'une data: URL) pour supporter des
 * documents volumineux (inventaires A4, logos SVG/base64, tableaux longs).
 */
export async function printHtmlSilently(params: SilentHtmlPrintParams): Promise<PrintResult> {
  const startedAt = Date.now();
  const { format, html, printerName, selectionSource, options } = params;

  if (!html || typeof html !== 'string' || !html.trim()) {
    return {
      success: false,
      format,
      errorCode: 'INVALID_PAYLOAD',
      errorMessage: 'Le contenu HTML à imprimer est vide.',
    };
  }

  const tmpFile = path.join(
    os.tmpdir(),
    `lpm-html-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.html`,
  );

  let printWin: BrowserWindow | null = null;

  try {
    await fs.writeFile(tmpFile, html, 'utf8');

    const paperWidthMm = options?.paperWidthMm ?? 80;
    const winWidth =
      format === 'THERMAL_80'
        ? mmToPx(paperWidthMm)
        : format === 'LABEL_ROLL'
          ? mmToPx(50)
          : mmToPx(210);

    const winHeight = format === 'LABEL_ROLL' ? mmToPx(30) : 700;

    printWin = new BrowserWindow({
      show: false,
      width: winWidth,
      height: winHeight,
      useContentSize: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });

    await printWin.loadFile(tmpFile);

    // Attend la fin du chargement des polices et images (logos, codes-barres, QR)
    await printWin.webContents.executeJavaScript(
      `
      (async () => {
        if (document.fonts && document.fonts.ready) {
          await document.fonts.ready;
        }
        const imgs = Array.from(document.images || []);
        await Promise.all(
          imgs.map((img) => {
            if (img.complete) return Promise.resolve();
            return new Promise((res) => {
              img.addEventListener('load', res, { once: true });
              img.addEventListener('error', res, { once: true });
              setTimeout(res, 2000);
            });
          })
        );
        return true;
      })();
      `,
      true,
    );

    const copies = Math.min(20, Math.max(1, Math.floor(options?.copies ?? 1)));
    const printOptions: Electron.WebContentsPrintOptions = {
      silent: true,
      printBackground: true,
      deviceName: printerName,
      copies,
      landscape: Boolean(options?.landscape),
    };

    if (format === 'THERMAL_80') {
      const contentHeightPx: number = await printWin.webContents.executeJavaScript(
        `
        (() => {
          const bodyRect = document.body ? document.body.getBoundingClientRect().height : 0;
          const docEl = document.documentElement;
          return Math.ceil(Math.max(
            bodyRect,
            document.body ? document.body.scrollHeight : 0,
            docEl ? docEl.scrollHeight : 0
          ));
        })();
        `,
        true,
      );

      printOptions.margins = { marginType: 'none' };
      printOptions.pageSize = computeThermalPageSizeMicrons(
        contentHeightPx,
        paperWidthMm,
        options?.thermalBottomFeedMm ?? 8,
      );
    } else if (format === 'LABEL_ROLL') {
      printOptions.margins = { marginType: 'none' };
      printOptions.pageSize = { width: 50_000, height: 30_000 };
    } else {
      // A4 : laisse les règles @page du document gérer les marges
      printOptions.margins = { marginType: 'default' };
      printOptions.pageSize = 'A4';
    }

    const result = await new Promise<{ success: boolean; failureReason: string }>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve({ success: false, failureReason: 'TIMEOUT' });
        }
      }, 30_000);

      printWin!.webContents.print(printOptions, (success, failureReason) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ success, failureReason: failureReason || '' });
        }
      });
    });

    const durationMs = Date.now() - startedAt;

    if (!result.success) {
      const isTimeout = result.failureReason === 'TIMEOUT';
      return {
        success: false,
        format,
        printerUsed: printerName,
        selectionSource,
        engine: 'electron-html',
        durationMs,
        errorCode: isTimeout ? 'TIMEOUT' : 'PRINT_FAILED',
        errorMessage: isTimeout
          ? `Délai d'impression dépassé sur « ${printerName} ». Vérifiez que l'imprimante est allumée.`
          : `Échec de l'impression HTML sur « ${printerName} » : ${result.failureReason || 'erreur inconnue'}`,
      };
    }

    return {
      success: true,
      format,
      printerUsed: printerName,
      selectionSource,
      engine: 'electron-html',
      durationMs,
    };
  } catch (err) {
    return {
      success: false,
      format,
      printerUsed: printerName,
      selectionSource,
      engine: 'electron-html',
      durationMs: Date.now() - startedAt,
      errorCode: 'PRINT_FAILED',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (printWin && !printWin.isDestroyed()) {
      printWin.destroy();
    }
    await fs.unlink(tmpFile).catch(() => undefined);
  }
}

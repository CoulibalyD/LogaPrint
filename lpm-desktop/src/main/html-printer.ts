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

/**
 * Détecte et découpe un document HTML thermique multi-souches (ex. ventes assurance LPM
 * utilisant `.receipt-page-break` ou `data-receipt-page-break`) en documents HTML distincts
 * tout en préservant l'en-tête `<head>` et les balises de styles.
 *
 * Chaque souche est ensuite imprimée individuellement avec sa propre hauteur calculée
 * en microns, garantissant une découpe massicot propre sans gaspillage de papier thermique.
 */
export function splitThermalHtmlIntoPages(html: string): string[] {
  if (!html || !html.trim()) return [];

  // Repère les séparateurs explicites de saut de page thermique :
  //  - <div class="receipt-page-break"></div> (ou avec contenu interne)
  //  - <div data-receipt-page-break ...></div>
  //  - <hr class="receipt-page-break" />
  //  - balise portant `class="... receipt-page-break ..."` (ex. wrapper de la 2e souche)
  const hasBreakMarker =
    /\breceipt-page-break\b/i.test(html) || /\bdata-receipt-page-break\b/i.test(html);
  if (!hasBreakMarker) {
    return [html];
  }

  // Extrait le préfixe avant <body>, le contenu interne du <body> et le suffixe après </body>
  const bodyMatch = html.match(/^([\s\S]*?<body\b[^>]*>)([\s\S]*?)(<\/body>[\s\S]*)$/i);
  const prefix = bodyMatch ? bodyMatch[1] : '';
  const bodyContent = bodyMatch ? bodyMatch[2] : html;
  const suffix = bodyMatch ? bodyMatch[3] : '';

  // Cas 1 : balise séparatrice vide/auto-fermante (ex. <div class="receipt-page-break"></div> ou <hr class="receipt-page-break">)
  const emptyBreakRegex =
    /<(?:div|hr|p|span)\b[^>]*(?:class\s*=\s*["'][^"']*\breceipt-page-break\b[^"']*["']|data-receipt-page-break\b[^>]*)\s*(?:\/>|>\s*<\/(?:div|p|span)>)/gi;

  let chunks: string[] = [];
  if (emptyBreakRegex.test(bodyContent)) {
    emptyBreakRegex.lastIndex = 0;
    chunks = bodyContent.split(emptyBreakRegex);
  } else {
    // Cas 2 : la classe `receipt-page-break` est posée sur le conteneur ouvrant de la souche suivante
    // ex. <div class="receipt">Souche 1</div><div class="receipt receipt-page-break">Souche 2</div>
    const wrapperBreakRegex =
      /(?=<[a-z][a-z0-9]*\b[^>]*(?:class\s*=\s*["'][^"']*\breceipt-page-break\b[^"']*["']|data-receipt-page-break\b[^>]*))/gi;
    chunks = bodyContent.split(wrapperBreakRegex);
  }

  const cleanedChunks = chunks
    .map((chunk) =>
      chunk
        // Supprime la classe receipt-page-break sur le fragment isolé pour éviter un saut blanc initial
        .replace(/\breceipt-page-break\b/gi, '')
        .replace(/\bdata-receipt-page-break(?:=["'][^"']*["'])?/gi, '')
        .trim(),
    )
    .filter((chunk) => chunk.replace(/<[^>]*>/g, '').trim().length > 0 || /<(?:img|svg|canvas)\b/i.test(chunk));

  if (cleanedChunks.length <= 1) {
    return [html];
  }

  // Désactive tout `page-break-before: always` résiduel sur le fragment individuel
  const breakNeutralizer =
    '<style data-logaprint-thermal-split>*{page-break-before:auto!important;break-before:auto!important;}</style>';
  const safePrefix = /<\/head>/i.test(prefix)
    ? prefix.replace(/<\/head>/i, `${breakNeutralizer}</head>`)
    : `${breakNeutralizer}${prefix}`;

  return cleanedChunks.map((chunk) => `${safePrefix}${chunk}${suffix}`);
}

export interface SilentHtmlPrintParams {
  format: PrintFormat;
  html: string;
  /** Optionnel : lot de souches/documents HTML distincts imprimés séquentiellement */
  htmlPages?: string[];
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

async function printSingleHtmlDocument(params: {
  format: PrintFormat;
  html: string;
  printerName: string;
  selectionSource: PrinterSelectionSource;
  options?: PrintHtmlOptions;
}): Promise<PrintResult> {
  const startedAt = Date.now();
  const { format, html, printerName, selectionSource, options } = params;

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

/**
 * Imprime du HTML silencieusement via une BrowserWindow Chromium cachée.
 * Supporte :
 * - un document unique (`html`),
 * - un lot explicite de souches (`htmlPages`),
 * - ou le découpage automatique des tickets thermiques multi-souches (`.receipt-page-break`).
 */
export async function printHtmlSilently(params: SilentHtmlPrintParams): Promise<PrintResult> {
  const startedAt = Date.now();
  const { format, html, htmlPages, printerName, selectionSource, options } = params;

  let pages: string[] = [];
  if (Array.isArray(htmlPages) && htmlPages.length > 0) {
    pages = htmlPages.filter((p) => typeof p === 'string' && p.trim().length > 0);
  } else if (typeof html === 'string' && html.trim().length > 0) {
    pages = format === 'THERMAL_80' ? splitThermalHtmlIntoPages(html) : [html];
  }

  if (pages.length === 0) {
    return {
      success: false,
      format,
      errorCode: 'INVALID_PAYLOAD',
      errorMessage: 'Le contenu HTML à imprimer est vide.',
    };
  }

  for (let i = 0; i < pages.length; i++) {
    const res = await printSingleHtmlDocument({
      format,
      html: pages[i],
      printerName,
      selectionSource,
      options,
    });
    if (!res.success) {
      return {
        ...res,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  return {
    success: true,
    format,
    printerUsed: printerName,
    selectionSource,
    engine: 'electron-html',
    durationMs: Date.now() - startedAt,
  };
}

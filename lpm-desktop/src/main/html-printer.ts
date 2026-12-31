import { BrowserWindow, WebContents } from 'electron';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { PrintFormat, PrintHtmlOptions, PrintResult, PrinterSelectionSource } from '../shared/types';

const execFileAsync = promisify(execFile);

const PX_PER_INCH = 96;
const MM_PER_INCH = 25.4;
const MICRONS_PER_MM = 1000;

function mmToPx(mm: number): number {
  return Math.max(60, Math.round((mm / MM_PER_INCH) * PX_PER_INCH));
}

function pxToMicrons(px: number): number {
  return Math.ceil((px / PX_PER_INCH) * MM_PER_INCH * MICRONS_PER_MM);
}

interface DarwinThermalPageTarget {
  pageSizeOption: string;
  pageWidthPt: number;
  pageHeightPt: number;
  ppdPath?: string;
  rasterFilterPath?: string;
}

/**
 * Sur macOS, les pilotes thermiques POS-80 (Zywell/Xprinter/Caysn) ignorent les formats
 * `Custom.*` et ancrent un PDF plus court en BAS (`y = 0`) de la page PPD par défaut
 * (ex. `X72MMY210MM` = 210 mm), ce qui insère une grande bande blanche en HAUT
 * (traduite en dizaines de `ESC J`, parfois imprimés comme un « J » parasite en haut).
 *
 * En choisissant le plus petit format PPD discret couvrant la hauteur du ticket et en
 * générant le PDF à cette hauteur exacte, le ticket commence à la ligne 0 (0 mm de blanc
 * en haut, aucun `ESC J` en tête) et le filtre POS-80 rogne automatiquement tout le bas vide.
 */
async function resolveDarwinThermalPageTarget(
  printerName: string,
  widthMm: number,
  contentHeightMm: number,
): Promise<DarwinThermalPageTarget> {
  const requestedWidthPt = (widthMm / MM_PER_INCH) * 72;
  const neededHeightPt = (contentHeightMm / MM_PER_INCH) * 72;
  const ppdPath = path.join('/etc/cups/ppd', `${printerName}.ppd`);

  try {
    const ppdText = await fs.readFile(ppdPath, 'utf8');
    const filterMatch = ppdText.match(
      /^\*cupsFilter:\s*"application\/vnd\.cups-raster\s+\d+\s+([^"]+)"/m,
    );
    const rasterFilterPath = filterMatch?.[1]?.trim() || undefined;

    const paperDims: Array<{ name: string; widthPt: number; heightPt: number }> = [];
    const regex =
      /^\*PaperDimension\s+([^\s/:]+)(?:\/[^:]*)?:\s*"(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)"/gm;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(ppdText)) !== null) {
      const name = match[1];
      const widthPt = Number(match[2]);
      const heightPt = Number(match[3]);
      if (
        Number.isFinite(widthPt) &&
        Number.isFinite(heightPt) &&
        widthPt > 0 &&
        heightPt > 0 &&
        widthPt <= 260
      ) {
        paperDims.push({ name, widthPt, heightPt });
      }
    }

    if (paperDims.length > 0) {
      paperDims.sort((a, b) => a.heightPt - b.heightPt);
      const chosen =
        paperDims.find((d) => d.heightPt >= neededHeightPt) ?? paperDims[paperDims.length - 1];
      return {
        pageSizeOption: chosen.name,
        pageWidthPt: Math.min(chosen.widthPt, requestedWidthPt),
        pageHeightPt: chosen.heightPt,
        ppdPath,
        rasterFilterPath,
      };
    }
  } catch {
    // PPD absent ou imprimante non-POS : repli Custom
  }

  return {
    pageSizeOption: `Custom.${Math.max(40, Math.round(widthMm))}x${Math.max(40, Math.ceil(contentHeightMm))}mm`,
    pageWidthPt: requestedWidthPt,
    pageHeightPt: neededHeightPt,
  };
}

async function getDarwinPrinterFilterOptions(printerName: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('lpoptions', ['-p', printerName], { timeout: 5_000 });
    const matches = stdout.match(
      /\b(?:DocCutType|PageCutType|FeedCutAfterJobEnd|CashDrawer[12]Setting|DocumentBuzzerSetting|PageBuzzerSetting|BuzzerOnTime|BuzzerRepeat)=[^\s]+/g,
    );
    return matches ? matches.join(' ') : '';
  } catch {
    return '';
  }
}

async function renderDarwinPdfToRawThermalStream(params: {
  ppdPath: string;
  rasterFilterPath: string;
  pageSizeOption: string;
  filterOptions: string;
  pdfPath: string;
}): Promise<Buffer> {
  const { ppdPath, rasterFilterPath, pageSizeOption, filterOptions, pdfPath } = params;

  return await new Promise<Buffer>((resolve, reject) => {
    const cupsFilter = spawn(
      'cupsfilter',
      ['-p', ppdPath, '-m', 'application/vnd.cups-raster', '-o', `PageSize=${pageSizeOption}`, pdfPath],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const rasterFilter = spawn(
      rasterFilterPath,
      ['1', 'user', 'ticket', '1', filterOptions],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PPD: ppdPath },
      },
    );

    const chunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cupsFilter.kill();
      rasterFilter.kill();
      reject(err);
    };

    const timer = setTimeout(() => {
      finishError(new Error('Délai dépassé lors de la conversion raster thermique CUPS.'));
    }, 30_000);

    cupsFilter.stdout.pipe(rasterFilter.stdin);
    cupsFilter.on('error', finishError);
    rasterFilter.on('error', finishError);
    rasterFilter.stdin.on('error', () => {
      // Ignoré si le filtre ferme stdin tôt (EPIPE) ; le code de sortie fera foi
    });

    rasterFilter.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    rasterFilter.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    let cupsExitCode: number | null = null;
    let filterExitCode: number | null = null;

    const tryComplete = () => {
      if (settled || cupsExitCode === null || filterExitCode === null) return;
      settled = true;
      clearTimeout(timer);
      if (cupsExitCode !== 0 || filterExitCode !== 0) {
        const errMsg = Buffer.concat(stderrChunks).toString('utf8').trim();
        reject(
          new Error(
            `Échec conversion thermique CUPS (cupsfilter=${cupsExitCode}, filter=${filterExitCode})${errMsg ? ` : ${errMsg}` : ''}`,
          ),
        );
        return;
      }
      resolve(Buffer.concat(chunks));
    };

    cupsFilter.on('close', (code) => {
      cupsExitCode = code ?? 1;
      tryComplete();
    });
    rasterFilter.on('close', (code) => {
      filterExitCode = code ?? 1;
      tryComplete();
    });
  });
}

/**
 * Sur macOS, envoie toutes les souches thermiques (`pages`) en UNE SEULE tâche CUPS (`-o raw`)
 * afin d'éliminer les pauses USB de ~7 s entre chaque souche et la recréation répétée de fenêtres.
 */
async function printDarwinThermalBatch(params: {
  pages: string[];
  printerName: string;
  selectionSource: PrinterSelectionSource;
  options?: PrintHtmlOptions;
}): Promise<PrintResult> {
  const startedAt = Date.now();
  const { pages, printerName, selectionSource, options } = params;
  const paperWidthMm = options?.paperWidthMm ?? 80;
  const copies = Math.min(20, Math.max(1, Math.floor(options?.copies ?? 1)));
  const tempFiles: string[] = [];
  let printWin: BrowserWindow | null = null;

  try {
    const filterOptions = await getDarwinPrinterFilterOptions(printerName);

    printWin = new BrowserWindow({
      show: false,
      width: mmToPx(paperWidthMm),
      height: mmToPx(20),
      useContentSize: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });

    const rawBuffers: Buffer[] = [];
    const fallbackPdfJobs: Array<{ pdfPath: string; pageSizeOption: string }> = [];

    for (let i = 0; i < pages.length; i++) {
      const tmpHtml = path.join(
        os.tmpdir(),
        `lpm-html-${process.pid}-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 8)}.html`,
      );
      const tmpPdf = path.join(
        os.tmpdir(),
        `lpm-thermal-${process.pid}-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 8)}.pdf`,
      );
      tempFiles.push(tmpHtml, tmpPdf);

      await fs.writeFile(tmpHtml, pages[i], 'utf8');
      await printWin.loadFile(tmpHtml);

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

      const contentHeightPx: number = await printWin.webContents.executeJavaScript(
        MEASURE_THERMAL_CONTENT_HEIGHT_JS,
        true,
      );
      const thermalPageSize = computeThermalPageSizeMicrons(
        contentHeightPx,
        paperWidthMm,
        options?.thermalBottomFeedMm ?? 3,
      );
      const widthMm = Math.max(40, thermalPageSize.width / MICRONS_PER_MM);
      const heightMm = Math.max(40, thermalPageSize.height / MICRONS_PER_MM);
      const target = await resolveDarwinThermalPageTarget(printerName, widthMm, heightMm);

      const pdfBuffer = await printWin.webContents.printToPDF({
        printBackground: true,
        landscape: Boolean(options?.landscape),
        preferCSSPageSize: false,
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
        pageSize: {
          width: target.pageWidthPt / 72,
          height: target.pageHeightPt / 72,
        },
      });
      await fs.writeFile(tmpPdf, pdfBuffer);

      if (target.ppdPath && target.rasterFilterPath) {
        const rawChunk = await renderDarwinPdfToRawThermalStream({
          ppdPath: target.ppdPath,
          rasterFilterPath: target.rasterFilterPath,
          pageSizeOption: target.pageSizeOption,
          filterOptions,
          pdfPath: tmpPdf,
        });
        rawBuffers.push(rawChunk);
      } else {
        fallbackPdfJobs.push({ pdfPath: tmpPdf, pageSizeOption: target.pageSizeOption });
      }
    }

    if (rawBuffers.length > 0) {
      const combinedRawPath = path.join(
        os.tmpdir(),
        `lpm-thermal-batch-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bin`,
      );
      tempFiles.push(combinedRawPath);
      await fs.writeFile(combinedRawPath, Buffer.concat(rawBuffers));
      await execFileAsync(
        'lp',
        ['-d', printerName, '-n', String(copies), '-o', 'raw', combinedRawPath],
        { timeout: 30_000 },
      );
    }

    for (const job of fallbackPdfJobs) {
      await execFileAsync(
        'lp',
        ['-d', printerName, '-n', String(copies), '-o', `PageSize=${job.pageSizeOption}`, job.pdfPath],
        { timeout: 30_000 },
      );
    }

    return {
      success: true,
      format: 'THERMAL_80',
      printerUsed: printerName,
      selectionSource,
      engine: 'cups-lp',
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      success: false,
      format: 'THERMAL_80',
      printerUsed: printerName,
      selectionSource,
      engine: 'cups-lp',
      durationMs: Date.now() - startedAt,
      errorCode: 'PRINT_FAILED',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (printWin && !printWin.isDestroyed()) {
      printWin.destroy();
    }
    await Promise.all(tempFiles.map((f) => fs.unlink(f).catch(() => undefined)));
  }
}

const MEASURE_THERMAL_CONTENT_HEIGHT_JS = `
(() => {
  const body = document.body;
  if (!body) return 0;
  const bodyRect = body.getBoundingClientRect();
  const bodyStyle = window.getComputedStyle(body);
  const marginTop = parseFloat(bodyStyle.marginTop) || 0;
  const marginBottom = parseFloat(bodyStyle.marginBottom) || 0;
  let maxBottom = bodyRect.bottom;
  const elements = body.querySelectorAll('*');
  for (let i = 0; i < elements.length; i++) {
    const rect = elements[i].getBoundingClientRect();
    if (rect.height > 0 && rect.bottom > maxBottom) {
      maxBottom = rect.bottom;
    }
  }
  const contentFromTop = maxBottom - Math.min(0, bodyRect.top) + marginBottom;
  const rectHeight = bodyRect.height + marginTop + marginBottom;
  return Math.ceil(Math.max(rectHeight, contentFromTop, body.scrollHeight));
})();
`;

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
        MEASURE_THERMAL_CONTENT_HEIGHT_JS,
        true,
      );
      printOptions.margins = { marginType: 'none' };
      printOptions.pageSize = computeThermalPageSizeMicrons(
        contentHeightPx,
        paperWidthMm,
        options?.thermalBottomFeedMm ?? 2,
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

    const winHeight =
      format === 'LABEL_ROLL' ? mmToPx(30) : format === 'THERMAL_80' ? mmToPx(20) : 700;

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
        MEASURE_THERMAL_CONTENT_HEIGHT_JS,
        true,
      );

      const thermalPageSize = computeThermalPageSizeMicrons(
        contentHeightPx,
        paperWidthMm,
        options?.thermalBottomFeedMm ?? 3,
      );

      // Sur macOS, webContents.print() retombe sur la taille PPD par défaut (ex. 72×210 mm)
      // et ancre un PDF plus court en bas (origine y=0), ce qui laisse une grande bande blanche en haut.
      // On aligne la hauteur du PDF sur la taille PPD exacte pour démarrer en ligne 0 (le filtre POS-80 rogne le bas).
      if (process.platform === 'darwin') {
        const tmpPdfFile = path.join(
          os.tmpdir(),
          `lpm-thermal-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pdf`,
        );
        try {
          const widthMm = Math.max(40, thermalPageSize.width / MICRONS_PER_MM);
          const heightMm = Math.max(40, thermalPageSize.height / MICRONS_PER_MM);
          const target = await resolveDarwinThermalPageTarget(printerName, widthMm, heightMm);

          const pdfBuffer = await printWin.webContents.printToPDF({
            printBackground: true,
            landscape: Boolean(options?.landscape),
            preferCSSPageSize: false,
            margins: { top: 0, bottom: 0, left: 0, right: 0 },
            pageSize: {
              width: target.pageWidthPt / 72,
              height: target.pageHeightPt / 72,
            },
          });
          await fs.writeFile(tmpPdfFile, pdfBuffer);

          await execFileAsync(
            'lp',
            [
              '-d',
              printerName,
              '-n',
              String(copies),
              '-o',
              `PageSize=${target.pageSizeOption}`,
              tmpPdfFile,
            ],
            { timeout: 30_000 },
          );

          return {
            success: true,
            format,
            printerUsed: printerName,
            selectionSource,
            engine: 'cups-lp',
            durationMs: Date.now() - startedAt,
          };
        } finally {
          await fs.unlink(tmpPdfFile).catch(() => undefined);
        }
      }

      printOptions.margins = { marginType: 'none' };
      printOptions.pageSize = thermalPageSize;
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

  if (process.platform === 'darwin' && format === 'THERMAL_80') {
    return await printDarwinThermalBatch({
      pages,
      printerName,
      selectionSource,
      options,
    });
  }

  let lastEngine: PrintResult['engine'] = 'electron-html';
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
    if (res.engine) {
      lastEngine = res.engine;
    }
  }

  return {
    success: true,
    format,
    printerUsed: printerName,
    selectionSource,
    engine: lastEngine,
    durationMs: Date.now() - startedAt,
  };
}

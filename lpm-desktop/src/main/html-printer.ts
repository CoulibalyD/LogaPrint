import { BrowserWindow, nativeImage, WebContents } from 'electron';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { PrintFormat, PrintHtmlOptions, PrintResult, PrinterSelectionSource } from '../shared/types';
import { acquireThermalWindow, releaseThermalWindow } from './thermal-window-pool';
import { canPrintThermalViaSumatra, printThermalViaSumatra } from './windows-thermal-printer';
import type { StepTimer } from './step-timer';
import { withTimeout } from './with-timeout';
import {
  computeContentBounds,
  pixelsToHundredthsInch,
  printImageViaWindowsGdi,
} from './windows-gdi-printer';

const execFileAsync = promisify(execFile);

/** Facteur de rendu du ticket (2 × 96 dpi = 192 dpi ≈ résolution native 203 dpi des têtes thermiques) */
const THERMAL_RASTER_SCALE = 2;
/** Hauteur maximale rastérisée (px CSS) : ~2,1 m de ticket, sous la limite de texture Chromium */
const THERMAL_RASTER_MAX_HEIGHT_PX = 8000;

/** Au-delà, le rendu est considéré bloqué : le ticket échoue au lieu de figer la file d'impression. */
const THERMAL_RENDER_TIMEOUT_MS = 15_000;
const THERMAL_RENDER_TIMEOUT_MESSAGE =
  'La préparation du ticket a dépassé 15 secondes : impression annulée. Réessayez.';

/**
 * Sous Windows, les tickets passent par SumatraPDF par défaut, avec repli sur
 * `webContents.print()` s'il est absent. `LOGAPRINT_THERMAL_ENGINE=gdi` active le moteur GDI
 * (image), resté bloqué lors de l'essai en pharmacie du 31/12/2026.
 */
export function shouldUseWindowsGdiThermalEngine(): boolean {
  if (process.platform !== 'win32') return false;
  const engine = (process.env.LOGAPRINT_THERMAL_ENGINE || '').trim().toLowerCase();
  return engine === 'gdi' || engine === 'windows-gdi';
}

const WAIT_TWO_FRAMES_JS =
  'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))';

export interface ThermalRasterResult {
  png: Buffer;
  pixelWidth: number;
  pixelHeight: number;
  scale: number;
}

/**
 * Rastérise le ticket HTML chargé dans `webContents` en PNG fond blanc :
 * - émulation `@media print` (même rendu que window.print()),
 * - rendu haute densité (192 dpi),
 * - rognage automatique des marges blanches (haut, bas, gauche, droite).
 */
export async function rasterizeThermalReceipt(
  webContents: WebContents,
  viewportWidthPx: number,
  scale = THERMAL_RASTER_SCALE,
): Promise<ThermalRasterResult> {
  const dbg = webContents.debugger;
  const attachedHere = !dbg.isAttached();
  if (attachedHere) {
    dbg.attach('1.3');
  }

  try {
    await dbg.sendCommand('Emulation.setEmulatedMedia', { media: 'print' });
    await dbg.sendCommand('Emulation.setDefaultBackgroundColorOverride', {
      color: { r: 255, g: 255, b: 255, a: 1 },
    });
    await dbg.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: viewportWidthPx,
      height: 100,
      deviceScaleFactor: scale,
      mobile: false,
    });
    await webContents.executeJavaScript(WAIT_TWO_FRAMES_JS, true);

    const measuredHeight: number = await webContents.executeJavaScript(
      MEASURE_THERMAL_CONTENT_HEIGHT_JS,
      true,
    );
    const measuredWidth: number = await webContents.executeJavaScript(
      'Math.ceil(Math.max(document.documentElement ? document.documentElement.scrollWidth : 0, document.body ? document.body.scrollWidth : 0))',
      true,
    );
    const contentHeightPx = Math.min(
      THERMAL_RASTER_MAX_HEIGHT_PX,
      Math.max(10, Math.ceil(Number(measuredHeight) || 0)),
    );
    const contentWidthPx = Math.min(1200, Math.max(viewportWidthPx, Math.ceil(Number(measuredWidth) || 0)));

    await dbg.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: contentWidthPx,
      height: contentHeightPx,
      deviceScaleFactor: scale,
      mobile: false,
    });
    await webContents.executeJavaScript(WAIT_TWO_FRAMES_JS, true);

    const shot = (await dbg.sendCommand('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: true,
    })) as { data: string };

    const image = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
    const size = image.getSize();
    const bounds = computeContentBounds(image.toBitmap(), size.width, size.height);
    if (!bounds) {
      throw new Error(
        'Le rendu du ticket est entièrement blanc (contenu HTML vide ou masqué par une règle @media print).',
      );
    }

    // Conserve ~1 mm de marge autour du contenu encré
    const pad = Math.round(scale * 4);
    const x = Math.max(0, bounds.left - pad);
    const y = Math.max(0, bounds.top - pad);
    const right = Math.min(size.width, bounds.right + 1 + pad);
    const bottom = Math.min(size.height, bounds.bottom + 1 + pad);
    const cropped = image.crop({ x, y, width: right - x, height: bottom - y });
    const croppedSize = cropped.getSize();

    return {
      png: cropped.toPNG(),
      pixelWidth: croppedSize.width,
      pixelHeight: croppedSize.height,
      scale,
    };
  } finally {
    try {
      await dbg.sendCommand('Emulation.clearDeviceMetricsOverride');
    } catch {
      // Ignore
    }
    if (attachedHere) {
      try {
        dbg.detach();
      } catch {
        // Ignore
      }
    }
  }
}

/**
 * Impression d'un ticket thermique sous Windows via GDI (rendu image).
 * Contourne le bug des pilotes POS-80 qui reçoivent une page vide depuis
 * `webContents.print({ silent: true })` (petit bout de papier blanc coupé).
 */
async function printWindowsThermalViaGdi(params: {
  webContents: WebContents;
  printerName: string;
  selectionSource: PrinterSelectionSource;
  options?: PrintHtmlOptions;
  paperWidthMm: number;
  startedAt: number;
}): Promise<PrintResult> {
  const { webContents, printerName, selectionSource, options, paperWidthMm, startedAt } = params;
  const tmpPng = path.join(
    os.tmpdir(),
    `lpm-thermal-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`,
  );

  try {
    const raster = await withTimeout(
      rasterizeThermalReceipt(webContents, mmToPx(paperWidthMm)),
      THERMAL_RENDER_TIMEOUT_MS,
      THERMAL_RENDER_TIMEOUT_MESSAGE,
    );
    await fs.writeFile(tmpPng, raster.png);

    await printImageViaWindowsGdi({
      imagePath: tmpPng,
      printerName,
      imageWidthHundredths: pixelsToHundredthsInch(raster.pixelWidth, raster.scale),
      imageHeightHundredths: pixelsToHundredthsInch(raster.pixelHeight, raster.scale),
      paperWidthMm,
      bottomFeedMm: options?.thermalBottomFeedMm ?? 3,
      copies: options?.copies,
      jobName: options?.jobName,
      customPaperSize: (process.env.LOGAPRINT_THERMAL_CUSTOM_PAPER || '').trim() !== '0',
    });

    return {
      success: true,
      format: 'THERMAL_80',
      printerUsed: printerName,
      selectionSource,
      engine: 'windows-gdi',
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      success: false,
      format: 'THERMAL_80',
      printerUsed: printerName,
      selectionSource,
      engine: 'windows-gdi',
      durationMs: Date.now() - startedAt,
      errorCode: 'PRINT_FAILED',
      errorMessage: `Échec de l'impression thermique sur « ${printerName} » : ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  } finally {
    await fs.unlink(tmpPng).catch(() => undefined);
  }
}

const PX_PER_INCH = 96;
const MM_PER_INCH = 25.4;
const MICRONS_PER_MM = 1000;

function mmToPx(mm: number): number {
  return Math.max(60, Math.round((mm / MM_PER_INCH) * PX_PER_INCH));
}

function pxToMicrons(px: number): number {
  return Math.ceil((px / PX_PER_INCH) * MM_PER_INCH * MICRONS_PER_MM);
}

const EMPTY_TICKET_MESSAGE =
  'Le ticket à imprimer est vide : impression annulée. Rouvrez le reçu puis réessayez.';

/** Vrai si le HTML ne contient ni texte ni image (une enveloppe `<style>` seule compte comme vide). */
export function isThermalHtmlEmpty(html: string): boolean {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, '');
  if (/<(?:img|svg|canvas)\b/i.test(body)) return false;
  return body.replace(/<[^>]*>/g, '').replace(/&nbsp;|&#160;|&#xa0;/gi, ' ').trim().length === 0;
}

/** Contrôle après rendu : détecte aussi un ticket dont tout le contenu est masqué par le CSS. */
const HAS_VISIBLE_CONTENT_JS = `
(() => {
  const body = document.body;
  if (!body) return false;
  if ((body.innerText || '').trim().length > 0) return true;
  return Array.from(body.querySelectorAll('img, svg, canvas')).some((el) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  });
})();
`;

class EmptyTicketError extends Error {
  constructor() {
    super(EMPTY_TICKET_MESSAGE);
  }
}

async function assertThermalContentVisible(webContents: WebContents): Promise<void> {
  if (!(await webContents.executeJavaScript(HAS_VISIBLE_CONTENT_JS, true))) {
    throw new EmptyTicketError();
  }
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

/** Unité d'avance de `ESC J` : 1/360 de pouce, d'après les tickets imprimés le 01/01/2027. */
const THERMAL_FEED_UNITS_PER_MM = 360 / 25.4;
/**
 * Avance (~12,7 mm) qui amène la dernière ligne juste après le massicot. Calée sur la Printer POS-80 :
 * à 136 unités, la coupe passait dans la ligne « Merci de votre visite ».
 */
const THERMAL_HEAD_TO_CUTTER_UNITS = 180;
/**
 * Octets nuls, sans effet à l'impression, envoyés avant chaque tâche. L'imprimante perd parfois les
 * premiers octets reçus : sans eux, c'est l'en-tête de l'image qui saute et elle sort en caractères chinois.
 */
const THERMAL_JOB_LEAD_IN = Buffer.alloc(1024);
/** Fin de ticket du filtre POS-80 : dernier bloc (`ESC J 24`) puis avance fixe `ESC J 255` (~18 mm). */
const THERMAL_TAIL_FEED = Buffer.from([0x1b, 0x4a, 0x18, 0x1b, 0x4a, 0xff]);
/** Après l'avance, le filtre n'émet plus que quelques octets (coupe, tiroir, sonnerie). */
const THERMAL_TAIL_MAX_BYTES = 64;

/**
 * Le filtre POS-80 de macOS avance toujours le papier de ~18 mm avant la coupe, quelle que soit la
 * hauteur du ticket : c'est le grand blanc entre deux tickets. Ramène cette avance à la distance
 * tête → massicot + `bottomFeedMm`. Un flux qui ne se termine pas ainsi est rendu inchangé.
 */
export function shortenThermalTailFeed(stream: Buffer, bottomFeedMm: number): Buffer {
  const at = stream.lastIndexOf(THERMAL_TAIL_FEED);
  if (at < 0 || stream.length - at > THERMAL_TAIL_MAX_BYTES) return stream;
  const marginUnits = Math.round(Math.max(0, bottomFeedMm) * THERMAL_FEED_UNITS_PER_MM);
  const result = Buffer.from(stream);
  result[at + THERMAL_TAIL_FEED.length - 1] = Math.min(255, THERMAL_HEAD_TO_CUTTER_UNITS + marginUnits);
  return result;
}

/** Assemble les souches en une seule tâche, précédée des octets nuls de protection. */
export function buildThermalJob(stubs: readonly Buffer[]): Buffer {
  return Buffer.concat([THERMAL_JOB_LEAD_IN, ...stubs]);
}

interface DarwinThermalRender {
  /** Flux ESC/POS prêts à envoyer, un par souche */
  rawBuffers: Buffer[];
  /** Souches à confier au filtre CUPS (imprimante sans filtre POS reconnu) */
  fallbackPdfJobs: Array<{ pdfPath: string; pageSizeOption: string }>;
}

/**
 * Prépare les souches sans rien envoyer à l'imprimante : sert à l'impression ET au réveil anticipé.
 * Ne jamais y ajouter d'appel à `lp`, sinon ouvrir un ticket à l'écran sortirait du papier.
 * Les fichiers créés sont ajoutés à `tempFiles` ; l'appelant les supprime.
 */
async function renderDarwinThermalPages(params: {
  pages: string[];
  printerName: string;
  options?: PrintHtmlOptions;
  tempFiles: string[];
  timer?: StepTimer;
}): Promise<DarwinThermalRender> {
  const { pages, printerName, options, tempFiles, timer } = params;
  const paperWidthMm = options?.paperWidthMm ?? 80;
  let printWin: BrowserWindow | null = null;

  try {
    const filterOptions = await getDarwinPrinterFilterOptions(printerName);
    timer?.mark('printerOptions');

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
    timer?.mark('window');

    const rawBuffers: Buffer[] = [];
    const fallbackPdfJobs: DarwinThermalRender['fallbackPdfJobs'] = [];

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
      timer?.mark('load');

      await assertThermalContentVisible(printWin.webContents);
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
      timer?.mark('measure');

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
      timer?.mark('pdf');

      if (target.ppdPath && target.rasterFilterPath) {
        const rawChunk = await renderDarwinPdfToRawThermalStream({
          ppdPath: target.ppdPath,
          rasterFilterPath: target.rasterFilterPath,
          pageSizeOption: target.pageSizeOption,
          filterOptions,
          pdfPath: tmpPdf,
        });
        rawBuffers.push(shortenThermalTailFeed(rawChunk, options?.thermalBottomFeedMm ?? 3));
        timer?.mark('filter');
      } else {
        fallbackPdfJobs.push({ pdfPath: tmpPdf, pageSizeOption: target.pageSizeOption });
      }
    }

    return { rawBuffers, fallbackPdfJobs };
  } finally {
    if (printWin && !printWin.isDestroyed()) {
      printWin.destroy();
    }
  }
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
  timer?: StepTimer;
}): Promise<PrintResult> {
  const startedAt = Date.now();
  const { pages, printerName, selectionSource, options, timer } = params;
  const copies = Math.min(20, Math.max(1, Math.floor(options?.copies ?? 1)));
  const tempFiles: string[] = [];

  try {
    const { rawBuffers, fallbackPdfJobs } = await renderDarwinThermalPages({
      pages,
      printerName,
      options,
      tempFiles,
      timer,
    });

    if (rawBuffers.length > 0) {
      const combinedRawPath = path.join(
        os.tmpdir(),
        `lpm-thermal-batch-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bin`,
      );
      tempFiles.push(combinedRawPath);
      await fs.writeFile(combinedRawPath, buildThermalJob(rawBuffers));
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
    timer?.mark('spool');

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
      errorCode: err instanceof EmptyTicketError ? 'INVALID_PAYLOAD' : 'PRINT_FAILED',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  } finally {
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
  /** Reçoit la durée de chaque étape, pour le journal */
  timer?: StepTimer;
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
      await assertThermalContentVisible(webContents);
      const contentHeightPx: number = await webContents.executeJavaScript(
        MEASURE_THERMAL_CONTENT_HEIGHT_JS,
        true,
      );
      const thermalPageSize = computeThermalPageSizeMicrons(
        contentHeightPx,
        paperWidthMm,
        options?.thermalBottomFeedMm ?? 2,
      );

      if (canPrintThermalViaSumatra()) {
        const paperUsed = await printThermalViaSumatra({
          webContents: webContents,
          printerName,
          contentWidthMm: thermalPageSize.width / MICRONS_PER_MM,
          contentHeightMm: thermalPageSize.height / MICRONS_PER_MM,
          copies,
        });
        return {
          success: true,
          format,
          printerUsed: printerName,
          selectionSource,
          engine: 'sumatrapdf',
          paperUsed,
          durationMs: Date.now() - startedAt,
        };
      }

      printOptions.margins = { marginType: 'none' };
      printOptions.pageSize = thermalPageSize;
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
      errorCode: err instanceof EmptyTicketError ? 'INVALID_PAYLOAD' : 'PRINT_FAILED',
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
  timer?: StepTimer;
}): Promise<PrintResult> {
  const startedAt = Date.now();
  const { format, html, printerName, selectionSource, options, timer } = params;

  const tmpFile = path.join(
    os.tmpdir(),
    `lpm-html-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.html`,
  );

  let printWin: BrowserWindow | null = null;
  // Le moteur GDI laisse des réglages d'émulation dans la fenêtre : elle n'est alors pas réutilisée.
  const usePool = format === 'THERMAL_80' && !shouldUseWindowsGdiThermalEngine();
  let reusable = false;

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

    printWin = usePool
      ? acquireThermalWindow(winWidth, winHeight)
      : new BrowserWindow({
          show: false,
          width: winWidth,
          height: winHeight,
          useContentSize: true,
          backgroundColor: '#ffffff',
          paintWhenInitiallyHidden: true,
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false,
          },
        });

    timer?.mark('window');

    // Une fenêtre figée ferait attendre tous les tickets suivants : chaque étape a une limite.
    const limited = <T>(step: Promise<T>): Promise<T> =>
      format === 'THERMAL_80'
        ? withTimeout(step, THERMAL_RENDER_TIMEOUT_MS, THERMAL_RENDER_TIMEOUT_MESSAGE)
        : step;
    await limited(printWin.loadFile(tmpFile));

    // Attend la fin du chargement des polices et images (logos, codes-barres, QR)
    await limited(printWin.webContents.executeJavaScript(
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
    ));

    timer?.mark('load');

    if (format === 'THERMAL_80' && shouldUseWindowsGdiThermalEngine()) {
      return await printWindowsThermalViaGdi({
        webContents: printWin.webContents,
        printerName,
        selectionSource,
        options,
        paperWidthMm,
        startedAt,
      });
    }

    const copies = Math.min(20, Math.max(1, Math.floor(options?.copies ?? 1)));
    const printOptions: Electron.WebContentsPrintOptions = {
      silent: true,
      printBackground: true,
      deviceName: printerName,
      copies,
      landscape: Boolean(options?.landscape),
    };

    if (format === 'THERMAL_80') {
      await limited(assertThermalContentVisible(printWin.webContents));
      const contentHeightPx: number = await limited(
        printWin.webContents.executeJavaScript(MEASURE_THERMAL_CONTENT_HEIGHT_JS, true),
      );

      const thermalPageSize = computeThermalPageSizeMicrons(
        contentHeightPx,
        paperWidthMm,
        options?.thermalBottomFeedMm ?? 3,
      );

      timer?.mark('measure');

      if (canPrintThermalViaSumatra()) {
        const paperUsed = await printThermalViaSumatra({
          webContents: printWin.webContents,
          printerName,
          contentWidthMm: thermalPageSize.width / MICRONS_PER_MM,
          contentHeightMm: thermalPageSize.height / MICRONS_PER_MM,
          copies,
          timer,
        });
        reusable = true;
        return {
          success: true,
          format,
          printerUsed: printerName,
          selectionSource,
          engine: 'sumatrapdf',
          paperUsed,
          durationMs: Date.now() - startedAt,
        };
      }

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

    timer?.mark('spool');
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
      errorCode: err instanceof EmptyTicketError ? 'INVALID_PAYLOAD' : 'PRINT_FAILED',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (printWin && usePool) {
      await releaseThermalWindow(printWin, reusable);
    } else if (printWin && !printWin.isDestroyed()) {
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
  const { format, html, htmlPages, printerName, selectionSource, options, timer } = params;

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

  // Contrôle de toutes les souches AVANT d'imprimer : jamais de ticket à moitié sorti.
  if (format === 'THERMAL_80' && pages.some(isThermalHtmlEmpty)) {
    return {
      success: false,
      format,
      printerUsed: printerName,
      selectionSource,
      errorCode: 'INVALID_PAYLOAD',
      errorMessage: EMPTY_TICKET_MESSAGE,
    };
  }

  if (process.platform === 'darwin' && format === 'THERMAL_80') {
    return await printDarwinThermalBatch({
      pages,
      printerName,
      selectionSource,
      options,
      timer,
    });
  }

  let lastEngine: PrintResult['engine'] = 'electron-html';
  let paperUsed: string | undefined;
  for (let i = 0; i < pages.length; i++) {
    const res = await printSingleHtmlDocument({
      format,
      html: pages[i],
      printerName,
      selectionSource,
      options,
      timer,
    });
    if (!res.success) {
      return {
        ...res,
        durationMs: Date.now() - startedAt,
      };
    }
    paperUsed = res.paperUsed ?? paperUsed;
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
    paperUsed,
    durationMs: Date.now() - startedAt,
  };
}

/** Ticket factice du réveil : mêmes polices et même structure qu'un vrai ticket, jamais imprimé. */
const WAKE_TICKET_HTML =
  '<!doctype html><html><head><meta charset="utf-8"></head><body style="font:14px Arial,sans-serif">' +
  '<b>LogaPrint</b><table><tr><td>Préparation</td><td>1 250 F</td></tr></table></body></html>';
const WAKE_TIMEOUT_MESSAGE = 'Le réveil a dépassé 15 secondes.';

/**
 * Déroule la préparation d'un ticket SANS l'envoyer à l'imprimante, pour que les programmes
 * nécessaires soient de nouveau en mémoire au moment du vrai ticket.
 */
export async function prepareThermalPrinting(printerName: string, timer?: StepTimer): Promise<void> {
  if (process.platform === 'darwin') {
    const tempFiles: string[] = [];
    try {
      await renderDarwinThermalPages({
        pages: [WAKE_TICKET_HTML],
        printerName,
        options: { paperWidthMm: 71 },
        tempFiles,
        timer,
      });
    } finally {
      await Promise.all(tempFiles.map((f) => fs.unlink(f).catch(() => undefined)));
    }
    return;
  }

  if (!canPrintThermalViaSumatra() || shouldUseWindowsGdiThermalEngine()) return;
  const win = acquireThermalWindow(mmToPx(71), mmToPx(20));
  let reusable = false;
  try {
    timer?.mark('window');
    await withTimeout(
      win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(WAKE_TICKET_HTML)}`),
      THERMAL_RENDER_TIMEOUT_MS,
      WAKE_TIMEOUT_MESSAGE,
    );
    timer?.mark('load');
    await withTimeout(
      win.webContents.printToPDF({ printBackground: true }),
      THERMAL_RENDER_TIMEOUT_MS,
      WAKE_TIMEOUT_MESSAGE,
    );
    timer?.mark('pdf');
    reusable = true;
  } finally {
    await releaseThermalWindow(win, reusable);
  }
}

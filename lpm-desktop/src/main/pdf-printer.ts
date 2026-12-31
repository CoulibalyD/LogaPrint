import { BrowserWindow } from 'electron';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { PrintFormat, PrintPdfOptions, PrintResult, PrinterSelectionSource } from '../shared/types';

const execFileAsync = promisify(execFile);

export interface PdfEngineInfo {
  engine: 'sumatrapdf' | 'cups-lp' | 'electron-fallback';
  ready: boolean;
  binaryPath?: string;
}

/**
 * Localise SumatraPDF.exe (Windows) ou CUPS lp (macOS/Linux).
 * Sur Windows, SumatraPDF embarqué dans extraResources/bin/SumatraPDF.exe est la
 * solution la plus fiable pour imprimer silencieusement les PDF @react-pdf/renderer
 * (A4 et étiquettes 50x30 mm en échelle 1:1 exacte).
 */
export function detectPdfEngine(): PdfEngineInfo {
  if (process.platform === 'win32') {
    const candidates: string[] = [];

    if (process.env.LPM_SUMATRA_PATH) {
      candidates.push(process.env.LPM_SUMATRA_PATH);
    }
    if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'bin', 'SumatraPDF.exe'));
    }
    // Mode développement (dist/main -> ../../resources/bin/SumatraPDF.exe)
    candidates.push(path.resolve(__dirname, '../../resources/bin/SumatraPDF.exe'));
    candidates.push(path.resolve(__dirname, '../../../resources/bin/SumatraPDF.exe'));

    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) {
        return { engine: 'sumatrapdf', ready: true, binaryPath: candidate };
      }
    }
    return { engine: 'electron-fallback', ready: false };
  }

  // macOS & Linux (pratique pour les tests en développement)
  return { engine: 'cups-lp', ready: true, binaryPath: 'lp' };
}

export function buildSumatraPrintSettings(format: PrintFormat, options?: PrintPdfOptions): string {
  const parts: string[] = [];
  // Par défaut 'noscale' pour préserver les dimensions exactes en mm (@react-pdf/renderer)
  const scale = options?.scale ?? 'noscale';
  parts.push(scale);

  if (options?.landscape) {
    parts.push('landscape');
  }

  const copies = Math.min(20, Math.max(1, Math.floor(options?.copies ?? 1)));
  if (copies > 1) {
    parts.push(`${copies}x`);
  }

  // Indice utile si un jour on veut différencier A4 vs étiquettes
  void format;
  return parts.join(',');
}

/**
 * Décode et valide un PDF base64 (vérifie la signature magique %PDF-).
 */
export function decodePdfBase64(rawBase64: string): Buffer | null {
  if (!rawBase64 || typeof rawBase64 !== 'string') return null;
  const cleaned = rawBase64.replace(/^data:application\/pdf;base64,/i, '').trim();
  if (!cleaned) return null;

  const buffer = Buffer.from(cleaned, 'base64');
  if (buffer.length < 5) return null;
  // Vérification de l'en-tête PDF "%PDF-"
  if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    return null;
  }
  return buffer;
}

export interface SilentPdfPrintParams {
  format: PrintFormat;
  pdfBase64: string;
  printerName: string;
  selectionSource: PrinterSelectionSource;
  options?: PrintPdfOptions;
}

export async function printPdfSilently(params: SilentPdfPrintParams): Promise<PrintResult> {
  const startedAt = Date.now();
  const { format, pdfBase64, printerName, selectionSource, options } = params;

  const pdfBuffer = decodePdfBase64(pdfBase64);
  if (!pdfBuffer) {
    return {
      success: false,
      format,
      errorCode: 'INVALID_PAYLOAD',
      errorMessage: 'Le fichier PDF fourni est vide ou invalide (en-tête %PDF- manquant).',
    };
  }

  const tmpPdf = path.join(
    os.tmpdir(),
    `lpm-pdf-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pdf`,
  );

  const engineInfo = detectPdfEngine();

  try {
    await fsPromises.writeFile(tmpPdf, pdfBuffer);

    if (engineInfo.engine === 'sumatrapdf' && engineInfo.binaryPath) {
      const settings = buildSumatraPrintSettings(format, options);
      await execFileAsync(
        engineInfo.binaryPath,
        ['-silent', '-print-to', printerName, '-print-settings', settings, tmpPdf],
        {
          timeout: 30_000,
          windowsHide: true,
        },
      );

      return {
        success: true,
        format,
        printerUsed: printerName,
        selectionSource,
        engine: 'sumatrapdf',
        durationMs: Date.now() - startedAt,
      };
    }

    if (engineInfo.engine === 'cups-lp') {
      const copies = Math.min(20, Math.max(1, Math.floor(options?.copies ?? 1)));
      const args = ['-d', printerName, '-n', String(copies)];
      if (options?.jobName) {
        args.push('-t', options.jobName.slice(0, 80));
      }
      if (options?.scale === 'fit') {
        args.push('-o', 'fit-to-page');
      }
      if (options?.landscape) {
        args.push('-o', 'landscape');
      }
      args.push(tmpPdf);

      await execFileAsync('lp', args, { timeout: 30_000 });

      return {
        success: true,
        format,
        printerUsed: printerName,
        selectionSource,
        engine: 'cups-lp',
        durationMs: Date.now() - startedAt,
      };
    }

    // Secours sous Windows si SumatraPDF.exe n'a pas encore été téléchargé
    return await printPdfViaElectronFallback(tmpPdf, format, printerName, selectionSource, options, startedAt);
  } catch (err) {
    return {
      success: false,
      format,
      printerUsed: printerName,
      selectionSource,
      engine:
        engineInfo.engine === 'electron-fallback' ? 'electron-pdf-fallback' : engineInfo.engine,
      durationMs: Date.now() - startedAt,
      errorCode: 'PRINT_FAILED',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await fsPromises.unlink(tmpPdf).catch(() => undefined);
  }
}

async function printPdfViaElectronFallback(
  tmpPdfPath: string,
  format: PrintFormat,
  printerName: string,
  selectionSource: PrinterSelectionSource,
  options: PrintPdfOptions | undefined,
  startedAt: number,
): Promise<PrintResult> {
  let win: BrowserWindow | null = null;
  try {
    win = new BrowserWindow({
      show: false,
      width: 800,
      height: 1100,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        plugins: true,
      },
    });

    await win.loadFile(tmpPdfPath);
    // Délai nécessaire au chargement du plugin PDFium interne de Chromium
    await new Promise((res) => setTimeout(res, 900));

    const copies = Math.min(20, Math.max(1, Math.floor(options?.copies ?? 1)));
    const printOptions: Electron.WebContentsPrintOptions = {
      silent: true,
      printBackground: true,
      deviceName: printerName,
      copies,
      landscape: Boolean(options?.landscape),
      margins: format === 'LABEL_ROLL' ? { marginType: 'none' } : { marginType: 'default' },
      pageSize: format === 'LABEL_ROLL' ? { width: 50_000, height: 30_000 } : 'A4',
    };

    const result = await new Promise<{ success: boolean; failureReason: string }>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve({ success: false, failureReason: 'TIMEOUT' });
        }
      }, 30_000);

      win!.webContents.print(printOptions, (success, failureReason) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ success, failureReason: failureReason || '' });
        }
      });
    });

    if (!result.success) {
      return {
        success: false,
        format,
        printerUsed: printerName,
        selectionSource,
        engine: 'electron-pdf-fallback',
        durationMs: Date.now() - startedAt,
        errorCode: result.failureReason === 'TIMEOUT' ? 'TIMEOUT' : 'PRINT_FAILED',
        errorMessage:
          `Échec impression PDF (mode secours Chromium). Installez SumatraPDF via "npm run setup:sumatra" pour une impression PDF fiable sous Windows. Détail : ${result.failureReason}`,
      };
    }

    return {
      success: true,
      format,
      printerUsed: printerName,
      selectionSource,
      engine: 'electron-pdf-fallback',
      durationMs: Date.now() - startedAt,
    };
  } finally {
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
  }
}

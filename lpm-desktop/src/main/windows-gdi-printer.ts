import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Moteur d'impression thermique Windows via GDI (.NET System.Drawing.Printing).
 *
 * Pourquoi : sur de nombreux pilotes POS-80 / Xprinter / Zywell sous Windows,
 * `webContents.print({ silent: true, pageSize: {…microns} })` d'Electron envoie une
 * page VIDE au pilote → l'imprimante avance ~2 cm (distance tête → massicot) et coupe
 * un petit bout de papier tout blanc. Le Bloc-notes / la page de test Windows, eux,
 * fonctionnent car ils passent par GDI.
 *
 * Ici, le ticket HTML est d'abord rastérisé par Chromium en PNG (net, fond blanc),
 * puis dessiné en haut de page via GDI exactement comme le ferait une application
 * Windows classique. Le pilote reçoit donc toujours des pixels noirs réels.
 */

export interface ContentBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Calcule le rectangle englobant des pixels « encrés » d'un bitmap BGRA/RGBA 32 bits.
 * Un pixel est considéré encré si l'un de ses canaux couleur est < `threshold`.
 * Retourne `null` si l'image est entièrement blanche.
 */
export function computeContentBounds(
  bitmap: Buffer,
  width: number,
  height: number,
  threshold = 225,
): ContentBounds | null {
  if (width <= 0 || height <= 0 || bitmap.length < width * height * 4) {
    return null;
  }

  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = rowOffset + x * 4;
      const alpha = bitmap[i + 3];
      if (alpha === 0) continue;
      if (bitmap[i] < threshold || bitmap[i + 1] < threshold || bitmap[i + 2] < threshold) {
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
  }

  if (right < 0 || bottom < 0) {
    return null;
  }
  return { left, top, right, bottom };
}

/** Convertit des millimètres en centièmes de pouce (unité GDI `GraphicsUnit.Display`). */
export function mmToHundredthsInch(mm: number): number {
  return Math.max(0, Math.round((mm / 25.4) * 100));
}

/** Convertit des pixels image (rendus à `scale` × 96 dpi) en centièmes de pouce. */
export function pixelsToHundredthsInch(pixels: number, scale: number): number {
  const safeScale = scale > 0 ? scale : 1;
  return Math.max(1, Math.round((pixels / safeScale / 96) * 100));
}

/**
 * Script PowerShell (Windows PowerShell 5.1, sans droits admin).
 * Tous les paramètres sont transmis via variables d'environnement (entiers uniquement)
 * pour éviter tout problème de guillemets, d'accents ou de séparateur décimal (locale FR).
 */
export const WINDOWS_GDI_IMAGE_PRINT_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Drawing
  $script:imgW = [int]$env:LOGAPRINT_GDI_IMG_W
  $script:imgH = [int]$env:LOGAPRINT_GDI_IMG_H
  $paperW = [int]$env:LOGAPRINT_GDI_PAPER_W
  $feed = [int]$env:LOGAPRINT_GDI_FEED
  $copies = [int]$env:LOGAPRINT_GDI_COPIES
  $printerName = $env:LOGAPRINT_GDI_PRINTER
  $script:img = [System.Drawing.Image]::FromFile($env:LOGAPRINT_GDI_IMAGE)
  $doc = $null
  try {
    $doc = New-Object System.Drawing.Printing.PrintDocument
    $doc.PrinterSettings.PrinterName = $printerName
    if (-not $doc.PrinterSettings.IsValid) { throw ('Imprimante Windows introuvable : ' + $printerName) }
    $doc.DocumentName = $env:LOGAPRINT_GDI_JOB
    $doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController
    if ($copies -gt 1) { $doc.PrinterSettings.Copies = [int16]$copies }
    $doc.OriginAtMargins = $false
    $doc.DefaultPageSettings.Landscape = $false
    $doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)
    if ($env:LOGAPRINT_GDI_CUSTOM_PAPER -eq '1') {
      $paperH = [Math]::Max(100, $script:imgH + $feed)
      $doc.DefaultPageSettings.PaperSize = New-Object System.Drawing.Printing.PaperSize('LogaPrint Ticket', $paperW, $paperH)
    }
    $script:drawn = $false
    $doc.add_PrintPage({
      param($sender, $e)
      $g = $e.Graphics
      $g.PageUnit = [System.Drawing.GraphicsUnit]::Display
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $availW = [double]$e.PageSettings.PrintableArea.Width
      if ($availW -le 0) { $availW = [double]$script:imgW }
      $drawW = [double]$script:imgW
      if ($drawW -gt $availW) { $drawW = $availW }
      $drawH = [double]$script:imgH * $drawW / [double]$script:imgW
      $x = [Math]::Max(0.0, ($availW - $drawW) / 2.0)
      $g.DrawImage($script:img, [single]$x, [single]0, [single]$drawW, [single]$drawH)
      $script:drawn = $true
      $e.HasMorePages = $false
    })
    $doc.Print()
    if (-not $script:drawn) { throw 'Le pilote Windows n a demande aucune page a imprimer.' }
  } finally {
    $script:img.Dispose()
    if ($doc) { $doc.Dispose() }
  }
  Write-Output 'LOGAPRINT_GDI_OK'
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`.trim();

/** Encode un script pour `powershell.exe -EncodedCommand` (UTF-16LE base64). */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export interface WindowsGdiImagePrintParams {
  imagePath: string;
  printerName: string;
  /** Largeur physique de l'image en centièmes de pouce (1:1, réduite si > zone imprimable) */
  imageWidthHundredths: number;
  /** Hauteur physique de l'image en centièmes de pouce */
  imageHeightHundredths: number;
  /** Largeur du rouleau (mm) utilisée pour le format papier personnalisé */
  paperWidthMm: number;
  /** Avance papier sous le ticket avant coupe (mm) */
  bottomFeedMm: number;
  copies?: number;
  jobName?: string;
  /** Envoie un format papier personnalisé à la hauteur exacte du ticket (défaut : true) */
  customPaperSize?: boolean;
  timeoutMs?: number;
}

export function buildWindowsGdiPrintEnv(params: WindowsGdiImagePrintParams): Record<string, string> {
  const copies = Math.min(20, Math.max(1, Math.floor(params.copies ?? 1)));
  const safePaperWidthMm = Math.min(120, Math.max(40, params.paperWidthMm || 80));
  return {
    LOGAPRINT_GDI_IMAGE: params.imagePath,
    LOGAPRINT_GDI_PRINTER: params.printerName,
    LOGAPRINT_GDI_IMG_W: String(Math.max(1, Math.round(params.imageWidthHundredths))),
    LOGAPRINT_GDI_IMG_H: String(Math.max(1, Math.round(params.imageHeightHundredths))),
    LOGAPRINT_GDI_PAPER_W: String(mmToHundredthsInch(safePaperWidthMm)),
    LOGAPRINT_GDI_FEED: String(mmToHundredthsInch(Math.min(40, Math.max(0, params.bottomFeedMm)))),
    LOGAPRINT_GDI_COPIES: String(copies),
    LOGAPRINT_GDI_JOB: (params.jobName || 'LogaPrint - Ticket').slice(0, 80),
    LOGAPRINT_GDI_CUSTOM_PAPER: params.customPaperSize === false ? '0' : '1',
  };
}

/**
 * Imprime une image PNG sur une imprimante Windows via GDI (PowerShell + System.Drawing).
 * Lève une erreur explicite (message du pilote / .NET) en cas d'échec.
 */
export async function printImageViaWindowsGdi(params: WindowsGdiImagePrintParams): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error('Le moteur GDI est disponible uniquement sous Windows.');
  }

  try {
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encodePowerShellCommand(WINDOWS_GDI_IMAGE_PRINT_SCRIPT),
      ],
      {
        timeout: params.timeoutMs ?? 30_000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, ...buildWindowsGdiPrintEnv(params) },
      },
    );
  } catch (err) {
    const e = err as { stderr?: string; message?: string; killed?: boolean };
    if (e?.killed) {
      throw new Error("Délai dépassé lors de l'envoi au spouleur Windows.");
    }
    const detail = (e?.stderr || '').toString().trim() || e?.message || String(err);
    throw new Error(detail);
  }
}

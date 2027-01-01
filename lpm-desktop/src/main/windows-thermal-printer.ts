import type { WebContents } from 'electron';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { detectPdfEngine } from './pdf-printer';
import { withTimeout } from './with-timeout';

const execFileAsync = promisify(execFile);

const MM_PER_INCH = 25.4;
const FORMS_CACHE_TTL_MS = 30 * 60 * 1000;

export interface WindowsPaperForm {
  /** Identifiant DMPAPER_* déclaré par le pilote (option `paperkind=` de SumatraPDF) */
  kind: number;
  name: string;
  widthMm: number;
  heightMm: number;
}

export interface WindowsThermalPagePlan {
  widthMm: number;
  heightMm: number;
  form?: WindowsPaperForm;
}

/** Le nom de l'imprimante passe par une variable d'environnement : aucune injection possible. */
export const WINDOWS_PAPER_FORMS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
$ps = New-Object System.Drawing.Printing.PrinterSettings
$ps.PrinterName = $env:LOGAPRINT_PRINTER_NAME
$forms = @()
foreach ($s in $ps.PaperSizes) {
  $forms += [PSCustomObject]@{
    kind = [int]$s.RawKind
    name = [string]$s.PaperName
    widthMm = [math]::Round($s.Width * 0.254, 2)
    heightMm = [math]::Round($s.Height * 0.254, 2)
  }
}
ConvertTo-Json -InputObject @($forms) -Compress -Depth 3
`.trim();

export function parseWindowsPaperForms(stdout: string): WindowsPaperForm[] {
  try {
    const parsed: unknown = JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return items.filter(
      (f): f is WindowsPaperForm =>
        Boolean(f) &&
        Number.isInteger(f.kind) &&
        f.kind > 0 &&
        typeof f.name === 'string' &&
        Number.isFinite(f.widthMm) &&
        f.widthMm > 0 &&
        Number.isFinite(f.heightMm) &&
        f.heightMm > 0,
    );
  } catch {
    return [];
  }
}

/**
 * Choisit le plus petit format de rouleau 80 mm DÉCLARÉ PAR LE PILOTE couvrant tout le ticket.
 * Beaucoup de pilotes POS-80 rejettent les formats sur mesure (DMPAPER_USER) et sortent alors
 * un morceau de papier blanc. Le sur-mesure ne sert que si aucun format déclaré ne convient.
 */
export function planWindowsThermalPage(
  forms: readonly WindowsPaperForm[],
  contentWidthMm: number,
  contentHeightMm: number,
): WindowsThermalPagePlan {
  const minWidthMm = Math.min(contentWidthMm, 72) - 1;
  const form = forms
    .filter(
      (f) =>
        f.widthMm >= minWidthMm &&
        f.widthMm <= 90 &&
        f.heightMm >= f.widthMm &&
        f.heightMm >= contentHeightMm,
    )
    .sort((a, b) => a.heightMm - b.heightMm || a.widthMm - b.widthMm)[0];

  if (form) {
    return { widthMm: form.widthMm, heightMm: form.heightMm, form };
  }
  // +1 mm : évite une 2e page due aux arrondis. Jamais plus large que haut (rotation du pilote).
  return { widthMm: contentWidthMm, heightMm: Math.max(contentHeightMm + 1, contentWidthMm + 1) };
}

/**
 * `shrink` et non `noscale` : le PDF ayant la taille exacte du papier, l'échelle reste 1:1, mais
 * SumatraPDF décale le contenu dans la zone imprimable au lieu de rogner le bord gauche.
 */
export function buildWindowsThermalPrintSettings(plan: WindowsThermalPagePlan, copies = 1): string {
  const parts = ['shrink', 'disable-auto-rotation'];
  if (plan.form) parts.push(`paperkind=${plan.form.kind}`);
  if (copies > 1) parts.push(`${copies}x`);
  return parts.join(',');
}

const formsCache = new Map<string, { at: number; forms: WindowsPaperForm[] }>();
const formsInflight = new Map<string, Promise<WindowsPaperForm[]>>();

export function clearWindowsPaperFormsCache(): void {
  formsCache.clear();
}

/** Lit les formats à l'avance (démarrage, changement d'imprimante) : le premier ticket n'attend pas PowerShell. */
export function warmUpWindowsPaperForms(printerName: string | null | undefined): void {
  if (printerName && canPrintThermalViaSumatra()) {
    void getWindowsPaperForms(printerName);
  }
}

async function getWindowsPaperForms(printerName: string): Promise<WindowsPaperForm[]> {
  const cached = formsCache.get(printerName);
  if (cached) {
    // Cache ancien : on imprime tout de suite avec, et on le rafraîchit en arrière-plan
    if (Date.now() - cached.at >= FORMS_CACHE_TTL_MS) void refreshWindowsPaperForms(printerName);
    return cached.forms;
  }
  return await refreshWindowsPaperForms(printerName);
}

function refreshWindowsPaperForms(printerName: string): Promise<WindowsPaperForm[]> {
  const inflight = formsInflight.get(printerName);
  if (inflight) return inflight;
  const run = queryWindowsPaperForms(printerName).finally(() => formsInflight.delete(printerName));
  formsInflight.set(printerName, run);
  return run;
}

async function queryWindowsPaperForms(printerName: string): Promise<WindowsPaperForm[]> {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_PAPER_FORMS_SCRIPT],
      {
        timeout: 9_000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, LOGAPRINT_PRINTER_NAME: printerName },
      },
    );
    const forms = parseWindowsPaperForms(stdout);
    if (forms.length > 0) {
      formsCache.set(printerName, { at: Date.now(), forms });
    }
    return forms;
  } catch {
    return [];
  }
}

/** Vrai si les tickets doivent passer par SumatraPDF ; sinon l'appelant garde l'impression Chromium. */
export function canPrintThermalViaSumatra(): boolean {
  return process.platform === 'win32' && detectPdfEngine().engine === 'sumatrapdf';
}

/** Convertit la page chargée en PDF puis l'imprime. Retourne le papier utilisé, pour le journal. */
export async function printThermalViaSumatra(params: {
  webContents: WebContents;
  printerName: string;
  contentWidthMm: number;
  contentHeightMm: number;
  copies: number;
}): Promise<string> {
  const { webContents, printerName, contentWidthMm, contentHeightMm, copies } = params;
  const binaryPath = detectPdfEngine().binaryPath;
  if (!binaryPath) {
    throw new Error('SumatraPDF introuvable.');
  }

  const plan = planWindowsThermalPage(
    await getWindowsPaperForms(printerName),
    contentWidthMm,
    contentHeightMm,
  );
  const pdf = await withTimeout(
    webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: false,
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      pageSize: { width: plan.widthMm / MM_PER_INCH, height: plan.heightMm / MM_PER_INCH },
    }),
    20_000,
    'La création du PDF du ticket a dépassé 20 secondes : impression annulée. Réessayez.',
  );

  const tmpPdf = path.join(
    os.tmpdir(),
    `lpm-thermal-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pdf`,
  );
  try {
    await fs.writeFile(tmpPdf, pdf);
    await execFileAsync(
      binaryPath,
      [
        '-silent',
        '-print-to',
        printerName,
        '-print-settings',
        buildWindowsThermalPrintSettings(plan, copies),
        tmpPdf,
      ],
      { timeout: 30_000, windowsHide: true },
    );
  } finally {
    await fs.unlink(tmpPdf).catch(() => undefined);
  }

  const size = `${Math.round(plan.widthMm)}x${Math.round(plan.heightMm)}mm`;
  return plan.form ? `${plan.form.name} (${size}, kind ${plan.form.kind})` : `sur mesure ${size}`;
}

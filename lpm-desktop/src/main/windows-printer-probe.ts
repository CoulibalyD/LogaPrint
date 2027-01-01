import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LookupRefresh, SlowLookup } from './slow-lookup';

const execFileAsync = promisify(execFile);

export interface WindowsPrinterProbeInfo {
  name: string;
  driverName?: string;
  portName?: string;
  workOffline?: boolean;
  printerStatus?: number;
  paperWidthMm?: number;
  paperHeightMm?: number;
}

// Relue en arrière-plan au bout de 30 min, dès que la liste d'imprimantes OS change
// (branchement / débranchement USB) ou sur demande explicite `forceRefresh: true`.
const CACHE_TTL_MS = 30 * 60 * 1000;

export interface WindowsProbeSnapshot {
  /** Caractéristiques lues par PowerShell, par nom d'imprimante en minuscules */
  printers: ReadonlyMap<string, WindowsPrinterProbeInfo>;
  /** Noms (en minuscules) que listait Electron au moment de la lecture */
  listedNames: ReadonlySet<string>;
}

let currentPrinterNames: readonly string[] = [];

/**
 * Script PowerShell exécuté sans droits administrateur sur Windows 10/11.
 * Utilise WMI/CIM (Win32_Printer) + .NET System.Drawing.Printing.PrinterSettings
 * pour lire le pilote, le port, le statut hors-ligne et la taille papier réelle en mm.
 */
export const WINDOWS_PROBE_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
$wmiPrinters = Get-CimInstance -ClassName Win32_Printer
if (-not $wmiPrinters) {
  $wmiPrinters = Get-WmiObject -Class Win32_Printer
}
$results = @()
foreach ($p in $wmiPrinters) {
  $wMm = $null
  $hMm = $null
  try {
    $ps = New-Object System.Drawing.Printing.PrinterSettings
    $ps.PrinterName = $p.Name
    if ($ps.IsValid) {
      $paper = $ps.DefaultPageSettings.PaperSize
      if ($paper -and $paper.Width -gt 0) {
        $wMm = [math]::Round($paper.Width * 0.254, 1)
        $hMm = [math]::Round($paper.Height * 0.254, 1)
      }
    }
  } catch {}
  $results += [PSCustomObject]@{
    name = [string]$p.Name
    driverName = [string]$p.DriverName
    portName = [string]$p.PortName
    workOffline = [bool]$p.WorkOffline
    printerStatus = [int]$p.PrinterStatus
    paperWidthMm = $wMm
    paperHeightMm = $hMm
  }
}
$results | ConvertTo-Json -Compress -Depth 3
`.trim();

const normalizeName = (name: string): string => name.trim().toLowerCase();

const probeLookup = new SlowLookup<WindowsProbeSnapshot>(
  async (timeoutMs) => {
    const names = currentPrinterNames;
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        WINDOWS_PROBE_SCRIPT,
      ],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
    );
    const printers = parseWindowsProbeJson(stdout);
    if (printers.size === 0 && names.length > 0) {
      throw new Error('Windows n’a décrit aucune imprimante.');
    }
    return { printers, listedNames: new Set(names.map(normalizeName)) };
  },
  { ttlMs: CACHE_TTL_MS },
);

/**
 * Le ticket n'attend la relecture que pour une imprimante encore jamais vue : sans ses
 * caractéristiques, le choix automatique pourrait se tromper d'imprimante.
 */
export function chooseProbeRefresh(
  known: WindowsProbeSnapshot | undefined,
  printerNames: readonly string[] | undefined,
): LookupRefresh | undefined {
  if (!known || !printerNames) return undefined;
  const current = new Set(printerNames.map(normalizeName));
  const added = [...current].filter((name) => !known.listedNames.has(name));
  if (added.some((name) => !known.printers.has(name))) return 'wait';
  return added.length > 0 || current.size !== known.listedNames.size ? 'background' : undefined;
}

/**
 * Sonde les caractéristiques physiques des imprimantes Windows.
 * Retourne une Map indexée par nom d'imprimante en minuscules.
 * Sur macOS/Linux ou en cas d'erreur, retourne silencieusement une Map vide.
 */
export async function probeWindowsPrinters(options?: {
  forceRefresh?: boolean;
  printerNames?: readonly string[];
}): Promise<ReadonlyMap<string, WindowsPrinterProbeInfo>> {
  if (process.platform !== 'win32') {
    return new Map();
  }
  if (options?.printerNames) currentPrinterNames = options.printerNames;
  const snapshot = await probeLookup.get(
    options?.forceRefresh
      ? 'force'
      : chooseProbeRefresh(probeLookup.peek(), options?.printerNames),
  );
  return snapshot?.printers ?? new Map();
}

export function clearWindowsProbeCache(): void {
  probeLookup.clear();
}

export function parseWindowsProbeJson(stdout: string): Map<string, WindowsPrinterProbeInfo> {
  const map = new Map<string, WindowsPrinterProbeInfo>();
  const trimmed = stdout.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return map;

  try {
    const parsed = JSON.parse(trimmed);
    const items: unknown[] = Array.isArray(parsed) ? parsed : [parsed];

    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const name = typeof obj.name === 'string' ? obj.name.trim() : '';
      if (!name) continue;

      const info: WindowsPrinterProbeInfo = {
        name,
        driverName: typeof obj.driverName === 'string' && obj.driverName ? obj.driverName : undefined,
        portName: typeof obj.portName === 'string' && obj.portName ? obj.portName : undefined,
        workOffline: typeof obj.workOffline === 'boolean' ? obj.workOffline : undefined,
        printerStatus: typeof obj.printerStatus === 'number' ? obj.printerStatus : undefined,
        paperWidthMm:
          typeof obj.paperWidthMm === 'number' && Number.isFinite(obj.paperWidthMm) && obj.paperWidthMm > 0
            ? obj.paperWidthMm
            : undefined,
        paperHeightMm:
          typeof obj.paperHeightMm === 'number' && Number.isFinite(obj.paperHeightMm) && obj.paperHeightMm >= 0
            ? obj.paperHeightMm
            : undefined,
      };
      map.set(name.toLowerCase(), info);
    }
  } catch {
    // JSON malformé : on retourne ce qu'on a
  }

  return map;
}

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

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

const CACHE_TTL_MS = 15_000;

let cachedMap: Map<string, WindowsPrinterProbeInfo> | null = null;
let cacheTimestamp = 0;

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

/**
 * Sonde les caractéristiques physiques des imprimantes Windows.
 * Retourne une Map indexée par nom d'imprimante en minuscules.
 * Sur macOS/Linux ou en cas d'erreur, retourne silencieusement une Map vide.
 */
export async function probeWindowsPrinters(options?: {
  forceRefresh?: boolean;
  timeoutMs?: number;
}): Promise<Map<string, WindowsPrinterProbeInfo>> {
  if (process.platform !== 'win32') {
    return new Map();
  }

  const now = Date.now();
  if (!options?.forceRefresh && cachedMap && now - cacheTimestamp < CACHE_TTL_MS) {
    return cachedMap;
  }

  try {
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
      {
        timeout: options?.timeoutMs ?? 9000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
    );

    const parsed = parseWindowsProbeJson(stdout);
    cachedMap = parsed;
    cacheTimestamp = Date.now();
    return parsed;
  } catch {
    return cachedMap ?? new Map();
  }
}

export function clearWindowsProbeCache(): void {
  cachedMap = null;
  cacheTimestamp = 0;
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

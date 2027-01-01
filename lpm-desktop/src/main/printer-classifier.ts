import {
  ALL_PRINT_FORMATS,
  DetectedPrinter,
  FormatResolution,
  PaperSizeMm,
  PrinterCategory,
  PrinterOverrides,
  PrintFormat,
} from '../shared/types';
import { WindowsPrinterProbeInfo } from './windows-printer-probe';

export interface RawElectronPrinter {
  name: string;
  displayName?: string;
  description?: string;
  status?: number;
  isDefault?: boolean;
  options?: object;
}

const VIRTUAL_PRINTER_PATTERNS: RegExp[] = [
  /microsoft\s+print\s+to\s+pdf/i,
  /microsoft\s+xps/i,
  /\bonenote\b/i,
  /send\s+to\s+onenote/i,
  /\bfax\b/i,
  /adobe\s+pdf/i,
  /foxit.*pdf/i,
  /cutepdf/i,
  /pdfcreator/i,
  /pdf24/i,
  /bullzip/i,
  /novapdf/i,
  /dopdf/i,
  /nitro\s+pdf/i,
  /primopdf/i,
  /anydesk\s+printer/i,
  /teamviewer\s+printer/i,
  /webex\s+document/i,
  /\bsnagit\b/i,
  /save\s+as\s+pdf/i,
];

/**
 * Motifs d'étiqueteuses (50x30 mm, codes-barres, rouleaux adhésifs).
 * Évalués avec soin pour ne pas confondre une étiqueteuse thermique (ex: Zebra ZD220,
 * Xprinter XP-365B) avec une imprimante tickets de caisse 80 mm.
 */
const LABEL_PRINTER_PATTERNS: RegExp[] = [
  /\bzebra\b/i,
  /\bzdesigner\b/i,
  /\bzd[246]\d{2}/i,
  /\bgk420\b/i,
  /\bgx420\b/i,
  /\btlp\s*28\d{2}/i,
  /\btsc\b/i,
  /\bttp[-_\s]?\d{3}/i,
  /\bte[23]\d{2}/i,
  /\bgodex\b/i,
  /brother\s+ql/i,
  /\bql[-_\s]?\d{3,4}/i,
  /\bdymo\b/i,
  /labelwriter/i,
  /\bniimbot\b/i,
  /\bphomemo\b/i,
  /\bmunbyn\b/i,
  /\brollo\b/i,
  /\bargox\b/i,
  /\bsato\b/i,
  /\bintermec\b/i,
  /honeywell\s+pc/i,
  /citizen\s+cl-/i,
  // Modèles Xprinter dédiés étiquettes (très fréquents en officine)
  /\bxp[-_\s]?(?:23\d|24\d|36\d|37\d|42\d|46\d|47\d|d36|dt)/i,
  /gprinter.*(?:3120|2120|1124|1324)/i,
  /\b[eé]tiquett/i,
  /\blabel(?:er|writer|\s+printer)?\b/i,
  /\bbarcode\b/i,
  /code[-_\s]?barre/i,
  /\b50\s*[x×]\s*30\b/i,
];

/**
 * Motifs d'imprimantes tickets thermiques (POS 80 mm / 58 mm).
 */
const THERMAL_RECEIPT_PATTERNS: RegExp[] = [
  /epson\s+tm/i,
  /\btm[-_\s]?[tmup]\d{2}/i,
  /\btmt\d{2}/i,
  /star\s+tsp/i,
  /\btsp\s*\d{3}/i,
  /\bbixolon\b/i,
  /\bsrp[-_\s]?\d{3}/i,
  /\bxprinter\b/i,
  /\bxp[-_\s]?(?:80|58|q\d|n\d|c\d|s\d|k\d|v\d)/i,
  /\brongta\b/i,
  /\brp\s*(?:80|58|326|327|330|850)/i,
  /\bpos[-_\s]?(?:80|58)\b/i,
  /pos\s+printer/i,
  /\breceipt\b/i,
  /\bticket\b/i,
  /\bcaisse\b/i,
  /\bthermique\b/i,
  /\bthermal\b/i,
  /\bsunmi\b/i,
  /\bsam4s\b/i,
  /\bmetapace\b/i,
  /citizen\s+ct-/i,
  /\bsewoo\b/i,
  /custom\s+(?:vkp|k3|q3|tg)/i,
  /\bzywell\b/i,
  /\bgprinter\b/i,
  /\bgp[-_\s]?(?:80|58|c80)/i,
  /\bhprt\b/i,
  /\btp80\b/i,
  /\bsprt\b/i,
  /\bposiflex\b/i,
  /\baura\s*pp/i,
  /\b80\s*mm\b/i,
  /\b58\s*mm\b/i,
];

/**
 * Motifs d'imprimantes bureautiques A4 (laser / jet d'encre / multifonction).
 */
const A4_PRINTER_PATTERNS: RegExp[] = [
  /laserjet/i,
  /officejet/i,
  /deskjet/i,
  /\benvy\b/i,
  /hp\s+(?:color|smart\s+tank|neverstop|pagewide|tank)/i,
  /brother\s+(?:hl|mfc|dcp)/i,
  /canon\s+(?:i-?sensys|pixma|mf|lbp|maxify|imageclass|imagerunner)/i,
  /epson\s+(?:ecotank|workforce|wf-|xp-|et-|l[3456]\d{2,3})/i,
  /\bkyocera\b/i,
  /\becosys\b/i,
  /\bricoh\b/i,
  /\bxerox\b/i,
  /\blexmark\b/i,
  /\bkonica\b/i,
  /\bminolta\b/i,
  /\bsharp\b/i,
  /samsung\s+(?:m2|m3|xpress|proxpress|sl-)/i,
  /\bpantum\b/i,
  /\ba4\b/i,
  /\bbureau\b/i,
  /\blaser\b/i,
  /\binkjet\b/i,
  /multifonction/i,
];

export function isVirtualPrinter(text: string): boolean {
  return VIRTUAL_PRINTER_PATTERNS.some((rx) => rx.test(text));
}

/**
 * Tente d'extraire une taille papier (mm) depuis les options CUPS / Electron
 * lorsque la sonde Windows n'est pas disponible (ex: dev macOS / Linux).
 */
function parsePaperSizeFromElectronOptions(options?: object): PaperSizeMm | undefined {
  if (!options) return undefined;
  const record = options as Record<string, unknown>;
  const media =
    (typeof record.media === 'string' && record.media) ||
    (typeof record['media-default'] === 'string' && record['media-default']) ||
    '';
  if (!media) return undefined;

  // Format CUPS courant : "oe_..._50x30mm", "om_80x297mm", "iso_a4_210x297mm", "Custom.80x200mm"
  const mmMatch = media.match(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*mm/i);
  if (mmMatch) {
    return {
      widthMm: Number(mmMatch[1]),
      heightMm: Number(mmMatch[2]),
      source: 'electron_options',
    };
  }

  if (/\ba4\b/i.test(media)) {
    return { widthMm: 210, heightMm: 297, source: 'electron_options' };
  }

  if (/\bletter\b/i.test(media)) {
    return { widthMm: 215.9, heightMm: 279.4, source: 'electron_options' };
  }

  return undefined;
}

/**
 * Détermine si le statut OS signale une imprimante hors-ligne / en erreur.
 * Windows Win32_Printer.PrinterStatus :
 *   3 = Idle (prête), 4 = Printing, 5 = Warmup, 7 = Offline, 1 = Other/Error
 * Electron status : 0 = normal sur la plupart des plateformes Windows.
 */
function computeOfflineStatus(raw: RawElectronPrinter, probe?: WindowsPrinterProbeInfo): boolean {
  if (probe?.workOffline === true) {
    return true;
  }
  if (probe?.printerStatus === 7) {
    return true;
  }
  // Sur certains pilotes Windows via Electron, 0x00000080 (128) = PRINTER_STATUS_OFFLINE
  if (typeof raw.status === 'number' && (raw.status & 0x80) !== 0) {
    return true;
  }
  return false;
}

export function classifyPrinter(
  raw: RawElectronPrinter,
  probe?: WindowsPrinterProbeInfo,
): DetectedPrinter {
  const displayName = raw.displayName?.trim() || raw.name;
  const description = raw.description?.trim() || '';
  const driverName = probe?.driverName;
  const portName = probe?.portName;

  const combinedText = [raw.name, displayName, description, driverName].filter(Boolean).join(' | ');
  const virtual = isVirtualPrinter(combinedText);

  let paperSizeMm: PaperSizeMm | undefined;
  if (probe?.paperWidthMm && probe.paperWidthMm > 0) {
    paperSizeMm = {
      widthMm: probe.paperWidthMm,
      heightMm: probe.paperHeightMm ?? 0,
      source: 'windows_probe',
    };
  } else {
    paperSizeMm = parsePaperSizeFromElectronOptions(raw.options);
  }

  const isOffline = computeOfflineStatus(raw, probe);
  const reasons: string[] = [];

  if (virtual) {
    reasons.push('Imprimante virtuelle (exclue de la sélection automatique)');
    return {
      name: raw.name,
      displayName,
      description,
      driverName,
      portName,
      isDefault: Boolean(raw.isDefault),
      isVirtual: true,
      statusCode: raw.status ?? 0,
      isOffline,
      paperSizeMm,
      detectedCategory: 'UNKNOWN',
      confidence: 0,
      detectionReasons: reasons,
    };
  }

  const scores: Record<PrintFormat, number> = {
    THERMAL_80: 0,
    A4: 0,
    LABEL_ROLL: 0,
  };

  // --- Signal 1 : Dimensions papier réelles du pilote OS ---
  if (paperSizeMm) {
    const { widthMm, heightMm } = paperSizeMm;
    if (widthMm >= 18 && widthMm <= 65 && heightMm >= 10 && heightMm <= 115) {
      scores.LABEL_ROLL += 65;
      reasons.push(`Format papier étiquette détecté (${widthMm}×${heightMm} mm)`);
    } else if (widthMm >= 50 && widthMm <= 92 && (heightMm >= 150 || heightMm === 0)) {
      scores.THERMAL_80 += 65;
      reasons.push(`Format papier thermique détecté (largeur ${widthMm} mm)`);
    } else if (widthMm >= 50 && widthMm <= 65 && heightMm > 115 && heightMm < 150) {
      scores.LABEL_ROLL += 30;
      scores.THERMAL_80 += 25;
      reasons.push(`Format papier étroit ambigu (${widthMm}×${heightMm} mm)`);
    } else if (widthMm >= 190 && widthMm <= 230 && heightMm >= 250 && heightMm <= 330) {
      // Score volontairement inférieur (45) aux marques POS/étiqueteuses (60),
      // car de nombreux pilotes thermiques génériques remontent A4 par défaut.
      scores.A4 += 45;
      reasons.push(`Format papier A4/Letter détecté (${widthMm}×${heightMm} mm)`);
    }
  }

  // --- Signal 2 : Heuristiques marques / modèles / pilotes ---
  const labelMatches = LABEL_PRINTER_PATTERNS.filter((rx) => rx.test(combinedText));
  const thermalMatches = THERMAL_RECEIPT_PATTERNS.filter((rx) => rx.test(combinedText));
  const a4Matches = A4_PRINTER_PATTERNS.filter((rx) => rx.test(combinedText));

  if (labelMatches.length > 0) {
    const bonus = Math.min(75, 60 + (labelMatches.length - 1) * 8);
    scores.LABEL_ROLL += bonus;
    reasons.push(`Nom/pilote identifié comme étiqueteuse (${labelMatches.length} motif(s))`);
  }

  if (thermalMatches.length > 0) {
    // Si l'imprimante est déjà clairement identifiée comme étiqueteuse
    // (ex: "Zebra Thermal Label" ou "Xprinter XP-365B"), on évite qu'un mot générique
    // comme "Thermal" ou "Xprinter" ne la classe en ticket 80 mm.
    if (labelMatches.length > 0) {
      scores.THERMAL_80 += 15;
      reasons.push('Mot-clé thermique présent mais priorité étiqueteuse');
    } else {
      const bonus = Math.min(75, 60 + (thermalMatches.length - 1) * 8);
      scores.THERMAL_80 += bonus;
      reasons.push(`Nom/pilote identifié comme ticket thermique (${thermalMatches.length} motif(s))`);
    }
  }

  if (a4Matches.length > 0) {
    const bonus = Math.min(70, 55 + (a4Matches.length - 1) * 8);
    scores.A4 += bonus;
    reasons.push(`Nom/pilote identifié comme imprimante A4 (${a4Matches.length} motif(s))`);
  }

  // --- Choix de la catégorie gagnante ---
  const ranked = (ALL_PRINT_FORMATS.map((fmt) => ({ fmt, score: scores[fmt] }))).sort(
    (a, b) => b.score - a.score,
  );

  const best = ranked[0];
  let detectedCategory: PrinterCategory = 'UNKNOWN';
  let confidence = 0;

  if (best.score >= 35) {
    detectedCategory = best.fmt;
    confidence = Math.min(100, best.score);
  } else {
    reasons.push('Aucun motif matériel décisif (classée par défaut en inconnue)');
  }

  return {
    name: raw.name,
    displayName,
    description,
    driverName,
    portName,
    isDefault: Boolean(raw.isDefault),
    isVirtual: false,
    statusCode: raw.status ?? 0,
    isOffline,
    paperSizeMm,
    detectedCategory,
    confidence,
    detectionReasons: reasons,
  };
}

function compareCandidates(a: DetectedPrinter, b: DetectedPrinter): number {
  // 1. Imprimante en ligne avant imprimante hors-ligne
  if (a.isOffline !== b.isOffline) {
    return a.isOffline ? 1 : -1;
  }
  // 2. Score de confiance le plus élevé
  if (a.confidence !== b.confidence) {
    return b.confidence - a.confidence;
  }
  // 3. Imprimante par défaut OS en tie-breaker
  if (a.isDefault !== b.isDefault) {
    return a.isDefault ? -1 : 1;
  }
  // 4. Ordre alphabétique stable
  return a.name.localeCompare(b.name);
}

/**
 * Résout l'imprimante effective pour chacun des 3 formats physiques :
 *  1. Priorité à la surcharge manuelle enregistrée sur le poste physique
 *  2. Sinon auto-détection parmi les imprimantes physiques (non virtuelles)
 *  3. Pour A4 uniquement : repli sur l'imprimante physique par défaut si non classée thermique/étiqueteuse
 *  4. Pour THERMAL_80 et LABEL_ROLL : jamais de bascule silencieuse accidentelle vers une A4
 */
export function resolveWorkstationPrinters(
  rawPrinters: RawElectronPrinter[],
  overrides: PrinterOverrides,
  windowsProbeMap?: ReadonlyMap<string, WindowsPrinterProbeInfo>,
): {
  printers: DetectedPrinter[];
  resolved: Record<PrintFormat, FormatResolution>;
} {
  const printers = rawPrinters.map((raw) => {
    const probe = windowsProbeMap?.get(raw.name.toLowerCase());
    return classifyPrinter(raw, probe);
  });

  const physicalPrinters = printers.filter((p) => !p.isVirtual);
  const byName = new Map(printers.map((p) => [p.name, p]));

  const resolved = {} as Record<PrintFormat, FormatResolution>;

  for (const format of ALL_PRINT_FORMATS) {
    const manualName = overrides[format];
    let warning: string | undefined;

    if (manualName) {
      const manualPrinter = byName.get(manualName);
      if (manualPrinter) {
        if (manualPrinter.isOffline) {
          warning = `L'imprimante configurée « ${manualPrinter.displayName} » semble hors-ligne.`;
        }
        resolved[format] = {
          format,
          printerName: manualPrinter.name,
          printer: manualPrinter,
          source: 'manual',
          warning,
        };
        continue;
      } else {
        warning = `L'imprimante configurée manuellement « ${manualName} » est introuvable (débranchée ?). Bascule en détection automatique.`;
      }
    }

    // Auto-détection par catégorie exacte
    const matching = physicalPrinters
      .filter((p) => p.detectedCategory === format)
      .sort(compareCandidates);

    if (matching.length > 0) {
      const chosen = matching[0];
      if (!warning && chosen.isOffline) {
        warning = `L'imprimante détectée « ${chosen.displayName} » semble hors-ligne.`;
      }
      resolved[format] = {
        format,
        printerName: chosen.name,
        printer: chosen,
        source: 'auto',
        warning,
      };
      continue;
    }

    // Fallback prudent uniquement pour A4 : imprimante physique UNKNOWN (par défaut d'abord)
    if (format === 'A4') {
      const unknownPhysical = physicalPrinters
        .filter((p) => p.detectedCategory === 'UNKNOWN')
        .sort(compareCandidates);
      if (unknownPhysical.length > 0) {
        const chosen = unknownPhysical[0];
        resolved[format] = {
          format,
          printerName: chosen.name,
          printer: chosen,
          source: 'default_fallback',
          warning,
        };
        continue;
      }
    }

    resolved[format] = {
      format,
      printerName: null,
      printer: null,
      source: 'none',
      warning,
    };
  }

  return { printers, resolved };
}

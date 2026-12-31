import fs from 'node:fs';
import path from 'node:path';
import { PrinterOverrides, PrintFormat } from '../shared/types';

export interface WorkstationConfigData {
  serverUrl: string;
  appTitle: string;
  overrides: PrinterOverrides;
  updatedAt: string;
}

const DEFAULT_CONFIG: WorkstationConfigData = {
  serverUrl: '',
  appTitle: 'LogaPrint',
  overrides: {},
  updatedAt: new Date(0).toISOString(),
};

/**
 * Normalise et valide une URL de serveur LPM sur le LAN (HTTP ou HTTPS).
 * Exemples valides :
 *  - "192.168.1.50:3000"        -> "http://192.168.1.50:3000"
 *  - "http://192.168.1.50:3000/" -> "http://192.168.1.50:3000"
 *  - "https://lpm.officine.local" -> "https://lpm.officine.local"
 */
export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("L'adresse du serveur Loga Pharma est vide.");
  }

  // N'ajoute http:// que si aucun schéma (ex: ftp://, file://, javascript:) n'est déjà présent,
  // tout en acceptant les raccourcis host:port comme "localhost:3000" ou "serveur-lpm:8080".
  const hasAnyScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:\/|$))/.test(trimmed);
  const withScheme = hasAnyScheme ? trimmed : `http://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Adresse serveur invalide : "${raw}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Seuls les protocoles HTTP et HTTPS sont autorisés.');
  }

  if (!parsed.hostname) {
    throw new Error("Nom d'hôte ou adresse IP manquant.");
  }

  // Conserve le chemin éventuel mais retire les slashs de fin superflus
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export function extractOrigin(urlStr: string): string | null {
  try {
    return new URL(urlStr).origin;
  } catch {
    return null;
  }
}

export interface ConfigStoreOptions {
  /** Dossier de données utilisateur (ex: app.getPath('userData')) */
  storageDir: string;
  /** Optionnel : chemin vers un fichier default-config.json pré-déployé */
  seedConfigPath?: string;
  /** Optionnel : URL fournie par argument CLI (--server-url=...) ou variable env */
  overrideServerUrl?: string;
}

/**
 * Stocke la configuration locale AU POSTE PHYSIQUE (et non au compte utilisateur LPM).
 * Écriture atomique (fichier temporaire + rename) pour résister aux coupures de courant.
 */
export class WorkstationConfigStore {
  private readonly filePath: string;
  private readonly seedConfigPath?: string;
  private readonly overrideServerUrl?: string;
  private cache: WorkstationConfigData | null = null;

  constructor(options: ConfigStoreOptions) {
    this.filePath = path.join(options.storageDir, 'workstation-config.json');
    this.seedConfigPath = options.seedConfigPath;
    this.overrideServerUrl = options.overrideServerUrl;
  }

  getConfigPath(): string {
    return this.filePath;
  }

  load(): WorkstationConfigData {
    if (this.cache) {
      return this.clone(this.cache);
    }

    let data: WorkstationConfigData = this.clone(DEFAULT_CONFIG);

    // 1. Lecture éventuelle d'un default-config.json pré-déployé à côté de l'installeur
    if (this.seedConfigPath && fs.existsSync(this.seedConfigPath)) {
      try {
        const seedRaw = JSON.parse(fs.readFileSync(this.seedConfigPath, 'utf8'));
        if (typeof seedRaw?.serverUrl === 'string' && seedRaw.serverUrl.trim()) {
          data.serverUrl = normalizeServerUrl(seedRaw.serverUrl);
        }
        if (typeof seedRaw?.appTitle === 'string' && seedRaw.appTitle.trim()) {
          data.appTitle = seedRaw.appTitle.trim().slice(0, 60);
        }
      } catch {
        // Ignore un fichier seed invalide pour ne pas bloquer le démarrage
      }
    }

    // 2. Lecture de la configuration persistée du poste physique
    if (fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (typeof parsed?.serverUrl === 'string' && parsed.serverUrl.trim()) {
          data.serverUrl = normalizeServerUrl(parsed.serverUrl);
        }
        if (typeof parsed?.appTitle === 'string' && parsed.appTitle.trim()) {
          data.appTitle = parsed.appTitle.trim().slice(0, 60);
        }
        if (parsed?.overrides && typeof parsed.overrides === 'object') {
          data.overrides = this.sanitizeOverrides(parsed.overrides);
        }
        if (typeof parsed?.updatedAt === 'string') {
          data.updatedAt = parsed.updatedAt;
        }
      } catch {
        // Fichier corrompu : on repart sur une base saine
      }
    }

    // 3. Priorité CLI / variable d'environnement si explicitement passée
    if (this.overrideServerUrl && this.overrideServerUrl.trim()) {
      try {
        data.serverUrl = normalizeServerUrl(this.overrideServerUrl);
      } catch {
        // Ignore si invalide
      }
    }

    this.cache = data;
    return this.clone(data);
  }

  setServerUrl(rawUrl: string): WorkstationConfigData {
    const normalized = normalizeServerUrl(rawUrl);
    const current = this.load();
    current.serverUrl = normalized;
    current.updatedAt = new Date().toISOString();
    this.save(current);
    return this.clone(current);
  }

  setPrinterOverride(format: PrintFormat, printerName: string | null): WorkstationConfigData {
    const current = this.load();
    if (!printerName || !printerName.trim()) {
      delete current.overrides[format];
    } else {
      current.overrides[format] = printerName.trim();
    }
    current.updatedAt = new Date().toISOString();
    this.save(current);
    return this.clone(current);
  }

  resetPrinterOverrides(): WorkstationConfigData {
    const current = this.load();
    current.overrides = {};
    current.updatedAt = new Date().toISOString();
    this.save(current);
    return this.clone(current);
  }

  private save(data: WorkstationConfigData): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
    this.cache = this.clone(data);
  }

  private sanitizeOverrides(raw: Record<string, unknown>): PrinterOverrides {
    const clean: PrinterOverrides = {};
    const validFormats: PrintFormat[] = ['THERMAL_80', 'A4', 'LABEL_ROLL'];
    for (const fmt of validFormats) {
      const val = raw[fmt];
      if (typeof val === 'string' && val.trim().length > 0) {
        clean[fmt] = val.trim();
      }
    }
    return clean;
  }

  private clone(data: WorkstationConfigData): WorkstationConfigData {
    return {
      serverUrl: data.serverUrl,
      appTitle: data.appTitle,
      overrides: { ...data.overrides },
      updatedAt: data.updatedAt,
    };
  }
}

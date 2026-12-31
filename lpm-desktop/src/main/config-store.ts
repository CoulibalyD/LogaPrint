import fs from 'node:fs';
import path from 'node:path';
import { PrinterOverrides, PrintFormat } from '../shared/types';

export const DEFAULT_LOCAL_AGENT_PORT = 17022;

export interface WorkstationConfigData {
  serverUrl: string;
  appTitle: string;
  localPort: number;
  allowedOrigins: string[];
  allowPrivateLanOrigins: boolean;
  openAtLogin: boolean;
  overrides: PrinterOverrides;
  updatedAt: string;
}

const DEFAULT_CONFIG: WorkstationConfigData = {
  serverUrl: '',
  appTitle: 'LogaPrint',
  localPort: DEFAULT_LOCAL_AGENT_PORT,
  allowedOrigins: [],
  allowPrivateLanOrigins: true,
  openAtLogin: true,
  overrides: {},
  updatedAt: new Date(0).toISOString(),
};

/**
 * Normalise et valide une URL de serveur applicatif sur le LAN (HTTP ou HTTPS).
 */
export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("L'adresse du serveur applicatif est vide.");
  }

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

export function sanitizeAllowedOrigins(origins: unknown): string[] {
  if (!Array.isArray(origins)) return [];
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const item of origins) {
    if (typeof item !== 'string' || !item.trim()) continue;
    try {
      const origin = extractOrigin(normalizeServerUrl(item));
      if (origin && !seen.has(origin)) {
        seen.add(origin);
        clean.push(origin);
      }
    } catch {
      // Ignore les origines invalides
    }
  }
  return clean;
}

export function sanitizePort(rawPort: unknown): number {
  const n = typeof rawPort === 'number' ? rawPort : Number(rawPort);
  if (Number.isInteger(n) && n >= 1024 && n <= 65535) {
    return n;
  }
  return DEFAULT_LOCAL_AGENT_PORT;
}

function isWritableDirectory(dirPath: string): boolean {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    const probeFile = path.join(dirPath, `.write-test-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probeFile, 'ok', 'utf8');
    fs.unlinkSync(probeFile);
    return true;
  } catch {
    return false;
  }
}

/**
 * Résout le dossier de stockage partagé AU NIVEAU DU POSTE PHYSIQUE :
 * - Sous Windows : privilégie `%PROGRAMDATA%\LogaPrint` afin que les réglages imprimantes
 *   soient partagés entre toutes les sessions Windows d'un même PC de comptoir.
 *   Bascule automatiquement sur `userDataDir` (`%APPDATA%`) si `%PROGRAMDATA%` n'est pas inscriptible.
 * - Variable d'env `LOGAPRINT_DATA_DIR` prioritaire pour les tests / déploiements personnalisés.
 * - Migre automatiquement une ancienne config utilisateur si la config machine n'existe pas encore.
 */
export function resolveWorkstationStorageDir(params: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  userDataDir: string;
}): { storageDir: string; scope: 'machine' | 'user' | 'custom' } {
  const platform = params.platform ?? process.platform;
  const env = params.env ?? process.env;

  const customDir = env.LOGAPRINT_DATA_DIR?.trim();
  if (customDir && isWritableDirectory(customDir)) {
    return { storageDir: customDir, scope: 'custom' };
  }

  if (platform === 'win32') {
    const programData = env.PROGRAMDATA?.trim() || env.ALLUSERSPROFILE?.trim();
    if (programData) {
      const machineDir = path.join(programData, 'LogaPrint');
      if (isWritableDirectory(machineDir)) {
        // Migration transparente depuis un ancien stockage par session (%APPDATA%)
        const machineCfg = path.join(machineDir, 'workstation-config.json');
        const legacyUserCfg = path.join(params.userDataDir, 'workstation-config.json');
        if (!fs.existsSync(machineCfg) && fs.existsSync(legacyUserCfg)) {
          try {
            fs.copyFileSync(legacyUserCfg, machineCfg);
          } catch {
            // Ignore si la copie échoue
          }
        }
        return { storageDir: machineDir, scope: 'machine' };
      }
    }
  }

  return { storageDir: params.userDataDir, scope: 'user' };
}

export interface ConfigStoreOptions {
  /** Dossier de stockage persistant (ex: %PROGRAMDATA%\LogaPrint ou userData) */
  storageDir: string;
  /** Optionnel : chemin vers un fichier default-config.json pré-déployé */
  seedConfigPath?: string;
  /** Optionnel : URL fournie par argument CLI (--server-url=...) ou variable env */
  overrideServerUrl?: string;
  /** Optionnel : port fourni par CLI/env */
  overrideLocalPort?: number;
}

/**
 * Stocke la configuration locale AU POSTE PHYSIQUE (partagée entre comptes Windows).
 * Écriture atomique (fichier temporaire + rename) pour résister aux coupures de courant.
 */
export class WorkstationConfigStore {
  private readonly filePath: string;
  private readonly seedConfigPath?: string;
  private readonly overrideServerUrl?: string;
  private readonly overrideLocalPort?: number;
  private cache: WorkstationConfigData | null = null;

  constructor(options: ConfigStoreOptions) {
    this.filePath = path.join(options.storageDir, 'workstation-config.json');
    this.seedConfigPath = options.seedConfigPath;
    this.overrideServerUrl = options.overrideServerUrl;
    this.overrideLocalPort = options.overrideLocalPort;
  }

  getConfigPath(): string {
    return this.filePath;
  }

  load(): WorkstationConfigData {
    if (this.cache) {
      return this.clone(this.cache);
    }

    const data: WorkstationConfigData = this.clone(DEFAULT_CONFIG);

    // 1. Lecture éventuelle d'un default-config.json pré-déployé à côté de l'installeur
    if (this.seedConfigPath && fs.existsSync(this.seedConfigPath)) {
      try {
        const seedRaw = JSON.parse(fs.readFileSync(this.seedConfigPath, 'utf8'));
        this.applyPartialConfig(data, seedRaw);
      } catch {
        // Ignore un fichier seed invalide pour ne pas bloquer le démarrage
      }
    }

    // 2. Lecture de la configuration persistée du poste physique
    if (fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        this.applyPartialConfig(data, parsed);
      } catch {
        // Fichier corrompu : on repart sur une base saine
      }
    }

    // 3. Priorité CLI / variables d'environnement si explicitement passées
    if (this.overrideServerUrl && this.overrideServerUrl.trim()) {
      try {
        data.serverUrl = normalizeServerUrl(this.overrideServerUrl);
      } catch {
        // Ignore si invalide
      }
    }
    if (this.overrideLocalPort !== undefined) {
      data.localPort = sanitizePort(this.overrideLocalPort);
    }

    this.cache = data;
    return this.clone(data);
  }

  setServerUrl(rawUrl: string): WorkstationConfigData {
    const trimmed = rawUrl.trim();
    const current = this.load();
    current.serverUrl = trimmed ? normalizeServerUrl(trimmed) : '';
    current.updatedAt = new Date().toISOString();
    this.save(current);
    return this.clone(current);
  }

  setAgentSettings(partial: {
    allowedOrigins?: string[];
    allowPrivateLanOrigins?: boolean;
    openAtLogin?: boolean;
    localPort?: number;
  }): WorkstationConfigData {
    const current = this.load();
    if (partial.allowedOrigins !== undefined) {
      current.allowedOrigins = sanitizeAllowedOrigins(partial.allowedOrigins);
    }
    if (typeof partial.allowPrivateLanOrigins === 'boolean') {
      current.allowPrivateLanOrigins = partial.allowPrivateLanOrigins;
    }
    if (typeof partial.openAtLogin === 'boolean') {
      current.openAtLogin = partial.openAtLogin;
    }
    if (partial.localPort !== undefined) {
      current.localPort = sanitizePort(partial.localPort);
    }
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

  private applyPartialConfig(target: WorkstationConfigData, raw: Record<string, unknown>): void {
    if (!raw || typeof raw !== 'object') return;

    if (typeof raw.serverUrl === 'string' && raw.serverUrl.trim()) {
      try {
        target.serverUrl = normalizeServerUrl(raw.serverUrl);
      } catch {
        // Ignore URL invalide
      }
    }
    if (typeof raw.appTitle === 'string' && raw.appTitle.trim()) {
      target.appTitle = raw.appTitle.trim().slice(0, 60);
    }
    if (raw.localPort !== undefined) {
      target.localPort = sanitizePort(raw.localPort);
    }
    if (Array.isArray(raw.allowedOrigins)) {
      target.allowedOrigins = sanitizeAllowedOrigins(raw.allowedOrigins);
    }
    if (typeof raw.allowPrivateLanOrigins === 'boolean') {
      target.allowPrivateLanOrigins = raw.allowPrivateLanOrigins;
    }
    if (typeof raw.openAtLogin === 'boolean') {
      target.openAtLogin = raw.openAtLogin;
    }
    if (raw.overrides && typeof raw.overrides === 'object') {
      target.overrides = this.sanitizeOverrides(raw.overrides as Record<string, unknown>);
    }
    if (typeof raw.updatedAt === 'string') {
      target.updatedAt = raw.updatedAt;
    }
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
      localPort: data.localPort,
      allowedOrigins: [...data.allowedOrigins],
      allowPrivateLanOrigins: data.allowPrivateLanOrigins,
      openAtLogin: data.openAtLogin,
      overrides: { ...data.overrides },
      updatedAt: data.updatedAt,
    };
  }
}

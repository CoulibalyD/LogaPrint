import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

const MAX_LOG_SIZE_BYTES = 2 * 1024 * 1024; // 2 Mo avant rotation

/**
 * Journal persistant léger avec rotation automatique (`logaprint.log` -> `logaprint.1.log`).
 * Permet au support terrain de diagnostiquer les impressions en officine/bureau.
 */
export class AppLogger {
  private readonly logDir: string;
  private readonly logFile: string;
  private readonly rotatedFile: string;
  private readonly maxBytes: number;

  constructor(storageDir: string, maxBytes = MAX_LOG_SIZE_BYTES) {
    this.logDir = path.join(storageDir, 'logs');
    this.logFile = path.join(this.logDir, 'logaprint.log');
    this.rotatedFile = path.join(this.logDir, 'logaprint.1.log');
    this.maxBytes = Math.max(4096, maxBytes);
  }

  getLogDir(): string {
    return this.logDir;
  }

  getLogFilePath(): string {
    return this.logFile;
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.write('INFO', message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.write('WARN', message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.write('ERROR', message, meta);
  }

  private write(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      this.rotateIfNeeded();

      const timestamp = new Date().toISOString();
      const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : '';
      const line = `[${timestamp}] [${level}] ${message}${suffix}\n`;
      fs.appendFileSync(this.logFile, line, 'utf8');
    } catch {
      // Ne jamais faire planter l'impression si le disque est plein ou en lecture seule
    }
  }

  private rotateIfNeeded(): void {
    try {
      if (!fs.existsSync(this.logFile)) return;
      const stat = fs.statSync(this.logFile);
      if (stat.size < this.maxBytes) return;
      if (fs.existsSync(this.rotatedFile)) {
        fs.unlinkSync(this.rotatedFile);
      }
      fs.renameSync(this.logFile, this.rotatedFile);
    } catch {
      // Ignore les erreurs transitoires de rotation
    }
  }
}

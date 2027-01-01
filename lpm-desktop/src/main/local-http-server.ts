import http from 'node:http';
import os from 'node:os';
import {
  ALL_PRINT_FORMATS,
  PrintFormat,
  PrintHtmlRequest,
  PrintPdfRequest,
  PrintResult,
  WorkstationPrinterState,
} from '../shared/types';
import { extractOrigin, WorkstationConfigData } from './config-store';
import { AppLogger } from './logger';
import type { WakeStatus } from './print-waker';

const MAX_JSON_BODY_BYTES = 75 * 1024 * 1024; // ~50 Mo PDF base64 + JSON envelope

/**
 * Vérifie si un nom d'hôte correspond au poste local ou à un réseau LAN privé (RFC1918 / .local).
 * Bloque strictement tous les domaines publics Internet.
 */
export function isPrivateLanHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;

  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    return true;
  }

  // Noms courts intranet (ex: serveur-lpm, pharmacie-srv) ou mDNS (.local / .lan / .internal)
  if (!host.includes('.') || /\.(?:local|lan|internal|home\.arpa)$/i.test(host)) {
    return true;
  }

  // IPv4 RFC1918 + link-local 169.254.0.0/16
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;

    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }

  return false;
}

/**
 * Valide l'en-tête `Origin` d'une requête navigateur (Chrome / Edge) vers l'agent local
 * `127.0.0.1:<port>`.
 *
 * Règles de sécurité :
 * 1. Toute origine explicitement listée dans `config.allowedOrigins` ou égale à l'origine de
 *    `config.serverUrl` est autorisée.
 * 2. Si `config.allowPrivateLanOrigins === true`, les origines HTTP/HTTPS sur localhost ou
 *    réseau privé RFC1918 (`.local`, `192.168.x.x`, `10.x.x.x`, `172.16-31.x.x`) sont autorisées.
 * 3. Toute autre origine (ex. site web public `https://evil.com`, `file://`, `null`) est rejetée.
 */
export function isOriginAllowedForLocalAgent(
  originHeader: string | undefined,
  config: Pick<WorkstationConfigData, 'serverUrl' | 'allowedOrigins' | 'allowPrivateLanOrigins'>,
): boolean {
  if (!originHeader || !originHeader.trim()) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(originHeader.trim());
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const normalizedOrigin = parsed.origin;

  if (config.serverUrl) {
    const configuredOrigin = extractOrigin(config.serverUrl);
    if (configuredOrigin && configuredOrigin === normalizedOrigin) {
      return true;
    }
  }

  if (config.allowedOrigins.includes(normalizedOrigin)) {
    return true;
  }

  if (config.allowPrivateLanOrigins && isPrivateLanHostname(parsed.hostname)) {
    return true;
  }

  return false;
}

export interface LocalPrintHttpServerDeps {
  getConfig: () => WorkstationConfigData;
  getAppVersion: () => string;
  getState: (forceRefresh: boolean) => Promise<WorkstationPrinterState>;
  setOverride: (format: PrintFormat, printerName: string | null) => Promise<WorkstationPrinterState>;
  resetOverrides: () => Promise<WorkstationPrinterState>;
  printHtml: (request: PrintHtmlRequest) => Promise<PrintResult>;
  printPdf: (request: PrintPdfRequest) => Promise<PrintResult>;
  printTestPage: (format: PrintFormat, printerNameOverride?: string) => Promise<PrintResult>;
  /** Lance le réveil en arrière-plan et répond aussitôt. N'imprime rien. */
  prepareReceiptPrint: () => WakeStatus;
  openSetup: () => void;
  logger?: Pick<AppLogger, 'info' | 'warn' | 'error'>;
}

function isValidFormat(format: unknown): format is PrintFormat {
  return typeof format === 'string' && (ALL_PRINT_FORMATS as readonly string[]).includes(format);
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_JSON_BODY_BYTES) {
        req.destroy();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('INVALID_JSON'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

/**
 * Serveur HTTP local d'arrière-plan lié STRICTEMENT sur `127.0.0.1:<port>`.
 * Permet à Chrome / Edge sur le poste Windows d'imprimer silencieusement en arrière-plan
 * depuis n'importe quelle app web LAN (Loga Pharma `:3022`, Swap Sacko `:4200`, etc.)
 * avec gestion complète de CORS + Chrome/Edge Private Network Access (PNA).
 */
export class LocalPrintHttpServer {
  private server: http.Server | null = null;
  private listeningPort: number | null = null;

  constructor(private readonly deps: LocalPrintHttpServerDeps) {}

  getPort(): number | null {
    return this.listeningPort;
  }

  isRunning(): boolean {
    return this.server !== null && this.listeningPort !== null;
  }

  async start(port: number): Promise<number> {
    if (this.server) {
      await this.stop();
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    this.server = server;
    this.listeningPort =
      address && typeof address === 'object' ? address.port : port;

    this.deps.logger?.info('Agent HTTP local LogaPrint démarré', {
      url: `http://127.0.0.1:${this.listeningPort}`,
    });

    return this.listeningPort;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.listeningPort = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private applyCorsHeaders(res: http.ServerResponse, origin: string): void {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-LogaPrint-Client');
    // Indispensable pour Chrome / Edge Private Network Access (HTTP LAN -> 127.0.0.1)
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Vary', 'Origin, Access-Control-Request-Private-Network');
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname.replace(/\/+$/, '') || '/';
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const cfg = this.deps.getConfig();

    // 1. Validation stricte d'Origin (requête navigateur cross-origin)
    if (originHeader !== undefined) {
      if (!isOriginAllowedForLocalAgent(originHeader, cfg)) {
        this.deps.logger?.warn('Origine rejetée par agent HTTP local', {
          origin: originHeader,
          method,
          pathname,
        });
        sendJson(res, 403, {
          success: false,
          errorCode: 'UNAUTHORIZED_ORIGIN',
          errorMessage: `Origine non autorisée par LogaPrint : ${originHeader}`,
        });
        return;
      }
      this.applyCorsHeaders(res, originHeader);
    }

    // 2. Réponse preflight CORS + Private Network Access (OPTIONS)
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // 3. Protection CSRF : sur les mutations, exige `Content-Type: application/json`
    // (déclenche systématiquement un preflight CORS dans les navigateurs)
    if ((method === 'POST' || method === 'PUT') && pathname !== '/api/v1/setup/open') {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (!contentType.includes('application/json')) {
        sendJson(res, 415, {
          success: false,
          errorCode: 'INVALID_PAYLOAD',
          errorMessage: 'Content-Type application/json requis.',
        });
        return;
      }
    }

    try {
      // --- GET /health ---
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          name: 'LogaPrint',
          version: this.deps.getAppVersion(),
          workstationName: os.hostname(),
          port: this.listeningPort,
        });
        return;
      }

      // --- GET /api/v1/state ---
      if (method === 'GET' && pathname === '/api/v1/state') {
        const forceRefresh =
          urlObj.searchParams.get('forceRefresh') === '1' ||
          urlObj.searchParams.get('forceRefresh') === 'true';
        const state = await this.deps.getState(forceRefresh);
        sendJson(res, 200, state);
        return;
      }

      // --- PUT /api/v1/overrides ---
      if (method === 'PUT' && pathname === '/api/v1/overrides') {
        const body = await readJsonBody(req);
        if (!isValidFormat(body.format)) {
          sendJson(res, 400, {
            success: false,
            errorCode: 'INVALID_PAYLOAD',
            errorMessage: 'Format invalide.',
          });
          return;
        }
        const printerName = typeof body.printerName === 'string' ? body.printerName : null;
        const nextState = await this.deps.setOverride(body.format, printerName);
        sendJson(res, 200, nextState);
        return;
      }

      // --- DELETE /api/v1/overrides ---
      if (method === 'DELETE' && pathname === '/api/v1/overrides') {
        const nextState = await this.deps.resetOverrides();
        sendJson(res, 200, nextState);
        return;
      }

      // --- POST /api/v1/print/html ---
      if (method === 'POST' && pathname === '/api/v1/print/html') {
        const body = await readJsonBody(req);
        if (!isValidFormat(body.format)) {
          sendJson(res, 400, {
            success: false,
            format: 'A4',
            errorCode: 'INVALID_PAYLOAD',
            errorMessage: 'Format HTML invalide.',
          });
          return;
        }
        const request: PrintHtmlRequest = {
          format: body.format,
          html: typeof body.html === 'string' ? body.html : '',
          htmlPages: Array.isArray(body.htmlPages)
            ? body.htmlPages.filter((p): p is string => typeof p === 'string')
            : undefined,
          options:
            body.options && typeof body.options === 'object'
              ? (body.options as PrintHtmlRequest['options'])
              : undefined,
        };
        const result = await this.deps.printHtml(request);
        sendJson(res, result.success ? 200 : 422, result);
        return;
      }

      // --- POST /api/v1/print/pdf ---
      if (method === 'POST' && pathname === '/api/v1/print/pdf') {
        const body = await readJsonBody(req);
        if (!isValidFormat(body.format)) {
          sendJson(res, 400, {
            success: false,
            format: 'A4',
            errorCode: 'INVALID_PAYLOAD',
            errorMessage: 'Format PDF invalide.',
          });
          return;
        }
        const request: PrintPdfRequest = {
          format: body.format,
          pdfBase64: typeof body.pdfBase64 === 'string' ? body.pdfBase64 : '',
          options:
            body.options && typeof body.options === 'object'
              ? (body.options as PrintPdfRequest['options'])
              : undefined,
        };
        const result = await this.deps.printPdf(request);
        sendJson(res, result.success ? 200 : 422, result);
        return;
      }

      // --- POST /api/v1/print/test ---
      if (method === 'POST' && pathname === '/api/v1/print/test') {
        const body = await readJsonBody(req);
        if (!isValidFormat(body.format)) {
          sendJson(res, 400, {
            success: false,
            format: 'A4',
            errorCode: 'INVALID_PAYLOAD',
            errorMessage: 'Format de test invalide.',
          });
          return;
        }
        const override =
          typeof body.printerNameOverride === 'string' ? body.printerNameOverride : undefined;
        const result = await this.deps.printTestPage(body.format, override);
        sendJson(res, result.success ? 200 : 422, result);
        return;
      }

      // --- POST /api/v1/print/prepare ---
      if (method === 'POST' && pathname === '/api/v1/print/prepare') {
        await readJsonBody(req);
        sendJson(res, 202, { ok: true, status: this.deps.prepareReceiptPrint() });
        return;
      }

      // --- POST /api/v1/setup/open ---
      if (method === 'POST' && pathname === '/api/v1/setup/open') {
        this.deps.openSetup();
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, {
        success: false,
        errorCode: 'INVALID_PAYLOAD',
        errorMessage: `Route introuvable : ${method} ${pathname}`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, {
          success: false,
          errorCode: 'INVALID_PAYLOAD',
          errorMessage: 'Le document envoyé dépasse la taille maximale autorisée.',
        });
        return;
      }
      if (msg === 'INVALID_JSON') {
        sendJson(res, 400, {
          success: false,
          errorCode: 'INVALID_PAYLOAD',
          errorMessage: 'Corps JSON invalide.',
        });
        return;
      }
      this.deps.logger?.error('Erreur interne agent HTTP local', { pathname, error: msg });
      sendJson(res, 500, {
        success: false,
        errorCode: 'PRINT_FAILED',
        errorMessage: msg,
      });
    }
  }
}

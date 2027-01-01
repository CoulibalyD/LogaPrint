import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isOriginAllowedForLocalAgent,
  isPrivateLanHostname,
  LocalPrintHttpServer,
} from '../src/main/local-http-server';
import { PrintHtmlRequest, PrintPdfRequest, WorkstationPrinterState } from '../src/shared/types';
import { WorkstationConfigData } from '../src/main/config-store';

function makeConfig(overrides?: Partial<WorkstationConfigData>): WorkstationConfigData {
  return {
    serverUrl: 'http://192.168.1.50:3022',
    appTitle: 'LogaPrint',
    localPort: 17022,
    allowedOrigins: [],
    allowPrivateLanOrigins: true,
    openAtLogin: true,
    overrides: {},
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeFakeState(): WorkstationPrinterState {
  return {
    appVersion: '2.0.0',
    platform: 'win32',
    workstationName: 'CAISSE-01',
    pdfEngineReady: true,
    pdfEngine: 'sumatrapdf',
    printers: [],
    overrides: {},
    resolved: {
      THERMAL_80: { format: 'THERMAL_80', printerName: 'EPSON TM-T20III', printer: null, source: 'auto' },
      A4: { format: 'A4', printerName: 'HP LaserJet M404', printer: null, source: 'auto' },
      LABEL_ROLL: { format: 'LABEL_ROLL', printerName: 'ZDesigner ZD220', printer: null, source: 'auto' },
    },
  };
}

test('isPrivateLanHostname et isOriginAllowedForLocalAgent autorisent le LAN privé et bloquent Internet', () => {
  assert.equal(isPrivateLanHostname('localhost'), true);
  assert.equal(isPrivateLanHostname('127.0.0.1'), true);
  assert.equal(isPrivateLanHostname('192.168.1.50'), true);
  assert.equal(isPrivateLanHostname('10.20.0.4'), true);
  assert.equal(isPrivateLanHostname('172.16.5.10'), true);
  assert.equal(isPrivateLanHostname('serveur-lpm.local'), true);
  assert.equal(isPrivateLanHostname('evil.com'), false);
  assert.equal(isPrivateLanHostname('172.32.0.1'), false);
  assert.equal(isPrivateLanHostname('8.8.8.8'), false);

  const lanCfg = makeConfig({ allowPrivateLanOrigins: true });
  assert.equal(isOriginAllowedForLocalAgent('http://192.168.1.50:3022', lanCfg), true);
  assert.equal(isOriginAllowedForLocalAgent('http://192.168.1.99:4200', lanCfg), true);
  assert.equal(isOriginAllowedForLocalAgent('http://localhost:3022', lanCfg), true);
  assert.equal(isOriginAllowedForLocalAgent('https://evil.com', lanCfg), false);
  assert.equal(isOriginAllowedForLocalAgent('file://', lanCfg), false);

  // Mode liste blanche stricte (allowPrivateLanOrigins: false)
  const strictCfg = makeConfig({
    serverUrl: '',
    allowPrivateLanOrigins: false,
    allowedOrigins: ['http://192.168.1.50:3022'],
  });
  assert.equal(isOriginAllowedForLocalAgent('http://192.168.1.50:3022', strictCfg), true);
  assert.equal(isOriginAllowedForLocalAgent('http://192.168.1.99:3022', strictCfg), false);
});

test('LocalPrintHttpServer gère CORS + Private Network Access, bloque les origines publiques et route les impressions', async () => {
  const htmlCalls: PrintHtmlRequest[] = [];
  const pdfCalls: PrintPdfRequest[] = [];
  let prepareCalls = 0;
  const cfg = makeConfig();

  const server = new LocalPrintHttpServer({
    getConfig: () => cfg,
    getAppVersion: () => '2.0.0',
    getState: async () => makeFakeState(),
    setOverride: async (format, printerName) => {
      const state = makeFakeState();
      state.overrides[format] = printerName;
      return state;
    },
    resetOverrides: async () => makeFakeState(),
    printHtml: async (req) => {
      htmlCalls.push(req);
      return { success: true, format: req.format, printerUsed: 'EPSON TM-T20III', engine: 'electron-html' };
    },
    printPdf: async (req) => {
      pdfCalls.push(req);
      return { success: true, format: req.format, printerUsed: 'HP LaserJet M404', engine: 'sumatrapdf' };
    },
    printTestPage: async (format) => ({ success: true, format, printerUsed: 'EPSON TM-T20III' }),
    prepareReceiptPrint: () => {
      prepareCalls += 1;
      return 'started';
    },
    openSetup: () => {},
  });

  const port = await server.start(0);
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Preflight CORS + Chrome Private Network Access (HTTP LAN -> 127.0.0.1)
    const preflight = await fetch(`${baseUrl}/api/v1/print/html`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://192.168.1.50:3022',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://192.168.1.50:3022');
    assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');

    // 2. Rejet strict d'une origine Internet publique
    const blocked = await fetch(`${baseUrl}/api/v1/print/html`, {
      method: 'POST',
      headers: {
        Origin: 'https://malicious.example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ format: 'A4', html: '<p>Attack</p>' }),
    });
    assert.equal(blocked.status, 403);
    const blockedJson = (await blocked.json()) as { errorCode?: string };
    assert.equal(blockedJson.errorCode, 'UNAUTHORIZED_ORIGIN');

    // 3. Protection CSRF : Content-Type text/plain refusé sur POST
    const wrongCt = await fetch(`${baseUrl}/api/v1/print/html`, {
      method: 'POST',
      headers: {
        Origin: 'http://192.168.1.50:3022',
        'Content-Type': 'text/plain',
      },
      body: '{}',
    });
    assert.equal(wrongCt.status, 415);

    // 4. GET /health + GET /api/v1/state
    const health = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'http://192.168.1.50:3022' },
    });
    assert.equal(health.status, 200);
    const healthData = (await health.json()) as { ok: boolean; version: string; port: number };
    assert.equal(healthData.ok, true);
    assert.equal(healthData.version, '2.0.0');
    assert.equal(healthData.port, port);

    // 5. POST /api/v1/print/html avec lot multi-souches htmlPages
    const printHtmlRes = await fetch(`${baseUrl}/api/v1/print/html`, {
      method: 'POST',
      headers: {
        Origin: 'http://192.168.1.50:3022',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        format: 'THERMAL_80',
        html: '',
        htmlPages: ['<html><body>Souche Client</body></html>', '<html><body>Souche Assurance</body></html>'],
      }),
    });
    assert.equal(printHtmlRes.status, 200);
    assert.equal(htmlCalls.length, 1);
    assert.equal(htmlCalls[0].htmlPages?.length, 2);

    // 6. POST /api/v1/print/pdf avec orientation: 'auto'
    const printPdfRes = await fetch(`${baseUrl}/api/v1/print/pdf`, {
      method: 'POST',
      headers: {
        Origin: 'http://192.168.1.50:3022',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        format: 'A4',
        pdfBase64: Buffer.from('%PDF-1.7 test').toString('base64'),
        options: { scale: 'noscale', orientation: 'auto' },
      }),
    });
    assert.equal(printPdfRes.status, 200);
    assert.equal(pdfCalls.length, 1);
    assert.equal(pdfCalls[0].options?.orientation, 'auto');

    // 7. POST /api/v1/print/prepare réveille LogaPrint sans rien imprimer, et reste fermé à Internet
    const prepare = (origin: string) =>
      fetch(`${baseUrl}/api/v1/print/prepare`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: '{}',
      });
    const prepared = await prepare('http://192.168.1.50:3022');
    assert.equal(prepared.status, 202);
    assert.deepEqual(await prepared.json(), { ok: true, status: 'started' });
    assert.equal((await prepare('https://malicious.example.com')).status, 403);
    assert.equal(prepareCalls, 1);
    assert.equal(htmlCalls.length, 1);
    assert.equal(pdfCalls.length, 1);
  } finally {
    await server.stop();
  }
});

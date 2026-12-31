import assert from 'node:assert/strict';
import test from 'node:test';
import {
  base64ToUint8Array,
  configureLogaPrint,
  printerService,
  resetLocalAgentProbeCache,
  resolveFormatForLabelMode,
  uint8ArrayToBase64,
} from '../src/lib/printing/printer-service';
import {
  LpmPrinterBridge,
  PrintHtmlRequest,
  PrintPdfRequest,
  PrintResult,
} from '../src/lib/printing/types';

function setMockBridge(bridge?: LpmPrinterBridge) {
  (globalThis as Record<string, unknown>).window = bridge ? { lpmPrinter: bridge } : {};
}

test('resolveFormatForLabelMode route les planches A4 vers A4 et les rouleaux 50x30 vers LABEL_ROLL', () => {
  assert.equal(resolveFormatForLabelMode('SHEET_A4'), 'A4');
  assert.equal(resolveFormatForLabelMode('ROLL_50x30'), 'LABEL_ROLL');
});

test('conversion base64 <-> Uint8Array fonctionne sur un payload PDF conséquent (> 100 Ko)', () => {
  const large = new Uint8Array(120_000);
  large.set([0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
  for (let i = 5; i < large.length; i++) {
    large[i] = i % 251;
  }
  const b64 = uint8ArrayToBase64(large);
  const back = base64ToUint8Array(b64);
  assert.equal(back.length, large.length);
  assert.deepEqual(back.subarray(0, 5), new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]));
});

test('printerService route correctement printReceiptHtml, printA4Html, printA4Pdf et printLabelPdf vers le bridge Electron', async () => {
  const htmlCalls: PrintHtmlRequest[] = [];
  const pdfCalls: PrintPdfRequest[] = [];

  const mockBridge: LpmPrinterBridge = {
    isDesktopApp: true,
    version: '1.0.0',
    async getState() {
      throw new Error('not needed');
    },
    async setOverride() {
      throw new Error('not needed');
    },
    async resetOverrides() {
      throw new Error('not needed');
    },
    async printHtml(req): Promise<PrintResult> {
      htmlCalls.push(req);
      return { success: true, format: req.format, printerUsed: `PRINTER_${req.format}`, engine: 'electron-html' };
    },
    async printPdf(req): Promise<PrintResult> {
      pdfCalls.push(req);
      return { success: true, format: req.format, printerUsed: `PRINTER_${req.format}`, engine: 'sumatrapdf' };
    },
    async printTestPage(format): Promise<PrintResult> {
      return { success: true, format, printerUsed: `PRINTER_${format}` };
    },
    async openServerSetup() {},
  };

  setMockBridge(mockBridge);

  try {
    assert.equal(printerService.isDesktopAvailable(), true);

    const r1 = await printerService.printReceiptHtml('<html>Ticket vente</html>');
    assert.equal(r1.success, true);
    assert.equal(htmlCalls[0].format, 'THERMAL_80');
    assert.equal(htmlCalls[0].options?.paperWidthMm, 80);

    const r2 = await printerService.printA4Html('<html>Facture A4</html>');
    assert.equal(r2.success, true);
    assert.equal(htmlCalls[1].format, 'A4');

    const samplePdf = new Blob(['%PDF-1.7 test'], { type: 'application/pdf' });

    const r3 = await printerService.printA4Pdf(samplePdf);
    assert.equal(r3.success, true);
    assert.equal(pdfCalls[0].format, 'A4');
    assert.equal(pdfCalls[0].options?.scale, 'noscale');

    const r4 = await printerService.printLabelPdf(samplePdf, { labelMode: 'ROLL_50x30' });
    assert.equal(r4.success, true);
    assert.equal(pdfCalls[1].format, 'LABEL_ROLL');

    const r5 = await printerService.printLabelPdf(samplePdf, { labelMode: 'SHEET_A4' });
    assert.equal(r5.success, true);
    assert.equal(pdfCalls[2].format, 'A4');

    const r6 = await printerService.printReactPdf(async () => samplePdf, { labelMode: 'ROLL_50x30' });
    assert.equal(r6.success, true);
    assert.equal(pdfCalls[3].format, 'LABEL_ROLL');
  } finally {
    setMockBridge(undefined);
  }
});

test('ne bascule pas en navigateur si fallbackToBrowserOnMissingPrinter=false', async () => {
  const mockBridge: LpmPrinterBridge = {
    isDesktopApp: true,
    version: '1.0.0',
    async getState() {
      throw new Error('unused');
    },
    async setOverride() {
      throw new Error('unused');
    },
    async resetOverrides() {
      throw new Error('unused');
    },
    async printHtml(req): Promise<PrintResult> {
      return {
        success: false,
        format: req.format,
        errorCode: 'NO_PRINTER_FOR_FORMAT',
        errorMessage: 'Aucune thermique détectée',
      };
    },
    async printPdf(req): Promise<PrintResult> {
      return { success: false, format: req.format, errorCode: 'NO_PRINTER_FOR_FORMAT' };
    },
    async printTestPage(format): Promise<PrintResult> {
      return { success: false, format };
    },
    async openServerSetup() {},
  };

  setMockBridge(mockBridge);
  try {
    const res = await printerService.printReceiptHtml('<html>Test</html>', {
      fallbackToBrowserOnMissingPrinter: false,
    });
    assert.equal(res.success, false);
    assert.equal(res.errorCode, 'NO_PRINTER_FOR_FORMAT');
  } finally {
    setMockBridge(undefined);
  }
});

test('transport HTTP local (mode Chrome / Edge) détecte 127.0.0.1:17022 et envoie tickets multi-souches et PDF', async () => {
  const originalFetch = globalThis.fetch;
  const fetchLog: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];

  (globalThis as Record<string, unknown>).window = {}; // Hors Electron : pas de window.logaPrint / lpmPrinter
  resetLocalAgentProbeCache();
  configureLogaPrint({ agentUrl: 'http://127.0.0.1:17022', enableLocalHttpAgent: true });

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method || 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    fetchLog.push({ url, method, body });

    if (url.endsWith('/health')) {
      return new Response(JSON.stringify({ ok: true, name: 'LogaPrint', version: '2.0.0' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/api/v1/print/html')) {
      return new Response(
        JSON.stringify({ success: true, format: body?.format, printerUsed: 'XP-80C', engine: 'electron-html' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/v1/print/pdf')) {
      return new Response(
        JSON.stringify({ success: true, format: body?.format, printerUsed: 'HP LaserJet', engine: 'sumatrapdf' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const avail = await printerService.checkAvailability(true);
    assert.equal(avail.available, true);
    assert.equal(avail.mode, 'local-http-agent');
    assert.equal(avail.version, '2.0.0');
    assert.equal(printerService.getTransportMode(), 'local-http-agent');

    // Ticket multi-souches (client + assurance)
    const rHtml = await printerService.printReceiptHtml([
      '<html><body>Souche Client</body></html>',
      '<html><body>Souche Assurance</body></html>',
    ]);
    assert.equal(rHtml.success, true);
    assert.equal(rHtml.printerUsed, 'XP-80C');
    const htmlCall = fetchLog.find((c) => c.url.endsWith('/api/v1/print/html'));
    assert.ok(htmlCall);
    assert.equal((htmlCall.body?.htmlPages as string[])?.length, 2);

    // PDF A4 en orientation: 'auto'
    const samplePdf = new Blob(['%PDF-1.7 test'], { type: 'application/pdf' });
    const rPdf = await printerService.printA4Pdf(samplePdf);
    assert.equal(rPdf.success, true);
    const pdfCall = fetchLog.find((c) => c.url.endsWith('/api/v1/print/pdf'));
    assert.ok(pdfCall);
    assert.equal((pdfCall.body?.options as Record<string, unknown>)?.orientation, 'auto');
  } finally {
    globalThis.fetch = originalFetch;
    resetLocalAgentProbeCache();
    setMockBridge(undefined);
  }
});

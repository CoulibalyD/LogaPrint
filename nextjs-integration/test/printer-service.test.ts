import assert from 'node:assert/strict';
import test from 'node:test';
import {
  base64ToUint8Array,
  printerService,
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

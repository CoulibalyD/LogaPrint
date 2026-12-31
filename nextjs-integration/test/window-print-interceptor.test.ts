import assert from 'node:assert/strict';
import test from 'node:test';
import {
  installWindowPrintInterceptor,
  invokeNativeWindowPrint,
} from '../src/lib/printing/window-print-interceptor';
import { LpmPrinterBridge, PrintHtmlRequest, PrintResult } from '../src/lib/printing/types';

function createMockDocument(opts?: {
  html?: string;
  markerAttrs?: Record<string, string>;
  markerId?: string;
}) {
  const htmlContent = opts?.html ?? '<html><head></head><body><p>Document</p></body></html>';
  const fakeNode = {
    outerHTML: htmlContent,
    querySelector: () => null,
    querySelectorAll: () => [],
    getAttribute: () => null,
    cloneNode: () => fakeNode,
  };

  const marker = opts?.markerAttrs
    ? {
        id: opts.markerId ?? '',
        getAttribute: (name: string) => opts.markerAttrs?.[name] ?? null,
      }
    : null;

  return {
    baseURI: 'http://192.168.1.50/',
    documentElement: fakeNode,
    head: null,
    body: null,
    querySelector: (selector: string) => (marker && selector.includes('data-logaprint-format') ? marker : null),
    getElementById: () => null,
    createElement: () => ({
      setAttribute: () => {},
      appendChild: () => {},
      textContent: '',
      outerHTML: '',
    }),
  };
}

function createBridge(handler: (req: PrintHtmlRequest) => Promise<PrintResult>): LpmPrinterBridge {
  return {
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
    printHtml: handler,
    async printPdf() {
      throw new Error('unused');
    },
    async printTestPage(format) {
      return { success: true, format };
    },
    async openServerSetup() {},
  };
}

test('installWindowPrintInterceptor intercepte window.print() vers A4 par défaut et déclenche beforeprint/afterprint', async () => {
  let nativeCalls = 0;
  const htmlCalls: PrintHtmlRequest[] = [];
  const events: string[] = [];

  const mockWindow = {
    location: { href: 'http://192.168.1.50/factures/1' },
    print: () => {
      nativeCalls++;
    },
    dispatchEvent: (ev: Event) => {
      events.push(ev.type);
      return true;
    },
    lpmPrinter: createBridge(async (req) => {
      htmlCalls.push(req);
      return { success: true, format: req.format, printerUsed: 'HP LaserJet', engine: 'electron-html' };
    }),
  };

  (globalThis as Record<string, unknown>).window = mockWindow;
  (globalThis as Record<string, unknown>).document = createMockDocument();

  const completedResults: PrintResult[] = [];
  const handle = installWindowPrintInterceptor({
    defaultFormat: 'A4',
    onPrintComplete: (res) => {
      completedResults.push(res);
    },
  });

  try {
    assert.equal(handle.isInstalled(), true);
    mockWindow.print();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(nativeCalls, 0);
    assert.equal(htmlCalls.length, 1);
    assert.equal(htmlCalls[0].format, 'A4');
    assert.match(htmlCalls[0].html, /^<!DOCTYPE html>/);
    assert.deepEqual(events, ['beforeprint', 'afterprint']);
    assert.equal(completedResults.length, 1);
    assert.equal(completedResults[0].success, true);

    // printNative() appelle directement le window.print natif sans passer par l'intercepteur
    handle.printNative();
    invokeNativeWindowPrint();
    assert.equal(nativeCalls, 2);
  } finally {
    handle.uninstall();
    assert.equal(handle.isInstalled(), false);
    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
  }
});

test('installWindowPrintInterceptor lit data-logaprint-format et les options papier depuis le DOM', async () => {
  const htmlCalls: PrintHtmlRequest[] = [];

  const mockWindow = {
    location: { href: 'http://192.168.1.50/ventes/42' },
    print: () => {},
    dispatchEvent: () => true,
    lpmPrinter: createBridge(async (req) => {
      htmlCalls.push(req);
      return { success: true, format: req.format, printerUsed: 'XP-80C', engine: 'electron-html' };
    }),
  };

  (globalThis as Record<string, unknown>).window = mockWindow;
  (globalThis as Record<string, unknown>).document = createMockDocument({
    markerAttrs: {
      'data-logaprint-format': 'THERMAL_80',
      'data-logaprint-width-mm': '58',
      'data-logaprint-feed-mm': '10',
      'data-logaprint-copies': '2',
    },
  });

  const handle = installWindowPrintInterceptor();
  try {
    mockWindow.print();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(htmlCalls.length, 1);
    assert.equal(htmlCalls[0].format, 'THERMAL_80');
    assert.equal(htmlCalls[0].options?.paperWidthMm, 58);
    assert.equal(htmlCalls[0].options?.thermalBottomFeedMm, 10);
    assert.equal(htmlCalls[0].options?.copies, 2);
  } finally {
    handle.uninstall();
    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
  }
});

test('installWindowPrintInterceptor bascule vers le natif sans boucle infinie si NO_PRINTER_FOR_FORMAT et hors Electron', async () => {
  let nativeCalls = 0;

  const mockWindow: Record<string, unknown> = {
    location: { href: 'http://192.168.1.50/' },
    print: () => {
      nativeCalls++;
    },
    dispatchEvent: () => true,
    lpmPrinter: createBridge(async (req) => ({
      success: false,
      format: req.format,
      errorCode: 'NO_PRINTER_FOR_FORMAT',
      errorMessage: 'Aucune imprimante A4',
    })),
  };

  (globalThis as Record<string, unknown>).window = mockWindow;
  (globalThis as Record<string, unknown>).document = createMockDocument();

  // Double installation (simulation React StrictMode) : ne doit pas empiler les wrappers
  const h1 = installWindowPrintInterceptor({ defaultFormat: 'A4' });
  const h2 = installWindowPrintInterceptor({ defaultFormat: 'A4' });

  try {
    assert.equal(h1.isInstalled(), false);
    assert.equal(h2.isInstalled(), true);

    (mockWindow.print as () => void)();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(nativeCalls, 1);

    // Hors Electron : délègue directement au window.print() natif
    delete mockWindow.lpmPrinter;
    (mockWindow.print as () => void)();
    assert.equal(nativeCalls, 2);
  } finally {
    h2.uninstall();
    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
  }
});

test('resolveTarget retournant null laisse passer directement le window.print() natif', () => {
  let nativeCalls = 0;
  let bridgeCalls = 0;

  const mockWindow = {
    location: { href: 'http://192.168.1.50/' },
    print: () => {
      nativeCalls++;
    },
    dispatchEvent: () => true,
    lpmPrinter: createBridge(async (req) => {
      bridgeCalls++;
      return { success: true, format: req.format };
    }),
  };

  (globalThis as Record<string, unknown>).window = mockWindow;
  (globalThis as Record<string, unknown>).document = createMockDocument();

  const handle = installWindowPrintInterceptor({
    resolveTarget: () => null,
  });

  try {
    mockWindow.print();
    assert.equal(nativeCalls, 1);
    assert.equal(bridgeCalls, 0);
  } finally {
    handle.uninstall();
    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
  }
});

test('utilise window.logaPrint et préfère printCurrentPage natif quand disponible (>= 1.1.0)', async () => {
  let nativePageCalls = 0;
  let htmlCalls = 0;

  const mockWindow = {
    location: { href: 'http://192.168.1.50/factures/99' },
    print: () => {},
    dispatchEvent: () => true,
    logaPrint: {
      ...createBridge(async (req) => {
        htmlCalls++;
        return { success: true, format: req.format };
      }),
      async printCurrentPage(req?: { format?: 'THERMAL_80' | 'A4' | 'LABEL_ROLL' }) {
        nativePageCalls++;
        return {
          success: true,
          format: req?.format ?? 'A4',
          printerUsed: 'HP LaserJet',
          engine: 'electron-current-page' as const,
        };
      },
    },
  };

  (globalThis as Record<string, unknown>).window = mockWindow;
  (globalThis as Record<string, unknown>).document = createMockDocument();

  const handle = installWindowPrintInterceptor({ defaultFormat: 'A4' });
  try {
    mockWindow.print();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(nativePageCalls, 1);
    assert.equal(htmlCalls, 0);
  } finally {
    handle.uninstall();
    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
  }
});

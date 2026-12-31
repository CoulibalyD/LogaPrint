/**
 * Repli navigateur standard (window.print via iframe caché) lorsque LPM
 * est ouvert hors du lanceur bureau Electron (Chrome, Edge, Safari, tablette).
 *
 * Avantage par rapport à window.open() : jamais bloqué par l'anti-popup du navigateur.
 */

import { PrintFormat, PrintResult } from './types';

function createHiddenIframe(): HTMLIFrameElement {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  iframe.style.opacity = '0';
  iframe.style.pointerEvents = 'none';
  document.body.appendChild(iframe);
  return iframe;
}

export async function printHtmlViaBrowser(format: PrintFormat, html: string): Promise<PrintResult> {
  const startedAt = Date.now();

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      success: false,
      format,
      engine: 'browser-fallback',
      errorCode: 'PRINT_FAILED',
      errorMessage: "L'impression navigateur ne peut être appelée que côté client.",
    };
  }

  return await new Promise<PrintResult>((resolve) => {
    const iframe = createHiddenIframe();
    let cleaned = false;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      setTimeout(() => {
        iframe.remove();
      }, 1500);
    };

    const doc = iframe.contentDocument || iframe.contentWindow?.document;
    const win = iframe.contentWindow;
    if (!doc || !win) {
      cleanup();
      resolve({
        success: false,
        format,
        engine: 'browser-fallback',
        errorCode: 'PRINT_FAILED',
        errorMessage: "Impossible d'initialiser le cadre d'impression navigateur.",
      });
      return;
    }

    doc.open();
    doc.write(html);
    doc.close();

    const triggerPrint = () => {
      try {
        win.addEventListener('afterprint', cleanup, { once: true });
        win.focus();
        win.print();
        // Sécurité si afterprint ne se déclenche pas sur certains navigateurs
        setTimeout(cleanup, 60_000);
        resolve({
          success: true,
          format,
          engine: 'browser-fallback',
          durationMs: Date.now() - startedAt,
        });
      } catch (err) {
        cleanup();
        resolve({
          success: false,
          format,
          engine: 'browser-fallback',
          durationMs: Date.now() - startedAt,
          errorCode: 'PRINT_FAILED',
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
    };

    // Laisse le DOM et les images de l'iframe se charger avant d'appeler print()
    setTimeout(triggerPrint, 180);
  });
}

export async function printPdfViaBrowser(format: PrintFormat, pdfBlob: Blob): Promise<PrintResult> {
  const startedAt = Date.now();

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      success: false,
      format,
      engine: 'browser-fallback',
      errorCode: 'PRINT_FAILED',
      errorMessage: "L'impression navigateur ne peut être appelée que côté client.",
    };
  }

  const blobUrl = URL.createObjectURL(pdfBlob);

  return await new Promise<PrintResult>((resolve) => {
    const iframe = createHiddenIframe();
    let settled = false;

    const cleanup = () => {
      setTimeout(() => {
        iframe.remove();
        URL.revokeObjectURL(blobUrl);
      }, 60_000);
    };

    iframe.onload = () => {
      if (settled) return;
      settled = true;
      setTimeout(() => {
        try {
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
          cleanup();
          resolve({
            success: true,
            format,
            engine: 'browser-fallback',
            durationMs: Date.now() - startedAt,
          });
        } catch {
          // Repli ultime : ouverture dans un nouvel onglet PDF
          window.open(blobUrl, '_blank', 'noopener');
          cleanup();
          resolve({
            success: true,
            format,
            engine: 'browser-fallback',
            durationMs: Date.now() - startedAt,
          });
        }
      }, 300);
    };

    iframe.src = blobUrl;
  });
}

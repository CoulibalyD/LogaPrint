import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildWindowsGdiPrintEnv,
  computeContentBounds,
  encodePowerShellCommand,
  mmToHundredthsInch,
  pixelsToHundredthsInch,
  WINDOWS_GDI_IMAGE_PRINT_SCRIPT,
} from '../src/main/windows-gdi-printer';

function makeWhiteBitmap(width: number, height: number): Buffer {
  return Buffer.alloc(width * height * 4, 255);
}

function paintPixel(buf: Buffer, width: number, x: number, y: number): void {
  const i = (y * width + x) * 4;
  buf[i] = 0;
  buf[i + 1] = 0;
  buf[i + 2] = 0;
  buf[i + 3] = 255;
}

test('computeContentBounds détecte le rectangle encré et renvoie null pour une page blanche', () => {
  const w = 40;
  const h = 30;
  const blank = makeWhiteBitmap(w, h);
  assert.equal(computeContentBounds(blank, w, h), null);

  const bmp = makeWhiteBitmap(w, h);
  paintPixel(bmp, w, 5, 3);
  paintPixel(bmp, w, 33, 21);
  assert.deepEqual(computeContentBounds(bmp, w, h), { left: 5, top: 3, right: 33, bottom: 21 });

  // Gris très clair (anti-aliasing résiduel) ignoré
  const light = makeWhiteBitmap(w, h);
  const i = (10 * w + 10) * 4;
  light[i] = 240;
  light[i + 1] = 240;
  light[i + 2] = 240;
  assert.equal(computeContentBounds(light, w, h), null);
});

test('conversions mm / pixels vers centièmes de pouce (unité GDI)', () => {
  assert.equal(mmToHundredthsInch(80), 315);
  assert.equal(mmToHundredthsInch(25.4), 100);
  // 192 px rendus à scale 2 = 96 px CSS = 1 pouce = 100 centièmes
  assert.equal(pixelsToHundredthsInch(192, 2), 100);
});

test('buildWindowsGdiPrintEnv transmet uniquement des entiers et borne copies / avance papier', () => {
  const env = buildWindowsGdiPrintEnv({
    imagePath: 'C:\\Temp\\ticket.png',
    printerName: 'POS-80 Caisse Réception',
    imageWidthHundredths: 276.6,
    imageHeightHundredths: 512.2,
    paperWidthMm: 80,
    bottomFeedMm: 3,
    copies: 99,
  });
  assert.equal(env.LOGAPRINT_GDI_PRINTER, 'POS-80 Caisse Réception');
  assert.equal(env.LOGAPRINT_GDI_IMG_W, '277');
  assert.equal(env.LOGAPRINT_GDI_IMG_H, '512');
  assert.equal(env.LOGAPRINT_GDI_PAPER_W, '315');
  assert.equal(env.LOGAPRINT_GDI_FEED, '12');
  assert.equal(env.LOGAPRINT_GDI_COPIES, '20');
  assert.equal(env.LOGAPRINT_GDI_CUSTOM_PAPER, '1');
  for (const key of ['LOGAPRINT_GDI_IMG_W', 'LOGAPRINT_GDI_IMG_H', 'LOGAPRINT_GDI_PAPER_W', 'LOGAPRINT_GDI_FEED']) {
    assert.match(env[key], /^\d+$/);
  }

  const noCustom = buildWindowsGdiPrintEnv({
    imagePath: 'x.png',
    printerName: 'P',
    imageWidthHundredths: 100,
    imageHeightHundredths: 100,
    paperWidthMm: 58,
    bottomFeedMm: 0,
    customPaperSize: false,
  });
  assert.equal(noCustom.LOGAPRINT_GDI_CUSTOM_PAPER, '0');
});

test('WINDOWS_GDI_IMAGE_PRINT_SCRIPT dessine en haut de page sans guillemets doubles et s’encode en UTF-16LE', () => {
  assert.doesNotMatch(WINDOWS_GDI_IMAGE_PRINT_SCRIPT, /"/);
  assert.match(WINDOWS_GDI_IMAGE_PRINT_SCRIPT, /StandardPrintController/);
  assert.match(WINDOWS_GDI_IMAGE_PRINT_SCRIPT, /DrawImage\(\$script:img, \[single\]\$x, \[single\]0/);
  assert.match(WINDOWS_GDI_IMAGE_PRINT_SCRIPT, /HasMorePages = \$false/);

  const encoded = encodePowerShellCommand(WINDOWS_GDI_IMAGE_PRINT_SCRIPT);
  assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), WINDOWS_GDI_IMAGE_PRINT_SCRIPT);
});

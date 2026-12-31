import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyPrinter,
  isVirtualPrinter,
  RawElectronPrinter,
  resolveWorkstationPrinters,
} from '../src/main/printer-classifier';
import { parseWindowsProbeJson, WindowsPrinterProbeInfo } from '../src/main/windows-printer-probe';
import { computeThermalPageSizeMicrons } from '../src/main/html-printer';
import { buildSumatraPrintSettings, decodePdfBase64 } from '../src/main/pdf-printer';

test('filtre correctement les imprimantes virtuelles Windows', () => {
  assert.equal(isVirtualPrinter('Microsoft Print to PDF'), true);
  assert.equal(isVirtualPrinter('Microsoft XPS Document Writer'), true);
  assert.equal(isVirtualPrinter('Send To OneNote 2016'), true);
  assert.equal(isVirtualPrinter('Fax'), true);
  assert.equal(isVirtualPrinter('EPSON TM-T20III Receipt'), false);
  assert.equal(isVirtualPrinter('HP LaserJet Pro M404dn'), false);
});

test('distingue correctement thermique 80mm, étiqueteuse 50x30 et laser A4 sur un poste mixte', () => {
  const rawPrinters: RawElectronPrinter[] = [
    { name: 'Microsoft Print to PDF', displayName: 'Microsoft Print to PDF', isDefault: true, status: 0 },
    { name: 'EPSON TM-T20III Receipt', displayName: 'EPSON TM-T20III Receipt', status: 0 },
    { name: 'ZDesigner ZD220-203dpi ZPL', displayName: 'ZDesigner ZD220-203dpi ZPL', status: 0 },
    { name: 'HP LaserJet Pro M404dn', displayName: 'HP LaserJet Pro M404dn', status: 0 },
  ];

  const probe = new Map<string, WindowsPrinterProbeInfo>([
    [
      'epson tm-t20iii receipt',
      { name: 'EPSON TM-T20III Receipt', driverName: 'EPSON TM-T20III Receipt', paperWidthMm: 80, paperHeightMm: 297 },
    ],
    [
      'zdesigner zd220-203dpi zpl',
      { name: 'ZDesigner ZD220-203dpi ZPL', driverName: 'ZDesigner ZD220 Thermal Label', paperWidthMm: 50, paperHeightMm: 30 },
    ],
    [
      'hp laserjet pro m404dn',
      { name: 'HP LaserJet Pro M404dn', driverName: 'HP Universal Printing PCL 6', paperWidthMm: 210, paperHeightMm: 297 },
    ],
  ]);

  const { resolved } = resolveWorkstationPrinters(rawPrinters, {}, probe);

  assert.equal(resolved.THERMAL_80.printerName, 'EPSON TM-T20III Receipt');
  assert.equal(resolved.THERMAL_80.source, 'auto');
  assert.equal(resolved.LABEL_ROLL.printerName, 'ZDesigner ZD220-203dpi ZPL');
  assert.equal(resolved.LABEL_ROLL.source, 'auto');
  assert.equal(resolved.A4.printerName, 'HP LaserJet Pro M404dn');
  assert.equal(resolved.A4.source, 'auto');
});

test('ne confond pas une Xprinter étiquettes (XP-365B) avec une Xprinter tickets (XP-80C)', () => {
  const rawPrinters: RawElectronPrinter[] = [
    { name: 'Xprinter XP-80C', status: 0 },
    { name: 'Xprinter XP-365B', status: 0 },
  ];

  // Même si les deux pilotes chinois mentent et remontent A4 par défaut !
  const probe = new Map<string, WindowsPrinterProbeInfo>([
    ['xprinter xp-80c', { name: 'Xprinter XP-80C', paperWidthMm: 210, paperHeightMm: 297 }],
    ['xprinter xp-365b', { name: 'Xprinter XP-365B', paperWidthMm: 210, paperHeightMm: 297 }],
  ]);

  const { resolved } = resolveWorkstationPrinters(rawPrinters, {}, probe);

  assert.equal(resolved.THERMAL_80.printerName, 'Xprinter XP-80C');
  assert.equal(resolved.LABEL_ROLL.printerName, 'Xprinter XP-365B');
  // Et ne vole pas une thermique pour le format A4 !
  assert.equal(resolved.A4.printerName, null);
  assert.equal(resolved.A4.source, 'none');
});

test('un pilote générique inconnu avec largeur 80mm détecté via la sonde Windows est classé THERMAL_80', () => {
  const classified = classifyPrinter(
    { name: 'Imprimante USB Comptoir 1', status: 0 },
    { name: 'Imprimante USB Comptoir 1', paperWidthMm: 79.5, paperHeightMm: 3276 },
  );

  assert.equal(classified.detectedCategory, 'THERMAL_80');
  assert.ok(classified.confidence >= 60);
});

test('respecte la surcharge manuelle par poste et gère le repli si l’imprimante forcée est débranchée', () => {
  const rawPrinters: RawElectronPrinter[] = [
    { name: 'Rongta RP80', status: 0 },
    { name: 'Canon i-SENSYS LBP226', status: 0 },
  ];

  // 1. Surcharge manuelle valide
  const withOverride = resolveWorkstationPrinters(rawPrinters, {
    THERMAL_80: 'Canon i-SENSYS LBP226',
  });
  assert.equal(withOverride.resolved.THERMAL_80.printerName, 'Canon i-SENSYS LBP226');
  assert.equal(withOverride.resolved.THERMAL_80.source, 'manual');

  // 2. Surcharge manuelle vers imprimante débranchée -> warning + repli auto sur Rongta
  const unplugged = resolveWorkstationPrinters(rawPrinters, {
    THERMAL_80: 'EPSON TM-T88V (débranchée)',
  });
  assert.equal(unplugged.resolved.THERMAL_80.printerName, 'Rongta RP80');
  assert.equal(unplugged.resolved.THERMAL_80.source, 'auto');
  assert.ok(unplugged.resolved.THERMAL_80.warning?.includes('introuvable'));
});

test('privilégie une imprimante en ligne sur une imprimante hors-ligne de même catégorie', () => {
  const rawPrinters: RawElectronPrinter[] = [
    { name: 'EPSON TM-T20II (ancien)', status: 0 },
    { name: 'EPSON TM-T20III (actif)', status: 0 },
  ];
  const probe = new Map<string, WindowsPrinterProbeInfo>([
    ['epson tm-t20ii (ancien)', { name: 'EPSON TM-T20II (ancien)', workOffline: true, printerStatus: 7 }],
    ['epson tm-t20iii (actif)', { name: 'EPSON TM-T20III (actif)', workOffline: false, printerStatus: 3 }],
  ]);

  const { resolved } = resolveWorkstationPrinters(rawPrinters, {}, probe);
  assert.equal(resolved.THERMAL_80.printerName, 'EPSON TM-T20III (actif)');
});

test('parseWindowsProbeJson gère un objet unique ou un tableau JSON', () => {
  const single = parseWindowsProbeJson(
    JSON.stringify({ name: 'POS-80', driverName: 'POS-80', paperWidthMm: 80, paperHeightMm: 297, workOffline: false }),
  );
  assert.equal(single.get('pos-80')?.paperWidthMm, 80);

  const list = parseWindowsProbeJson(
    JSON.stringify([
      { name: 'Printer A', paperWidthMm: 210, paperHeightMm: 297 },
      { name: 'Printer B', paperWidthMm: 50, paperHeightMm: 30 },
    ]),
  );
  assert.equal(list.size, 2);
  assert.equal(list.get('printer b')?.paperHeightMm, 30);
});

test('calcule correctement la hauteur dynamique en microns pour un ticket thermique 80mm', () => {
  // 378 px à 96 DPI ≈ 100 mm + 8 mm d'avance = ~108 mm = 108 000 microns
  const size = computeThermalPageSizeMicrons(378, 80, 8);
  assert.equal(size.width, 80_000);
  assert.ok(size.height >= 107_000 && size.height <= 109_500);

  // Borne minimale 40 mm
  const tiny = computeThermalPageSizeMicrons(10, 80, 0);
  assert.equal(tiny.height, 40_000);
});

test('valide le décodage PDF base64 et les options SumatraPDF', () => {
  const validPdf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj').toString('base64');
  assert.ok(decodePdfBase64(validPdf));
  assert.ok(decodePdfBase64(`data:application/pdf;base64,${validPdf}`));
  assert.equal(decodePdfBase64(Buffer.from('<html>pas un pdf</html>').toString('base64')), null);

  assert.equal(buildSumatraPrintSettings('LABEL_ROLL'), 'noscale');
  assert.equal(buildSumatraPrintSettings('A4', { scale: 'fit', landscape: true, copies: 3 }), 'fit,landscape,3x');
});

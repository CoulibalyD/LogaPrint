import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveWorkstationStorageDir, WorkstationConfigStore } from '../src/main/config-store';
import {
  buildThermalJob,
  isThermalHtmlEmpty,
  printHtmlSilently,
  shouldUseWindowsGdiThermalEngine,
  shortenThermalTailFeed,
  splitThermalHtmlIntoPages,
} from '../src/main/html-printer';
import { AppLogger } from '../src/main/logger';
import { buildSumatraPrintSettings, isPdfNativelyLandscape } from '../src/main/pdf-printer';
import { PerPrinterPrintQueue } from '../src/main/print-queue';
import {
  buildWindowsThermalPrintSettings,
  parseWindowsPaperForms,
  planWindowsThermalPage,
} from '../src/main/windows-thermal-printer';
import { withTimeout } from '../src/main/with-timeout';
import {
  clearWindowsProbeCache,
  computePrinterListSignature,
  parseWindowsProbeJson,
  shouldRefreshWindowsProbe,
  WINDOWS_PROBE_SCRIPT,
} from '../src/main/windows-printer-probe';

test('PerPrinterPrintQueue exécute en FIFO par imprimante mais en parallèle sur 2 imprimantes distinctes', async () => {
  const queue = new PerPrinterPrintQueue();
  const events: string[] = [];

  const pA4First = queue.enqueueFor('HP LaserJet A4', async () => {
    events.push('a4-1-start');
    await new Promise((r) => setTimeout(r, 40));
    events.push('a4-1-end');
    return 'a4-1';
  });

  const pA4Second = queue.enqueueFor('HP LaserJet A4', async () => {
    events.push('a4-2-start');
    events.push('a4-2-end');
    return 'a4-2';
  });

  const pThermal = queue.enqueueFor('Xprinter XP-80C', async () => {
    events.push('thermal-start');
    await new Promise((r) => setTimeout(r, 5));
    events.push('thermal-end');
    return 'thermal';
  });

  const results = await Promise.all([pA4First, pA4Second, pThermal]);
  assert.deepEqual(results, ['a4-1', 'a4-2', 'thermal']);

  // La thermique ne doit pas avoir attendu la fin de l'A4
  assert.ok(events.indexOf('thermal-end') < events.indexOf('a4-1-end'));
  // Mais le 2e job A4 doit avoir attendu le 1er job A4
  assert.ok(events.indexOf('a4-1-end') < events.indexOf('a4-2-start'));
  // Nettoyage des files inactives
  assert.equal(queue.getActiveQueueCount(), 0);
});

test('AppLogger écrit les logs structurés et effectue la rotation au-delà de maxBytes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'logaprint-log-test-'));
  try {
    const logger = new AppLogger(tmpDir, 4096);
    for (let i = 0; i < 60; i++) {
      logger.info('Impression test', { index: i, payload: 'x'.repeat(100) });
    }

    assert.equal(fs.existsSync(logger.getLogFilePath()), true);
    const rotated = path.join(logger.getLogDir(), 'logaprint.1.log');
    assert.equal(fs.existsSync(rotated), true);

    const content = fs.readFileSync(logger.getLogFilePath(), 'utf8');
    assert.match(content, /\[INFO\] Impression test/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WINDOWS_PROBE_SCRIPT force UTF-8 et parseWindowsProbeJson gère BOM + accents français', () => {
  assert.match(WINDOWS_PROBE_SCRIPT, /OutputEncoding\s*=\s*\[System\.Text\.Encoding\]::UTF8/);

  const bomJson =
    '\uFEFF' +
    JSON.stringify([
      {
        name: 'Étiqueteuse Caisse Réception',
        driverName: 'ZDesigner ZD220',
        portName: 'USB002',
        paperWidthMm: 50,
        paperHeightMm: 30,
      },
    ]);

  const parsed = parseWindowsProbeJson(bomJson);
  const entry = parsed.get('étiqueteuse caisse réception');
  assert.ok(entry);
  assert.equal(entry.paperWidthMm, 50);
  assert.equal(entry.paperHeightMm, 30);
});

test('WorkstationConfigStore charge appTitle depuis default-config.json avec repli LogaPrint', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'logaprint-title-test-'));
  try {
    const defaultStore = new WorkstationConfigStore({ storageDir: tmpDir });
    assert.equal(defaultStore.load().appTitle, 'LogaPrint');

    const seedPath = path.join(tmpDir, 'default-config.json');
    fs.writeFileSync(
      seedPath,
      JSON.stringify({ serverUrl: 'http://192.168.1.20', appTitle: 'Swap Sacko' }),
      'utf8',
    );
    const seededStore = new WorkstationConfigStore({ storageDir: tmpDir, seedConfigPath: seedPath });
    assert.equal(seededStore.load().appTitle, 'Swap Sacko');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('splitThermalHtmlIntoPages découpe proprement les tickets multi-souches (.receipt-page-break)', () => {
  const multiStubWithSeparator = `<!DOCTYPE html><html><head><style>.bold{font-weight:700}</style></head><body>
    <div class="ticket">Souche Client — 5 000 F</div>
    <div class="receipt-page-break"></div>
    <div class="ticket">Souche Assurance — Prise en charge 80%</div>
  </body></html>`;

  const pages1 = splitThermalHtmlIntoPages(multiStubWithSeparator);
  assert.equal(pages1.length, 2);
  assert.match(pages1[0], /Souche Client/);
  assert.doesNotMatch(pages1[0], /Souche Assurance/);
  assert.match(pages1[0], /\.bold\{font-weight:700\}/);
  assert.match(pages1[1], /Souche Assurance/);
  assert.match(pages1[1], /data-logaprint-thermal-split/);

  // Cas où receipt-page-break est posée directement sur le conteneur de la 2e souche
  const multiStubWrapper = `<html><head><title>Vente</title></head><body>
    <div class="stub">Ticket 1</div>
    <div class="stub receipt-page-break">Ticket 2</div>
    <div class="stub receipt-page-break">Ticket 3</div>
  </body></html>`;
  const pages2 = splitThermalHtmlIntoPages(multiStubWrapper);
  assert.equal(pages2.length, 3);
  assert.match(pages2[0], /Ticket 1/);
  assert.match(pages2[1], /Ticket 2/);
  assert.match(pages2[2], /Ticket 3/);

  // Ticket simple sans saut de page -> inchangé
  const single = '<html><body><div>Ticket unique</div></body></html>';
  assert.deepEqual(splitThermalHtmlIntoPages(single), [single]);
});

test('isPdfNativelyLandscape et buildSumatraPrintSettings évitent la double rotation sur les PDF paysage', () => {
  const landscapePdf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Page /MediaBox [0 0 841.89 595.28] >>\nendobj');
  const portraitPdf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Page /MediaBox [0 0 595.28 841.89] >>\nendobj');
  const rotatedPdf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Page /MediaBox [0 0 595.28 841.89] /Rotate 90 >>\nendobj');

  assert.equal(isPdfNativelyLandscape(landscapePdf), true);
  assert.equal(isPdfNativelyLandscape(portraitPdf), false);
  assert.equal(isPdfNativelyLandscape(rotatedPdf), true);

  // PDF déjà paysage + legacy landscape: true -> NE PAS renvoyer 'landscape' (pas de double rotation !)
  assert.equal(buildSumatraPrintSettings('A4', { landscape: true }, true), 'noscale');
  // PDF portrait + legacy landscape: true -> renvoie 'landscape'
  assert.equal(buildSumatraPrintSettings('A4', { landscape: true }, false), 'noscale,landscape');
  // orientation: 'auto' explicite -> laisse SumatraPDF respecter la MediaBox
  assert.equal(buildSumatraPrintSettings('A4', { orientation: 'auto', landscape: true }, false), 'noscale');
  // orientation: 'landscape' explicite -> force landscape
  assert.equal(buildSumatraPrintSettings('A4', { orientation: 'landscape' }, true), 'noscale,landscape');
});

test('computePrinterListSignature et shouldRefreshWindowsProbe évitent les relances inutiles', () => {
  clearWindowsProbeCache();
  assert.equal(
    computePrinterListSignature(['HP LaserJet', 'EPSON TM-T20III']),
    computePrinterListSignature(['epson tm-t20iii', '  HP LaserJet ']),
  );
  // Sans cache initial -> refresh requis
  assert.equal(shouldRefreshWindowsProbe({ printerSignature: 'a|b' }), true);
});

test('resolveWorkstationStorageDir utilise PROGRAMDATA sous Windows et migre une ancienne config utilisateur', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'logaprint-storage-test-'));
  try {
    const fakeProgramData = path.join(tmpRoot, 'ProgramData');
    const fakeUserData = path.join(tmpRoot, 'AppData');
    fs.mkdirSync(fakeProgramData, { recursive: true });
    fs.mkdirSync(fakeUserData, { recursive: true });

    const legacyCfg = path.join(fakeUserData, 'workstation-config.json');
    fs.writeFileSync(legacyCfg, JSON.stringify({ serverUrl: 'http://192.168.1.50:3022' }), 'utf8');

    const resolved = resolveWorkstationStorageDir({
      platform: 'win32',
      env: { PROGRAMDATA: fakeProgramData },
      userDataDir: fakeUserData,
    });

    assert.equal(resolved.scope, 'machine');
    assert.equal(resolved.storageDir, path.join(fakeProgramData, 'LogaPrint'));
    // La config existante a bien été migrée automatiquement vers ProgramData
    const migrated = JSON.parse(
      fs.readFileSync(path.join(resolved.storageDir, 'workstation-config.json'), 'utf8'),
    );
    assert.equal(migrated.serverUrl, 'http://192.168.1.50:3022');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('isThermalHtmlEmpty distingue une enveloppe vide d’un vrai ticket', () => {
  const wrap = (body: string) =>
    `<html><head><title>N° 12</title><style>body{color:#000}</style></head><body>${body}</body></html>`;
  assert.equal(isThermalHtmlEmpty(wrap('')), true);
  assert.equal(isThermalHtmlEmpty(wrap('<div><span>&nbsp;</span></div><!-- ticket -->')), true);
  assert.equal(isThermalHtmlEmpty(wrap('<div>NET A PAYER 500</div>')), false);
  assert.equal(isThermalHtmlEmpty(wrap('<img src="data:image/png;base64,AA">')), false);
});

test('printHtmlSilently refuse tout le lot si une souche est vide', async () => {
  const result = await printHtmlSilently({
    format: 'THERMAL_80',
    html: '',
    htmlPages: ['<body>Souche client</body>', '<body><div></div></body>'],
    printerName: 'IMPRIMANTE_INEXISTANTE',
    selectionSource: 'manual',
  });
  assert.equal(result.success, false);
  assert.equal(result.errorCode, 'INVALID_PAYLOAD');
  assert.match(result.errorMessage ?? '', /vide/);
});

test('shortenThermalTailFeed réduit l’avance fixe du pilote POS-80 sans toucher au reste', () => {
  const raster = [0x1d, 0x76, 0x30, 0x00, 0x01, 0x00, 0x01, 0x00, 0xaa];
  const withCut = Buffer.from([...raster, 0x1b, 0x4a, 0x18, 0x1b, 0x4a, 0xff, 0x1d, 0x56, 0x01]);
  const withoutCut = withCut.subarray(0, withCut.length - 3);

  const short = shortenThermalTailFeed(withCut, 2);
  assert.equal(short[14], 208); // distance au massicot (180) + 2 mm de marge (28)
  assert.equal(short.length, withCut.length);
  assert.deepEqual(short.subarray(0, 14), withCut.subarray(0, 14));
  assert.deepEqual(short.subarray(15), withCut.subarray(15));
  assert.equal(withCut[14], 0xff);
  assert.equal(shortenThermalTailFeed(withoutCut, 2)[14], 208);

  // Jamais moins que la distance au massicot, jamais plus que l'avance d'origine
  assert.equal(shortenThermalTailFeed(withCut, -5)[14], 180);
  assert.equal(shortenThermalTailFeed(withCut, 40)[14], 255);

  // Motif absent, ou présent seulement au milieu de l'image : flux inchangé
  assert.deepEqual(shortenThermalTailFeed(Buffer.from(raster), 2), Buffer.from(raster));
  const inImage = Buffer.concat([withCut, Buffer.alloc(100)]);
  assert.deepEqual(shortenThermalTailFeed(inImage, 2), inImage);
});

test('buildThermalJob protège le début de la tâche sans séparer les souches', () => {
  const a = Buffer.from([0x1b, 0x40, 0x01]);
  const b = Buffer.from([0x1b, 0x40, 0x02]);
  const job = buildThermalJob([a, b]);
  assert.equal(job.length, 1024 + 6);
  assert.ok(job.subarray(0, 1024).every((byte) => byte === 0));
  assert.deepEqual(job.subarray(1024), Buffer.concat([a, b]));
});

test('planWindowsThermalPage prend un format du pilote et réserve le sur-mesure au dernier recours', () => {
  const forms = parseWindowsPaperForms(
    JSON.stringify([
      { kind: 9, name: 'A4', widthMm: 210, heightMm: 297 },
      { kind: 258, name: '80 x 3276 mm', widthMm: 80, heightMm: 3276 },
      { kind: 256, name: '80 x 210 mm', widthMm: 80, heightMm: 210 },
      { kind: 257, name: '58 x 297 mm', widthMm: 58, heightMm: 297 },
      { kind: 0, name: 'invalide', widthMm: 80, heightMm: 250 },
    ]),
  );
  assert.equal(forms.length, 4);

  const short = planWindowsThermalPage(forms, 71, 90);
  assert.equal(short.form?.kind, 256);
  assert.equal(short.widthMm, 80);
  assert.equal(
    buildWindowsThermalPrintSettings(short, 2),
    'shrink,disable-auto-rotation,paperkind=256,2x',
  );
  // Ticket long : ni coupé à 210 mm, ni envoyé sur le rouleau 58 mm
  assert.equal(planWindowsThermalPage(forms, 71, 240).form?.kind, 258);

  const custom = planWindowsThermalPage([], 71, 40);
  assert.equal(custom.form, undefined);
  assert.ok(custom.heightMm > custom.widthMm);
  assert.equal(buildWindowsThermalPrintSettings(custom), 'shrink,disable-auto-rotation');
  assert.deepEqual(parseWindowsPaperForms('erreur PowerShell'), []);
});

test('withTimeout interrompt une attente bloquée et laisse passer le reste', async () => {
  assert.equal(await withTimeout(Promise.resolve('ok'), 1000, 'trop long'), 'ok');
  await assert.rejects(withTimeout(Promise.reject(new Error('panne')), 1000, 'trop long'), /panne/);
  await assert.rejects(withTimeout(new Promise(() => undefined), 20, 'trop long'), /trop long/);
});

test('SumatraPDF est le moteur par défaut sous Windows, GDI seulement sur demande', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const previous = process.env.LOGAPRINT_THERMAL_ENGINE;
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    delete process.env.LOGAPRINT_THERMAL_ENGINE;
    assert.equal(shouldUseWindowsGdiThermalEngine(), false);
    process.env.LOGAPRINT_THERMAL_ENGINE = 'electron';
    assert.equal(shouldUseWindowsGdiThermalEngine(), false);
    process.env.LOGAPRINT_THERMAL_ENGINE = 'gdi';
    assert.equal(shouldUseWindowsGdiThermalEngine(), true);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    if (previous === undefined) delete process.env.LOGAPRINT_THERMAL_ENGINE;
    else process.env.LOGAPRINT_THERMAL_ENGINE = previous;
  }
});

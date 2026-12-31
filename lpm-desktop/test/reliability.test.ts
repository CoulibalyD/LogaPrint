import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WorkstationConfigStore } from '../src/main/config-store';
import { AppLogger } from '../src/main/logger';
import { PerPrinterPrintQueue } from '../src/main/print-queue';
import { parseWindowsProbeJson, WINDOWS_PROBE_SCRIPT } from '../src/main/windows-printer-probe';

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

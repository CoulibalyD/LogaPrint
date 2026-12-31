import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { normalizeServerUrl, WorkstationConfigStore } from '../src/main/config-store';

test('normalise correctement les adresses serveur LAN HTTP/HTTPS', () => {
  assert.equal(normalizeServerUrl('192.168.1.50:3000'), 'http://192.168.1.50:3000');
  assert.equal(normalizeServerUrl('localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeServerUrl('serveur-lpm:8080/lpm/'), 'http://serveur-lpm:8080/lpm');
  assert.equal(normalizeServerUrl('http://192.168.1.50:3000/'), 'http://192.168.1.50:3000');
  assert.equal(normalizeServerUrl('https://lpm.officine.local/app/'), 'https://lpm.officine.local/app');
  assert.throws(() => normalizeServerUrl(''));
  assert.throws(() => normalizeServerUrl('ftp://192.168.1.50'));
  assert.throws(() => normalizeServerUrl('file:///C:/Windows/System32'));
  assert.throws(() => normalizeServerUrl('javascript:alert(1)'));
});

test('persiste la configuration et les surcharges imprimantes par poste physique', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpm-cfg-test-'));
  try {
    const seedPath = path.join(tmpDir, 'default-config.json');
    fs.writeFileSync(seedPath, JSON.stringify({ serverUrl: '192.168.1.100:3000' }), 'utf8');

    const store = new WorkstationConfigStore({
      storageDir: tmpDir,
      seedConfigPath: seedPath,
    });

    // Charge la valeur seed au premier démarrage
    assert.equal(store.load().serverUrl, 'http://192.168.1.100:3000');

    // Enregistre des surcharges imprimantes
    store.setPrinterOverride('THERMAL_80', 'EPSON TM-T20III');
    store.setPrinterOverride('A4', 'HP LaserJet M404');

    // Relit depuis un nouvel objet Store (simule redémarrage Windows)
    const reloaded = new WorkstationConfigStore({ storageDir: tmpDir }).load();
    assert.equal(reloaded.serverUrl, 'http://192.168.1.100:3000');
    assert.equal(reloaded.overrides.THERMAL_80, 'EPSON TM-T20III');
    assert.equal(reloaded.overrides.A4, 'HP LaserJet M404');

    // Remise en auto d'un seul format
    const store2 = new WorkstationConfigStore({ storageDir: tmpDir });
    store2.setPrinterOverride('THERMAL_80', null);
    assert.equal(store2.load().overrides.THERMAL_80, undefined);
    assert.equal(store2.load().overrides.A4, 'HP LaserJet M404');

    // Réinitialisation complète
    store2.resetPrinterOverrides();
    assert.deepEqual(store2.load().overrides, {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

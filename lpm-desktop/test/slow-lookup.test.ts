import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SlowLookup } from '../src/main/slow-lookup';
import {
  chooseProbeRefresh,
  clearWindowsProbeCache,
  probeWindowsPrinters,
} from '../src/main/windows-printer-probe';
import {
  clearWindowsPaperFormsCache,
  getWindowsPaperForms,
} from '../src/main/windows-thermal-printer';

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const MINUTE = 60_000;

/** Lecture pilotée à la main, avec une attente maximale très courte pour les tests. */
function makeLookup() {
  const clock = { now: 1_000_000 };
  const pending: Array<{ resolve: (v: string) => void; reject: () => void }> = [];
  const lookup = new SlowLookup<string>(
    () => new Promise((resolve, reject) => pending.push({ resolve, reject: () => reject(new Error('échec')) })),
    { ttlMs: 30 * MINUTE, now: () => clock.now, firstWaitMs: 40, waitAfterFailureMs: 10 },
  );
  return { clock, pending, lookup };
}

test('SlowLookup : une valeur ancienne sert tout de suite, puis est relue une seule fois en arrière-plan', async () => {
  const { clock, pending, lookup } = makeLookup();
  const first = lookup.get();
  pending[0].resolve('v1');
  assert.equal(await first, 'v1');

  clock.now += 29 * MINUTE;
  assert.equal(await lookup.get(), 'v1');
  assert.equal(pending.length, 1);

  clock.now += 2 * MINUTE;
  assert.equal(await lookup.get(), 'v1');
  assert.equal(await lookup.get(), 'v1');
  assert.equal(pending.length, 2);
  pending[1].resolve('v2');
  await settle();
  assert.equal(await lookup.get(), 'v2');
  assert.equal(pending.length, 2);
});

test('SlowLookup : un échec n’est pas retenté à chaque ticket', async () => {
  const { clock, pending, lookup } = makeLookup();
  const first = lookup.get();
  pending[0].reject();
  assert.equal(await first, undefined);
  for (let i = 0; i < 5; i++) assert.equal(await lookup.get(), undefined);
  assert.equal(pending.length, 1);

  clock.now += 6 * MINUTE;
  const retry = lookup.get();
  assert.equal(pending.length, 2);
  pending[1].resolve('v1');
  assert.equal(await retry, 'v1');

  // Une relecture ratée garde la dernière valeur connue
  clock.now += 31 * MINUTE;
  assert.equal(await lookup.get(), 'v1');
  pending[2].reject();
  await settle();
  assert.equal(await lookup.get(), 'v1');
  assert.equal(pending.length, 3);
});

test('SlowLookup : le ticket n’attend pas une lecture bloquée, dont le résultat sert ensuite', async () => {
  const { pending, lookup } = makeLookup();
  const elapsed = async () => {
    const startedAt = performance.now();
    assert.equal(await lookup.get(), undefined);
    return performance.now() - startedAt;
  };
  assert.ok((await elapsed()) >= 35);
  // Les tickets suivants n'attendent pas de nouveau la durée complète
  assert.ok((await elapsed()) < 35);
  assert.equal(pending.length, 1);
  pending[0].resolve('tardif');
  await settle();
  assert.equal(await lookup.get(), 'tardif');
  assert.equal(pending.length, 1);
});

test('SlowLookup : force relit même après un échec, et clear ignore les lectures en cours', async () => {
  const { pending, lookup } = makeLookup();
  const first = lookup.get();
  pending[0].reject();
  await first;
  const forced = lookup.get('force');
  pending[1].resolve('v1');
  assert.equal(await forced, 'v1');

  const old = lookup.get('force');
  lookup.clear();
  pending[2].resolve('périmé');
  await old;
  assert.equal(lookup.peek(), undefined);
});

test('chooseProbeRefresh n’attend que pour une imprimante jamais vue', () => {
  const info = (name: string) => [name.toLowerCase(), { name }] as const;
  const known = {
    printers: new Map([info('POS-80'), info('HP LaserJet'), info('Masquée')]),
    listedNames: new Set(['pos-80', 'hp laserjet']),
  };
  assert.equal(chooseProbeRefresh(undefined, ['POS-80']), undefined);
  // « Masquée » est décrite par Windows mais pas listée : elle ne doit rien relancer
  assert.equal(chooseProbeRefresh(known, [' hp laserjet', 'POS-80']), undefined);
  assert.equal(chooseProbeRefresh(known, ['POS-80']), 'background');
  assert.equal(chooseProbeRefresh(known, ['POS-80', 'HP LaserJet', 'Masquée']), 'background');
  assert.equal(chooseProbeRefresh(known, ['POS-80', 'HP LaserJet', 'POS-80 (Copie 1)']), 'wait');
});

test(
  'Lectures Windows avec un faux PowerShell : un échec ne relance pas PowerShell à chaque ticket',
  { skip: process.platform === 'win32' },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logaprint-powershell-test-'));
    const answer = path.join(dir, 'reponse');
    const calls = path.join(dir, 'appels');
    fs.writeFileSync(
      path.join(dir, 'powershell.exe'),
      `#!/bin/sh\necho x >> '${calls}'\n[ -f '${answer}' ] || exit 1\ncat '${answer}'\n`,
      { mode: 0o755 },
    );
    const callCount = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').length - 1 : 0);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const initialPath = process.env.PATH;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    process.env.PATH = `${dir}${path.delimiter}${initialPath}`;
    clearWindowsProbeCache();
    clearWindowsPaperFormsCache();
    try {
      // 1. PowerShell échoue : une seule tentative par lecture, quel que soit le nombre de tickets
      for (let i = 0; i < 4; i++) {
        assert.equal((await probeWindowsPrinters({ printerNames: ['POS-80'] })).size, 0);
        assert.deepEqual(await getWindowsPaperForms('POS-80'), []);
      }
      assert.equal(callCount(), 2);

      // 2. Il répond de nouveau : lu une fois, puis servi depuis la mémoire
      clearWindowsProbeCache();
      fs.writeFileSync(answer, '[{"name":"POS-80","driverName":"POS-80","paperWidthMm":80,"paperHeightMm":210}]');
      for (let i = 0; i < 4; i++) {
        const printers = await probeWindowsPrinters({ printerNames: ['POS-80'] });
        assert.equal(printers.get('pos-80')?.paperWidthMm, 80);
      }
      assert.equal(callCount(), 3);

      // 3. « [] » est une vraie réponse du pilote : gardée, pas retentée
      clearWindowsPaperFormsCache();
      fs.writeFileSync(answer, '[]');
      for (let i = 0; i < 4; i++) assert.deepEqual(await getWindowsPaperForms('POS-80'), []);
      assert.equal(callCount(), 4);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      process.env.PATH = initialPath;
      clearWindowsProbeCache();
      clearWindowsPaperFormsCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

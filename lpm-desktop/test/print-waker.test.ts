import assert from 'node:assert/strict';
import test from 'node:test';
import { PrintWaker } from '../src/main/print-waker';
import { StepTimer } from '../src/main/step-timer';

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('StepTimer attribue le temps à chaque étape et cumule les souches', () => {
  let now = 0;
  const timer = new StepTimer(() => now);
  now = 12.4;
  timer.mark('window');
  now = 100;
  timer.mark('pdf');
  now = 130;
  timer.mark('window');
  now = 135;
  assert.deepEqual(timer.steps(), { window: 42, pdf: 88 });
  assert.equal(timer.totalMs(), 135);
});

test('PrintWaker réveille après une pause, une seule fois, et jamais juste après une impression', async () => {
  let now = 1_000_000;
  let wakes = 0;
  let finish: () => void = () => undefined;
  const logs: string[] = [];
  const waker = new PrintWaker({
    now: () => now,
    wake: () => {
      wakes += 1;
      return new Promise<void>((resolve) => (finish = resolve));
    },
    logger: { info: (m) => void logs.push(m), warn: (m) => void logs.push(`WARN ${m}`) },
  });

  assert.equal(waker.request(), 'started');
  assert.equal(waker.request(), 'running');
  finish();
  await settle();
  assert.equal(waker.request(), 'not-needed');

  now += 31_000;
  waker.noteActivity();
  now += 29_000;
  assert.equal(waker.request(), 'not-needed');
  now += 2_000;
  assert.equal(waker.request(), 'started');
  finish();
  await settle();
  assert.equal(wakes, 2);
  assert.deepEqual(logs, ['Réveil avant impression', 'Réveil avant impression']);
});

test('PrintWaker : un réveil raté est journalisé et le suivant reste possible', async () => {
  const warnings: Array<Record<string, unknown> | undefined> = [];
  let wakes = 0;
  const waker = new PrintWaker({
    wake: async () => {
      wakes += 1;
      throw new Error('cupsfilter introuvable');
    },
    logger: { info: () => undefined, warn: (_message, meta) => void warnings.push(meta) },
  });

  assert.equal(waker.request(), 'started');
  await settle();
  assert.equal(warnings[0]?.error, 'cupsfilter introuvable');
  assert.equal(waker.request(), 'started');
  await settle();
  assert.equal(wakes, 2);
});

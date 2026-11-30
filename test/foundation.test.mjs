import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { validateManifest } from '@soundbase/plugin-contract';
import { SimulatedAnalyzer } from './fixtures/simulated-analyzer.mjs';

test('the SDK validates the PROMAX ATLAS manifest for network devices', async () => {
  const manifest = JSON.parse(await readFile(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
  const { ok, errors } = validateManifest(manifest);

  assert.ok(ok, JSON.stringify(errors));
  assert.equal(manifest.name, 'PROMAX ATLAS');
  assert.equal(manifest.products[0].deviceTypeId, 'plugin:atlas-plugin/atlas-ng');
  assert.equal(manifest.products[0].model.displayName, 'PROMAX ATLAS');
  assert.ok(manifest.deviceConfigFields.some(({ id, required }) => id === 'host' && required));
  const { light, dark } = manifest.products[0].manufacturer.logo;
  assert.notEqual(light, dark);
  for (const logo of [light, dark]) {
    const svg = await readFile(new URL(`../${logo}`, import.meta.url), 'utf8');
    assert.match(svg, /^<svg\b/);
  }
});

test('the configured frequency axis places the peak at 520 MHz and the sweep stops', { timeout: 2_000 }, async (t) => {
  const analyzer = new SimulatedAnalyzer();
  t.after(() => analyzer.close());
  const config = await analyzer.applyConfig({ startHz: 510e6, stopHz: 530e6 });
  let count = 0;
  const trace = await new Promise((resolve, reject) => {
    analyzer.startSweep((amplitudes) => {
      count += 1;
      resolve(amplitudes);
    }).catch(reject);
  });

  await analyzer.stopSweep();
  const peak = Math.max(...trace);
  const stepHz = (config.stopHz - config.startHz) / (config.pointCount - 1);
  assert.equal(trace.length, config.pointCount);
  assert.equal(peak, -48);
  assert.equal(config.startHz + trace.indexOf(peak) * stepHz, 520e6);
  await delay(config.resolved.sweepTimeMs * 2);
  assert.equal(count, 1);
});

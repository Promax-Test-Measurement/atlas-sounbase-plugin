import assert from 'node:assert/strict';
import test from 'node:test';
import { AtlasSpectrumAdapter } from '../dist/soundbase/soundbase-adapter.js';
import { joinSegmentTraces, planSegmentedSweep } from '../dist/atlas/segmented.js';
import { ensureSpectrumMode, readReadyTrace } from '../dist/atlas/spectrum.js';
import { graph, host, mockAtlas } from './fixtures/mock-atlas.mjs';

test('enters Spectrum Analyzer from the menu, reads a trace, and stays in that mode', async (t) => {
  const device = mockAtlas(t);

  await ensureSpectrumMode(host);
  assert.deepEqual(await readReadyTrace(host, { unit: 'dBm' }), {
    startHz: 2_400_000_000, stopHz: 2_500_000_000, unit: 'dBm', amplitudes: [-80, -60, -70],
  });
  assert.deepEqual(device.commands, [
    'get MODE', 'set MODE SPECTRUM_ANALYZER', 'get MODE', 'get SPECTRUM_GRAPH',
  ]);
  assert.equal(device.mode(), 'SPECTRUM_ANALYZER');
});

test('uses Spectrum Analyzer mode when the ATLAS is already in it', async (t) => {
  const device = mockAtlas(t, { initialMode: 'SPECTRUM_ANALYZER' });
  await ensureSpectrumMode(host);
  await readReadyTrace(host, { unit: 'dBm' });
  assert.deepEqual(device.commands, ['get MODE', 'get SPECTRUM_GRAPH']);
});

test('returns to the menu from another mode and waits for the first trace', async (t) => {
  const device = mockAtlas(t, { initialMode: 'TV_ANALYZER', transientGraphError: true });
  await ensureSpectrumMode(host);
  await readReadyTrace(host, { unit: 'dBm' });
  assert.deepEqual(device.commands, [
    'get MODE', 'set MODE MAIN', 'get MODE',
    'set MODE SPECTRUM_ANALYZER', 'get MODE', 'get SPECTRUM_GRAPH', 'get SPECTRUM_GRAPH',
  ]);
  assert.equal(device.mode(), 'SPECTRUM_ANALYZER');
});

test('rejects invalid samples and stays in Spectrum Analyzer mode', async (t) => {
  const device = mockAtlas(t, { spectrum: { ...graph, GRAPH: [-80, null] } });
  await ensureSpectrumMode(host);
  await assert.rejects(readReadyTrace(host, { unit: 'dBm' }), /valid amplitude samples/);
  assert.equal(device.mode(), 'SPECTRUM_ANALYZER');
});

test('rejects other device families when opening a Live Scan adapter', async (t) => {
  const device = mockAtlas(t, { model: 'TV EXPLORER NG', family: 'TV Explorer' });
  const adapter = new AtlasSpectrumAdapter(host);
  await assert.rejects(adapter.open(), /PROMAX ATLAS family/);
  assert.deepEqual(device.commands, ['get EQUIPMENT']);
});

test('reports when an ATLAS model rejects Spectrum Analyzer mode', async (t) => {
  const device = mockAtlas(t, { model: 'ATLaS IP', supportsSpectrum: false });
  await assert.rejects(ensureSpectrumMode(host), /does not support enabling Spectrum Analyzer mode/);
  assert.equal(device.mode(), 'MAIN');
});

test('reports firmware and accepts dBm traces when PREF_UNITS is unavailable', async (t) => {
  mockAtlas(t, { supportsPowerUnits: false });
  const warnings = [];
  const adapter = new AtlasSpectrumAdapter(host, undefined, (message) => warnings.push(message));
  assert.equal((await adapter.open()).identity.firmware, '4.5.1');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /firmware 4\.5\.1.*validated list \(4\.5\.4\)/);
  assert.equal((await adapter.applyConfig()).pointCount, graph.GRAPH.length);
});

test('skips the firmware warning for validated or unreported firmware', async (t) => {
  for (const firmware of ['4.5.4', null]) {
    await t.test(firmware ?? 'unreported firmware', async (subtest) => {
      mockAtlas(subtest, { firmware });
      const adapter = new AtlasSpectrumAdapter(host, undefined, (message) => assert.fail(message));
      assert.equal((await adapter.open()).identity.firmware, firmware ?? undefined);
    });
  }
});

test('keeps Auto when active and allows selecting a manual step', async (t) => {
  const device = mockAtlas(t, { initialAutomaticAttenuation: true });
  const adapter = new AtlasSpectrumAdapter(host);
  const { capabilities } = await adapter.open();
  assert.equal(capabilities.controls.find(({ id }) => id === 'attenuation').default, 'auto');
  assert.equal((await adapter.applyConfig({ controls: { attenuation: 'auto' } })).controls.attenuation, 'auto');
  assert.equal((await adapter.applyConfig({ controls: { attenuation: '10' } })).controls.attenuation, '10');
  await assert.rejects(adapter.applyConfig({ controls: { attenuation: 'auto' } }), /Enable Auto attenuation on the ATLAS/);
  assert.deepEqual(device.commands.filter((command) => command.startsWith('set ATTENUATION_SCALE')), [
    'set ATTENUATION_SCALE 2',
  ]);
});

test('preserves peaks when joining uneven segments and rejects gaps', () => {
  const span = { startHz: 500e6, stopHz: 510e6 };
  const unit = 'dBm';
  const left = { startHz: 500e6, stopHz: 505e6, unit, amplitudes: [-80, -40] };
  const right = { startHz: 505e6, stopHz: 510e6, unit, amplitudes: [-75, -55, -70] };
  assert.deepEqual(joinSegmentTraces([left, right], span, unit), {
    ...span, unit, amplitudes: [-80, -40, -40, -55, -55],
  });
  assert.throws(() => joinSegmentTraces([left, { ...right, startHz: 506e6 }], span, unit), /cover the full band/);
  const { segments } = planSegmentedSweep({ startHz: 5e6, stopHz: 6e9 }, 40);
  assert.equal(segments.length, 8);
  assert.equal(segments.at(-1).stopHz, 6e9);
  assert.ok(segments.slice(1).every(({ startHz }, i) => startHz === segments[i].stopHz));
});

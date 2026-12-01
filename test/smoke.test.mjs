import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { graph, host, mockAtlas } from './fixtures/mock-atlas.mjs';

test('Live Scan discovers the ATLAS and controls its sweep and attenuation', { timeout: 12_000 }, async (t) => {
  const port = 3222;
  const atlas = mockAtlas(t, { spectrum: { ...graph, UNITS: 'dBuV' }, port });
  const { default: runtime } = await import('../main.js');
  const plugin = await runtime;
  t.after(() => plugin.close());
  async function request(path, status = 200, method = 'GET', body) {
    const token = process.env.SB_PLUGIN_TOKEN;
    const headers = new Headers();
    if (token) headers.set('authorization', `Bearer ${token}`);
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await fetch(new URL(path, plugin.url), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path} — ${text}`);
    return text ? JSON.parse(text) : undefined;
  }

  assert.equal((await request('/health')).ok, true);
  const info = await request('/info');
  assert.equal(info.id, 'atlas-plugin');
  assert.equal(info.name, 'PROMAX ATLAS');
  await request('/config', 204, 'PUT', { values: {} });
  assert.deepEqual((await request('/devices')).devices, []);
  const added = await request('/devices', 201, 'POST', {
    product: 'plugin:atlas-plugin/atlas-ng', config: { host, port },
  });
  const device = `/devices/${encodeURIComponent(added.device.id)}`;
  const configured = await request(`${device}/configuration`, 200, 'POST', {
    startHz: 500e6,
    stopHz: 540e6,
  });
  assert.equal(configured.startHz, 500e6);
  assert.ok(Math.abs(configured.stepHz - 40e6 / graph.GRAPH.length) < 1e-6);
  const { devices: [opened] } = await request('/devices');
  const mode = opened.capabilities.controls.find(({ id }) => id === 'sweepMode');
  assert.equal(mode.label, 'Sweep mode');
  assert.deepEqual(mode.choices.map(({ label }) => label), ['Fast', 'High resolution']);
  const attenuation = opened.capabilities.controls.find(({ id }) => id === 'attenuation');
  assert.equal(attenuation.label, 'Input attenuation');
  assert.equal(attenuation.default, '10');
  assert.deepEqual(attenuation.choices.map(({ id }) => id), ['0', '5', '10', '20', '40']);
  assert.equal(configured.controls.attenuation, '10');
  assert.deepEqual(atlas.commands.filter((command) => command.startsWith('set ATTENUATION_SCALE')), []);
  await request(`${device}/sweep/start`, 200, 'POST');
  const trace = await request(`${device}/trace?sinceSweepId=0`);
  assert.equal(trace.startHz, configured.startHz);
  assert.equal(trace.stopHz, configured.stopHz);
  assert.equal(trace.amplitudesDbm.length, configured.pointCount);
  assert.ok(trace.sweepId > 0);
  assert.equal(trace.unit, 'dBm');
  assert.deepEqual(trace.amplitudesDbm, graph.GRAPH);

  const automatic = await request(`${device}/configuration`, 503, 'POST', { controls: { attenuation: 'auto' } });
  assert.match(automatic.detail, /Enable Auto attenuation on the ATLAS/);
  const manual = await request(`${device}/configuration`, 200, 'POST', { controls: { attenuation: 18 } });
  assert.equal(manual.controls.attenuation, '20');

  const retuned = await request(`${device}/configuration`, 200, 'POST', { centerHz: 582e6, spanHz: 224e6 });
  assert.equal(retuned.startHz, 470e6);
  assert.ok(Math.abs(retuned.stepHz - 224e6 / graph.GRAPH.length) < 1e-6);
  const readAt = async (startHz, since) => {
    let next;
    for (let attempt = 0; attempt < 3; attempt++) {
      next = await request(`${device}/trace?sinceSweepId=${since}`);
      if (next.sweepId > since && next.startHz === startHz) return next;
      since = next.sweepId;
    }
    assert.fail(`The API did not deliver a new trace for ${startHz} Hz.`);
  };
  const retunedTrace = await readAt(retuned.startHz, trace.sweepId);
  assert.equal(retunedTrace.stopHz, retuned.stopHz);

  atlas.corruptNextSpanTrace();
  const failed = await request(`${device}/configuration`, 503, 'POST', {
    startHz: 600e6, stopHz: 644e6, controls: { attenuation: '5' },
  });
  assert.match(failed.detail, /valid amplitude samples/);
  assert.deepEqual(await request(`${device}/configuration`), retuned);
  assert.deepEqual(atlas.commands.filter((command) => command.startsWith('set ATTENUATION_SCALE')), [
    'set ATTENUATION_SCALE 3',
  ]);

  atlas.rejectAttenuation();
  const rejected = await request(`${device}/configuration`, 503, 'POST', {
    startHz: 600e6, stopHz: 644e6, controls: { attenuation: '5' },
  });
  assert.match(rejected.detail, /rejected ATTENUATION_SCALE/);
  assert.deepEqual(await request(`${device}/configuration`), retuned);
  assert.deepEqual(atlas.commands.filter((command) => command.startsWith('set ATTENUATION_SCALE')), [
    'set ATTENUATION_SCALE 3', 'set ATTENUATION_SCALE 1', 'set ATTENUATION_SCALE 3',
  ]);
  atlas.setSpectrum({
    ...graph,
    SPAN: { START: { VALUE: 470, UNITS: 'MHz' }, STOP: { VALUE: 694, UNITS: 'MHz' } },
    GRAPH: [-80, -59, -70],
  });
  const recovered = await readAt(retuned.startHz, retunedTrace.sweepId);
  assert.equal(recovered.stopHz, retuned.stopHz);
  assert.equal(atlas.commands.filter((command) => command === 'set PREF_UNITS dBm').length, 1);

  const spanWritesBeforeExternalChange = atlas.commands.filter((command) => command === 'set SPECTRUM').length;
  atlas.setSpectrum({
    ...graph,
    SPAN: { ...graph.SPAN, START: { VALUE: 2_410, UNITS: 'MHz' } },
    UNITS: 'dBmV',
    GRAPH: [-75, -65, -70],
  });
  await delay(350);
  assert.equal(atlas.commands.filter((command) => command === 'set SPECTRUM').length, spanWritesBeforeExternalChange);
  const lastValid = await request(`${device}/trace?sinceSweepId=0`);
  assert.equal(lastValid.sweepId, recovered.sweepId);
  assert.equal(lastValid.startHz, retuned.startHz);
  assert.equal(lastValid.stopHz, retuned.stopHz);

  const next = await readAt(retuned.startHz, lastValid.sweepId);
  assert.equal(next.stopHz, retuned.stopHz);
  assert.equal(next.unit, 'dBm');
  assert.deepEqual(next.amplitudesDbm, [-75, -65, -70]);
  assert.deepEqual(await request(`${device}/configuration`), retuned);
  assert.equal(atlas.commands.filter((command) => command === 'set SPECTRUM').length, spanWritesBeforeExternalChange + 1);
  assert.equal(atlas.commands.filter((command) => command === 'set PREF_UNITS dBm').length, 2);

  const stopped = await request(`${device}/sweep/stop`, 200, 'POST');
  assert.equal(stopped.sweeping, false);
  atlas.setSpectrum({ ...graph, GRAPH: next.amplitudesDbm });
  await delay(250);
  assert.equal((await request(`${device}/trace`)).sweepId, stopped.sweepId);
  assert.equal(atlas.commands.filter((command) => command === 'set SPECTRUM').length, spanWritesBeforeExternalChange + 1);

  const addresses = `invalid address, ${host}:${port}; ${host}:${port}`;
  await request('/config', 204, 'PUT', { values: { addresses } });
  const found = (await request('/devices')).devices.filter(({ discovered }) => discovered);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].transport, { kind: 'network', host, port });
  const discovered = `/devices/${encodeURIComponent(found[0].id)}`;
  const wide = await request(`${discovered}/configuration`, 200, 'POST', {
    startHz: 500e6, stopHz: 900e6,
    controls: { sweepMode: 'segmented', segmentMHz: 40 },
  });
  assert.equal(wide.controls.segmentMHz, 40);
  assert.deepEqual(wide.resolved, { segmentCount: 8, segmentWidthHz: 50e6, sweepTimeMs: 12_000 });
  const sweepNotice = async () => {
    const { devices } = await request('/devices');
    return devices.find(({ id }) => id === found[0].id).status.warnings?.find(({ id }) => id === 'sweep-estimate');
  };
  assert.deepEqual(await sweepNotice(), {
    id: 'sweep-estimate', severity: 'info',
    message: 'High resolution uses 8 segments up to 50 MHz wide. Estimated sweep time is 12 s.',
  });

  const segmented = await request(`${discovered}/configuration`, 200, 'POST', {
    startHz: 500e6, stopHz: 580e6,
    controls: { sweepMode: 'segmented', segmentMHz: 40 },
  });
  assert.equal(segmented.controls.sweepMode, 'segmented');
  assert.equal(segmented.pointCount, 6);
  assert.deepEqual(segmented.resolved, { segmentCount: 2, segmentWidthHz: 40e6, sweepTimeMs: 3_000 });
  await request(`${discovered}/sweep/start`, 200, 'POST');
  const joined = await request(`${discovered}/trace?sinceSweepId=0`);
  assert.ok(joined.sweepId > 0);
  assert.equal(joined.startHz, 500e6);
  assert.equal(joined.stopHz, segmented.stopHz);
  assert.deepEqual(joined.amplitudesDbm, [-75, -65, -70, -75, -65, -70]);
  const busy = await request(`${device}/configuration`, 503, 'POST', { startHz: 600e6, stopHz: 640e6 });
  assert.match(busy.detail, /Another Live Scan entry is already sweeping/);

  await request(`${discovered}/sweep/stop`, 200, 'POST');
  const fast = await request(`${discovered}/configuration`, 200, 'POST', { controls: { sweepMode: 'fast' } });
  assert.equal(fast.startHz, 500e6);
  assert.equal(fast.pointCount, 3);
  assert.equal(fast.resolved, undefined);
  assert.equal(await sweepNotice(), undefined);
  assert.equal(atlas.mode(), 'SPECTRUM_ANALYZER');
});

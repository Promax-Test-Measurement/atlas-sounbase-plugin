import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { graph, host, mockAtlas } from './fixtures/mock-atlas.mjs';

test('Live Scan reconnects to the same ATLAS and stops recovery on request', { timeout: 20_000 }, async (t) => {
  const atlas = mockAtlas(t);
  const { default: startup } = await import('../main.js');
  const plugin = await startup;
  t.after(() => plugin.close());

  async function request(path, method = 'GET', data, status = 200) {
    const headers = new Headers();
    if (process.env.SB_PLUGIN_TOKEN) headers.set('authorization', `Bearer ${process.env.SB_PLUGIN_TOKEN}`);
    if (data !== undefined) headers.set('content-type', 'application/json');
    const response = await fetch(new URL(path, plugin.url), {
      method, headers, body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(7_000),
    });
    const body = await response.text();
    assert.equal(response.status, status, `${method} ${path} — ${body}`);
    return body ? JSON.parse(body) : undefined;
  }

  const { device } = await request('/devices', 'POST', {
    product: 'plugin:atlas-plugin/atlas-ng', config: { host },
  }, 201);
  const endpoint = `/devices/${encodeURIComponent(device.id)}`;

  async function deviceStatus() {
    return (await request('/devices')).devices.find(({ id }) => id === device.id).status;
  }

  async function waitForStatus(predicate) {
    const deadline = performance.now() + 4_000;
    while (performance.now() < deadline) {
      const status = await deviceStatus();
      if (predicate(status)) return status;
      await delay(25);
    }
    assert.fail('The device did not reach the expected status.');
  }

  const isReconnecting = (status) => status.warnings?.some(({ id }) => id === 'reconnecting');
  const start = () => request(`${endpoint}/sweep/start`, 'POST');
  const stop = () => request(`${endpoint}/sweep/stop`, 'POST');
  const traceAfter = (previous) => request(`${endpoint}/trace?sinceSweepId=${previous}`);

  const initial = await request(`${endpoint}/configuration`, 'POST', { startHz: 500e6, stopHz: 540e6 });
  await start();
  const first = await traceAfter(0);
  assert.ok(first.sweepId > 0);
  atlas.disconnect();
  const offline = await waitForStatus(isReconnecting);
  assert.match(offline.warnings.find(({ id }) => id === 'reconnecting').message, /trace.*before the connection was lost/i);
  const last = await traceAfter(0);
  assert.equal((await traceAfter(0)).sweepId, last.sweepId);
  const refused = await request(`${endpoint}/configuration`, 'POST', { startHz: 600e6, stopHz: 640e6 }, 503);
  assert.match(refused.detail, /reconnecting/);

  atlas.setSpectrum({ ...graph, UNITS: 'dBuV', GRAPH: [-87, -52, -79] });
  const resumeCommands = atlas.commands.length;
  atlas.reconnect({ mode: 'MAIN' });
  const resumed = await traceAfter(last.sweepId);
  assert.ok(resumed.sweepId > last.sweepId);
  assert.equal(resumed.startHz, initial.startHz);
  assert.equal(resumed.stopHz, initial.stopHz);
  assert.equal(resumed.unit, 'dBm');
  assert.deepEqual(resumed.amplitudesDbm, [-87, -52, -79]);
  assert.equal(atlas.commands[resumeCommands], 'get EQUIPMENT');
  assert.ok(atlas.commands.slice(resumeCommands).includes('set MODE SPECTRUM_ANALYZER'));
  assert.ok(atlas.commands.slice(resumeCommands).includes('set PREF_UNITS dBm'));
  assert.equal(isReconnecting(await deviceStatus()), undefined);
  await stop();

  const segmented = await request(`${endpoint}/configuration`, 'POST', {
    startHz: 500e6, stopHz: 580e6, controls: { sweepMode: 'segmented', segmentMHz: 40 },
  });
  await start();
  const full = await traceAfter(resumed.sweepId);
  assert.equal(full.pointCount, segmented.pointCount);
  atlas.disconnect();
  const interrupted = await waitForStatus(isReconnecting);
  assert.ok(interrupted.warnings.some(({ id }) => id === 'sweep-estimate'));
  const stopped = await stop();
  assert.equal(stopped.sweeping, false);
  assert.equal(isReconnecting(await deviceStatus()), false);
  const attemptsAfterStop = atlas.connectionAttempts();
  await delay(1_100);
  assert.equal(atlas.connectionAttempts(), attemptsAfterStop);

  atlas.reconnect();
  await start();
  const restarted = await traceAfter(stopped.sweepId);
  assert.ok(restarted.sweepId > stopped.sweepId);
  assert.equal(restarted.pointCount, segmented.pointCount);
  assert.equal(restarted.stopHz, segmented.stopHz);

  atlas.disconnect();
  await waitForStatus(isReconnecting);
  const replacementCommands = atlas.commands.length;
  atlas.reconnect({ mode: 'MAIN', serialNumber: '000000002' });
  const failed = await waitForStatus(({ status }) => status === 'failed');
  assert.match(failed.message, /different ATLAS/);
  assert.deepEqual(atlas.commands.slice(replacementCommands), ['get EQUIPMENT']);
  assert.equal(atlas.mode(), 'MAIN');
  assert.equal((await traceAfter(0)).sweepId, restarted.sweepId);
});

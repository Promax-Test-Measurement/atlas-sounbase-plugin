import assert from 'node:assert/strict';
import net from 'node:net';
import { Duplex } from 'node:stream';
import test from 'node:test';
import { describeAtlas, identifyAtlas } from '../dist/atlas/identify.js';
import { discoverAtlasDevices } from '../dist/soundbase/discover.js';
import { host, mockAtlas } from './fixtures/mock-atlas.mjs';

const address = '192.0.2.10';
const fields = { TRADEMARK: 'PROMAX', FAMILY: 'ATLaS', MODEL_NAME: 'ATLaS NG 6G', SN: '000000001' };

function mockDevice(t, sendReply) {
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      done();
      sendReply(this, chunk.toString('utf8'));
    },
  });
  t.mock.method(net, 'createConnection', (options) => {
    assert.deepEqual(options, { host: address, port: 2222, noDelay: true });
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  });
  return socket;
}

test('sends EQUIPMENT and reads a fragmented identity reply', async (t) => {
  let request;
  const socket = mockDevice(t, (peer, sent) => {
    request = sent;
    const reply = JSON.stringify([{ result: 0, param: fields }]);
    peer.push(reply.slice(0, 20));
    setImmediate(() => peer.push(reply.slice(20)));
  });

  assert.deepEqual(await identifyAtlas(address), {
    manufacturer: 'PROMAX', model: 'ATLaS NG 6G', serialNumber: '000000001',
  });
  assert.ok(request.endsWith('\r\n'));
  assert.deepEqual(JSON.parse(request), [{ get: { EQUIPMENT: null } }]);
  assert.ok(socket.destroyed);
});

test('accepts the params field from the protocol overview', async (t) => {
  mockDevice(t, (peer) => peer.push(JSON.stringify([{ result: 0, params: fields }])));
  assert.equal((await identifyAtlas(address)).serialNumber, fields.SN);
});

test('uses the reported family and keeps the model name', async (t) => {
  const param = { ...fields, FAMILY: '  atlas  ', MODEL_NAME: 'Lab variant' };
  mockDevice(t, (peer) => peer.push(JSON.stringify([{ result: 0, param }])));
  assert.equal((await identifyAtlas(address)).model, param.MODEL_NAME);
});

test('discovers the ATLAS IP when firmware omits the family', async (t) => {
  const param = { ...fields, FAMILY: undefined, MODEL_NAME: 'ATLaS IP' };
  mockDevice(t, (peer) => peer.push(JSON.stringify([{ result: 0, param }])));
  const devices = await discoverAtlasDevices(address);
  assert.equal(devices.length, 1);
  assert.equal(devices[0].name, `ATLaS IP (${address}:2222)`);
});

test('ignores devices outside the PROMAX ATLAS family', async (t) => {
  const devices = [
    { ...fields, FAMILY: 'TV Explorer', MODEL_NAME: 'TV EXPLORER NG' },
    { ...fields, FAMILY: 'TV Explorer', MODEL_NAME: 'ATLAS NG' },
    { ...fields, TRADEMARK: 'Other manufacturer' },
    { ...fields, FAMILY: undefined, MODEL_NAME: 'ATLASCOPE' },
  ];
  for (const param of devices) {
    await t.test(JSON.stringify(param), async (subtest) => {
      const socket = mockDevice(subtest, (peer) => peer.push(JSON.stringify([{ result: 0, param }])));
      assert.deepEqual(await discoverAtlasDevices(address), []);
      assert.ok(socket.destroyed);
    });
  }
});

test('rejects a truncated reply when the connection closes', async (t) => {
  mockDevice(t, (peer) => {
    peer.push('[{"result":0');
    peer.push(null);
  });
  await assert.rejects(identifyAtlas(address), /full reply/);
});

test('closes the connection when the instrument does not reply', async (t) => {
  const socket = mockDevice(t, () => {});
  await assert.rejects(identifyAtlas(address, 25), /Timed out waiting/);
  assert.ok(socket.destroyed);
});

test('identifies the ATLAS when firmware does not answer RELEASE', async (t) => {
  mockAtlas(t, { firmware: null });
  assert.deepEqual(await describeAtlas(host), {
    manufacturer: 'PROMAX', model: 'ATLaS NG 6G', serialNumber: '000000001',
  });
});

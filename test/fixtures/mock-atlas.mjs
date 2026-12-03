import assert from 'node:assert/strict';
import net from 'node:net';
import { Duplex } from 'node:stream';

export const host = '192.0.2.10';
export const graph = {
  SPAN: { START: { VALUE: 2_400, UNITS: 'MHz' }, STOP: { VALUE: 2_500_000, UNITS: 'kHz' } },
  UNITS: 'dBm',
  GRAPH: [-80, -60, -70],
};

export function mockAtlas(t, {
  initialMode = 'MAIN', transientGraphError = false, spectrum = graph, model = 'ATLaS NG 6G', firmware = '4.5.1',
  family = 'ATLaS', supportsSpectrum = true, supportsPowerUnits = true,
  initialAutomaticAttenuation = false, port = 2222,
} = {}) {
  const commands = [];
  let connectionAttempts = 0;
  let online = true;
  let serialNumber = '000000001';
  let mode = initialMode;
  let rejectNextGraph = transientGraphError;
  let currentSpectrum = spectrum;
  let configuredSpan = spectrum.SPAN;
  let configuredUnit = spectrum.UNITS;
  let staleGraphReads = 0;
  let staleUnitReads = 0;
  let corruptNextSpan = false;
  let corruptCurrentSpan = false;
  const attenuationSteps = [0, 5, 10, 20, 40];
  let attenuationScale = 2;
  let automaticAttenuation = initialAutomaticAttenuation;
  let rejectNextAttenuation = false;

  function replyTo({ get, set }) {
    if (set?.ATTENUATION_SCALE) {
      const { AUTOMATIC_SCALES, SCALE } = set.ATTENUATION_SCALE;
      if (AUTOMATIC_SCALES === 'ON') {
        commands.push('set ATTENUATION_SCALE auto');
        return { result: 5 };
      }
      assert.ok(Number.isInteger(SCALE) && SCALE >= 0 && SCALE < attenuationSteps.length);
      commands.push(`set ATTENUATION_SCALE ${SCALE}`);
      if (rejectNextAttenuation) {
        rejectNextAttenuation = false;
        return { result: 5 };
      }
      automaticAttenuation = false;
      attenuationScale = SCALE;
      return { result: 0 };
    }
    if (set?.PREF_UNITS) {
      assert.equal(set.PREF_UNITS.MODE, 'SPECTRUM_ANALYZER');
      configuredUnit = set.PREF_UNITS.UNITS;
      staleUnitReads = 1;
      commands.push(`set PREF_UNITS ${configuredUnit}`);
      return { result: 0 };
    }
    if (set?.SPECTRUM) {
      commands.push('set SPECTRUM');
      configuredSpan = set.SPECTRUM.SPAN_SSF;
      staleGraphReads = 1;
      corruptCurrentSpan = corruptNextSpan;
      corruptNextSpan = false;
      return { result: 0 };
    }
    if (set) {
      commands.push(`set MODE ${set.MODE}`);
      if (set.MODE === 'SPECTRUM_ANALYZER' && !supportsSpectrum) return { result: 2 };
      if (set.MODE !== 'MAIN' && mode !== 'MAIN') return { result: 2 };
      mode = set.MODE;
      return { result: 0 };
    }

    const [command] = Object.keys(get);
    commands.push(`get ${command}`);
    switch (command) {
      case 'EQUIPMENT':
        return { result: 0, param: { TRADEMARK: 'PROMAX', FAMILY: family, MODEL_NAME: model, SN: serialNumber } };
      case 'RELEASE':
        return firmware === null ? { result: 1 } : { result: 0, param: { NUMBER: firmware } };
      case 'MODE':
        return { result: 0, param: { MODE: mode } };
      case 'PREF_UNITS':
        assert.equal(get.PREF_UNITS.MODE, 'SPECTRUM_ANALYZER');
        return supportsPowerUnits ? { result: 0, param: { UNITS: configuredUnit } } : { result: 1 };
      case 'ATTENUATION_SCALE':
        return { result: 0, param: {
          AUTOMATIC_SCALES: automaticAttenuation ? 'ON' : 'OFF',
          SCALE: attenuationScale,
          SCALES_ATTENUATION: attenuationSteps,
        } };
      case 'SPECTRUM':
        return { result: 0, param: { SPAN_SSF: configuredSpan } };
      case 'SPECTRUM_GRAPH':
        if (mode !== 'SPECTRUM_ANALYZER' || rejectNextGraph) {
          rejectNextGraph = false;
          return { result: 3 };
        }
        if (staleGraphReads > 0) {
          staleGraphReads--;
        } else {
          currentSpectrum = { ...currentSpectrum, SPAN: configuredSpan };
          if (corruptCurrentSpan) {
            return { result: 0, param: { SPECTRUM: { ...currentSpectrum, GRAPH: [] } } };
          }
        }
        if (staleUnitReads > 0) staleUnitReads--;
        else currentSpectrum = { ...currentSpectrum, UNITS: configuredUnit };
        return { result: 0, param: { SPECTRUM: currentSpectrum } };
      default:
        throw new Error(`Unexpected command ${command}`);
    }
  }

  const connect = net.createConnection;
  t.mock.method(net, 'createConnection', (endpoint, ...args) => {
    if (endpoint?.host !== host) return connect(endpoint, ...args);
    assert.deepEqual(endpoint, { host, port });
    connectionAttempts++;
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        const [request] = JSON.parse(chunk.toString('utf8'));
        this.push(JSON.stringify([replyTo(request)]));
        done();
      },
    });
    queueMicrotask(() => {
      if (online) socket.emit('connect');
      else socket.destroy(Object.assign(new Error('Mock ATLAS disconnected'), { code: 'ECONNREFUSED' }));
    });
    return socket;
  });

  return {
    commands,
    mode: () => mode,
    connectionAttempts: () => connectionAttempts,
    disconnect() {
      online = false;
    },
    reconnect(options = {}) {
      online = true;
      mode = options.mode ?? mode;
      serialNumber = options.serialNumber ?? serialNumber;
    },
    setSpectrum(value) {
      currentSpectrum = value;
      configuredSpan = value.SPAN;
      configuredUnit = value.UNITS;
      staleGraphReads = 0;
      staleUnitReads = 0;
    },
    corruptNextSpanTrace() {
      corruptNextSpan = true;
    },
    rejectAttenuation() {
      rejectNextAttenuation = true;
    },
  };
}

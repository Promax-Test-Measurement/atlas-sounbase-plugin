import { setTimeout as delay } from 'node:timers/promises';
import {
  AtlasCommandError, getAtlasParameters, isRecord, setAtlasMode, setSpectrumPowerUnit, setSpectrumSpan,
} from './protocol.js';
import type { AtlasMode, AtlasTarget } from './protocol.js';

const SPECTRUM_MODE = 'SPECTRUM_ANALYZER';
const READY_TIMEOUT_MS = 8_000;
const RETRY_INTERVAL_MS = 200;

export type AtlasSpan = {
  startHz: number;
  stopHz: number;
};

export type AtlasTrace = AtlasSpan & {
  unit: string;
  amplitudes: number[];
};

async function currentMode(host: AtlasTarget) {
  const { MODE } = await getAtlasParameters(host, 'MODE');
  if (typeof MODE !== 'string' || MODE.length === 0) {
    throw new Error('The ATLAS returned an invalid operating mode.');
  }
  return MODE;
}

async function selectMode(host: AtlasTarget, mode: AtlasMode) {
  await setAtlasMode(host, mode);
  const expires = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < expires) {
    if (await currentMode(host) === mode) return;
    await delay(RETRY_INTERVAL_MS);
  }
  throw new Error(`The ATLAS did not enter ${mode} mode.`);
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

function frequencyHz(boundary: unknown): number {
  if (!isRecord(boundary) || !isFiniteNumber(boundary.VALUE) || boundary.VALUE < 0) {
    throw new Error('The ATLAS returned an invalid frequency limit.');
  }

  const unit = boundary.UNITS ?? 'Hz';
  let multiplier: number;
  switch (unit) {
    case 'Hz': multiplier = 1; break;
    case 'kHz': multiplier = 1e3; break;
    case 'MHz': multiplier = 1e6; break;
    default: throw new Error('The ATLAS returned an unknown frequency unit.');
  }
  const hz = boundary.VALUE * multiplier;
  if (!Number.isFinite(hz)) throw new Error('The frequency limit exceeds the valid range.');
  return hz;
}

function decodeSpan(span: unknown): AtlasSpan {
  if (!isRecord(span)) {
    throw new Error('The ATLAS did not return frequency limits.');
  }
  const startHz = frequencyHz(span.START);
  const stopHz = frequencyHz(span.STOP);
  if (stopHz <= startHz) throw new Error('The stop frequency must be higher than the start frequency.');
  return { startHz, stopHz };
}

export function sameAtlasSpan(a: AtlasSpan, b: AtlasSpan): boolean {
  return a.startHz === b.startHz && a.stopHz === b.stopHz;
}

export async function readAtlasSpan(host: AtlasTarget): Promise<AtlasSpan> {
  const parameters = await getAtlasParameters(host, 'SPECTRUM');
  return decodeSpan(parameters.SPAN_SSF);
}

function decodeTrace({ SPECTRUM }: Record<string, unknown>): AtlasTrace {
  if (!isRecord(SPECTRUM)) throw new Error('The ATLAS did not return a spectrum trace.');
  const span = decodeSpan(SPECTRUM.SPAN);

  const { UNITS: unit, GRAPH: amplitudes } = SPECTRUM;
  if (typeof unit !== 'string' || !unit.trim()) throw new Error('The trace is missing its power unit.');
  if (!Array.isArray(amplitudes) || amplitudes.length < 2 || !amplitudes.every(isFiniteNumber)) {
    throw new Error('The trace does not contain valid amplitude samples.');
  }
  return { ...span, unit, amplitudes };
}

export async function readCurrentAtlasTrace(host: AtlasTarget): Promise<AtlasTrace> {
  return decodeTrace(await getAtlasParameters(host, 'SPECTRUM_GRAPH'));
}

export async function ensureSpectrumMode(host: AtlasTarget): Promise<void> {
  const mode = await currentMode(host);
  if (mode !== SPECTRUM_MODE) {
    if (mode !== 'MAIN') await selectMode(host, 'MAIN');
    try {
      await selectMode(host, SPECTRUM_MODE);
    } catch (error) {
      if (error instanceof AtlasCommandError && (error.result === 1 || error.result === 2)) {
        throw new Error('The instrument does not support enabling Spectrum Analyzer mode over TCP.', { cause: error });
      }
      throw error;
    }
  }
}

export async function ensureSpectrumDbm(host: AtlasTarget): Promise<void> {
  try {
    const { UNITS } = await getAtlasParameters(host, 'PREF_UNITS', { MODE: SPECTRUM_MODE });
    if (typeof UNITS !== 'string' || UNITS.trim() !== 'dBm') {
      await setSpectrumPowerUnit(host, 'dBm');
    }
  } catch (error) {
    // If the command is unavailable, trace validation still accepts dBm samples.
    if (!(error instanceof AtlasCommandError) || error.result !== 1) throw error;
  }
}

export async function readReadyTrace(
  host: AtlasTarget,
  { span, unit }: { span?: AtlasSpan; unit?: string } = {},
): Promise<AtlasTrace> {
  const expires = performance.now() + READY_TIMEOUT_MS;
  let previousMatched = false;
  do {
    let trace: AtlasTrace | undefined;
    try {
      trace = await readCurrentAtlasTrace(host);
    } catch (error) {
      if (!(error instanceof AtlasCommandError) || error.result !== 3 || performance.now() >= expires) throw error;
    }

    if (trace && (!span || sameAtlasSpan(trace, span)) && (!unit || trace.unit.trim() === unit)) {
      // The first trace at the new frequencies can arrive while the instrument is still tuning.
      if (!span || previousMatched) return trace;
      previousMatched = true;
    } else {
      previousMatched = false;
    }
    await delay(RETRY_INTERVAL_MS);
  } while (performance.now() < expires);

  throw new Error(unit
    ? `The ATLAS did not return a stable ${unit} trace for the applied band.`
    : 'The ATLAS did not return a stable trace for the applied band.');
}

export async function tuneAtlasSpan(
  host: AtlasTarget,
  requested: AtlasSpan,
  { previous, unit }: { previous?: AtlasSpan; unit?: string } = {},
): Promise<AtlasTrace> {
  await setSpectrumSpan(host, requested.startHz, requested.stopHz);
  const expires = performance.now() + READY_TIMEOUT_MS;
  do {
    const applied = await readAtlasSpan(host);
    if (sameAtlasSpan(applied, requested) || (previous && !sameAtlasSpan(applied, previous))) {
      return readReadyTrace(host, { span: applied, unit });
    }
    await delay(RETRY_INTERVAL_MS);
  } while (performance.now() < expires);

  throw new Error('The ATLAS did not confirm the frequency band change.');
}

import { setImmediate as yieldToEventLoop, setTimeout as delay } from 'node:timers/promises';
import { formatAtlasAddress, parseAtlasAddress } from '../atlas/address.js';
import { applyAtlasAttenuation, readAtlasAttenuation } from '../atlas/attenuation.js';
import type { AtlasAttenuation } from '../atlas/attenuation.js';
import { describeAtlas, identifyAtlas } from '../atlas/identify.js';
import { AtlasCommandError, AtlasConnection, AtlasConnectionError } from '../atlas/protocol.js';
import { applyRfCompensation, readRfCompensation } from '../atlas/rf-compensation.js';
import type { RfCompensation } from '../atlas/rf-compensation.js';
import {
  DEFAULT_SEGMENT_MHZ, MAX_SEGMENTS, MAX_SEGMENT_MHZ,
  planSegmentedSweep, readSegmentedTrace, segmentSize, sweepMode,
} from '../atlas/segmented.js';
import type { SegmentedSweep, SweepMode } from '../atlas/segmented.js';
import {
  ensureSpectrumDbm, ensureSpectrumMode, readAtlasSpan, readCurrentAtlasTrace, readReadyTrace,
  sameAtlasSpan, tuneAtlasSpan,
} from '../atlas/spectrum.js';
import type { AtlasSpan, AtlasTrace } from '../atlas/spectrum.js';

const SEGMENTED_INTERVAL_MS = 100;
const FAST_RETUNE_DELAY_MS = 1_500;
const SEGMENT_ESTIMATE_MS = 1_500;
const RECONNECT_INTERVAL_MS = 1_000;
const RECONNECT_WINDOW_MS = 30_000;
const RECONNECT_PROBE_TIMEOUT_MS = 1_200;
const MIN_FREQUENCY_HZ = 5_000_000;
const MAX_FREQUENCY_HZ = 6_000_000_000;
const MIN_SPAN_HZ = 1_000_000;
const LIVE_SCAN_UNIT = 'dBm';
const VALIDATED_FIRMWARE = ['4.5.4', '4.5.6'];
const deviceOperations = new Map<string, Promise<void>>();
const sweepOwners = new Map<string, AtlasSpectrumAdapter>();

type TraceGeometry = { startHz: number; stopHz: number; pointCount: number };
type TraceReceiver = (amplitudesDbm: number[]) => void;
type SweepRequest = Partial<AtlasSpan> & {
  controls?: { attenuation?: unknown; rfCompensation?: unknown; sweepMode?: unknown; segmentMHz?: unknown };
};
type SweepEstimate = { segmentCount: number; segmentWidthHz: number; sweepTimeMs: number };
type DeviceWarning = { id: string; severity: 'info' | 'warning'; message: string };
type EffectiveConfig = TraceGeometry & {
  controls: { attenuation?: string; rfCompensation?: string; sweepMode: SweepMode; segmentMHz: number };
  resolved?: SweepEstimate;
};

function attenuationValue(state: AtlasAttenuation): string {
  return state.automatic ? 'auto' : String(state.scalesDb[state.scale]);
}

function requestedAttenuation(value: unknown, state: AtlasAttenuation): number | undefined {
  if (value === 'auto' || value === null) {
    if (state.automatic) return;
    throw new RangeError('Enable Auto attenuation on the ATLAS if the instrument supports it.');
  }
  const db = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof db !== 'number' || !Number.isFinite(db)) {
    throw new RangeError('Select an attenuation value in dB.');
  }

  let closest = 0;
  for (const [index, nominal] of state.scalesDb.entries()) {
    if (Math.abs(nominal - db) < Math.abs(state.scalesDb[closest] - db)) closest = index;
  }
  return closest;
}

function supportedSpan(request: Partial<AtlasSpan>, current: AtlasSpan): AtlasSpan {
  const start = request.startHz ?? current.startHz;
  const stop = request.stopHz ?? current.stopHz;
  if (!Number.isFinite(start) || !Number.isFinite(stop) || stop <= start) {
    throw new RangeError('The stop frequency must be higher than the start frequency.');
  }
  const startHz = Math.min(MAX_FREQUENCY_HZ - MIN_SPAN_HZ, Math.max(MIN_FREQUENCY_HZ, Math.round(start)));
  const stopHz = Math.min(MAX_FREQUENCY_HZ, Math.max(startHz + MIN_SPAN_HZ, Math.round(stop)));
  return { startHz, stopHz };
}

function geometryOf(trace: AtlasTrace, pointCount = trace.amplitudes.length): TraceGeometry {
  if (trace.unit.trim() !== LIVE_SCAN_UNIT) {
    throw new Error('The ATLAS returned a trace in a unit other than dBm.');
  }

  const { startHz, stopHz } = trace;
  const stepHz = (stopHz - startHz) / pointCount;
  // PROMAX divides the span by N. SoundBase uses the last sample frequency as stopHz.
  return { startHz, stopHz: startHz + (pointCount - 1) * stepHz, pointCount };
}

function sameTrace(current: AtlasTrace, previous: AtlasTrace | undefined): boolean {
  return previous !== undefined && sameAtlasSpan(current, previous) && current.unit.trim() === previous.unit.trim() &&
    current.amplitudes.length === previous.amplitudes.length &&
    current.amplitudes.every((sample, index) => sample === previous.amplitudes[index]);
}

export class AtlasSpectrumAdapter {
  onEffectiveConfig?: (configuration: EffectiveConfig) => void;
  onFatal?: (error: unknown) => void;
  onWarnings?: (warnings: DeviceWarning[]) => void;

  readonly #host: string;
  readonly #warn?: (message: string) => void;
  #connection?: AtlasConnection;
  #previousFastTrace?: AtlasTrace;
  #geometry?: TraceGeometry;
  #nativeSpan?: AtlasSpan;
  #bandSelected = false;
  #serialNumber?: string;
  #connectionLost = false;
  #segmented?: SegmentedSweep;
  #segmentMHz = DEFAULT_SEGMENT_MHZ;
  #attenuation?: AtlasAttenuation;
  #rfCompensation?: RfCompensation;
  #sweep?: { cancel: AbortController; done: Promise<void> };
  #pendingConfigurations = 0;

  constructor(host: unknown, port?: unknown, warn?: (message: string) => void) {
    if (typeof host !== 'string' || !host.trim()) {
      throw new Error('Enter the ATLAS IP address in the device settings.');
    }
    this.#host = formatAtlasAddress(parseAtlasAddress(host, port));
    this.#warn = warn;
  }

  get #target() {
    return this.#connection ?? this.#host;
  }

  async open() {
    const identity = await describeAtlas(this.#target);
    this.#serialNumber = identity.serialNumber;
    if (identity.firmware && !VALIDATED_FIRMWARE.includes(identity.firmware)) {
      this.#warn?.(
        `ATLAS at ${this.#host} is running firmware ${identity.firmware}, which is outside the validated list (${VALIDATED_FIRMWARE.join(', ')}).`,
      );
    }
    const attenuation = await readAtlasAttenuation(this.#target).catch(() => undefined);
    this.#attenuation = attenuation;
    const compensation = await readRfCompensation(this.#target).catch(() => undefined);
    this.#rfCompensation = compensation;
    const controls = attenuation ? [{
      id: 'attenuation',
      type: 'dropdown',
      label: 'Input attenuation',
      default: attenuationValue(attenuation),
      help: 'Manual steps reported by the ATLAS. Enable Auto on the instrument if needed.',
      choices: [
        ...(attenuation.automatic ? [{ id: 'auto', label: 'Auto (instrument)' }] : []),
        ...Array.from(new Set(attenuation.scalesDb), (db) => ({ id: String(db), label: `${db} dB` })),
      ],
    }] : [];
    return {
      identity,
      capabilities: {
        autoPointCount: true,
        minFrequencyHz: MIN_FREQUENCY_HZ,
        maxFrequencyHz: MAX_FREQUENCY_HZ,
        controls: [
          {
            id: 'sweepMode', type: 'dropdown', label: 'Sweep mode', default: 'fast',
            choices: [
              { id: 'fast', label: 'Fast' },
              { id: 'segmented', label: 'High resolution' },
            ],
          },
          {
            id: 'segmentMHz', type: 'number', label: 'Target segment width', default: DEFAULT_SEGMENT_MHZ,
            unit: 'MHz', min: 1, max: MAX_SEGMENT_MHZ, step: 1,
            help: `Applies to High resolution mode. Wide bands are divided into up to ${MAX_SEGMENTS} segments.`,
          },
          ...controls,
          ...(compensation ? [{
            id: 'rfCompensation', type: 'dropdown', label: 'Antenna/cable profile',
            default: compensation.active,
            choices: compensation.files.map((file) => ({ id: file, label: file })),
          }] : []),
        ],
      },
    };
  }

  applyConfig(request: SweepRequest = {}): Promise<EffectiveConfig> {
    this.#pendingConfigurations++;
    return this.#useDevice(async () => {
      this.#requireDeviceAvailable();
      if (this.#connectionLost) {
        if (this.#sweep) throw new Error('The ATLAS is reconnecting. Try applying the settings again when it is online.');
        await this.#verifyInstrument();
      }
      const hasRequestedSpan = request.startHz !== undefined || request.stopHz !== undefined;
      const value = request.controls?.attenuation;
      const profile = request.controls?.rfCompensation;
      const mode = sweepMode(request.controls?.sweepMode, this.#segmented ? 'segmented' : 'fast');
      const width = segmentSize(request.controls?.segmentMHz, this.#segmentMHz);
      const planChanged = (mode === 'segmented') !== Boolean(this.#segmented) ||
        (mode === 'segmented' && width !== this.#segmentMHz);
      const refresh = hasRequestedSpan || planChanged || !this.#sweep || !this.#geometry || !this.#nativeSpan;
      if (refresh || value !== undefined || profile !== undefined) {
        await this.#prepareLiveScan();
      }
      const previous = this.#attenuation || value !== undefined
        ? await readAtlasAttenuation(this.#target) : undefined;
      const scale = previous && value !== undefined ? requestedAttenuation(value, previous) : undefined;
      const changesAttenuation = scale !== undefined && (previous?.automatic || scale !== previous?.scale);
      const previousCompensation = profile === undefined ? this.#rfCompensation : await readRfCompensation(this.#target);
      if (profile !== undefined && (typeof profile !== 'string' || !previousCompensation?.files.includes(profile))) {
        throw new RangeError('Select an RF compensation profile available in 75-ohm mode on the ATLAS.');
      }
      const previousSpan = refresh ? await readAtlasSpan(this.#target) : undefined;
      const selectedSpan = this.#segmented?.span ?? (this.#bandSelected ? this.#nativeSpan : undefined);
      const span = previousSpan ? supportedSpan(request, selectedSpan ?? previousSpan) : undefined;
      const changesSpan = span && previousSpan && !sameAtlasSpan(span, previousSpan);
      let attemptedAttenuation = false;
      let attemptedCompensation = false;

      try {
        let geometry = this.#geometry;
        let nativeSpan = this.#nativeSpan;
        let segmented = this.#segmented;
        if (span && previousSpan) {
          const trace = changesSpan
            ? await tuneAtlasSpan(this.#target, span, { previous: previousSpan, unit: LIVE_SCAN_UNIT })
            : await readReadyTrace(this.#target, { span, unit: LIVE_SCAN_UNIT });
          nativeSpan = { startHz: trace.startHz, stopHz: trace.stopHz };
          if (mode === 'segmented') {
            segmented = planSegmentedSweep(nativeSpan, width);
          } else {
            segmented = undefined;
          }
          const samePlan = this.#segmented && segmented && !planChanged &&
            sameAtlasSpan(this.#segmented.span, segmented.span);
          if (!samePlan) geometry = geometryOf(trace, trace.amplitudes.length * (segmented?.segments.length ?? 1));
        }
        if (!geometry || !nativeSpan) throw new Error('Could not determine the ATLAS frequency band.');

        let attenuation = previous;
        if (changesAttenuation) {
          attemptedAttenuation = true;
          attenuation = await applyAtlasAttenuation(this.#target, scale);
        }
        let compensation = previousCompensation;
        if (typeof profile === 'string' && profile !== previousCompensation?.active) {
          attemptedCompensation = true;
          compensation = await applyRfCompensation(this.#target, profile);
        }
        this.#attenuation = attenuation;
        this.#rfCompensation = compensation;
        this.#geometry = geometry;
        this.#nativeSpan = nativeSpan;
        this.#bandSelected ||= hasRequestedSpan;
        this.#segmented = segmented;
        this.#segmentMHz = width;
        this.#connectionLost = false;
        this.#previousFastTrace = undefined;
        const configuration = this.#configuration(geometry);
        this.#reportWarnings(configuration.resolved);
        return configuration;
      } catch (error) {
        if (error instanceof AtlasConnectionError) throw error;
        const errors = [error];
        if (attemptedCompensation && previousCompensation && !(error instanceof AtlasCommandError)) {
          try {
            await applyRfCompensation(this.#target, previousCompensation.active);
          } catch (restoreError) {
            errors.push(restoreError);
          }
        }
        if (attemptedAttenuation && previous) {
          try {
            if (!previous.automatic) {
              await applyAtlasAttenuation(this.#target, previous.scale);
            } else if (!(await readAtlasAttenuation(this.#target)).automatic) {
              throw new Error('Restore Auto attenuation on the instrument.');
            }
          } catch (restoreError) {
            errors.push(restoreError);
          }
        }
        if (changesSpan && previousSpan) {
          try {
            await tuneAtlasSpan(this.#target, previousSpan, { unit: LIVE_SCAN_UNIT });
          } catch (restoreError) {
            errors.push(restoreError);
          }
        }
        if (errors.length > 1) {
          const details = errors.slice(1).map((cause) => cause instanceof Error ? cause.message : String(cause));
          const failure = new AggregateError(errors, `The ATLAS did not confirm that the previous settings were restored. ${details.join(' ')}`);
          if (errors.some((cause) => cause instanceof AtlasConnectionError)) this.#markConnectionLost();
          else if (this.#sweep) this.onFatal?.(failure);
          throw failure;
        }
        throw error;
      }
    }).catch((error) => {
      if (error instanceof AtlasConnectionError) this.#markConnectionLost();
      throw error;
    }).finally(() => { this.#pendingConfigurations--; });
  }

  #configuration(geometry: TraceGeometry): EffectiveConfig {
    const segments = this.#segmented?.segments;
    return {
      ...geometry,
      controls: {
        sweepMode: this.#segmented ? 'segmented' : 'fast',
        segmentMHz: this.#segmentMHz,
        ...(this.#attenuation ? { attenuation: attenuationValue(this.#attenuation) } : {}),
        ...(this.#rfCompensation ? { rfCompensation: this.#rfCompensation.active } : {}),
      },
      ...(segments ? {
        resolved: {
          segmentCount: segments.length,
          segmentWidthHz: Math.max(...segments.map(({ startHz, stopHz }) => stopHz - startHz)),
          sweepTimeMs: segments.length * SEGMENT_ESTIMATE_MS,
        },
      } : {}),
    };
  }

  #reportWarnings(estimate = this.#geometry && this.#configuration(this.#geometry).resolved) {
    const warnings: DeviceWarning[] = [];
    if (this.#connectionLost && this.#sweep && !this.#sweep.cancel.signal.aborted) {
      warnings.push({
        id: 'reconnecting',
        severity: 'warning',
        message: 'Reconnecting to the ATLAS. Any trace on the plot is from before the connection was lost.',
      });
    }
    if (estimate) {
      const { segmentCount, segmentWidthHz, sweepTimeMs } = estimate;
      const widthMHz = Number((segmentWidthHz / 1e6).toFixed(3));
      const segments = segmentCount === 1 ? 'segment' : 'segments';
      warnings.push({
        id: 'sweep-estimate',
        severity: 'info',
        message: `High resolution uses ${segmentCount} ${segments} up to ${widthMHz} MHz wide. Estimated sweep time is ${sweepTimeMs / 1_000} s.`,
      });
    }
    this.onWarnings?.(warnings);
  }

  #markConnectionLost() {
    this.#connection?.close();
    if (this.#connectionLost) return;
    this.#connectionLost = true;
    this.#reportWarnings();
  }

  async #verifyInstrument() {
    const identity = await identifyAtlas(this.#target, RECONNECT_PROBE_TIMEOUT_MS);
    if (identity.serialNumber !== this.#serialNumber) {
      throw new Error('A different ATLAS answered at this address. Select the instrument again to start Live Scan.');
    }
  }

  async #prepareLiveScan(cancelled?: () => boolean) {
    await ensureSpectrumMode(this.#target);
    if (!cancelled?.()) await ensureSpectrumDbm(this.#target);
  }

  async startSweep(onTrace: TraceReceiver) {
    while (this.#sweep?.cancel.signal.aborted) await this.#sweep.done;
    if (this.#sweep) return;

    this.#requireDeviceAvailable();
    sweepOwners.set(this.#host, this);
    this.#connection = new AtlasConnection(this.#host);
    this.#previousFastTrace = undefined;
    const cancel = new AbortController();
    this.#sweep = { cancel, done: this.#capture(onTrace, cancel.signal) };
    if (this.#connectionLost) this.#reportWarnings();
  }

  async stopSweep() {
    const sweep = this.#sweep;
    if (!sweep) return;
    sweep.cancel.abort();
    await sweep.done;
  }

  async close() {
    await this.stopSweep();
  }

  #useDevice<T>(operation: () => Promise<T>): Promise<T> {
    const previous = deviceOperations.get(this.#host) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = result.then(() => {}, () => {});
    deviceOperations.set(this.#host, settled);
    void settled.then(() => {
      if (deviceOperations.get(this.#host) === settled) deviceOperations.delete(this.#host);
    });
    return result;
  }

  #requireDeviceAvailable() {
    const owner = sweepOwners.get(this.#host);
    if (owner && owner !== this) {
      throw new Error('Another Live Scan entry is already sweeping on this ATLAS.');
    }
  }

  async #restoreSweepSpan() {
    const plan = this.#segmented;
    if (!plan || plan.segments.length < 2) return;
    const previous = await readAtlasSpan(this.#target);
    if (!sameAtlasSpan(previous, plan.span)) {
      const trace = await tuneAtlasSpan(this.#target, plan.span, { previous, unit: LIVE_SCAN_UNIT });
      if (!sameAtlasSpan(trace, plan.span)) throw new Error('The ATLAS did not restore the full band.');
    }
  }

  async #readFastTrace(first: boolean) {
    let trace = first
      ? await readReadyTrace(this.#target, { unit: LIVE_SCAN_UNIT })
      : await readCurrentAtlasTrace(this.#target).catch((error: unknown) => {
        if (!(error instanceof AtlasCommandError) || error.result !== 3) throw error;
        return readReadyTrace(this.#target, { unit: LIVE_SCAN_UNIT });
      });
    if (trace.unit.trim() !== LIVE_SCAN_UNIT) {
      await ensureSpectrumDbm(this.#target);
      trace = await readReadyTrace(this.#target, { unit: LIVE_SCAN_UNIT });
    }
    return trace;
  }

  async #recoverBand(span: AtlasSpan, cancelled: () => boolean) {
    const previous = await readAtlasSpan(this.#target);
    if (cancelled()) return;
    const trace = sameAtlasSpan(previous, span)
      ? await readReadyTrace(this.#target, { span, unit: LIVE_SCAN_UNIT })
      : await tuneAtlasSpan(this.#target, span, { previous, unit: LIVE_SCAN_UNIT });
    if (!sameAtlasSpan(trace, span)) throw new Error('The ATLAS did not recover the band selected in SoundBase.');
    return trace;
  }

  async #prepareReconnectedInstrument(cancelled: () => boolean) {
    await this.#verifyInstrument();
    if (cancelled()) return;
    await this.#prepareLiveScan(cancelled);
    if (!cancelled() && this.#attenuation) return readAtlasAttenuation(this.#target);
  }

  #publishTrace(trace: AtlasTrace, onTrace: TraceReceiver, attenuation?: AtlasAttenuation) {
    if (!this.#segmented) this.#nativeSpan = { startHz: trace.startHz, stopHz: trace.stopHz };
    const attenuationChanged = attenuation && (
      !this.#attenuation || attenuationValue(this.#attenuation) !== attenuationValue(attenuation)
    );
    if (attenuation) this.#attenuation = attenuation;
    const geometry = geometryOf(trace);
    const previous = this.#geometry;
    if (
      attenuationChanged || geometry.startHz !== previous?.startHz || geometry.stopHz !== previous?.stopHz ||
      geometry.pointCount !== previous?.pointCount
    ) {
      this.#geometry = geometry;
      this.onEffectiveConfig?.(this.#configuration(geometry));
    }
    onTrace(trace.amplitudes);
  }

  async #capture(onTrace: TraceReceiver, signal: AbortSignal) {
    let failure: unknown;
    try {
      // Allow the SDK to acknowledge the start before sending traces or errors.
      await delay(0, undefined, { signal });
      let first = true;
      let offBand: { selected: AtlasSpan; since: number } | undefined;
      let reconnectStartedAt: number | undefined;
      const cancelled = () => signal.aborted || this.#pendingConfigurations > 0;
      while (!signal.aborted) {
        await this.#useDevice(async () => {
          if (cancelled()) return;
          const plan = this.#segmented;
          const reconnecting = this.#connectionLost;
          if (reconnecting) {
            reconnectStartedAt ??= performance.now();
            if (performance.now() - reconnectStartedAt >= RECONNECT_WINDOW_MS) {
              throw new Error('The ATLAS did not reconnect within 30 seconds. Check the connection and restart Live Scan.');
            }
          }
          try {
            let attenuation: AtlasAttenuation | undefined;
            if (reconnecting) attenuation = await this.#prepareReconnectedInstrument(cancelled);
            else if (first) await this.#prepareLiveScan(cancelled);
            if (cancelled()) return;
            const previousBand = reconnecting ? this.#nativeSpan : undefined;
            let trace = plan
              ? await readSegmentedTrace(this.#target, plan, LIVE_SCAN_UNIT, cancelled)
              : previousBand
                ? await this.#recoverBand(previousBand, cancelled)
                : await this.#readFastTrace(first || reconnecting);
            if (!trace || cancelled()) return;
            first = false;

            const selected = !plan && this.#bandSelected ? this.#nativeSpan : undefined;
            if (selected && !sameAtlasSpan(trace, selected)) {
              // A graph from another band may be transient while the ATLAS is tuning.
              if (offBand?.selected !== selected) offBand = { selected, since: performance.now() };
              if (performance.now() - offBand.since < FAST_RETUNE_DELAY_MS) return;
              trace = await this.#recoverBand(selected, cancelled);
              if (!trace || cancelled()) return;
            }
            offBand = undefined;
            if (plan || reconnecting || !sameTrace(trace, this.#previousFastTrace)) {
              if (!plan) this.#previousFastTrace = trace;
              this.#publishTrace(trace, onTrace, attenuation);
            }
            if (reconnecting) {
              reconnectStartedAt = undefined;
              this.#connectionLost = false;
              this.#reportWarnings();
            }
          } catch (error) {
            if (!(error instanceof AtlasConnectionError) || !this.#serialNumber) throw error;
            reconnectStartedAt ??= performance.now();
            offBand = undefined;
            this.#markConnectionLost();
          }
        });
        if (this.#connectionLost) await delay(RECONNECT_INTERVAL_MS, undefined, { signal });
        else if (this.#segmented) await delay(SEGMENTED_INTERVAL_MS, undefined, { signal });
        else await yieldToEventLoop(undefined, { signal });
      }
    } catch (error) {
      if (!signal.aborted) failure = error;
    } finally {
      try {
        await this.#useDevice(async () => {
          try {
            if (!this.#connectionLost) await this.#restoreSweepSpan();
          } finally {
            this.#connection?.close();
            this.#connection = undefined;
          }
        });
      } catch (error) {
        if (error instanceof AtlasConnectionError && signal.aborted) this.#markConnectionLost();
        else failure = failure === undefined ? error : new AggregateError(
          [failure, error], 'The segmented sweep failed and the full band could not be restored.',
        );
      }
      this.#sweep = undefined;
      sweepOwners.delete(this.#host);
      if (failure !== undefined) this.onFatal?.(failure);
      else this.#reportWarnings();
    }
  }
}

import { readAtlasSpan, readReadyTrace, sameAtlasSpan, tuneAtlasSpan } from './spectrum.js';
import type { AtlasSpan, AtlasTrace } from './spectrum.js';
import type { AtlasTarget } from './protocol.js';

export const DEFAULT_SEGMENT_MHZ = 40;
export const MAX_SEGMENTS = 8;
export const MAX_SEGMENT_MHZ = 200;
const MIN_SEGMENT_HZ = 1e6;

export type SweepMode = 'fast' | 'segmented';
export type SegmentedSweep = { span: AtlasSpan; segments: AtlasSpan[] };

export function sweepMode(value: unknown, current: SweepMode): SweepMode {
  if (value === undefined) return current;
  if (value === 'fast' || value === 'segmented') return value;
  throw new RangeError('Select a valid sweep mode.');
}

export function segmentSize(value: unknown, current: number): number {
  if (value === undefined) return current;
  const mhz = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof mhz !== 'number' || !Number.isFinite(mhz) || mhz < 1 || mhz > MAX_SEGMENT_MHZ) {
    throw new RangeError(`The segment width must be between 1 and ${MAX_SEGMENT_MHZ} MHz.`);
  }
  return mhz;
}

export function planSegmentedSweep(span: AtlasSpan, maxWidthMHz: number): SegmentedSweep {
  const width = span.stopHz - span.startHz;
  const count = Math.max(1, Math.min(
    Math.ceil(width / (maxWidthMHz * 1e6)), Math.floor(width / MIN_SEGMENT_HZ), MAX_SEGMENTS,
  ));
  const segments: AtlasSpan[] = [];
  let startHz = span.startHz;
  for (let index = 1; index <= count; index++) {
    const stopHz = index === count ? span.stopHz : Math.round(span.startHz + width * index / count);
    segments.push({ startHz, stopHz });
    startHz = stopHz;
  }
  return { span, segments };
}

export function joinSegmentTraces(parts: AtlasTrace[], span: AtlasSpan, unit: string): AtlasTrace {
  const pointCount = parts.reduce((sum, trace) => sum + trace.amplitudes.length, 0);
  const stepHz = (span.stopHz - span.startHz) / pointCount;
  const amplitudes = Array<number>(pointCount).fill(-Infinity);
  const toleranceHz = 1e-4;
  let coveredUntilHz = span.startHz;
  for (const trace of parts) {
    if (trace.unit.trim() !== unit || trace.startHz > coveredUntilHz + toleranceHz) {
      throw new Error('The ATLAS segments do not cover the full band in a single power unit.');
    }
    coveredUntilHz = Math.max(coveredUntilHz, trace.stopHz);
    const nativeStep = (trace.stopHz - trace.startHz) / trace.amplitudes.length;
    // Keep the highest value among the cells that overlap each output point.
    for (const [index, value] of trace.amplitudes.entries()) {
      const low = trace.startHz - span.startHz + index * nativeStep;
      const first = Math.max(0, Math.floor((low + toleranceHz) / stepHz));
      const end = Math.min(pointCount, Math.ceil((low + nativeStep - toleranceHz) / stepHz));
      for (let bin = first; bin < end; bin++) amplitudes[bin] = Math.max(amplitudes[bin], value);
    }
  }
  if (coveredUntilHz < span.stopHz - toleranceHz || !amplitudes.every(Number.isFinite)) {
    throw new Error('The ATLAS left a gap in the segmented trace.');
  }
  return { ...span, unit, amplitudes };
}

export async function readSegmentedTrace(host: AtlasTarget, plan: SegmentedSweep, unit: string, cancelled: () => boolean) {
  let previous = await readAtlasSpan(host);
  const parts: AtlasTrace[] = [];
  for (const segment of plan.segments) {
    if (cancelled()) return;
    const trace = sameAtlasSpan(segment, previous)
      ? await readReadyTrace(host, { span: segment, unit })
      : await tuneAtlasSpan(host, segment, { previous, unit });
    parts.push(trace);
    previous = trace;
  }
  if (!cancelled()) return joinSegmentTraces(parts, plan.span, unit);
}

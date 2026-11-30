const START_HZ = 500_000_000;
const STOP_HZ = 540_000_000;
const PEAK_HZ = 520_000_000;
const POINT_COUNT = 401;
const SWEEP_TIME_MS = 100;

export class SimulatedAnalyzer {
  #range = { startHz: START_HZ, stopHz: STOP_HZ };
  #timer;

  async applyConfig(request) {
    const { startHz = this.#range.startHz, stopHz = this.#range.stopHz } = request;
    if (
      !Number.isFinite(startHz) || !Number.isFinite(stopHz) ||
      startHz < START_HZ || stopHz > STOP_HZ || startHz >= stopHz
    ) {
      throw new RangeError('The simulator supports increasing frequency ranges within 500 to 540 MHz.');
    }

    this.#range = { startHz, stopHz };
    return {
      ...this.#range,
      pointCount: POINT_COUNT,
      resolved: { sweepTimeMs: SWEEP_TIME_MS },
    };
  }

  async startSweep(onTrace) {
    if (this.#timer) return;

    this.#timer = setInterval(() => {
      const { startHz, stopHz } = this.#range;
      const stepHz = (stopHz - startHz) / (POINT_COUNT - 1);
      const amplitudesDbm = Array.from({ length: POINT_COUNT }, (_, index) => {
        const frequencyHz = startHz + index * stepHz;
        return Math.max(-105, -48 - Math.abs(frequencyHz - PEAK_HZ) / 50_000);
      });
      onTrace(amplitudesDbm);
    }, SWEEP_TIME_MS);
  }

  async stopSweep() {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  async close() {
    await this.stopSweep();
  }
}

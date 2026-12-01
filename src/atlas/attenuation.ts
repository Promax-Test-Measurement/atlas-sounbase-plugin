import { setTimeout as delay } from 'node:timers/promises';
import { getAtlasParameters, setAttenuationScale } from './protocol.js';
import type { AtlasTarget } from './protocol.js';

export type AtlasAttenuation = {
  automatic: boolean;
  scale: number;
  scalesDb: number[];
};

const isNonnegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export async function readAtlasAttenuation(host: AtlasTarget): Promise<AtlasAttenuation> {
  const { AUTOMATIC_SCALES: automatic, SCALE: scale, SCALES_ATTENUATION: scalesDb } =
    await getAtlasParameters(host, 'ATTENUATION_SCALE');
  if (
    (automatic !== 'ON' && automatic !== 'OFF') ||
    !Array.isArray(scalesDb) || !scalesDb.every(isNonnegativeInteger) ||
    !isNonnegativeInteger(scale) || scale >= scalesDb.length
  ) {
    throw new Error('The ATLAS returned invalid attenuation settings.');
  }
  return { automatic: automatic === 'ON', scale, scalesDb };
}

export async function applyAtlasAttenuation(host: AtlasTarget, scale: number): Promise<AtlasAttenuation> {
  await setAttenuationScale(host, scale);
  const expires = performance.now() + 3_000;
  do {
    const applied = await readAtlasAttenuation(host);
    if (!applied.automatic && applied.scale === scale) return applied;
    await delay(100);
  } while (performance.now() < expires);

  throw new Error('The ATLAS did not confirm the attenuation setting.');
}

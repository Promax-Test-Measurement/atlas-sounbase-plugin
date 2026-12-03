import { setTimeout as delay } from 'node:timers/promises';
import { AtlasCommandError, getAtlasParameters, setRfCompensation } from './protocol.js';
import type { AtlasTarget } from './protocol.js';

export type RfCompensation = { active: string; files: string[] };

export async function readRfCompensation(target: AtlasTarget): Promise<RfCompensation | undefined> {
  try {
    const { IMPEDANCE, COMPENSATION_FILE, FILES_LIST } = await getAtlasParameters(target, 'RF_INPUT_IMPEDANCE');
    if (IMPEDANCE !== 75 || typeof COMPENSATION_FILE !== 'string' || !COMPENSATION_FILE.trim() ||
        !Array.isArray(FILES_LIST) || !FILES_LIST.every((file) => typeof file === 'string' && file.trim())) return;
    return { active: COMPENSATION_FILE, files: [...new Set([COMPENSATION_FILE, ...FILES_LIST])] };
  } catch (error) {
    if (!(error instanceof AtlasCommandError)) throw error;
    return undefined;
  }
}

export async function applyRfCompensation(target: AtlasTarget, file: string): Promise<RfCompensation> {
  await setRfCompensation(target, file);
  const expires = performance.now() + 3_000;
  do {
    const settings = await readRfCompensation(target);
    if (settings?.active === file) return settings;
    await delay(100);
  } while (performance.now() < expires);

  throw new Error('The ATLAS did not confirm the RF compensation profile.');
}

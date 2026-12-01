import { getAtlasParameters } from './protocol.js';
import type { AtlasTarget } from './protocol.js';

export type AtlasIdentity = {
  manufacturer: string;
  model: string;
  serialNumber: string;
};

export async function identifyAtlas(host: AtlasTarget, timeoutMs?: number): Promise<AtlasIdentity> {
  const fields = await getAtlasParameters(host, 'EQUIPMENT', null, timeoutMs);

  const { TRADEMARK: manufacturer, FAMILY: family, MODEL_NAME: model, SN: serialNumber } = fields;
  if (
    typeof manufacturer !== 'string' || !manufacturer.trim() || typeof model !== 'string' || !model.trim() ||
    typeof serialNumber !== 'string' || !serialNumber.trim()
  ) {
    throw new Error('The instrument returned incomplete identification data.');
  }
  const reportedFamily = typeof family === 'string' ? family.trim() : '';
  const isAtlas = reportedFamily
    ? /^ATLAS$/i.test(reportedFamily)
    : /^ATLAS(?:$|[\s-])/i.test(model.trim());
  if (!/^PROMAX\b/i.test(manufacturer.trim()) || !isAtlas) {
    throw new Error('The instrument does not belong to the PROMAX ATLAS family.');
  }

  return { manufacturer: manufacturer.trim(), model: model.trim(), serialNumber: serialNumber.trim() };
}

export async function describeAtlas(host: AtlasTarget): Promise<AtlasIdentity & { firmware?: string }> {
  const identity = await identifyAtlas(host);
  const release = await getAtlasParameters(host, 'RELEASE').catch(() => undefined);
  const firmware = release?.NUMBER;
  if (typeof firmware === 'string' && firmware.trim()) return { ...identity, firmware: firmware.trim() };
  return identity;
}

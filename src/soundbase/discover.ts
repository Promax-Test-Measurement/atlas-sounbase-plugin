import { formatAtlasAddress, parseAtlasAddress } from '../atlas/address.js';
import { identifyAtlas } from '../atlas/identify.js';

const PRODUCT_ID = 'plugin:atlas-plugin/atlas-ng';

export async function discoverAtlasDevices(addresses: unknown) {
  if (typeof addresses !== 'string') return [];

  const endpoints = new Map<string, ReturnType<typeof parseAtlasAddress>>();
  for (const item of addresses.split(/[\s,;]+/).filter(Boolean)) {
    try {
      const endpoint = parseAtlasAddress(item);
      endpoints.set(formatAtlasAddress(endpoint), endpoint);
    } catch {
      // Skip invalid entries and check the remaining addresses.
    }
  }

  const devices = await Promise.all(Array.from(endpoints, async ([address, config]) => {
    const identity = await identifyAtlas(address, 1_200).catch(() => undefined);
    if (!identity) return undefined;
    return {
      id: `net:${address}`,
      product: PRODUCT_ID,
      name: `${identity.model} (${address})`,
      config,
      transport: { kind: 'network', ...config },
    };
  }));
  return devices.filter((device) => device !== undefined);
}

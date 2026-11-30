import { isIP } from 'node:net';

export const ATLAS_COMMAND_PORT = 2222;

export function parseAtlasAddress(value: string, portValue?: unknown) {
  const address = value.trim();
  const withPort = /^\[([^\]]+)\](?::(\d+))?$/.exec(address)
    ?? /^(\d+\.\d+\.\d+\.\d+):(\d+)$/.exec(address);
  const host = withPort?.[1] ?? address;
  if (!isIP(host)) throw new Error('Enter a valid IP address.');

  const input = portValue === undefined || portValue === null || portValue === ''
    ? withPort?.[2] ?? ATLAS_COMMAND_PORT : portValue;
  const port = typeof input === 'string' && /^\d+$/.test(input.trim()) ? Number(input) : input;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError('The TCP port must be between 1 and 65535.');
  }
  return { host, port };
}

export function formatAtlasAddress({ host, port }: { host: string; port: number }): string {
  return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

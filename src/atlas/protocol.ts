import net from 'node:net';
import { parseAtlasAddress } from './address.js';

const COMMAND_TIMEOUT_MS = 3_000;
const MAX_REPLY_BYTES = 256 * 1024;
const SOCKET_ERRORS = new Set([
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTDOWN', 'EHOSTUNREACH', 'ENETDOWN',
  'ENETUNREACH', 'ENOTCONN', 'EPIPE', 'ETIMEDOUT', 'ERR_STREAM_PREMATURE_CLOSE',
]);

type AtlasCommand = 'EQUIPMENT' | 'RELEASE' | 'MODE' | 'PREF_UNITS' | 'ATTENUATION_SCALE' |
  'SPECTRUM' | 'SPECTRUM_GRAPH';
export type AtlasMode = 'MAIN' | 'SPECTRUM_ANALYZER';
type SpectrumPowerUnit = 'dBm' | 'dBmV' | 'dBuV';

export class AtlasCommandError extends Error {
  constructor(command: AtlasCommand, public readonly result: number) {
    super(`The instrument rejected ${command} with result code ${result}.`);
  }
}

export class AtlasConnectionError extends Error {}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function commandReply(reply: unknown, command: AtlasCommand) {
  if (!Array.isArray(reply) || reply.length !== 1 || !isRecord(reply[0])) {
    throw new Error(`The reply to ${command} must contain exactly one result.`);
  }
  const entry: Record<string, unknown> = reply[0];
  const { result } = entry;
  if (typeof result !== 'number' || !Number.isInteger(result)) {
    throw new Error(`The reply to ${command} is missing a valid result code.`);
  }
  if (result !== 0) throw new AtlasCommandError(command, result);
  return entry;
}

async function exchange(host: string, command: AtlasCommand, request: object, timeoutMs: number) {
  const socket = net.createConnection(parseAtlasAddress(host));
  const deadline = setTimeout(() => {
    socket.destroy(new AtlasConnectionError(`Timed out waiting for a reply to ${command}.`));
  }, timeoutMs);

  try {
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(JSON.stringify([request]) + '\r\n'));

    let reply = '';
    for await (const part of socket) {
      reply += part;
      if (Buffer.byteLength(reply) > MAX_REPLY_BYTES) {
        throw new Error(`The reply to ${command} exceeds the size limit.`);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(reply);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        continue; // The JSON payload can arrive in several TCP chunks.
      }
      return commandReply(parsed, command);
    }

    throw new AtlasConnectionError(`The connection closed before the full reply to ${command} arrived.`);
  } catch (error) {
    if (isRecord(error) && typeof error.code === 'string' && SOCKET_ERRORS.has(error.code)) {
      throw new AtlasConnectionError(`The ATLAS connection failed during ${command} (${error.code}).`, { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(deadline);
    socket.destroy();
  }
}

export async function getAtlasParameters(
  host: string,
  command: AtlasCommand,
  fields: Record<string, string | null> | null = null,
  timeoutMs = COMMAND_TIMEOUT_MS,
) {
  const reply = await exchange(host, command, { get: { [command]: fields } }, timeoutMs);
  // The manual uses 'param' in examples and 'params' in the protocol overview.
  const parameters = reply.param ?? reply.params ?? (command === 'RELEASE' ? reply : undefined);
  if (!isRecord(parameters)) throw new Error(`The reply to ${command} is missing its parameters.`);
  return parameters;
}

export async function setAtlasMode(host: string, mode: AtlasMode) {
  await exchange(host, 'MODE', { set: { MODE: mode } }, COMMAND_TIMEOUT_MS);
}

export async function setSpectrumPowerUnit(host: string, unit: SpectrumPowerUnit) {
  await exchange(host, 'PREF_UNITS', {
    set: { PREF_UNITS: { MODE: 'SPECTRUM_ANALYZER', UNITS: unit } },
  }, COMMAND_TIMEOUT_MS);
}

export async function setAttenuationScale(host: string, scale: number) {
  await exchange(host, 'ATTENUATION_SCALE', { set: { ATTENUATION_SCALE: { SCALE: scale } } }, COMMAND_TIMEOUT_MS);
}

export async function setSpectrumSpan(host: string, startHz: number, stopHz: number) {
  const request = { set: { SPECTRUM: { SPAN_SSF: {
    START: { VALUE: startHz, UNITS: 'Hz' },
    STOP: { VALUE: stopHz, UNITS: 'Hz' },
  } } } };
  await exchange(host, 'SPECTRUM', request, COMMAND_TIMEOUT_MS);
}

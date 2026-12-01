import net from 'node:net';
import { parseAtlasAddress } from './address.js';

const COMMAND_TIMEOUT_MS = 3_000;
const MAX_REPLY_BYTES = 256 * 1024;
const SOCKET_ERRORS = new Set([
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTDOWN', 'EHOSTUNREACH', 'ENETDOWN',
  'ENETUNREACH', 'ENOTCONN', 'EPIPE', 'ETIMEDOUT',
  'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_WRITE_AFTER_END',
]);

type AtlasCommand = 'EQUIPMENT' | 'RELEASE' | 'MODE' | 'PREF_UNITS' | 'ATTENUATION_SCALE' |
  'RF_INPUT_IMPEDANCE' | 'SPECTRUM' | 'SPECTRUM_GRAPH';
export type AtlasMode = 'MAIN' | 'SPECTRUM_ANALYZER';
export type AtlasTarget = string | AtlasConnection;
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

export class AtlasConnection {
  readonly #host: string;
  #socket?: net.Socket;
  #busy = false;

  constructor(host: string) {
    this.#host = host;
  }

  close() {
    this.#socket?.destroy();
    this.#socket = undefined;
  }

  async exchange(command: AtlasCommand, request: object, timeoutMs: number) {
    if (this.#busy) throw new Error('An ATLAS request is already in progress.');
    const existing = this.#socket;
    if (existing && (existing.destroyed || existing.readableEnded || !existing.writable)) {
      this.close();
      throw new AtlasConnectionError(`The ATLAS connection closed before ${command}.`);
    }
    const socket = existing ?? net.createConnection({ ...parseAtlasAddress(this.#host), noDelay: true });
    if (!existing) {
      this.#socket = socket;
      socket.setEncoding('utf8');
      // Errors can also occur while no command is waiting for a reply.
      socket.on('error', () => socket.destroy());
    }
    this.#busy = true;

    try {
      const reply = await readReply(socket, command, request, timeoutMs, !existing);
      return commandReply(reply, command);
    } catch (error) {
      if (!(error instanceof AtlasCommandError)) this.close();
      if (isRecord(error) && typeof error.code === 'string' && SOCKET_ERRORS.has(error.code)) {
        throw new AtlasConnectionError(`The ATLAS connection failed during ${command} (${error.code}).`, { cause: error });
      }
      throw error;
    } finally {
      this.#busy = false;
    }
  }
}

function readReply(socket: net.Socket, command: AtlasCommand, request: object, timeoutMs: number, connecting: boolean) {
  return new Promise<unknown>((resolve, reject) => {
    let reply = '';
    const deadline = setTimeout(() => {
      fail(new AtlasConnectionError(`Timed out waiting for a reply to ${command}.`));
    }, timeoutMs);

    function cleanUp() {
      clearTimeout(deadline);
      socket.off('connect', send);
      socket.off('data', onData);
      socket.off('error', fail);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
    }
    function fail(error: unknown) {
      cleanUp();
      reject(error);
    }
    function onEnd() {
      fail(new AtlasConnectionError(`The connection closed before the full reply to ${command} arrived.`));
    }
    function onData(part: string) {
      reply += part;
      if (Buffer.byteLength(reply) > MAX_REPLY_BYTES) {
        fail(new Error(`The reply to ${command} exceeds the size limit.`));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(reply);
      } catch (error) {
        // The JSON payload can arrive in several TCP chunks.
        if (!(error instanceof SyntaxError)) fail(error);
        return;
      }
      cleanUp();
      resolve(parsed);
    }
    function send() {
      socket.write(JSON.stringify([request]) + '\r\n');
    }

    socket.on('data', onData);
    socket.once('error', fail);
    socket.once('end', onEnd);
    socket.once('close', onEnd);
    if (connecting) socket.once('connect', send);
    else send();
  });
}

async function exchange(target: AtlasTarget, command: AtlasCommand, request: object, timeoutMs: number) {
  if (target instanceof AtlasConnection) return target.exchange(command, request, timeoutMs);
  const connection = new AtlasConnection(target);
  try {
    return await connection.exchange(command, request, timeoutMs);
  } finally {
    connection.close();
  }
}

export async function getAtlasParameters(
  host: AtlasTarget,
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

export async function setAtlasMode(host: AtlasTarget, mode: AtlasMode) {
  await exchange(host, 'MODE', { set: { MODE: mode } }, COMMAND_TIMEOUT_MS);
}

export async function setSpectrumPowerUnit(host: AtlasTarget, unit: SpectrumPowerUnit) {
  await exchange(host, 'PREF_UNITS', {
    set: { PREF_UNITS: { MODE: 'SPECTRUM_ANALYZER', UNITS: unit } },
  }, COMMAND_TIMEOUT_MS);
}

export async function setAttenuationScale(host: AtlasTarget, scale: number) {
  await exchange(host, 'ATTENUATION_SCALE', { set: { ATTENUATION_SCALE: { SCALE: scale } } }, COMMAND_TIMEOUT_MS);
}

export async function setRfCompensation(host: AtlasTarget, file: string) {
  await exchange(host, 'RF_INPUT_IMPEDANCE', {
    set: { RF_INPUT_IMPEDANCE: { IMPEDANCE: 75, COMPENSATION_FILE: file } },
  }, COMMAND_TIMEOUT_MS);
}

export async function setSpectrumSpan(host: AtlasTarget, startHz: number, stopHz: number) {
  const request = { set: { SPECTRUM: { SPAN_SSF: {
    START: { VALUE: startHz, UNITS: 'Hz' },
    STOP: { VALUE: stopHz, UNITS: 'Hz' },
  } } } };
  await exchange(host, 'SPECTRUM', request, COMMAND_TIMEOUT_MS);
}

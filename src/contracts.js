import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

export class GateError extends Error {
  constructor(code, message, context = {}) {
    super(message);
    this.name = 'GateError';
    this.code = code;
    this.context = context;
  }
}

export function requireThat(condition, code, message, context) {
  if (!condition) throw new GateError(code, message, context);
}

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function fields(value, names, label, code = 'CONTRACT') {
  requireThat(
    value && Object.getPrototypeOf(value) === Object.prototype,
    code,
    `${label} must be an object`,
  );
  const keys = Object.keys(value);
  requireThat(
    keys.length === names.length && names.every(name => Object.hasOwn(value, name)),
    code,
    `${label} requires fields ${names.join(', ')}`,
    { keys },
  );
  return value;
}

export function integer(value, min, max, label, code = 'CONTRACT') {
  requireThat(
    Number.isSafeInteger(value) && value >= min && value <= max,
    code,
    `${label} must be an integer between ${min} and ${max}`,
    { value },
  );
  return value;
}

export function digest(value, name, size = 64) {
  requireThat(
    typeof value === 'string' && value.length === size && /^[a-f0-9]+$/.test(value),
    'IDENTITY',
    `${name} must be a ${size}-character lowercase hex identifier`,
  );
  return value;
}

export function canonical(value) {
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']';
  }
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return '{' + Object.keys(value).sort().map(key => {
      return JSON.stringify(key) + ':' + canonical(value[key]);
    }).join(',') + '}';
  }
  const text = JSON.stringify(value);
  requireThat(text !== undefined, 'CONTRACT', 'Non-JSON value');
  return text;
}

export function parseJson(bytes, label) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    throw new GateError('JSON', `${label} is not UTF-8 JSON`, { reason: error.message });
  }
}

export async function readLimited(file, maxBytes) {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    requireThat(
      stat.isFile() && stat.size <= maxBytes,
      'INPUT_SIZE',
      'Expected a regular file within the size limit',
      { maxBytes },
    );
    const result = Buffer.alloc(stat.size);
    let read = 0;
    while (read < result.length) {
      const { bytesRead } = await handle.read(result, read, result.length - read, read);
      requireThat(bytesRead > 0, 'INPUT_CHANGED', 'File was shortened during read');
      read += bytesRead;
    }
    const final = await handle.stat();
    requireThat(
      final.size === stat.size && final.mtimeMs === stat.mtimeMs,
      'INPUT_CHANGED',
      'File changed during read',
    );
    return result;
  } finally {
    await handle.close();
  }
}

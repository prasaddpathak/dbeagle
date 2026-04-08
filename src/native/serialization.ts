export type NativeSerializablePrimitive = null | boolean | number | string;
export type NativeSerializableValue =
  | NativeSerializablePrimitive
  | { readonly [key: string]: NativeSerializableValue }
  | readonly NativeSerializableValue[];

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function toBinaryString(value: ArrayBuffer | ArrayBufferView): string {
  if (ArrayBuffer.isView(value)) {
    return `base64:${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')}`;
  }

  return `base64:${Buffer.from(value).toString('base64')}`;
}

function normalizeObjectEntries(
  value: Record<string, unknown>,
  stack: WeakSet<object>,
): { readonly [key: string]: NativeSerializableValue } {
  const normalized: Record<string, NativeSerializableValue> = {};

  for (const [key, entryValue] of Object.entries(value)) {
    if (entryValue === undefined) {
      continue;
    }

    normalized[key] = normalizeNativePayload(entryValue, stack);
  }

  return normalized;
}

export function normalizeNativePayload(
  value: unknown,
  stack = new WeakSet<object>(),
): NativeSerializableValue {
  if (value === null) {
    return null;
  }

  if (value === undefined) {
    return null;
  }

  if (typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }

  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (Array.isArray(value)) {
    let normalized: NativeSerializableValue[] | undefined;

    for (let index = 0; index < value.length; index += 1) {
      const entry = value[index];
      const normalizedEntry = normalizeNativePayload(entry, stack);
      if (normalized) {
        normalized.push(normalizedEntry);
        continue;
      }

      if (normalizedEntry !== entry) {
        normalized = value
          .slice(0, index)
          .map((sliceEntry) => sliceEntry as NativeSerializableValue);
        normalized.push(normalizedEntry);
      }
    }

    return normalized ?? (value as readonly NativeSerializableValue[]);
  }

  if (typeof value !== 'object') {
    return String(value);
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }

  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return toBinaryString(value);
  }

  if (value instanceof Set) {
    return Array.from(value, (entry) => normalizeNativePayload(entry, stack));
  }

  if (value instanceof Map) {
    const normalized: Record<string, NativeSerializableValue> = {};
    for (const [entryKey, entryValue] of value.entries()) {
      normalized[String(entryKey)] = normalizeNativePayload(entryValue, stack);
    }
    return normalized;
  }

  if (stack.has(value)) {
    return '[Circular]';
  }

  stack.add(value);

  try {
    if (!isPlainObject(value)) {
      const toJSON = (value as { readonly toJSON?: () => unknown }).toJSON;
      if (typeof toJSON === 'function') {
        return normalizeNativePayload(toJSON.call(value), stack);
      }
    }

    const entries = normalizeObjectEntries(value as Record<string, unknown>, stack);
    if (!isPlainObject(value) && Object.keys(entries).length === 0) {
      return String(value);
    }

    return entries;
  } finally {
    stack.delete(value);
  }
}

/**
 * SQL Server values as the server wrote them.
 *
 * tedious turns DECIMAL/NUMERIC/MONEY into doubles (12345678901234567890.1234567891 arrives as
 * 12345678901234567000) and date/time types into `Date` objects, which drop microseconds, invent a time and
 * a zone for DATE, and lose the offset of DATETIMEOFFSET. It has no option for either, so this replaces
 * `readValue` on tedious's value-parser module, which its row parsers look up on every cell. Only the types
 * above are decoded here (also inside sql_variant); everything else still goes to tedious.
 *
 * This depends on tedious internals. test/mssqlExactValues.test.ts feeds wire bytes through tedious's real
 * token parser and pins the verified version, so an upgrade fails there instead of changing values silently.
 */
/* eslint-disable @typescript-eslint/no-require-imports -- a namespace import can copy the exports object; the
   replacement has to reach the one tedious reads. */
import dataTypes = require('tedious/lib/data-type');
import helpers = require('tedious/lib/token/helpers');
import valueParser = require('tedious/lib/value-parser');

type ReadValue = typeof valueParser.readValue;
type Decode = (buf: Buffer, start: number, length: number, scale: number) => string | number;

/** Days from 0001-01-01, the origin of DATE and DATETIME2, to 1900-01-01, the origin of DATETIME. */
const DAYS_TO_1900 = 693595;
const TWO = Array.from({ length: 100 }, (_, value) => String(value).padStart(2, '0'));

function dateText(day: number): string {
  // Proleptic Gregorian civil date in integer arithmetic (H. Hinnant, "civil_from_days"), from 0000-03-01.
  const shifted = day + 306;
  const era = Math.floor(shifted / 146097);
  const dayOfEra = shifted - era * 146097;
  const yearOfEra = Math.floor(
    (dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) / 365,
  );
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const marchMonth = Math.floor((5 * dayOfYear + 2) / 153);
  const dayOfMonth = dayOfYear - Math.floor((153 * marchMonth + 2) / 5) + 1;
  const month = marchMonth < 10 ? marchMonth + 3 : marchMonth - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  return `${year < 1000 ? String(year).padStart(4, '0') : year}-${TWO[month]}-${TWO[dayOfMonth]}`;
}

/** `units` counts 10^-scale seconds since midnight; the fraction keeps exactly `scale` digits. */
function timeText(units: number, scale: number): string {
  const perSecond = 10 ** scale;
  const seconds = Math.floor(units / perSecond);
  const clock = `${TWO[Math.floor(seconds / 3600)]}:${TWO[Math.floor(seconds / 60) % 60]}:${TWO[seconds % 60]}`;
  return scale === 0 ? clock : `${clock}.${String(units - seconds * perSecond).padStart(scale, '0')}`;
}

function scaledText(negative: boolean, magnitude: string, scale: number): string {
  let text = magnitude;
  if (scale > 0) {
    const padded = text.padStart(scale + 1, '0');
    text = `${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
  }
  return negative && magnitude !== '0' ? `-${text}` : text;
}

// A sign byte (1 is positive), then a little-endian magnitude of one to four 32-bit words.
const decimal: Decode = (buf, start, length, scale) => {
  if (length !== 5 && length !== 9 && length !== 13 && length !== 17) {
    throw new Error(`Unsupported numeric length ${length}`);
  }
  const low = buf.readUInt32LE(start + 1);
  const middle = length > 5 ? buf.readUInt32LE(start + 5) : 0;
  let wide = middle >= 0x200000;
  for (let at = start + 9; !wide && at < start + length; at += 4) {
    wide = buf.readUInt32LE(at) !== 0;
  }
  let magnitude: string;
  if (wide) {
    let value = 0n;
    for (let at = start + length - 4; at > start; at -= 4) {
      value = (value << 32n) | BigInt(buf.readUInt32LE(at));
    }
    magnitude = value.toString();
  } else {
    magnitude = String(middle * 0x100000000 + low);
  }
  return scaledText(buf[start] !== 1, magnitude, scale);
};

// SMALLMONEY is an int32, MONEY a signed high word then an unsigned low word, both in ten-thousandths.
const money: Decode = (buf, start, length) => {
  if (length === 4) {
    const units = buf.readInt32LE(start);
    return scaledText(units < 0, String(Math.abs(units)), 4);
  }
  const high = buf.readInt32LE(start);
  const low = buf.readUInt32LE(start + 4);
  if (high >= -0x200000 && high < 0x200000) {
    const units = high * 0x100000000 + low;
    return scaledText(units < 0, String(Math.abs(units)), 4);
  }
  const units = (BigInt(high) << 32n) | BigInt(low);
  return scaledText(units < 0n, (units < 0n ? -units : units).toString(), 4);
};

// SMALLDATETIME is days and minutes; DATETIME is days and 1/300 seconds, which the server shows as .000/.003/.007.
const dateTime: Decode = (buf, start, length) => {
  if (length === 4) {
    const minutes = buf.readUInt16LE(start + 2);
    return `${dateText(DAYS_TO_1900 + buf.readUInt16LE(start))} ${timeText(minutes * 60, 0)}`;
  }
  const milliseconds = Math.round((buf.readUInt32LE(start + 4) * 10) / 3);
  return `${dateText(DAYS_TO_1900 + buf.readInt32LE(start))} ${timeText(milliseconds, 3)}`;
};

const date: Decode = (buf, start) => dateText(buf.readUIntLE(start, 3));

const time: Decode = (buf, start, length, scale) => timeText(buf.readUIntLE(start, length), scale);

const dateTime2: Decode = (buf, start, length, scale) =>
  `${dateText(buf.readUIntLE(start + length - 3, 3))} ${timeText(buf.readUIntLE(start, length - 3), scale)}`;

// Sent as a UTC time and date plus the offset in minutes; the server writes the local time and the offset.
const dateTimeOffset: Decode = (buf, start, length, scale) => {
  const offset = buf.readInt16LE(start + length - 2);
  const perDay = 86400 * 10 ** scale;
  let day = buf.readUIntLE(start + length - 5, 3);
  let units = buf.readUIntLE(start, length - 5) + offset * 60 * 10 ** scale;
  if (units < 0) {
    units += perDay;
    day -= 1;
  } else if (units >= perDay) {
    units -= perDay;
    day += 1;
  }
  const minutes = Math.abs(offset);
  return `${dateText(day)} ${timeText(units, scale)} ${offset < 0 ? '-' : '+'}${TWO[Math.floor(minutes / 60)]}:${TWO[minutes % 60]}`;
};

// REAL is a float32; widened to a double, 0.1 would read 0.10000000149011612. Use its shortest form.
const real: Decode = (buf, start) => {
  const value = buf.readFloatLE(start);
  for (let digits = 6; digits < 9; digits += 1) {
    const shortest = Number(value.toPrecision(digits));
    if (Math.fround(shortest) === value) {
      return shortest;
    }
  }
  return Number(value.toPrecision(9));
};

/** Throwing this makes tedious's row parser wait for the next packet and read the cell again. */
function need(buf: Buffer, end: number): void {
  if (buf.length < end) {
    throw new helpers.NotEnoughDataError(end);
  }
}

function fixed(buf: Buffer, offset: number, length: number, decode: Decode, scale = 0) {
  need(buf, offset + length);
  return new helpers.Result<unknown>(decode(buf, offset, length, scale), offset + length);
}

/** A cell that starts with its own length byte, where zero is NULL. */
function prefixed(buf: Buffer, offset: number, decode: Decode, scale = 0) {
  need(buf, offset + 1);
  const length = buf[offset]!;
  return length === 0
    ? new helpers.Result<unknown>(null, offset + 1)
    : fixed(buf, offset + 1, length, decode, scale);
}

/** sql_variant is uint32 length, base type, property byte count, properties (scale), then the value. */
function variant(tedious: ReadValue, ...args: Parameters<ReadValue>) {
  const [buf, offset] = args;
  need(buf, offset + 4);
  const total = buf.readUInt32LE(offset);
  if (total === 0) {
    return tedious(...args);
  }
  need(buf, offset + 4 + total);
  const properties = buf[offset + 5]!;
  const read = (decode: Decode, scale = 0) =>
    fixed(buf, offset + 6 + properties, total - 2 - properties, decode, scale);
  switch (dataTypes.TYPE[buf[offset + 4]!]?.name) {
    case 'DecimalN':
    case 'NumericN':
      return read(decimal, buf[offset + 7]);
    case 'Money':
    case 'SmallMoney':
      return read(money);
    case 'DateTime':
    case 'SmallDateTime':
      return read(dateTime);
    case 'Date':
      return read(date);
    case 'Time':
      return read(time, buf[offset + 6]);
    case 'DateTime2':
      return read(dateTime2, buf[offset + 6]);
    case 'DateTimeOffset':
      return read(dateTimeOffset, buf[offset + 6]);
    case 'Real':
      return read(real);
    default:
      return tedious(...args);
  }
}

export function exactReadValue(tedious: ReadValue): ReadValue {
  return (buf, offset, metadata, options) => {
    const scale = metadata.scale;
    switch (metadata.type.name) {
      case 'DecimalN':
      case 'NumericN':
        return prefixed(buf, offset, decimal, scale);
      case 'MoneyN':
        return prefixed(buf, offset, money);
      case 'Money':
        return fixed(buf, offset, 8, money);
      case 'SmallMoney':
        return fixed(buf, offset, 4, money);
      case 'DateTimeN':
        return prefixed(buf, offset, dateTime);
      case 'DateTime':
        return fixed(buf, offset, 8, dateTime);
      case 'SmallDateTime':
        return fixed(buf, offset, 4, dateTime);
      case 'Date':
        return prefixed(buf, offset, date);
      case 'Time':
        return prefixed(buf, offset, time, scale);
      case 'DateTime2':
        return prefixed(buf, offset, dateTime2, scale);
      case 'DateTimeOffset':
        return prefixed(buf, offset, dateTimeOffset, scale);
      case 'Real':
        return fixed(buf, offset, 4, real);
      case 'FloatN':
        need(buf, offset + 1);
        return buf[offset] === 4 ? prefixed(buf, offset, real) : tedious(buf, offset, metadata, options);
      case 'Variant':
        return variant(tedious, buf, offset, metadata, options);
      default:
        return tedious(buf, offset, metadata, options);
    }
  };
}

const EXACT_TYPES = new Set(['decimal', 'numeric', 'money', 'smallmoney', 'datetime', 'smalldatetime', 'date', 'time', 'datetime2', 'datetimeoffset']);

/**
 * Checks the first value of every column that has to be exact. If tedious ever stops looking up the function
 * replaced below, numbers would lose digits without a sign of it: then the query fails instead.
 */
export function exactnessCheck(columns: readonly { readonly name: string; readonly type?: string }[]): (row: readonly unknown[]) => void {
  let unchecked = columns.flatMap((column, index) => (EXACT_TYPES.has(column.type ?? '') ? [index] : []));
  return (row) => {
    if (unchecked.length === 0) {
      return;
    }

    unchecked = unchecked.filter((index) => {
      const value = row[index];
      if (typeof value === 'number' || value instanceof Date) {
        throw new Error(`The SQL Server column "${columns[index]!.name}" could not be read exactly. Convert it to text in the query, for example CAST(... AS varchar(50)).`);
      }
      return value === null || value === undefined;
    });
  };
}

let installed = false;

/** Process-wide and idempotent: tedious offers no per-connection hook. */
export function installExactValueParsing(): void {
  if (!installed) {
    installed = true;
    (valueParser as { readValue: ReadValue }).readValue = exactReadValue(valueParser.readValue);
  }
}

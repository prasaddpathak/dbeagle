/**
 * Large `varchar` values without the scratch buffer.
 *
 * tedious decodes every (max) value through iconv-lite, which first builds a UTF-16 copy twice its size,
 * even when the bytes are plain ASCII and so already are the text. This replaces `PLPReader.read` for
 * `varchar` only: the reader is asked for the bytes, and iconv-lite is used only for bytes above 0x7F.
 * Like exactValues.ts this depends on tedious internals. If they look different it leaves tedious as it is,
 * which reads the same text with more memory. test/mssqlLargeText.test.ts shows whether it is in use.
 */
/* eslint-disable @typescript-eslint/no-require-imports -- the classes tedious itself reads */
import { isAscii } from 'node:buffer';

import iconv from 'iconv-lite';

import valueParser = require('tedious/lib/value-parser');

interface PlpReader {
  metadata: { readonly type: { readonly name: string }; readonly collation?: { readonly codepage?: string } };
  read(parser: unknown): unknown;
}

const BINARY = { type: { name: 'VarBinary' } };

let installed = false;

/** Process-wide and idempotent, like the exact value parsing. Returns whether it is in use. */
export function installLargeTextParsing(
  parser = valueParser as unknown as { readonly PLPReader?: { readonly prototype?: Partial<PlpReader> } },
): boolean {
  if (installed) {
    return true;
  }

  const reader = parser.PLPReader?.prototype as PlpReader | undefined;
  if (typeof reader?.read !== 'function') {
    return false;
  }

  installed = true;
  const read = reader.read;
  reader.read = function (this: PlpReader, parser: unknown): unknown {
    const { metadata } = this;
    if (metadata?.type?.name !== 'VarChar') {
      return read.call(this, parser);
    }

    // The type only decides what is made of the finished bytes, and a value that is not all here yet throws.
    this.metadata = BINARY;
    try {
      const bytes = read.call(this, parser);
      if (!Buffer.isBuffer(bytes)) {
        return bytes;
      }
      return isAscii(bytes) ? bytes.toString('latin1') : iconv.decode(bytes, metadata.collation?.codepage ?? 'utf8');
    } finally {
      this.metadata = metadata;
    }
  };
  return true;
}

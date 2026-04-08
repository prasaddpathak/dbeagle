import { decode } from '@msgpack/msgpack';
import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  window: {
    showErrorMessage: vi.fn(),
  },
}));

import { NativeResultStore } from '../src/native/nativeBinding';
import { normalizeNativePayload } from '../src/native/serialization';
import type { NativeModule } from '../src/native/nativeBinding';

describe('normalizeNativePayload', () => {
  it('converts non-JSON runtime values into a stable native payload shape', () => {
    const value = normalizeNativePayload({
      createdAt: new Date('2026-04-08T12:34:56.789Z'),
      orderId: 42n,
      price: Number.NaN,
      growth: Number.POSITIVE_INFINITY,
      payload: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
      nested: {
        values: [1, undefined, new Date('2026-04-01T00:00:00.000Z')],
      },
    });

    expect(value).toEqual({
      createdAt: '2026-04-08T12:34:56.789Z',
      orderId: '42',
      price: 'NaN',
      growth: 'Infinity',
      payload: 'base64:3q2+7w==',
      nested: {
        values: [1, null, '2026-04-01T00:00:00.000Z'],
      },
    });
  });
});

describe('NativeResultStore', () => {
  it('normalizes appendPage payloads before MessagePack encoding', () => {
    let decodedPayload: unknown;

    class MockResultStore {
      appendPage(payload: Buffer): number {
        decodedPayload = decode(payload);
        return 2;
      }

      finalizeStore(): void {}

      isFinalized(): boolean {
        return false;
      }

      rowCount(): number {
        return 0;
      }

      countRows(): number {
        return 0;
      }

      getPage(): Buffer {
        return Buffer.alloc(0);
      }

      chart(): Buffer {
        return Buffer.alloc(0);
      }

      exportCsv(): number {
        return 0;
      }

      exportJson(): number {
        return 0;
      }
    }

    const store = new NativeResultStore({
      configureNativeThreads: () => undefined,
      ResultStore: MockResultStore,
    } as unknown as NativeModule);

    store.appendPage({
      columns: [{ name: 'month', type: 'timestamp' }, { name: 'total', type: 'numeric' }],
      rows: [[new Date('2026-04-01T00:00:00.000Z'), 150n, Buffer.from([1, 2, 3])]],
    });

    expect(decodedPayload).toEqual({
      columns: [{ name: 'month', type: 'timestamp' }, { name: 'total', type: 'numeric' }],
      rows: [['2026-04-01T00:00:00.000Z', '150', 'base64:AQID']],
    });
  });
});

import { describe, expect, it } from 'vitest';
import { newUuid } from './object';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('newUuid', () => {
  it('randomUUID 不可用时用 getRandomValues 生成 v4', () => {
    const original = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: {
        getRandomValues: (bytes: Uint8Array) => {
          bytes.fill(0);
          return bytes;
        },
      },
    });
    try {
      expect(newUuid()).toBe('00000000-0000-4000-8000-000000000000');
    } finally {
      Object.defineProperty(globalThis, 'crypto', { configurable: true, value: original });
    }
  });

  it('randomUUID 抛错时仍回退为合法 UUID', () => {
    const original = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: {
        randomUUID: () => {
          throw new Error('insecure context');
        },
        getRandomValues: (bytes: Uint8Array) => {
          bytes.fill(1);
          return bytes;
        },
      },
    });
    try {
      expect(newUuid()).toMatch(UUID_V4);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { configurable: true, value: original });
    }
  });
});

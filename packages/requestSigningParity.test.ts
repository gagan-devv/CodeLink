import { describe, it, expect, vi } from 'vitest';
import { generateKeyPairSync } from 'crypto';
import {
  KeyManager,
  buildCanonicalRequestString as extensionBuildCanonical,
} from './vscode-extension/src/auth/KeyManager';
import { authFetch } from './vscode-extension/src/auth/authClient';
import {
  buildCanonicalRequestString as companionBuildCanonical,
  buildSignedRequestHeaders as companionBuildHeaders,
} from './companion/src/transport/DaemonRelayManager';

vi.mock('vscode', () => ({
  window: {
    createOutputChannel: vi.fn(() => ({
      appendLine: vi.fn(),
      dispose: vi.fn(),
    })),
  },
}));

describe('Laptop request signing v2 parity (extension vs companion)', () => {
  it('produces byte-identical canonical strings for the same inputs', () => {
    const cases = [
      {
        method: 'POST',
        path: '/v1/sessions',
        ts: '1700000000000',
        nonce: '0123456789abcdef0123456789abcdef',
        body: '{"laptopId":"lap-1","requestedAt":1700000000000}',
      },
      {
        method: 'POST',
        path: '/v1/sessions/sess_abc/companion-token',
        ts: '1700000000123',
        nonce: 'abcdef0123456789abcdef0123456789',
        body: '{}',
      },
      {
        method: 'DELETE',
        path: '/v1/sessions/sess_abc',
        ts: '1700000000456',
        nonce: 'fedcba9876543210fedcba9876543210',
        body: '',
      },
      {
        method: 'GET',
        path: '/v1/sessions/sess_abc/status',
        ts: '1700000000789',
        nonce: '00112233445566778899aabbccddeeff',
        body: '',
      },
    ];

    for (const c of cases) {
      const extCanonical = extensionBuildCanonical(c.method, c.path, c.ts, c.nonce, c.body);
      const compCanonical = companionBuildCanonical(c.method, c.path, c.ts, c.nonce, c.body);
      expect(Buffer.from(extCanonical, 'utf8').equals(Buffer.from(compCanonical, 'utf8'))).toBe(true);
      expect(extCanonical).toBe(compCanonical);
    }
  });

  it('includes all four required X-Laptop-* headers in both extension and companion', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const compHeaders = companionBuildHeaders(
      'POST',
      '/v1/sessions/sess_abc/companion-token',
      '{}',
      'lap-123',
      privateKey
    );
    expect(Object.keys(compHeaders)).toEqual(
      expect.arrayContaining(['X-Laptop-Id', 'X-Laptop-Sig', 'X-Laptop-Ts', 'X-Laptop-Nonce'])
    );
    expect(compHeaders['X-Laptop-Nonce']).toMatch(/^[0-9a-f]{32}$/);

    const store = new Map<string, string>([
      ['codelink.rsa.privateKey', privateKey],
      ['codelink.rsa.publicKey', publicKey],
    ]);
    const keyManager = new KeyManager({
      get: async (k: string) => store.get(k),
      store: async (k: string, v: string) => {
        store.set(k, v);
      },
      delete: async (k: string) => {
        store.delete(k);
      },
      onDidChange: vi.fn(),
    } as any);

    const originalFetch = global.fetch;
    let capturedHeaders: Record<string, string> = {};
    global.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedHeaders = (init?.headers as Record<string, string>) || {};
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () => '{}',
      } as any;
    }) as any;

    try {
      await authFetch('http://localhost:8081/v1/sessions/sess_abc', {
        method: 'DELETE',
        authUrl: 'http://localhost:8081',
        laptopId: 'lap-123',
        keyManager,
      });
    } finally {
      global.fetch = originalFetch;
    }

    expect(Object.keys(capturedHeaders)).toEqual(
      expect.arrayContaining(['X-Laptop-Id', 'X-Laptop-Sig', 'X-Laptop-Ts', 'X-Laptop-Nonce'])
    );
    expect(capturedHeaders['X-Laptop-Nonce']).toMatch(/^[0-9a-f]{32}$/);
  });
});

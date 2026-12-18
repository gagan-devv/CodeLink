import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createVerify, generateKeyPairSync } from 'crypto';
import { authFetch } from './authClient';
import { KeyManager, buildCanonicalRequestString } from './KeyManager';
import * as logger from '../logger';

vi.mock('vscode', () => ({
  window: {
    createOutputChannel: vi.fn(() => ({
      appendLine: vi.fn(),
      dispose: vi.fn(),
    })),
  },
}));

describe('authFetch', () => {
  const originalFetch = global.fetch;
  let loggedLines: string[];

  beforeEach(() => {
    loggedLines = [];
    vi.spyOn(logger, 'logLine').mockImplementation((line: string) => {
      loggedLines.push(line);
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('handles 2xx response and does not log non-2xx error', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => JSON.stringify({ success: true }),
    })) as any;

    const res = await authFetch<{ success: boolean }>('http://localhost:8081/v1/sessions/123/status', {
      method: 'GET',
      authUrl: 'http://localhost:8081',
      laptopId: 'lap-123',
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(loggedLines).toHaveLength(0);
  });

  it('logs non-2xx response with method, url, authServiceUrl, laptopId, status, and truncated body', async () => {
    const errorBody = JSON.stringify({ error: 'unauthorized', reason: 'bad signature' });
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      headers: new Headers(),
      text: async () => errorBody,
    })) as any;

    const res = await authFetch('http://localhost:8081/v1/sessions', {
      method: 'POST',
      authUrl: 'http://localhost:8081',
      laptopId: 'lap-abc',
      body: JSON.stringify({ laptopId: 'lap-abc', requestedAt: Date.now() }),
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
    expect(res.bodyText).toBe(errorBody);
    expect(loggedLines).toHaveLength(1);
    const log = loggedLines[0];
    expect(log).toContain('method=POST');
    expect(log).toContain('url=http://localhost:8081/v1/sessions');
    expect(log).toContain('authServiceUrl=http://localhost:8081');
    expect(log).toContain('laptopId=lap-abc');
    expect(log).toContain('status=401');
    expect(log).toContain(`body=${errorBody}`);
    // Check it is strictly a single line
    expect(log.split('\n')).toHaveLength(1);
  });

  it('truncates body > 500 characters and removes newlines in log', async () => {
    const longBody = 'A'.repeat(600) + '\nB\nC';
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      headers: new Headers(),
      text: async () => longBody,
    })) as any;

    await authFetch('http://localhost:8081/v1/laptops/register', {
      method: 'POST',
      headers: { 'X-Laptop-Id': 'lap-header-456' },
    });

    expect(loggedLines).toHaveLength(1);
    const log = loggedLines[0];
    expect(log).toContain('laptopId=lap-header-456');
    expect(log).toContain('body=' + 'A'.repeat(500) + '...');
    expect(log.split('\n')).toHaveLength(1);
  });

  it('logs network exception on fetch failure', async () => {
    global.fetch = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:8081');
    }) as any;

    await expect(
      authFetch('http://localhost:8081/v1/sessions', {
        method: 'POST',
        laptopId: 'lap-fail',
      })
    ).rejects.toThrow('connect ECONNREFUSED');

    expect(loggedLines).toHaveLength(1);
    expect(loggedLines[0]).toContain('error=connect ECONNREFUSED');
    expect(loggedLines[0].split('\n')).toHaveLength(1);
  });

  it('signs method and pathname without query string and sets all four laptop auth headers when keyManager is provided', async () => {
    const signRequest = vi.fn(async () => ({
      signature: 'signed-b64',
      timestamp: '1700000000123',
      nonce: '0123456789abcdef0123456789abcdef',
    }));
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => JSON.stringify({ ok: true }),
    }));
    global.fetch = fetchMock as any;

    await authFetch('http://localhost:8081/v1/sessions/sess_xyz?ignored=1', {
      method: 'DELETE',
      authUrl: 'http://localhost:8081',
      laptopId: 'lap-123',
      keyManager: { signRequest } as any,
    });

    expect(signRequest).toHaveBeenCalledWith('DELETE', '/v1/sessions/sess_xyz', '');
    const sentHeaders = (fetchMock.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>;
    expect(sentHeaders['X-Laptop-Id']).toBe('lap-123');
    expect(sentHeaders['X-Laptop-Sig']).toBe('signed-b64');
    expect(sentHeaders['X-Laptop-Ts']).toBe('1700000000123');
    expect(sentHeaders['X-Laptop-Nonce']).toBe('0123456789abcdef0123456789abcdef');
  });

  it('decodes and signs Uint8Array and Buffer UTF-8 JSON bodies accurately when keyManager is provided', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const secrets = new Map<string, string>([
      ['codelink.rsa.privateKey', privateKey],
      ['codelink.rsa.publicKey', publicKey],
    ]);
    const keyManager = new KeyManager({
      get: async (k: string) => secrets.get(k),
      store: async (k: string, v: string) => {
        secrets.set(k, v);
      },
      delete: async (k: string) => {
        secrets.delete(k);
      },
      onDidChange: vi.fn(),
    } as any);
    const signSpy = vi.spyOn(keyManager, 'signRequest');

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 201,
      statusText: 'Created',
      headers: new Headers(),
      text: async () => JSON.stringify({ sessionId: 'sess_1' }),
    }));
    global.fetch = fetchMock as any;

    const jsonText = JSON.stringify({ laptopId: 'lap-utf8', note: 'hello-€' });
    const uint8Body = new TextEncoder().encode(jsonText);
    await authFetch('http://localhost:8081/v1/sessions', {
      method: 'POST',
      laptopId: 'lap-utf8',
      keyManager,
      body: uint8Body,
    });

    expect(signSpy).toHaveBeenLastCalledWith('POST', '/v1/sessions', jsonText);
    const firstCallInit = fetchMock.mock.calls[0]?.[1];
    expect(firstCallInit?.body).toBe(uint8Body);
    const firstHeaders = (firstCallInit?.headers ?? {}) as Record<string, string>;
    const firstCanonical = buildCanonicalRequestString(
      'POST',
      '/v1/sessions',
      firstHeaders['X-Laptop-Ts'],
      firstHeaders['X-Laptop-Nonce'],
      jsonText
    );
    const verifier1 = createVerify('SHA256');
    verifier1.update(firstCanonical);
    expect(verifier1.verify(publicKey, firstHeaders['X-Laptop-Sig'], 'base64')).toBe(true);

    const bufferBody = Buffer.from(jsonText, 'utf8');
    await authFetch('http://localhost:8081/v1/sessions', {
      method: 'POST',
      laptopId: 'lap-utf8',
      keyManager,
      body: bufferBody,
    });

    expect(signSpy).toHaveBeenLastCalledWith('POST', '/v1/sessions', jsonText);
    const secondCallInit = fetchMock.mock.calls[1]?.[1];
    expect(secondCallInit?.body).toBe(bufferBody);
    const secondHeaders = (secondCallInit?.headers ?? {}) as Record<string, string>;
    const secondCanonical = buildCanonicalRequestString(
      'POST',
      '/v1/sessions',
      secondHeaders['X-Laptop-Ts'],
      secondHeaders['X-Laptop-Nonce'],
      jsonText
    );
    const verifier2 = createVerify('SHA256');
    verifier2.update(secondCanonical);
    expect(verifier2.verify(publicKey, secondHeaders['X-Laptop-Sig'], 'base64')).toBe(true);
  });

  it('signs null body as empty string when keyManager is provided', async () => {
    const signRequest = vi.fn(async () => ({
      signature: 'signed-b64',
      timestamp: '1700000000123',
      nonce: '0123456789abcdef0123456789abcdef',
    }));
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => '{}',
    })) as any;

    await authFetch('http://localhost:8081/v1/sessions/sess_1/status', {
      method: 'GET',
      laptopId: 'lap-123',
      keyManager: { signRequest } as any,
      body: null,
    });

    expect(signRequest).toHaveBeenCalledWith('GET', '/v1/sessions/sess_1/status', '');
  });

  it('rejects unsupported non-string BodyInit and invalid UTF-8 Uint8Array instead of silently signing empty body', async () => {
    const signRequest = vi.fn(async () => ({
      signature: 'should-not-sign',
      timestamp: '1700000000123',
      nonce: '0123456789abcdef0123456789abcdef',
    }));
    const fetchMock = vi.fn();
    global.fetch = fetchMock as any;

    const formData = new FormData();
    formData.append('a', '1');
    const urlParams = new URLSearchParams({ a: '1' });
    const stream = new ReadableStream();
    const arrayBuffer = new TextEncoder().encode('{}').buffer;
    const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);

    for (const unsupportedBody of [
      formData,
      urlParams,
      stream,
      arrayBuffer,
      invalidUtf8,
    ] as RequestInit['body'][]) {
      await expect(
        authFetch('http://localhost:8081/v1/sessions', {
          method: 'POST',
          laptopId: 'lap-123',
          keyManager: { signRequest } as any,
          body: unsupportedBody,
        })
      ).rejects.toThrow();
    }

    expect(signRequest).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

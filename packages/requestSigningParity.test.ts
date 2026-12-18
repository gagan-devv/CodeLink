import { describe, it, expect, vi } from 'vitest';
import { createSign, createVerify, generateKeyPairSync } from 'crypto';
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

  it('matches the deterministic cross-language Section 6 golden test vector across extension and companion', async () => {
    const publicKey = [
      '-----BEGIN PUBLIC KEY-----',
      'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApKVK0ReMKFN+W069X4Lx',
      'RqTV3nTmqEGf2LSAp6sj8R7JBjNRmVmmS5GQLdmeG15N66SRSFObZUz5GUq3oUQ2',
      'xEwenX47pa2oZY1SrodrB5Q70hwIfNm/2gIShiGupmy9Fn6X5z+74e8AHiEiC8LX',
      'ED/gROEqVgvL3FHxp340KIPDL+fGY1uDeYASMoKzAqBGx//fmQqA3/e2D8S6ctT3',
      'ldl3il9vPhEYpTToART6PRqabz+B2cUdpgCXi9awHJojQ8zHglgthbemPyTTxgxv',
      '3T3Jdig2SjD0oIk30RY9XKxn3/EnD9BlXfprP9XKyn7YtTG1pdt1NAKIpVOaF2mu',
      'HwIDAQAB',
      '-----END PUBLIC KEY-----',
    ].join('\n');

    const privateKey = [
      '-----BEGIN PRIVATE KEY-----',
      'MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCkpUrRF4woU35b',
      'Tr1fgvFGpNXedOaoQZ/YtICnqyPxHskGM1GZWaZLkZAt2Z4bXk3rpJFIU5tlTPkZ',
      'SrehRDbETB6dfjulrahljVKuh2sHlDvSHAh82b/aAhKGIa6mbL0WfpfnP7vh7wAe',
      'ISILwtcQP+BE4SpWC8vcUfGnfjQog8Mv58ZjW4N5gBIygrMCoEbH/9+ZCoDf97YP',
      'xLpy1PeV2XeKX28+ERilNOgBFPo9GppvP4HZxR2mAJeL1rAcmiNDzMeCWC2Ft6Y/',
      'JNPGDG/dPcl2KDZKMPSgiTfRFj1crGff8ScP0GVd+ms/1crKfti1MbWl23U0Aoil',
      'U5oXaa4fAgMBAAECggEAClNLY92ELqs9y2AexDSkCPghaXgPVxH2glKfluRGtsJl',
      'fPwO6/0RTr/sONPi9Hhvjo2dhtmnbyzqmklzRqvOe3UCnoHiH7vKScQZIVTgw3Lq',
      'ZXzYk2vcekGTA9Js74b2PMjnodr/X2XrrfgJ+I7Zie1XlTpBu2+18zU4YHarsram',
      '22YNW7fph0wf+vqqqZVUcSzN3cf9GjVGPGvO0zCPrnHtRAG5LTMtWv8vA71VmMWK',
      'b3pTD+5cGk/lZa6X0EbDOfPp5PSKiPpaEfbr84niHm5pCeYWZl69BQy9zrJ7NnHW',
      'NN4XjAJ5IxrFWznGT7tD5Poj+zLaSLtJJp3kvm9bcQKBgQDejeutYbbk10xOvpx2',
      '1iOxE0ZeTWsCNuaZz1/wU9pMCOhXB8BV6IpbjpPNl5SaHguSlUVdGwqax/kpuN1Z',
      'HCOZjis5UENl0OFYogloBKhkVCwa1xkRMzKJL+Y7RII2DHtRQun6oBY2hmG4qoiZ',
      '6yMWtALXdBsXwpUCmneLgohY5QKBgQC9Y4Q1zB8ffhjmg44u9A4V/GbY9Y0gmDnR',
      'hqacltuYzT8g41qiTubgFTm0s7nYdBJxjTEr9FTbReyKAREqObs1k8zqszzM2AlQ',
      'NcX332xpsaW1lAbHoXMPJMktasz277S5A6iYj34RGGF7hYjkCnzLFVymzMtcGUGO',
      'ZRxgh+sOswKBgDP5PsXB4R12Lirhltal0bYDw1Y4jDn7KkVXSZdtbbh+CAxzEfa+',
      'FLmnBVto/9oyFA/KbmV88DAPbV/R/VdXG/U7X1rGJMc9TbMOPFYfaFft1FL8Uq1S',
      'oIWrOwAyUppetdnXX58ZDbb0ERQ4NyiC4jHmHhfE1KLq3TO7cRmShVcFAoGACzKu',
      'J4wpLvCCwmZ26rnNd2lUH3HtZUb67DOc+FdHJrLED8rBmiU2K3u1zMRvsaezS3mA',
      'tcudlNV+le5YOHnvYsyZaiss5iPD8TUsvmo8e8dgN+tHt1gJeJTBPGk7M0KbGfFo',
      'b5TUbGhXozkTDgC8vjlGICqtv4VSxfuegOqocFcCgYAshtl3gSZWgyLWTGOV8Yyd',
      'eemqwwBrDZgU9HO7r92JMPHz+I0uIBs7d7/43sxncHk30kT8WjWLmPHYDaSWpgzq',
      'A8eE45uIwXTdDuSZDnhjWqFcTGgZbX29U0aYT39USPTYjtHgGIMztDqnx35EFsUW',
      'Ph11xR/4KdG5QODiAv8uWA==',
      '-----END PRIVATE KEY-----',
    ].join('\n');

    const method = 'POST';
    const url = 'http://localhost:8081/v1/sessions/sess_golden%201/companion-token?ignored=1';
    const path = new URL(url).pathname;
    const timestamp = '1700000000123';
    const nonce = '0123456789abcdef0123456789abcdef';
    const body = '{}';
    const expectedCanonical = [
      'POST',
      '/v1/sessions/sess_golden%201/companion-token',
      '1700000000123',
      '0123456789abcdef0123456789abcdef',
      '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
    ].join('\n');
    const expectedSignature =
      'Kw7/AqjGd7QTk7sZ0gyec3HzTK09QhEeXxUDvoZc04hrcpS8bZ7meUeyZs6a2jDEch1uCYKXpHr3RQOkoX9DwDTvXp2oy239secufpI6B+YJCtpcOeIfgjCvk2vQB/EYwbx+6JkVVN2lBYLls0I/HdoLlxhSgHn0ojHWzHnVjPYcQ/zRF7NJGVkk+XTdyyYZYxlqmaiF4Kcy65Wk71D6spAB1KUi7O4cYd7AQtOo/tTuEuC9uXehSC1w0pMSkFkW/mcbGtFOZ2EeXdEdcKN7v6XeB7K701pzMlsxShuS8rOt6ZTA+S9VJbhhBFPghXEVLRg+pIXpWnCLklWEKWv6sA==';

    expect(path).toBe('/v1/sessions/sess_golden%201/companion-token');

    const extCanonical = extensionBuildCanonical(method, path, timestamp, nonce, body);
    const compCanonical = companionBuildCanonical(method, path, timestamp, nonce, body);
    expect(extCanonical).toBe(expectedCanonical);
    expect(compCanonical).toBe(expectedCanonical);

    const signer = createSign('SHA256');
    signer.update(expectedCanonical);
    const actualSignature = signer.sign(privateKey, 'base64');
    expect(actualSignature).toBe(expectedSignature);

    const goldenVerifier = createVerify('SHA256');
    goldenVerifier.update(expectedCanonical);
    expect(goldenVerifier.verify(publicKey, expectedSignature, 'base64')).toBe(true);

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

    const extSigned = await keyManager.signRequest(method, path, body);
    const extSignedCanonical = extensionBuildCanonical(
      method,
      path,
      extSigned.timestamp,
      extSigned.nonce,
      body
    );
    const extVerifier = createVerify('SHA256');
    extVerifier.update(extSignedCanonical);
    expect(extVerifier.verify(publicKey, extSigned.signature, 'base64')).toBe(true);

    const compHeaders = companionBuildHeaders(method, path, body, 'lap-golden', privateKey);
    const compSignedCanonical = companionBuildCanonical(
      method,
      path,
      compHeaders['X-Laptop-Ts'],
      compHeaders['X-Laptop-Nonce'],
      body
    );
    const compVerifier = createVerify('SHA256');
    compVerifier.update(compSignedCanonical);
    expect(compVerifier.verify(publicKey, compHeaders['X-Laptop-Sig'], 'base64')).toBe(true);
  });
});

import { describe, it, expect } from 'vitest';
import { sanitizeErrorMessage } from './redactError';

describe('sanitizeErrorMessage', () => {
  it('redacts full PEM private key blocks', () => {
    const pkcs8 =
      'Error: -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY----- failed';
    expect(sanitizeErrorMessage(pkcs8)).toBe('Error: [REDACTED KEY] failed');

    const rsa =
      '-----BEGIN RSA PRIVATE KEY-----\nLINE1\nLINE2\n-----END RSA PRIVATE KEY-----';
    expect(sanitizeErrorMessage(rsa)).toBe('[REDACTED KEY]');

    const ec =
      '-----BEGIN EC PRIVATE KEY-----\nECDATA+123/==\n-----END EC PRIVATE KEY-----';
    expect(sanitizeErrorMessage(ec)).toBe('[REDACTED KEY]');
  });

  it('redacts truncated PEM blocks without an END footer', () => {
    const truncated = 'err -----BEGIN RSA PRIVATE KEY-----\nTRUNCATED_KEY_MATERIAL\nMORE';
    expect(sanitizeErrorMessage(truncated)).toBe('err [REDACTED KEY]');
  });

  it('redacts JWT and base64 Bearer tokens', () => {
    expect(sanitizeErrorMessage('Auth failed: Bearer header.payload.signature')).toBe(
      'Auth failed: token=[REDACTED]'
    );
    expect(sanitizeErrorMessage('Authorization: Bearer abc+def/123==')).toBe(
      'Authorization: token=[REDACTED]'
    );
  });

  it('redacts token= and token: key-value pairs case-insensitively', () => {
    expect(sanitizeErrorMessage('url?token=my_secret_token_99&foo=bar')).toBe(
      'url?token=[REDACTED]&foo=bar'
    );
    expect(sanitizeErrorMessage('TOKEN: AbC-123_xyz.456+/=')).toBe('token=[REDACTED]');
    expect(sanitizeErrorMessage('bearer    some.jwt.tok')).toBe('token=[REDACTED]');
  });

  it('redacts multiple secrets in a single message', () => {
    const msg =
      'Failed with Bearer hdr.pld.sig, token=sec_123 and -----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----';
    const out = sanitizeErrorMessage(msg);
    expect(out).toBe('Failed with token=[REDACTED], token=[REDACTED] and [REDACTED KEY]');
  });

  it('leaves normal error messages intact', () => {
    const msg = 'Connection refused at 127.0.0.1:8081 (ECONNREFUSED)';
    expect(sanitizeErrorMessage(msg)).toBe(msg);
  });
});

import * as vscode from 'vscode';
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'crypto';

const PRIVATE_KEY_SECRET = 'codelink.rsa.privateKey';
const PUBLIC_KEY_SECRET = 'codelink.rsa.publicKey';

export interface SignedRequest {
  signature: string;
  timestamp: string;
  nonce: string;
}

export function buildCanonicalRequestString(
  method: string,
  requestPath: string,
  timestampMs: string,
  nonce: string,
  body: string
): string {
  const bodyHashHex = createHash('sha256').update(body, 'utf8').digest('hex');
  return `${method.toUpperCase()}\n${requestPath}\n${timestampMs}\n${nonce}\n${bodyHashHex}`;
}

export class KeyManager {
  constructor(private readonly secrets: vscode.SecretStorage) {}

  async hasKeyPair(): Promise<boolean> {
    const privateKeyPem = await this.secrets.get(PRIVATE_KEY_SECRET);
    const publicKeyPem = await this.secrets.get(PUBLIC_KEY_SECRET);
    return (
      typeof privateKeyPem === 'string' &&
      privateKeyPem.length > 0 &&
      typeof publicKeyPem === 'string' &&
      publicKeyPem.length > 0
    );
  }

  async getOrCreateKeyPair(): Promise<{ privateKeyPem: string; publicKeyPem: string }> {
    let privateKeyPem = await this.secrets.get(PRIVATE_KEY_SECRET);
    let publicKeyPem = await this.secrets.get(PUBLIC_KEY_SECRET);

    if (!privateKeyPem || !publicKeyPem) {
      const { privateKey, publicKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      privateKeyPem = privateKey;
      publicKeyPem = publicKey;

      await this.secrets.store(PRIVATE_KEY_SECRET, privateKeyPem);
      await this.secrets.store(PUBLIC_KEY_SECRET, publicKeyPem);
    }

    return { privateKeyPem, publicKeyPem };
  }

  async getPublicKeyPem(): Promise<string> {
    const { publicKeyPem } = await this.getOrCreateKeyPair();
    return publicKeyPem;
  }

  async signRequest(method: string, requestPath: string, body: string): Promise<SignedRequest> {
    const { privateKeyPem } = await this.getOrCreateKeyPair();
    const timestamp = Date.now().toString();
    const nonce = randomBytes(16).toString('hex');
    const canonical = buildCanonicalRequestString(method, requestPath, timestamp, nonce, body);
    const signer = createSign('SHA256');
    signer.update(canonical);
    const signature = signer.sign(privateKeyPem, 'base64');
    return { signature, timestamp, nonce };
  }

  async clearKeys(): Promise<void> {
    await this.secrets.delete(PRIVATE_KEY_SECRET);
    await this.secrets.delete(PUBLIC_KEY_SECRET);
  }
}

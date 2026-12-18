import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createHash, createSign, randomBytes } from 'crypto';
import { RelayClient } from './RelayClient';
import { CompanionConfig } from '../service/CompanionConfig';
import { SessionTable } from '../session/SessionTable';
import { PairingManager, KeyPair } from '../crypto/PairingManager';
import { PairedDeviceStore } from '../auth/PairedDeviceStore';

export interface PersistedSessionMetadata {
  sessionId: string;
  relayWssUrl?: string;
  authUrl?: string;
  laptopId?: string;
  updatedAt?: number;
}

export interface ActiveSessionConfig {
  sessionId: string;
  relayWssUrl?: string;
  authUrl?: string;
  laptopId?: string;
  privateKeyPem?: string;
  updatedAt?: number;
}

export interface LaptopIdentityConfig {
  laptopId: string;
  privateKeyPem: string;
  publicKeyPem?: string;
  authUrl?: string;
  updatedAt?: number;
}

export interface CompanionTokenResponse {
  companionToken: string;
  sessionId: string;
  relayWss: string;
  expiresAt: number; // Unix timestamp in seconds
}

class MissingCredentialsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MissingCredentialsError';
  }
}

export function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, '[REDACTED KEY]')
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*/g, '[REDACTED KEY]')
    .replace(/(?:bearer\s+|token[=:]\s*)[a-zA-Z0-9_\-.+/=]+/gi, 'token=[REDACTED]');
}

export function getCodeLinkDir(): string {
  return path.join(os.homedir(), '.codelink');
}

export function getActiveSessionFilePath(): string {
  return path.join(getCodeLinkDir(), 'active_session.json');
}

export function getLaptopIdentityFilePath(): string {
  return path.join(getCodeLinkDir(), 'laptop_identity.json');
}

export function loadPersistedSession(): PersistedSessionMetadata | null {
  const filePath = getActiveSessionFilePath();
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed.sessionId !== 'string' || !parsed.sessionId) {
        return null;
      }
      const metadata: PersistedSessionMetadata = {
        sessionId: parsed.sessionId,
      };
      if (typeof parsed.relayWssUrl === 'string') {
        metadata.relayWssUrl = parsed.relayWssUrl;
      }
      if (typeof parsed.authUrl === 'string') {
        metadata.authUrl = parsed.authUrl;
      }
      if (typeof parsed.laptopId === 'string') {
        metadata.laptopId = parsed.laptopId;
      }
      if (typeof parsed.updatedAt === 'number') {
        metadata.updatedAt = parsed.updatedAt;
      }
      return metadata;
    }
  } catch {
    // ignore parse/read errors
  }
  return null;
}

export function loadPersistedIdentity(): LaptopIdentityConfig | null {
  const filePath = getLaptopIdentityFilePath();
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(raw) as LaptopIdentityConfig;
    }
  } catch {
    // ignore parse/read errors
  }
  return null;
}

export function savePersistedSession(
  session: PersistedSessionMetadata | ActiveSessionConfig
): void {
  const dir = getCodeLinkDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore if not owner
    }
  }
  const sanitized: PersistedSessionMetadata = {
    sessionId: session.sessionId,
    ...(session.relayWssUrl !== undefined ? { relayWssUrl: session.relayWssUrl } : {}),
    ...(session.authUrl !== undefined ? { authUrl: session.authUrl } : {}),
    ...(session.laptopId !== undefined ? { laptopId: session.laptopId } : {}),
    updatedAt: session.updatedAt ?? Date.now(),
  };
  const filePath = getActiveSessionFilePath();
  fs.writeFileSync(filePath, JSON.stringify(sanitized, null, 2), {
    mode: 0o600,
    encoding: 'utf8',
  });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore if not owner
  }
}

export function clearPersistedSession(): void {
  const filePath = getActiveSessionFilePath();
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore
  }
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

export function buildSignedRequestHeaders(
  method: string,
  requestPath: string,
  body: string,
  laptopId: string,
  privateKeyPem: string
): Record<string, string> {
  const timestamp = Date.now().toString();
  const nonce = randomBytes(16).toString('hex');
  const canonical = buildCanonicalRequestString(method, requestPath, timestamp, nonce, body);
  const signer = createSign('SHA256');
  signer.update(canonical);
  const sig = signer.sign(privateKeyPem, 'base64');

  return {
    'Content-Type': 'application/json',
    'X-Laptop-Id': laptopId,
    'X-Laptop-Sig': sig,
    'X-Laptop-Ts': timestamp,
    'X-Laptop-Nonce': nonce,
  };
}

export async function requestCompanionToken(
  authUrl: string,
  sessionId: string,
  laptopId: string,
  privateKeyPem: string
): Promise<CompanionTokenResponse> {
  const body = '{}';
  const cleanAuthUrl = authUrl.replace(/\/+$/, '');
  const url = `${cleanAuthUrl}/v1/sessions/${encodeURIComponent(sessionId)}/companion-token`;
  const requestPath = new URL(url).pathname;

  const res = await fetch(url, {
    method: 'POST',
    headers: buildSignedRequestHeaders('POST', requestPath, body, laptopId, privateKeyPem),
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Failed to obtain companion token (${res.status}): ${text.slice(0, 300)}`);
  }

  const data = (await res.json()) as CompanionTokenResponse;
  if (!data.companionToken) {
    throw new Error('Auth service response missing companionToken');
  }
  return data;
}

export class DaemonRelayManager {
  private relayClient: RelayClient | null = null;
  private activeSession: PersistedSessionMetadata | null = null;
  private inMemoryPrivateKeyPem: string | null = null;
  private inMemoryLaptopId: string | null = null;
  private inMemoryAuthUrl: string | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private reconnectBackoffTimer: NodeJS.Timeout | null = null;
  private currentToken: string | null = null;
  private tokenExpiresAt = 0;
  private isConnecting = false;
  private reconnectAttempts = 0;
  private lastError: string | null = null;
  private warnedLegacyIdentity = false;
  private loggedMissingCredentials = false;

  constructor(
    private config: CompanionConfig,
    private sessionTable: SessionTable,
    private pairingManager: PairingManager,
    private deviceStore: PairedDeviceStore,
    private hostKeyPair: KeyPair,
    private defaultAuthUrl: string = 'http://localhost:8081',
    private defaultRelayUrl: string = 'ws://localhost:8082/ws'
  ) {}

  public getRelayClient(): RelayClient | null {
    return this.relayClient;
  }

  public isConnected(): boolean {
    return this.relayClient !== null && this.relayClient.isConnected();
  }

  public getActiveSession(): PersistedSessionMetadata | null {
    return this.activeSession ? { ...this.activeSession } : null;
  }

  public getStatusDetails(): {
    enabled: boolean;
    activeSessionId: string | null;
    relayConnected: boolean;
    lastError: string | null;
  } {
    return {
      enabled: this.config.isEnabled(),
      activeSessionId: this.activeSession?.sessionId ?? null,
      relayConnected: this.isConnected(),
      lastError: this.lastError,
    };
  }

  public hasUsableCredentials(session?: ActiveSessionConfig): boolean {
    const targetSession: ActiveSessionConfig | undefined =
      session ?? this.activeSession ?? undefined;
    const effectiveLaptopId = targetSession?.laptopId ?? this.inMemoryLaptopId;
    const effectivePrivateKeyPem =
      targetSession?.privateKeyPem ??
      (!targetSession?.laptopId || targetSession.laptopId === this.inMemoryLaptopId
        ? this.inMemoryPrivateKeyPem
        : null);
    return Boolean(effectiveLaptopId && effectivePrivateKeyPem);
  }

  private warnIfLegacyIdentityExists(): void {
    if (this.warnedLegacyIdentity) {
      return;
    }
    try {
      if (fs.existsSync(getLaptopIdentityFilePath())) {
        this.warnedLegacyIdentity = true;
        console.warn(
          '[DaemonRelayManager] Deprecated plaintext ~/.codelink/laptop_identity.json detected; CodeLink no longer reads private keys from disk. You may safely delete this file.'
        );
      }
    } catch {
      // ignore stat errors
    }
  }

  public async autoAttachIfAvailable(): Promise<boolean> {
    if (!this.config.isEnabled()) {
      return false;
    }

    this.warnIfLegacyIdentityExists();

    const session = loadPersistedSession();
    if (!session || !session.sessionId) {
      return false;
    }

    if (!this.hasUsableCredentials(session)) {
      this.clearTimers();
      this.lastError = 'Awaiting credentials from VS Code extension (no key in memory)';
      if (!this.loggedMissingCredentials) {
        console.warn(
          `[DaemonRelayManager] Persisted session ${session.sessionId} found, but no signing credential is in memory; waiting for VS Code extension to attach.`
        );
        this.loggedMissingCredentials = true;
      }
      return false;
    }

    await this.attachSession(session);
    return true;
  }

  public async attachSession(
    session: ActiveSessionConfig,
    identity?: LaptopIdentityConfig
  ): Promise<void> {
    this.warnIfLegacyIdentityExists();

    if (this.activeSession && this.activeSession.sessionId !== session.sessionId) {
      this.pairingManager?.invalidateForRelaySession(this.activeSession.sessionId);
      this.currentToken = null;
      this.tokenExpiresAt = 0;
    }

    const incomingKey = session.privateKeyPem ?? identity?.privateKeyPem;
    const incomingLaptopId = session.laptopId ?? identity?.laptopId;
    const incomingAuthUrl = session.authUrl ?? identity?.authUrl;

    if (incomingKey) {
      this.inMemoryPrivateKeyPem = incomingKey;
      this.inMemoryLaptopId = incomingLaptopId ?? this.inMemoryLaptopId;
      this.loggedMissingCredentials = false;
    } else if (incomingLaptopId && incomingLaptopId !== this.inMemoryLaptopId) {
      this.inMemoryPrivateKeyPem = null;
      this.inMemoryLaptopId = incomingLaptopId;
    } else if (incomingLaptopId) {
      this.inMemoryLaptopId = incomingLaptopId;
    }

    if (incomingAuthUrl) {
      this.inMemoryAuthUrl = incomingAuthUrl;
    }

    const effectiveLaptopId = incomingLaptopId ?? this.inMemoryLaptopId ?? undefined;
    const sanitizedSession: PersistedSessionMetadata = {
      sessionId: session.sessionId,
      ...(session.relayWssUrl !== undefined ? { relayWssUrl: session.relayWssUrl } : {}),
      ...(incomingAuthUrl !== undefined ? { authUrl: incomingAuthUrl } : {}),
      ...(effectiveLaptopId !== undefined ? { laptopId: effectiveLaptopId } : {}),
      updatedAt: session.updatedAt ?? Date.now(),
    };
    this.activeSession = sanitizedSession;

    // Persist sanitized session metadata only (never privateKeyPem)
    savePersistedSession(this.activeSession);

    if (!this.config.isEnabled()) {
      console.log(
        '[DaemonRelayManager] Terminal feature disabled; active session stored but not connecting to relay.'
      );
      return;
    }

    await this.connectWithBackoff();
  }

  public async detachSession(): Promise<void> {
    this.clearTimers();
    this.activeSession = null;
    this.inMemoryPrivateKeyPem = null;
    this.inMemoryLaptopId = null;
    this.inMemoryAuthUrl = null;
    this.currentToken = null;
    this.tokenExpiresAt = 0;
    this.reconnectAttempts = 0;
    this.lastError = null;
    this.loggedMissingCredentials = false;
    this.pairingManager?.clearAllPending();
    clearPersistedSession();

    if (this.relayClient) {
      this.relayClient.disconnect();
      this.relayClient = null;
    }
    console.log('[DaemonRelayManager] Detached session and closed relay client.');
  }

  private clearTimers(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.reconnectBackoffTimer) {
      clearTimeout(this.reconnectBackoffTimer);
      this.reconnectBackoffTimer = null;
    }
  }

  private async fetchFreshToken(): Promise<CompanionTokenResponse> {
    if (!this.activeSession) {
      throw new Error('No active session configured to fetch companion token');
    }

    const laptopId = this.activeSession.laptopId || this.inMemoryLaptopId;
    const privateKeyPem = this.inMemoryPrivateKeyPem;
    const authUrl = this.activeSession.authUrl || this.inMemoryAuthUrl || this.defaultAuthUrl;

    if (!laptopId || !privateKeyPem) {
      throw new MissingCredentialsError(
        'Awaiting credentials from VS Code extension (no key in memory)'
      );
    }

    const resp = await requestCompanionToken(
      authUrl,
      this.activeSession.sessionId,
      laptopId,
      privateKeyPem
    );

    this.currentToken = resp.companionToken;
    this.tokenExpiresAt = resp.expiresAt;
    this.loggedMissingCredentials = false;
    console.log(
      `[DaemonRelayManager] Obtained companion token for session ${this.activeSession.sessionId} (valid until ${new Date(
        resp.expiresAt * 1000
      ).toISOString()})`
    );

    this.scheduleTokenRefresh(resp.expiresAt);
    return resp;
  }

  private scheduleTokenRefresh(expiresAtSeconds: number): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }

    const msUntilExpiry = expiresAtSeconds * 1000 - Date.now();
    // Refresh 5 minutes before 1h expiry, or at minimum in 15 seconds
    const refreshDelay = Math.max(15_000, msUntilExpiry - 5 * 60 * 1000);

    this.refreshTimer = setTimeout(async () => {
      if (!this.activeSession || !this.config.isEnabled()) {
        return;
      }
      try {
        console.log('[DaemonRelayManager] Refreshing companion token before expiry...');
        await this.fetchFreshToken();
        // Reconnect with new token
        if (this.relayClient) {
          this.relayClient.disconnect();
          await this.relayClient.connect();
        }
      } catch (err) {
        console.error(
          '[DaemonRelayManager] Failed to refresh companion token:',
          sanitizeErrorMessage(err instanceof Error ? err.message : String(err))
        );
        // Retry refreshing in 30 seconds
        this.scheduleTokenRefresh(Math.floor((Date.now() + 30_000) / 1000));
      }
    }, refreshDelay);
  }

  private async getValidToken(): Promise<string> {
    const isCloseToExpiry = this.tokenExpiresAt * 1000 - Date.now() < 60_000;
    if (!this.currentToken || isCloseToExpiry) {
      const resp = await this.fetchFreshToken();
      return resp.companionToken;
    }
    return this.currentToken;
  }

  public async connectWithBackoff(): Promise<void> {
    if (this.isConnecting || !this.activeSession || !this.config.isEnabled()) {
      return;
    }

    this.isConnecting = true;
    try {
      if (!this.hasUsableCredentials(this.activeSession)) {
        if (this.relayClient) {
          this.relayClient.disconnect();
          this.relayClient = null;
        }
        this.currentToken = null;
        this.tokenExpiresAt = 0;
        throw new MissingCredentialsError(
          'Awaiting credentials from VS Code extension (no key in memory)'
        );
      }

      const tokenResp = await this.fetchFreshToken();
      const relayUrl = this.activeSession.relayWssUrl || tokenResp.relayWss || this.defaultRelayUrl;

      if (this.relayClient) {
        this.relayClient.disconnect();
        this.relayClient = null;
      }

      this.relayClient = new RelayClient({
        relayUrl,
        token: () => this.getValidToken(),
        config: this.config,
        sessionTable: this.sessionTable,
        pairingManager: this.pairingManager,
        deviceStore: this.deviceStore,
        hostKeyPair: this.hostKeyPair,
        relaySessionId: this.activeSession.sessionId,
        onConnected: () => {
          this.reconnectAttempts = 0;
          this.lastError = null;
          console.log('[DaemonRelayManager] RelayClient connected successfully.');
        },
        onDisconnected: (code, reason) => {
          console.log(
            `[DaemonRelayManager] RelayClient disconnected (code: ${code}, reason: ${reason || 'none'}).`
          );
        },
        onError: (err) => {
          const sanitized = sanitizeErrorMessage(err.message || 'RelayClient error');
          this.lastError = sanitized;
          console.error('[DaemonRelayManager] RelayClient error:', sanitized);
        },
      });

      await this.relayClient.connect();
      this.reconnectAttempts = 0;
      this.lastError = null;
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const sanitized = sanitizeErrorMessage(rawMsg);
      this.lastError = sanitized;
      if (err instanceof MissingCredentialsError) {
        this.clearTimers();
        if (this.relayClient) {
          this.relayClient.disconnect();
          this.relayClient = null;
        }
        this.currentToken = null;
        this.tokenExpiresAt = 0;
        if (!this.loggedMissingCredentials) {
          console.warn(`[DaemonRelayManager] ${sanitized}`);
          this.loggedMissingCredentials = true;
        }
        return;
      }
      console.error('[DaemonRelayManager] Connection attempt failed:', sanitized);
      this.scheduleReconnectBackoff();
    } finally {
      this.isConnecting = false;
    }
  }

  private scheduleReconnectBackoff(): void {
    if (this.reconnectBackoffTimer) {
      clearTimeout(this.reconnectBackoffTimer);
      this.reconnectBackoffTimer = null;
    }

    this.reconnectAttempts++;
    const delay = Math.min(30_000, 1000 * Math.pow(2, Math.min(this.reconnectAttempts - 1, 5)));
    console.log(
      `[DaemonRelayManager] Scheduling reconnect in ${delay}ms (attempt ${this.reconnectAttempts})...`
    );

    this.reconnectBackoffTimer = setTimeout(() => {
      this.connectWithBackoff();
    }, delay);
  }

  public async shutdown(): Promise<void> {
    this.clearTimers();
    this.inMemoryPrivateKeyPem = null;
    this.inMemoryLaptopId = null;
    this.inMemoryAuthUrl = null;
    this.currentToken = null;
    this.tokenExpiresAt = 0;
    this.loggedMissingCredentials = false;
    if (this.relayClient) {
      this.relayClient.disconnect();
      this.relayClient = null;
    }
  }
}

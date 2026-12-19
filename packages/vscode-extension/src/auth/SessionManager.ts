import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { KeyManager } from './KeyManager';
import { LaptopIdentity } from './LaptopIdentity';
import { authFetch } from './authClient';
import { TerminalCompanionClient } from '../terminal/TerminalCompanionClient';
import { logLine } from '../logger';

export type SessionState = 'idle' | 'pending' | 'active' | 'revoked';

export interface ActiveSession {
  sessionId: string;
  laptopToken: string;
  relayWssUrl: string;
}

export class SessionManager {
  private _state: SessionState = 'idle';
  private _session: ActiveSession | null = null;
  private _pollTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly keyManager: KeyManager,
    private laptopId: string,
    private readonly laptopIdentity?: LaptopIdentity,
    private readonly companionClient?: TerminalCompanionClient
  ) {}

  updateLaptopId(newLaptopId: string): void {
    this.laptopId = newLaptopId;
  }

  get state(): SessionState {
    return this._state;
  }
  get session(): ActiveSession | null {
    return this._session;
  }

  async createSession(
    retryOnNotFound = true
  ): Promise<{ sessionId: string; qrPayload: string; expiresAt: number }> {
    if (this.laptopIdentity && !this.laptopId) {
      this.laptopId = await this.laptopIdentity.ensureRegistered();
    }

    const authUrl = this.getAuthUrl();
    const requestedAt = Date.now();
    const body = JSON.stringify({ laptopId: this.laptopId, requestedAt });

    const response = await authFetch<{
      sessionId: string;
      qrPayload: string;
      expiresAt: number;
    }>(`${authUrl}/v1/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body,
      authUrl,
      laptopId: this.laptopId,
      keyManager: this.keyManager,
    });

    if (!response.ok) {
      if (response.status === 401 && retryOnNotFound && this.laptopIdentity) {
        let isLaptopNotFound = false;
        try {
          const errData = JSON.parse(response.bodyText) as { reason?: string };
          if (errData.reason === 'laptop not found') {
            isLaptopNotFound = true;
          }
        } catch {
          // not JSON
        }

        if (isLaptopNotFound) {
          const newLaptopId = await this.laptopIdentity.reRegister();
          this.updateLaptopId(newLaptopId);
          return this.createSession(false);
        }
      }

      const truncatedBody =
        response.bodyText.length > 500
          ? response.bodyText.slice(0, 500) + '...'
          : response.bodyText;
      throw new Error(`Session creation failed (${response.status}): ${truncatedBody}`);
    }

    const data = await response.json();

    this._setState('pending');
    return data;
  }

  async waitForMobile(sessionId: string, timeoutMs = 90_000): Promise<ActiveSession> {
    if (this._pollTimer) {
      clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }

    const authUrl = this.getAuthUrl();
    const deadline = Date.now() + timeoutMs;

    return new Promise((resolve, reject) => {
      const poll = async () => {
        if (Date.now() >= deadline) {
          if (this._pollTimer) {
            clearTimeout(this._pollTimer);
            this._pollTimer = null;
          }
          this._setState('idle');
          return reject(new Error('Pairing timed out - QR code expired'));
        }

        try {
          const response = await authFetch<{
            state: string;
            laptopToken: string | null;
          }>(`${authUrl}/v1/sessions/${sessionId}/status`, {
            method: 'GET',
            authUrl,
            laptopId: this.laptopId,
            keyManager: this.keyManager,
          });

          if (!response.ok) {
            if (this._pollTimer) {
              clearTimeout(this._pollTimer);
              this._pollTimer = null;
            }
            return reject(
              new Error(`Status poll failed (${response.status}): ${response.bodyText}`)
            );
          }

          const data = await response.json();

          if (data.state === 'active' && data.laptopToken) {
            if (this._pollTimer) {
              clearTimeout(this._pollTimer);
              this._pollTimer = null;
            }
            const relayBase = vscode.workspace
              .getConfiguration('codelink')
              .get<string>('relayServiceUrl', 'ws://localhost:8082');

            const session: ActiveSession = {
              sessionId,
              laptopToken: data.laptopToken,
              relayWssUrl: `${relayBase}/ws`,
            };
            this._session = session;
            this._setState('active');
            this.syncCompanionSession(session).catch(() => {});
            return resolve(session);
          }

          this._pollTimer = setTimeout(poll, 2000);
        } catch (err) {
          if (this._pollTimer) {
            clearTimeout(this._pollTimer);
            this._pollTimer = null;
          }
          reject(err);
        }
      };
      poll();
    });
  }

  async revokeSession(): Promise<void> {
    if (this._pollTimer) {
      clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }

    if (!this._session) {
      return;
    }

    const authUrl = this.getAuthUrl();

    await authFetch(`${authUrl}/v1/sessions/${this._session.sessionId}`, {
      method: 'DELETE',
      authUrl,
      laptopId: this.laptopId,
      keyManager: this.keyManager,
    });

    this._session = null;
    this._setState('revoked');
    this.cleanupCompanionSession().catch(() => {});
    setTimeout(() => this._setState('idle'), 1_000);
  }

  public async syncActiveSession(): Promise<boolean> {
    if (!this._session) {
      return false;
    }
    await this.syncCompanionSession(this._session);
    return true;
  }

  public async cleanupLegacyIdentity(): Promise<boolean> {
    let hasKeyPair = false;
    if (typeof this.keyManager.hasKeyPair === 'function') {
      try {
        hasKeyPair = await this.keyManager.hasKeyPair();
      } catch {
        return false;
      }
    }
    if (!hasKeyPair) {
      return false;
    }

    const legacyIdentityPath = path.join(this.getCodeLinkDir(), 'laptop_identity.json');
    return this.safeOverwriteAndUnlinkLegacyIdentity(legacyIdentityPath);
  }

  private getCodeLinkDir(): string {
    return path.join(os.homedir(), '.codelink');
  }

  private getCompanionClient(): TerminalCompanionClient {
    return this.companionClient ?? new TerminalCompanionClient();
  }

  private safeOverwriteAndUnlinkLegacyIdentity(legacyPath: string): boolean {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(legacyPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return false;
      }
      logLine(
        `[WARN] Failed to inspect legacy ~/.codelink/laptop_identity.json (${code ?? 'error'}): ${(err as Error).message}`
      );
      return false;
    }

    if (!stat.isFile()) {
      logLine(
        '[WARN] Legacy ~/.codelink/laptop_identity.json is not a regular file; skipping automatic cleanup.'
      );
      return false;
    }

    const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    let fd: number | undefined;
    let closed = false;

    try {
      fd = fs.openSync(legacyPath, fs.constants.O_RDWR | noFollowFlag);
      const fdStat = fs.fstatSync(fd);
      if (!fdStat.isFile()) {
        logLine(
          '[WARN] Legacy ~/.codelink/laptop_identity.json is not a regular file; skipping automatic cleanup.'
        );
        return false;
      }

      const totalBytes = Math.max(stat.size, fdStat.size);
      if (totalBytes > 0) {
        const chunkSize = Math.min(totalBytes, 64 * 1024);
        const zeroChunk = Buffer.alloc(chunkSize, 0);
        let offset = 0;
        while (offset < totalBytes) {
          const toWrite = Math.min(chunkSize, totalBytes - offset);
          const bytesWritten = fs.writeSync(fd, zeroChunk, 0, toWrite, offset);
          if (bytesWritten <= 0) {
            throw new Error('Zero or negative write while overwriting legacy identity file');
          }
          offset += bytesWritten;
        }
      }

      fs.fsyncSync(fd);
      fs.closeSync(fd);
      closed = true;

      fs.unlinkSync(legacyPath);
      logLine(
        '[INFO] Overwrote and removed legacy plaintext ~/.codelink/laptop_identity.json (canonical keypair is stored in VS Code SecretStorage).'
      );
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return false;
      }
      logLine(
        `[WARN] Could not remove legacy ~/.codelink/laptop_identity.json (${code ?? 'error'}): ${(err as Error).message}`
      );
      return false;
    } finally {
      if (fd !== undefined && !closed) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }
  }

  private async syncCompanionSession(session: ActiveSession): Promise<void> {
    try {
      const codelinkDir = this.getCodeLinkDir();
      if (!fs.existsSync(codelinkDir)) {
        fs.mkdirSync(codelinkDir, { recursive: true, mode: 0o700 });
      }
      fs.chmodSync(codelinkDir, 0o700);

      const keyPair = await this.keyManager.getOrCreateKeyPair();

      let hasStoredKeyPair = false;
      if (typeof this.keyManager.hasKeyPair === 'function') {
        try {
          hasStoredKeyPair = await this.keyManager.hasKeyPair();
        } catch {
          hasStoredKeyPair = false;
        }
      }

      const hasCanonicalKeyPair =
        typeof keyPair?.privateKeyPem === 'string' &&
        keyPair.privateKeyPem.length > 0 &&
        typeof keyPair?.publicKeyPem === 'string' &&
        keyPair.publicKeyPem.length > 0 &&
        hasStoredKeyPair;

      if (hasCanonicalKeyPair) {
        this.safeOverwriteAndUnlinkLegacyIdentity(path.join(codelinkDir, 'laptop_identity.json'));
      }

      const authUrl = this.getAuthUrl();

      // Persist active session metadata only (never private keys)
      const sessionPath = path.join(codelinkDir, 'active_session.json');
      fs.writeFileSync(
        sessionPath,
        JSON.stringify(
          {
            sessionId: session.sessionId,
            relayWssUrl: session.relayWssUrl,
            authUrl,
            laptopId: this.laptopId,
            updatedAt: Date.now(),
          },
          null,
          2
        ),
        { mode: 0o600, encoding: 'utf8' }
      );
      fs.chmodSync(sessionPath, 0o600);

      // Notify companion daemon if running (privateKeyPem delivered solely over 0600 IPC)
      const companionClient = this.getCompanionClient();
      if (await companionClient.isDaemonAvailable()) {
        await companionClient.sendCommand({
          command: 'attach-session',
          args: {
            sessionId: session.sessionId,
            relayWssUrl: session.relayWssUrl,
            authUrl,
            laptopId: this.laptopId,
            privateKeyPem: keyPair.privateKeyPem,
          },
        });
      }
    } catch {
      // Fire-and-forget; do not block main flow
    }
  }

  private async cleanupCompanionSession(): Promise<void> {
    try {
      const sessionPath = path.join(this.getCodeLinkDir(), 'active_session.json');
      if (fs.existsSync(sessionPath)) {
        fs.unlinkSync(sessionPath);
      }
      const companionClient = this.getCompanionClient();
      if (await companionClient.isDaemonAvailable()) {
        await companionClient.sendCommand({
          command: 'detach-session',
        });
      }
    } catch {
      // Fire-and-forget
    }
  }

  dispose(): void {
    if (this._pollTimer) {
      clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
  }

  private _setState(state: SessionState): void {
    this._state = state;
  }

  private getAuthUrl(): string {
    return vscode.workspace
      .getConfiguration('codelink')
      .get<string>('authServiceUrl', 'http://localhost:8081');
  }
}

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SocketServer, sanitizeIpcError, IPC_ERROR_CODES, IpcResponse } from './SocketServer';
import { CompanionConfig } from '../service/CompanionConfig';
import { SessionTable } from '../session/SessionTable';
import { PtyManager } from '../pty/PtyManager';
import { AuditLogger } from '../audit/AuditLogger';
import { PairingManager } from '../crypto/PairingManager';
import { PairedDeviceStore } from '../auth/PairedDeviceStore';
import {
  AWAITING_CREDENTIALS_ERROR,
  DaemonRelayManager,
  MissingCredentialsError,
  getActiveSessionFilePath,
  getLaptopIdentityFilePath,
  sanitizeSessionMetadata,
} from '../transport/DaemonRelayManager';
import sodium from 'libsodium-wrappers';
import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import { createIsolatedTempEnv, IsolatedTempEnv } from '../testUtils/isolatedEnv';

describe('SocketServer', () => {
  let testDir: string;
  let testSock: string;
  let env: IsolatedTempEnv;
  let server: SocketServer | null = null;
  let pty: PtyManager | null = null;
  let relayManager: DaemonRelayManager | null = null;

  beforeEach(() => {
    env = createIsolatedTempEnv('codelink-socket-server-test-');
    testDir = env.tempHome;
    testSock = path.join(testDir, 'test.sock');
  });

  afterEach(async () => {
    if (relayManager) {
      await relayManager.shutdown();
      relayManager = null;
    }
    if (server) {
      await server.stop();
      server = null;
    }
    if (pty) {
      pty = null;
    }
    vi.restoreAllMocks();
    env.cleanup();
  });

  async function sendCommand(cmd: unknown): Promise<IpcResponse & { data?: any }> {
    const client = net.createConnection(testSock);
    const responsePromise = new Promise<string>((resolve) => {
      client.on('data', (d) => resolve(d.toString('utf8')));
    });

    client.write(JSON.stringify(cmd) + '\n');
    const respRaw = await responsePromise;
    client.end();
    return JSON.parse(respRaw);
  }

  it('creates Unix socket with strict 0600 permissions', async () => {
    const config = new CompanionConfig(path.join(testDir, 'config.json'));
    server = new SocketServer(testSock, config);
    await server.start();

    expect(fs.existsSync(testSock)).toBe(true);

    const stat = fs.statSync(testSock);
    // mode & 0777 should be 0600 (read/write for owner only)
    const mode = stat.mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('handles status command over the Unix socket', async () => {
    const config = new CompanionConfig(path.join(testDir, 'config.json'));
    server = new SocketServer(testSock, config);
    await server.start();

    const resp = await sendCommand({ command: 'status' });
    expect(resp.ok).toBe(true);
    expect(resp.data.enabled).toBe(false); // default OFF
  });

  it('handles kill-session and audit commands', async () => {
    const config = new CompanionConfig(path.join(testDir, 'config.json'));
    pty = new PtyManager();
    const auditLogger = new AuditLogger(path.join(testDir, 'audit.log'));
    const sessionTable = new SessionTable(pty, { maxSessions: 8, auditLogger });

    sessionTable.createSession('sess-to-kill', { title: 'Test Session' });
    expect(sessionTable.has('sess-to-kill')).toBe(true);

    server = new SocketServer(
      testSock,
      config,
      sessionTable,
      undefined,
      undefined,
      auditLogger
    );
    await server.start();

    // Kill specific session
    const killResp = await sendCommand({
      command: 'kill-session',
      args: { sessionId: 'sess-to-kill' },
    });
    expect(killResp.ok).toBe(true);
    expect(sessionTable.has('sess-to-kill')).toBe(false);

    // Query audit log
    const auditResp = await sendCommand({
      command: 'audit',
      args: { limit: 10 },
    });
    const hasKillEvent = auditResp.data.events.some(
      (e: any) => e.type === 'emergency_kill' && e.sessionId === 'sess-to-kill'
    );
    expect(hasKillEvent).toBe(true);
  });

  it('handles pair gating, list-pending, approve-pairing, and reject-pairing', async () => {
    const sodium = (await import('libsodium-wrappers')).default;
    await sodium.ready;
    const { PairingManager } = await import('../crypto/PairingManager');
    const { PairedDeviceStore } = await import('../auth/PairedDeviceStore');

    const config = new CompanionConfig(path.join(testDir, 'config.json'));
    const hostKeys = sodium.crypto_kx_keypair();
    const deviceStore = new PairedDeviceStore(path.join(testDir, 'devices.json'));
    const pairingManager = new PairingManager(hostKeys, deviceStore);

    // Mock relayManager
    const mockRelayManager = {
      getStatusDetails: () => ({
        enabled: config.isEnabled(),
        activeSessionId: config.isEnabled() ? 'sess-mock-active' : null,
        relayConnected: config.isEnabled(),
        lastError: null,
      }),
      autoAttachIfAvailable: async () => true,
      detachSession: async () => {},
    } as any;

    server = new SocketServer(
      testSock,
      config,
      undefined,
      pairingManager,
      deviceStore,
      undefined,
      undefined,
      mockRelayManager
    );
    await server.start();

    // 1. When service is disabled, pair command refuses
    expect(config.isEnabled()).toBe(false);
    const pairDisabledResp = await sendCommand({ command: 'pair' });
    expect(pairDisabledResp.ok).toBe(false);
    expect(pairDisabledResp.error).toContain('disabled');

    // 2. Enable service
    const enableResp = await sendCommand({ command: 'enable' });
    expect(enableResp.ok).toBe(true);

    // 3. Status returns relay details
    const statusResp = await sendCommand({ command: 'status' });
    expect(statusResp.ok).toBe(true);
    expect(statusResp.data.enabled).toBe(true);
    expect(statusResp.data.activeSessionId).toBe('sess-mock-active');
    expect(statusResp.data.relayConnected).toBe(true);

    // 4. Pair command succeeds when enabled and attached
    const pairResp = await sendCommand({ command: 'pair' });
    expect(pairResp.ok).toBe(true);
    expect(pairResp.data.code).toMatch(/^\d{6}$/);

    // 5. Client initiates pairing
    const clientKeys = sodium.crypto_kx_keypair();
    const initRes = pairingManager.verifyAndInitiate(
      pairResp.data.code,
      sodium.to_base64(clientKeys.publicKey),
      'Android Phone'
    );
    expect(initRes.success).toBe(true);
    const sessionToken = initRes.sessionToken!;

    // 6. list-pending lists the request
    const pendingResp = await sendCommand({ command: 'list-pending' });
    expect(pendingResp.ok).toBe(true);
    expect(pendingResp.data.pending.length).toBe(1);
    expect(pendingResp.data.pending[0].sessionToken).toBe(sessionToken);
    expect(pendingResp.data.pending[0].sas).toHaveLength(14);

    // 7. approve-pairing approves the session
    const approveResp = await sendCommand({
      command: 'approve-pairing',
      args: { sessionToken },
    });
    expect(approveResp.ok).toBe(true);
    expect(approveResp.data.approved).toBe(true);
    const approvedDevices = deviceStore.list();
    expect(approvedDevices.length).toBe(1);
    expect(approvedDevices[0].deviceName).toBe('Android Phone');
    expect(deviceStore.isApproved(approvedDevices[0].deviceId)).toBe(true);

    // 8. Subsequent list-pending has 0 unapproved requests
    const pendingAfter = await sendCommand({ command: 'list-pending' });
    expect(pendingAfter.data.pending.length).toBe(0);
  });

  it('validates attach-session arguments strictly', async () => {
    const config = new CompanionConfig(path.join(testDir, 'config.json'));
    const mockRelayManager = {
      attachSession: vi.fn(),
      hasUsableCredentials: vi.fn(() => true),
      getStatusDetails: vi.fn(() => ({
        enabled: false,
        activeSessionId: null,
        relayConnected: false,
        lastError: null,
      })),
    } as any;

    server = new SocketServer(
      testSock,
      config,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      mockRelayManager
    );
    await server.start();

    const emptySessionResp = await sendCommand({
      command: 'attach-session',
      args: { sessionId: '   ' },
    });
    expect(emptySessionResp.ok).toBe(false);
    expect(emptySessionResp.error).toContain('sessionId must be a non-empty string');

    const nonStringSessionResp = await sendCommand({
      command: 'attach-session',
      args: { sessionId: 12345 },
    });
    expect(nonStringSessionResp.ok).toBe(false);
    expect(nonStringSessionResp.error).toContain('sessionId must be a non-empty string');

    for (const field of ['relayWssUrl', 'authUrl', 'laptopId', 'privateKeyPem'] as const) {
      const badOptionalResp = await sendCommand({
        command: 'attach-session',
        args: { sessionId: 'sess-valid', [field]: { nested: true } },
      });
      expect(badOptionalResp.ok).toBe(false);
      expect(badOptionalResp.error).toContain(`${field} must be a string`);
    }

    expect(mockRelayManager.attachSession).not.toHaveBeenCalled();
  });

  it('redacts PEM private key blocks and bearer/token strings from IPC error responses', async () => {
    const config = new CompanionConfig(path.join(testDir, 'config.json'));
    const secretPem =
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----';
    const mockRelayManager = {
      attachSession: vi.fn().mockRejectedValue(
        new Error(
          `Attach failed with Bearer header.payload.signature, Bearer abc+def/123==, and token=my_secret_token_99 and ${secretPem}`
        )
      ),
    } as any;

    server = new SocketServer(
      testSock,
      config,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      mockRelayManager
    );
    await server.start();

    const resp = await sendCommand({
      command: 'attach-session',
      args: { sessionId: 'sess-redact', privateKeyPem: secretPem },
    });

    expect(resp.ok).toBe(false);
    expect(resp.error).toBeDefined();
    expect(resp.error).not.toContain('BEGIN PRIVATE KEY');
    expect(resp.error).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7');
    expect(resp.error).not.toContain('header.payload.signature');
    expect(resp.error).not.toContain('abc+def/123==');
    expect(resp.error).not.toContain('+def/123==');
    expect(resp.error).not.toContain('my_secret_token_99');
    expect(resp.error).toContain('[REDACTED KEY]');
    expect(resp.error).toContain('token=[REDACTED]');

    // Also verify helper directly on base64 bearer tokens and truncated PEMs
    expect(sanitizeIpcError('Authorization: Bearer abc+def/123==')).toBe(
      'Authorization: token=[REDACTED]'
    );
    const truncated = sanitizeIpcError('err -----BEGIN RSA PRIVATE KEY-----\nTRUNCATED');
    expect(truncated).toBe('err [REDACTED KEY]');
  });

  it('handles attach-session over 0600 socket without writing privateKeyPem to disk and rejects missing key when enabled', async () => {
    await sodium.ready;
    const config = new CompanionConfig(path.join(testDir, 'config.json'));
    const hostKeys = sodium.crypto_kx_keypair();
    const deviceStore = new PairedDeviceStore(path.join(testDir, 'devices.json'));
    const pairingManager = new PairingManager(hostKeys, deviceStore);
    const localPty = new PtyManager();
    const sessionTable = new SessionTable(localPty, { maxSessions: 4 });

    relayManager = new DaemonRelayManager(config, sessionTable, pairingManager, deviceStore, hostKeys);
    server = new SocketServer(
      testSock,
      config,
      sessionTable,
      pairingManager,
      deviceStore,
      undefined,
      undefined,
      relayManager
    );
    await server.start();

    // 1. Disabled attach-session with privateKeyPem persists metadata only (never privateKeyPem)
    const testPem = '-----BEGIN PRIVATE KEY-----\nTESTKEYMATERIAL\n-----END PRIVATE KEY-----';
    const attachDisabledResp = await sendCommand({
      command: 'attach-session',
      args: {
        sessionId: 'sess-ipc-ram-only',
        laptopId: 'laptop-ipc-1',
        authUrl: 'http://127.0.0.1:9999',
        relayWssUrl: 'ws://127.0.0.1:9998',
        privateKeyPem: testPem,
      },
    });
    expect(attachDisabledResp.ok).toBe(true);
    expect(relayManager.hasUsableCredentials()).toBe(true);
    expect(fs.existsSync(getLaptopIdentityFilePath())).toBe(false);

    const activeSessionRaw = fs.readFileSync(getActiveSessionFilePath(), 'utf8');
    expect(activeSessionRaw).not.toContain('privateKeyPem');
    expect(activeSessionRaw).not.toContain('TESTKEYMATERIAL');
    expect(fs.statSync(getActiveSessionFilePath()).mode & 0o777).toBe(0o600);

    // 2. Detach clears RAM; then enable + attach-session without key returns clear error
    const detachResp = await sendCommand({ command: 'detach-session' });
    expect(detachResp.ok).toBe(true);
    expect(relayManager.hasUsableCredentials()).toBe(false);

    config.setEnabled(true);
    const attachNoKeyResp = await sendCommand({
      command: 'attach-session',
      args: {
        sessionId: 'sess-cli-no-key',
        laptopId: 'laptop-ipc-1',
      },
    });
    expect(attachNoKeyResp.ok).toBe(false);
    expect(attachNoKeyResp.errorCode).toBe(IPC_ERROR_CODES.MISSING_CREDENTIALS);
    expect(attachNoKeyResp.error).toContain(AWAITING_CREDENTIALS_ERROR);

    await sessionTable.closeAll();
  });

  it('sets errorCode MISSING_CREDENTIALS only when attachSession rejects with MissingCredentialsError', async () => {
    const config = new CompanionConfig(path.join(testDir, 'config.json'));
    const attachSession = vi
      .fn()
      .mockRejectedValueOnce(new MissingCredentialsError('No signing key in RAM'))
      .mockRejectedValueOnce(new Error('Generic attach failure'));

    const mockRelayManager = {
      attachSession,
      hasUsableCredentials: vi.fn(() => false),
      getStatusDetails: vi.fn(() => ({
        enabled: true,
        activeSessionId: null,
        relayConnected: false,
        lastError: null,
      })),
    } as any;

    server = new SocketServer(
      testSock,
      config,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      mockRelayManager
    );
    await server.start();

    const missingResp = await sendCommand({
      command: 'attach-session',
      args: { sessionId: 'sess-missing-err' },
    });
    expect(missingResp.ok).toBe(false);
    expect(missingResp.errorCode).toBe(IPC_ERROR_CODES.MISSING_CREDENTIALS);
    expect(missingResp.error).toContain('No signing key in RAM');

    const genericResp = await sendCommand({
      command: 'attach-session',
      args: { sessionId: 'sess-generic-err' },
    });
    expect(genericResp.ok).toBe(false);
    expect(genericResp.errorCode).toBeUndefined();
    expect(genericResp.error).toContain('Generic attach failure');
  });

  it('sanitizeSessionMetadata strips privateKeyPem and preserves only allowed metadata fields', () => {
    const sanitized = sanitizeSessionMetadata({
      sessionId: 'sess-meta-1',
      relayWssUrl: 'wss://relay.example.com',
      authUrl: 'https://auth.example.com',
      laptopId: 'laptop-meta-1',
      privateKeyPem: '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----',
      updatedAt: 1700000000000,
    });

    expect(sanitized).toEqual({
      sessionId: 'sess-meta-1',
      relayWssUrl: 'wss://relay.example.com',
      authUrl: 'https://auth.example.com',
      laptopId: 'laptop-meta-1',
      updatedAt: 1700000000000,
    });
    expect('privateKeyPem' in sanitized).toBe(false);
    expect(Object.keys(sanitized).sort()).toEqual([
      'authUrl',
      'laptopId',
      'relayWssUrl',
      'sessionId',
      'updatedAt',
    ]);

    const minimal = sanitizeSessionMetadata({ sessionId: 'sess-minimal' });
    expect(minimal.sessionId).toBe('sess-minimal');
    expect(typeof minimal.updatedAt).toBe('number');
    expect(Object.keys(minimal).sort()).toEqual(['sessionId', 'updatedAt']);
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { createHash, createVerify } from 'crypto';
import sodium from 'libsodium-wrappers';
import { WebSocketServer, WebSocket } from 'ws';
import { CompanionConfig } from '../service/CompanionConfig';
import { PtyManager } from '../pty/PtyManager';
import { SessionTable } from '../session/SessionTable';
import { PairingManager, KeyPair } from '../crypto/PairingManager';
import { PairedDeviceStore } from '../auth/PairedDeviceStore';
import { SocketServer } from '../ipc/SocketServer';
import {
  DaemonRelayManager,
  getActiveSessionFilePath,
  getCodeLinkDir,
  getLaptopIdentityFilePath,
} from './DaemonRelayManager';
import { KeyManager } from '../../../vscode-extension/src/auth/KeyManager';
import { LaptopIdentity } from '../../../vscode-extension/src/auth/LaptopIdentity';
import { SessionManager } from '../../../vscode-extension/src/auth/SessionManager';
import { TerminalCompanionClient } from '../../../vscode-extension/src/terminal/TerminalCompanionClient';

const { homedirState, mockAuthConfig } = vi.hoisted(() => ({
  homedirState: { value: '' },
  mockAuthConfig: {
    authServiceUrl: 'http://127.0.0.1:0',
    relayServiceUrl: 'ws://127.0.0.1:0',
  },
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return {
    ...actual,
    homedir: () => homedirState.value || process.env.HOME || actual.homedir(),
  };
});

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: vi.fn((key: string, defaultValue?: string) => {
        if (key === 'authServiceUrl') return mockAuthConfig.authServiceUrl;
        if (key === 'relayServiceUrl') return mockAuthConfig.relayServiceUrl;
        return defaultValue;
      }),
    })),
  },
  window: {
    createOutputChannel: vi.fn(() => ({
      appendLine: vi.fn(),
      dispose: vi.fn(),
    })),
  },
}));

interface WalkResult {
  dirs: string[];
  files: string[];
}

function walkTreeRecursively(rootDir: string): WalkResult {
  const result: WalkResult = { dirs: [], files: [] };
  if (!fs.existsSync(rootDir)) {
    return result;
  }
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      result.dirs.push(fullPath);
      const sub = walkTreeRecursively(fullPath);
      result.dirs.push(...sub.dirs);
      result.files.push(...sub.files);
    } else {
      result.files.push(fullPath);
    }
  }
  return result;
}

function assertNoPrivateKeyMaterialUnderHome(
  homeDir: string,
  extraForbiddenStrings: string[] = []
): void {
  const { dirs, files } = walkTreeRecursively(homeDir);
  for (const dirPath of dirs) {
    expect(path.basename(dirPath)).not.toBe('laptop_identity.json');
  }
  for (const filePath of files) {
    expect(path.basename(filePath)).not.toBe('laptop_identity.json');
    const contents = fs.readFileSync(filePath, 'utf8');
    expect(contents).not.toContain('privateKeyPem');
    expect(contents).not.toContain('BEGIN PRIVATE KEY');
    expect(contents).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(contents).not.toContain('laptopToken');
    for (const forbidden of extraForbiddenStrings) {
      expect(contents).not.toContain(forbidden);
    }
  }
}

function createInMemorySecretStorage() {
  const store = new Map<string, string>();
  return {
    storeMap: store,
    mock: {
      get: vi.fn(async (key: string) => store.get(key)),
      store: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
      delete: vi.fn(async (key: string) => {
        store.delete(key);
      }),
      onDidChange: vi.fn(),
    } as any,
  };
}

function createInMemoryMemento() {
  const state = new Map<string, unknown>();
  return {
    get: vi.fn((key: string, defaultValue?: unknown) =>
      state.has(key) ? state.get(key) : defaultValue
    ),
    update: vi.fn(async (key: string, value: unknown) => {
      if (value === undefined) {
        state.delete(key);
      } else {
        state.set(key, value);
      }
    }),
    keys: vi.fn(() => Array.from(state.keys())),
  } as any;
}

function verifyLaptopV2Signature(
  req: http.IncomingMessage,
  body: string,
  expectedLaptopId: string,
  publicKeyPem: string
): boolean {
  const reqLaptopId = req.headers['x-laptop-id'] as string | undefined;
  const reqSig = req.headers['x-laptop-sig'] as string | undefined;
  const reqTs = req.headers['x-laptop-ts'] as string | undefined;
  const reqNonce = req.headers['x-laptop-nonce'] as string | undefined;

  if (!reqLaptopId || !reqSig || !reqTs || !reqNonce) {
    return false;
  }
  if (reqLaptopId !== expectedLaptopId) {
    return false;
  }

  const bodyHashHex = createHash('sha256').update(body, 'utf8').digest('hex');
  const canonical = `${(req.method || 'GET').toUpperCase()}\n${req.url}\n${reqTs}\n${reqNonce}\n${bodyHashHex}`;
  const verifier = createVerify('SHA256');
  verifier.update(canonical);
  return verifier.verify(publicKeyPem, reqSig, 'base64');
}

describe('M2 Laptop Key Storage Acceptance Tests', () => {
  let tempRoot: string;
  let tempHome: string;
  let tempRuntimeDir: string;
  let origHome: string | undefined;
  let origXdgRuntimeDir: string | undefined;

  let authServer: http.Server;
  let authPort: number;
  let relayHttpServer: http.Server;
  let relayWss: WebSocketServer;
  let relayPort: number;

  let registeredLaptopId: string;
  let registeredPublicKeyPem: string | null;
  let companionTokenRequestCount: number;
  let verifiedCompanionTokenCount: number;
  let allAuthRequestCount: number;
  let relayConnectionCount: number;
  let relaySockets: WebSocket[];

  let config: CompanionConfig;
  let ptyManager: PtyManager;
  let sessionTable: SessionTable;
  let deviceStore: PairedDeviceStore;
  let pairingManager: PairingManager;
  let hostKeys: KeyPair;
  let daemonRelayManager: DaemonRelayManager;
  let socketServer: SocketServer | null;
  let sessionManager: SessionManager | null;

  const ISSUED_LAPTOP_TOKEN = 'laptop-jwt-secret-token-m2-acceptance';

  beforeEach(async () => {
    await sodium.ready;

    origHome = process.env.HOME;
    origXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codelink-m2-acceptance-'));
    tempHome = path.join(tempRoot, 'home');
    tempRuntimeDir = path.join(tempRoot, 'xdg-runtime');
    fs.mkdirSync(tempHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(tempRuntimeDir, { recursive: true, mode: 0o700 });

    process.env.HOME = tempHome;
    process.env.XDG_RUNTIME_DIR = tempRuntimeDir;
    homedirState.value = tempHome;

    registeredLaptopId = 'laptop-m2-acc-1';
    registeredPublicKeyPem = null;
    companionTokenRequestCount = 0;
    verifiedCompanionTokenCount = 0;
    allAuthRequestCount = 0;
    relayConnectionCount = 0;
    relaySockets = [];
    socketServer = null;
    sessionManager = null;

    authServer = http.createServer((req, res) => {
      allAuthRequestCount++;
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString('utf8');
      });

      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/v1/laptops/register') {
          const parsed = JSON.parse(body) as { publicKeyPem?: string };
          if (!parsed.publicKeyPem) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'publicKeyPem required' }));
          }
          registeredPublicKeyPem = parsed.publicKeyPem;
          res.writeHead(201, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ laptopId: registeredLaptopId }));
        }

        if (req.method === 'POST' && req.url === '/v1/sessions') {
          if (
            !registeredPublicKeyPem ||
            !verifyLaptopV2Signature(req, body, registeredLaptopId, registeredPublicKeyPem)
          ) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Invalid v2 laptop signature' }));
          }
          res.writeHead(201, { 'Content-Type': 'application/json' });
          return res.end(
            JSON.stringify({
              sessionId: 'sess-m2-acc-1',
              qrPayload: 'codelink://pair/sess-m2-acc-1',
              expiresAt: Date.now() + 90_000,
            })
          );
        }

        if (req.method === 'GET' && req.url === '/v1/sessions/sess-m2-acc-1/status') {
          if (
            !registeredPublicKeyPem ||
            !verifyLaptopV2Signature(req, body, registeredLaptopId, registeredPublicKeyPem)
          ) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Invalid v2 laptop signature' }));
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(
            JSON.stringify({
              state: 'active',
              laptopToken: ISSUED_LAPTOP_TOKEN,
            })
          );
        }

        if (
          req.method === 'POST' &&
          req.url?.startsWith('/v1/sessions/') &&
          req.url.endsWith('/companion-token')
        ) {
          companionTokenRequestCount++;
          if (
            !registeredPublicKeyPem ||
            !verifyLaptopV2Signature(req, body, registeredLaptopId, registeredPublicKeyPem)
          ) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Invalid v2 laptop signature' }));
          }
          verifiedCompanionTokenCount++;
          const sessionId = decodeURIComponent(req.url.split('/')[3]);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(
            JSON.stringify({
              companionToken: `fake-jwt-companion-token-for-${sessionId}`,
              sessionId,
              relayWss: `ws://127.0.0.1:${relayPort}/ws`,
              expiresAt: Math.floor(Date.now() / 1000) + 3600,
            })
          );
        }

        if (req.method === 'DELETE' && req.url?.startsWith('/v1/sessions/')) {
          if (
            !registeredPublicKeyPem ||
            !verifyLaptopV2Signature(req, body, registeredLaptopId, registeredPublicKeyPem)
          ) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Invalid v2 laptop signature' }));
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ revoked: true }));
        }

        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => {
      authServer.listen(0, '127.0.0.1', () => {
        authPort = (authServer.address() as net.AddressInfo).port;
        resolve();
      });
    });

    relayHttpServer = http.createServer();
    relayWss = new WebSocketServer({ server: relayHttpServer });
    relayWss.on('connection', (ws) => {
      relayConnectionCount++;
      relaySockets.push(ws);
    });

    await new Promise<void>((resolve) => {
      relayHttpServer.listen(0, '127.0.0.1', () => {
        relayPort = (relayHttpServer.address() as net.AddressInfo).port;
        resolve();
      });
    });

    mockAuthConfig.authServiceUrl = `http://127.0.0.1:${authPort}`;
    mockAuthConfig.relayServiceUrl = `ws://127.0.0.1:${relayPort}`;

    config = new CompanionConfig(path.join(tempHome, '.codelink', 'companion-config.json'));
    config.setEnabled(true);

    hostKeys = {
      keyType: 'x25519',
      publicKey: sodium.randombytes_buf(32),
      privateKey: sodium.randombytes_buf(32),
    };
    ptyManager = new PtyManager();
    sessionTable = new SessionTable(ptyManager, { maxSessions: 4 });
    deviceStore = new PairedDeviceStore(path.join(tempHome, '.codelink', 'paired_devices.json'));
    pairingManager = new PairingManager(hostKeys, deviceStore);
    daemonRelayManager = new DaemonRelayManager(
      config,
      sessionTable,
      pairingManager,
      deviceStore,
      hostKeys,
      `http://127.0.0.1:${authPort}`,
      `ws://127.0.0.1:${relayPort}/ws`
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (sessionManager) {
      sessionManager.dispose();
      sessionManager = null;
    }
    if (socketServer) {
      await socketServer.stop();
      socketServer = null;
    }
    await daemonRelayManager.shutdown();
    await sessionTable.closeAll();

    for (const ws of relaySockets) {
      ws.close();
    }
    relaySockets = [];
    await new Promise<void>((resolve) => relayWss.close(() => resolve()));
    await new Promise<void>((resolve) => relayHttpServer.close(() => resolve()));
    await new Promise<void>((resolve) => authServer.close(() => resolve()));

    vi.restoreAllMocks();
    homedirState.value = '';
    if (origHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = origHome;
    }
    if (origXdgRuntimeDir === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = origXdgRuntimeDir;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('(a) full session under temporary HOME writes zero private keys to disk and authenticates from daemon RAM', async () => {
    const socketPath = path.join(tempRuntimeDir, 'codelink-terminal.sock');
    socketServer = new SocketServer(
      socketPath,
      config,
      sessionTable,
      pairingManager,
      deviceStore,
      undefined,
      undefined,
      daemonRelayManager
    );
    await socketServer.start();

    expect(fs.statSync(tempRuntimeDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);

    const secretStorage = createInMemorySecretStorage();
    const memento = createInMemoryMemento();
    const keyManager = new KeyManager(secretStorage.mock);
    const keyPair = await keyManager.getOrCreateKeyPair();
    expect(keyPair.privateKeyPem).toContain('BEGIN PRIVATE KEY');

    const laptopIdentity = new LaptopIdentity(keyManager, memento);
    const laptopId = await laptopIdentity.ensureRegistered();
    expect(laptopId).toBe(registeredLaptopId);

    const companionClient = new TerminalCompanionClient();
    expect(companionClient.path).toBe(socketPath);

    sessionManager = new SessionManager(keyManager, laptopId, laptopIdentity, companionClient);

    const created = await sessionManager.createSession();
    expect(created.sessionId).toBe('sess-m2-acc-1');

    const active = await sessionManager.waitForMobile(created.sessionId);
    expect(active.sessionId).toBe('sess-m2-acc-1');
    expect(active.laptopToken).toBe(ISSUED_LAPTOP_TOKEN);

    const synced = await sessionManager.syncActiveSession();
    expect(synced).toBe(true);

    await vi.waitFor(() => {
      expect(daemonRelayManager.isConnected()).toBe(true);
      expect(verifiedCompanionTokenCount).toBeGreaterThanOrEqual(1);
    });

    // Validate disk state while active: 0700 dir, 0600 metadata-only active_session.json, zero keys anywhere
    const codelinkDir = getCodeLinkDir();
    expect(codelinkDir).toBe(path.join(tempHome, '.codelink'));
    expect(fs.statSync(codelinkDir).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(getLaptopIdentityFilePath())).toBe(false);

    const activeSessionPath = getActiveSessionFilePath();
    expect(fs.existsSync(activeSessionPath)).toBe(true);
    expect(fs.statSync(activeSessionPath).mode & 0o777).toBe(0o600);

    const persistedSession = JSON.parse(fs.readFileSync(activeSessionPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(Object.keys(persistedSession).sort()).toEqual([
      'authUrl',
      'laptopId',
      'relayWssUrl',
      'sessionId',
      'updatedAt',
    ]);
    expect(persistedSession).toMatchObject({
      sessionId: 'sess-m2-acc-1',
      relayWssUrl: `ws://127.0.0.1:${relayPort}/ws`,
      authUrl: `http://127.0.0.1:${authPort}`,
      laptopId: registeredLaptopId,
    });
    expect(typeof persistedSession.updatedAt).toBe('number');

    const daemonActiveSession = daemonRelayManager.getActiveSession() as Record<
      string,
      unknown
    > | null;
    expect(daemonActiveSession).not.toBeNull();
    expect(daemonActiveSession?.privateKeyPem).toBeUndefined();

    const keyBodySnippet = keyPair.privateKeyPem.split('\n')[1];
    assertNoPrivateKeyMaterialUnderHome(tempHome, [ISSUED_LAPTOP_TOKEN, keyBodySnippet]);

    // Revoke / cleanup session and verify zero keys on disk after teardown
    await sessionManager.revokeSession();
    await vi.waitFor(() => {
      expect(fs.existsSync(activeSessionPath)).toBe(false);
      expect(daemonRelayManager.isConnected()).toBe(false);
      expect(daemonRelayManager.hasUsableCredentials()).toBe(false);
    });

    await daemonRelayManager.detachSession();
    await daemonRelayManager.shutdown();

    assertNoPrivateKeyMaterialUnderHome(tempHome, [ISSUED_LAPTOP_TOKEN, keyBodySnippet]);
  });

  it('(b.1) degrades cleanly without HTTP/timer loops when no key is available and recovers once extension sends attach-session over 0600 IPC', async () => {
    const secretStorage = createInMemorySecretStorage();
    const keyManager = new KeyManager(secretStorage.mock);
    const { privateKeyPem, publicKeyPem } = await keyManager.getOrCreateKeyPair();
    registeredPublicKeyPem = publicKeyPem;

    const codelinkDir = getCodeLinkDir();
    fs.mkdirSync(codelinkDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      getActiveSessionFilePath(),
      JSON.stringify({
        sessionId: 'sess-m2-reboot-no-key',
        relayWssUrl: `ws://127.0.0.1:${relayPort}/ws`,
        authUrl: `http://127.0.0.1:${authPort}`,
        laptopId: registeredLaptopId,
        updatedAt: Date.now(),
      }),
      { mode: 0o600, encoding: 'utf8' }
    );

    const socketPath = path.join(tempRuntimeDir, 'codelink-terminal.sock');
    socketServer = new SocketServer(
      socketPath,
      config,
      sessionTable,
      pairingManager,
      deviceStore,
      undefined,
      undefined,
      daemonRelayManager
    );
    await socketServer.start();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });

    const attached = await daemonRelayManager.autoAttachIfAvailable();
    expect(attached).toBe(false);
    expect(daemonRelayManager.isConnected()).toBe(false);
    expect(daemonRelayManager.getStatusDetails().lastError).toBe(
      'Awaiting credentials from VS Code extension (no key in memory)'
    );
    expect(allAuthRequestCount).toBe(0);
    expect(companionTokenRequestCount).toBe(0);
    expect(relayConnectionCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(allAuthRequestCount).toBe(0);
    expect(companionTokenRequestCount).toBe(0);
    expect(relayConnectionCount).toBe(0);
    expect(daemonRelayManager.isConnected()).toBe(false);

    vi.useRealTimers();

    // Daemon SocketServer remains alive and transitions cleanly to connected on attach-session with privateKeyPem
    const client = new TerminalCompanionClient();
    const statusResp = await client.sendCommand({ command: 'status' });
    expect(statusResp.ok).toBe(true);
    expect((statusResp.data as { lastError?: string }).lastError).toBe(
      'Awaiting credentials from VS Code extension (no key in memory)'
    );

    const attachResp = await client.sendCommand({
      command: 'attach-session',
      args: {
        sessionId: 'sess-m2-reboot-no-key',
        relayWssUrl: `ws://127.0.0.1:${relayPort}/ws`,
        authUrl: `http://127.0.0.1:${authPort}`,
        laptopId: registeredLaptopId,
        privateKeyPem,
      },
    });
    expect(attachResp.ok).toBe(true);

    await vi.waitFor(() => {
      expect(daemonRelayManager.isConnected()).toBe(true);
      expect(verifiedCompanionTokenCount).toBe(1);
    });

    // Ensure privateKeyPem was still never written to active_session.json or laptop_identity.json
    expect(fs.existsSync(getLaptopIdentityFilePath())).toBe(false);
    const keyBodySnippet = privateKeyPem.split('\n')[1];
    assertNoPrivateKeyMaterialUnderHome(tempHome, [keyBodySnippet]);
  });

  it('(b.2) daemon ignores legacy laptop_identity.json during autoAttachIfAvailable(), then SessionManager.syncActiveSession() overwrites/unlinks it and daemon connects over 0600 IPC', async () => {
    const secretStorage = createInMemorySecretStorage();
    const keyManager = new KeyManager(secretStorage.mock);
    const { privateKeyPem, publicKeyPem } = await keyManager.getOrCreateKeyPair();
    registeredPublicKeyPem = publicKeyPem;

    const codelinkDir = getCodeLinkDir();
    fs.mkdirSync(codelinkDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      getActiveSessionFilePath(),
      JSON.stringify({
        sessionId: 'sess-m2-legacy-ignored',
        relayWssUrl: `ws://127.0.0.1:${relayPort}/ws`,
        authUrl: `http://127.0.0.1:${authPort}`,
        laptopId: registeredLaptopId,
        updatedAt: Date.now(),
      }),
      { mode: 0o600, encoding: 'utf8' }
    );

    const legacyIdentityPath = getLaptopIdentityFilePath();
    const legacyHardlinkPath = path.join(tempRoot, 'legacy-b2-hardlink.json');
    const legacyPayload = JSON.stringify({
      laptopId: registeredLaptopId,
      privateKeyPem,
    });
    fs.writeFileSync(legacyIdentityPath, legacyPayload, { mode: 0o600, encoding: 'utf8' });
    fs.linkSync(legacyIdentityPath, legacyHardlinkPath);
    const legacyByteLen = Buffer.byteLength(legacyPayload, 'utf8');

    const socketPath = path.join(tempRuntimeDir, 'codelink-terminal.sock');
    socketServer = new SocketServer(
      socketPath,
      config,
      sessionTable,
      pairingManager,
      deviceStore,
      undefined,
      undefined,
      daemonRelayManager
    );
    await socketServer.start();
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });

    // Phase 1: Daemon ignores legacy laptop_identity.json, warns, leaves it intact, and starts zero timers/requests
    const attached = await daemonRelayManager.autoAttachIfAvailable();
    expect(attached).toBe(false);
    expect(daemonRelayManager.isConnected()).toBe(false);
    expect(daemonRelayManager.getStatusDetails().lastError).toContain('Awaiting credentials');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Deprecated plaintext ~/.codelink/laptop_identity.json detected')
    );
    expect(vi.getTimerCount()).toBe(0);

    expect(fs.existsSync(legacyIdentityPath)).toBe(true);
    expect(fs.readFileSync(legacyIdentityPath, 'utf8')).toBe(legacyPayload);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(allAuthRequestCount).toBe(0);
    expect(companionTokenRequestCount).toBe(0);
    expect(relayConnectionCount).toBe(0);

    vi.useRealTimers();

    const client = new TerminalCompanionClient();
    expect(client.path).toBe(socketPath);
    const statusResp = await client.sendCommand({ command: 'status' });
    expect(statusResp.ok).toBe(true);

    // Phase 2: SessionManager.syncActiveSession() with SecretStorage keypair zero-overwrites/unlinks legacy file and daemon attaches over 0600 IPC
    const memento = createInMemoryMemento();
    const laptopIdentity = new LaptopIdentity(keyManager, memento);
    sessionManager = new SessionManager(keyManager, registeredLaptopId, laptopIdentity, client);
    const created = await sessionManager.createSession();
    await sessionManager.waitForMobile(created.sessionId);
    const resynced = await sessionManager.syncActiveSession();
    expect(resynced).toBe(true);

    expect(fs.existsSync(legacyIdentityPath)).toBe(false);
    expect(fs.readFileSync(legacyHardlinkPath)).toEqual(Buffer.alloc(legacyByteLen, 0));

    const keyBodySnippet = privateKeyPem.split('\n')[1];
    assertNoPrivateKeyMaterialUnderHome(tempHome, [ISSUED_LAPTOP_TOKEN, keyBodySnippet]);

    await vi.waitFor(() => {
      expect(daemonRelayManager.isConnected()).toBe(true);
      expect(verifiedCompanionTokenCount).toBe(1);
    });
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(getActiveSessionFilePath()).mode & 0o777).toBe(0o600);
  });

  it('(c) enforces end-to-end safety boundaries for legacy laptop_identity.json cleanup under temporary HOME', async () => {
    const socketPath = path.join(tempRuntimeDir, 'codelink-terminal.sock');
    socketServer = new SocketServer(
      socketPath,
      config,
      sessionTable,
      pairingManager,
      deviceStore,
      undefined,
      undefined,
      daemonRelayManager
    );
    await socketServer.start();
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);

    const secretStorage = createInMemorySecretStorage();
    const keyManager = new KeyManager(secretStorage.mock);
    const memento = createInMemoryMemento();
    const laptopIdentity = new LaptopIdentity(keyManager, memento);
    const client = new TerminalCompanionClient();
    sessionManager = new SessionManager(keyManager, registeredLaptopId, laptopIdentity, client);

    const codelinkDir = getCodeLinkDir();
    fs.mkdirSync(codelinkDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      getActiveSessionFilePath(),
      JSON.stringify({
        sessionId: 'sess-m2-safety-boundaries',
        relayWssUrl: `ws://127.0.0.1:${relayPort}/ws`,
        authUrl: `http://127.0.0.1:${authPort}`,
        laptopId: registeredLaptopId,
        updatedAt: Date.now(),
      }),
      { mode: 0o600, encoding: 'utf8' }
    );

    const legacyIdentityPath = getLaptopIdentityFilePath();
    const regularHardlinkPath = path.join(tempRoot, 'legacy-c-hardlink.json');
    const legacyPayload = JSON.stringify({
      laptopId: 'legacy-laptop-id',
      privateKeyPem: 'legacy-plaintext-private-key-material',
    });
    fs.writeFileSync(legacyIdentityPath, legacyPayload, { mode: 0o600, encoding: 'utf8' });
    fs.linkSync(legacyIdentityPath, regularHardlinkPath);
    const legacyByteLen = Buffer.byteLength(legacyPayload, 'utf8');

    // 1. Empty SecretStorage: cleanupLegacyIdentity() does NOT wipe file and does NOT generate keys
    expect(secretStorage.storeMap.size).toBe(0);
    expect(await sessionManager.cleanupLegacyIdentity()).toBe(false);
    expect(secretStorage.storeMap.size).toBe(0);
    expect(fs.existsSync(legacyIdentityPath)).toBe(true);
    expect(fs.readFileSync(legacyIdentityPath, 'utf8')).toBe(legacyPayload);

    // Daemon autoAttachIfAvailable() also leaves regular laptop_identity.json intact
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await daemonRelayManager.autoAttachIfAvailable()).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Deprecated plaintext ~/.codelink/laptop_identity.json detected')
    );
    expect(fs.existsSync(legacyIdentityPath)).toBe(true);
    expect(fs.readFileSync(legacyIdentityPath, 'utf8')).toBe(legacyPayload);

    // 2. Once KeyManager holds the canonical keypair, cleanupLegacyIdentity() zero-overwrites and removes regular laptop_identity.json
    const { privateKeyPem, publicKeyPem } = await keyManager.getOrCreateKeyPair();
    registeredPublicKeyPem = publicKeyPem;
    expect(await keyManager.hasKeyPair()).toBe(true);

    expect(await sessionManager.cleanupLegacyIdentity()).toBe(true);
    expect(fs.existsSync(legacyIdentityPath)).toBe(false);
    expect(fs.readFileSync(regularHardlinkPath)).toEqual(Buffer.alloc(legacyByteLen, 0));

    // 3. Symlink laptop_identity.json pointing to a separate target file inside tempRoot is left untouched without breaking syncActiveSession() or daemon attachment
    const symlinkTargetPath = path.join(tempRoot, 'symlink-target.json');
    const targetContent = JSON.stringify({ sentinel: 'must-remain-untouched' });
    fs.writeFileSync(symlinkTargetPath, targetContent, { mode: 0o600, encoding: 'utf8' });
    fs.symlinkSync(symlinkTargetPath, legacyIdentityPath);

    expect(await sessionManager.cleanupLegacyIdentity()).toBe(false);
    expect(fs.lstatSync(legacyIdentityPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(symlinkTargetPath, 'utf8')).toBe(targetContent);

    const created = await sessionManager.createSession();
    await sessionManager.waitForMobile(created.sessionId);
    const synced = await sessionManager.syncActiveSession();
    expect(synced).toBe(true);

    await vi.waitFor(() => {
      expect(daemonRelayManager.isConnected()).toBe(true);
      expect(verifiedCompanionTokenCount).toBe(1);
    });

    expect(fs.lstatSync(legacyIdentityPath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(legacyIdentityPath)).toBe(symlinkTargetPath);
    expect(fs.readFileSync(symlinkTargetPath, 'utf8')).toBe(targetContent);

    // Verify active_session.json remains 0600 metadata-only with no private key material
    const activeSessionContents = fs.readFileSync(getActiveSessionFilePath(), 'utf8');
    const keyBodySnippet = privateKeyPem.split('\n')[1];
    expect(fs.statSync(getActiveSessionFilePath()).mode & 0o777).toBe(0o600);
    expect(activeSessionContents).not.toContain('privateKeyPem');
    expect(activeSessionContents).not.toContain(keyBodySnippet);
    expect(activeSessionContents).not.toContain(ISSUED_LAPTOP_TOKEN);
  });
});

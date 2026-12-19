import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SessionManager } from './SessionManager';
import { KeyManager } from './KeyManager';
import { LaptopIdentity } from './LaptopIdentity';
import { TerminalCompanionClient } from '../terminal/TerminalCompanionClient';

const { mockAppendLine, homedirState } = vi.hoisted(() => ({
  mockAppendLine: vi.fn(),
  homedirState: { value: '' },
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
      get: vi.fn((key: string, defaultValue?: string) => defaultValue),
    })),
  },
  window: {
    createOutputChannel: vi.fn(() => ({
      appendLine: mockAppendLine,
      dispose: vi.fn(),
    })),
  },
}));

function collectFilesRecursively(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursively(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

describe('SessionManager Auto-Recovery', () => {
  let mockKeyManager: KeyManager;
  let mockLaptopIdentity: LaptopIdentity;
  let mockCompanionClient: TerminalCompanionClient;
  let sessionManager: SessionManager;
  let tempRoot: string;
  let tempHome: string;
  let tempRuntimeDir: string;
  const originalFetch = global.fetch;
  const originalHome = process.env.HOME;
  const originalXdg = process.env.XDG_RUNTIME_DIR;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codelink-sm-recovery-'));
    tempHome = path.join(tempRoot, 'home');
    tempRuntimeDir = path.join(tempRoot, 'run');
    fs.mkdirSync(tempHome, { recursive: true });
    fs.mkdirSync(tempRuntimeDir, { recursive: true });
    homedirState.value = tempHome;
    process.env.HOME = tempHome;
    process.env.XDG_RUNTIME_DIR = tempRuntimeDir;
    mockAppendLine.mockClear();

    mockKeyManager = {
      signRequest: vi.fn(async () => ({
        signature: 'fake-sig',
        timestamp: '1700000000000',
        nonce: '0123456789abcdef0123456789abcdef',
      })),
      getOrCreateKeyPair: vi.fn(async () => ({
        privateKeyPem: 'fake-priv',
        publicKeyPem: 'fake-pub',
      })),
      getPublicKeyPem: vi.fn(async () => 'fake-pub'),
      clearKeys: vi.fn(async () => {}),
    } as unknown as KeyManager;

    mockLaptopIdentity = {
      ensureRegistered: vi.fn(async () => 'lap-initial-123'),
      reRegister: vi.fn(async () => 'lap-recovered-456'),
      resetIdentity: vi.fn(async () => {}),
      clearIdentity: vi.fn(async () => {}),
      getLaptopId: vi.fn(() => 'lap-initial-123'),
      getStoredAuthUrl: vi.fn(() => 'http://localhost:8081'),
    } as unknown as LaptopIdentity;

    mockCompanionClient = {
      isDaemonAvailable: vi.fn(async () => false),
      sendCommand: vi.fn(async () => ({ ok: true })),
    } as unknown as TerminalCompanionClient;

    sessionManager = new SessionManager(
      mockKeyManager,
      'lap-initial-123',
      mockLaptopIdentity,
      mockCompanionClient
    );
  });

  afterEach(() => {
    sessionManager.dispose();
    global.fetch = originalFetch;
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalXdg === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalXdg;
    }
    vi.restoreAllMocks();
    homedirState.value = '';
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('creates session successfully on first attempt', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 201,
      statusText: 'Created',
      headers: new Headers(),
      text: async () =>
        JSON.stringify({
          sessionId: 'sess_1',
          qrPayload: 'qr_1',
          expiresAt: Date.now() + 90000,
        }),
    })) as any;

    const res = await sessionManager.createSession();
    expect(res.sessionId).toBe('sess_1');
    expect(sessionManager.state).toBe('pending');
    expect(mockLaptopIdentity.reRegister).not.toHaveBeenCalled();
  });

  it('auto-recovers when POST /v1/sessions returns 401 with reason laptop not found', async () => {
    let callCount = 0;
    const fetchMock = vi.fn(async (url: string, options: any) => {
      callCount++;
      if (callCount === 1) {
        // First call with old laptopId fails with 401 laptop not found
        return {
          ok: false,
          status: 401,
          statusText: 'Unauthorized',
          headers: new Headers(),
          text: async () => JSON.stringify({ error: 'unknown laptop', reason: 'laptop not found' }),
        };
      }
      // Second call after re-registration succeeds
      return {
        ok: true,
        status: 201,
        statusText: 'Created',
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            sessionId: 'sess_recovered',
            qrPayload: 'qr_recovered',
            expiresAt: Date.now() + 90000,
          }),
      };
    });
    global.fetch = fetchMock as any;

    const res = await sessionManager.createSession();
    expect(res.sessionId).toBe('sess_recovered');
    expect(mockLaptopIdentity.reRegister).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Verify second call used the new recovered laptop ID
    const secondCallHeaders = fetchMock.mock.calls[1][1].headers;
    expect(secondCallHeaders['X-Laptop-Id']).toBe('lap-recovered-456');
  });

  it('does NOT auto-recover if 401 reason is not laptop not found', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      headers: new Headers(),
      text: async () =>
        JSON.stringify({ error: 'signature verification failed', reason: 'bad signature' }),
    })) as any;

    await expect(sessionManager.createSession()).rejects.toThrow(
      'Session creation failed (401): {"error":"signature verification failed","reason":"bad signature"}'
    );
    expect(mockLaptopIdentity.reRegister).not.toHaveBeenCalled();
  });

  it('does not retry indefinitely if retry also returns 401 laptop not found', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      headers: new Headers(),
      text: async () => JSON.stringify({ error: 'unknown laptop', reason: 'laptop not found' }),
    })) as any;

    await expect(sessionManager.createSession()).rejects.toThrow(
      'Session creation failed (401): {"error":"unknown laptop","reason":"laptop not found"}'
    );
    expect(mockLaptopIdentity.reRegister).toHaveBeenCalledTimes(1);
  });
});

describe('SessionManager.waitForMobile Polling', () => {
  let mockKeyManager: KeyManager;
  let mockLaptopIdentity: LaptopIdentity;
  let mockCompanionClient: TerminalCompanionClient;
  let sessionManager: SessionManager;
  let tempRoot: string;
  let tempHome: string;
  let tempRuntimeDir: string;
  const originalFetch = global.fetch;
  const originalHome = process.env.HOME;
  const originalXdg = process.env.XDG_RUNTIME_DIR;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codelink-sm-poll-'));
    tempHome = path.join(tempRoot, 'home');
    tempRuntimeDir = path.join(tempRoot, 'run');
    fs.mkdirSync(tempHome, { recursive: true });
    fs.mkdirSync(tempRuntimeDir, { recursive: true });
    homedirState.value = tempHome;
    process.env.HOME = tempHome;
    process.env.XDG_RUNTIME_DIR = tempRuntimeDir;
    mockAppendLine.mockClear();

    mockKeyManager = {
      signRequest: vi.fn(async () => ({
        signature: 'fake-sig',
        timestamp: '1700000000000',
        nonce: '0123456789abcdef0123456789abcdef',
      })),
      getOrCreateKeyPair: vi.fn(async () => ({
        privateKeyPem: 'fake-priv',
        publicKeyPem: 'fake-pub',
      })),
      getPublicKeyPem: vi.fn(async () => 'fake-pub'),
      clearKeys: vi.fn(async () => {}),
    } as unknown as KeyManager;

    mockLaptopIdentity = {
      ensureRegistered: vi.fn(async () => 'lap-initial-123'),
      reRegister: vi.fn(async () => 'lap-recovered-456'),
      resetIdentity: vi.fn(async () => {}),
      clearIdentity: vi.fn(async () => {}),
      getLaptopId: vi.fn(() => 'lap-initial-123'),
      getStoredAuthUrl: vi.fn(() => 'http://localhost:8081'),
    } as unknown as LaptopIdentity;

    mockCompanionClient = {
      isDaemonAvailable: vi.fn(async () => false),
      sendCommand: vi.fn(async () => ({ ok: true })),
    } as unknown as TerminalCompanionClient;

    sessionManager = new SessionManager(
      mockKeyManager,
      'lap-initial-123',
      mockLaptopIdentity,
      mockCompanionClient
    );
  });

  afterEach(async () => {
    sessionManager.dispose();
    await Promise.resolve();
    global.fetch = originalFetch;
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalXdg === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalXdg;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    homedirState.value = '';
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('pending twice then active resolves with active session', async () => {
    vi.useFakeTimers();

    let callCount = 0;
    global.fetch = vi.fn(async () => {
      callCount++;
      if (callCount <= 2) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers(),
          text: async () => JSON.stringify({ state: 'pending', laptopToken: null }),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () => JSON.stringify({ state: 'active', laptopToken: 'tok_active_xyz' }),
      };
    }) as any;

    const promise = sessionManager.waitForMobile('sess_123');

    // Poll 1 (immediate at t=0)
    await vi.advanceTimersByTimeAsync(0);
    expect(callCount).toBe(1);
    expect(sessionManager.state).toBe('idle');

    // Poll 2 (after 2000ms delay)
    await vi.advanceTimersByTimeAsync(2000);
    expect(callCount).toBe(2);
    expect(sessionManager.state).toBe('idle');

    // Poll 3 (after another 2000ms delay)
    await vi.advanceTimersByTimeAsync(2000);
    expect(callCount).toBe(3);

    const session = await promise;
    expect(session.sessionId).toBe('sess_123');
    expect(session.laptopToken).toBe('tok_active_xyz');
    expect(session.relayWssUrl).toBe('ws://localhost:8082/ws');
    expect(sessionManager.state).toBe('active');
    expect(sessionManager.session).toEqual(session);
  });

  it('deadline rejects with timeout error', async () => {
    vi.useFakeTimers();

    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => JSON.stringify({ state: 'pending', laptopToken: null }),
    })) as any;

    const promise = sessionManager.waitForMobile('sess_123', 90_000);
    const expectPromise = expect(promise).rejects.toThrow('Pairing timed out - QR code expired');

    // Advance 90s (90,000ms)
    await vi.advanceTimersByTimeAsync(90_000);

    await expectPromise;
    expect(sessionManager.state).toBe('idle');
  });

  it('rejects on non-OK status', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      headers: new Headers(),
      text: async () => JSON.stringify({ error: 'session not found' }),
    })) as any;

    await expect(sessionManager.waitForMobile('sess_123')).rejects.toThrow(
      'Status poll failed (404): {"error":"session not found"}'
    );
  });

  it('clears poll timer on dispose', async () => {
    vi.useFakeTimers();

    let callCount = 0;
    global.fetch = vi.fn(async () => {
      callCount++;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () => JSON.stringify({ state: 'pending', laptopToken: null }),
      };
    }) as any;

    sessionManager.waitForMobile('sess_123').catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(callCount).toBe(1);

    sessionManager.dispose();

    await vi.advanceTimersByTimeAsync(5000);
    expect(callCount).toBe(1);
  });
});

describe('SessionManager Key-Off-Disk & Companion Sync (M2)', () => {
  const TEST_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END PRIVATE KEY-----';
  let mockKeyManager: KeyManager;
  let mockLaptopIdentity: LaptopIdentity;
  let mockCompanionClient: TerminalCompanionClient;
  let sessionManager: SessionManager;
  let tempRoot: string;
  let tempHome: string;
  let tempRuntimeDir: string;
  const originalFetch = global.fetch;
  const originalHome = process.env.HOME;
  const originalXdg = process.env.XDG_RUNTIME_DIR;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codelink-sm-m2-'));
    tempHome = path.join(tempRoot, 'home');
    tempRuntimeDir = path.join(tempRoot, 'run');
    fs.mkdirSync(tempHome, { recursive: true });
    fs.mkdirSync(tempRuntimeDir, { recursive: true });
    homedirState.value = tempHome;
    process.env.HOME = tempHome;
    process.env.XDG_RUNTIME_DIR = tempRuntimeDir;
    mockAppendLine.mockClear();

    mockKeyManager = {
      signRequest: vi.fn(async () => ({
        signature: 'fake-sig',
        timestamp: '1700000000000',
        nonce: '0123456789abcdef0123456789abcdef',
      })),
      hasKeyPair: vi.fn(async () => true),
      getOrCreateKeyPair: vi.fn(async () => ({
        privateKeyPem: TEST_PRIVATE_KEY,
        publicKeyPem: '-----BEGIN PUBLIC KEY-----\nFAKEPUB\n-----END PUBLIC KEY-----',
      })),
      getPublicKeyPem: vi.fn(async () => 'fake-pub'),
      clearKeys: vi.fn(async () => {}),
    } as unknown as KeyManager;

    mockLaptopIdentity = {
      ensureRegistered: vi.fn(async () => 'lap-m2-123'),
      reRegister: vi.fn(async () => 'lap-m2-456'),
      resetIdentity: vi.fn(async () => {}),
      clearIdentity: vi.fn(async () => {}),
      getLaptopId: vi.fn(() => 'lap-m2-123'),
      getStoredAuthUrl: vi.fn(() => 'http://localhost:8081'),
    } as unknown as LaptopIdentity;

    mockCompanionClient = {
      isDaemonAvailable: vi.fn(async () => true),
      sendCommand: vi.fn(async () => ({ ok: true })),
    } as unknown as TerminalCompanionClient;

    sessionManager = new SessionManager(
      mockKeyManager,
      'lap-m2-123',
      mockLaptopIdentity,
      mockCompanionClient
    );
  });

  afterEach(() => {
    sessionManager.dispose();
    global.fetch = originalFetch;
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalXdg === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalXdg;
    }
    vi.restoreAllMocks();
    homedirState.value = '';
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('syncActiveSession() returns false when no active session exists', async () => {
    const synced = await sessionManager.syncActiveSession();
    expect(synced).toBe(false);
    expect(mockCompanionClient.sendCommand).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tempHome, '.codelink'))).toBe(false);
  });

  it('waitForMobile() and syncActiveSession() never write laptop_identity.json or any private key to disk, write 0600 metadata-only active_session.json, and send privateKeyPem over IPC', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => JSON.stringify({ state: 'active', laptopToken: 'tok_secret_123' }),
    })) as any;

    const session = await sessionManager.waitForMobile('sess_m2_1');
    expect(session.sessionId).toBe('sess_m2_1');

    // Explicitly await syncActiveSession() to ensure all disk & IPC ops are complete
    const resynced = await sessionManager.syncActiveSession();
    expect(resynced).toBe(true);

    const codelinkDir = path.join(tempHome, '.codelink');
    const dirStat = fs.statSync(codelinkDir);
    expect(dirStat.mode & 0o777).toBe(0o700);

    expect(fs.existsSync(path.join(codelinkDir, 'laptop_identity.json'))).toBe(false);

    const sessionPath = path.join(codelinkDir, 'active_session.json');
    expect(fs.existsSync(sessionPath)).toBe(true);
    const fileStat = fs.statSync(sessionPath);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const written = JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(written).sort()).toEqual([
      'authUrl',
      'laptopId',
      'relayWssUrl',
      'sessionId',
      'updatedAt',
    ]);
    expect(written.sessionId).toBe('sess_m2_1');
    expect(written.relayWssUrl).toBe('ws://localhost:8082/ws');
    expect(written.authUrl).toBe('http://localhost:8081');
    expect(written.laptopId).toBe('lap-m2-123');
    expect(typeof written.updatedAt).toBe('number');
    expect(written.privateKeyPem).toBeUndefined();
    expect(written.laptopToken).toBeUndefined();

    // Verify zero files under tempHome contain any private key material or laptopToken
    for (const file of collectFilesRecursively(tempHome)) {
      const contents = fs.readFileSync(file, 'utf8');
      expect(contents).not.toContain('privateKeyPem');
      expect(contents).not.toContain('BEGIN PRIVATE KEY');
      expect(contents).not.toContain('BEGIN RSA PRIVATE KEY');
      expect(contents).not.toContain('tok_secret_123');
    }

    // Verify privateKeyPem was delivered via attach-session IPC
    expect(mockCompanionClient.sendCommand).toHaveBeenCalledWith({
      command: 'attach-session',
      args: {
        sessionId: 'sess_m2_1',
        relayWssUrl: 'ws://localhost:8082/ws',
        authUrl: 'http://localhost:8081',
        laptopId: 'lap-m2-123',
        privateKeyPem: TEST_PRIVATE_KEY,
      },
    });
  });

  it('cleanupLegacyIdentity() zero-overwrites and unlinks regular legacy laptop_identity.json, and is idempotent', async () => {
    const codelinkDir = path.join(tempHome, '.codelink');
    fs.mkdirSync(codelinkDir, { recursive: true, mode: 0o700 });
    const legacyPath = path.join(codelinkDir, 'laptop_identity.json');
    const hardlinkPath = path.join(tempRoot, 'legacy_hardlink.json');
    const legacyContent = JSON.stringify({
      laptopId: 'old',
      privateKeyPem: TEST_PRIVATE_KEY,
    });
    fs.writeFileSync(legacyPath, legacyContent, { mode: 0o600, encoding: 'utf8' });
    fs.linkSync(legacyPath, hardlinkPath);
    const originalByteLen = Buffer.byteLength(legacyContent, 'utf8');

    const cleaned = await sessionManager.cleanupLegacyIdentity();
    expect(cleaned).toBe(true);
    expect(fs.existsSync(legacyPath)).toBe(false);
    expect(fs.readFileSync(hardlinkPath)).toEqual(Buffer.alloc(originalByteLen, 0));
    expect(mockAppendLine).toHaveBeenCalledWith(
      '[INFO] Overwrote and removed legacy plaintext ~/.codelink/laptop_identity.json (canonical keypair is stored in VS Code SecretStorage).'
    );

    // Idempotent second call returns false quietly on ENOENT
    mockAppendLine.mockClear();
    const secondCleaned = await sessionManager.cleanupLegacyIdentity();
    expect(secondCleaned).toBe(false);
    expect(mockAppendLine).not.toHaveBeenCalled();
  });

  it('syncActiveSession() zero-overwrites and unlinks legacy laptop_identity.json while writing 0600 active_session.json and sending IPC', async () => {
    const codelinkDir = path.join(tempHome, '.codelink');
    fs.mkdirSync(codelinkDir, { recursive: true, mode: 0o700 });
    const legacyPath = path.join(codelinkDir, 'laptop_identity.json');
    const hardlinkPath = path.join(tempRoot, 'sync_hardlink.json');
    const legacyContent = JSON.stringify({ laptopId: 'old', privateKeyPem: 'legacy-key' });
    fs.writeFileSync(legacyPath, legacyContent, { mode: 0o600, encoding: 'utf8' });
    fs.linkSync(legacyPath, hardlinkPath);
    const originalByteLen = Buffer.byteLength(legacyContent, 'utf8');

    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => JSON.stringify({ state: 'active', laptopToken: 'tok_legacy_123' }),
    })) as any;

    await sessionManager.waitForMobile('sess_legacy');
    const synced = await sessionManager.syncActiveSession();
    expect(synced).toBe(true);

    expect(fs.existsSync(legacyPath)).toBe(false);
    expect(fs.readFileSync(hardlinkPath)).toEqual(Buffer.alloc(originalByteLen, 0));

    const sessionPath = path.join(codelinkDir, 'active_session.json');
    expect(fs.existsSync(sessionPath)).toBe(true);
    expect(fs.statSync(sessionPath).mode & 0o777).toBe(0o600);
    expect(mockCompanionClient.sendCommand).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'attach-session' })
    );
  });

  it('cleanupLegacyIdentity() and syncActiveSession() skip valid symlinks without modifying or unlinking target', async () => {
    const codelinkDir = path.join(tempHome, '.codelink');
    fs.mkdirSync(codelinkDir, { recursive: true, mode: 0o700 });
    const targetFile = path.join(tempRoot, 'outside-target.json');
    fs.writeFileSync(targetFile, '{"secret":"keep-me"}', 'utf8');
    const legacyPath = path.join(codelinkDir, 'laptop_identity.json');
    fs.symlinkSync(targetFile, legacyPath);

    const cleaned = await sessionManager.cleanupLegacyIdentity();
    expect(cleaned).toBe(false);
    expect(fs.lstatSync(legacyPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('{"secret":"keep-me"}');
    expect(mockAppendLine).toHaveBeenCalledWith(
      '[WARN] Legacy ~/.codelink/laptop_identity.json is not a regular file; skipping automatic cleanup.'
    );

    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => JSON.stringify({ state: 'active', laptopToken: 'tok_sym_123' }),
    })) as any;

    await sessionManager.waitForMobile('sess_sym');
    const synced = await sessionManager.syncActiveSession();
    expect(synced).toBe(true);
    expect(fs.lstatSync(legacyPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('{"secret":"keep-me"}');
    expect(fs.existsSync(path.join(codelinkDir, 'active_session.json'))).toBe(true);
    expect(mockCompanionClient.sendCommand).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'attach-session' })
    );
  });

  it('cleanupLegacyIdentity() and syncActiveSession() skip dangling symlinks and directories safely', async () => {
    const codelinkDir = path.join(tempHome, '.codelink');
    fs.mkdirSync(codelinkDir, { recursive: true, mode: 0o700 });
    const legacyPath = path.join(codelinkDir, 'laptop_identity.json');

    // Dangling symlink
    fs.symlinkSync(path.join(tempRoot, 'does-not-exist'), legacyPath);
    expect(await sessionManager.cleanupLegacyIdentity()).toBe(false);
    expect(fs.lstatSync(legacyPath).isSymbolicLink()).toBe(true);
    expect(mockAppendLine).toHaveBeenCalledWith(
      '[WARN] Legacy ~/.codelink/laptop_identity.json is not a regular file; skipping automatic cleanup.'
    );

    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => JSON.stringify({ state: 'active', laptopToken: 'tok_dang_123' }),
    })) as any;
    await sessionManager.waitForMobile('sess_dangling');
    expect(await sessionManager.syncActiveSession()).toBe(true);
    expect(fs.lstatSync(legacyPath).isSymbolicLink()).toBe(true);

    // Replace dangling symlink with a directory
    fs.unlinkSync(legacyPath);
    fs.mkdirSync(legacyPath, { mode: 0o700 });
    mockAppendLine.mockClear();

    expect(await sessionManager.cleanupLegacyIdentity()).toBe(false);
    expect(fs.lstatSync(legacyPath).isDirectory()).toBe(true);
    expect(mockAppendLine).toHaveBeenCalledWith(
      '[WARN] Legacy ~/.codelink/laptop_identity.json is not a regular file; skipping automatic cleanup.'
    );
    expect(await sessionManager.syncActiveSession()).toBe(true);
    expect(fs.lstatSync(legacyPath).isDirectory()).toBe(true);
  });

  it('cleanupLegacyIdentity() returns false quietly when legacy file does not exist (ENOENT)', async () => {
    const cleaned = await sessionManager.cleanupLegacyIdentity();
    expect(cleaned).toBe(false);
    expect(mockAppendLine).not.toHaveBeenCalled();
  });

  it('handles read-only (0o400) permission errors gracefully without breaking syncActiveSession()', async () => {
    if (process.getuid?.() === 0) {
      return;
    }

    const codelinkDir = path.join(tempHome, '.codelink');
    fs.mkdirSync(codelinkDir, { recursive: true, mode: 0o700 });
    const legacyPath = path.join(codelinkDir, 'laptop_identity.json');
    fs.writeFileSync(legacyPath, '{"privateKeyPem":"legacy"}', { mode: 0o600, encoding: 'utf8' });
    fs.chmodSync(legacyPath, 0o400);

    try {
      const cleaned = await sessionManager.cleanupLegacyIdentity();
      expect(cleaned).toBe(false);
      expect(fs.existsSync(legacyPath)).toBe(true);
      expect(
        mockAppendLine.mock.calls.some(
          (call) =>
            typeof call[0] === 'string' &&
            call[0].includes('[WARN] Could not remove legacy ~/.codelink/laptop_identity.json')
        )
      ).toBe(true);

      global.fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () => JSON.stringify({ state: 'active', laptopToken: 'tok_perm_123' }),
      })) as any;

      await sessionManager.waitForMobile('sess_perm');
      const synced = await sessionManager.syncActiveSession();
      expect(synced).toBe(true);
      expect(fs.existsSync(path.join(codelinkDir, 'active_session.json'))).toBe(true);
      expect(mockCompanionClient.sendCommand).toHaveBeenCalledWith(
        expect.objectContaining({ command: 'attach-session' })
      );
    } finally {
      if (fs.existsSync(legacyPath)) {
        fs.chmodSync(legacyPath, 0o600);
      }
    }
  });

  it('does NOT wipe legacy laptop_identity.json when SecretStorage lacks canonical keypair or hasKeyPair throws', async () => {
    const codelinkDir = path.join(tempHome, '.codelink');
    fs.mkdirSync(codelinkDir, { recursive: true, mode: 0o700 });
    const legacyPath = path.join(codelinkDir, 'laptop_identity.json');
    const legacyContent = JSON.stringify({ laptopId: 'old', privateKeyPem: 'legacy-key' });
    fs.writeFileSync(legacyPath, legacyContent, { mode: 0o600, encoding: 'utf8' });

    // Case 1: hasKeyPair resolves to false
    vi.mocked(mockKeyManager.hasKeyPair).mockResolvedValueOnce(false);
    expect(await sessionManager.cleanupLegacyIdentity()).toBe(false);
    expect(mockKeyManager.getOrCreateKeyPair).not.toHaveBeenCalled();
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacyContent);

    // Case 2: hasKeyPair throws during cleanupLegacyIdentity
    vi.mocked(mockKeyManager.hasKeyPair).mockRejectedValueOnce(new Error('secret backend locked'));
    await expect(sessionManager.cleanupLegacyIdentity()).resolves.toBe(false);
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacyContent);

    // Case 3: syncActiveSession when hasKeyPair resolves to false or throws, or getOrCreateKeyPair returns empty PEM
    vi.mocked(mockKeyManager.hasKeyPair).mockResolvedValue(false);
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => JSON.stringify({ state: 'active', laptopToken: 'tok_no_wipe_123' }),
    })) as any;
    await sessionManager.waitForMobile('sess_no_wipe');
    await Promise.resolve();

    expect(await sessionManager.syncActiveSession()).toBe(true);
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacyContent);

    vi.mocked(mockKeyManager.hasKeyPair).mockRejectedValueOnce(new Error('secret backend locked'));
    expect(await sessionManager.syncActiveSession()).toBe(true);
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacyContent);
    expect(fs.existsSync(path.join(codelinkDir, 'active_session.json'))).toBe(true);
    expect(mockCompanionClient.sendCommand).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'attach-session' })
    );

    vi.mocked(mockKeyManager.hasKeyPair).mockResolvedValueOnce(true);
    vi.mocked(mockKeyManager.getOrCreateKeyPair).mockResolvedValueOnce({
      privateKeyPem: '',
      publicKeyPem: '',
    });
    expect(await sessionManager.syncActiveSession()).toBe(true);
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacyContent);
  });

  it('isolates default TerminalCompanionClient socket path via XDG_RUNTIME_DIR and HOME', async () => {
    const defaultClientSm = new SessionManager(mockKeyManager, 'lap-m2-123', mockLaptopIdentity);
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => JSON.stringify({ state: 'active', laptopToken: 'tok_iso_123' }),
    })) as any;

    await defaultClientSm.waitForMobile('sess_iso');
    const synced = await defaultClientSm.syncActiveSession();
    expect(synced).toBe(true);
    expect(fs.existsSync(path.join(tempHome, '.codelink', 'active_session.json'))).toBe(true);
    expect(fs.existsSync(path.join(tempHome, '.codelink', 'laptop_identity.json'))).toBe(false);
    defaultClientSm.dispose();
  });
});

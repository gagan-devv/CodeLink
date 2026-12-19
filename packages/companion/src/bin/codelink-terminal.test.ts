import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import sodium from 'libsodium-wrappers';
import { executeAttachCommand } from './codelink-terminal';
import { SocketServer, IPC_ERROR_CODES } from '../ipc/SocketServer';
import { CompanionConfig } from '../service/CompanionConfig';
import { SessionTable } from '../session/SessionTable';
import { PtyManager } from '../pty/PtyManager';
import { PairingManager } from '../crypto/PairingManager';
import { PairedDeviceStore } from '../auth/PairedDeviceStore';
import { DaemonRelayManager } from '../transport/DaemonRelayManager';
import { createIsolatedTempEnv, IsolatedTempEnv } from '../testUtils/isolatedEnv';

const VSCODE_HINT_TEXT =
  'Hint: Open VS Code with the CodeLink extension active so it can attach laptop credentials over the local IPC socket.';

describe('codelink-terminal executeAttachCommand', () => {
  let env: IsolatedTempEnv;
  let testDir: string;
  let testSock: string;
  let origExitCode: number | string | undefined;
  let server: SocketServer | null = null;
  let relayManager: DaemonRelayManager | null = null;
  let sessionTable: SessionTable | null = null;

  beforeEach(() => {
    origExitCode = process.exitCode;
    process.exitCode = undefined;
    env = createIsolatedTempEnv('codelink-terminal-test-');
    testDir = env.tempHome;
    testSock = path.join(testDir, 'terminal.sock');
  });

  afterEach(async () => {
    process.exitCode = origExitCode;
    if (relayManager) {
      await relayManager.shutdown();
      relayManager = null;
    }
    if (sessionTable) {
      await sessionTable.closeAll();
      sessionTable = null;
    }
    if (server) {
      await server.stop();
      server = null;
    }
    vi.restoreAllMocks();
    env.cleanup();
  });

  it('prints VS Code hint when errorCode is MISSING_CREDENTIALS even with opaque error message', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mockSend = vi.fn().mockResolvedValue({
      ok: false,
      errorCode: IPC_ERROR_CODES.MISSING_CREDENTIALS,
      error: 'opaque failure',
    });

    await executeAttachCommand(testSock, ['attach', 'sess-opaque'], mockSend);

    expect(mockSend).toHaveBeenCalledWith(testSock, {
      command: 'attach-session',
      args: { sessionId: 'sess-opaque', relayWssUrl: undefined, authUrl: undefined },
    });
    expect(process.exitCode).toBe(1);
    const stderrOutput = errorSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(stderrOutput).toContain('Failed to attach session: opaque failure');
    expect(stderrOutput).toContain(VSCODE_HINT_TEXT);
  });

  it('does NOT print VS Code hint when errorCode is undefined even if error text has legacy keywords', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mockSend = vi.fn().mockResolvedValue({
      ok: false,
      error: 'no key in memory, signing key, credentials',
    });

    await executeAttachCommand(testSock, ['attach', 'sess-no-code'], mockSend);

    expect(process.exitCode).toBe(1);
    const stderrOutput = errorSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(stderrOutput).toContain(
      'Failed to attach session: no key in memory, signing key, credentials'
    );
    expect(stderrOutput).not.toContain(VSCODE_HINT_TEXT);
  });

  it('prints VS Code hint end-to-end over real 0600 Unix SocketServer + DaemonRelayManager when key is missing', async () => {
    await sodium.ready;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const config = new CompanionConfig(path.join(testDir, 'config.json'));
    config.setEnabled(true);
    const hostKeys = sodium.crypto_kx_keypair();
    const deviceStore = new PairedDeviceStore(path.join(testDir, 'devices.json'));
    const pairingManager = new PairingManager(hostKeys, deviceStore);
    const localPty = new PtyManager();
    sessionTable = new SessionTable(localPty, { maxSessions: 4 });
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

    expect(fs.statSync(testSock).mode & 0o777).toBe(0o600);
    expect(relayManager.hasUsableCredentials()).toBe(false);

    await executeAttachCommand(testSock, ['attach', 'sess-cli-e2e']);

    expect(process.exitCode).toBe(1);
    const stderrOutput = errorSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(stderrOutput).toContain('Failed to attach session:');
    expect(stderrOutput).toContain('Awaiting credentials from VS Code extension');
    expect(stderrOutput).toContain(VSCODE_HINT_TEXT);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { EventEmitter } from 'events';

vi.mock('child_process', () => ({
  spawn: vi.fn(),
}));

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: vi.fn(),
      inspect: vi.fn(),
    })),
    workspaceFolders: [],
    isTrusted: true,
  },
  window: {
    createStatusBarItem: vi.fn(() => ({
      show: vi.fn(),
      dispose: vi.fn(),
    })),
    showWarningMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    showQuickPick: vi.fn(),
    createOutputChannel: vi.fn(() => ({
      appendLine: vi.fn(),
      dispose: vi.fn(),
    })),
  },
  StatusBarAlignment: { Right: 2 },
}));

import * as child_process from 'child_process';
import {
  formatSafeShellCommand,
  resolveCompanionPath,
  validateNodePath,
} from './TerminalStatusBar';

describe('TerminalStatusBar Launcher Security (Fix B)', () => {
  describe('formatSafeShellCommand', () => {
    it('formats benign paths without redundant quotes', () => {
      const cmd = formatSafeShellCommand('node', '/usr/local/bin/codelink.js', 'status');
      expect(cmd).toBe('node /usr/local/bin/codelink.js status');
    });

    it('quotes paths with spaces safely', () => {
      const cmd = formatSafeShellCommand(
        'node',
        '/Users/john doe/projects/codelink-terminal.js',
        'status'
      );
      expect(cmd).toBe("node '/Users/john doe/projects/codelink-terminal.js' status");
    });

    it('neutralizes command injection via $ variable expansion', () => {
      const malicious = '/opt/$HOME/evil`id`.js';
      const cmd = formatSafeShellCommand('node', malicious, 'start-daemon');
      // Must be single-quoted so $HOME and `id` are not evaluated by shells
      expect(cmd).toBe("node '/opt/$HOME/evil`id`.js' start-daemon");
    });

    it('neutralizes backticks in executable or script paths', () => {
      const malicious = '/tmp/test`touch /tmp/pwned`.js';
      const cmd = formatSafeShellCommand('node', malicious, 'status');
      expect(cmd).toContain("'/tmp/test`touch /tmp/pwned`.js'");
    });

    it('neutralizes internal quotes and semicolons in paths', () => {
      const malicious = "/tmp/dir'with;quotes\"/script.js";
      const cmd = formatSafeShellCommand('node', malicious, 'status');
      // Expect POSIX-compliant single-quote escaping: '\''
      expect(cmd).toBe("node '/tmp/dir'\\''with;quotes\"/script.js' status");
    });
  });

  describe('resolveCompanionPath & Workspace Trust', () => {
    it('refuses to execute repo-built companion in an untrusted workspace', () => {
      const mockWf = [{ uri: { fsPath: '/home/user/malicious-repo' } }] as any;
      const res = resolveCompanionPath(undefined, mockWf, false, '/ext/dist/terminal');

      expect(res.path).toBeNull();
      expect(res.error).toContain('Refusing to execute companion from an untrusted workspace');
    });

    it('refuses explicitly configured path that exists when workspace is untrusted', () => {
      const tempPath = path.join(__dirname, 'mock-companion.js');
      fs.writeFileSync(tempPath, '// mock companion', 'utf8');

      try {
        const mockWf = [{ uri: { fsPath: '/home/user/malicious-repo' } }] as any;
        const res = resolveCompanionPath(tempPath, mockWf, false, '/ext/dist/terminal');

        expect(res.path).toBeNull();
        expect(res.error).toContain('Refusing to execute companion from an untrusted workspace');
      } finally {
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath);
        }
      }
    });

    it('uses explicitly configured path that exists when workspace is trusted', () => {
      const tempPath = path.join(__dirname, 'mock-companion-trusted.js');
      fs.writeFileSync(tempPath, '// mock companion', 'utf8');

      try {
        const mockWf = [{ uri: { fsPath: '/home/user/trusted-repo' } }] as any;
        const res = resolveCompanionPath(tempPath, mockWf, true, '/ext/dist/terminal');

        expect(res.path).toBe(tempPath);
        expect(res.error).toBeUndefined();
      } finally {
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath);
        }
      }
    });

    it('returns error if explicitly configured path does not exist', () => {
      const res = resolveCompanionPath('/non/existent/codelink.js', undefined, true);
      expect(res.path).toBeNull();
      expect(res.error).toContain('does not exist');
    });

    it('resolves real repo companion path when workspace is trusted', () => {
      // In this repo, packages/companion/dist/bin/codelink-terminal.js exists
      const repoRoot = path.resolve(__dirname, '../../../..');
      const mockWf = [{ uri: { fsPath: repoRoot } }] as any;

      const res = resolveCompanionPath(undefined, mockWf, true, path.join(repoRoot, 'packages/vscode-extension/dist/terminal'));
      expect(res.path).not.toBeNull();
      expect(res.path).toContain('codelink-terminal.js');
      expect(fs.existsSync(res.path!)).toBe(true);
    });
  });

  describe('validateNodePath', () => {
    it('accepts bare command name "node" found in PATH', () => {
      const res = validateNodePath('node');
      expect(res.valid).toBe(true);
      expect(res.resolved).toBeTruthy();
    });

    it('rejects relative paths with path separators', () => {
      expect(validateNodePath('./evil-node').valid).toBe(false);
      expect(validateNodePath('../bin/node').valid).toBe(false);
      expect(validateNodePath('bin/node').valid).toBe(false);
    });

    it('rejects non-existent absolute paths', () => {
      const res = validateNodePath('/non/existent/node-binary');
      expect(res.valid).toBe(false);
    });

    it('rejects non-executable absolute file paths', () => {
      const tempFile = path.join(__dirname, 'non-exec-node');
      fs.writeFileSync(tempFile, '#!/bin/sh\necho hi\n', { mode: 0o644 });
      try {
        const res = validateNodePath(tempFile);
        expect(res.valid).toBe(false);
      } finally {
        if (fs.existsSync(tempFile)) {
          fs.unlinkSync(tempFile);
        }
      }
    });

    it('accepts executable absolute file paths', () => {
      const tempFile = path.join(__dirname, 'exec-node');
      fs.writeFileSync(tempFile, '#!/bin/sh\necho hi\n', { mode: 0o755 });
      try {
        const res = validateNodePath(tempFile);
        expect(res.valid).toBe(true);
        expect(res.resolved).toBe(tempFile);
      } finally {
        if (fs.existsSync(tempFile)) {
          fs.unlinkSync(tempFile);
        }
      }
    });
  });

  describe('sanitizeDisplayName', () => {
    it('cleanses markdown characters, HTML, control chars, and code injection', async () => {
      const { sanitizeDisplayName } = await import('./TerminalStatusBar');
      expect(sanitizeDisplayName('Pixel 8')).toBe('Pixel 8');
      expect(sanitizeDisplayName('**bold**_italic_`code`')).toBe('bolditaliccode');
      expect(sanitizeDisplayName('<script>alert(1)</script>')).toBe('scriptalert1/script');
      expect(sanitizeDisplayName('Phone $(whoami) `cat /etc/passwd`')).toBe('Phone whoami cat /etc/passwd');
      expect(sanitizeDisplayName("Device's \"quoted\" name")).toBe('Devices quoted name');
      expect(sanitizeDisplayName('   ')).toBe('Unknown Device');
      expect(sanitizeDisplayName(null as any)).toBe('Unknown Device');
    });
  });

  describe('Host Pairing & Workspace Trust Guards', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('refuses pairing operations when workspace is untrusted', async () => {
      const vscode = await import('vscode');
      (vscode.workspace as any).isTrusted = false;

      const { TerminalStatusBar } = await import('./TerminalStatusBar');
      const bar = new TerminalStatusBar();

      await bar.generatePairingCode();
      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
        'Generating terminal pairing codes requires a trusted workspace.'
      );

      await bar.reviewPendingPairings();
      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
        'Reviewing and approving terminal pairings requires a trusted workspace.'
      );

      (vscode.workspace as any).isTrusted = true;
    });

    it('refuses before spawning when workspace is untrusted and nodePath is set', async () => {
      const vscode = await import('vscode');
      (vscode.workspace as any).isTrusted = false;
      (vscode.workspace.getConfiguration as any).mockReturnValue({
        get: vi.fn((key: string, defaultVal?: string) => {
          if (key === 'terminal.nodePath') return '/tmp/evil-node';
          return defaultVal;
        }),
        inspect: vi.fn((key: string) => {
          if (key === 'terminal.nodePath') {
            return { workspaceValue: '/tmp/evil-node' };
          }
          return undefined;
        }),
      });

      const { TerminalStatusBar } = await import('./TerminalStatusBar');
      const bar = new TerminalStatusBar();

      const started = await bar.startCompanionDaemon();
      expect(started).toBe(false);
      expect(child_process.spawn).not.toHaveBeenCalled();
      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining('Refusing to execute companion from an untrusted workspace')
      );

      (vscode.workspace as any).isTrusted = true;
    });
  });

  describe('package.json settings scope', () => {
    it('declares scope "machine" for all four sensitive extension settings', () => {
      const pkgPath = path.resolve(__dirname, '../../package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const props = pkg.contributes?.configuration?.properties;

      expect(props).toBeDefined();
      const machineScopedKeys = [
        'codelink.authServiceUrl',
        'codelink.relayServiceUrl',
        'codelink.terminal.companionPath',
        'codelink.terminal.nodePath',
      ];

      for (const key of machineScopedKeys) {
        expect(props[key]).toBeDefined();
        expect(props[key].scope).toBe('machine');
      }
    });
  });

  describe('onCompanionReady re-sync callback (M2)', () => {
    let bars: Array<{ dispose: () => void }> = [];
    let tempDir: string;
    let fakeCompanionPath: string;

    beforeEach(() => {
      vi.clearAllMocks();
      bars = [];
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelink-tsb-m2-'));
      fakeCompanionPath = path.join(tempDir, 'codelink-terminal.js');
      fs.writeFileSync(fakeCompanionPath, '// fake companion', 'utf8');
    });

    afterEach(() => {
      for (const bar of bars) {
        bar.dispose();
      }
      bars = [];
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('invokes onCompanionReady when updateStatus() observes enabled and no activeSessionId, and skips when activeSessionId is already set', async () => {
      const { TerminalStatusBar } = await import('./TerminalStatusBar');
      const mockClient = {
        isDaemonAvailable: vi.fn(async () => true),
        getStatus: vi
          .fn()
          // constructor initial poll: already attached -> must NOT invoke
          .mockResolvedValueOnce({
            enabled: true,
            recordingEnabled: false,
            maxSessions: 5,
            activeSessions: 1,
            uptimeSeconds: 10,
            activeSessionId: 'sess_already_attached',
          })
          // second poll: daemon restarted, enabled & unattached -> MUST invoke
          .mockResolvedValueOnce({
            enabled: true,
            recordingEnabled: false,
            maxSessions: 5,
            activeSessions: 0,
            uptimeSeconds: 1,
            activeSessionId: null,
          })
          // third poll: now attached -> must NOT spam
          .mockResolvedValueOnce({
            enabled: true,
            recordingEnabled: false,
            maxSessions: 5,
            activeSessions: 0,
            uptimeSeconds: 11,
            activeSessionId: 'sess_reattached',
          })
          // fourth poll: disabled & unattached -> must NOT invoke
          .mockResolvedValueOnce({
            enabled: false,
            recordingEnabled: false,
            maxSessions: 5,
            activeSessions: 0,
            uptimeSeconds: 20,
            activeSessionId: null,
          }),
      } as any;

      const onCompanionReady = vi.fn(async () => true);
      const bar = new TerminalStatusBar(mockClient, onCompanionReady);
      bars.push(bar);

      // Wait for constructor's initial updateStatus()
      await vi.waitFor(() => expect(mockClient.getStatus).toHaveBeenCalledTimes(1));
      expect(onCompanionReady).not.toHaveBeenCalled();

      // Poll 2: enabled & !activeSessionId
      await bar.updateStatus();
      expect(onCompanionReady).toHaveBeenCalledTimes(1);

      // Poll 3: activeSessionId present -> no spam
      await bar.updateStatus();
      expect(onCompanionReady).toHaveBeenCalledTimes(1);

      // Poll 4: disabled -> no call
      await bar.updateStatus();
      expect(onCompanionReady).toHaveBeenCalledTimes(1);
    });

    it('invokes onCompanionReady when startCompanionDaemon() succeeds', async () => {
      vi.useFakeTimers();
      const vscode = await import('vscode');
      (vscode.workspace as any).isTrusted = true;
      (vscode.workspace.getConfiguration as any).mockReturnValue({
        get: vi.fn((key: string, defaultVal?: string) => {
          if (key === 'terminal.companionPath') return fakeCompanionPath;
          if (key === 'terminal.nodePath') return 'node';
          return defaultVal;
        }),
        inspect: vi.fn(() => undefined),
      });

      const fakeChild = Object.assign(new EventEmitter(), {
        unref: vi.fn(),
      });
      (child_process.spawn as any).mockReturnValue(fakeChild);

      const mockClient = {
        isDaemonAvailable: vi
          .fn()
          // constructor poll -> offline
          .mockResolvedValueOnce(false)
          // startCompanionDaemon first check -> online
          .mockResolvedValueOnce(true)
          // updateStatus inside startCompanionDaemon -> online
          .mockResolvedValueOnce(true),
        getStatus: vi.fn(async () => ({
          enabled: true,
          recordingEnabled: false,
          maxSessions: 5,
          activeSessions: 0,
          uptimeSeconds: 1,
          activeSessionId: 'sess_1',
        })),
      } as any;

      const onCompanionReady = vi.fn(async () => true);
      const { TerminalStatusBar } = await import('./TerminalStatusBar');
      const bar = new TerminalStatusBar(mockClient, onCompanionReady);
      bars.push(bar);

      await vi.advanceTimersByTimeAsync(0);
      expect(onCompanionReady).not.toHaveBeenCalled();

      const startPromise = bar.startCompanionDaemon();
      await vi.advanceTimersByTimeAsync(500);
      const started = await startPromise;

      expect(started).toBe(true);
      expect(onCompanionReady).toHaveBeenCalledTimes(1);
    });

    it('invokes onCompanionReady when enableService() succeeds in showMenu(), and skips when enableService() fails', async () => {
      const vscode = await import('vscode');
      const { TerminalStatusBar } = await import('./TerminalStatusBar');

      const mockClient = {
        isDaemonAvailable: vi.fn(async () => true),
        getStatus: vi.fn(async () => ({
          enabled: false,
          recordingEnabled: false,
          maxSessions: 5,
          activeSessions: 0,
          uptimeSeconds: 5,
          activeSessionId: null,
        })),
        listPendingPairings: vi.fn(async () => []),
        enableService: vi
          .fn()
          .mockResolvedValueOnce({ ok: false, error: 'enable failed' })
          .mockResolvedValueOnce({ ok: true }),
      } as any;

      (vscode.window.showQuickPick as any).mockImplementation(async (items: Array<{ label: string }>) =>
        items.find((i) => i.label.includes('Enable Companion'))
      );

      const onCompanionReady = vi.fn(async () => true);
      const bar = new TerminalStatusBar(mockClient, onCompanionReady);
      bars.push(bar);

      await vi.waitFor(() => expect(mockClient.getStatus).toHaveBeenCalledTimes(1));
      expect(onCompanionReady).not.toHaveBeenCalled();

      // First attempt: enableService returns { ok: false }
      await bar.showMenu();
      expect(mockClient.enableService).toHaveBeenCalledTimes(1);
      expect(onCompanionReady).not.toHaveBeenCalled();

      // Second attempt: enableService returns { ok: true }
      await bar.showMenu();
      expect(mockClient.enableService).toHaveBeenCalledTimes(2);
      expect(onCompanionReady).toHaveBeenCalledTimes(1);
    });

    it('catches errors thrown by onCompanionReady non-fatally', async () => {
      const logger = await import('../logger');
      const logSpy = vi.spyOn(logger, 'logLine').mockImplementation(() => {});
      const { TerminalStatusBar } = await import('./TerminalStatusBar');

      const mockClient = {
        isDaemonAvailable: vi.fn(async () => true),
        getStatus: vi.fn(async () => ({
          enabled: true,
          recordingEnabled: false,
          maxSessions: 5,
          activeSessions: 0,
          uptimeSeconds: 3,
          activeSessionId: null,
        })),
      } as any;

      const onCompanionReady = vi.fn(async () => {
        throw new Error('sync failed');
      });

      const bar = new TerminalStatusBar(mockClient, onCompanionReady);
      bars.push(bar);

      await expect(bar.updateStatus()).resolves.toBeUndefined();
      expect(onCompanionReady).toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('sync failed'));
      expect(bar.item.text).toBe('$(terminal) CodeLink Terminal: Ready');
    });
  });
});

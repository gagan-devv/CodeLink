import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';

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
});

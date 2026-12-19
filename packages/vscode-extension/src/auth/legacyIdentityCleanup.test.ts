import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { safeOverwriteAndUnlinkLegacyIdentity } from './legacyIdentityCleanup';

describe('safeOverwriteAndUnlinkLegacyIdentity', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelink-legacy-cleanup-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('zero-fills regular file via hardlink check, unlinks it, and logs [INFO]', () => {
    const legacyPath = path.join(tempDir, 'laptop_identity.json');
    const hardlinkPath = path.join(tempDir, 'hardlink.json');
    const content = Buffer.from('{"laptopId":"lap_1","privateKeyPem":"secret-pem-material"}');
    fs.writeFileSync(legacyPath, content, { mode: 0o600 });
    fs.linkSync(legacyPath, hardlinkPath);

    const log = vi.fn();
    const removed = safeOverwriteAndUnlinkLegacyIdentity(legacyPath, log);

    expect(removed).toBe(true);
    expect(fs.existsSync(legacyPath)).toBe(false);
    expect(fs.readFileSync(hardlinkPath)).toEqual(Buffer.alloc(content.length, 0));
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      '[INFO] Overwrote and removed legacy plaintext ~/.codelink/laptop_identity.json (canonical keypair is stored in VS Code SecretStorage).'
    );
  });

  it('zero-fills multi-chunk (>64 KiB) regular file completely and unlinks it', () => {
    const legacyPath = path.join(tempDir, 'laptop_identity.json');
    const hardlinkPath = path.join(tempDir, 'hardlink_large.json');
    const size = 150 * 1024 + 37; // > 2 * 64 KiB chunks
    const content = Buffer.alloc(size, 0x41);
    fs.writeFileSync(legacyPath, content, { mode: 0o600 });
    fs.linkSync(legacyPath, hardlinkPath);

    const log = vi.fn();
    const removed = safeOverwriteAndUnlinkLegacyIdentity(legacyPath, log);

    expect(removed).toBe(true);
    expect(fs.existsSync(legacyPath)).toBe(false);
    expect(fs.readFileSync(hardlinkPath)).toEqual(Buffer.alloc(size, 0));
    expect(log).toHaveBeenCalledWith(
      '[INFO] Overwrote and removed legacy plaintext ~/.codelink/laptop_identity.json (canonical keypair is stored in VS Code SecretStorage).'
    );
  });

  it('unlinks 0-byte regular file cleanly and logs [INFO]', () => {
    const legacyPath = path.join(tempDir, 'laptop_identity.json');
    fs.writeFileSync(legacyPath, Buffer.alloc(0), { mode: 0o600 });

    const log = vi.fn();
    const removed = safeOverwriteAndUnlinkLegacyIdentity(legacyPath, log);

    expect(removed).toBe(true);
    expect(fs.existsSync(legacyPath)).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      '[INFO] Overwrote and removed legacy plaintext ~/.codelink/laptop_identity.json (canonical keypair is stored in VS Code SecretStorage).'
    );
  });

  it('returns false quietly on ENOENT without logging', () => {
    const legacyPath = path.join(tempDir, 'does-not-exist.json');
    const log = vi.fn();

    const removed = safeOverwriteAndUnlinkLegacyIdentity(legacyPath, log);

    expect(removed).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  it('skips valid symlink without modifying or unlinking target and logs [WARN]', () => {
    const targetPath = path.join(tempDir, 'target.json');
    const legacyPath = path.join(tempDir, 'laptop_identity.json');
    fs.writeFileSync(targetPath, '{"keep":"intact"}', 'utf8');
    fs.symlinkSync(targetPath, legacyPath);

    const log = vi.fn();
    const removed = safeOverwriteAndUnlinkLegacyIdentity(legacyPath, log);

    expect(removed).toBe(false);
    expect(fs.lstatSync(legacyPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('{"keep":"intact"}');
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      '[WARN] Legacy ~/.codelink/laptop_identity.json is not a regular file; skipping automatic cleanup.'
    );
  });

  it('skips dangling symlink and logs [WARN]', () => {
    const legacyPath = path.join(tempDir, 'laptop_identity.json');
    fs.symlinkSync(path.join(tempDir, 'missing-target.json'), legacyPath);

    const log = vi.fn();
    const removed = safeOverwriteAndUnlinkLegacyIdentity(legacyPath, log);

    expect(removed).toBe(false);
    expect(fs.lstatSync(legacyPath).isSymbolicLink()).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      '[WARN] Legacy ~/.codelink/laptop_identity.json is not a regular file; skipping automatic cleanup.'
    );
  });

  it('skips directory and logs [WARN]', () => {
    const legacyPath = path.join(tempDir, 'laptop_identity.json');
    fs.mkdirSync(legacyPath, { mode: 0o700 });

    const log = vi.fn();
    const removed = safeOverwriteAndUnlinkLegacyIdentity(legacyPath, log);

    expect(removed).toBe(false);
    expect(fs.lstatSync(legacyPath).isDirectory()).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      '[WARN] Legacy ~/.codelink/laptop_identity.json is not a regular file; skipping automatic cleanup.'
    );
  });

  it('handles 0o400 read-only permission error (EACCES) gracefully and logs [WARN]', () => {
    if (process.getuid?.() === 0) {
      return;
    }

    const legacyPath = path.join(tempDir, 'laptop_identity.json');
    fs.writeFileSync(legacyPath, '{"privateKeyPem":"legacy"}', { mode: 0o600 });
    fs.chmodSync(legacyPath, 0o400);

    try {
      const log = vi.fn();
      const removed = safeOverwriteAndUnlinkLegacyIdentity(legacyPath, log);

      expect(removed).toBe(false);
      expect(fs.existsSync(legacyPath)).toBe(true);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toContain(
        '[WARN] Could not remove legacy ~/.codelink/laptop_identity.json'
      );
    } finally {
      if (fs.existsSync(legacyPath)) {
        fs.chmodSync(legacyPath, 0o600);
      }
    }
  });

  it('works cleanly when optional log callback is omitted', () => {
    const legacyPath = path.join(tempDir, 'laptop_identity.json');
    fs.writeFileSync(legacyPath, 'secret', { mode: 0o600 });

    expect(safeOverwriteAndUnlinkLegacyIdentity(legacyPath)).toBe(true);
    expect(fs.existsSync(legacyPath)).toBe(false);
    expect(safeOverwriteAndUnlinkLegacyIdentity(legacyPath)).toBe(false);
  });
});

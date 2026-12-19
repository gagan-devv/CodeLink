import * as fs from 'fs';

export function safeOverwriteAndUnlinkLegacyIdentity(
  legacyPath: string,
  log?: (line: string) => void
): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(legacyPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return false;
    }
    log?.(
      `[WARN] Failed to inspect legacy ~/.codelink/laptop_identity.json (${code ?? 'error'}): ${(err as Error).message}`
    );
    return false;
  }

  if (!stat.isFile()) {
    log?.(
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
      log?.(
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
    log?.(
      '[INFO] Overwrote and removed legacy plaintext ~/.codelink/laptop_identity.json (canonical keypair is stored in VS Code SecretStorage).'
    );
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return false;
    }
    log?.(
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

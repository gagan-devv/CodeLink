import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface IsolatedTempEnv {
  rootDir: string;
  tempHome: string;
  xdgRuntimeDir: string;
  cleanup: () => void;
}

export function createIsolatedTempEnv(
  prefix: string,
  options?: { separateRuntimeDir?: boolean }
): IsolatedTempEnv {
  const origHome = process.env.HOME;
  const origXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  let tempHome: string;
  let xdgRuntimeDir: string;

  if (options?.separateRuntimeDir) {
    tempHome = path.join(rootDir, 'home');
    xdgRuntimeDir = path.join(rootDir, 'xdg-runtime');
    fs.mkdirSync(tempHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(xdgRuntimeDir, { recursive: true, mode: 0o700 });
  } else {
    tempHome = rootDir;
    xdgRuntimeDir = rootDir;
  }

  process.env.HOME = tempHome;
  process.env.XDG_RUNTIME_DIR = xdgRuntimeDir;

  const cleanup = (): void => {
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

    if (fs.existsSync(rootDir)) {
      try {
        fs.rmSync(rootDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors on temp dir
      }
    }
  };

  return {
    rootDir,
    tempHome,
    xdgRuntimeDir,
    cleanup,
  };
}

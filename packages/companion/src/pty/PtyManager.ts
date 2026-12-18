import * as pty from 'node-pty';
import { execSync } from 'child_process';

export interface PtySpawnOptions {
  cols?: number;
  rows?: number;
  cwd?: string;
  env?: Record<string, string>;
  shell?: string;
}

export class PtySession {
  public cols: number;
  public rows: number;
  private ptyProcess: pty.IPty;
  private isAlive = true;

  constructor(
    public readonly id: string,
    options: PtySpawnOptions = {}
  ) {
    this.cols = options.cols || 80;
    this.rows = options.rows || 24;

    const shell = options.shell || process.env.SHELL || '/bin/bash';
    const cwd = options.cwd || process.env.HOME || process.cwd();
    const env = {
      ...process.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      ...options.env,
    };

    this.ptyProcess = pty.spawn(shell, [], {
      name: 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd,
      env: env as { [key: string]: string },
    });
  }

  public get pid(): number {
    return this.ptyProcess.pid;
  }

  public write(data: string): void {
    if (this.isAlive) {
      this.ptyProcess.write(data);
    }
  }

  public resize(cols: number, rows: number): void {
    if (this.isAlive && cols > 0 && rows > 0) {
      this.cols = cols;
      this.rows = rows;
      try {
        this.ptyProcess.resize(cols, rows);
      } catch (err) {
        console.warn(`[PtySession:${this.id}] Resize error:`, err);
      }
    }
  }

  public onData(listener: (data: string) => void): { dispose: () => void } {
    return this.ptyProcess.onData(listener);
  }

  public onExit(listener: (exitCode: number, signal?: number) => void): { dispose: () => void } {
    return this.ptyProcess.onExit((e) => {
      this.isAlive = false;
      listener(e.exitCode, e.signal);
    });
  }

  /**
   * Kills the PTY shell and its entire descendant process tree.
   * Uses process group signaling and tree discovery to leave no orphan processes.
   */
  public async kill(): Promise<void> {
    if (!this.isAlive) {
      return;
    }
    this.isAlive = false;
    const pid = this.ptyProcess.pid;
    if (pid <= 1) {
      return;
    }

    const trackedPids = new Set<number>();
    const trackedPgids = new Set<number>();

    const collectTree = (roots: number[]) => {
      const { ourPgid, descendants, pgids } = this.getDescendantTree(roots);
      for (const dpid of descendants) {
        if (dpid > 1 && dpid !== process.pid) {
          trackedPids.add(dpid);
        }
      }
      for (const pgid of pgids) {
        if (pgid > 1 && pgid !== pid && pgid !== ourPgid && pgid !== process.pid) {
          trackedPgids.add(pgid);
        }
      }
    };

    // Collect all descendant PIDs and background process groups before killing
    collectTree([pid]);

    // 1. Gracefully terminate descendants first while the shell is still alive to reap them
    for (const pgid of trackedPgids) {
      this.safeKill(-pgid, 'SIGTERM');
    }
    for (const cpid of trackedPids) {
      this.safeKill(cpid, 'SIGTERM');
    }

    if (trackedPids.size > 0) {
      await this.waitForExit(Array.from(trackedPids), 50, true);
    }

    // 2. Send SIGHUP to the PTY process group / shell
    if (!this.safeKill(-pid, 'SIGHUP')) {
      this.safeKill(pid, 'SIGHUP');
    }

    await this.waitForExit([pid, ...trackedPids], 100, false);

    // 3. Re-scan any remaining descendants and send SIGKILL to process groups and processes
    collectTree([pid, ...trackedPids]);

    for (const pgid of trackedPgids) {
      this.safeKill(-pgid, 'SIGKILL');
    }
    if (!this.safeKill(-pid, 'SIGKILL')) {
      this.safeKill(pid, 'SIGKILL');
    }
    for (const cpid of trackedPids) {
      this.safeKill(cpid, 'SIGKILL');
    }

    try {
      this.ptyProcess.kill();
    } catch {
      // ignore
    }

    await this.waitForExit([pid, ...trackedPids], 50, false);
  }

  private safeKill(targetPid: number, signal: NodeJS.Signals): boolean {
    try {
      process.kill(targetPid, signal);
      return true;
    } catch {
      return false;
    }
  }

  private async waitForExit(
    pids: number[],
    timeoutMs: number,
    waitForReap: boolean
  ): Promise<void> {
    if (pids.length === 0) {
      return;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.anyPidAlive(pids, waitForReap)) {
        return;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  private anyPidAlive(pids: number[], includeZombies: boolean): boolean {
    try {
      const output = execSync(`ps -o pid=,stat= -p ${pids.join(',')} 2>/dev/null || true`, {
        encoding: 'utf8',
      }).trim();
      if (!output) {
        return false;
      }
      for (const line of output.split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 2) {
          continue;
        }
        const stat = parts[1];
        if (includeZombies || !stat.startsWith('Z')) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  private getDescendantTree(rootPids: number[]): {
    ourPgid: number | null;
    descendants: number[];
    pgids: number[];
  } {
    const descendants = new Set<number>();
    const pgids = new Set<number>();
    let ourPgid: number | null = null;

    try {
      const output = execSync('ps -eo pid=,ppid=,pgid=', { encoding: 'utf8' }).trim();
      const childrenByParent = new Map<number, number[]>();
      const pgidByPid = new Map<number, number>();

      for (const line of output.split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 3) {
          continue;
        }
        const p = parseInt(parts[0], 10);
        const pp = parseInt(parts[1], 10);
        const pg = parseInt(parts[2], 10);
        if (isNaN(p) || isNaN(pp) || isNaN(pg)) {
          continue;
        }
        pgidByPid.set(p, pg);
        if (p === process.pid) {
          ourPgid = pg;
        }
        let list = childrenByParent.get(pp);
        if (!list) {
          list = [];
          childrenByParent.set(pp, list);
        }
        list.push(p);
      }

      const queue = [...rootPids];
      const visited = new Set<number>(rootPids);
      while (queue.length > 0) {
        const current = queue.shift()!;
        const children = childrenByParent.get(current) || [];
        for (const child of children) {
          if (!visited.has(child)) {
            visited.add(child);
            descendants.add(child);
            const pg = pgidByPid.get(child);
            if (pg !== undefined) {
              pgids.add(pg);
            }
            queue.push(child);
          }
        }
      }
    } catch {
      for (const rootPid of rootPids) {
        for (const cpid of this.getDescendantPidsFallback(rootPid)) {
          descendants.add(cpid);
          pgids.add(cpid);
        }
      }
    }

    return {
      ourPgid,
      descendants: Array.from(descendants),
      pgids: Array.from(pgids),
    };
  }

  private getDescendantPidsFallback(rootPid: number): number[] {
    const pids: number[] = [];
    try {
      const output = execSync(`pgrep -P ${rootPid} || true`, { encoding: 'utf8' }).trim();
      if (output) {
        const lines = output
          .split(/\s+/)
          .map((s) => parseInt(s.trim(), 10))
          .filter((n) => !isNaN(n));
        for (const childPid of lines) {
          pids.push(childPid);
          pids.push(...this.getDescendantPidsFallback(childPid));
        }
      }
    } catch {
      // ignore
    }
    return pids;
  }
}

export class PtyManager {
  private sessions = new Map<string, PtySession>();

  public spawnSession(id: string, options?: PtySpawnOptions): PtySession {
    if (this.sessions.has(id)) {
      throw new Error(`Session with id ${id} already exists`);
    }
    const session = new PtySession(id, options);
    this.sessions.set(id, session);

    session.onExit(() => {
      this.sessions.delete(id);
    });

    return session;
  }

  public getSession(id: string): PtySession | undefined {
    return this.sessions.get(id);
  }

  public async killSession(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session) {
      await session.kill();
      this.sessions.delete(id);
    }
  }

  public async killAll(): Promise<void> {
    const promises = Array.from(this.sessions.values()).map((s) => s.kill());
    await Promise.all(promises);
    this.sessions.clear();
  }
}

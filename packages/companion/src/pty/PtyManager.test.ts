import { describe, it, expect } from 'vitest';
import { PtyManager } from './PtyManager';
import { execSync } from 'child_process';

describe('PtyManager', () => {
  it('spawns the user login shell and receives output', async () => {
    const pty = new PtyManager();
    const session = pty.spawnSession('test-sess-1', {
      cols: 80,
      rows: 24,
    });

    expect(session.id).toBe('test-sess-1');
    expect(session.pid).toBeGreaterThan(0);

    const outputPromise = new Promise<string>((resolve) => {
      let accumulated = '';
      session.onData((data) => {
        accumulated += data;
        if (accumulated.includes('PTY_ECHO_TEST')) {
          resolve(accumulated);
        }
      });
    });

    session.write('echo PTY_ECHO_TEST\n');
    const output = await outputPromise;
    expect(output).toContain('PTY_ECHO_TEST');

    await session.kill();
  });

  it('resizes the PTY terminal window without throwing', async () => {
    const pty = new PtyManager();
    const session = pty.spawnSession('test-sess-resize', {
      cols: 80,
      rows: 24,
    });

    expect(() => {
      session.resize(100, 30);
    }).not.toThrow();

    expect(session.cols).toBe(100);
    expect(session.rows).toBe(30);

    await session.kill();
  });

  it('cleans up process tree on session kill (no orphaned background processes)', async () => {
    const pty = new PtyManager();
    const session = pty.spawnSession('test-sess-orphan', {
      cols: 80,
      rows: 24,
    });

    // Wait for interactive shell initialization (rc/completion scripts) before spawning jobs
    const readyPromise = new Promise<void>((resolve) => {
      let accumulated = '';
      const sub = session.onData((data) => {
        accumulated += data;
        if (accumulated.includes('__PTY_READY__')) {
          sub.dispose();
          resolve();
        }
      });
    });
    session.write("printf '__PTY_%s__\\n' READY\n");
    await readyPromise;

    // Launch a background sleep
    session.write('sleep 60 &\n');

    // Poll specifically for the spawned sleep child of the session shell
    let childPidRaw = '';
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      childPidRaw = execSync(`pgrep -P ${session.pid} -x sleep || true`, {
        encoding: 'utf8',
      }).trim();
      if (childPidRaw) break;
    }

    expect(childPidRaw).not.toBe('');
    const childPid = childPidRaw.split(/\s+/)[0];

    // Verify child is actively running before session kill
    const statBefore = execSync(`ps -o stat= -p ${childPid} 2>/dev/null || true`, {
      encoding: 'utf8',
    }).trim();
    expect(statBefore).not.toBe('');
    expect(statBefore.startsWith('Z')).toBe(false);

    // Terminate session
    await session.kill();

    // Verify child process was terminated and is no longer running (gone or defunct awaiting init reap)
    await new Promise((r) => setTimeout(r, 200));
    const statAfter = execSync(`ps -o stat= -p ${childPid} 2>/dev/null || true`, {
      encoding: 'utf8',
    }).trim();
    const isRunningAfter = statAfter !== '' && !statAfter.startsWith('Z');
    expect(isRunningAfter).toBe(false);

    const remainingSleep = execSync(`pgrep -P ${session.pid} -x sleep || true`, {
      encoding: 'utf8',
    }).trim();
    expect(remainingSleep).toBe('');
  });
});

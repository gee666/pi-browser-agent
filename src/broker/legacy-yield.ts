import { open, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import WebSocket from 'ws';

import { ensureStateDir } from '../util/paths.ts';
import type { BrokerLogger } from './server.ts';

/**
 * Make a broker that predates the cooperative `takeover` frame (< 0.0.29)
 * give up the Chrome bridge WITHOUT killing or suspending its pi session.
 *
 * Old code cannot be asked politely, and suspending it (SIGTSTP) is not an
 * option: pi stops its whole process group on SIGTSTP, which hands the
 * terminal back to the shell and leaves that session stuck in the background.
 *
 * Instead we open Node's built-in inspector in the target (SIGUSR1, standard
 * Node behaviour), close ONLY its listening socket on the broker port, bind
 * the port ourselves, then destroy its remaining broker connections (Chrome
 * bridge and proxies) so they reconnect to us. The target keeps running; its
 * own recovery loop finds the port taken and turns into a proxy. The inspector
 * is closed again afterwards. Node prints "Debugger listening/attached/ending"
 * in the target's terminal; that is the only visible side effect.
 */
export interface LegacyYieldOptions {
  pid: number;
  port: number;
  /** Bind the port in this process; resolves true once bound. */
  bind: () => Promise<boolean>;
  /** Runs after we are bound, before the target's connections are dropped. */
  beforeDrop?: () => void | Promise<void>;
  logger?: BrokerLogger;
  inspectorPort?: number;
  timeoutMs?: number;
}

export type LegacyYield = (options: LegacyYieldOptions) => Promise<boolean>;

const LOCK_STALE_MS = 30_000;

async function acquireLock(pid: number): Promise<() => Promise<void>> {
  const path = join(await ensureStateDir('locks'), `legacy-takeover-${pid}.lock`);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(path, 'wx');
      await handle.writeFile(String(process.pid));
      await handle.close();
      return async () => { await rm(path, { force: true }); };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const info = await stat(path).catch(() => null);
      if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        await rm(path, { force: true });
        continue;
      }
      throw new Error(`Another pi session is already taking over the bridge from pid ${pid}`);
    }
  }
  throw new Error(`Could not lock the takeover of pid ${pid}`);
}

class InspectorSession {
  private nextId = 0;
  private pending = new Map<number, (frame: any) => void>();
  private readonly socket: WebSocket;

  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on('message', (data) => {
      let frame: any;
      try { frame = JSON.parse(String(data)); } catch { return; }
      const resolve = this.pending.get(frame.id);
      if (resolve) {
        this.pending.delete(frame.id);
        resolve(frame);
      }
    });
  }

  static async connect(url: string, timeoutMs: number): Promise<InspectorSession> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Inspector connection timed out')), timeoutMs);
      socket.once('open', () => { clearTimeout(timer); resolve(); });
      socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
    return new InspectorSession(socket);
  }

  async evaluate(expression: string, timeoutMs = 3_000): Promise<unknown> {
    const id = ++this.nextId;
    const frame = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Inspector evaluation timed out')); }, timeoutMs);
      this.pending.set(id, (value) => { clearTimeout(timer); resolve(value); });
      this.socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    });
    if (frame.error) throw new Error(frame.error.message || 'Inspector evaluation failed');
    if (frame.result?.exceptionDetails) throw new Error(frame.result.exceptionDetails.text || 'Inspector evaluation threw');
    return frame.result?.result?.value;
  }

  /** inspector.close() in the target blocks until every session detaches, so
   *  schedule it there and detach right away instead of awaiting it. */
  closeTargetInspector(): void {
    try {
      this.socket.send(JSON.stringify({
        id: ++this.nextId,
        method: 'Runtime.evaluate',
        params: { expression: "setTimeout(() => { try { process.getBuiltinModule('node:inspector').close(); } catch {} }, 50), 1" },
      }));
    } catch { /* ignore */ }
    setTimeout(() => { try { this.socket.close(); } catch { /* ignore */ } }, 20);
  }
}

async function listTargets(inspectorPort: number): Promise<Array<{ webSocketDebuggerUrl?: string }>> {
  const response = await fetch(`http://127.0.0.1:${inspectorPort}/json/list`);
  return await response.json() as Array<{ webSocketDebuggerUrl?: string }>;
}

export const yieldLegacyPrimary: LegacyYield = async ({
  pid,
  port,
  bind,
  beforeDrop,
  logger,
  inspectorPort = 9229,
  timeoutMs = 3_000,
}) => {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) throw new Error('Invalid broker owner pid');
  if (!Number.isInteger(port) || port <= 0) throw new Error('Invalid broker port');
  const release = await acquireLock(pid);
  let session: InspectorSession | null = null;
  try {
    process.kill(pid, 'SIGUSR1');
    const deadline = Date.now() + timeoutMs;
    let targets: Array<{ webSocketDebuggerUrl?: string }> = [];
    while (Date.now() < deadline) {
      try {
        targets = await listTargets(inspectorPort);
        if (targets.length) break;
      } catch { /* inspector not up yet */ }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    for (const target of targets) {
      if (!target.webSocketDebuggerUrl) continue;
      const candidate = await InspectorSession.connect(target.webSocketDebuggerUrl, timeoutMs).catch(() => null);
      if (!candidate) continue;
      // The inspector port is shared: make sure this really is the broker owner.
      if (await candidate.evaluate('process.pid').catch(() => null) === pid) {
        session = candidate;
        break;
      }
      candidate.closeTargetInspector();
    }
    if (!session) throw new Error(`Could not open the inspector of pid ${pid} (inspector port ${inspectorPort} busy or disabled)`);

    const closed = await session.evaluate(`(() => { let n = 0; for (const h of process._getActiveHandles()) { try { const a = typeof h.address === 'function' ? h.address() : null; if (h.listening && a && a.port === ${port}) { h.close(); n += 1; } } catch {} } return n; })()`);
    logger?.info?.('[pi-browser-agent] closed legacy broker listener', { pid, closed });
    const bound = await bind();
    if (bound) {
      await beforeDrop?.();
      const dropped = await session.evaluate(`(() => { let n = 0; for (const h of process._getActiveHandles()) { if (h && h.localPort === ${port} && typeof h.destroy === 'function') { try { h.destroy(); n += 1; } catch {} } } return n; })()`);
      logger?.info?.('[pi-browser-agent] dropped legacy broker connections', { pid, dropped });
    }
    return bound;
  } finally {
    session?.closeTargetInspector();
    await release().catch(() => {});
  }
};

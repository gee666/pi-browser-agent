// Child process standing in for an old pi session that hosts the bridge.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

import { BrowserAgentBroker } from '../../src/broker/server.ts';
import { TaskStore } from '../../src/broker/task-store.ts';

const port = Number(process.argv[2]);
const root = await mkdtemp(join(tmpdir(), 'legacy-host-'));
const broker = new BrowserAgentBroker({
  host: '127.0.0.1', port, portRange: 1, fallbackToEphemeral: false,
  logger: { info() {}, warn() {}, error() {} },
  taskStore: new TaskStore({ dir: join(root, 'tasks') }),
});
await broker.start();
const bridge = new WebSocket(`ws://127.0.0.1:${port}`);
bridge.on('open', () => bridge.send(JSON.stringify({ v: 1, kind: 'hello', extensionId: 'ext', version: '1', capabilities: [] })));
bridge.on('message', () => process.stdout.write('ready\n'));
bridge.on('close', () => process.stdout.write('bridge closed\n'));
setInterval(() => {}, 1_000);

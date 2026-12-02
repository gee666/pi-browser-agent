import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import WebSocket, { type RawData } from 'ws';

import { BrowserAgentBroker } from '../src/broker/server.ts';
import { RemoteBrowserAgentBroker } from '../src/broker/remote.ts';
import { TaskStore } from '../src/broker/task-store.ts';
import { compareVersions } from '../src/broker/version.ts';

const quiet = { info() {}, warn() {}, error() {} };

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('no port'));
      server.close(() => resolve(address.port));
    });
  });
}

async function store(): Promise<TaskStore> {
  return new TaskStore({ dir: join(await mkdtemp(join(tmpdir(), 'takeover-')), 'tasks') });
}

async function primary(port: number, version = '0.0.29'): Promise<BrowserAgentBroker> {
  const broker = new BrowserAgentBroker({ host: '127.0.0.1', port, portRange: 1, fallbackToEphemeral: false, logger: quiet, taskStore: await store(), version });
  await broker.start();
  return broker;
}

async function remote(port: number, version = '0.0.29', extra: { autoTakeover?: boolean } = {}): Promise<RemoteBrowserAgentBroker> {
  const broker = new RemoteBrowserAgentBroker({ host: '127.0.0.1', port, logger: quiet, taskStore: await store(), version, autoTakeover: extra.autoTakeover ?? false });
  await broker.start();
  return broker;
}

/** A fake Chrome extension: answers every request, reconnects when dropped. */
function fakeChrome(port: number, label: string) {
  const state = { connected: false, connections: 0, stopped: false, socket: null as WebSocket | null };
  const connect = () => {
    if (state.stopped) return;
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    state.socket = socket;
    socket.on('open', () => socket.send(JSON.stringify({ v: 1, kind: 'hello', extensionId: label, version: '1', capabilities: ['x'] })));
    socket.on('message', (data: RawData) => {
      const frame = JSON.parse(String(data));
      if (frame.kind === 'welcome') { state.connected = true; state.connections += 1; }
      if (frame.kind === 'request') socket.send(JSON.stringify({ v: 1, kind: 'response', id: frame.id, ok: true, data: { servedBy: label } }));
    });
    socket.on('close', () => { state.connected = false; setTimeout(connect, 50); });
    socket.on('error', () => {});
  };
  connect();
  return { state, stop: () => { state.stopped = true; state.socket?.close(); } };
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('versions compare numerically and missing versions count as oldest', () => {
  assert.equal(compareVersions('0.0.29', '0.0.28'), 1);
  assert.equal(compareVersions('0.0.10', '0.0.9'), 1);
  assert.equal(compareVersions('0.0.29', undefined), 1);
  assert.equal(compareVersions('0.0.29', '0.0.29'), 0);
});

test('cooperative takeover: the taker hosts, Chrome and other proxies follow it', { timeout: 20_000 }, async () => {
  const port = await freePort();
  const host = await primary(port);
  const chrome = fakeChrome(port, 'chrome');
  await waitFor(() => host.probeConnectivity().bridgeConnected);
  const bystander = await remote(port);
  const taker = await remote(port);

  const result = await taker.takeover({ reason: 'command' });
  assert.equal(result.mode, 'cooperative');
  assert.equal(taker.probeConnectivity().role, 'promoted');
  assert.equal(taker.probeConnectivity().hostedByCommand, true);
  assert.equal(host.probeConnectivity().brokerListening, false);

  // Chrome reconnects to the new host and requests flow through it.
  await waitFor(() => chrome.state.connections >= 2 && taker.probeConnectivity().bridgeConnected);
  const viaTaker = await taker.request('x', {}, { timeoutMs: 2_000 });
  assert.deepEqual(viaTaker.data, { servedBy: 'chrome' });
  // The old host's own recovery cannot steal the port back.
  await host.ensureReady({ waitForBridgeMs: 0 });
  assert.equal(host.probeConnectivity().brokerListening, false);
  // A bystander proxy heals onto the new host.
  await bystander.ensureReady({ waitForBridgeMs: 3_000 });
  const viaBystander = await bystander.request('x', {}, { timeoutMs: 2_000 });
  assert.deepEqual(viaBystander.data, { servedBy: 'chrome' });

  chrome.stop();
  await bystander.stop();
  await taker.stop();
  await host.stop();
});

test('a promoted host that is taken over goes back to proxying', { timeout: 20_000 }, async () => {
  const port = await freePort();
  const host = await primary(port);
  const chrome = fakeChrome(port, 'chrome');
  await waitFor(() => host.probeConnectivity().bridgeConnected);
  const first = await remote(port);
  const second = await remote(port);

  assert.equal((await first.takeover()).mode, 'cooperative');
  await waitFor(() => first.probeConnectivity().bridgeConnected);
  assert.equal((await second.takeover()).mode, 'cooperative');
  await waitFor(() => second.probeConnectivity().bridgeConnected);
  await waitFor(() => first.probeConnectivity().role === 'proxy' && first.probeConnectivity().bridgeConnected);
  const response = await first.request('x', {}, { timeoutMs: 2_000 });
  assert.deepEqual(response.data, { servedBy: 'chrome' });

  chrome.stop();
  await first.stop();
  await second.stop();
  await host.stop();
});

test('newest code wins: a newer proxy takes the bridge over automatically', { timeout: 20_000 }, async () => {
  const port = await freePort();
  const host = await primary(port, '0.0.28');
  const chrome = fakeChrome(port, 'chrome');
  await waitFor(() => host.probeConnectivity().bridgeConnected);
  const older = await remote(port, '0.0.27', { autoTakeover: true });
  const same = await remote(port, '0.0.28', { autoTakeover: true });
  const newer = await remote(port, '0.0.29', { autoTakeover: true });

  await waitFor(() => newer.probeConnectivity().role === 'promoted' && newer.probeConnectivity().bridgeConnected, 8_000);
  assert.equal(newer.probeConnectivity().hostedByCommand, undefined);
  for (const proxy of [older, same]) {
    await proxy.ensureReady({ waitForBridgeMs: 3_000 });
    assert.equal(proxy.probeConnectivity().role, 'proxy');
  }

  chrome.stop();
  for (const broker of [older, same, newer]) await broker.stop();
  await host.stop();
});

test('a host chosen with /browser:takeover is not taken over automatically', { timeout: 20_000 }, async () => {
  const port = await freePort();
  const host = await primary(port, '0.0.28');
  host.markHostedByCommand();
  const newer = await remote(port, '0.0.29', { autoTakeover: true });
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(newer.probeConnectivity().role, 'proxy');
  assert.equal(host.probeConnectivity().brokerListening, true);
  await newer.stop();
  await host.stop();
});

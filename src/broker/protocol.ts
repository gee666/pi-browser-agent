import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

export const PROTOCOL_VERSION = 1;

const ErrorFrameSchema = Type.Object({
  code: Type.String(),
  message: Type.String(),
  details: Type.Optional(Type.Unknown()),
});

export const HelloFrameSchema = Type.Object({
  v: Type.Literal(PROTOCOL_VERSION),
  kind: Type.Literal('hello'),
  extensionId: Type.String(),
  version: Type.String(),
  capabilities: Type.Array(Type.String()),
});

export const WelcomeFrameSchema = Type.Object({
  v: Type.Literal(PROTOCOL_VERSION),
  kind: Type.Literal('welcome'),
  brokerVersion: Type.String(),
  serverTime: Type.Number(),
});

export const ProbeFrameSchema = Type.Object({
  v: Type.Literal(PROTOCOL_VERSION),
  kind: Type.Literal('probe'),
  id: Type.Optional(Type.String()),
});

/** Peer -> primary: "hand the Chrome bridge over to me". `takeover_done` tells
 *  the yielding primary the taker has bound the port, so it may now close its
 *  connections (Chrome and other proxies then reconnect to the taker). */
export const TakeoverFrameSchema = Type.Object({
  v: Type.Literal(PROTOCOL_VERSION),
  kind: Type.Union([Type.Literal('takeover'), Type.Literal('takeover_done')]),
  id: Type.String(),
  pid: Type.Optional(Type.Number()),
  version: Type.Optional(Type.String()),
  reason: Type.Optional(Type.String()),
});

export const RequestFrameSchema = Type.Object({
  v: Type.Literal(PROTOCOL_VERSION),
  kind: Type.Literal('request'),
  id: Type.String(),
  type: Type.String(),
  params: Type.Optional(Type.Unknown()),
  /** Peer-broker proxies forward their caller's deadline so the primary does
   *  not cut long requests (browser_run_js, tasks) off at its 10 s default. */
  timeoutMs: Type.Optional(Type.Number()),
});

export const ResponseFrameSchema = Type.Object({
  v: Type.Literal(PROTOCOL_VERSION),
  kind: Type.Literal('response'),
  id: Type.String(),
  ok: Type.Boolean(),
  data: Type.Optional(Type.Unknown()),
  error: Type.Optional(ErrorFrameSchema),
});

/** Unsolicited server -> peer push. Used by the primary broker to tell peer pi
 *  processes that the Chrome bridge came or went, so a secondary session does
 *  not have to poll (and does not silently show a stale "connected" state). */
export const NotifyFrameSchema = Type.Object({
  v: Type.Literal(PROTOCOL_VERSION),
  kind: Type.Literal('notify'),
  event: Type.String(),
  payload: Type.Optional(Type.Unknown()),
});

export const AnyIncomingFrameSchema = Type.Union([
  HelloFrameSchema,
  ProbeFrameSchema,
  TakeoverFrameSchema,
  RequestFrameSchema,
  ResponseFrameSchema,
  NotifyFrameSchema,
]);

export type HelloFrame = Static<typeof HelloFrameSchema>;
export type WelcomeFrame = Static<typeof WelcomeFrameSchema>;
export type ProbeFrame = Static<typeof ProbeFrameSchema>;
export type RequestFrame = Static<typeof RequestFrameSchema>;
export type TakeoverFrame = Static<typeof TakeoverFrameSchema>;
export type ResponseFrame = Static<typeof ResponseFrameSchema>;
export type NotifyFrame = Static<typeof NotifyFrameSchema>;
export type IncomingFrame = Static<typeof AnyIncomingFrameSchema>;

export interface ProbeResult {
  brokerReachable: boolean;
  brokerListening: boolean;
  bridgeConnected: boolean;
  bridgeVersion?: string;
  capabilities?: string[];
  startupError?: string;
  url?: string;
  bridgeSessionSerial?: number;
  supportsBrokerProxy?: boolean;
  /** Role of the broker object that produced this probe. Useful when telling a
   *  user/agent whether this pi process owns the Chrome bridge itself or
   *  proxies through another pi process. */
  role?: 'primary' | 'promoted' | 'proxy';
  /** PID of the process that owns the listener, when known. */
  ownerPid?: number;
  /** ISO timestamp of when the listener started accepting connections. */
  listeningSince?: string;
  /** True if a Chrome extension bridge has connected at least once to this
   *  listener. Distinguishes "Chrome never showed up" from "we lost it". */
  bridgeEverConnected?: boolean;
  /** ISO timestamp of the most recent successful bridge handshake. */
  lastBridgeConnectedAt?: string;
  /** ISO timestamp of the most recent bridge loss. */
  lastBridgeDisconnectedAt?: string;
  /** Why the bridge was last dropped (heartbeat timeout, socket close, ...). */
  lastBridgeDisconnectReason?: string;
  /** Package version of the broker code that owns the listener. Absent on
   *  brokers older than 0.0.29, which therefore always count as oldest. */
  brokerVersion?: string;
  /** Primary understands the cooperative `takeover` frame. */
  supportsTakeover?: boolean;
  /** Primary got the bridge via an explicit /browser:takeover. Automatic
   *  newer-version takeovers leave such a host alone. */
  hostedByCommand?: boolean;
}

export function parseIncomingFrame(raw: string): IncomingFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON frame: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!Value.Check(AnyIncomingFrameSchema, parsed)) {
    throw new Error('Invalid protocol frame');
  }

  if (parsed.kind === 'response') {
    if (parsed.ok && parsed.error) {
      throw new Error('Response frame cannot include error when ok=true');
    }
    if (!parsed.ok && !parsed.error) {
      throw new Error('Response frame must include error when ok=false');
    }
  }

  return parsed;
}

export function createWelcomeFrame(brokerVersion: string): WelcomeFrame {
  return {
    v: PROTOCOL_VERSION,
    kind: 'welcome',
    brokerVersion,
    serverTime: Date.now(),
  };
}

export function createResponseFrame(id: string, data: unknown): ResponseFrame {
  return {
    v: PROTOCOL_VERSION,
    kind: 'response',
    id,
    ok: true,
    data,
  };
}

export function createNotifyFrame(event: string, payload?: unknown): NotifyFrame {
  return {
    v: PROTOCOL_VERSION,
    kind: 'notify',
    event,
    payload,
  };
}

export function createErrorResponseFrame(id: string, code: string, message: string, details?: unknown): ResponseFrame {
  return {
    v: PROTOCOL_VERSION,
    kind: 'response',
    id,
    ok: false,
    error: { code, message, details },
  };
}

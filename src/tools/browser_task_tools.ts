import { randomUUID } from 'node:crypto';

import { Type } from 'typebox';

import type { BrowserAgentBroker } from '../broker/server.ts';
import type { ResponseFrame } from '../broker/protocol.ts';
import { formatBridgeFailure } from '../broker/diagnostics.ts';
import { assertValidTaskId, TaskCorruptionError, type TaskStoreEntry } from '../broker/task-store.ts';
import { ABORT_ERROR_CODE, isAbortError } from '../broker/abort.ts';
import { NATIVE_EVENTS_NOTE, useNativeEventsSchema } from './native-events.ts';
import { assertExplicitTabTarget, tabIdSchema, type TabTargetError } from './tab-target.ts';

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  details: Record<string, unknown>;
}

const TERMINAL_TASK_STATUSES = new Set(['done', 'error', 'stopped', 'rejected', 'paused']);

function terminalStatusOf(data: any): string | null {
  if (typeof data?.status === 'string' && TERMINAL_TASK_STATUSES.has(data.status)) {
    return data.status;
  }
  if (data?.cancelled === true) {
    return 'stopped';
  }
  return null;
}

function runtimeErrorFromData(data: any, status: string): { code: string; message: string; details?: unknown } | null {
  if (status !== 'error') {
    return null;
  }

  if (data?.error && typeof data.error.code === 'string' && typeof data.error.message === 'string') {
    return data.error;
  }

  return {
    code: 'E_RUNTIME',
    message: typeof data?.message === 'string' && data.message ? data.message : 'Browser task failed',
    details: data,
  };
}

function errorInfoFromUnknown(error: unknown): { code: string; message: string; details?: unknown } {
  if (error && typeof error === 'object') {
    const maybe = error as { code?: unknown; message?: unknown; details?: unknown };
    if (typeof maybe.code === 'string' && typeof maybe.message === 'string') {
      return { code: maybe.code, message: maybe.message, details: maybe.details };
    }
  }

  const message = error instanceof Error ? error.message : String(error);
  return {
    code: message === 'E_BRIDGE_DISCONNECTED' ? 'E_BRIDGE_DISCONNECTED' : 'E_INTERNAL',
    message,
  };
}

function textResult(text: string, details: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: 'text', text }],
    details,
  };
}

function statusText(status: string): string {
  switch (status) {
    case 'done':
      return 'completed';
    case 'paused':
      return 'paused for manual input';
    case 'stopped':
      return 'stopped';
    case 'error':
      return 'failed';
    case 'running':
      return 'running';
    case 'rejected':
      return 'rejected';
    default:
      return status;
  }
}

async function appendSafe(broker: BrowserAgentBroker, taskId: string, entry: TaskStoreEntry): Promise<void> {
  try {
    await broker.taskStore.append(taskId, entry);
  } catch {
    // Never let history persistence break parent tool execution.
  }
}

async function safeReadHistory(broker: BrowserAgentBroker, taskId: string): Promise<TaskStoreEntry[]> {
  try {
    return await broker.taskStore.read(taskId);
  } catch {
    return [];
  }
}

async function readHistoryStrict(
  broker: BrowserAgentBroker,
  taskId: string,
): Promise<{ ok: true; history: TaskStoreEntry[] } | { ok: false; corrupted: boolean; error: { code: string; message: string } }> {
  try {
    return { ok: true, history: await broker.taskStore.read(taskId) };
  } catch (error) {
    if (error instanceof TaskCorruptionError) {
      return {
        ok: false,
        corrupted: true,
        error: { code: 'E_HISTORY_CORRUPTED', message: error.message },
      };
    }
    // Any other error (e.g. ENOENT) means there's no readable history.
    return {
      ok: false,
      corrupted: false,
      error: { code: 'E_NOT_FOUND', message: `Task ${taskId} was not found` },
    };
  }
}

function summarizeHistory(taskId: string, history: TaskStoreEntry[]) {
  const first = history[0] ?? {};
  const last = history[history.length - 1] ?? {};
  return {
    taskId,
    status: typeof last.status === 'string' ? last.status : typeof first.status === 'string' ? first.status : 'unknown',
    startedAt: typeof first.startedAt === 'number' ? first.startedAt : undefined,
    endedAt: typeof last.endedAt === 'number' ? last.endedAt : undefined,
    task: typeof first.task === 'string' ? first.task : undefined,
    result: last.result,
    error: last.error,
    events: history.length,
  };
}

async function finishRecordedTask(
  broker: BrowserAgentBroker,
  taskId: string,
  status: string,
  extras: Record<string, unknown>,
): Promise<TaskStoreEntry[]> {
  await appendSafe(broker, taskId, {
    kind: 'task_finished',
    taskId,
    status,
    endedAt: Date.now(),
    ...extras,
  });
  return await safeReadHistory(broker, taskId);
}


function formatHistorySummaryText(historySummary: any): string | null {
  if (!historySummary || typeof historySummary !== 'object') {
    return null;
  }
  if (typeof historySummary.text === 'string' && historySummary.text.trim()) {
    return historySummary.text.trim();
  }
  const recentSteps = Array.isArray(historySummary.recentSteps) ? historySummary.recentSteps : [];
  if (recentSteps.length === 0) {
    return null;
  }
  return recentSteps
    .map((step: any, index: number) => {
      const parts = [];
      const num = typeof step?.stepNumber === 'number' ? step.stepNumber + 1 : index + 1;
      if (typeof step?.evaluation === 'string' && step.evaluation) parts.push(`evaluation: ${step.evaluation}`);
      if (typeof step?.nextGoal === 'string' && step.nextGoal) parts.push(`next: ${step.nextGoal}`);
      if (typeof step?.actionResult === 'string' && step.actionResult) parts.push(`result: ${step.actionResult}`);
      return `${num}. ${parts.join(' | ') || 'step recorded'}`;
    })
    .join('\n');
}

function formatResponseText(taskId: string, status: string, message?: string, historySummary?: any, success = false): string {
  const lines = [
    `Browser task ${taskId}`,
    `Status: ${statusText(status)}`,
    `Success: ${success ? 'yes' : 'no'}`,
    message ? `Message: ${message}` : null,
  ].filter(Boolean) as string[];

  const historyText = formatHistorySummaryText(historySummary);
  if (historyText) {
    lines.push('History summary:');
    lines.push(historyText);
  }

  return lines.join('\n');
}

export function createBrowserRunTaskTool(broker: BrowserAgentBroker) {
  return {
    name: 'browser_run_task',
    label: 'browser_run_task',
    description: 'Run a browser task end-to-end. The task may be described in natural English. Requires an explicit tab_id; the active tab is never used implicitly. ' + NATIVE_EVENTS_NOTE,
    promptSnippet: 'Run a browser task in the tab given by tab_id (use_native_events=true only rarely, for OS-level input).',
    parameters: Type.Object({
      task: Type.String({ minLength: 1 }),
      tab_id: tabIdSchema(),
      debugMode: Type.Optional(Type.Boolean()),
      timeoutMs: Type.Optional(Type.Number({ minimum: 1 })),
      use_native_events: useNativeEventsSchema(),
    }),
    async execute(
      _toolCallId: string,
      params: { task: string; tab_id: number; debugMode?: boolean; timeoutMs?: number; use_native_events?: boolean },
      signal?: AbortSignal,
    ): Promise<ToolResult> {
      // Lazily (re)acquire the broker so a killed primary is replaced on demand,
      // and wait out the extension's reconnect window before deciding we are down.
      try {
        assertExplicitTabTarget('browser_run_task', params);
      } catch (error) {
        const { code, message } = error as TabTargetError;
        return textResult(`browser_run_task failed: ${message}`, {
          ok: false,
          success: false,
          status: 'error',
          error: { code, message },
        });
      }
      await broker.ensureReady?.({ signal });
      if (signal?.aborted) {
        return textResult('browser_run_task cancelled before the task was started.', {
          ok: false,
          success: false,
          cancelled: true,
          status: 'cancelled',
          error: { code: ABORT_ERROR_CODE, message: 'Request cancelled' },
        });
      }
      const probe = broker.probeConnectivity();

      // Fail fast with actionable diagnostics rather than recording a task that
      // can never run and timing out five minutes later.
      if (!probe.brokerListening || !probe.bridgeConnected) {
        const { text, diagnostics } = formatBridgeFailure(probe, 'browser_run_task');
        return textResult(text, {
          ok: false,
          success: false,
          status: 'error',
          error: { code: 'E_BRIDGE_DISCONNECTED', message: text, details: { probe, diagnostics } },
          probe,
        });
      }

      const taskId = randomUUID();
      const startedAt = Date.now();
      const request = {
        taskId,
        task: params.task,
        debugMode: params.debugMode ?? false,
        tab_id: params.tab_id,
        ...(params.use_native_events ? { use_native_events: true } : {}),
      };

      await appendSafe(broker, taskId, {
        kind: 'task_started',
        taskId,
        task: params.task,
        status: 'running',
        startedAt,
        request: { ...request, timeoutMs: params.timeoutMs },
      });

      let response: ResponseFrame;
      try {
        response = await broker.request(
          'browser_run_task',
          request,
          { timeoutMs: params.timeoutMs ?? 5 * 60 * 1000, signal },
        );
      } catch (error) {
        const errorInfo = errorInfoFromUnknown(error);
        // Escape on a task used to hold pi for the full 5-minute budget. We now
        // stop waiting immediately; the browser-side run is still in flight, so
        // the recorded status says cancelled rather than failed and the task id
        // remains queryable via browser_get_task_history.
        const cancelled = isAbortError(error);
        const status = cancelled ? 'cancelled' : 'error';
        const history = await finishRecordedTask(broker, taskId, status, {
          error: errorInfo,
          bridge: { connected: broker.probeConnectivity().bridgeConnected },
        });
        return textResult(
          cancelled
            ? `Browser task ${taskId} cancelled: pi stopped waiting for it. The browser may still be running it; check browser_get_task_history for the outcome.`
            : formatResponseText(taskId, 'error', errorInfo.message),
          {
            ok: false,
            success: false,
            cancelled: cancelled || undefined,
            taskId,
            status,
            error: errorInfo,
            probe,
            history,
            summary: summarizeHistory(taskId, history),
            historySummary: null,
          },
        );
      }

      if (!response.ok) {
        const errorInfo = {
          code: response.error?.code || 'E_INTERNAL',
          message: response.error?.message || 'Browser task failed',
          details: response.error?.details,
        };
        const history = await finishRecordedTask(broker, taskId, errorInfo.code === 'E_BUSY' ? 'rejected' : 'error', {
          error: errorInfo,
        });
        return textResult(formatResponseText(taskId, errorInfo.code === 'E_BUSY' ? 'rejected' : 'error', errorInfo.message), {
          ok: false,
          success: false,
          taskId,
          status: errorInfo.code === 'E_BUSY' ? 'rejected' : 'error',
          error: errorInfo,
          response,
          probe,
          history,
          summary: summarizeHistory(taskId, history),
          historySummary: null,
        });
      }

      const resolvedStatus = terminalStatusOf(response.data);
      if (!resolvedStatus) {
        const errorInfo = {
          code: 'E_PROTOCOL',
          message: 'Bridge returned a success response for browser_run_task without a recognized terminal status',
          details: { data: response.data },
        };
        const history = await finishRecordedTask(broker, taskId, 'error', { error: errorInfo });
        return textResult(formatResponseText(taskId, 'error', errorInfo.message), {
          ok: false,
          success: false,
          taskId,
          status: 'error',
          error: errorInfo,
          response,
          probe,
          history,
          summary: summarizeHistory(taskId, history),
          historySummary: null,
        });
      }
      const status = resolvedStatus;
      const runtimeError = runtimeErrorFromData(response.data, status);
      const history = await finishRecordedTask(broker, taskId, status, runtimeError ? { error: runtimeError } : { result: response.data });
      const message = typeof (response.data as any)?.message === 'string' ? (response.data as any).message : undefined;

      const historySummary = (response.data as any)?.historySummary;

      // A completed run can report a blocked goal, e.g. a rejected form value.
      const data = response.data;
      const blocked = typeof data === 'object' && data !== null &&
        (('success' in data && data.success === false) || ('blocked' in data && data.blocked === true));
      const success = status === 'done' && !runtimeError && !blocked;
      return textResult(formatResponseText(taskId, status, message, historySummary, success), {
        ok: !runtimeError,
        success,
        taskId,
        status,
        result: runtimeError ? undefined : response.data,
        error: runtimeError || undefined,
        probe,
        history,
        summary: summarizeHistory(taskId, history),
        historySummary,
      });
    },
  };
}

export function createBrowserGetTaskHistoryTool(broker: BrowserAgentBroker) {
  return {
    name: 'browser_get_task_history',
    label: 'browser_get_task_history',
    description: 'Read stored browser task history.',
    promptSnippet: 'Read task history.',
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1 }),
    }),
    async execute(_toolCallId: string, params: { taskId: string }): Promise<ToolResult> {
      try {
        assertValidTaskId(params.taskId);
      } catch (error) {
        const errorInfo = errorInfoFromUnknown(error);
        return textResult(`Invalid browser task id ${params.taskId}.`, {
          ok: false,
          taskId: params.taskId,
          error: errorInfo,
        });
      }

      const readResult = await readHistoryStrict(broker, params.taskId);
      if (!readResult.ok) {
        // Distinguish corrupted history from "not found" so operators aren't
        // misled into thinking no data ever existed.
        const prefix = readResult.corrupted
          ? `Browser task history for ${params.taskId} is corrupted.`
          : `No browser task history found for ${params.taskId}.`;
        return textResult(prefix, {
          ok: false,
          taskId: params.taskId,
          corrupted: readResult.corrupted,
          error: readResult.error,
        });
      }
      const history = readResult.history;
      if (history.length === 0) {
        return textResult(`No browser task history found for ${params.taskId}.`, {
          ok: false,
          taskId: params.taskId,
          error: { code: 'E_NOT_FOUND', message: `Task ${params.taskId} was not found` },
        });
      }

      return textResult(`Loaded ${history.length} history event(s) for browser task ${params.taskId}.`, {
        ok: true,
        taskId: params.taskId,
        history,
        summary: summarizeHistory(params.taskId, history),
      });
    },
  };
}

export function createBrowserListTasksTool(broker: BrowserAgentBroker) {
  return {
    name: 'browser_list_tasks',
    label: 'browser_list_tasks',
    description: 'List recent browser tasks.',
    promptSnippet: 'List recent browser tasks.',
    parameters: Type.Object({
      limit: Type.Optional(Type.Number({ minimum: 1, maximum: 200 })),
      status: Type.Optional(Type.String()),
    }),
    async execute(_toolCallId: string, params: { limit?: number; status?: string }): Promise<ToolResult> {
      const tasks = await broker.taskStore.list({ limit: params.limit, status: params.status });
      return textResult(`Loaded ${tasks.length} browser task(s).`, {
        ok: true,
        tasks,
      });
    },
  };
}


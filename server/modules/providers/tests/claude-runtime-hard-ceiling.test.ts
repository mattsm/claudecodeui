import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * The hard ceiling counts from the held work's last sign of life (any `task_*`
 * event), not from the start of the hold: work that keeps reporting is never
 * cut. When it says nothing for the ceiling, the process is let go the way a
 * superseded one is: its tasks are stopped, stdin closes, and the CLI is
 * closed if it stays up. Each test file runs in a process of its own, so the
 * ceiling can be set before the runtime loads.
 */
process.env.CLOUDCLI_BG_HARD_CEILING_MS = '200';

const NATIVE_ID = 'native-ceiling-session';

test('a hold outlives the hard ceiling while its task keeps reporting, and ends once it stops', async () => {
  const { queryClaudeSDK } = await import('@/modules/providers/list/claude/claude-runtime.provider.js');
  const { ClaudeSessionsProvider } = await import('@/modules/providers/list/claude/claude-sessions.provider.js');
  const { CLAUDE_PREDEFINED_MODELS } = await import('@/modules/providers/list/claude/claude-models.provider.js');

  const queue: Array<Record<string, unknown> | null> = [];
  let wake: (() => void) | null = null;
  let released = false;
  const stopped: string[] = [];
  const emit = (message: Record<string, unknown> | null) => { queue.push(message); wake?.(); };

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    void (async () => {
      for await (const _message of prompt) { /* the CLI reads its stdin */ }
      released = true;
    })();
    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const next = queue.shift();
        if (next === null || next === undefined) {
          return;
        }
        yield next;
      }
    })();
    return Object.assign(iterator, {
      interrupt: async () => {},
      stopTask: async (taskId: string) => { stopped.push(taskId); },
      close: () => {},
    }) as never;
  };

  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-ceiling-'));
  const sent: NormalizedMessage[] = [];
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };

  try {
    const run = queryClaudeSDK('start an agent', { sessionId: 'app-ceiling-session', cwd }, { send: (m: NormalizedMessage) => { sent.push(m); }, userId: null } as never, context);
    await new Promise((resolve) => { setTimeout(resolve, 25); });
    emit({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
    emit({ type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { prompt: 'work', subagent_type: 'general-purpose', run_in_background: true } }] } });
    emit({ type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: 'a1', tool_use_id: 'toolu_agent', description: 'Task a1', task_type: 'local_agent' });
    emit({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'launched', duration_ms: 1, num_turns: 1 });

    // The task keeps reporting progress, well past the 200 ms ceiling.
    for (let tick = 0; tick < 8; tick += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 60); });
      emit({ type: 'system', subtype: 'task_progress', session_id: NATIVE_ID, task_id: 'a1', tool_use_id: 'toolu_agent', description: 'still working' });
    }
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    assert.equal(released, false, 'a task that keeps reporting holds the process past the ceiling');

    // Then it falls silent for longer than the ceiling.
    await new Promise((resolve) => { setTimeout(resolve, 320); });
    assert.equal(released, true, 'the hold ended a ceiling after the last sign of life');
    assert.deepEqual(stopped, ['a1'], 'the silent task was stopped before stdin closed');
    emit(null);
    await run;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

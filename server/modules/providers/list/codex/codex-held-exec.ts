/**
 * Runs `codex exec` in the process holder, for the Codex runtime.
 *
 * The SDK always starts `codex exec` as a child of this server, so a turn
 * that has to outlive the server is started here instead, with the command
 * line the SDK would use. Only the thread options the runtime passes are
 * covered; codex-held-exec.test.ts checks them against the SDK itself.
 */

import readline from 'node:readline';

import type { Input, ThreadOptions } from '@openai/codex-sdk';

import type { HeldProcess, HeldSpawnOptions } from '@/modules/providers/shared/process-holder/process-holder.client.js';
import type { AnyRecord } from '@/shared/types.js';

import { createCodexProcessEnv, type resolveCodexCli } from './codex-cli.js';

type CodexCli = NonNullable<ReturnType<typeof resolveCodexCli>>;

// The SDK tags its runs this way; Codex reports it as the client.
const INTERNAL_ORIGINATOR_ENV = 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE';
const TYPESCRIPT_SDK_ORIGINATOR = 'codex_sdk_ts';

/**
 * The `codex exec` launch the SDK's `Thread.runStreamed` makes for this
 * input, and the prompt it writes to stdin.
 */
export function buildCodexExecLaunch(
  cli: CodexCli,
  input: Input,
  threadId: string | null,
  options: ThreadOptions,
): { spawn: HeldSpawnOptions; prompt: string } {
  const promptParts: string[] = [];
  const images: string[] = [];
  if (typeof input === 'string') {
    promptParts.push(input);
  } else {
    for (const item of input) {
      if (item.type === 'text') {
        promptParts.push(item.text);
      } else if (item.type === 'local_image') {
        images.push(item.path);
      }
    }
  }

  const args = ['exec', '--experimental-json'];
  if (options.model) {
    args.push('--model', options.model);
  }
  if (options.sandboxMode) {
    args.push('--sandbox', options.sandboxMode);
  }
  if (options.workingDirectory) {
    args.push('--cd', options.workingDirectory);
  }
  if (options.skipGitRepoCheck) {
    args.push('--skip-git-repo-check');
  }
  if (options.modelReasoningEffort) {
    args.push('--config', `model_reasoning_effort="${options.modelReasoningEffort}"`);
  }
  if (options.approvalPolicy) {
    args.push('--config', `approval_policy="${options.approvalPolicy}"`);
  }
  if (threadId) {
    args.push('resume', threadId);
  }
  for (const image of images) {
    args.push('--image', image);
  }

  const env: Record<string, string | undefined> = createCodexProcessEnv(cli);
  env[INTERNAL_ORIGINATOR_ENV] ??= TYPESCRIPT_SDK_ORIGINATOR;
  return { spawn: { command: cli.executablePath, args, env }, prompt: promptParts.join('\n\n') };
}

/**
 * The events a held `codex exec` prints, parsed, as the SDK's `runStreamed`
 * yields them. Ends when the process does, and throws like the SDK when it
 * exits with an error. Aborting `signal` stops the process.
 */
export async function* readHeldCodexEvents(
  held: HeldProcess,
  signal: AbortSignal,
  readStderr: () => string,
): AsyncGenerator<AnyRecord> {
  const exited = new Promise<{ code: number | null; signal: string | null; error?: Error }>((resolve) => {
    held.once('exit', (code: number | null, exitSignal: string | null) => resolve({ code, signal: exitSignal }));
    held.once('error', (error: Error) => {
      held.stdout.end();
      resolve({ code: null, signal: null, error });
    });
  });
  const stop = () => held.kill('SIGTERM');
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) {
    stop();
  }
  const lines = readline.createInterface({ input: held.stdout, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      let event: AnyRecord;
      try {
        event = JSON.parse(line) as AnyRecord;
      } catch (error) {
        throw new Error(`Failed to parse item: ${line}`, { cause: error });
      }
      if (event.type === 'turn.completed' && event.usage) {
        event.usage.cache_write_input_tokens ??= 0;
      }
      yield event;
    }
    const outcome = await exited;
    if (signal.aborted) {
      throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    }
    if (outcome.error) {
      throw outcome.error;
    }
    if (outcome.code !== 0 || outcome.signal) {
      const detail = outcome.signal ? `signal ${outcome.signal}` : `code ${outcome.code ?? 1}`;
      throw new Error(`Codex Exec exited with ${detail}: ${readStderr()}`);
    }
  } finally {
    signal.removeEventListener('abort', stop);
    lines.close();
  }
}

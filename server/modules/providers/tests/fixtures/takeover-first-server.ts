/**
 * Plays the CloudCLI server that a restart replaces, for the takeover tests.
 * It starts one chat turn of the provider in FIRST_SERVER_PROVIDER with the
 * process holder on (CLOUDCLI_HOLDER_SOCKET) and prints every frame the chat
 * would receive as one JSON line. SIGTERM ends it through `process.exit`, the
 * way CloudCLI's shutdown handler does, so the runtimes' exit hooks run.
 *
 * Environment: FIRST_SERVER_PROVIDER (`opencode` or `codex`),
 * FIRST_SERVER_SESSION (app session id), FIRST_SERVER_CWD,
 * FIRST_SERVER_COMMAND, FIRST_SERVER_MODEL, FIRST_SERVER_PERMISSION_MODE.
 */
import type { ProviderRuntimeContext } from '@/shared/types.js';

process.on('SIGTERM', () => process.exit(0));

const provider = process.env.FIRST_SERVER_PROVIDER;
const print = (frame: unknown) => process.stdout.write(`${JSON.stringify(frame)}\n`);

const writer = {
  userId: null,
  isWebSocketWriter: true,
  send: print,
  setSessionId: (sessionId: string) => print({ kind: 'set_session_id', sessionId }),
};

let runtime: { run(command: string, options: Record<string, unknown>, writer: unknown, context: ProviderRuntimeContext): Promise<unknown> };
let normalizeMessage: ProviderRuntimeContext['normalizeMessage'];
if (provider === 'opencode') {
  const { opencodeRuntime } = await import('@/modules/providers/list/opencode/opencode-runtime.provider.js');
  const { OpenCodeSessionsProvider } = await import('@/modules/providers/list/opencode/opencode-sessions.provider.js');
  const sessions = new OpenCodeSessionsProvider();
  runtime = opencodeRuntime as typeof runtime;
  normalizeMessage = (raw, sessionId) => sessions.normalizeMessage(raw, sessionId);
} else {
  const { codexRuntime } = await import('@/modules/providers/list/codex/codex-runtime.provider.js');
  const { CodexSessionsProvider } = await import('@/modules/providers/list/codex/codex-sessions.provider.js');
  const sessions = new CodexSessionsProvider();
  runtime = codexRuntime as typeof runtime;
  normalizeMessage = (raw, sessionId) => sessions.normalizeMessage(raw, sessionId);
}

const context: ProviderRuntimeContext = {
  resolveProviderSessionId: () => null,
  resolveResumeModel: async (_sessionId, requestedModel) => requestedModel || undefined,
  getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
  normalizeMessage,
  isProviderInstalled: async () => true,
};

try {
  await runtime.run(process.env.FIRST_SERVER_COMMAND ?? 'Hi', {
    sessionId: process.env.FIRST_SERVER_SESSION,
    cwd: process.env.FIRST_SERVER_CWD,
    model: process.env.FIRST_SERVER_MODEL,
    permissionMode: process.env.FIRST_SERVER_PERMISSION_MODE,
    sessionSummary: 'takeover test',
  }, writer, context);
  print({ kind: 'first_server_turn_ended' });
} catch (error) {
  print({ kind: 'first_server_turn_failed', error: error instanceof Error ? error.message : String(error) });
}

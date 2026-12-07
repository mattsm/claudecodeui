/**
 * A stand-in for `codex exec --experimental-json`, used by the Codex takeover
 * tests in place of the real binary. It reads the prompt from stdin, prints a
 * turn as JSON lines the way Codex does, and logs its arguments and prompt.
 *
 * FAKE_CODEX_SCENARIO (JSON): `threadId`, and `sleepMs`, how long the turn's
 * command runs between the first and the second half of the output.
 * FAKE_CODEX_LOG: file every run appends `{ pid, args, prompt }` to, and
 * `{ pid, done: true }` once its turn is printed.
 */
import fs from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('codex-cli 999.0.0\n');
  process.exit(0);
}

const scenario = JSON.parse(process.env.FAKE_CODEX_SCENARIO || '{}');
const log = (entry) => {
  if (process.env.FAKE_CODEX_LOG) {
    fs.appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
  }
};
const print = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  prompt += chunk;
});
process.stdin.on('end', () => {
  log({ args, prompt });
  const resumed = args.indexOf('resume');
  const threadId = resumed >= 0 ? args[resumed + 1] : scenario.threadId ?? 'thread-fake';
  print({ type: 'thread.started', thread_id: threadId });
  print({ type: 'turn.started' });
  print({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: `before: ${prompt}` } });
  print({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'sleep', aggregated_output: '', status: 'in_progress' } });
  setTimeout(() => {
    print({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'sleep', aggregated_output: 'slept\n', exit_code: 0, status: 'completed' } });
    print({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'after the command' } });
    print({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } });
    log({ done: true });
    process.exit(0);
  }, scenario.sleepMs ?? 0);
});
process.on('SIGTERM', () => {
  log({ terminated: true });
  process.exit(143);
});

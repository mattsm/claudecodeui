import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Codex } from '@openai/codex-sdk';
import type { Input, ThreadOptions } from '@openai/codex-sdk';

import { buildCodexExecLaunch } from '@/modules/providers/list/codex/codex-held-exec.js';

/**
 * A Codex turn in the process holder is started with a command line CloudCLI
 * builds itself, because the SDK only starts `codex exec` as its own child.
 * These run the SDK against a recorder binary and check that the holder gets
 * the same arguments and prompt for every option the runtime passes.
 */

const RECORDER = `#!/bin/sh
printf '%s\\n' "$@" > "$RECORD_ARGS"
cat > "$RECORD_STDIN"
printf '%s' "$CODEX_INTERNAL_ORIGINATOR_OVERRIDE" > "$RECORD_ORIGINATOR"
`;

const cases: Array<{ name: string; input: Input; threadId: string | null; options: ThreadOptions }> = [
  {
    name: 'a new thread in the default mode',
    input: 'hello there',
    threadId: null,
    options: { workingDirectory: '/tmp/project', skipGitRepoCheck: true, sandboxMode: 'workspace-write', approvalPolicy: 'on-request', model: 'gpt-test' },
  },
  {
    name: 'a resumed thread with an effort and full access',
    input: 'next message',
    threadId: 'thread-123',
    options: {
      workingDirectory: '/tmp/project',
      skipGitRepoCheck: true,
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
      model: 'gpt-test',
      modelReasoningEffort: 'high',
    },
  },
  {
    name: 'images and text items, no model',
    input: [
      { type: 'text', text: 'look at these' },
      { type: 'local_image', path: '/tmp/a.png' },
      { type: 'text', text: 'and say why' },
      { type: 'local_image', path: '/tmp/b.png' },
    ],
    threadId: 'thread-456',
    options: { workingDirectory: '/tmp/project', skipGitRepoCheck: true, sandboxMode: 'workspace-write', approvalPolicy: 'never' },
  },
];

for (const testCase of cases) {
  test(`the held launch matches the SDK: ${testCase.name}`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-held-exec-'));
    try {
      const recorder = path.join(dir, 'codex');
      await writeFile(recorder, RECORDER);
      await chmod(recorder, 0o755);
      const env = {
        PATH: process.env.PATH ?? '',
        RECORD_ARGS: path.join(dir, 'args'),
        RECORD_STDIN: path.join(dir, 'stdin'),
        RECORD_ORIGINATOR: path.join(dir, 'originator'),
      };

      const codex = new Codex({ codexPathOverride: recorder, env });
      const thread = testCase.threadId
        ? codex.resumeThread(testCase.threadId, testCase.options)
        : codex.startThread(testCase.options);
      for await (const event of (await thread.runStreamed(testCase.input)).events) {
        assert.fail(`the recorder prints nothing, got ${JSON.stringify(event)}`);
      }
      const sdkArgs = (await readFile(env.RECORD_ARGS, 'utf8')).split('\n').slice(0, -1);
      const sdkPrompt = await readFile(env.RECORD_STDIN, 'utf8');

      const launch = buildCodexExecLaunch(
        { source: 'user', command: recorder, commandArgs: [], displayCommand: recorder, executablePath: recorder, pathDirs: [], probe: { installed: true, exitCode: 0, version: '1.0.0' } },
        testCase.input,
        testCase.threadId,
        testCase.options,
      );
      assert.equal(launch.spawn.command, recorder);
      assert.deepEqual(launch.spawn.args, sdkArgs);
      assert.equal(launch.prompt, sdkPrompt);
      assert.equal(launch.spawn.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, await readFile(env.RECORD_ORIGINATOR, 'utf8'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

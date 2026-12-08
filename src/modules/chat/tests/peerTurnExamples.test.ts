import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { test } from 'vitest';

import { isOwnPromptMessage } from '@/modules/chat/hooks/useOwnMessageJump';
import { parsePeerMessage, splitUserTurn } from '@/modules/chat/utils/peerMessages';

/**
 * The transcript folds notes from other chats on the client, and the prompts
 * endpoint recognises them again on the server for the timeline. Both read
 * the same examples, so the two copies of the rules cannot drift apart.
 */

type Example = { content: string; kind: 'own' | 'peer'; sender?: string; text: string };
const { examples } = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), 'shared/peer-turn-examples.json'), 'utf8'),
) as { examples: Example[] };

test('the shared examples loaded', () => {
  assert.ok(examples.length >= 10);
});

test.each(examples.map((example) => [example.content.slice(0, 50), example] as const))(
  'the transcript classifies "%s" as the timeline does',
  (_, example) => {
    const message = { type: 'user', content: example.content, timestamp: 't' };
    assert.equal(isOwnPromptMessage(message), example.kind === 'own');
    if (example.kind === 'peer') {
      assert.ok(parsePeerMessage(example.content));
    } else if (splitUserTurn(example.content).peerParts.length > 0) {
      assert.equal(splitUserTurn(example.content).ownText.trim(), example.text);
    }
  },
);

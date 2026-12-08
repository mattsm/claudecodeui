// Writes a synthetic Claude Code transcript for the chat timeline probe: 60
// user turns (or TURNS), Bash and Agent tool cards, notes from other chats in four
// shapes, typed messages with a note queued onto them, and task reports.
//   [TURNS=220] node make-transcript.mjs <out.jsonl> <session id> <project cwd>
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

const [out, sessionId, cwd] = process.argv.slice(2);
if (!out || !sessionId || !cwd) {
  console.error('usage: make-transcript.mjs <out.jsonl> <session id> <project cwd>');
  process.exit(2);
}

let time = Date.UTC(2026, 11, 7, 15, 0, 0);
let parent = null;
const rows = [];
const add = (type, message, extra = {}) => {
  time += 37_000;
  const uuid = randomUUID();
  rows.push({
    parentUuid: parent, isSidechain: false, type, message, uuid, timestamp: new Date(time).toISOString(),
    userType: 'external', cwd, sessionId, version: '2.1.333', ...extra,
  });
  parent = uuid;
};
const assistant = (content) => add('assistant', {
  model: 'claude-opus-5-5', id: `msg_${randomUUID().slice(0, 20)}`, type: 'message', role: 'assistant',
  content, stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 50 },
});
const toolId = () => `toolu_${randomUUID().replaceAll('-', '').slice(0, 24)}`;

const topics = ['the merge queue gate', 'the A2 sysupgrade path', 'the release notes', 'the lab VM memory',
  'the u-boot try bank', 'the BDF order', 'the PoE budget', 'the CI cache', 'the scheduler test', 'the timeline probe'];
const turns = Number(process.env.TURNS) || 60;
for (let i = 0; i < turns; i += 1) {
  const topic = topics[i % topics.length];
  if (i % 9 === 4) {
    const shape = Math.floor(i / 9) % 4;
    const note = [
      `From the wireless lab master: gate ${i} passed, main moved to a new head.`,
      `Another Claude session sent a message:\n<cross-session-message from-name="cloudcli: takeover (Claude)">Release candidate ${i} is built; screens are in the report.</cross-session-message>`,
      `MASTER to timeline: please rebase on the new deploy branch before the next build (${i}).`,
      `tick: ${i} helpers idle, nothing owed.`,
    ][shape];
    add('user', { role: 'user', content: note });
    assistant([{ type: 'text', text: 'Noted.' }]);
  }
  if (i % 31 === 5) {
    add('user', { role: 'user', content: `<task-notification>\n<task-id>t${i}</task-id>\n<status>completed</status>\n<summary>Agent "Survey" completed</summary>\n</task-notification>` });
    assistant([{ type: 'text', text: 'The survey agent finished.' }]);
  }
  let text = `Message ${i + 1}: please look at ${topic} again and tell me what changed since the last run.`;
  if (i % 5 === 0) text += ' Also check the logs from last night and list anything that failed, with the time it failed and the exact error.';
  // A typed message queued behind a note from another chat stays the user's own.
  add('user', { role: 'user', content: i % 23 === 7 ? `From the merge queue lead: lane ${i} is free.\n\n---\n\n${text}` : text });
  if (i % 3 === 0) {
    const id = toolId();
    assistant([{ type: 'tool_use', id, name: 'Bash', input: { command: `git log --oneline -5 # ${topic}`, description: `Show recent commits for ${topic}` } }]);
    add('user', { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: 'f7680faa fix(sidebar): list own tasks first\n' }] },
      { toolUseResult: { stdout: 'f7680faa fix', stderr: '', interrupted: false } });
  }
  if (i % 7 === 2) {
    const id = toolId();
    assistant([{ type: 'tool_use', id, name: 'Agent', input: { description: `Survey ${topic}`, prompt: `Read about ${topic} and summarize.`, subagent_type: 'Explore', model: 'haiku' } }]);
    add('user', { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: [{ type: 'text', text: `Summary of ${topic}: two flaky tests.` }] }] },
      { toolUseResult: { status: 'completed', agentId: randomUUID().slice(0, 16), content: [{ type: 'text', text: 'done' }] } });
  }
  assistant([{ type: 'text', text: `Here is what I found about ${topic} (turn ${i + 1}).\n\n- The last run finished without errors.\n- Two tests were slow.\n- Nothing else changed.\n\nI will keep watching it and report again after the next run.` }]);
}
fs.writeFileSync(out, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
console.log(`${rows.length} rows`);

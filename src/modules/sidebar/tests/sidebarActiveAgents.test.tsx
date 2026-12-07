import assert from 'node:assert/strict';

import { fireEvent, render, screen, within } from '@testing-library/react';
import { test, vi } from 'vitest';

import SidebarActiveAgents from '@/modules/sidebar/SidebarActiveAgents';
import type { RecentConversationListItem, SessionActivity, SidebarProjectListProps } from '@/shared/types';

const t = ((key: string, options?: string | Record<string, unknown>) => {
  if (typeof options === 'string') {
    return options;
  }
  const template = typeof options?.defaultValue === 'string' ? options.defaultValue : key;
  return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? ''));
}) as unknown as SidebarProjectListProps['t'];

const NOW = new Date('2026-12-07T18:00:00.000Z');
const minutesAgo = (minutes: number) => NOW.getTime() - minutes * 60_000;

const chat = (sessionId: string, sessionTitle: string): RecentConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId: 'project-1',
  projectDisplayName: 'git',
  sessionTitle,
  lastActivity: NOW.toISOString(),
});

const renderList = (processing: Array<[string, SessionActivity]>, extra: Partial<Parameters<typeof SidebarActiveAgents>[0]> = {}) => {
  const onStopTask = vi.fn();
  const onConversationSelect = vi.fn();
  render(
    <SidebarActiveAgents
      processingSessions={new Map(processing)}
      onStopTask={onStopTask}
      conversations={[chat('m', 'wireless lab master'), chat('c', 'wireless lab: merge queue')]}
      fallbackTitles={new Map([['x', { title: 'Off the feed', provider: 'claude', projectId: null }]])}
      selectedSessionId={null}
      currentTime={NOW}
      searchFilter=""
      onConversationSelect={onConversationSelect}
      t={t}
      {...extra}
    />,
  );
  return { onStopTask, onConversationSelect };
};

test('lists every working chat, longest first, with its model, state and tasks', () => {
  const { onStopTask, onConversationSelect } = renderList([
    ['c', {
      statusText: null, canInterrupt: false, startedAt: minutesAgo(4), background: true, model: 'opus[1m]',
      tasks: [{ taskId: 'b1', toolUseId: 'tu1', taskType: 'local_bash', description: './run-gate.sh', startedAt: minutesAgo(4) }],
    }],
    ['m', {
      statusText: null, canInterrupt: true, startedAt: minutesAgo(12), model: 'claude-opus-5-5',
      tasks: [
        { taskId: 'a1', toolUseId: 'tu2', taskType: 'local_agent', description: 'Survey flaky tests', startedAt: minutesAgo(3), model: 'haiku', agentType: 'Explore' },
        { taskId: 'w1', toolUseId: 'tu3', taskType: 'local_workflow', description: 'x', workflowName: 'lab-rebuild', startedAt: minutesAgo(8) },
      ],
    }],
    ['x', { statusText: 'Running in the Claude CLI', canInterrupt: false, startedAt: minutesAgo(1) }],
  ]);

  const rows = screen.getAllByTestId('active-chat');
  assert.deepEqual(rows.map((row) => row.querySelector('a')?.getAttribute('title')), ['wireless lab master', 'wireless lab: merge queue', 'Off the feed']);
  assert.equal(screen.getByText('3 chats, 3 tasks') !== null, true);

  const master = within(rows[0]);
  assert.equal(master.getByTestId('active-chat-model').textContent, 'Opus 5.5');
  assert.equal(master.getByText('turn') !== null, true);
  assert.deepEqual(master.getAllByTestId('active-task-model').map((node) => node.textContent), ['Haiku']);
  assert.equal(master.getByText('Explore') !== null, true);
  assert.equal(master.getByText('lab-rebuild') !== null, true);

  const queue = within(rows[1]);
  assert.equal(queue.getByTestId('active-chat-model').textContent, 'Opus 1M');
  assert.equal(queue.getByText('waiting on its work') !== null, true);
  // A member chat names its group.
  assert.equal(queue.getByText('wireless lab') !== null, true);

  assert.equal(within(rows[2]).getByText('Running in the Claude CLI') !== null, true);

  fireEvent.click(queue.getByRole('button', { name: 'Stop ./run-gate.sh' }));
  assert.deepEqual(onStopTask.mock.calls, [['c', 'b1']]);

  fireEvent.click(rows[0].querySelector('a') as HTMLAnchorElement, { button: 0 });
  assert.deepEqual(onConversationSelect.mock.calls, [['project-1', 'm', 'claude']]);
});

test('the search box filters by chat title and task description', () => {
  renderList([
    ['c', { statusText: null, canInterrupt: true, startedAt: minutesAgo(2) }],
    ['m', {
      statusText: null, canInterrupt: true, startedAt: minutesAgo(3),
      tasks: [{ taskId: 'a1', toolUseId: 'tu', taskType: 'local_agent', description: 'Survey flaky tests', startedAt: minutesAgo(1) }],
    }],
  ], { searchFilter: 'flaky' });

  assert.deepEqual(screen.getAllByTestId('active-chat').map((row) => row.querySelector('a')?.getAttribute('title')), ['wireless lab master']);
});

test('says so when nothing is running', () => {
  renderList([]);
  assert.equal(screen.getByText('No sessions running') !== null, true);
  assert.equal(screen.queryAllByTestId('active-chat').length, 0);
});

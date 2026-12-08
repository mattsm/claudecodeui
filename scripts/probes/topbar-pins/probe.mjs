// Probe for the top bar pins, against a running CloudCLI test instance. It
// starts the cloudcli-asks MCP server the way an agent does (from the
// instance's .claude.json, with no session id, as Codex and OpenCode run it).
// Chat A pins eight items and chat B pins one with the same key as one of A's.
// In a browser it checks: each chat's top bar shows only its own pins, the
// strip and its "+N" list, the tabs staying on screen, a live update, an unpin
// by hand and by the agent, and the phone button. It removes its own pins at
// the end. Exits non-zero on the first failed check. Never point it at a
// CloudCLI someone uses.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs node probe.mjs --base http://127.0.0.1:3989 \
//     --user probe --pass ... --chat <session id A> --chat2 <session id B> \
//     --claude-json <instance HOME>/.claude.json [--out <dir>]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const B = arg('base', 'http://127.0.0.1:3989');
const USER = arg('user', 'probe');
const PASS = arg('pass');
const CHAT_A = arg('chat');
const CHAT_B = arg('chat2');
const CLAUDE_JSON = arg('claude-json');
const OUT = arg('out');
assert.ok(PASS && CHAT_A && CHAT_B && CLAUDE_JSON, 'need --pass, --chat, --chat2 and --claude-json');
assert.notEqual(CHAT_A, CHAT_B, '--chat and --chat2 must be two chats');
const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright');

const check = (label, condition, detail = '') => {
  assert.ok(condition, `${label} ${detail}`);
  console.log(`ok  ${label}${detail ? ` (${detail})` : ''}`);
};

// ---- the agent side: the real MCP server over stdio ----
const entry = JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8')).mcpServers['cloudcli-asks'];
const env = { ...process.env, ...entry.env };
delete env.CLAUDE_CODE_SESSION_ID;
const mcp = spawn(entry.command, entry.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
const pending = new Map();
createInterface({ input: mcp.stdout }).on('line', (line) => {
  const reply = JSON.parse(line);
  pending.get(reply.id)?.(reply);
});
let nextId = 1;
const rpc = (method, params = {}) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
});
const tool = async (name, args = {}, chat = CHAT_A) => {
  const reply = await rpc('tools/call', { name, arguments: { ...args, chat } });
  const text = reply.result?.content?.[0]?.text ?? '';
  assert.ok(!reply.result?.isError, `${name} failed: ${text}`);
  return JSON.parse(text);
};

const PINS = [
  { key: 'probe-1', title: 'probe 1: mesh-12, 14 nodes', detail: 'up 2h', state: 'running', link: '/tmp/probe-lab-1.log' },
  { key: 'probe-2', title: 'probe 2: roam-4, 6 nodes', detail: 'node-3 lost its uplink', state: 'warning' },
  { key: 'probe-3', title: 'probe 3: rf-soak', state: 'ok', link: 'https://example.com/labs/3' },
  { key: 'probe-4', title: 'probe 4: mesh-30 stress', state: 'error' },
  { key: 'probe-5', title: 'probe 5: dfs-cac', state: 'running' },
  { key: 'probe-6', title: 'probe 6: band steering', state: 'ok' },
  { key: 'probe-7', title: 'probe 7: idle', state: 'idle' },
  { key: 'probe-8', title: 'probe 8: no state' },
];
const B_PIN = { key: 'probe-1', title: 'probe B1: the other chat', state: 'warning' };
const unpinAll = async () => {
  for (const pin of PINS) await tool('unpin', { key: pin.key }, CHAT_A);
  await tool('unpin', { key: B_PIN.key }, CHAT_B);
};

const browser = await chromium.launch();
try {
  const names = (await rpc('tools/list')).result.tools.map((item) => item.name);
  check('the MCP server lists pin, unpin and list_pins', ['pin', 'unpin', 'list_pins'].every((name) => names.includes(name)));
  const refused = await rpc('tools/call', { name: 'pin', arguments: { key: 'probe-x', title: 'no chat' } });
  check('a call with no chat and no session id is refused', refused.result?.isError === true);

  await unpinAll();
  const beforeA = (await tool('list_pins', {}, CHAT_A)).length;
  const beforeB = (await tool('list_pins', {}, CHAT_B)).length;
  for (const pin of PINS) await tool('pin', pin, CHAT_A);
  const pinB = await tool('pin', B_PIN, CHAT_B);
  const listA = await tool('list_pins', {}, CHAT_A);
  const listB = await tool('list_pins', {}, CHAT_B);
  check('chat A lists its eight pins', listA.length === beforeA + PINS.length);
  check('chat B lists only its own pin', listB.length === beforeB + 1 && listB.some((pin) => pin.title === B_PIN.title));
  const pinA1 = listA.find((pin) => pin.key === 'probe-1');
  check('both chats have their own "probe-1"', pinA1.id !== pinB.id && pinA1.title === PINS[0].title && pinB.sessionId === CHAT_B);
  const updated = await tool('pin', { key: 'probe-2', state: 'ok' }, CHAT_A);
  check('an update keeps the fields it does not send', updated.title === PINS[1].title && updated.detail === PINS[1].detail);

  const open = async (options, chat) => {
    const context = await browser.newContext({ deviceScaleFactor: 2, timezoneId: 'America/Denver', ...options });
    const page = await context.newPage();
    await page.goto(`${B}/`);
    await page.locator('input').nth(0).fill(USER);
    await page.locator('input[type="password"]').fill(PASS);
    await page.getByRole('button', { name: 'Sign In' }).click();
    await page.waitForTimeout(3000);
    await page.goto(`${B}/session/${chat}`);
    await page.waitForTimeout(4000);
    return page;
  };
  const shot = async (page, name) => { if (OUT) await page.screenshot({ path: `${OUT}/${name}.png` }); };
  const shownChips = (page) => page.locator('[data-testid="agent-pins-strip"] > [data-testid="agent-pin-chip"]');
  const allTitles = (page) => page.locator('[data-testid="agent-pins-strip"] [data-testid="agent-pin-chip"]').allTextContents();
  const total = beforeA + PINS.length;

  // Chat A, desktop.
  const page = await open({ viewport: { width: 1400, height: 900 } }, CHAT_A);
  const shown = await shownChips(page).count();
  const moreText = await page.getByTestId('agent-pins-more').innerText().catch(() => '');
  const hidden = Number(moreText.replace(/\D/g, '')) || 0;
  check('the strip and its "+N" button account for every pin of chat A', shown + hidden === total, `${shown} shown, ${moreText || 'no button'}`);
  check('some pins show in the strip at 1400 px', shown >= 1);
  check('chat A does not show chat B\'s pin', !(await allTitles(page)).some((title) => title.includes(B_PIN.title)));
  const layout = await page.evaluate(() => {
    const strip = document.querySelector('[data-testid="agent-pins-strip"]').getBoundingClientRect();
    const tab = [...document.querySelectorAll('header [role="tab"]')].pop().getBoundingClientRect();
    return { stripRight: strip.right, tabLeft: tab.left, tabRight: tab.right, width: window.innerWidth };
  });
  check('the last tab stays on screen, right of the pins', layout.tabRight <= layout.width && layout.stripRight <= layout.tabLeft, JSON.stringify(layout));
  await shot(page, 'probe-desktop');

  const started = Date.now();
  await tool('pin', { key: 'probe-1', detail: 'node-7 rebooting' }, CHAT_A);
  await page.locator('[data-testid="agent-pin-chip"][title*="node-7 rebooting"]').first().waitFor({ state: 'attached', timeout: 5000 });
  check('an update shows without a reload', true, `${Date.now() - started} ms`);

  if (hidden > 0) {
    await page.getByTestId('agent-pins-more').click();
    const cards = await page.getByTestId('agent-pin-card').count();
    check('the "+N" list holds the pins that did not fit', cards === hidden, `${cards} cards`);
    await shot(page, 'probe-overflow');
    await page.keyboard.press('Escape');
  }

  // Unpin probe-3 by hand, from the strip or from the "+N" list, wherever it landed.
  const handTitle = PINS[2].title;
  const handChip = shownChips(page).filter({ hasText: handTitle });
  if (await handChip.count()) {
    await handChip.click();
  } else {
    await page.getByTestId('agent-pins-more').click();
  }
  await page.getByRole('button', { name: `Unpin ${handTitle}` }).click();
  await page.waitForTimeout(1000);
  check('an unpin by hand removes the pin for the agent too', !(await tool('list_pins', {}, CHAT_A)).some((pin) => pin.key === 'probe-3'));
  await page.keyboard.press('Escape');

  await tool('unpin', { key: 'probe-4' }, CHAT_A);
  await page.waitForFunction(() => ![...document.querySelectorAll('[data-testid="agent-pin-chip"]')].some((chip) => chip.textContent.includes('probe 4: mesh-30')), null, { timeout: 5000 });
  check('an unpin by the agent leaves the top bar without a reload', true);
  check('chat A\'s unpins left chat B\'s pin alone', (await tool('list_pins', {}, CHAT_B)).some((pin) => pin.title === B_PIN.title));
  await page.context().close();

  // Chat B, desktop: only its own pin.
  const pageB = await open({ viewport: { width: 1400, height: 900 } }, CHAT_B);
  const titlesB = await allTitles(pageB);
  check('chat B\'s top bar shows its own pin', titlesB.some((title) => title.includes(B_PIN.title)));
  check('chat B\'s top bar shows none of chat A\'s pins', !titlesB.some((title) => title.startsWith('probe ') && !title.includes(B_PIN.title)), JSON.stringify(titlesB));
  await shot(pageB, 'probe-chat-b');
  await pageB.context().close();

  // Chat A, phone.
  const phone = await open({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, CHAT_A);
  const remaining = (await tool('list_pins', {}, CHAT_A)).length;
  const button = phone.getByTestId('agent-pins-compact');
  check('a phone shows one button with the count of chat A', (await button.innerText()).trim() === String(remaining), `${remaining}`);
  await button.tap();
  check('the phone list holds every pin of chat A', (await phone.getByTestId('agent-pin-card').count()) === remaining);
  await shot(phone, 'probe-phone');
  await phone.context().close();
} finally {
  await unpinAll().catch(() => {});
  await browser.close();
  mcp.kill();
}
console.log('PROBE PASSED');

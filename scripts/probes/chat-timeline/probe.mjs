// Browser probe for the chat timeline, against a running CloudCLI that has
// indexed a transcript from make-transcript.mjs. It checks the marks, the
// hover preview, a click on a message whose page is not loaded, the phone
// list, and that the quick-settings tab covers neither the rail nor the list.
// Exits non-zero on the first failed check.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs node probe.mjs \
//     --base http://127.0.0.1:3995 --user probe --pass ... --session <id> [--out <screenshot dir>]
import assert from 'node:assert/strict';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const B = arg('base', 'http://127.0.0.1:3995');
const SID = arg('session');
const USER = arg('user', 'probe');
const PASS = arg('pass');
const OUT = arg('out');
assert.ok(SID && PASS, 'need --session and --pass');
const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright');

/** The transcript holds 60 typed messages and 7 notes from another chat. */
const OWN_MESSAGES = 60;

const browser = await chromium.launch();
const open = async (options) => {
  const context = await browser.newContext({ deviceScaleFactor: 2, timezoneId: 'America/Denver', ...options });
  const page = await context.newPage();
  await page.goto(`${B}/`);
  await page.locator('input').nth(0).fill(USER);
  await page.locator('input[type="password"]').fill(PASS);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await page.waitForTimeout(3000);
  await page.goto(`${B}/session/${SID}`);
  await page.getByTestId('chat-timeline').waitFor({ state: 'attached', timeout: 20_000 });
  // The list of messages arrives a moment after the transcript.
  await page.waitForTimeout(3000);
  return page;
};
const shot = async (page, name) => { if (OUT) await page.screenshot({ path: `${OUT}/${name}.png` }); };

const rowState = (page, needle) => page.evaluate((text) => {
  const pane = document.querySelector('.chat-messages-pane');
  const row = [...pane.querySelectorAll('[data-message-timestamp]')].find((element) => element.textContent.includes(text));
  if (!row) return 'not rendered';
  const a = row.getBoundingClientRect();
  const b = pane.getBoundingClientRect();
  return a.top >= b.top && a.bottom <= b.bottom ? 'on screen' : 'off screen';
}, needle);

const overlapsTab = (page, testId) => page.evaluate((id) => {
  const tab = document.querySelector('button[aria-label="Open settings panel"]');
  const target = document.querySelector(`[data-testid="${id}"]`);
  if (!tab || !target) return null;
  const a = tab.getBoundingClientRect();
  const b = target.getBoundingClientRect();
  return Math.min(a.right, b.right) > Math.max(a.left, b.left) && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top);
}, testId);

// Desktop.
let page = await open({ viewport: { width: 1400, height: 900 } });
assert.equal(await page.getByTestId('chat-timeline-mark').count(), OWN_MESSAGES, 'one mark per typed message, none for notes');
assert.equal(await overlapsTab(page, 'chat-timeline-track'), false, 'the tab covers the rail');
await shot(page, 'probe-01-closed');

const track = await page.getByTestId('chat-timeline-track').boundingBox();
const markY = await page.getByTestId('chat-timeline-mark').nth(8)
  .evaluate((element) => element.getBoundingClientRect().top + element.getBoundingClientRect().height / 2);
await page.mouse.move(track.x + track.width / 2, markY);
await page.waitForTimeout(300);
assert.match(await page.getByTestId('chat-timeline-preview').innerText(), /Message 9: please/);
await shot(page, 'probe-02-hover');
await page.mouse.move(700, 400);

await page.getByRole('button', { name: 'Show your messages' }).last().click();
await page.getByTestId('chat-timeline-list').waitFor();
assert.equal(await overlapsTab(page, 'chat-timeline-list'), false, 'the tab covers the list');
assert.equal(await rowState(page, 'Message 1: please'), 'not rendered', 'message 1 must start out unloaded');
await page.getByTestId('chat-timeline-list').getByRole('button', { name: /Message 1: please/ }).click();
await page.waitForTimeout(3000);
assert.equal(await rowState(page, 'Message 1: please'), 'on screen', 'the click did not reach message 1');
await shot(page, 'probe-03-after-click');
await page.context().close();

// Phone: the rail is hidden; the list opens from the button by the export menu.
page = await open({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
assert.equal(await page.getByTestId('chat-timeline-track').isVisible(), false);
await page.getByRole('button', { name: 'Show your messages' }).first().tap();
await page.getByTestId('chat-timeline-list').waitFor();
assert.equal(await overlapsTab(page, 'chat-timeline-list'), false, 'the tab covers the phone list');
await shot(page, 'probe-04-phone-list');
const item = page.getByTestId('chat-timeline-list').getByRole('button', { name: /Message 2: please/ });
await item.scrollIntoViewIfNeeded();
await item.tap();
await page.waitForTimeout(3000);
assert.equal(await rowState(page, 'Message 2: please'), 'on screen', 'the tap did not reach message 2');
await shot(page, 'probe-05-phone-after-tap');

await browser.close();
console.log('chat timeline probe: all checks passed');

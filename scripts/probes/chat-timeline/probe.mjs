// Browser probe for the chat timeline, against a running CloudCLI that has
// indexed a transcript from make-transcript.mjs. It checks the marks, the
// hover preview, a click on a message whose page is not loaded, the phone
// list, that the quick-settings tab covers neither the rail nor the list, the
// rail's zoom and its labels, the list's width and text size, the zoom a chat
// opens on, and the amber marks of notes from other chats.
// Exits non-zero on the first failed check.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs node probe.mjs \
//     --base http://127.0.0.1:3995 --user probe --pass ... --session <id> [--turns 60] [--out <screenshot dir>]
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

/** Typed messages in the transcript (make-transcript.mjs's TURNS); it also holds notes from another chat. */
const OWN_MESSAGES = Number(arg('turns', '60'));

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

const markGaps = (page) => page.evaluate(() => {
  const tops = [...document.querySelectorAll('[data-testid="chat-timeline-mark"]')].map((m) => m.getBoundingClientRect().top).sort((a, b) => a - b);
  const gaps = tops.slice(1).map((top, i) => top - tops[i]).sort((a, b) => a - b);
  return { count: tops.length, median: gaps[Math.floor(gaps.length / 2)] ?? Infinity };
});

// Desktop.
let page = await open({ viewport: { width: 1400, height: 900 } });
const timelineZoom = async () => Number(await page.getByTestId('chat-timeline').getAttribute('data-zoom'));
// A long chat opens on its newest messages with room between the marks.
const opening = await markGaps(page);
assert.ok(await timelineZoom() > 1, `a long chat opens zoomed (zoom ${await timelineZoom()})`);
assert.ok(opening.median >= 18, `marks open about 20px apart (median ${opening.median}px)`);
await shot(page, 'probe-00-default-zoom');
await page.getByRole('button', { name: 'Show the whole conversation' }).click();
await page.waitForTimeout(300);
const ownMarks = page.locator('[data-testid="chat-timeline-mark"][data-source="own"]');
const peerMarks = page.locator('[data-testid="chat-timeline-mark"][data-source="peer"]');
// A dense rail draws marks closer than 3px as one.
if (OWN_MESSAGES <= 60) assert.equal(await ownMarks.count(), OWN_MESSAGES, 'one mark per typed message');
else assert.ok(await ownMarks.count() > 0 && await ownMarks.count() <= OWN_MESSAGES);
assert.ok(await peerMarks.count() > 0, 'notes from other chats have marks');
assert.match(await peerMarks.first().getAttribute('class'), /amber/, 'notes from other chats are amber');
assert.equal(await overlapsTab(page, 'chat-timeline-track'), false, 'the tab covers the rail');
await shot(page, 'probe-01-closed');

const track = await page.getByTestId('chat-timeline-track').boundingBox();
const markY = await ownMarks.nth(8)
  .evaluate((element) => element.getBoundingClientRect().top + element.getBoundingClientRect().height / 2);
await page.mouse.move(track.x + track.width / 2, markY);
await page.waitForTimeout(300);
// On a dense rail nearby marks share one element, so the ninth mark is message 9 only on a sparse one.
assert.match(await page.getByTestId('chat-timeline-preview').innerText(), OWN_MESSAGES <= 60 ? /Message 9: please/ : /Message \d+: please/);
await shot(page, 'probe-02-hover');
const peerY = await peerMarks.last().evaluate((element) => element.getBoundingClientRect().top + element.getBoundingClientRect().height / 2);
await page.mouse.move(track.x + track.width / 2, peerY);
await page.waitForTimeout(300);
assert.match(await page.getByTestId('chat-timeline-preview').innerText(), /^From /, 'the preview of a note names its sender');
await shot(page, 'probe-02b-hover-note');
await page.mouse.move(700, 400);

await page.getByRole('button', { name: 'Show your messages' }).last().click();
await page.getByTestId('chat-timeline-list').waitFor();
assert.equal(await overlapsTab(page, 'chat-timeline-list'), false, 'the tab covers the list');
const noteRow = page.getByTestId('chat-timeline-list').locator('li').filter({ has: page.locator('[data-source="peer"]') }).first();
assert.match(await noteRow.innerText(), /^From /, 'a note\'s list row names its sender');
assert.equal(await rowState(page, 'Message 1: please'), 'not rendered', 'message 1 must start out unloaded');
await page.getByTestId('chat-timeline-list').getByRole('button', { name: /Message 1: please/ }).click();
await page.waitForTimeout(3000);
assert.equal(await rowState(page, 'Message 1: please'), 'on screen', 'the click did not reach message 1');
await shot(page, 'probe-03-after-click');
await page.context().close();

// Zoom: wheel, labels, buttons, and the list's size, which a reload keeps.
page = await open({ viewport: { width: 1400, height: 900 } });
const timeline = page.getByTestId('chat-timeline');
const zoomOf = async () => Number(await timeline.getAttribute('data-zoom'));
const startOf = async () => Number(await timeline.getAttribute('data-view-start'));
const defaultZoom = await zoomOf();
assert.ok(defaultZoom > 1, 'a long chat opens zoomed');
// From the whole conversation, a wheel up zooms in.
await page.getByRole('button', { name: 'Show the whole conversation' }).click();
const rail = await page.getByTestId('chat-timeline-track').boundingBox();
await page.mouse.move(rail.x + rail.width / 2, rail.y + rail.height * 0.4);
await page.mouse.wheel(0, -350);
await page.waitForTimeout(400);
const zoomed = await zoomOf();
assert.ok(zoomed > 1, `a wheel up zooms in (zoom ${zoomed})`);
assert.ok(await page.getByTestId('chat-timeline-label').count() > 0, 'a zoomed rail under the pointer has labels');
await shot(page, 'probe-06-zoomed');
const startBefore = await startOf();
await page.mouse.wheel(0, 200);
await page.waitForTimeout(300);
assert.equal(await zoomOf(), zoomed, 'a plain wheel does not change the zoom');
assert.notEqual(await startOf(), startBefore, 'a plain wheel scrolls the zoomed rail');
await page.keyboard.down('Control');
await page.mouse.wheel(0, 40);
await page.keyboard.up('Control');
await page.waitForTimeout(300);
const zoomedOut = await zoomOf();
assert.ok(zoomedOut < zoomed && zoomedOut > 1, `Ctrl+wheel zooms out (zoom ${zoomed} -> ${zoomedOut})`);

const label = page.getByTestId('chat-timeline-label').filter({ hasText: /Message \d+:/ }).first();
const labelMessage = /Message \d+:/.exec(await label.innerText())?.[0];
await label.click();
await page.waitForTimeout(3000);
assert.equal(await rowState(page, `${labelMessage} please`), 'on screen', `the label click did not reach ${labelMessage}`);

await page.mouse.move(700, 450);
await page.getByRole('button', { name: 'Show the whole conversation' }).click();
assert.equal(await zoomOf(), 1);
await page.getByRole('button', { name: 'Zoom in' }).click();
await page.getByRole('button', { name: 'Zoom in' }).click();
assert.equal(await zoomOf(), 4, 'two presses of + zoom to 4x');
assert.equal(await overlapsTab(page, 'chat-timeline-track'), false, 'the tab covers the zoomed rail');

await page.getByRole('button', { name: 'Show your messages' }).last().click();
const list = page.getByTestId('chat-timeline-list');
await list.waitFor();
assert.equal(await page.getByTestId('chat-timeline-labels').count(), 0, 'labels show behind the open list');
const edge = await page.getByTestId('chat-timeline-list-resize').boundingBox();
await page.mouse.move(edge.x + edge.width / 2, edge.y + 100);
await page.mouse.down();
await page.mouse.move(edge.x - 200, edge.y + 100, { steps: 6 });
await page.mouse.up();
await page.getByRole('button', { name: 'Larger text' }).click();
const width = Math.round((await list.boundingBox()).width);
assert.ok(width >= 500, `dragging the edge widens the list (${width}px)`);
assert.equal(await overlapsTab(page, 'chat-timeline-list'), false, 'the tab covers the wide list');
await shot(page, 'probe-07-list-wide');
await page.reload();
await page.getByTestId('chat-timeline').waitFor({ state: 'attached', timeout: 20_000 });
await page.waitForTimeout(3000);
assert.ok(Math.abs(await zoomOf() - defaultZoom) < 0.05, 'a reload opens on the default zoom again');
await page.getByRole('button', { name: 'Show your messages' }).last().click();
await list.waitFor();
assert.equal(Math.round((await list.boundingBox()).width), width, 'the list width survives a reload');
assert.equal(await list.locator('ul').evaluate((element) => element.style.fontSize), '13px', 'the text size survives a reload');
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

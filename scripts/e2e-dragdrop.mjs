// e2e-dragdrop.mjs — drives the real drag-and-drop move (HomePage.js +
// deckDragDrop.js) in headless Edge: sign in → create two classes + a deck
// through the actual UI → simulate a mouse drag from one class section to
// the other with synthetic PointerEvents (the CDP harness has no OS-level
// input, but dispatching PointerEvent from in-page JS exercises the exact
// same listeners a real drag would) → verify the deck landed in the target
// class via the normal moveToClass write → clean up.
//
//   1. `npm run dev` must already be running on :5173
//   2. node scripts/e2e-dragdrop.mjs
//
// Screenshots land in %TEMP%\sb2-shots\.

import { launchBrowser, signIn, sleep } from './lib/cdp.mjs';

const browser = await launchBrowser();
try {
  console.log('Signing in as test account…');
  await signIn(browser);
  await browser.waitFor('[data-new-sem], #sem-tabs', 20000);

  console.log('Creating semester + two classes + one deck…');
  await browser.click('[data-new-sem]');
  await browser.waitFor('#dlg-input');
  await browser.click('.modal-box .btn-primary'); // suggested name pre-filled
  await browser.waitFor('#sem-tabs');

  async function createClass(name, swatchIndex) {
    await browser.click('[data-new-class]');
    await browser.waitFor('#dlg-cname');
    await browser.type('#dlg-cname', name);
    await browser.evaluate(`document.querySelectorAll('.swatch')[${swatchIndex}].click()`);
    await browser.click('.modal-box .btn-primary');
    await sleep(200);
  }
  await createClass('DnD A', 1);
  await createClass('DnD B', 3);
  await browser.waitFor('.class-section[data-class-id]');

  console.log('Creating a deck in DnD A…');
  await browser.evaluate(`
    [...document.querySelectorAll('.class-section')]
      .find((s) => s.querySelector('h3').textContent === 'DnD A')
      .querySelector('[data-new-deck]').click()
  `);
  await browser.waitFor('#dlg-input');
  await browser.type('#dlg-input', 'Drag Me');
  await browser.click('.modal-box .btn-primary');
  await browser.waitFor('.deck-card');
  await sleep(300);
  await browser.shot('dnd-before.png');

  console.log('Simulating a mouse drag from DnD A onto DnD B…');
  const moved = await browser.evaluate(`(async () => {
    const sections = [...document.querySelectorAll('.class-section')];
    const sectionA = sections.find((s) => s.querySelector('h3').textContent === 'DnD A');
    const sectionB = sections.find((s) => s.querySelector('h3').textContent === 'DnD B');
    const card = sectionA.querySelector('.deck-card[data-deck-open]');
    const deckId = card.dataset.deckOpen;

    const rA = card.getBoundingClientRect();
    const rB = sectionB.getBoundingClientRect();
    const startX = rA.left + rA.width / 2, startY = rA.top + rA.height / 2;
    const endX = rB.left + rB.width / 2, endY = rB.top + Math.min(30, rB.height / 2);

    const fire = (type, x, y) => card.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse',
      button: 0, clientX: x, clientY: y,
    }));
    // dispatchEvent on the card for pointerdown is right (that's where the
    // listener lives), but pointermove/pointerup are document-level in the
    // real app, so target document for those — matching the production
    // listener attachment in deckDragDrop.js.
    const fireDoc = (type, x, y) => document.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse',
      button: 0, clientX: x, clientY: y,
    }));

    fire('pointerdown', startX, startY);
    // Step toward the target in a few hops, crossing the drag threshold
    // immediately and ending inside DnD B's section.
    const steps = 6;
    for (let i = 1; i <= steps; i++) {
      const x = startX + (endX - startX) * (i / steps);
      const y = startY + (endY - startY) * (i / steps);
      fireDoc('pointermove', x, y);
      await new Promise((r) => setTimeout(r, 16));
    }
    fireDoc('pointerup', endX, endY);
    await new Promise((r) => setTimeout(r, 400)); // let the optimistic move + re-render settle
    return deckId;
  })()`);

  await sleep(400);
  await browser.shot('dnd-after.png');

  const landedInB = await browser.evaluate(`(() => {
    const sectionB = [...document.querySelectorAll('.class-section')]
      .find((s) => s.querySelector('h3').textContent === 'DnD B');
    return Boolean(sectionB.querySelector('.deck-card[data-deck-open="${moved}"]'));
  })()`);
  const leftA = await browser.evaluate(`(() => {
    const sectionA = [...document.querySelectorAll('.class-section')]
      .find((s) => s.querySelector('h3').textContent === 'DnD A');
    return !sectionA.querySelector('.deck-card[data-deck-open="${moved}"]');
  })()`);

  if (!landedInB || !leftA) {
    throw new Error(`Drag did not move the deck — landedInB=${landedInB} leftA=${leftA}`);
  }
  console.log('✓ Deck moved from DnD A to DnD B via simulated pointer drag.');

  console.log('Verifying same-class drop is a no-op…');
  const noopStillInB = await browser.evaluate(`(async () => {
    const sectionB = [...document.querySelectorAll('.class-section')]
      .find((s) => s.querySelector('h3').textContent === 'DnD B');
    const card = sectionB.querySelector('.deck-card[data-deck-open]');
    const r = card.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const fire = (type, cx, cy, target) => target.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 2, pointerType: 'mouse',
      button: 0, clientX: cx, clientY: cy,
    }));
    fire('pointerdown', x, y, card);
    fire('pointermove', x + 20, y + 10, document); // past the threshold, still inside DnD B
    fire('pointerup', x + 20, y + 10, document);
    await new Promise((r2) => setTimeout(r2, 300));
    return Boolean(sectionB.querySelector('.deck-card[data-deck-open="${moved}"]'));
  })()`);
  if (!noopStillInB) throw new Error('A same-class drop unexpectedly moved the deck');
  console.log('✓ Dropping back on the same class is a no-op.');

  console.log('Cleaning up…');
  await browser.click('[data-sem-menu]');
  await browser.waitFor('.menu-pop');
  await browser.evaluate(`[...document.querySelectorAll('.menu-item')]
    .find((b) => b.textContent.includes('Delete')).click()`);
  await browser.waitFor('.modal-box [data-ok]');
  await browser.click('.modal-box [data-ok]');
  await browser.waitFor('[data-new-sem]');
  await sleep(1500); // let the tombstones flush to Supabase
  console.log('Done — test account left empty.');
} finally {
  browser.close();
}

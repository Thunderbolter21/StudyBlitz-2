// deckDragDrop.js — press-to-drag a deck card between class sections on
// the semester page. Pointer Events only (works for mouse, touch, pen —
// the HTML5 drag API doesn't fire on phones). "Move to another class" in
// the ⋯ menu stays the keyboard/accessible path; this is a convenience
// layered on top, and it goes through the exact same write
// (dragDropLogic.moveDeckToClass → repos.decks.moveToClass), so a move
// made this way syncs identically to one made from the menu.
//
// Call attachDeckDragDrop() again after every re-render — outlet.innerHTML
// is replaced wholesale each time (same pattern as the rest of HomePage's
// `wire()`), so old listeners die with their nodes; nothing to detach.

import { MOUSE_DRAG_THRESHOLD, TOUCH_HOLD_MS, pastMouseThreshold, resolveDropTarget, moveDeckToClass } from './dragDropLogic.js';
import { showToast } from './toast.js';

const EDGE_ZONE = 72;      // px from the viewport top/bottom that triggers auto-scroll
const SCROLL_SPEED = 14;   // px per auto-scroll animation frame
const SCROLL_INTENT = 6;   // px of vertical touch movement, pre-hold, that means "scrolling"

const reducedMotion = () =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// `getClassName(classId)` resolves a class id to its display name for the
// toast/announcement after a successful move.
export function attachDeckDragDrop({ outlet, repos, getClassName }) {
  let dragInProgress = false;

  for (const card of outlet.querySelectorAll('.deck-card[data-deck-open]')) {
    card.addEventListener('pointerdown', (e) => {
      if (dragInProgress) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return; // left button only
      if (e.target.closest('.icon-btn')) return; // the ⋯ menu, not a drag
      startPendingDrag(e, card);
    });
  }

  function startPendingDrag(downEvent, card) {
    const deckId = card.dataset.deckOpen;
    const sourceSection = card.closest('.class-section');
    const sourceClassId = sourceSection?.dataset.classId;
    if (!sourceClassId) return;

    const pointerId = downEvent.pointerId;
    const pointerType = downEvent.pointerType;
    const startX = downEvent.clientX;
    const startY = downEvent.clientY;
    let lastY = startY;
    let started = false;
    let holdTimer = null;
    let ghost = null;
    let hoveredSection = null;
    let scrollDir = 0;
    let scrollRaf = null;

    const reduceMotion = reducedMotion();

    function beginDrag() {
      started = true;
      dragInProgress = true;
      document.body.classList.add('dnd-active');
      card.classList.add('drag-source');
      ghost = makeGhost(card, reduceMotion);
      if (pointerType !== 'mouse') pulseLiftCue(ghost);
      try { navigator.vibrate?.(10); } catch { /* unsupported — purely a bonus cue */ }
    }

    function onMove(ev) {
      if (ev.pointerId !== pointerId) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;

      if (!started) {
        if (pointerType === 'mouse' || pointerType === 'pen') {
          if (pastMouseThreshold(dx, dy)) beginDrag();
        } else if (Math.abs(ev.clientY - lastY) > SCROLL_INTENT) {
          // Vertical movement before the hold fired reads as "scrolling the
          // page", not "dragging the card" — pass the motion through
          // manually (touch-action is disabled on the card, see CSS).
          window.scrollBy(0, lastY - ev.clientY);
          lastY = ev.clientY;
          clearTimeout(holdTimer);
          endSession();
        }
        return;
      }

      ev.preventDefault();
      moveGhost(ghost, dx, dy, reduceMotion);
      updateHover(ev.clientX, ev.clientY);
      updateAutoScroll(ev.clientY);
    }

    function updateHover(x, y) {
      const el = document.elementFromPoint(x, y);
      const section = el?.closest('.class-section') || null;
      if (section === hoveredSection) return;
      hoveredSection?.classList.remove('drop-hover');
      hoveredSection = section;
      hoveredSection?.classList.add('drop-hover');
    }

    function updateAutoScroll(clientY) {
      if (clientY < EDGE_ZONE) scrollDir = -1;
      else if (clientY > window.innerHeight - EDGE_ZONE) scrollDir = 1;
      else scrollDir = 0;
      if (scrollDir && !scrollRaf) scrollRaf = requestAnimationFrame(scrollTick);
    }
    function scrollTick() {
      scrollRaf = null;
      if (!scrollDir || !started) return;
      window.scrollBy(0, scrollDir * SCROLL_SPEED);
      scrollRaf = requestAnimationFrame(scrollTick);
    }

    async function onUp(ev) {
      if (ev.pointerId !== pointerId) return;
      endSession();
      if (!started) return;
      // The browser still fires a native "click" on this card right after
      // pointerup even though we just dragged it — flag it (synchronously,
      // before anything async below) so HomePage's click handler can
      // swallow that one click instead of launching the quiz.
      card.dataset.dragMoved = '1';

      const targetClassId = hoveredSection?.dataset.classId || null;
      hoveredSection?.classList.remove('drop-hover');
      ghost?.remove();
      scrollDir = 0;

      const targetId = resolveDropTarget(sourceClassId, targetClassId);
      if (!targetId) { card.classList.remove('drag-source'); return; } // same class / dropped nowhere

      const result = await moveDeckToClass(repos, deckId, targetId);
      if (!result.ok) {
        card.classList.remove('drag-source');
        showToast('⚠ ' + result.error);
        return;
      }
      relocateCardOptimistically(card, hoveredSection, reduceMotion);
      showToast(`${deckTitle(card)} moved to ${getClassName(targetId) || 'the new class'}`);
    }

    function onCancel(ev) {
      if (ev.pointerId !== pointerId) return;
      endSession();
      if (started) {
        hoveredSection?.classList.remove('drop-hover');
        ghost?.remove();
        card.classList.remove('drag-source');
      }
    }

    function onKeydown(ev) {
      if (ev.key !== 'Escape' || !started) return;
      hoveredSection?.classList.remove('drop-hover');
      ghost?.remove();
      card.classList.remove('drag-source');
      endSession();
    }

    function endSession() {
      dragInProgress = false;
      clearTimeout(holdTimer);
      if (scrollRaf) cancelAnimationFrame(scrollRaf);
      scrollDir = 0;
      document.body.classList.remove('dnd-active');
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onCancel);
      document.removeEventListener('keydown', onKeydown);
    }

    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
    document.addEventListener('keydown', onKeydown);

    if (pointerType === 'touch') {
      holdTimer = setTimeout(beginDrag, TOUCH_HOLD_MS);
    }
  }
}

function deckTitle(card) {
  return card.querySelector('.deck-title')?.textContent || 'Deck';
}

function makeGhost(card, reduceMotion) {
  const rect = card.getBoundingClientRect();
  const ghost = card.cloneNode(true);
  ghost.classList.add('drag-ghost');
  if (reduceMotion) ghost.classList.add('no-tilt');
  ghost.removeAttribute('tabindex');
  ghost.style.position = 'fixed';
  ghost.style.left = `${rect.left}px`;
  ghost.style.top = `${rect.top}px`;
  ghost.style.width = `${rect.width}px`;
  ghost.style.margin = '0';
  ghost.style.pointerEvents = 'none';
  document.body.appendChild(ghost);
  return ghost;
}

function moveGhost(ghost, dx, dy, reduceMotion) {
  if (!ghost) return;
  const tilt = reduceMotion ? '' : ' rotate(-3deg) scale(1.03)';
  ghost.style.transform = `translate(${dx}px, ${dy}px)${tilt}`;
}

function pulseLiftCue(ghost) {
  ghost.classList.add('drag-lift-cue');
  ghost.addEventListener('animationend', () => ghost.classList.remove('drag-lift-cue'), { once: true });
}

// Moves the REAL card node into its new class's grid right away (rather
// than waiting for the next full data-driven re-render) so the drop feels
// instant, then plays a short "landed" animation. The data event this
// triggers re-renders the page moments later with identical markup, so
// there's no visible jump — this just removes the lag before that happens.
function relocateCardOptimistically(card, targetSection, reduceMotion) {
  card.classList.remove('drag-source');
  if (!targetSection) return;
  let grid = targetSection.querySelector('.deck-grid');
  if (!grid) {
    grid = document.createElement('div');
    grid.className = 'deck-grid';
    targetSection.querySelector('.class-dropzone')?.replaceWith(grid);
  }
  grid.appendChild(card);
  if (!reduceMotion) {
    card.classList.add('deck-landed');
    card.addEventListener('animationend', () => card.classList.remove('deck-landed'), { once: true });
  }
}

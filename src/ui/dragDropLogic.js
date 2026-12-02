// dragDropLogic.js — the decisions behind dragging a deck card onto a class
// section, kept DOM-free so they're directly unit-testable. The pointer
// wiring (ghost card, auto-scroll, highlighting) lives in deckDragDrop.js.

// How far (px) the pointer must move before a mouse/pen press becomes a
// drag instead of a click.
export const MOUSE_DRAG_THRESHOLD = 6;
// How long (ms) a touch must be held still before it becomes a drag.
export const TOUCH_HOLD_MS = 350;

export function pastMouseThreshold(dx, dy) {
  return dx * dx + dy * dy > MOUSE_DRAG_THRESHOLD * MOUSE_DRAG_THRESHOLD;
}

// What a drop means: null when it's not a move — dropped outside every
// class section, or back onto the class the deck already lives in (that
// includes an empty class someone is dropping into from itself, which can't
// happen, but mainly covers the plain "same class" no-op).
export function resolveDropTarget(sourceClassId, targetClassId) {
  if (!targetClassId || targetClassId === sourceClassId) return null;
  return targetClassId;
}

// The ONE write for an actual move — the same repo call behind "Move to
// another class", so dragging and the menu behave identically on every
// device and go through the normal outbox. Never throws: the caller reads
// `.ok` to decide whether to roll the card back to where it started.
export async function moveDeckToClass(repos, deckId, classId) {
  try {
    await repos.decks.moveToClass(deckId, classId);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || 'Could not move the deck — try again.' };
  }
}

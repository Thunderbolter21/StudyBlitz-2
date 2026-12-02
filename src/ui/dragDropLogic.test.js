import { describe, it, expect } from 'vitest';
import {
  pastMouseThreshold, resolveDropTarget, moveDeckToClass, MOUSE_DRAG_THRESHOLD,
} from './dragDropLogic.js';

describe('pastMouseThreshold', () => {
  it('stays false for small movement — a plain click must still launch the quiz', () => {
    expect(pastMouseThreshold(2, 1)).toBe(false);
    expect(pastMouseThreshold(0, 0)).toBe(false);
  });

  it('flips true once the pointer has moved past the threshold', () => {
    expect(pastMouseThreshold(MOUSE_DRAG_THRESHOLD + 1, 0)).toBe(true);
    expect(pastMouseThreshold(0, MOUSE_DRAG_THRESHOLD + 1)).toBe(true);
  });

  it('is exceeded by diagonal movement even if neither axis alone would trip it', () => {
    // 5² + 5² = 50 > 36 (threshold²) even though 5 < 6 on each axis alone.
    expect(pastMouseThreshold(5, 5)).toBe(true);
  });
});

describe('resolveDropTarget', () => {
  it('is a no-op when dropped back on the deck\'s own class', () => {
    expect(resolveDropTarget('class-a', 'class-a')).toBeNull();
  });

  it('is a no-op when dropped outside any class section', () => {
    expect(resolveDropTarget('class-a', null)).toBeNull();
    expect(resolveDropTarget('class-a', undefined)).toBeNull();
  });

  it('resolves to the target class id for a real move', () => {
    expect(resolveDropTarget('class-a', 'class-b')).toBe('class-b');
  });

  it('accepts an empty class as a valid target — deck count never factors in', () => {
    // The logic only ever sees class ids; whether the target class has zero
    // decks is a rendering concern, not a drop-resolution one.
    expect(resolveDropTarget('class-a', 'empty-class-id')).toBe('empty-class-id');
  });
});

describe('moveDeckToClass', () => {
  it('calls the exact same write "Move to another class" uses', async () => {
    const calls = [];
    const repos = { decks: { moveToClass: async (deckId, classId) => calls.push([deckId, classId]) } };
    const result = await moveDeckToClass(repos, 'deck-1', 'class-b');
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([['deck-1', 'class-b']]);
  });

  it('rolls back on a failed write instead of throwing, so the UI can snap the card back', async () => {
    const repos = { decks: { moveToClass: async () => { throw new Error('IndexedDB quota exceeded'); } } };
    const result = await moveDeckToClass(repos, 'deck-1', 'class-b');
    expect(result.ok).toBe(false);
    expect(result.error).toBe('IndexedDB quota exceeded');
  });

  it('falls back to a friendly message when the error has none', async () => {
    const repos = { decks: { moveToClass: async () => { throw new Error(); } } };
    const result = await moveDeckToClass(repos, 'deck-1', 'class-b');
    expect(result).toEqual({ ok: false, error: 'Could not move the deck — try again.' });
  });
});

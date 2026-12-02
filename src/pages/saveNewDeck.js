// saveNewDeck.js — the write orchestration behind "save a freshly built deck
// into a class". Kept DOM-free (the class picker is injected as `pickClass`)
// so the ordering + cancel + failure guarantees can be unit-tested directly.
//
// The ONE rule that matters here: when the user chose to create a brand-new
// class, create the CLASS before the DECK. Both go through the normal repo
// writes (so both land in the outbox and sync), and because the class row is
// enqueued first it replays before the deck on reconnect — the deck never
// references a class that doesn't exist yet.

// Orchestrate the save. `pickClass` resolves one of:
//   null                        → user cancelled; NOTHING is written and the
//                                 caller keeps the generated questions.
//   string                      → an existing class id.
//   { newClass: {semesterId, name, color} }
//                               → create that class first, then use its id.
// Returns the new deck id, or null when cancelled. Throws if a write fails —
// the caller catches it, keeps the generated questions, and shows an error.
export async function saveNewDeckWithClass({ repos, deckFields, questions, pickClass }) {
  const choice = await pickClass();
  if (!choice) return null; // cancelled anywhere in the picker → keep the deck

  let classId;
  if (choice.newClass) {
    // Class FIRST — see the file header. If this throws (e.g. offline write
    // error) we bail before creating the deck, so the user never loses their
    // generated questions to a half-finished save.
    const cls = await repos.classes.create(choice.newClass);
    classId = cls.id;
  } else {
    classId = choice; // an existing class id (string)
  }

  const deck = await repos.decks.create({ classId, ...deckFields });
  await repos.questions.createMany(deck.id, questions);
  return deck.id;
}

// Reentrancy guard for click handlers: while a call is in flight, repeat
// calls return the SAME promise instead of starting a second run. A
// double-click of "Save" (or the create-class Confirm) therefore creates the
// class and deck exactly once. The lock clears when the run settles, so the
// button works again afterwards.
export function once(fn) {
  let inflight = null;
  return (...args) => {
    if (inflight) return inflight;
    inflight = Promise.resolve()
      .then(() => fn(...args))
      .finally(() => { inflight = null; });
    return inflight;
  };
}

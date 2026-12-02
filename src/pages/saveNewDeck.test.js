// saveNewDeck.test.js — the "save a freshly built deck into a (maybe new)
// class" orchestration. Exercises the ordering + cancel + failure + double
// click guarantees against the REAL repositories/sync (via the device
// harness), plus one stubbed-repo case for a write that fails.

import { describe, it, expect, beforeEach } from 'vitest';
import { createMockServer } from '../data/testing/mock-supabase.js';
import { makeDevice, createWallClock } from '../data/testing/make-device.js';
import { saveNewDeckWithClass, once } from './saveNewDeck.js';

const USER = '33333333-3333-4333-8333-333333333333';
const QUESTIONS = [{ q: 'Q1', type: 'mc', opts: ['a', 'b', 'c', 'd'], ans: 0 },
                   { q: 'Q2', type: 'free-response', ans: ['x'] }];
const DECK_FIELDS = { name: 'Chapter 4', generationInstructions: '', generationNotes: '', generationCount: 1 };

let server, clock, n;
beforeEach(() => {
  server = createMockServer();
  clock = createWallClock();
  n = 0;
});
const newDevice = () => makeDevice({ server, userId: USER, clock, name: `s${++n}` });

describe('saveNewDeckWithClass', () => {
  it('creates the class BEFORE the deck when making a new one', async () => {
    const a = await newDevice();
    await a.settle();
    const sem = await a.repos.semesters.create('Fall 2026');

    const deckId = await saveNewDeckWithClass({
      repos: a.repos,
      deckFields: DECK_FIELDS,
      questions: QUESTIONS,
      pickClass: async () => ({ newClass: { semesterId: sem.id, name: 'ACC 210', color: 'var(--class-3)' } }),
    });

    const deck = await a.repos.decks.get(deckId);
    const cls = await a.repos.classes.get(deck.classId);
    expect(cls.name).toBe('ACC 210');
    expect(cls.semesterId).toBe(sem.id);
    // The class row was stamped before the deck row (strictly-increasing
    // clock) — proving it is created, and so enqueued, first.
    expect(String(cls.createdAt) < String(deck.createdAt)).toBe(true);
    expect((await a.repos.questions.listByDeck(deckId)).length).toBe(2);
  });

  it('saves into an existing class when one is picked (string id)', async () => {
    const a = await newDevice();
    await a.settle();
    const sem = await a.repos.semesters.create('Fall 2026');
    const cls = await a.repos.classes.create({ semesterId: sem.id, name: 'MKT 300', color: 'var(--class-2)' });

    const deckId = await saveNewDeckWithClass({
      repos: a.repos, deckFields: DECK_FIELDS, questions: QUESTIONS,
      pickClass: async () => cls.id,
    });

    const deck = await a.repos.decks.get(deckId);
    expect(deck.classId).toBe(cls.id);
    // No extra class was created.
    expect((await a.repos.classes.list()).length).toBe(1);
  });

  it('cancel writes nothing and keeps the generated questions for retry', async () => {
    const a = await newDevice();
    await a.settle();
    await a.repos.semesters.create('Fall 2026');
    const generated = [...QUESTIONS];

    const result = await saveNewDeckWithClass({
      repos: a.repos, deckFields: DECK_FIELDS, questions: generated,
      pickClass: async () => null, // user dismissed the picker
    });

    expect(result).toBeNull();
    expect(await a.repos.classes.list()).toEqual([]);
    expect(await a.repos.decks.list()).toEqual([]);
    // The orchestrator never consumes the caller's array.
    expect(generated).toHaveLength(2);
  });

  it('a failed class creation never creates the deck (questions survive)', async () => {
    // Stub repos so the FIRST write (the class) fails. The deck/questions
    // writes must not run, and the error must propagate so the UI can keep
    // the generated questions and show a friendly message.
    const calls = { decks: 0, questions: 0 };
    const stubRepos = {
      classes: { create: async () => { throw new Error('offline write failed'); } },
      decks: { create: async () => { calls.decks++; return { id: 'should-not-happen' }; } },
      questions: { createMany: async () => { calls.questions++; } },
    };

    await expect(saveNewDeckWithClass({
      repos: stubRepos, deckFields: DECK_FIELDS, questions: QUESTIONS,
      pickClass: async () => ({ newClass: { semesterId: 's1', name: 'X', color: 'var(--class-1)' } }),
    })).rejects.toThrow('offline write failed');

    expect(calls.decks).toBe(0);
    expect(calls.questions).toBe(0);
  });

  it('replays class-before-deck after an offline save (fresh device sees both)', async () => {
    const a = await newDevice();
    await a.settle();
    const sem = await a.repos.semesters.create('Fall 2026');
    await a.sync.flush(); // semester reaches the server while online

    // Go offline and save a new deck into a brand-new class.
    a.online = false;
    const deckId = await saveNewDeckWithClass({
      repos: a.repos, deckFields: DECK_FIELDS, questions: QUESTIONS,
      pickClass: async () => ({ newClass: { semesterId: sem.id, name: 'BIO 101', color: 'var(--class-5)' } }),
    });
    const deck = await a.repos.decks.get(deckId);
    // Durable locally even offline.
    expect(await a.repos.classes.get(deck.classId)).toBeTruthy();

    // Reconnect and push.
    a.online = true;
    await a.sync.pullAll();
    await a.sync.flush();

    // A fresh device pulls everything and sees the class AND the deck in it.
    const b = await newDevice();
    await b.settle();
    const classesB = await b.repos.classes.listBySemester(sem.id);
    expect(classesB.map((c) => c.name)).toEqual(['BIO 101']);
    const decksB = await b.repos.decks.listByClass(classesB[0].id);
    expect(decksB.map((d) => d.id)).toEqual([deckId]);
    expect((await b.repos.questions.listByDeck(deckId)).length).toBe(2);
  });

  it('once() guards a double-click so only one class + deck are created', async () => {
    const a = await newDevice();
    await a.settle();
    const sem = await a.repos.semesters.create('Fall 2026');

    let pickCount = 0;
    const guardedSave = once(() => saveNewDeckWithClass({
      repos: a.repos, deckFields: DECK_FIELDS, questions: QUESTIONS,
      pickClass: async () => {
        pickCount++;
        await Promise.resolve(); // yield so both clicks overlap
        return { newClass: { semesterId: sem.id, name: 'HIST 200', color: 'var(--class-6)' } };
      },
    }));

    // Two rapid "clicks" before the first finishes.
    const [id1, id2] = await Promise.all([guardedSave(), guardedSave()]);

    expect(pickCount).toBe(1);        // the second click was a no-op
    expect(id1).toBe(id2);            // both callers got the same deck
    expect((await a.repos.classes.list()).length).toBe(1);
    expect((await a.repos.decks.list()).length).toBe(1);
  });
});

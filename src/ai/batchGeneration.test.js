// batchGeneration.test.js — splitting large requests into sequential
// batches, deduping across them, surviving a batch failure without losing
// earlier work, and respecting cancellation. Exercises the real API-call
// pipeline (generateQuestions → generateWithRetry → fetch) with a mocked
// global fetch, same style as generation.test.js.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { planBatches, dedupeAgainstSeen, runGenerationBatches, topUpShortfall } from './batchGeneration.js';

afterEach(() => vi.unstubAllGlobals());

// Builds `n` distinct, valid-shaped questions starting at `start` so stems
// are unique and easy to assert on ("Question 1?", "Question 2?", ...).
function makeQuestions(n, start = 1) {
  return Array.from({ length: n }, (_, i) => ({
    q: `Question ${start + i}?`, type: 'mc', cat: 'T',
    opts: ['a', 'b', 'c', 'd'], ans: 1, explain: 'e',
  }));
}

const okResponse = (questions) => ({
  ok: true,
  json: async () => ({ content: [{ type: 'text', text: JSON.stringify(questions) }], stop_reason: 'end_turn' }),
});
const apiErrorResponse = (status, type) => ({
  ok: false, status, text: async () => JSON.stringify({ error: { type } }),
});

const baseCtx = { apiKey: 'sk-test', model: 'claude-sonnet-5', hasUrls: false, baseParts: [], promptParams: { deckName: 'D' }, sleep: (ms) => Promise.resolve(ms) };

describe('planBatches', () => {
  it('40/15 -> 15, 15, 10', () => expect(planBatches(40)).toEqual([15, 15, 10]));
  it('100/15 -> seven batches ending in 10', () => {
    const batches = planBatches(100);
    expect(batches).toHaveLength(7);
    expect(batches).toEqual([15, 15, 15, 15, 15, 15, 10]);
  });
  it('15 or fewer stays a single batch', () => {
    expect(planBatches(15)).toEqual([15]);
    expect(planBatches(5)).toEqual([5]);
  });
});

describe('dedupeAgainstSeen', () => {
  it('drops a new question whose stem already exists (case/whitespace-insensitive)', () => {
    const existing = [{ q: 'What is X?' }];
    const incoming = [{ q: '  WHAT   IS   X?  ' }, { q: 'What is Y?' }];
    const fresh = dedupeAgainstSeen(incoming, existing);
    expect(fresh.map((q) => q.q)).toEqual(['What is Y?']);
  });

  it('also catches a repeat WITHIN the new batch itself', () => {
    const fresh = dedupeAgainstSeen([{ q: 'Same?' }, { q: 'same?' }, { q: 'Different?' }], []);
    expect(fresh).toHaveLength(2);
  });
});

describe('runGenerationBatches — merging, dedupe, and cancellation', () => {
  it('40 requested yields batches of 15/15/10 and merges to 40 total', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(okResponse(makeQuestions(15, 1)))
      .mockResolvedValueOnce(okResponse(makeQuestions(15, 16)))
      .mockResolvedValueOnce(okResponse(makeQuestions(10, 31)));
    vi.stubGlobal('fetch', fetchMock);

    const progress = [];
    const questions = await runGenerationBatches({
      ...baseCtx, batchSizes: planBatches(40),
      onProgress: (p) => progress.push(p),
    });

    expect(questions).toHaveLength(40);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(progress.map((p) => [p.from, p.to])).toEqual([[1, 15], [16, 30], [31, 40]]);
  });

  it('drops a duplicate stem returned by a later batch instead of double-counting it', async () => {
    const batch2WithDupe = [...makeQuestions(14, 16), { q: 'Question 1?', type: 'mc', opts: ['a', 'b', 'c', 'd'], ans: 0, explain: 'e' }];
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(okResponse(makeQuestions(15, 1)))
      .mockResolvedValueOnce(okResponse(batch2WithDupe));
    vi.stubGlobal('fetch', fetchMock);

    const questions = await runGenerationBatches({ ...baseCtx, batchSizes: [15, 15] });
    expect(questions).toHaveLength(29); // 15 + 14 unique (the dupe was dropped)
    expect(questions.filter((q) => q.q === 'Question 1?')).toHaveLength(1);
  });

  it('a middle batch failing keeps the earlier batch and reports where it stopped', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(okResponse(makeQuestions(15, 1)))
      .mockResolvedValue(apiErrorResponse(401, 'authentication_error')); // hopeless, no retry
    vi.stubGlobal('fetch', fetchMock);

    const err = await runGenerationBatches({ ...baseCtx, batchSizes: [15, 15, 10] }).catch((e) => e);
    expect(err.partialQuestions).toHaveLength(15);
    expect(err.failedBatchIndex).toBe(1);
  });

  it('resuming after a failure with existingQuestions/startIndex does not redo earlier batches', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(okResponse(makeQuestions(10, 31)));
    vi.stubGlobal('fetch', fetchMock);

    const partial = makeQuestions(30, 1); // batches 1+2 already "succeeded"
    const questions = await runGenerationBatches({
      ...baseCtx, batchSizes: [15, 15, 10], startIndex: 2, existingQuestions: partial,
    });
    expect(questions).toHaveLength(40);
    expect(fetchMock).toHaveBeenCalledTimes(1); // only the resumed batch ran
  });

  it('an already-aborted signal stops further batches before any call is made', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse(makeQuestions(15, 1)));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort();

    const err = await runGenerationBatches({
      ...baseCtx, batchSizes: [15, 15], signal: controller.signal,
    }).catch((e) => e);
    expect(err.isCancelled).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cancelling between batches stops the NEXT batch from starting', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn().mockResolvedValueOnce(okResponse(makeQuestions(15, 1)));
    vi.stubGlobal('fetch', fetchMock);

    const err = await runGenerationBatches({
      ...baseCtx, batchSizes: [15, 15, 10], signal: controller.signal,
      onProgress: ({ batchIndex }) => { if (batchIndex === 0) controller.abort(); },
    }).catch((e) => e);

    expect(err.isCancelled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1); // batch 1 ran, batch 2 never started
  });
});

describe('runGenerationBatches — truncation handling (requests of 15 or fewer behave as before, just fixed)', () => {
  it('a single-batch (<=15) truncated response retries once at half size, then succeeds', async () => {
    const truncatedResponse = {
      ok: true,
      json: async () => ({
        content: [{ type: 'text', text: JSON.stringify(makeQuestions(4, 1)) }],
        stop_reason: 'max_tokens',
      }),
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(truncatedResponse)
      .mockResolvedValueOnce(okResponse(makeQuestions(5, 1)));
    vi.stubGlobal('fetch', fetchMock);

    const statuses = [];
    const questions = await runGenerationBatches({
      ...baseCtx, batchSizes: [10], onStatus: (s) => statuses.push(s),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(questions).toHaveLength(5); // half of 10, rounded up
    expect(statuses.some((s) => /cut off/i.test(s))).toBe(true);
  });
});

describe('topUpShortfall', () => {
  it('generates exactly the shortfall and dedupes against what already exists', async () => {
    const existing = makeQuestions(8, 1);
    const fetchMock = vi.fn().mockResolvedValueOnce(okResponse(makeQuestions(2, 9)));
    vi.stubGlobal('fetch', fetchMock);

    const merged = await topUpShortfall({ ...baseCtx, existingQuestions: existing, shortfall: 2 });
    expect(merged).toHaveLength(10);
  });
});

// generation.test.js — retry/backoff behavior with a mocked fetch,
// friendly error mapping, prompt construction, and preset shape.

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  parseApiError, fetchWithRetry, generateWithRetry, buildPromptText, computeMaxTokensForBatch,
  sleepOrAbort, API_URL,
} from './generation.js';
import { BUILT_IN_PRESETS } from './presets.js';

afterEach(() => vi.unstubAllGlobals());

const apiResponse = (questions) => ({
  ok: true,
  json: async () => ({ content: [{ type: 'text', text: JSON.stringify(questions) }] }),
});
const apiResponseWithStop = (questions, stopReason, usage = { output_tokens: 8192 }) => ({
  ok: true,
  json: async () => ({
    content: [{ type: 'text', text: JSON.stringify(questions) }],
    stop_reason: stopReason,
    usage,
  }),
});
const apiError = (status, type, retryAfterHeader = null) => ({
  ok: false,
  status,
  headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? retryAfterHeader : null) },
  text: async () => JSON.stringify({ error: { type } }),
});
const MC = { q: 'Q?', type: 'mc', opts: ['a', 'b', 'c', 'd'], ans: 1, explain: 'e' };

// Collects requested sleep delays instead of actually waiting.
function fakeSleep(log) {
  return (ms) => { log.push(ms); return Promise.resolve(); };
}

describe('parseApiError', () => {
  it('maps known error types to friendly messages', () => {
    expect(parseApiError(529, JSON.stringify({ error: { type: 'overloaded_error' } })).message)
      .toMatch(/busy/);
    expect(parseApiError(401, JSON.stringify({ error: { type: 'authentication_error' } })).message)
      .toMatch(/key/i);
    expect(parseApiError(429, JSON.stringify({ error: { type: 'rate_limit_error' } })).message)
      .toMatch(/wait a moment/);
  });

  it('falls back to a generic message with the status code', () => {
    expect(parseApiError(500, 'not json').message).toMatch(/500/);
  });
});

describe('fetchWithRetry — 529 overload backoff (v1 behavior)', () => {
  it('backs off attempt*8s on overload, then succeeds', async () => {
    const sleeps = [];
    const statuses = [];
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(apiError(529, 'overloaded_error'))
      .mockResolvedValueOnce(apiError(529, 'overloaded_error'))
      .mockResolvedValueOnce(apiResponse([MC]));
    vi.stubGlobal('fetch', fetchMock);

    const resp = await fetchWithRetry(API_URL, {}, (s) => statuses.push(s), 3, fakeSleep(sleeps));
    expect(resp.ok).toBe(true);
    expect(sleeps).toEqual([8000, 16000]); // attempt 1 → 8s, attempt 2 → 16s
    expect(statuses[0]).toMatch(/retrying in 8s/);
    expect(statuses[1]).toMatch(/retrying in 16s/);
  });

  it('throws the friendly message immediately on a bad key (no retry)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(apiError(401, 'authentication_error'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchWithRetry(API_URL, {}, null, 3, fakeSleep([])))
      .rejects.toThrow(/key/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries network failures after 5s', async () => {
    const sleeps = [];
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(apiResponse([MC]));
    vi.stubGlobal('fetch', fetchMock);
    const resp = await fetchWithRetry(API_URL, {}, null, 3, fakeSleep(sleeps));
    expect(resp.ok).toBe(true);
    expect(sleeps).toEqual([5000]);
  });

  it('rethrows an aborted (cancelled) request immediately, without retrying', async () => {
    const abortErr = new DOMException('The operation was aborted', 'AbortError');
    const sleeps = [];
    const fetchMock = vi.fn().mockRejectedValue(abortErr);
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchWithRetry(API_URL, {}, null, 3, fakeSleep(sleeps))).rejects.toThrow(/aborted/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });
});

describe('fetchWithRetry — 429 rate limit is now retryable (the 60-of-75 bug)', () => {
  it('honors a Retry-After header over the default schedule', async () => {
    const sleeps = [];
    const statuses = [];
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(apiError(429, 'rate_limit_error', '12')) // seconds
      .mockResolvedValueOnce(apiResponse([MC]));
    vi.stubGlobal('fetch', fetchMock);

    const resp = await fetchWithRetry(API_URL, {}, (s) => statuses.push(s), 4, fakeSleep(sleeps));
    expect(resp.ok).toBe(true);
    expect(sleeps).toEqual([12000]);
    expect(statuses[0]).toMatch(/rate limit/i);
    expect(statuses[0]).toMatch(/12s/);
  });

  it('falls back to the 15s/30s/60s schedule when there is no header', async () => {
    const sleeps = [];
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(apiError(429, 'rate_limit_error'))
      .mockResolvedValueOnce(apiError(429, 'rate_limit_error'))
      .mockResolvedValueOnce(apiResponse([MC]));
    vi.stubGlobal('fetch', fetchMock);

    const resp = await fetchWithRetry(API_URL, {}, null, 4, fakeSleep(sleeps));
    expect(resp.ok).toBe(true);
    expect(sleeps).toEqual([15000, 30000]);
  });

  it('exhausting all retries ends in the friendly rate-limit error, with status/errorType attached', async () => {
    const fetchMock = vi.fn().mockResolvedValue(apiError(429, 'rate_limit_error'));
    vi.stubGlobal('fetch', fetchMock);
    const err = await fetchWithRetry(API_URL, {}, null, 4, fakeSleep([])).catch((e) => e);
    expect(err.message).toMatch(/too many requests/i);
    expect(err.status).toBe(429);
    expect(err.errorType).toBe('rate_limit_error');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('Cancel works immediately during a rate-limit backoff wait, not just between calls', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn().mockResolvedValue(apiError(429, 'rate_limit_error'));
    vi.stubGlobal('fetch', fetchMock);
    const neverResolvingSleep = () => new Promise(() => {}); // only the abort should end this wait

    const promise = fetchWithRetry(API_URL, { signal: controller.signal }, null, 4, neverResolvingSleep);
    controller.abort();
    const err = await promise.catch((e) => e);
    expect(err.name).toBe('AbortError');
    expect(fetchMock).toHaveBeenCalledTimes(1); // never got to a second attempt
  });

  it('529 overload backoff is unaffected by the 429 changes', async () => {
    const sleeps = [];
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(apiError(529, 'overloaded_error'))
      .mockResolvedValueOnce(apiResponse([MC]));
    vi.stubGlobal('fetch', fetchMock);
    const resp = await fetchWithRetry(API_URL, {}, null, 4, fakeSleep(sleeps));
    expect(resp.ok).toBe(true);
    expect(sleeps).toEqual([8000]);
  });
});

describe('sleepOrAbort', () => {
  it('resolves normally with no signal', async () => {
    await expect(sleepOrAbort(10, fakeSleep([]), undefined)).resolves.toBeUndefined();
  });

  it('rejects immediately if the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const err = await sleepOrAbort(10, fakeSleep([]), controller.signal).catch((e) => e);
    expect(err.name).toBe('AbortError');
  });

  it('rejects as soon as the signal fires mid-wait, without waiting for the sleep', async () => {
    const controller = new AbortController();
    const neverResolvingSleep = () => new Promise(() => {});
    const promise = sleepOrAbort(10, neverResolvingSleep, controller.signal);
    controller.abort();
    const err = await promise.catch((e) => e);
    expect(err.name).toBe('AbortError');
  });
});

describe('generateWithRetry — whole-call retry on bad JSON (v1 behavior)', () => {
  it('re-calls the API when the response has no parseable questions', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ content: [{ type: 'text', text: 'I refuse.' }] }) })
      .mockResolvedValueOnce(apiResponse([MC]));
    vi.stubGlobal('fetch', fetchMock);

    const out = await generateWithRetry({
      apiKey: 'sk-test', requestBody: {}, sleep: fakeSleep([]),
    });
    expect(out).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sends the required browser-access and version headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(apiResponse([MC]));
    vi.stubGlobal('fetch', fetchMock);
    await generateWithRetry({ apiKey: 'sk-test', requestBody: {}, sleep: fakeSleep([]) });
    const headers = fetchMock.mock.calls[0][1].headers;
    expect(headers['anthropic-dangerous-direct-browser-access']).toBe('true');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(headers['x-api-key']).toBe('sk-test');
  });

  it('gives up with the last error after 3 attempts', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, json: async () => ({ content: [{ type: 'text', text: 'junk' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateWithRetry({ apiKey: 'k', requestBody: {}, sleep: fakeSleep([]) }))
      .rejects.toThrow(/No valid questions/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('generateWithRetry — truncation is never silent success (the 40→12 bug)', () => {
  it('throws isTruncated instead of returning salvaged questions, on the FIRST attempt (no wasted retries)', async () => {
    // Response is "ok" and jsonrepair salvaged 1 complete question — the
    // old code treated this as success. It must not anymore.
    const fetchMock = vi.fn().mockResolvedValue(apiResponseWithStop([MC], 'max_tokens'));
    vi.stubGlobal('fetch', fetchMock);
    const err = await generateWithRetry({ apiKey: 'k', requestBody: {}, sleep: fakeSleep([]) })
      .catch((e) => e);
    expect(err.isTruncated).toBe(true);
    expect(err.parsedQuestions).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1); // no pointless same-params retries
  });

  it('does not flag a normal end_turn response as truncated', async () => {
    const fetchMock = vi.fn().mockResolvedValue(apiResponseWithStop([MC], 'end_turn'));
    vi.stubGlobal('fetch', fetchMock);
    const out = await generateWithRetry({ apiKey: 'k', requestBody: {}, sleep: fakeSleep([]) });
    expect(out).toHaveLength(1);
  });

  it('a response with no stop_reason at all (older mocks, or fields omitted) is unaffected', async () => {
    const fetchMock = vi.fn().mockResolvedValue(apiResponse([MC]));
    vi.stubGlobal('fetch', fetchMock);
    const out = await generateWithRetry({ apiKey: 'k', requestBody: {}, sleep: fakeSleep([]) });
    expect(out).toHaveLength(1);
  });
});

describe('computeMaxTokensForBatch', () => {
  it('scales with batch size using the measured per-question estimate', () => {
    expect(computeMaxTokensForBatch(15)).toBe(15 * 700 + 400); // 10900
    expect(computeMaxTokensForBatch(10)).toBe(10 * 700 + 400); // 7400
    expect(computeMaxTokensForBatch(1)).toBe(1 * 700 + 400);   // 1100
  });

  it('never exceeds the safety ceiling even for a hypothetically huge batch', () => {
    expect(computeMaxTokensForBatch(1000)).toBe(16000);
  });
});

describe('buildPromptText (v1 structure preserved)', () => {
  it('embeds count, deck name, and the study material', () => {
    const p = buildPromptText({ deckName: 'ACC 210 Ch. 4', count: 25, notesText: 'Debits and credits.' });
    expect(p).toContain('EXACTLY 25 questions');
    expect(p).toContain('"ACC 210 Ch. 4"');
    expect(p).toContain('Debits and credits.');
    expect(p).not.toContain('<special_instructions>');
  });

  it('adds the special_instructions block only when instructions exist', () => {
    const p = buildPromptText({ count: 10, instructions: 'Only definitions.', notesText: 'x' });
    expect(p).toContain('<special_instructions>');
    expect(p).toContain('Only definitions.');
    expect(p).toContain('take priority');
  });

  it('lists URLs for the web-fetch tool when present', () => {
    const p = buildPromptText({ count: 10, notesText: 'x', urls: ['https://example.com/notes'] });
    expect(p).toContain('https://example.com/notes');
  });

  it('falls back to "(see attached files above)" with no notes', () => {
    expect(buildPromptText({ count: 10 })).toContain('(see attached files above)');
  });
});

describe('built-in presets', () => {
  it('ships the six required presets, each with name/description/body', () => {
    expect(BUILT_IN_PRESETS).toHaveLength(6);
    for (const p of BUILT_IN_PRESETS) {
      expect(p.id).toMatch(/^builtin-/);
      expect(p.name.length).toBeGreaterThan(3);
      expect(p.description.length).toBeGreaterThan(10);
      expect(p.body.length).toBeGreaterThan(40);
    }
  });
});

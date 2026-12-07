// batchGeneration.js — splits a generation request into sequential batches
// of BATCH_SIZE questions so no single API call is big enough to risk the
// output-token truncation documented in generation.js. Each batch after the
// first is told which question stems already exist so it avoids repeating
// them; dedupe also runs client-side, and a final top-up call mops up
// anything still short.

import { BATCH_SIZE, BATCH_PAUSE_MS, AVOID_STEM_MAX_CHARS, MAX_AVOID_STEMS } from '../config.js';
import { generateQuestions, buildPromptText, computeMaxTokensForBatch, sleepOrAbort } from './generation.js';
import { normalizeQuestions, shuffleAnswerPositions } from './json-repair.js';

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Splits `total` into chunks of at most `size`. 40/15 -> [15, 15, 10].
export function planBatches(total, size = BATCH_SIZE) {
  const batches = [];
  let remaining = total;
  while (remaining > 0) {
    const n = Math.min(size, remaining);
    batches.push(n);
    remaining -= n;
  }
  return batches;
}

const stemKey = (q) => q.q.trim().toLowerCase().replace(/\s+/g, ' ');

// Drops questions from `newQuestions` whose stem already appears in
// `existingQuestions` (also catches repeats within `newQuestions` itself).
export function dedupeAgainstSeen(newQuestions, existingQuestions) {
  const seen = new Set(existingQuestions.map(stemKey));
  const fresh = [];
  for (const q of newQuestions) {
    const key = stemKey(q);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(q);
  }
  return fresh;
}

function cancelledError() {
  const err = new Error('Cancelled');
  err.isCancelled = true;
  return err;
}

// What a later batch is told to avoid repeating: the most recent
// MAX_AVOID_STEMS question stems, each truncated to AVOID_STEM_MAX_CHARS —
// bounded so a big (75-100 question) request doesn't keep growing this
// block and adding real input-token weight to every later batch. Dedupe
// itself (dedupeAgainstSeen) is unaffected by this cap — it always checks
// against every question generated so far, not just what's shown here.
function truncateStem(text) {
  return text.length > AVOID_STEM_MAX_CHARS ? text.slice(0, AVOID_STEM_MAX_CHARS) + '…' : text;
}

export function buildAvoidBlock(existingQuestions) {
  if (!existingQuestions.length) return '';
  const recent = existingQuestions.slice(-MAX_AVOID_STEMS);
  const stems = recent.map((q) => truncateStem(q.q));
  const notice = existingQuestions.length > stems.length
    ? ` (showing the ${stems.length} most recent of ${existingQuestions.length} total)` : '';
  return `\n<avoid_repeats>\nDo not repeat or closely paraphrase these ${stems.length} ` +
    `questions already written for this deck${notice}:\n${stems.map((s) => `- ${s}`).join('\n')}\n</avoid_repeats>\n`;
}

// Runs ONE batch call. If the response was cut off (stop_reason max_tokens),
// retries once at half the batch size before giving up — any remainder
// still missing is left for the caller's final top-up, not retried forever.
async function runOneBatch({ apiKey, model, hasUrls, baseParts, promptParams, batchCount, existingQuestions, onStatus, signal, sleep }) {
  const contentPartsFor = (n) => {
    const prompt = buildPromptText({ ...promptParams, count: n }) + buildAvoidBlock(existingQuestions);
    return [...baseParts, { type: 'text', text: prompt }];
  };
  const call = (n) => generateQuestions({
    apiKey, model, hasUrls, onStatus, sleep, signal,
    contentParts: contentPartsFor(n),
    maxTokens: computeMaxTokensForBatch(n),
  });

  let raw;
  try {
    raw = await call(batchCount);
  } catch (err) {
    if (!err.isTruncated) throw err;
    const halfCount = Math.max(1, Math.ceil(batchCount / 2));
    onStatus?.(`Claude's response was cut off — retrying this batch at ${halfCount} question(s)…`);
    raw = await call(halfCount); // let a second truncation/failure bubble up as a hard failure
  }
  return normalizeQuestions(raw).map((q) => shuffleAnswerPositions(q));
}

// Runs every batch in `batchSizes` from `startIndex` on, appending fresh
// (deduped) questions to `existingQuestions` as it goes. On the first hard
// failure it throws with `.partialQuestions`, `.failedBatchIndex`, and
// `.totalBatches` attached so the caller can offer "save what we have" or
// "retry this batch" (resume by calling again with
// `startIndex: failedBatchIndex, existingQuestions: partialQuestions`).
// Checks `signal` before each batch so Cancel takes effect between calls,
// not just mid-fetch, and pauses BATCH_PAUSE_MS between batches so a long
// run doesn't even need the 429 retry schedule in the common case.
export async function runGenerationBatches({
  apiKey, model, hasUrls, baseParts, promptParams,
  batchSizes, startIndex = 0, existingQuestions = [],
  onProgress, onStatus, signal, sleep = defaultSleep,
}) {
  const questions = existingQuestions.slice();
  for (let i = startIndex; i < batchSizes.length; i++) {
    if (signal?.aborted) throw cancelledError();
    if (i > startIndex) {
      try {
        await sleepOrAbort(BATCH_PAUSE_MS, sleep, signal);
      } catch {
        throw cancelledError();
      }
    }
    const from = questions.length + 1;
    const to = from + batchSizes[i] - 1;
    onProgress?.({ batchIndex: i, totalBatches: batchSizes.length, from, to });

    let fresh;
    try {
      fresh = await runOneBatch({
        apiKey, model, hasUrls, baseParts, promptParams,
        batchCount: batchSizes[i],
        existingQuestions: questions,
        onStatus, signal, sleep,
      });
    } catch (err) {
      if (err.isCancelled) throw err;
      err.partialQuestions = questions;
      err.failedBatchIndex = i;
      err.totalBatches = batchSizes.length;
      throw err;
    }
    questions.push(...dedupeAgainstSeen(fresh, questions));
  }
  return questions;
}

// One extra call for exactly `shortfall` more questions, deduped against
// everything already generated. Used when batches + dedupe left the final
// count short of what was requested.
export async function topUpShortfall({
  apiKey, model, hasUrls, baseParts, promptParams,
  existingQuestions, shortfall, onStatus, signal, sleep = defaultSleep,
}) {
  const fresh = await runOneBatch({
    apiKey, model, hasUrls, baseParts, promptParams,
    batchCount: shortfall,
    existingQuestions,
    onStatus, signal, sleep,
  });
  return existingQuestions.concat(dedupeAgainstSeen(fresh, existingQuestions));
}

// Classifies any error that can come out of the functions above into a
// short "kind" label plus a technical details line (batch number, HTTP
// status, usage), so the UI never has to show a bare "something went
// wrong" — there's always a specific reason and a place to see more.
export function describeBatchError(err) {
  let kind;
  if (err.isTruncated) kind = 'Cut off (ran out of output room)';
  else if (err.errorType === 'rate_limit_error') kind = 'Rate limit reached';
  else if (err.errorType === 'overloaded_error') kind = 'Claude overloaded';
  else if (err.errorType === 'authentication_error' || err.errorType === 'invalid_api_key') kind = 'API key problem';
  else if (err.errorType) kind = err.errorType;
  else if (err.isApiError) kind = 'API error';
  else kind = 'Network error';

  const details = [
    err.failedBatchIndex != null && err.totalBatches ? `Batch ${err.failedBatchIndex + 1} of ${err.totalBatches}` : null,
    `HTTP ${err.status ?? '—'}`,
    kind,
    err.usage ? `output_tokens: ${err.usage.output_tokens}` : null,
  ].filter(Boolean).join(' · ');

  return { kind, friendly: err.message, details };
}

// batchGeneration.js — splits a generation request into sequential batches
// of BATCH_SIZE questions so no single API call is big enough to risk the
// output-token truncation documented in generation.js. Each batch after the
// first is told which question stems already exist so it avoids repeating
// them; dedupe also runs client-side, and a final top-up call mops up
// anything still short.

import { BATCH_SIZE } from '../config.js';
import { generateQuestions, buildPromptText, computeMaxTokensForBatch } from './generation.js';
import { normalizeQuestions, shuffleAnswerPositions } from './json-repair.js';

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

function buildAvoidBlock(stems) {
  if (!stems.length) return '';
  return `\n<avoid_repeats>\nDo not repeat or closely paraphrase these ${stems.length} ` +
    `questions already written for this deck:\n${stems.map((s) => `- ${s}`).join('\n')}\n</avoid_repeats>\n`;
}

// Runs ONE batch call. If the response was cut off (stop_reason max_tokens),
// retries once at half the batch size before giving up — any remainder
// still missing is left for the caller's final top-up, not retried forever.
async function runOneBatch({ apiKey, model, hasUrls, baseParts, promptParams, batchCount, avoidStems, onStatus, signal, sleep }) {
  const contentPartsFor = (n) => {
    const prompt = buildPromptText({ ...promptParams, count: n }) + buildAvoidBlock(avoidStems);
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
// failure it throws with `.partialQuestions` and `.failedBatchIndex`
// attached so the caller can offer "save what we have" or "retry this
// batch" (resume by calling again with `startIndex: failedBatchIndex,
// existingQuestions: partialQuestions`). Checks `signal` before each batch
// so Cancel takes effect between calls, not just mid-fetch.
export async function runGenerationBatches({
  apiKey, model, hasUrls, baseParts, promptParams,
  batchSizes, startIndex = 0, existingQuestions = [],
  onProgress, onStatus, signal, sleep,
}) {
  const questions = existingQuestions.slice();
  for (let i = startIndex; i < batchSizes.length; i++) {
    if (signal?.aborted) throw cancelledError();
    const from = questions.length + 1;
    const to = from + batchSizes[i] - 1;
    onProgress?.({ batchIndex: i, totalBatches: batchSizes.length, from, to });

    let fresh;
    try {
      fresh = await runOneBatch({
        apiKey, model, hasUrls, baseParts, promptParams,
        batchCount: batchSizes[i],
        avoidStems: questions.map((q) => q.q),
        onStatus, signal, sleep,
      });
    } catch (err) {
      if (err.isCancelled) throw err;
      err.partialQuestions = questions;
      err.failedBatchIndex = i;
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
  existingQuestions, shortfall, onStatus, signal, sleep,
}) {
  const fresh = await runOneBatch({
    apiKey, model, hasUrls, baseParts, promptParams,
    batchCount: shortfall,
    avoidStems: existingQuestions.map((q) => q.q),
    onStatus, signal, sleep,
  });
  return existingQuestions.concat(dedupeAgainstSeen(fresh, existingQuestions));
}

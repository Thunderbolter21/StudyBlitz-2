// config.js — environment variables and app-wide constants.
//
// Credentials come ONLY from environment variables (never hardcoded):
//   - locally:   a `.env` file in the repo root (gitignored; see .env.example)
//   - on Netlify: Site settings → Environment variables
//
// The anon key is safe to ship to browsers BECAUSE every table is protected
// by Row Level Security — the key alone grants access to nothing.

// People paste this from several dashboard pages, so it sometimes arrives
// with a path (e.g. https://xxx.supabase.co/rest/v1) or a trailing slash —
// both break Supabase's routing. Normalize to the bare origin.
function cleanUrl(raw) {
  if (!raw) return '';
  try {
    return new URL(raw).origin;
  } catch {
    return raw.trim().replace(/\/+$/, '');
  }
}

export const SUPABASE_URL = cleanUrl(import.meta.env.VITE_SUPABASE_URL);
export const SUPABASE_ANON_KEY = (import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();

// The ONE place the generation model is named. Users can override it in
// Settings (stored in user_settings.model); everything else imports this.
export const GENERATION_MODEL_DEFAULT = 'claude-sonnet-5';

// ── Generation batching (src/ai/generation.js + src/ai/batchGeneration.js) ─
// A single big request can get cut off by the output cap before it
// finishes, so large asks are split into batches. These constants are
// measured, not guessed: a flat 8192-token cap on a real 40-question
// request returned only ~12 complete questions back — about 683
// tokens/question actually spent. TOKENS_PER_QUESTION rounds that up for
// margin.
export const TOKENS_PER_QUESTION = 700;
// Fixed per-call overhead for the JSON array's brackets/commas/whitespace.
export const OUTPUT_OVERHEAD_TOKENS = 400;
// Safety ceiling, comfortably under the model's real output limit — batches
// never need anywhere near this (15 questions computes to ~10,900 tokens).
export const MAX_OUTPUT_TOKENS_CEILING = 16000;
// Questions per API call. Requests above this are split into sequential
// batches so no single call is big enough to risk truncation.
export const BATCH_SIZE = 15;

// ── Rate limits across sequential batches ──────────────────────────────────
// Five-plus batches in a row, each re-sending the full notes/files, can trip
// a key's per-minute input-token limit even though no single call is large.
// Backoff schedule for a 429 when the API doesn't send a Retry-After header
// (that header wins when present — see fetchWithRetry in generation.js).
export const RATE_LIMIT_BACKOFF_MS = [15000, 30000, 60000];
// A short pause between batches so the common case doesn't even need the
// 429 retry above. Tune up if 429s keep happening on long (75-100q) runs.
export const BATCH_PAUSE_MS = 4000;

// ── Bounding the "don't repeat these" list sent to later batches ───────────
// Without a cap this list is every prior question's full text, which grows
// unboundedly on a big request and adds real input-token weight to every
// later batch (compounding the rate-limit risk above). Only the PROMPT text
// is capped/truncated here — dedupe itself still checks against every
// question generated so far, never just the capped subset.
export const AVOID_STEM_MAX_CHARS = 80;
export const MAX_AVOID_STEMS = 40;

// True when both Supabase env vars are present. The app refuses to start
// without them (cloud-first — there is no local-only mode in v2).
export function isSupabaseConfigured() {
  return Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);
}

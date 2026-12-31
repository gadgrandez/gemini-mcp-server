// What a call will read and the limits it will run under, for a host that charges for it before it runs (quote() in
// server.js), and the counts a usage report falls back on when Google returned no usage (lib/run.js). Counts come
// from Google's countTokens, which is free, over REST: one request, bounded in time, so the quote answers fast.

/** The output cap a host is told when its limits name none. */
export const DEFAULT_OUTPUT_CAP = 8192;

/**
 * How long a count may take, both tries together, before it is given up: under the 5 s the gateway waits for a quote
 * (QUOTE_PATIENCE_MS in its src/billing/quoted-admission.ts), so a quote answers within it.
 */
export const COUNT_TIMEOUT_MS = 3800;
/** Longest one try may take: two fit in the wait. */
export const COUNT_TRY_MS = 1900;
/** A second try needs at least this much of the wait left. */
const RETRY_MIN_MS = 500;

/** Seconds of audio per audio token: Google counts 32 a second (measured on 2026-12-31, exact). */
const AUDIO_TOKENS_PER_SECOND = 32;

/** What each tool may add beyond its tokens, none of it enforced yet. */
const EXTRAS = {
  gemini_search: [{ kind: 'search_query', max: null, enforced: false }],
  gemini_deep_research: [{ kind: 'search_query', max: null, enforced: false }],
  gemini_generate_image: [{ kind: 'image_output', max: null, enforced: false }],
  gemini_embed: [{ kind: 'embedding_input', max: null, enforced: false }],
};

/** @param {import('../server.js').CallLimits} [limits] */
export const outputCap = (limits) => limits?.maxOutputTokens ?? DEFAULT_OUTPUT_CAP;

/**
 * The quote of a call that is not counted: everything unknown but its output cap and what it may add.
 *
 * @param {string} tool
 * @param {import('../server.js').CallLimits} [limits]
 * @returns {import('../server.js').Quote}
 */
export function uncountedQuote(tool, limits) {
  return {
    input_tokens: null,
    counted_by: 'none',
    duration_seconds: null,
    media_resolution: null,
    fps: null,
    output_cap: outputCap(limits),
    processing: null,
    agentic_cap: null,
    extras: (EXTRAS[tool] ?? []).map((extra) => ({ ...extra })),
    enforced_input: false,
  };
}

/**
 * POST models/{model}:countTokens with the key, bounded by ctx.countTimeoutMs. Returns Google's answer, 'rejected'
 * for its 400 (a request it will not take, such as a video that does not exist), or undefined for anything else:
 * a timeout, another status, an answer without a count. Never throws, and never passes Google's text on.
 */
async function countTokens(ctx, model, body, timeoutMs = ctx.countTimeoutMs ?? COUNT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const base = String(ctx.baseUrl).replace(/\/+$/, '');
    const response = await globalThis.fetch(`${base}/v1beta/models/${encodeURIComponent(model)}:countTokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': ctx.apiKey },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (response.status === 400) return 'rejected';
    if (!response.ok) return undefined;
    const answer = await response.json();
    return Number.isInteger(answer?.totalTokens) ? answer : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Tokens of a text, as output tokens of the model would be: 0 for none, null when it could not be counted. */
export async function countText(ctx, model, text) {
  if (!text) return 0;
  const answer = await countTokens(ctx, model, { contents: [{ role: 'user', parts: [{ text }] }] });
  return answer && answer !== 'rejected' ? answer.totalTokens : null;
}

/** Tokens per modality (TEXT, VIDEO, AUDIO, …), under either spelling Google's documents and types use. */
function byModality(answer) {
  const details = answer.promptTokensDetails ?? answer.promptTokenDetails;
  if (!Array.isArray(details) || details.length === 0) return undefined;
  const tokens = {};
  for (const d of details) {
    if (Number.isInteger(d?.tokenCount)) tokens[String(d.modality).toUpperCase()] = (tokens[String(d.modality).toUpperCase()] ?? 0) + d.tokenCount;
  }
  return tokens;
}

/**
 * The videoMetadata a static analysis sends Google (tools/media.js): its clip and frames per second, as countTokens
 * takes them. Measured on 2026-12-31: Google counts them as it bills them (fps 2 doubles the video tokens, a clip of
 * 0 to 9 s counts 9 s of video and audio), and what it billed stayed under the count (fps 2: 2,897 of 3,217; fps 5:
 * 6,488 of 7,093; the clip: 817 of 924).
 */
function videoMetadataOf(plan) {
  if (plan.mode !== 'static') return undefined;
  const metadata = {};
  if (plan.start !== undefined) metadata.startOffset = `${plan.start}s`;
  if (plan.end !== undefined) metadata.endOffset = `${plan.end}s`;
  if (plan.fps !== undefined) metadata.fps = plan.fps;
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

/**
 * Counts a video exactly as the call will send it: the file, its clip and frames per second, the prompt and the
 * resolution, with Google's countTokens. The duration is the audio tokens over 32 (a clip's own length), or the clip's
 * ends without audio. Agentic processing is counted as Google counts it, which bounds nothing it loads later. Google's
 * 400 means the video is unavailable only where that was measured (`rejectable`: YouTube); elsewhere it is only not
 * counted. Measured on 2026-12-31: an upload of the Files API is counted as YouTube is.
 *
 * @param {object} ctx apiKey, baseUrl, countTimeoutMs
 * @param {{ part: object, plan: ReturnType<typeof import('./video.js').videoPlan>, rejectable?: boolean }} video
 * @returns {Promise<{ input_tokens: number | null, counted_by: 'count_tokens' | 'clip' | 'none',
 *   duration_seconds: number | null, rejected?: 'video_unavailable' }>}
 */
export async function countVideo(ctx, { part, plan, rejectable = false, upload = false }) {
  const metadata = videoMetadataOf(plan);
  // An uploaded file's clip that doesn't start at 0 is counted without its frames (measured 2026-12-31: 0 video tokens
  // from 10 to 18 s, while Google billed 728). Its tokens depend on its seconds, not on where they are: a clip as long
  // that starts at 0, plus 2 s for the frames at its edges, bounds it; without an end, the whole video. Both are
  // counted at once, within the same wait, and the higher one counts; if either can't be counted, the clip isn't.
  const shifted = upload && plan.mode === 'static' && (plan.start ?? 0) > 0;
  const standIn = shifted
    ? plan.end !== undefined
      ? { startOffset: '0s', endOffset: `${plan.end - (plan.start ?? 0) + 2}s`, ...(plan.fps !== undefined ? { fps: plan.fps } : {}) }
      : plan.fps !== undefined
        ? { fps: plan.fps }
        : undefined
    : undefined;
  const [answer, bound] = await Promise.all([countWith(ctx, part, plan, metadata), shifted ? countWith(ctx, part, plan, standIn) : Promise.resolve(null)]);
  if (answer === 'rejected' && rejectable) return { input_tokens: null, counted_by: 'none', duration_seconds: null, rejected: 'video_unavailable' };
  if (!answer || answer === 'rejected') return { input_tokens: null, counted_by: 'none', duration_seconds: null };
  if (shifted && (!bound || bound === 'rejected')) return { input_tokens: null, counted_by: 'none', duration_seconds: null };

  // The length a host bounds the call by: Google counts audio by time (32 a second, also where there is no sound, and
  // only up to the video's end: measured), so it gives the clip's real length; a clip with an end is never longer than
  // its ends, and a video without an audio track has only its ends.
  const audio = byModality(answer)?.AUDIO ?? 0;
  const heard = audio > 0 ? audio / AUDIO_TOKENS_PER_SECOND : null;
  const clipped = metadata?.startOffset !== undefined || metadata?.endOffset !== undefined;
  const ends = clipped && plan.end !== undefined ? plan.end - (plan.start ?? 0) : null;
  const length = ends !== null ? (heard !== null ? Math.min(ends, heard) : ends) : heard;
  const input = bound && bound !== 'rejected' ? Math.max(answer.totalTokens, bound.totalTokens) : answer.totalTokens;
  return counted(input, clipped ? 'clip' : 'count_tokens', length);
}

/** One count of the video with this videoMetadata, asked once more within the same wait if it failed (not a 400). */
async function countWith(ctx, part, plan, metadata) {
  const request = {
    generateContentRequest: {
      model: `models/${plan.model}`,
      contents: [{ role: 'user', parts: [metadata ? { ...part, videoMetadata: metadata } : part, { text: plan.prompt }] }],
      generationConfig: { mediaResolution: `MEDIA_RESOLUTION_${plan.resolution.toUpperCase()}` },
    },
  };
  const deadline = Date.now() + (ctx.countTimeoutMs ?? COUNT_TIMEOUT_MS);
  const first = await countTokens(ctx, plan.model, request, Math.min(COUNT_TRY_MS, deadline - Date.now()));
  const left = deadline - Date.now();
  return first === undefined && left >= RETRY_MIN_MS ? countTokens(ctx, plan.model, request, Math.min(COUNT_TRY_MS, left)) : first;
}

/**
 * A count as the quote gives it: input tokens a whole number above 0 and a length above 0, or neither counted, as a
 * host reads a quote strictly and never takes 0 for a size.
 */
function counted(input, by, length) {
  if (!Number.isInteger(input) || input < 1) return { input_tokens: null, counted_by: 'none', duration_seconds: null };
  return { input_tokens: input, counted_by: by, duration_seconds: typeof length === 'number' && length > 0 ? length : null };
}

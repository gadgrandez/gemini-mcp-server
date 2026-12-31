// How gemini_analyze_video will run, worked out once from its arguments and the host's limits: the tool sends it and
// the quote counts it (lib/quote.js), so what is quoted is what is sent.
import { parseOffset } from './format.js';

export const VIDEO_PROMPT =
  'Describe what happens in this video, with MM:SS timestamps for each key moment, and summarize what is said.';

/** Told to the agent when the host forced static processing because the balance does not cover agentic. */
export const BALANCE_LINE =
  'Analyzed in static mode (the whole video at a fixed frame rate): the balance does not cover agentic mode. Add credits to use it.';

/** Told to the agent when the video would read more than the host's limits allow: it is not sent. */
export const inputOverLine = (tokens, max) =>
  `This video would read about ${tokens.toLocaleString('en-US')} input tokens, more than this call’s limit of ${max.toLocaleString('en-US')}, so it wasn’t sent and nothing was charged. ` +
  'Try again with a shorter clip (startOffset and endOffset), fewer frames per second (fps) or a lower resolution (resolution).';

/** Told to the agent when the video could not be counted against the host's limits: it is not sent. */
export const INPUT_UNCHECKED_LINE = 'The video’s size couldn’t be checked before sending it, so it wasn’t sent and nothing was charged. Try again in a moment.';

/** Told to the agent when Google refused to count the video, as it does for one that is private, removed or live. */
export const VIDEO_UNAVAILABLE_LINE =
  'Gemini can’t open this video (it may be private, removed or a live stream), so it wasn’t sent and nothing was charged. Use a public video that isn’t a live stream.';

/** Measured on 2026-12-31: Google answers 400 to a video at ultra_high, counted or analyzed. */
export const ULTRA_HIGH_VIDEO_LINE = 'Video doesn’t support ultra_high resolution, so it wasn’t sent. Try again with resolution high.';

/** Told to the agent when the host's limits made static an analysis it asked, or left by default, agentic. */
export const NOT_ALLOWED_LINE =
  'Analyzed in static mode (the whole video at a fixed frame rate): this call’s limits do not allow agentic mode.';

/** Accepts seconds (90 or "90"), "90s", "MM:SS" or "HH:MM:SS"; returns seconds. */
export function toSeconds(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = String(value).trim();
  if (raw.includes(':')) {
    const parts = raw.split(':').map(Number);
    if (parts.some((n) => !Number.isFinite(n))) throw new Error(`Invalid timestamp "${raw}"`);
    return parts.reduce((acc, n) => acc * 60 + n, 0);
  }
  const seconds = parseOffset(raw);
  if (seconds === undefined) throw new Error(`Invalid timestamp "${raw}"`);
  return seconds;
}

/**
 * The effective analysis. Clipping or fps make it static; so does the host's `processing: 'static'`, which wins over
 * the agent's `processing: 'agentic'` instead of refusing it. `overridden` says the limits changed the mode the
 * agent asked for or would have had by default.
 *
 * @param {{ processing?: 'agentic' | 'static', startOffset?: string | number, endOffset?: string | number, fps?: number,
 *   resolution?: string, model?: string, prompt?: string }} args
 * @param {{ model: string, mediaResolution: string }} config
 * @param {import('../server.js').CallLimits} [limits]
 */
export function videoPlan(args, config, limits) {
  const start = toSeconds(args.startOffset);
  const end = toSeconds(args.endOffset);
  // A clip runs forward from 0: a negative end, or one at or before its start, is refused, never counted as nothing.
  if ((start !== undefined && start < 0) || (end !== undefined && end < 0)) throw new Error('startOffset and endOffset must be 0 or more');
  if (end !== undefined && end <= (start ?? 0)) throw new Error('endOffset must be after startOffset');
  const needsStatic = start !== undefined || end !== undefined || args.fps !== undefined;
  const forced = limits?.processing === 'static';
  if (!forced && args.processing === 'agentic' && needsStatic) {
    throw new Error('startOffset, endOffset and fps require processing "static"');
  }
  const resolution = limits?.resolution || args.resolution || config.mediaResolution;
  if (resolution === 'ultra_high') throw new Error(ULTRA_HIGH_VIDEO_LINE);
  const asked = needsStatic ? 'static' : args.processing || 'agentic';
  const mode = forced ? 'static' : asked;
  return {
    mode,
    start,
    end,
    /** Frames per second sent, when the agent chose them; the quote counts 1 otherwise, Google's default. */
    fps: args.fps,
    // The host's limits name the resolution it reserved for: that one is sent, and counted.
    resolution,
    model: args.model || config.model,
    prompt: args.prompt ?? VIDEO_PROMPT,
    overridden: mode !== asked,
  };
}

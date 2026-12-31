import { z } from 'zod';
import { THINKING_LEVELS, MEDIA_RESOLUTIONS } from '../lib/config.js';
import { isFilesApi, isYouTube, resolveSource, sourceDescription } from '../lib/sources.js';
import { runInteraction, usageLine } from '../lib/run.js';
import { formatWordTranscript } from '../lib/format.js';
import { BALANCE_LINE, INPUT_UNCHECKED_LINE, NOT_ALLOWED_LINE, VIDEO_PROMPT, VIDEO_UNAVAILABLE_LINE, inputOverLine, videoPlan } from '../lib/video.js';
import { countVideo, outputCap, uncountedQuote } from '../lib/quote.js';
import { uploadNameOf } from '../lib/uploads.js';
import { cutLine, withOutputCap } from '../lib/limits.js';
import { success, failure, withDeadline } from './result.js';
import { modelDescription } from '../lib/models.js';

function commonFields(ctx, tool) {
  const { config } = ctx;
  return {
    model: z.string().optional().describe(modelDescription(ctx, tool, 'Gemini model ID', config.model)),
    thinkingLevel: z
      .enum(THINKING_LEVELS)
      .optional()
      .describe(
        `Reasoning depth (default: ${config.thinkingLevel}). Use high for multi-step questions about the content.`,
      ),
    mimeType: z
      .string()
      .optional()
      .describe('MIME type override; when omitted, inferred from the file extension, or from the file itself when a link has none'),
  };
}

function resolutionField(config) {
  return z
    .enum(MEDIA_RESOLUTIONS)
    .optional()
    .describe(
      `Tokens spent per image or video frame (default: ${config.mediaResolution}). ` +
        'Raise it to read small text or fine detail; lower it for long footage.',
    );
}

/** gemini_analyze_video's resolutions: Google refuses ultra_high for video (400, measured 2026-12-31). */
const VIDEO_RESOLUTIONS = MEDIA_RESOLUTIONS.filter((r) => r !== 'ultra_high');

function videoResolutionField(config) {
  return z
    .enum(VIDEO_RESOLUTIONS)
    .optional()
    .describe(
      `Tokens spent per video frame (default: ${config.mediaResolution === 'ultra_high' ? 'high' : config.mediaResolution}). ` +
        'Raise it to read small text or fine detail; lower it for long footage.',
    );
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };

function generationConfig(config, thinkingLevel, limits) {
  return withOutputCap({ thinking_level: thinkingLevel || config.thinkingLevel }, limits);
}

/**
 * The answer, the lines the agent must read about how it ran, and the footer. `cap` is the output cap sent, if any:
 * an answer cut at it says so and what to ask instead; `clip` adds the clip to what to ask.
 */
function finalize(result, model, notes = [], { lines = [], cap, clip = false } = {}) {
  const out = [result.text || '(empty response)'];
  if (result.status === 'incomplete') out.push(`\n${cutLine(cap, { clip })}`);
  for (const line of lines) out.push(`\n${line}`);
  const footer = [usageLine(result.usage, model), ...notes.filter(Boolean)];
  out.push(`\n---\n${footer.join('\n')}`);
  return success(out.join('\n'));
}

async function analyze(ctx, { tool, kind, source, prompt, model, thinkingLevel, mimeType, decorate, lines, clip, countInput }) {
  const { config } = ctx;
  const resolved = await resolveSource(ctx, kind, source, mimeType);
  // A failed analysis keeps an uploaded file a while, to try again.
  let failed = true;
  try {
    const block = decorate ? decorate(resolved.block) : resolved.block;
    const modelId = model || config.model;
    const generation = generationConfig(config, thinkingLevel, ctx.limits);
    const result = await runInteraction(
      ctx,
      {
        model: modelId,
        input: [block, { type: 'text', text: prompt }],
        generation_config: generation,
      },
      { tool, countInput },
    );
    const answer = finalize(result, modelId, [resolved.note], { lines, cap: generation.max_output_tokens, clip });
    failed = false;
    return answer;
  } finally {
    await resolved.cleanup(failed);
  }
}

/** gemini_analyze_video's arguments: the tool's own schema, which the quote parses too, defaults included. */
function videoArguments(ctx) {
  return z.object({
    source: z.string().describe(`${sourceDescription(ctx)}, or a public YouTube URL`),
    prompt: z.string().default(VIDEO_PROMPT).describe('Question or instruction about the video'),
    processing: z
      .enum(['agentic', 'static'])
      .optional()
      .describe('agentic (default) or static. Clipping or fps force static.'),
    startOffset: z
      .union([z.string(), z.number()])
      .optional()
      .describe('Clip start: seconds, "90s", "MM:SS" or "HH:MM:SS" (static processing)'),
    endOffset: z
      .union([z.string(), z.number()])
      .optional()
      .describe('Clip end: seconds, "90s", "MM:SS" or "HH:MM:SS" (static processing)'),
    fps: z
      .number()
      .gt(0)
      .max(24)
      .optional()
      .describe('Frames sampled per second, up to 24 (static processing; default 1)'),
    resolution: videoResolutionField(ctx.config),
    ...commonFields(ctx, 'gemini_analyze_video'),
  });
}

/**
 * The part countTokens reads for a video source: a YouTube URL, or the person's own upload by its address. Anything
 * else (links, gs:// files, another person's upload) is not counted.
 */
async function countedPart(ctx, source) {
  if (isYouTube(source)) return { fileData: { fileUri: source.trim() } };
  if (!isFilesApi(source) || !ctx.uploads) return undefined;
  const name = uploadNameOf(source);
  const entry = name ? await ctx.uploads.get(name) : undefined;
  if (!entry) return undefined;
  return { fileData: { fileUri: `https://generativelanguage.googleapis.com/v1beta/${name}`, mimeType: entry.mimeType } };
}

/**
 * Why a video must not be sent under the host's `max_input_tokens`, or undefined when it may: it is counted again, as it
 * will be sent (the same file, clip, frames per second and resolution), right before the call, so a source that changed
 * since the quote can't read more than was reserved. A video that can't be counted is not sent either.
 */
async function overInputLimit(ctx, source, plan) {
  const max = ctx.limits?.maxInputTokens;
  if (max === undefined) return undefined;
  const part = await countedPart(ctx, source);
  if (!part) return INPUT_UNCHECKED_LINE;
  const count = await countVideo(ctx, { part, plan, rejectable: isYouTube(source), upload: !isYouTube(source) });
  if (count.rejected) return VIDEO_UNAVAILABLE_LINE;
  if (count.input_tokens === null) return INPUT_UNCHECKED_LINE;
  return count.input_tokens > max ? inputOverLine(count.input_tokens, max) : undefined;
}

/**
 * The quote of a gemini_analyze_video call: its arguments as the tool parses them, run as the tool will run them
 * under ctx.limits (lib/video.js), counted by lib/quote.js. Arguments the tool would refuse are not counted.
 *
 * @returns {Promise<import('../server.js').Quote>}
 */
export async function quoteVideo(ctx, args) {
  const parsed = videoArguments(ctx).safeParse(args ?? {});
  let plan;
  try {
    if (parsed.success) plan = videoPlan(parsed.data, ctx.config, ctx.limits);
  } catch {
    // The call would refuse them too.
  }
  if (!plan) return uncountedQuote('gemini_analyze_video', ctx.limits);
  const part = await countedPart(ctx, parsed.data.source);
  const counted = part ? await countVideo(ctx, { part, plan, rejectable: isYouTube(parsed.data.source), upload: !isYouTube(parsed.data.source) }) : { input_tokens: null, counted_by: 'none', duration_seconds: null };
  return {
    input_tokens: counted.input_tokens,
    counted_by: counted.counted_by,
    duration_seconds: counted.duration_seconds,
    media_resolution: plan.resolution,
    fps: plan.mode === 'static' ? (plan.fps ?? 1) : null,
    output_cap: outputCap(ctx.limits),
    processing: plan.mode,
    agentic_cap: plan.mode === 'agentic' ? { enforced: false, tokens: null } : null,
    extras: [],
    enforced_input: plan.mode === 'static',
    ...(counted.rejected ? { rejected: counted.rejected } : {}),
  };
}

export function registerMediaTools(server, ctx) {
  const { config } = ctx;
  const SOURCE_DESCRIPTION = sourceDescription(ctx);
  const resolution = resolutionField(config);
  server.registerTool(
    'gemini_analyze_video',
    {
      title: 'Watch a video with Gemini',
      description:
        'Watch a video (frames and soundtrack together) with Gemini and answer a question about it. ' +
        'Use this whenever a task requires seeing or hearing what happens in a video file, a video URL ' +
        'or a public YouTube video. Ask for timestamps (MM:SS) in the prompt so follow-up questions can ' +
        'target specific moments. Agentic processing lets Gemini navigate long videos on demand; static ' +
        'processing samples frames at a fixed rate and is required for clipping (startOffset/endOffset) ' +
        'and custom fps.',
      inputSchema: videoArguments(ctx),
      annotations: READ_ONLY,
    },
    async (args, extra) =>
      withDeadline(ctx, extra, 'Gemini is watching the video', async () => {
        try {
          const plan = videoPlan(args, config, ctx.limits);
          // Over the host's input limit nothing goes to Google, and the report says nothing was billed.
          const refusal = await overInputLimit(ctx, args.source, plan);
          if (refusal) {
            await ctx.reportUsage?.({ tool: 'gemini_analyze_video', model: plan.model, state: 'done', billed: false });
            return failure(new Error(refusal));
          }
          // One line on how it ran: the balance's, which says why, or the limits'.
          const lines = [];
          if (ctx.limits?.forced === 'balance' && plan.mode === 'static') lines.push(BALANCE_LINE);
          else if (plan.overridden) lines.push(NOT_ALLOWED_LINE);

          return await analyze(ctx, {
            tool: 'gemini_analyze_video',
            kind: 'video',
            source: args.source,
            prompt: plan.prompt,
            model: plan.model,
            thinkingLevel: args.thinkingLevel,
            mimeType: args.mimeType,
            lines,
            clip: true,
            // Only when Google returned no usage: the input as the quote counts it.
            countInput: async () => (await quoteVideo(ctx, args)).input_tokens,
            decorate: (block) => {
              const decorated = { ...block, resolution: plan.resolution };
              if (plan.mode === 'agentic') {
                decorated.processing = 'agentic';
              } else {
                const staticConfig = { type: 'static' };
                if (plan.start !== undefined) staticConfig.start_offset = `${plan.start}s`;
                if (plan.end !== undefined) staticConfig.end_offset = `${plan.end}s`;
                if (plan.fps !== undefined) staticConfig.fps = plan.fps;
                decorated.processing = staticConfig;
              }
              return decorated;
            },
          });
        } catch (e) {
          return failure(e);
        }
      }),
  );

  server.registerTool(
    'gemini_analyze_audio',
    {
      title: 'Listen to audio with Gemini',
      description:
        'Listen to an audio file with Gemini and answer a question about it: summarize, describe tone, ' +
        'music, sound events or speakers, or locate moments (prompts can reference MM:SS). ' +
        'Use this whenever a task requires hearing audio. For a verbatim transcript with speaker labels ' +
        'and word timestamps, use gemini_transcribe_audio instead.',
      inputSchema: z.object({
        source: z.string().describe(SOURCE_DESCRIPTION),
        prompt: z
          .string()
          .default(
            'Describe this audio: what is said (summarized, with MM:SS timestamps), who speaks, and any notable sounds or music.',
          )
          .describe('Question or instruction about the audio'),
        ...commonFields(ctx, 'gemini_analyze_audio'),
      }),
      annotations: READ_ONLY,
    },
    async ({ source, prompt, model, thinkingLevel, mimeType }, extra) =>
      withDeadline(ctx, extra, 'Gemini is listening to the audio', async () => {
        try {
          return await analyze(ctx, {
            tool: 'gemini_analyze_audio',
            kind: 'audio',
            source, prompt, model, thinkingLevel, mimeType });
        } catch (e) {
          return failure(e);
        }
      }),
  );

  server.registerTool(
    'gemini_transcribe_audio',
    {
      title: 'Transcribe audio with Gemini',
      description:
        "Transcribe speech in an audio file with Gemini's dedicated transcription model. Returns the " +
        'transcript with speaker labels and MM:SS timestamps by default. Speaker labels or word ' +
        'timestamps limit the audio to 30 minutes; without them the limit is 1 hour. customVocabulary ' +
        'and smart mode cannot be combined with speaker labels or timestamps. For a video, extract the ' +
        'audio track first (for example with ffmpeg) or use gemini_analyze_video.',
      inputSchema: z.object({
        source: z.string().describe(SOURCE_DESCRIPTION),
        languageCodes: z
          .array(z.string())
          .optional()
          .describe('BCP-47 language hints, e.g. ["es-PE", "en-US"]; auto-detected when omitted'),
        speakers: z.boolean().default(true).describe('Label speakers (diarization)'),
        wordTimestamps: z.boolean().default(true).describe('Include timestamps'),
        mode: z
          .enum(['verbatim', 'smart'])
          .default('verbatim')
          .describe('verbatim keeps every word; smart removes fillers and formats the text'),
        customVocabulary: z
          .array(z.string())
          .optional()
          .describe(
            'Names or terms to bias recognition toward (requires speakers=false and wordTimestamps=false)',
          ),
        model: z
          .string()
          .optional()
          .describe(modelDescription(ctx, 'gemini_transcribe_audio', 'Transcription model ID', config.transcribeModel)),
        mimeType: commonFields(ctx, 'gemini_transcribe_audio').mimeType,
      }),
      annotations: READ_ONLY,
    },
    async (
      { source, languageCodes, speakers, wordTimestamps, mode, customVocabulary, model, mimeType },
      extra,
    ) =>
      withDeadline(ctx, extra, 'Gemini is transcribing the audio', async () => {
        try {
          const hasVocabulary = customVocabulary?.length > 0;
          if ((mode === 'smart' || hasVocabulary) && (speakers || wordTimestamps)) {
            throw new Error(
              'smart mode and customVocabulary require speakers=false and wordTimestamps=false',
            );
          }

          const transcription = {};
          if (languageCodes?.length) transcription.language_codes = languageCodes;
          if (hasVocabulary) transcription.custom_vocabulary = customVocabulary;
          if (mode === 'smart') {
            transcription.mode = { type: 'smart' };
          } else {
            const verbatim = { type: 'verbatim' };
            if (speakers) verbatim.diarization_mode = 'speaker';
            if (wordTimestamps) verbatim.timestamp_granularities = ['word'];
            transcription.mode = verbatim;
          }

          const resolved = await resolveSource(ctx, 'audio', source, mimeType);
          let failed = true;
          try {
            const modelId = model || config.transcribeModel;
            const result = await runInteraction(
              ctx,
              {
                model: modelId,
                input: [resolved.block],
                generation_config: { transcription_config: transcription },
              },
              { tool: 'gemini_transcribe_audio' },
            );
            const structured = formatWordTranscript(result.annotations);
            const answer = finalize({ ...result, text: structured || result.text }, modelId, [resolved.note]);
            failed = false;
            return answer;
          } finally {
            await resolved.cleanup(failed);
          }
        } catch (e) {
          return failure(e);
        }
      }),
  );

  server.registerTool(
    'gemini_analyze_image',
    {
      title: 'Inspect an image with Gemini',
      description:
        'Ask Gemini about an image file or image URL. Useful for a second opinion, dense text, small ' +
        'details at high or ultra_high resolution, or images outside the current conversation.',
      inputSchema: z.object({
        source: z.string().describe(SOURCE_DESCRIPTION),
        prompt: z
          .string()
          .default('Describe this image in detail.')
          .describe('Question or instruction about the image'),
        resolution,
        ...commonFields(ctx, 'gemini_analyze_image'),
      }),
      annotations: READ_ONLY,
    },
    async ({ source, prompt, resolution: res, model, thinkingLevel, mimeType }, extra) =>
      withDeadline(ctx, extra, 'Gemini is inspecting the image', async () => {
        try {
          return await analyze(ctx, {
            tool: 'gemini_analyze_image',
            kind: 'image',
            source,
            prompt,
            model,
            thinkingLevel,
            mimeType,
            decorate: (block) => ({ ...block, resolution: res || config.mediaResolution }),
          });
        } catch (e) {
          return failure(e);
        }
      }),
  );

  server.registerTool(
    'gemini_analyze_document',
    {
      title: 'Read a document with Gemini',
      description:
        'Ask Gemini about a PDF or CSV, including scanned pages, charts and figures. Suited to large ' +
        'documents that would not fit in the current context.',
      inputSchema: z.object({
        source: z.string().describe(SOURCE_DESCRIPTION),
        prompt: z
          .string()
          .default('Summarize this document.')
          .describe('Question or instruction about the document'),
        ...commonFields(ctx, 'gemini_analyze_document'),
      }),
      annotations: READ_ONLY,
    },
    async ({ source, prompt, model, thinkingLevel, mimeType }, extra) =>
      withDeadline(ctx, extra, 'Gemini is reading the document', async () => {
        try {
          return await analyze(ctx, {
            tool: 'gemini_analyze_document',
            kind: 'document',
            source, prompt, model, thinkingLevel, mimeType });
        } catch (e) {
          return failure(e);
        }
      }),
  );
}

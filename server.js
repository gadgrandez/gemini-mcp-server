import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { buildConfig, createClient } from './lib/config.js';
import { createJobStore } from './lib/jobs.js';
import { createUsageReporter } from './lib/usage.js';
import { offeredModels } from './lib/models.js';
import { quoteVideo, registerMediaTools } from './tools/media.js';
import { COUNT_TIMEOUT_MS, uncountedQuote } from './lib/quote.js';
import { registerFileTools } from './tools/files.js';
import { registerGeminiTools } from './tools/gemini.js';
import { registerResearchTools } from './tools/research.js';
import { registerJobTools } from './tools/jobs.js';
import { registerSearchTools } from './tools/search.js';
import { registerImageTools } from './tools/image.js';

import { deleteAbandonedUploads, deleteDueUploads } from './lib/uploads.js';
import pkg from './package.json' with { type: 'json' };

/** The package's version, written only in package.json. */
export const VERSION = pkg.version;
export { createJobStore };

function instructions(local) {
  const sources = local
    ? 'Sources can be absolute local paths, Files API names, https/gs URLs, or YouTube URLs for video. ' +
      'For several questions about the same large file, upload it once with gemini_upload_file and ' +
      'pass the returned files/... name as the source. '
    : 'Sources can be https/gs URLs, or YouTube URLs for video. ' +
      'This server cannot read files on the user’s computer. ';
  return (
    'Gemini tools. Use gemini_analyze_video to watch videos, gemini_analyze_audio to ' +
    'listen to audio, and gemini_transcribe_audio for transcripts with speaker labels and timestamps. ' +
    sources +
    'gemini_deep_research produces cited web research reports, gemini_search answers with Google Search ' +
    '(and optionally Google Maps) grounding, gemini_embed creates multimodal embeddings, and gemini_chat ' +
    'asks Gemini for a second opinion. gemini_generate_image creates and edits images and returns them. ' +
    'Calls that take longer than the call window return a job ID ' +
    'instead of a result: the work keeps running, and gemini_job_status returns the result. Never ' +
    'restart or re-upload the work in that case.'
  );
}

/**
 * What Google billed for one unit of work, passed to `onUsage`.
 *
 * @typedef {object} UsageReport
 * @property {string} tool Tool that did the work: gemini_chat, gemini_search,
 *   gemini_analyze_video, gemini_analyze_audio, gemini_transcribe_audio,
 *   gemini_analyze_image, gemini_analyze_document, gemini_deep_research,
 *   gemini_check_research, gemini_embed or gemini_generate_image.
 * @property {string} model Model or agent ID actually used (the call's model, else the configured
 *   default; for Deep Research, the agent ID).
 * @property {'done' | 'pending'} state 'done' when the work ended, successfully or not; 'pending'
 *   when Deep Research was started and is still running on Google (see workRef).
 * @property {object} [usage] The Interactions API `usage` object as Google returned it
 *   (total_input_tokens, total_cached_tokens, total_output_tokens, total_thought_tokens,
 *   total_tool_use_tokens, the *_by_modality arrays, grounding_tool_count). Continuation hops
 *   of one streamed call are summed. Omitted when Google returned none.
 * @property {{ modality: string, tokens: number }[]} [embedding] Input tokens per modality
 *   (lowercase: text, image, audio, video, document, unspecified) for gemini_embed, when the
 *   embedding response carries token counts.
 * @property {number} searchQueries Google Search and Google Maps grounding queries Gemini ran,
 *   not deduplicated across steps (Google bills each query).
 * @property {string} [workRef] Deep Research interaction ID.
 * @property {false} [billed] Present, false, only when Google refused the request before processing it (a 4xx to
 *   the interaction's creation): nothing was used. Reported without `usage`.
 * @property {number | null} [counted_input_tokens] When the work ended without Google's usage, and Google did not
 *   refuse it: the input as the call's quote counts it (quote()), null when it is not counted or the count failed.
 * @property {number | null} [output_tokens] With counted_input_tokens: the tokens of the text Google returned, by
 *   countTokens, null when the count failed. Thinking tokens are not in it.
 * @property {number} [output_cap] With counted_input_tokens: the max_output_tokens sent, or the default a quote names
 *   (8192) when none was.
 */

/**
 * A host's limits for one call, which the server obeys as they come (the gateway's Sofrosine-Call-Limits).
 *
 * @typedef {object} CallLimits
 * @property {number} [maxOutputTokens] Sent as generation_config.max_output_tokens (it includes thinking tokens) by
 *   the analysis tools, gemini_chat and gemini_search. An answer cut at it tells the agent so.
 * @property {'static' | 'agentic'} [processing] static: gemini_analyze_video runs static, even if the agent asked for
 *   agentic, and tells the agent so in one line. agentic: the host covers agentic mode, and the call runs as the agent
 *   asked (a clip or fps still make it static).
 * @property {number} [maxInputTokens] gemini_analyze_video counts the video again, as it will send it, right before
 *   the call; over this, or when it can't be counted, nothing goes to Google and the report says `billed: false`.
 * @property {'low' | 'medium' | 'high' | 'ultra_high'} [resolution] gemini_analyze_video sends and counts this resolution,
 *   whatever the agent asked.
 * @property {'balance'} [forced] Why static was forced: gemini_analyze_video, when it runs static, tells the agent the
 *   balance does not cover agentic mode, in place of the line above.
 */

/**
 * What a call will read and the limits it will run under, before it runs. Only gemini_analyze_video is counted
 * today; other tools get `counted_by: 'none'`.
 *
 * @typedef {object} Quote
 * @property {number | null} input_tokens Input tokens the call will be billed at most, as far as countTokens tells
 *   (+4 to +14 % over Google's bill when measured); null when not counted.
 * @property {'count_tokens' | 'duration' | 'clip' | 'none'} counted_by count_tokens: counted whole; clip: a clip's
 *   share of the whole count; none: not counted. duration is reserved for counts from a duration alone.
 * @property {number | null} duration_seconds The video's length, or the clip's; null when unknown.
 * @property {string | null} media_resolution The resolution that will be sent.
 * @property {number | null} fps Frames per second of static processing (1 unless the agent chose); null otherwise.
 * @property {number} output_cap The max_output_tokens that will be sent; 8192 when the limits name none.
 * @property {'static' | 'agentic' | null} processing The processing that will run.
 * @property {{ enforced: false, tokens: null } | null} agentic_cap Agentic video has no input cap at Google.
 * @property {{ kind: 'search_query' | 'image_output' | 'embedding_input', max: number | null, enforced: boolean }[]} extras
 *   What the call may add beyond its tokens.
 * @property {boolean} enforced_input Whether the input cannot exceed input_tokens (static video).
 * @property {'video_unavailable'} [rejected] Google will not take the YouTube video (its 400 to countTokens): it does
 *   not exist, is private or is live. Only YouTube's 400 was measured, so another source's is only not counted.
 */

/**
 * Where a host keeps the images gemini_generate_image creates, for the person who created them only.
 *
 * @typedef {object} ImageStore
 * @property {(image: { data: string, mimeType: string }) => string | undefined | Promise<string | undefined>} save
 *   Keeps the image (base64 data) and returns its ID, or undefined when it could not be kept: the image is then
 *   returned without one.
 * @property {(id: string) => { data: string, mimeType: string } | undefined | Promise<{ data: string, mimeType: string } | undefined>} get
 *   The image, or undefined when the ID is unknown, altered, another person's or past its time.
 * @property {(text: string) => boolean} isId Whether the text has the form of its IDs, kept or not.
 * @property {string} lifetime How long an ID lasts, for the agent: "one hour".
 */

/**
 * Where a host keeps whose each uploaded file is, for one person. Names are `files/<32 hex>`, chosen by the server.
 *
 * @typedef {object} UploadStore
 * @property {(file: { name: string, sizeBytes: number, mimeType: string }) => void | Promise<void>} claim Records the
 *   file before its link is handed out; throws an Error the person can read to refuse it (too many waiting).
 * @property {(name: string) => { mimeType: string, sizeBytes: number } | undefined | Promise<{ mimeType: string, sizeBytes: number } | undefined>} get The person's file,
 *   or undefined when it is not theirs, never was, or its time has passed.
 * @property {(name: string) => true | 'busy' | undefined | Promise<true | 'busy' | undefined>} take An analysis takes
 *   the person's file, at once: true, and it is not due while the analysis runs; 'busy' when another analysis has it;
 *   undefined when it is not theirs or its time passed.
 * @property {(name: string, outcome: 'released' | 'done' | 'failed' | 'kept') => void | Promise<void>} settle The
 *   analysis that took it found it not uploaded yet (released: free again, with its own time), ended (done: delete it
 *   now; failed: keep it a while to try again) or is Deep Research, which reads it later (kept).
 * @property {() => string[] | Promise<string[]>} due Names to delete from Google now.
 * @property {(name: string, info?: { missing: true }) => void | Promise<void>} deleted Google no longer has it: deleted
 *   now, or `missing` when Google had no such file (never uploaded, or gone). A link nobody used may still be used, so
 *   a host may keep such a name due, to look again later.
 * @property {string} lifetime How long an unused upload lasts, for the agent: "2 hours".
 */

/**
 * Creates a Gemini MCP server bound to one API key. Use it as the factory of
 * createMcpHandler (HTTP) or serveStdio, which may build one instance per
 * request. Running jobs live in `jobs`: pass the same store for every request
 * of one user, and a separate store for each user.
 *
 * @param {object} options
 * @param {string} options.apiKey Gemini API key.
 * @param {Record<string, string|undefined>} [options.env] GEMINI_* settings (see README).
 * @param {string} [options.baseUrl] Gemini API base URL override.
 * @param {object} [options.local] Local file access (lib/local-files.js). Omit it on hosted
 *   servers: local paths and Files API names are then rejected, no tool reads or writes files,
 *   and gemini_list_files and gemini_delete_file are not offered.
 * @param {import('./lib/jobs.js').JobStore} [options.jobs] Job store shared by the user's
 *   requests; a new, private store in memory when omitted.
 * @param {(report: UsageReport) => void | Promise<void>} [options.onUsage] Called once at the end
 *   of every unit of work billed by Google, including failed work and work that finishes in a
 *   background job after its call returned. Deep Research reports 'pending' as soon as Google
 *   returns its ID, before waiting for it, and 'done' when a call observes it finished. Calls that never reach
 *   Google report nothing. Errors and rejections from onUsage are ignored; it is awaited
 *   before the tool result is returned.
 * @param {Record<string, string[]>} [options.models] Model IDs each tool accepts, by tool name, for hosts that
 *   accept only some models. Each tool's `model` argument then names them, and gemini_list_models lists only
 *   them, with the tools each one works with. Tools left out accept any model ID, as without the option.
 * @param {string[]} [options.refusedHosts] Host names (and their subdomains) never opened to find a link's file
 *   type, besides private and local addresses, which never are: the host's own, for example.
 * @param {(address: string) => boolean} [options.publicAddress] Hosts with a rule of their own for which addresses are
 *   public: it replaces the built-in one when a link is opened to find its file type (refusedHosts still apply).
 * @param {typeof fetch} [options.fetch] Opens links whose file type their name does not give; the global fetch
 *   when omitted.
 * @param {UploadStore} [options.uploads] Hosted servers: lets the person upload a large file from their own computer
 *   straight to the Files API (gemini_upload_link), and the analysis tools accept it by its name. The store keeps
 *   whose each file is; the file is deleted after one analysis or when the store says it is due.
 * @param {ImageStore} [options.images] Keeps the images gemini_generate_image creates for a while, so the person can
 *   edit one next: each comes with an ID that references (and any image source) accepts. Without it, images come
 *   without an ID, as before.
 * @param {CallLimits} [options.limits] The host's limits for this request's call. Without them, calls run as before.
 */
export function createServer({ apiKey, env = {}, baseUrl, local, jobs = createJobStore(), onUsage, models, refusedHosts = [], publicAddress, fetch, images, uploads, limits } = {}) {
  const config = buildConfig(env);
  const ctx = {
    ai: createClient(apiKey, config, baseUrl ?? env.GEMINI_BASE_URL),
    config,
    jobs,
    local,
    reportUsage: createUsageReporter(onUsage),
    // Counts for a report without Google's usage are made only for a host that takes reports.
    reportsUsage: typeof onUsage === 'function',
    limits,
    countTimeoutMs: COUNT_TIMEOUT_MS,
    models: offeredModels(models),
    refusedHosts: refusedHosts.map((host) => String(host).toLowerCase()),
    publicAddress,
    fetch: fetch ?? ((...args) => globalThis.fetch(...args)),
    images,
    // Hosted servers only: a local one uploads from disk itself.
    uploads: local ? undefined : uploads,
    apiKey,
    baseUrl: baseUrl ?? env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com',
  };

  const server = new McpServer(
    { name: 'gemini-mcp-server', version: VERSION },
    { instructions: instructions(Boolean(local)) },
  );

  registerMediaTools(server, ctx);
  registerFileTools(server, ctx);
  registerGeminiTools(server, ctx);
  registerResearchTools(server, ctx);
  registerSearchTools(server, ctx);
  registerImageTools(server, ctx);
  registerJobTools(server, ctx);

  return server;
}

/**
 * Deletes the uploads the host's store says are due (analyzed, failed past their retry time, or never used), with the
 * person's key. A host calls it with each of their tool calls: no call, no key, and Google deletes them after 48
 * hours anyway. Never throws.
 *
 * @param {{ apiKey: string, baseUrl?: string, env?: Record<string, string|undefined>, uploads: UploadStore }} options
 */
export async function sweepUploads({ apiKey, baseUrl, env = {}, uploads }) {
  try {
    const config = buildConfig(env);
    await deleteDueUploads({ ai: createClient(apiKey, config, baseUrl ?? env.GEMINI_BASE_URL), uploads });
  } catch {
    // Due files stay due.
  }
}

/**
 * Deletes every upload this server created (files/<32 hex>) more than `olderThanMs` ago, whoever it belongs to, for a
 * host's scheduled task with its own key: past the longest any can still be in use. Returns counts, never names.
 *
 * @param {{ apiKey: string, baseUrl?: string, env?: Record<string, string|undefined>, olderThanMs: number }} options
 * @returns {Promise<{ deleted: number, failed: number }>}
 */
export async function sweepAbandonedUploads({ apiKey, baseUrl, env = {}, olderThanMs }) {
  const config = buildConfig(env);
  return deleteAbandonedUploads(createClient(apiKey, config, baseUrl ?? env.GEMINI_BASE_URL), { olderThanMs });
}

/**
 * What a call will read and the limits it will run under, before it runs, for a host that charges for it first.
 * `args` are the call's own arguments, `limits` the ones the call will carry. Counting asks Google's countTokens
 * (free) with the person's key, once, for at most `timeoutMs`; anything that goes wrong is `counted_by: 'none'`,
 * and only Google refusing the video is `rejected`. Never throws.
 *
 * @param {{ apiKey: string, baseUrl?: string, env?: Record<string, string|undefined>, tool: string, arguments?: object,
 *   limits?: CallLimits, uploads?: Pick<UploadStore, 'get'>, timeoutMs?: number }} options `uploads` lets the person's
 *   own uploads be counted; never taken.
 * @returns {Promise<Quote>}
 */
export async function quote({ apiKey, baseUrl, env = {}, tool, arguments: args, limits, uploads, timeoutMs = COUNT_TIMEOUT_MS }) {
  try {
    const config = buildConfig(env);
    const ctx = {
      config,
      apiKey,
      baseUrl: baseUrl ?? env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com',
      limits,
      uploads,
      countTimeoutMs: timeoutMs,
    };
    return tool === 'gemini_analyze_video' ? await quoteVideo(ctx, args) : uncountedQuote(tool, limits);
  } catch {
    return uncountedQuote(tool, limits);
  }
}

/**
 * Web-standard HTTP handler ({ fetch, close }) for hosted use, e.g. on
 * Cloudflare Workers. It serves MCP 2026-07-28 clients and, statelessly,
 * 2025-era clients that open with initialize. Each request gets a fresh
 * server from createServer(options); pass the user's job store in
 * options.jobs so their jobs survive between requests, and options.onUsage
 * to receive what Google billed for each request.
 *
 * @param {Parameters<typeof createServer>[0]} options
 */
export function createHttpHandler(options) {
  return createMcpHandler(() => createServer(options));
}

import { mergeUsages, stepQueries } from './usage.js';
import { DEFAULT_OUTPUT_CAP, countText } from './quote.js';

const FAILED_STATUSES = new Set(['failed', 'cancelled', 'budget_exceeded']);

/**
 * Runs a model interaction with streaming enabled and returns the collected
 * output. Streaming keeps the connection active during long media processing
 * without requiring server-side storage, so it works with store=false.
 *
 * Reports the usage once through ctx.reportUsage when the interaction ends,
 * whether it succeeded or failed, attributed to `tool`. When Google returned
 * no usage, the report says what can still be known (usageWithout).
 *
 * @param {object} ctx
 * @param {object} params
 * @param {{ tool?: string, countInput?: () => Promise<number | null> }} [options] `countInput` counts the call's
 *   input as its quote does, for a report without Google's usage; without it that input is unknown.
 */
export async function runInteraction(ctx, params, { tool, countInput } = {}) {
  const { ai, config } = ctx;
  // Under a host's limits the call is one request, as it was quoted: no automatic continuation (each hop resends the
  // whole input and adds its own output) and no retries by the SDK.
  const limited = Boolean(ctx.limits);
  const request = { store: config.store, ...params, stream: true, ...(limited ? { automatic_continuation: false } : {}) };

  const stepTypes = new Map();
  const text = [];
  const annotations = [];
  const searchQueries = [];
  const searchSuggestions = [];
  // Queries per step (hop:index), so a call's queries repeated in its deltas
  // are counted once while identical queries in separate steps all count.
  const queriesByStep = new Map();
  // With automatic continuation the SDK streams every hop's events in order;
  // each hop is billed on its own, so usage is kept per hop and summed.
  const hopUsage = [];
  let hop = -1;
  let status;
  // Google answered the request: whatever fails after, it took it.
  let taken = false;
  let refused = false;

  const setUsage = (usage) => {
    if (usage) hopUsage[Math.max(hop, 0)] = usage;
  };
  const collect = (index, step) => {
    if (!step) return;
    const queries = stepQueries(step);
    if (queries.length) {
      const key = `${hop}:${index}`;
      const seen = queriesByStep.get(key) || [];
      for (const q of queries) if (!seen.includes(q)) seen.push(q);
      queriesByStep.set(key, seen);
      searchQueries.push(...queries);
    }
    if (step.type === 'google_search_result') {
      for (const r of step.result || []) if (r?.search_suggestions) searchSuggestions.push(r.search_suggestions);
    }
  };

  try {
    const stream = await ai.interactions.create(request, { timeout_ms: config.timeoutMs, ...(limited ? { retries: { strategy: 'none' } } : {}) });
    taken = true;
    for await (const event of stream) {
      // Any streamed event may carry the running total for its hop.
      setUsage(event.metadata?.total_usage);
      switch (event.event_type) {
        case 'interaction.created':
          hop += 1;
          break;
        case 'step.start':
          stepTypes.set(event.index, event.step?.type);
          collect(event.index, event.step);
          if (event.step?.type === 'model_output') {
            for (const block of event.step.content || []) {
              if (block.type === 'text' && block.text) text.push(block.text);
              if (block.annotations) annotations.push(...block.annotations);
            }
          }
          break;
        case 'step.delta': {
          collect(event.index, event.delta);
          if (stepTypes.get(event.index) !== 'model_output') break;
          const delta = event.delta;
          if (delta?.type === 'text' && delta.text) text.push(delta.text);
          if (delta?.type === 'text_annotation_delta' && delta.annotations)
            annotations.push(...delta.annotations);
          break;
        }
        case 'step.stop':
          setUsage(event.usage);
          break;
        case 'interaction.status_update':
          status = event.status;
          break;
        case 'interaction.completed':
          status = event.interaction?.status || status || 'completed';
          setUsage(event.interaction?.usage);
          break;
        case 'error':
          throw new Error(
            `Gemini error${event.error?.code ? ` (${event.error.code})` : ''}: ${event.error?.message || 'unknown error'}`,
          );
        default:
          break;
      }
    }
  } catch (e) {
    // An interrupted continuation still bills the hops that completed.
    if (hopUsage.length === 0) setUsage(e?.partialInteraction?.usage);
    // Google answered the request with an error (4xx or 5xx) before any of it streamed: Google bills neither its input nor
    // its output (https://ai.google.dev/gemini-api/docs/billing, «HTTP 4xx or 5xx error: not billed»).
    refused = !taken && Number.isInteger(e?.status) && e.status >= 400 && e.status < 600;
    throw e;
  } finally {
    let queryCount = 0;
    for (const queries of queriesByStep.values()) queryCount += queries.length;
    const usage = mergeUsages(hopUsage);
    await ctx.reportUsage?.({
      tool,
      model: params.model,
      state: 'done',
      usage,
      searchQueries: queryCount,
      ...(usage ? {} : await usageWithout(ctx, params, { refused, text: text.join(''), countInput })),
    });
  }

  if (status && FAILED_STATUSES.has(status)) {
    throw new Error(`Gemini interaction ended with status "${status}"`);
  }

  return {
    text: text.join(''),
    annotations,
    searchQueries: [...new Set(searchQueries)],
    searchSuggestions,
    status: status || 'completed',
    usage: mergeUsages(hopUsage),
  };
}

/**
 * What a report says when Google returned no usage: `billed: false` when Google refused the request before processing
 * it; otherwise the input as the call's quote counts it, the output counted from the text Google returned and the
 * output cap sent (the default the quote names when none was), each null when it could not be counted. Counting is
 * free, and only done for a host that takes reports.
 */
async function usageWithout(ctx, params, { refused, text, countInput }) {
  if (refused) return { billed: false };
  if (!ctx.reportsUsage) return {};
  const [input, output] = await Promise.all([
    countInput ? countInput().catch(() => null) : null,
    countText(ctx, params.model, text),
  ]);
  return {
    counted_input_tokens: input ?? null,
    output_tokens: output,
    output_cap: params.generation_config?.max_output_tokens ?? DEFAULT_OUTPUT_CAP,
  };
}

/**
 * The footer the agent reads under an answer. Input counts what the model read: the request's own tokens and, with
 * agentic video, the frames and audio it loaded as it watched, which Google bills as tool use tokens at the input rate.
 * Without them the footer showed a few dozen tokens for a whole video, and agents ran the analysis again, believing it
 * had not seen the video. Only the text changes: the usage reported for billing is Google's, as it came.
 */
export function usageLine(usage, model) {
  if (!usage) return `model: ${model}`;
  const parts = [`model: ${model}`];
  const toolUse = Number.isInteger(usage.total_tool_use_tokens) ? usage.total_tool_use_tokens : 0;
  if (usage.total_input_tokens !== undefined || toolUse > 0) {
    const input = (Number.isInteger(usage.total_input_tokens) ? usage.total_input_tokens : 0) + toolUse;
    parts.push(toolUse > 0 ? `input tokens: ${input} (${toolUse} of them loaded from the media while answering)` : `input tokens: ${usage.total_input_tokens}`);
  }
  if (usage.total_output_tokens !== undefined) parts.push(`output tokens: ${usage.total_output_tokens}`);
  if (usage.total_thought_tokens) parts.push(`thinking tokens: ${usage.total_thought_tokens}`);
  return parts.join(' | ');
}

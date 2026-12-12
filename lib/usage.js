// Usage reporting for hosts that bill their users for what Google charges.
// The stdio server passes no onUsage, so every helper here is a no-op there.

/**
 * Builds the reporter stored on ctx.reportUsage. It never throws and never
 * rejects: a failing onUsage must not break the tool call that triggered it.
 * Callers await it so an async onUsage (for example a storage write) finishes
 * before the tool result is returned.
 *
 * @param {((report: object) => unknown) | undefined} onUsage
 * @returns {(report: object) => Promise<void>}
 */
export function createUsageReporter(onUsage) {
  if (typeof onUsage !== 'function') return async () => {};
  return async (report) => {
    try {
      // Fields with no value (usage Google never returned) are left out.
      const clean = Object.fromEntries(Object.entries(report).filter(([, v]) => v !== undefined));
      await onUsage(clean);
    } catch {
      // Reporting is best effort; the tool result must not depend on it.
    }
  };
}

/** Search and Maps grounding steps carry the queries Gemini ran; Google bills each one. */
export function stepQueries(step) {
  if (!step) return [];
  if (step.type !== 'google_search_call' && step.type !== 'google_maps_call') return [];
  return (step.arguments?.queries || []).filter(Boolean);
}

/** Counts every grounding query in a stored interaction's steps, without deduplication. */
export function countStepQueries(steps) {
  let count = 0;
  for (const step of steps || []) count += stepQueries(step).length;
  return count;
}

// Usage fields that are lists keyed by modality or tool type, as in the SDK's
// own merge of continuation hops: [key field, value field].
const USAGE_LISTS = {
  cached_tokens_by_modality: ['modality', 'tokens'],
  input_tokens_by_modality: ['modality', 'tokens'],
  output_tokens_by_modality: ['modality', 'tokens'],
  tool_use_tokens_by_modality: ['modality', 'tokens'],
  grounding_tool_count: ['type', 'count'],
};

function mergeList(lists, keyName, valueName) {
  const merged = new Map();
  for (const items of lists) {
    for (const item of items) {
      const key = item?.[keyName];
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { ...item });
      } else if (Number.isInteger(existing[valueName]) && Number.isInteger(item[valueName])) {
        existing[valueName] += item[valueName];
      }
    }
  }
  return [...merged.values()];
}

/**
 * Sums the usage of several continuation hops of one streamed interaction.
 * Each hop is billed separately, so counts add up; initial_input_tokens keeps
 * the first hop's value, as the SDK does when it merges unary hops.
 */
export function mergeUsages(usages) {
  const present = usages.filter((u) => u && typeof u === 'object');
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  const merged = { ...present.at(-1) };
  const names = new Set(present.flatMap((u) => Object.keys(u)));
  for (const name of names) {
    if (name === 'initial_input_tokens') continue;
    const values = present.map((u) => u[name]).filter((v) => v !== undefined && v !== null);
    if (values.length === 0) continue;
    if (values.every(Number.isInteger)) {
      merged[name] = values.reduce((sum, v) => sum + v, 0);
    } else if (USAGE_LISTS[name] && values.every(Array.isArray)) {
      merged[name] = mergeList(values, ...USAGE_LISTS[name]);
    }
  }
  const first = present[0];
  const initial = first.initial_input_tokens ?? first.total_input_tokens;
  if (initial !== undefined) merged.initial_input_tokens = initial;
  return merged;
}

/**
 * Per-modality input tokens of an embedContent response. The Gemini API
 * documents usageMetadata.promptTokenDetails; the SDK types name it
 * promptTokensDetails and pass the field through unchanged, so both spellings
 * are read. When only a total is present it is attributed to text if the
 * request held text only, and to "unspecified" otherwise. Returns undefined
 * when the response carries no token counts.
 */
export function embeddingUsage(response, { textOnly = false } = {}) {
  const meta = response?.usageMetadata;
  if (!meta) return undefined;
  const details = meta.promptTokenDetails || meta.promptTokensDetails;
  if (Array.isArray(details) && details.length > 0) {
    return details
      .filter((d) => Number.isFinite(d?.tokenCount))
      .map((d) => ({ modality: String(d.modality || 'unspecified').toLowerCase(), tokens: d.tokenCount }));
  }
  if (Number.isFinite(meta.promptTokenCount)) {
    return [{ modality: textOnly ? 'text' : 'unspecified', tokens: meta.promptTokenCount }];
  }
  return undefined;
}

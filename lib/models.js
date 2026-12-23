// The models a host offers, by tool. A host that charges per model (or accepts only some) passes them to
// createServer as `models`; tools then name them in their `model` argument and gemini_list_models lists only them.
// Without it, every model of the API key is listed and any model ID is passed on to Google.

/** The host's `models` option, keeping only tools with at least one model ID; undefined when nothing is left. */
export function offeredModels(models) {
  if (!models || typeof models !== 'object') return undefined;
  const entries = Object.entries(models)
    .map(([tool, ids]) => [tool, Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string' && id.trim()))] : []])
    .filter(([, ids]) => ids.length > 0);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

const listed = (ids) => (ids.length === 1 ? ids[0] : `${ids.slice(0, -1).join(', ')} or ${ids.at(-1)}`);

/** The description of a tool's `model` argument: the models it accepts when the host says, and the default. */
export function modelDescription(ctx, tool, label, fallback) {
  const ids = ctx.models?.[tool];
  return ids ? `${label}: ${listed(ids)} (default: ${fallback})` : `${label} (default: ${fallback})`;
}

/** The tools each offered model works with, in the order the host gave them. */
export function toolsByModel(models) {
  const byModel = new Map();
  for (const [tool, ids] of Object.entries(models)) {
    for (const id of ids) byModel.set(id, [...(byModel.get(id) ?? []), tool]);
  }
  return byModel;
}

// A host's limits for one call (createServer's `limits`, CallLimits in server.js), as the tools that send an output cap
// apply them: the analyses, gemini_chat and gemini_search.

/** The generation config with the host's output cap, as it came (it includes thinking tokens); without one, as it was. */
export function withOutputCap(generation, limits) {
  return limits?.maxOutputTokens === undefined ? generation : { ...generation, max_output_tokens: limits.maxOutputTokens };
}

/**
 * The line an answer cut at its output length ends with: with the host's cap, the cap and what to ask instead (`clip`
 * adds a shorter clip); without one, the line of before.
 */
export function cutLine(cap, { clip = false } = {}) {
  if (cap === undefined) return '[Output was truncated at the maximum output length.]';
  return `The answer was cut at the output limit (${cap} tokens). Ask a narrower question${clip ? ', or a shorter clip with startOffset/endOffset' : ''}.`;
}

import { z } from 'zod';
import { THINKING_LEVELS } from '../lib/config.js';
import { isImageId, kindOf, resolveSource, sourceDescription, sourceType, toPart } from '../lib/sources.js';
import { runInteraction, usageLine } from '../lib/run.js';
import { cutLine, withOutputCap } from '../lib/limits.js';
import { embeddingUsage } from '../lib/usage.js';
import { modelDescription, toolsByModel } from '../lib/models.js';
import { success, failure, withDeadline } from './result.js';

// gemini-embedding-2 accepts these formats only.
const EMBEDDING_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  mov: 'video/mov',
  pdf: 'application/pdf',
};
const EMBEDDING_FORMATS = 'a PNG, JPEG, MP3, WAV, MP4, MOV or PDF file';

async function resolveMany(ctx, sources, options) {
  const resolved = [];
  try {
    for (const source of sources) {
      const { kind, mimeType } = await sourceType(ctx, source);
      resolved.push(await resolveSource(ctx, kind, source, mimeType, options));
    }
    return resolved;
  } catch (e) {
    await Promise.all(resolved.map((r) => r.cleanup(true)));
    throw e;
  }
}

const matches = (filter, ...texts) => !filter || texts.join(' ').toLowerCase().includes(filter.toLowerCase());

const limitsLine = (m) => `  input tokens: ${m.inputTokenLimit ?? 'N/A'} | output tokens: ${m.outputTokenLimit ?? 'N/A'}`;

/** Every model of the API key, as Google lists it. */
async function allRows(ai, filter) {
  const rows = [];
  const pager = await ai.models.list({ config: { pageSize: 100 } });
  for await (const m of pager) {
    if (!matches(filter, m.name, m.displayName || '')) continue;
    rows.push(
      [
        `${m.name?.replace(/^models\//, '')}${m.displayName ? ` (${m.displayName})` : ''}`,
        limitsLine(m),
        m.supportedActions?.length ? `  actions: ${m.supportedActions.join(', ')}` : undefined,
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
  return rows;
}

/**
 * The models the host offers, with the tools each works with. Names and token limits come from Google when it
 * lists the model; a model it does not list, or a list that fails, shows without them.
 */
async function offeredRows(ai, models, filter) {
  const google = new Map();
  try {
    const pager = await ai.models.list({ config: { pageSize: 100 } });
    for await (const m of pager) google.set(m.name?.replace(/^models\//, ''), m);
  } catch {
    // The offered models are still worth listing.
  }
  const rows = [];
  for (const [id, tools] of toolsByModel(models)) {
    const m = google.get(id);
    if (!matches(filter, id, m?.displayName || '')) continue;
    rows.push(
      [`${id}${m?.displayName ? ` (${m.displayName})` : ''}`, m ? limitsLine(m) : undefined, `  tools: ${tools.join(', ')}`]
        .filter(Boolean)
        .join('\n'),
    );
  }
  return rows;
}

export function registerGeminiTools(server, ctx) {
  const { ai, config, local } = ctx;
  const SOURCES_DESCRIPTION = `${sourceDescription(ctx)}; the kind (video, audio, image, document) is inferred from the extension, or from the file itself when a link has none`;

  server.registerTool(
    'gemini_chat',
    {
      title: 'Ask Gemini for a second opinion',
      description:
        'Send a prompt to a Gemini model and return its answer. Use it to get an independent ' +
        "model's view: a second opinion on a decision, a review of a draft or code, or a check " +
        'of a conclusion. Optional sources add files as context.',
      inputSchema: z.object({
        prompt: z.string().describe('The question or instruction for Gemini'),
        sources: z
          .array(z.string())
          .optional()
          .describe(`Files to include as context. ${SOURCES_DESCRIPTION}`),
        systemInstruction: z.string().optional().describe('System instruction for Gemini'),
        model: z.string().optional().describe(modelDescription(ctx, 'gemini_chat', 'Gemini model ID', config.model)),
        thinkingLevel: z
          .enum(THINKING_LEVELS)
          .optional()
          .describe(`Reasoning depth (default: ${config.thinkingLevel})`),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ prompt, sources, systemInstruction, model, thinkingLevel }, extra) =>
      withDeadline(ctx, extra, 'Waiting for Gemini', async () => {
        let resolved = [];
        // A failed call keeps an uploaded file a while, to try again.
        let failed = false;
        try {
          resolved = await resolveMany(ctx, sources || []);
          const modelId = model || config.model;
          const request = {
            model: modelId,
            input: [...resolved.map((r) => r.block), { type: 'text', text: prompt }],
            generation_config: withOutputCap({ thinking_level: thinkingLevel || config.thinkingLevel }, ctx.limits),
          };
          if (systemInstruction) request.system_instruction = systemInstruction;
          const result = await runInteraction(ctx, request, { tool: 'gemini_chat' });
          const footer = [usageLine(result.usage, modelId), ...resolved.map((r) => r.note).filter(Boolean)];
          const truncated = result.status === 'incomplete' ? `\n${cutLine(request.generation_config.max_output_tokens)}` : '';
          return success(`${result.text || '(empty response)'}${truncated}\n\n---\n${footer.join('\n')}`);
        } catch (e) {
          failed = true;
          return failure(e);
        } finally {
          await Promise.all(resolved.map((r) => r.cleanup(failed)));
        }
      }),
  );

  server.registerTool(
    'gemini_list_models',
    {
      title: 'List Gemini models',
      description: ctx.models
        ? 'List the Gemini models you can use here, with the tools each one works with and its input and output ' +
          'token limits. Any other model is refused.'
        : 'List the Gemini models available to this API key, with their input and output token limits. ' +
          'Use it to find current model IDs, since Google releases and retires models often.',
      inputSchema: z.object({
        filter: z.string().optional().describe('Only list models whose ID or name contains this text'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ filter }) => {
      try {
        const rows = ctx.models ? await offeredRows(ai, ctx.models, filter) : await allRows(ai, filter);
        if (rows.length === 0) return success(filter ? `No models match "${filter}".` : 'No models found.');
        const heading = ctx.models ? 'Gemini models you can use' : 'Gemini models';
        return success(`${heading} (${rows.length}):\n\n${rows.join('\n\n')}`);
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    'gemini_count_tokens',
    {
      title: 'Count Gemini tokens',
      description:
        "Count the input tokens a prompt and files would use with a Gemini model's tokenizer, to " +
        'estimate the cost of a large video, audio or document before analyzing it. The count ' +
        'reflects static processing; agentic video processing usually uses fewer tokens.',
      inputSchema: z.object({
        prompt: z.string().optional().describe('Text to include in the count'),
        sources: z.array(z.string()).optional().describe(`Files to include. ${SOURCES_DESCRIPTION}`),
        model: z.string().optional().describe(modelDescription(ctx, 'gemini_count_tokens', 'Gemini model ID', config.model)),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ prompt, sources, model }, extra) =>
      withDeadline(ctx, extra, 'Counting tokens', async () => {
        let resolved = [];
        // A failed call keeps an uploaded file a while, to try again.
        let failed = false;
        try {
          if (!prompt && !sources?.length) throw new Error('Provide a prompt, sources, or both');
          resolved = await resolveMany(ctx, sources || [], { peekUpload: true });
          const parts = resolved.map((r) => toPart(r.block));
          if (prompt) parts.push({ text: prompt });
          const modelId = model || config.model;
          const result = await ai.models.countTokens({
            model: modelId,
            contents: [{ role: 'user', parts }],
          });
          return success(`Input tokens (model: ${modelId}): ${result.totalTokens}`);
        } catch (e) {
          failed = true;
          return failure(e);
        } finally {
          await Promise.all(resolved.map((r) => r.cleanup(failed)));
        }
      }),
  );

  server.registerTool(
    'gemini_embed',
    {
      title: 'Create Gemini embeddings',
      description:
        'Create embedding vectors with gemini-embedding-2 for text, images (PNG, JPEG), audio (MP3, ' +
        'WAV, up to 180 s), video (MP4, MOV, up to 120 s) and PDFs (up to 6 pages), all in one vector ' +
        'space for semantic search, clustering or similarity. "separate" returns one vector per item; ' +
        '"aggregate" returns a single vector for all items together. ' +
        (local
          ? 'Pass outputPath to save the full vectors as JSON; otherwise only a preview is returned.'
          : 'Set full=true to return every value; otherwise only a preview is returned.'),
      inputSchema: z.object({
        texts: z.array(z.string()).optional().describe('Text items'),
        sources: z
          .array(z.string())
          .optional()
          .describe(`Media items: ${sourceDescription(ctx)}`),
        mode: z
          .enum(['separate', 'aggregate'])
          .default('separate')
          .describe('One vector per item, or one for all'),
        dimensions: z
          .number()
          .int()
          .min(128)
          .max(3072)
          .optional()
          .describe('Output dimensions, 128 to 3072 (default 3072; 768 and 1536 recommended)'),
        ...(local
          ? {
              outputPath: z
                .string()
                .optional()
                .describe('Absolute path of a JSON file to write the full vectors to'),
            }
          : {
              full: z
                .boolean()
                .default(false)
                .describe('Return the full vectors as JSON instead of a preview'),
            }),
        model: z
          .string()
          .optional()
          .describe(modelDescription(ctx, 'gemini_embed', 'Embedding model ID', config.embeddingModel)),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ texts, sources, mode, dimensions, outputPath, full, model }, extra) =>
      withDeadline(ctx, extra, 'Creating embeddings', async () => {
        const resolved = [];
        // A failed call keeps an uploaded file a while, to try again.
        let failed = false;
        try {
          const textItems = texts || [];
          const mediaItems = sources || [];
          if (textItems.length + mediaItems.length === 0) throw new Error('Provide texts, sources, or both');

          for (const source of mediaItems) {
            if (/^files\/|generativelanguage\.googleapis\.com\/(?:.*\/)?files\//i.test(source)) {
              // A Files API file: on a hosted server, only the person's own upload, of its declared kind.
              const { kind } = await sourceType(ctx, source);
              const file = await resolveSource(ctx, kind, source);
              resolved.push(file);
              if (!ctx.local && !Object.values(EMBEDDING_MIME).includes(file.block.mime_type)) {
                throw new Error(`That file is not a format gemini-embedding-2 accepts (${Object.keys(EMBEDDING_MIME).join(', ')})`);
              }
              continue;
            }
            if (isImageId(ctx, source)) {
              const image = await resolveSource(ctx, 'image', source);
              if (!Object.values(EMBEDDING_MIME).includes(image.block.mime_type)) {
                throw new Error(`That image is not a format gemini-embedding-2 accepts (${Object.keys(EMBEDDING_MIME).join(', ')})`);
              }
              resolved.push(image);
              continue;
            }
            const ext = source.split(/[?#]/)[0].split('.').pop().toLowerCase();
            let { kind, mimeType } = { kind: kindOf(source), mimeType: EMBEDDING_MIME[ext] };
            if (!kind && /^https?:\/\//i.test(source)) {
              // A link that does not say its type in its name is opened to find it.
              const found = await sourceType(ctx, source, { accepts: (e) => Boolean(EMBEDDING_MIME[e]), formats: EMBEDDING_FORMATS });
              ({ kind } = found);
              mimeType = EMBEDDING_MIME[found.extension];
            }
            if (!mimeType) {
              throw new Error(
                `"${source}" is not a format gemini-embedding-2 accepts (${Object.keys(EMBEDDING_MIME).join(', ')})`,
              );
            }
            resolved.push(await resolveSource(ctx, kind, source, mimeType));
          }

          const textParts = textItems.map((text) => ({ text }));
          const mediaParts = resolved.map((r) => toPart(r.block));
          const allParts = [...textParts, ...mediaParts];
          const labels = [...textItems.map((t) => `text: ${t.slice(0, 60)}`), ...mediaItems];

          const contents = mode === 'aggregate' ? allParts : allParts.map((part) => ({ parts: [part] }));
          const modelId = model || config.embeddingModel;
          let response;
          try {
            response = await ai.models.embedContent({
              model: modelId,
              contents,
              config: dimensions ? { outputDimensionality: dimensions } : undefined,
            });
          } finally {
            await ctx.reportUsage({
              tool: 'gemini_embed',
              model: modelId,
              state: 'done',
              embedding: embeddingUsage(response, { textOnly: mediaItems.length === 0 }),
              searchQueries: 0,
            });
          }
          const vectors = (response.embeddings || []).map((e) => e.values || []);
          if (vectors.length === 0) throw new Error('Gemini returned no embeddings');

          const items =
            mode === 'aggregate'
              ? [{ input: labels.join(' + '), values: vectors[0] }]
              : vectors.map((values, i) => ({ input: labels[i], values }));

          const payload = { model: modelId, mode, dimensions: items[0].values.length, items };
          if (full && !local) return success(JSON.stringify(payload));

          let saved = '';
          if (outputPath && local) {
            const target = await local.writeText(outputPath, JSON.stringify(payload, null, 2));
            saved = `\nSaved full vectors to ${target}`;
          }

          const preview = items
            .map(
              (item) =>
                `- ${item.input}\n  [${item.values
                  .slice(0, 6)
                  .map((v) => v.toFixed(5))
                  .join(', ')}, …]`,
            )
            .join('\n');
          return success(
            `${items.length} embedding(s), ${items[0].values.length} dimensions (model: ${modelId}):\n${preview}${saved}`,
          );
        } catch (e) {
          failed = true;
          return failure(e);
        } finally {
          await Promise.all(resolved.map((r) => r.cleanup(failed)));
        }
      }),
  );
}

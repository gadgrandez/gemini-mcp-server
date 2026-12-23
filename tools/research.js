import { z } from 'zod';
import { MIME_BY_KIND, resolveSource, sourceDescription, sourceType } from '../lib/sources.js';
import { countStepQueries } from '../lib/usage.js';
import { success, failure, withDeadline, withHeartbeat } from './result.js';

const DONE = new Set(['completed', 'incomplete']);
const FAILED = new Set(['failed', 'cancelled', 'budget_exceeded']);

// Interaction IDs already reported done, per user. Each request may get a fresh
// server, so the record hangs off the user's job store, which outlives it.
const reportedDone = new WeakMap();
const REPORTED_LIMIT = 1000;

function firstDoneReport(ctx, id) {
  const owner = ctx.jobs ?? ctx;
  let seen = reportedDone.get(owner);
  if (!seen) reportedDone.set(owner, (seen = new Set()));
  if (seen.has(id)) return false;
  seen.add(id);
  if (seen.size > REPORTED_LIMIT) seen.delete(seen.values().next().value);
  return true;
}

/** Reports a finished (completed or failed) research once per user. */
async function reportDone(ctx, tool, interaction, agent) {
  if (!firstDoneReport(ctx, interaction.id)) return;
  await ctx.reportUsage({
    tool,
    model: interaction.agent || agent || 'unknown',
    state: 'done',
    usage: interaction.usage,
    searchQueries: countStepQueries(interaction.steps),
    workRef: interaction.id,
  });
}

/** Reports research that was started and is still running on Google. */
async function reportPending(ctx, id, agent) {
  await ctx.reportUsage({
    tool: 'gemini_deep_research',
    model: agent,
    state: 'pending',
    searchQueries: 0,
    workRef: id,
  });
}

/**
 * The report's content blocks. Deep Research can write the report across several
 * model_output steps, with thought steps between them; the report is the last run
 * of model_output steps, as the SDK defines output_text. Earlier model_output
 * steps (before searches) are planning, not report.
 */
function reportBlocks(interaction) {
  const steps = interaction.steps || [];
  const runs = [];
  let collecting = false;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.type === 'user_input') break;
    if (step.type === 'thought') continue;
    if (step.type !== 'model_output') {
      if (collecting) break;
      continue;
    }
    collecting = true;
    runs.unshift(step.content || []);
  }
  return runs.flat();
}

function reportText(interaction) {
  const blocks = reportBlocks(interaction);
  // Text blocks carry their own line breaks and may split mid-paragraph.
  const text = blocks
    .filter((b) => b.type === 'text' && b.text)
    .map((b) => b.text)
    .join('');
  const citations = new Map();
  for (const block of blocks) {
    for (const a of block.annotations || []) {
      if (a.type === 'url_citation' && a.url && !citations.has(a.url)) citations.set(a.url, a.title || a.url);
    }
  }
  let report = text || interaction.output_text || '';
  // Add a source list only when the report has none (as a heading or a bold line).
  if (citations.size > 0 && !/(^|\n)(#+\s*|\*\*)(sources|references)\b/i.test(report)) {
    report += `\n\n## Sources\n${[...citations].map(([url, title]) => `- [${title}](${url})`).join('\n')}`;
  }
  return report;
}

async function finish(ctx, interaction, outputPath) {
  const report = reportText(interaction);
  if (!report) throw new Error(`Research ${interaction.id} completed without a report`);
  let saved = '';
  if (outputPath && ctx.local) {
    const target = await ctx.local.writeText(outputPath, report);
    saved = `\n\nSaved report to ${target}`;
  }
  const truncated = interaction.status === 'incomplete' ? '\n\n[Report was truncated.]' : '';
  return success(`Deep research complete (interaction ${interaction.id}).\n\n${report}${truncated}${saved}`);
}

async function pollUntil(ctx, id, deadline) {
  const { ai, config } = ctx;
  let interaction = await ai.interactions.get(id);
  while (!DONE.has(interaction.status) && !FAILED.has(interaction.status) && Date.now() < deadline) {
    const pause = Math.min(config.researchPollMs, Math.max(0, deadline - Date.now()));
    await new Promise((r) => setTimeout(r, pause));
    interaction = await ai.interactions.get(id);
  }
  return interaction;
}

function pending(interaction) {
  return success(
    `Deep research is still running (status: ${interaction.status}).\n` +
      `Interaction ID: ${interaction.id}\n\n` +
      'Call gemini_check_research with this ID until the report is ready.',
  );
}

function failed(interaction) {
  const detail = interaction.error?.message || JSON.stringify(interaction.error || {});
  throw new Error(`Deep research ${interaction.status}${detail && detail !== '{}' ? `: ${detail}` : ''}`);
}

export function registerResearchTools(server, ctx) {
  const { ai, config, local } = ctx;
  const outputPathField = local
    ? { outputPath: z.string().optional().describe('Absolute path of a Markdown file to save the report to') }
    : {};

  server.registerTool(
    'gemini_deep_research',
    {
      title: 'Start Gemini Deep Research',
      description:
        'Start a Gemini Deep Research task: an agent that plans, runs many Google searches, reads ' +
        'sources and writes a cited report. It takes several minutes, so this tool usually returns an ' +
        'interaction ID; collect the report with gemini_check_research. Deep Research runs in the ' +
        'background on Google, which requires ' +
        'storing the interaction there regardless of GEMINI_STORE.',
      inputSchema: z.object({
        query: z
          .string()
          .describe('The research question, with scope, audience and anything to include or avoid'),
        depth: z
          .enum(['standard', 'max'])
          .default('standard')
          .describe('standard is faster; max gathers more sources and is more thorough'),
        documents: z
          .array(z.string())
          .optional()
          .describe(`PDFs or images to research alongside the web: ${sourceDescription(ctx)}`),
        ...outputPathField,
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ query, depth, documents, outputPath }, extra) =>
      withDeadline(ctx, extra, 'Gemini Deep Research is running', async () => {
        try {
          const input = [];
          for (const source of documents || []) {
            const { kind, mimeType } = await sourceType(ctx, source, {
              accepts: (e) => ['document', 'image'].some((k) => MIME_BY_KIND[k][e]),
              formats: 'a PDF or an image',
            });
            if (kind !== 'document' && kind !== 'image') {
              throw new Error(`Deep Research accepts PDFs and images as documents; got "${source}"`);
            }
            // Uploads must outlive this call because the research runs asynchronously.
            const { block } = await resolveSource(ctx, kind, source, mimeType, { keepUpload: true });
            input.push(block);
          }
          input.push({ type: 'text', text: query });

          const agent = depth === 'max' ? config.researchMaxAgent : config.researchAgent;
          const created = await ai.interactions.create({
            agent,
            input,
            background: true,
            store: true,
            agent_config: {
              type: 'deep-research',
              thinking_summaries: 'none',
              collaborative_planning: false,
            },
          });
          if (!created?.id) throw new Error('Deep research started without an interaction ID');
          // Reported before waiting for it: Google bills the research from now on, and a host that restarts while
          // this call waits must still know whose it is. A later 'done' for the same id counts it once.
          await reportPending(ctx, created.id, agent);

          // Short reports can finish quickly; otherwise hand back the ID within the call window. If polling fails,
          // the research keeps running on Google, and it is already reported.
          const window = config.syncWaitMs > 0 ? Math.max(0, config.syncWaitMs - 5000) : 60_000;
          const interaction = await pollUntil(ctx, created.id, Date.now() + window);
          const ended = FAILED.has(interaction.status) || DONE.has(interaction.status);
          if (ended) await reportDone(ctx, 'gemini_deep_research', interaction, agent);
          if (FAILED.has(interaction.status)) failed(interaction);
          if (DONE.has(interaction.status)) return await finish(ctx, interaction, outputPath);
          return pending(interaction);
        } catch (e) {
          return failure(e);
        }
      }),
  );

  server.registerTool(
    'gemini_check_research',
    {
      title: 'Check Gemini Deep Research',
      description:
        'Check a Deep Research task started with gemini_deep_research and return the report when it ' +
        'is ready. Call it repeatedly until the report arrives; each call polls for up to waitSeconds.',
      inputSchema: z.object({
        interactionId: z.string().describe('Interaction ID returned by gemini_deep_research'),
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(600)
          .default(40)
          .describe(
            'Seconds to keep polling before returning; capped by GEMINI_SYNC_WAIT_SECONDS (0 = check once)',
          ),
        ...outputPathField,
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ interactionId, waitSeconds, outputPath }, extra) =>
      withHeartbeat(ctx, extra, 'Waiting for Gemini Deep Research', async () => {
        try {
          const requested = waitSeconds * 1000;
          const wait =
            config.syncWaitMs > 0 ? Math.min(requested, Math.max(0, config.syncWaitMs - 2000)) : requested;
          const interaction = await pollUntil(ctx, interactionId, Date.now() + wait);
          if (FAILED.has(interaction.status) || DONE.has(interaction.status)) {
            await reportDone(ctx, 'gemini_check_research', interaction);
          }
          if (FAILED.has(interaction.status)) failed(interaction);
          if (DONE.has(interaction.status)) return await finish(ctx, interaction, outputPath);
          return pending(interaction);
        } catch (e) {
          return failure(e);
        }
      }),
  );
}

import { z } from 'zod';
import { resolveSource, sourceDescription } from '../lib/sources.js';
import { modelDescription } from '../lib/models.js';
import { usageLine } from '../lib/run.js';
import { failure, withDeadline } from './result.js';

// Thinking levels the Nano Banana image models accept (thinking cannot be turned off).
export const IMAGE_THINKING_LEVELS = ['minimal', 'medium', 'high'];
export const IMAGE_ASPECT_RATIOS = [
  '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1',
];
// Hosted servers stop at 2K: a 4K image is several megabytes of base64 in one tool result.
const LOCAL_SIZES = ['1K', '2K', '4K'];
const HOSTED_SIZES = ['1K', '2K'];
// Google accepts up to 14 reference images.
const MAX_REFERENCES = 14;

const EXTENSION = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

/**
 * The images and text of a finished interaction. Only model_output steps count:
 * thought steps carry interim images that are not the result.
 */
export function imageOutput(interaction) {
  const images = [];
  const text = [];
  for (const step of interaction?.steps || []) {
    if (step?.type !== 'model_output') continue;
    for (const block of step.content || []) {
      if (block?.type === 'image' && block.data) images.push({ data: block.data, mimeType: block.mime_type || 'image/jpeg' });
      if (block?.type === 'text' && block.text) text.push(block.text);
    }
  }
  const last = interaction?.output_image;
  if (images.length === 0 && last?.data) images.push({ data: last.data, mimeType: last.mime_type || 'image/jpeg' });
  return { images, text: text.join('') };
}

/** What a response held, for an error that says why no image was found: step and block types only, no data. */
function shape(interaction) {
  const steps = (interaction?.steps || []).map((step) => {
    const blocks = [...(step?.content || []), ...(step?.summary || [])].map((b) => b?.type + (b?.uri ? ':uri' : b?.data ? ':data' : ''));
    return `${step?.type}[${blocks.join(',')}]`;
  });
  return `steps: ${steps.join(' ') || 'none'}; output_image: ${interaction?.output_image ? 'present' : 'absent'}`;
}

/** Saves a generated image next to outputPath: image.jpg, image-2.jpg, … with the image's own extension. */
async function save(local, outputPath, image, index) {
  const extension = EXTENSION[image.mimeType] || 'img';
  const base = outputPath.replace(/\.(png|jpe?g|webp)$/i, '');
  return local.writeBase64(`${base}${index ? `-${index + 1}` : ''}.${extension}`, image.data);
}

/**
 * Keeps each image in the host's store and says its ID, for the agent to pass in references. An image the store
 * cannot keep is still returned, without an ID; the store says why in its own log.
 */
async function imageIds(store, images) {
  const lines = [];
  for (const [index, image] of images.entries()) {
    let id;
    try {
      id = await store.save(image);
    } catch {
      id = undefined;
    }
    if (!id) continue;
    const which = images.length > 1 ? `Image ${index + 1} ID` : 'Image ID';
    lines.push(`${which}: ${id} (to change this image, pass this ID in references; it lasts ${store.lifetime})`);
  }
  return lines;
}

export function registerImageTools(server, ctx) {
  const { config, local } = ctx;
  const sizes = local ? LOCAL_SIZES : HOSTED_SIZES;

  server.registerTool(
    'gemini_generate_image',
    {
      title: 'Create an image with Gemini',
      description:
        'Create an image from a text description, or edit and combine images: pass them as references ' +
        'and say what to change. Returns the image itself. Describe the subject, style, composition, ' +
        'lighting and any text to render; Gemini renders legible text in images. Every image carries ' +
        "Google's invisible SynthID watermark." +
        (ctx.images
          ? ` Each image comes with an image ID: to change an image you created, pass its ID in references and say ` +
            `what to change. An ID lasts ${ctx.images.lifetime} and only works here; it is not a link to open or share.`
          : ''),
      inputSchema: z.object({
        prompt: z.string().min(1).describe('What to create, or what to change in the reference images'),
        references: z
          .array(z.string())
          .max(MAX_REFERENCES)
          .optional()
          .describe(
            `Images to edit, combine or take style and characters from (up to ${MAX_REFERENCES}). ${sourceDescription(ctx)}` +
              (ctx.images ? `, or the image ID this tool returned with an image (it lasts ${ctx.images.lifetime})` : ''),
          ),
        aspectRatio: z
          .enum(IMAGE_ASPECT_RATIOS)
          .optional()
          .describe('Width to height. Without it, Gemini follows the reference images, or makes a square'),
        imageSize: z.enum(sizes).optional().describe(`Resolution (default: 1K). ${sizes.join(', ')}`),
        thinkingLevel: z
          .enum(IMAGE_THINKING_LEVELS)
          .optional()
          .describe('How much Gemini plans the image before drawing it (default: the model’s own)'),
        model: z
          .string()
          .optional()
          .describe(modelDescription(ctx, 'gemini_generate_image', 'Gemini image model ID', config.imageModel)),
        ...(local
          ? {
              outputPath: z
                .string()
                .optional()
                .describe('Absolute path to save the image to; the extension follows the image format'),
            }
          : {}),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ prompt, references, aspectRatio, imageSize, thinkingLevel, model, outputPath }, extra) =>
      withDeadline(ctx, extra, 'Gemini is creating the image', async () => {
        const resolved = [];
        // A failed call keeps an uploaded file a while, to try again.
        let failed = false;
        try {
          for (const source of references || []) resolved.push(await resolveSource(ctx, 'image', source));
          const modelId = model || config.imageModel;
          const format = { type: 'image', mime_type: 'image/jpeg', image_size: imageSize || '1K' };
          if (aspectRatio) format.aspect_ratio = aspectRatio;
          const request = {
            model: modelId,
            store: config.store,
            input: [...resolved.map((r) => r.block), { type: 'text', text: prompt }],
            response_format: format,
          };
          if (thinkingLevel) request.generation_config = { thinking_level: thinkingLevel };

          let interaction;
          try {
            interaction = await ctx.ai.interactions.create(request, { timeout_ms: config.timeoutMs });
          } finally {
            await ctx.reportUsage?.({
              tool: 'gemini_generate_image',
              model: modelId,
              state: 'done',
              usage: interaction?.usage,
              searchQueries: 0,
            });
          }

          const { images, text } = imageOutput(interaction);
          if (images.length === 0) {
            const reason = text ? ` Gemini answered: ${text}` : '';
            throw new Error(`Gemini returned no image (status "${interaction?.status || 'unknown'}"; ${shape(interaction)}).${reason}`);
          }
          const notes = [usageLine(interaction.usage, modelId), ...resolved.map((r) => r.note).filter(Boolean)];
          if (ctx.images) notes.push(...(await imageIds(ctx.images, images)));
          if (outputPath && local) {
            for (const [index, image] of images.entries()) notes.push(`Saved to ${await save(local, outputPath, image, index)}`);
          }
          return {
            content: [
              ...images.map((image) => ({ type: 'image', data: image.data, mimeType: image.mimeType })),
              { type: 'text', text: `${text ? `${text}\n\n` : ''}---\n${notes.join('\n')}` },
            ],
          };
        } catch (e) {
          failed = true;
          return failure(e);
        } finally {
          await Promise.all(resolved.map((r) => r.cleanup(failed)));
        }
      }),
  );
}

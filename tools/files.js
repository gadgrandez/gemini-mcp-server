import { z } from 'zod';
import { MIME_BY_KIND, guessMime, uploadFile } from '../lib/sources.js';
import { MAX_UPLOAD_BYTES, createUploadLink } from '../lib/uploads.js';
import { success, failure, withDeadline } from './result.js';

function describeFile(file) {
  return [
    `Name: ${file.name}`,
    file.displayName ? `Display name: ${file.displayName}` : undefined,
    `MIME: ${file.mimeType}`,
    `Size: ${file.sizeBytes} bytes`,
    `State: ${file.state}`,
    `Expires: ${file.expirationTime || 'N/A'}`,
  ]
    .filter(Boolean)
    .join('\n');
}

// Uploading reads a local file, so only the stdio server offers it.
function registerUploadTool(server, ctx) {
  const { local } = ctx;
  server.registerTool(
    'gemini_upload_file',
    {
      title: 'Upload a file to Gemini',
      description:
        'Upload a local file to the Gemini Files API once and reuse its name (files/...) as the source ' +
        'for several analysis calls, which avoids re-uploading large videos. Files expire after 48 hours.',
      inputSchema: z.object({
        filePath: z.string().describe('Absolute path to the local file'),
        mimeType: z
          .string()
          .optional()
          .describe('MIME type override; inferred from the extension when omitted'),
        displayName: z.string().optional().describe('Display name for the uploaded file'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ filePath, mimeType, displayName }, extra) =>
      withDeadline(ctx, extra, 'Uploading to Gemini', async () => {
        try {
          if (!local.isAbsolute(filePath)) throw new Error('filePath must be an absolute path');
          const resolved = local.resolve(filePath);
          await local.statFile(resolved);
          const mime = mimeType || guessMime(resolved);
          if (!mime) throw new Error('Cannot infer the MIME type from the extension; pass mimeType');
          const file = await uploadFile(ctx, resolved, mime, displayName);
          return success(
            `File uploaded.\n${describeFile(file)}\n\nUse "${file.name}" as the source in the analysis tools.`,
          );
        } catch (e) {
          return failure(e);
        }
      }),
  );
}

/** Every MIME type the analysis tools accept, once each. */
const UPLOAD_TYPES = [...new Set(Object.values(MIME_BY_KIND).flatMap((byExtension) => Object.values(byExtension)))];

// Hosted servers whose host keeps the person's uploads (createServer's `uploads`): the file goes from the person's
// computer straight to Google, never through this server.
function registerUploadLinkTool(server, ctx) {
  server.registerTool(
    'gemini_upload_link',
    {
      title: 'Get a link to upload a large file to Gemini',
      description:
        'Get a link and a command to upload a file of up to 2 GB from the user’s computer straight to Gemini, then ' +
        'analyze it by passing the returned name (files/...) as the source of gemini_analyze_video, ' +
        'gemini_analyze_audio, gemini_transcribe_audio, gemini_analyze_image or gemini_analyze_document, or an image ' +
        'among the references of gemini_generate_image. Use it for ' +
        'files too large to pass otherwise. It needs an agent that can run commands in a terminal on that computer, ' +
        'such as Claude Code: the Claude chat apps usually cannot reach the link, so do not offer it there. Give the ' +
        'file’s exact size in bytes and its type. Only whoever uploaded the file can use it, for one analysis, after ' +
        'which it is deleted; gemini_count_tokens can estimate its cost without using it up. One never analyzed is ' +
        `deleted at the next request after ${ctx.uploads.lifetime}, and by Google 48 hours after the upload at the latest.`,
      inputSchema: z.object({
        sizeBytes: z
          .number()
          .int()
          .min(1)
          .max(MAX_UPLOAD_BYTES)
          .describe('The file’s exact size in bytes (for example from `wc -c < file` or `(Get-Item file).Length`), up to 2 GB'),
        mimeType: z.enum(UPLOAD_TYPES).describe('The file’s MIME type'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    // Not a job: the link must never be stored, and a job keeps its result.
    async ({ sizeBytes, mimeType }) => {
      try {
        return success(await createUploadLink(ctx, { sizeBytes, mimeType }));
      } catch (e) {
        return failure(e);
      }
    },
  );
}

// The Files API tools are local only. A hosted server never uploads files, so
// listing or deleting would only reach the storage of the host's own API key.
export function registerFileTools(server, ctx) {
  const { ai } = ctx;
  if (!ctx.local) {
    if (ctx.uploads) registerUploadLinkTool(server, ctx);
    return;
  }

  registerUploadTool(server, ctx);

  server.registerTool(
    'gemini_list_files',
    {
      title: 'List files uploaded to Gemini',
      description: 'List files currently stored in the Gemini Files API for this API key.',
      inputSchema: z.object({
        pageSize: z.number().int().min(1).max(100).default(20).describe('Maximum number of files to list'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ pageSize }) => {
      try {
        const files = [];
        const pager = await ai.files.list({ config: { pageSize } });
        for await (const file of pager) {
          files.push(describeFile(file));
          if (files.length >= pageSize) break;
        }
        if (files.length === 0) return success('No files uploaded.');
        return success(`Uploaded files (${files.length}):\n\n${files.join('\n\n')}`);
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    'gemini_delete_file',
    {
      title: 'Delete a file from Gemini',
      description: 'Delete a file from the Gemini Files API by its name (files/...).',
      inputSchema: z.object({
        fileName: z
          .string()
          .regex(/^files\/[\w-]+$/)
          .describe('File name, e.g. "files/abc123"'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ fileName }) => {
      try {
        await ai.files.delete({ name: fileName });
        return success(`Deleted ${fileName}.`);
      } catch (e) {
        return failure(e);
      }
    },
  );
}

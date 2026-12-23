// Files the person uploads straight to the Gemini Files API from their own computer, for hosts that pass
// createServer's `uploads`. The server opens a resumable upload under a name of its own choosing, records whose it
// is in the host's store before anyone can upload to it, and hands back the link and a command: the bytes go from
// the person's computer to Google and never through this server. A file is deleted after it is analyzed, or when
// the host says it is due. Neither the link nor anything about the file but its name, size and type is kept here.

/** Google's own limit for one file. */
export const MAX_UPLOAD_BYTES = 2 * 1024 ** 3;

/** Every spelling of a Files API file: files/x, its URI, /v1/ or /v1beta/, :download, any case, a query. */
export function uploadNameOf(source) {
  const clean = String(source).trim().split(/[?#]/)[0].replace(/\/+$/, '');
  const id = clean.match(/(?:^|\/)files\/([A-Za-z0-9-]+)(?::[A-Za-z]+)?$/)?.[1];
  return id ? `files/${id.toLowerCase()}` : undefined;
}

/** What the person reads for a file that is not theirs, never was, or is gone: one text for all. */
export const UPLOAD_NOT_FOUND = (lifetime) =>
  `That file was not found: an uploaded file can be used only by whoever uploaded it, for one analysis, within ${lifetime}. ` +
  'Upload it again with gemini_upload_link and try again.';

const NOT_UPLOADED =
  'That file has not finished uploading. Run the upload command, wait until it prints the file’s details, and try again.';

const IN_USE =
  'That file is being analyzed right now, and an uploaded file serves one analysis. Wait for that one to finish, or ' +
  'upload the file again for another question.';

const STORAGE_FULL = 'Gemini’s file storage is full right now. Try again in a few hours, or analyze a smaller file.';

const randomName = () => `files/${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;

const isMissing = (error) => /\b(403|404)\b|PERMISSION_DENIED|NOT_FOUND|may not exist/i.test(String(error?.status ?? '') + String(error?.message ?? error));

/**
 * Deletes the files the host says are due: analyzed, failed past their retry time, or never used. A file Google no
 * longer has counts as deleted. Never throws: what fails stays due for the next call.
 */
export async function deleteDueUploads(ctx) {
  if (!ctx.uploads) return;
  let due;
  try {
    due = await ctx.uploads.due();
  } catch {
    return;
  }
  for (const name of due) {
    try {
      await ctx.ai.files.delete({ name });
      await ctx.uploads.deleted(name);
    } catch (error) {
      // Google has no such file: never uploaded, or already gone. The host decides whether to look again later, since
      // a link nobody used may still be used.
      if (isMissing(error)) await Promise.resolve(ctx.uploads.deleted(name, { missing: true })).catch(() => {});
    }
  }
}

/** Names this server gives uploads: nothing else in the project is ever touched by the sweep below. */
const UPLOAD_NAME = /^files\/[0-9a-f]{32}$/;

/**
 * Deletes, among every file of the API key, those this server created (files/<32 hex>) more than `olderThanMs` ago:
 * past the longest any can still be in use, whoever they belong to. For a host's scheduled task, so a file nobody
 * analyzed, or whose deletion failed, does not wait for its person to come back. Returns counts, never names.
 */
export async function deleteAbandonedUploads(ai, { olderThanMs, now = Date.now() }) {
  const counts = { deleted: 0, failed: 0 };
  const pager = await ai.files.list({ config: { pageSize: 100 } });
  const old = [];
  for await (const file of pager) {
    const created = Date.parse(file.createTime ?? '');
    if (UPLOAD_NAME.test(file.name ?? '') && Number.isFinite(created) && created < now - olderThanMs) old.push(file.name);
  }
  for (const name of old) {
    try {
      await ai.files.delete({ name });
      counts.deleted += 1;
    } catch (error) {
      if (isMissing(error)) counts.deleted += 1;
      else counts.failed += 1;
    }
  }
  return counts;
}

/** Opens a resumable upload under a new name and returns its link. Throws an Error the person can read. */
async function openUpload(ctx, { name, sizeBytes, mimeType }) {
  const base = new URL(ctx.baseUrl);
  let response;
  try {
    response = await fetch(new URL('/upload/v1beta/files', base), {
      method: 'POST',
      headers: {
        'x-goog-api-key': ctx.apiKey,
        'x-goog-upload-protocol': 'resumable',
        'x-goog-upload-command': 'start',
        'x-goog-upload-header-content-length': String(sizeBytes),
        'x-goog-upload-header-content-type': mimeType,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ file: { name } }),
    });
  } catch {
    throw new Error('Gemini could not be reached to open the upload. Try again in a few minutes.');
  }
  const body = await response.text();
  if (!response.ok) {
    if (response.status === 429 || /quota|storage|exhausted/i.test(body)) throw new Error(STORAGE_FULL);
    throw new Error(`Gemini could not open the upload (status ${response.status}). Try again in a few minutes.`);
  }
  const link = response.headers.get('x-goog-upload-url') ?? '';
  // The link goes into a shell command between single quotes: only Google's own host, and nothing a shell or the
  // quotes could take for something else. Never one that carries the key.
  let url;
  try {
    url = new URL(link);
  } catch {
    url = undefined;
  }
  const keyForms = [ctx.apiKey, encodeURIComponent(ctx.apiKey)];
  if (!url || url.host !== base.host || /['"$`\\\s%;|&<>]/.test(link.replace(/&upload_protocol=/, '')) || keyForms.some((k) => link.includes(k))) {
    throw new Error('Gemini returned an upload link this server cannot hand out. Try again in a few minutes.');
  }
  return link;
}

/** The commands that upload the file, with its path as their only blank. */
function commands(link) {
  // --globoff: curl would read [ ] and { } in the path as patterns.
  const headers = `--globoff -H 'X-Goog-Upload-Command: upload, finalize' -H 'X-Goog-Upload-Offset: 0'`;
  return [
    'macOS or Linux (Terminal):',
    `GEMINI_UPLOAD_FILE='/path/to/the/file'`,
    `curl -sS --fail-with-body -X POST ${headers} -T "$GEMINI_UPLOAD_FILE" '${link}'`,
    '',
    'Windows (PowerShell):',
    `$env:GEMINI_UPLOAD_FILE = 'C:\\path\\to\\the\\file'`,
    `curl.exe -sS --fail-with-body -X POST ${headers} -T "$env:GEMINI_UPLOAD_FILE" '${link}'`,
  ].join('\n');
}

/**
 * Reserves a name for the person, opens the upload under it and returns what the agent reads: the file's name, the
 * command and how long it lasts. The link is in that text only: it is never stored or logged here.
 */
export async function createUploadLink(ctx, { sizeBytes, mimeType }) {
  await deleteDueUploads(ctx);
  const name = randomName();
  await ctx.uploads.claim({ name, sizeBytes, mimeType });
  let link;
  try {
    link = await openUpload(ctx, { name, sizeBytes, mimeType });
  } catch (error) {
    await Promise.resolve(ctx.uploads.deleted(name)).catch(() => {});
    throw error;
  }
  return [
    `Upload link ready for a file of exactly ${sizeBytes} bytes (${mimeType}). Anyone with the link can upload to it, so do not show it or share it.`,
    '',
    `Put the file's path between the single quotes of the first line, then run both lines in a terminal on the computer that has the file. ` +
      `A single quote inside the path is written '\\'' in macOS or Linux, and '' in PowerShell.`,
    '',
    commands(link),
    '',
    `When the upload ends, curl prints the file's details. Then pass ${name} as the source of gemini_analyze_video, ` +
      `gemini_analyze_audio, gemini_transcribe_audio, gemini_analyze_image or gemini_analyze_document, or, for an image, ` +
      `among the references of gemini_generate_image. The file is deleted ` +
      `after one analysis. If it is not analyzed within ${ctx.uploads.lifetime}, it is deleted at your next request after ` +
      `that, and by Google 48 hours after the upload at the latest. If the upload is cut, ask for a new link.`,
  ].join('\n');
}

/**
 * Resolves a Files API name of the person's own into a content block. Any other, or one whose time has passed, gets
 * the same answer as one that never existed, without asking Google. The block carries Google's URI for the file,
 * never the text the person passed.
 */
export async function resolveUpload(ctx, kind, source, { kindOfMime, nounOf, waitUntilActive, keep = false, peek = false }) {
  const lifetime = ctx.uploads.lifetime;
  const name = uploadNameOf(source);
  const entry = name ? await ctx.uploads.get(name) : undefined;
  if (!entry) throw new Error(UPLOAD_NOT_FOUND(lifetime));
  const fileKind = kindOfMime(entry.mimeType);
  if (fileKind !== kind) throw new Error(`That file is ${nounOf(fileKind)}, not ${nounOf(kind)}. Pass it to the tool for ${nounOf(fileKind)}.`);
  // Taken at once, so two analyses never share a file: the first to end would delete it under the second.
  if (!peek) {
    const taken = await ctx.uploads.take(name);
    if (taken === 'busy') throw new Error(IN_USE);
    if (!taken) throw new Error(UPLOAD_NOT_FOUND(lifetime));
  }
  let file;
  try {
    await deleteDueUploads(ctx);
    try {
      file = await ctx.ai.files.get({ name });
    } catch (error) {
      if (isMissing(error)) throw Object.assign(new Error(NOT_UPLOADED), { notUploaded: true });
      throw error;
    }
    if (file.state === 'PROCESSING') file = await waitUntilActive(ctx, file);
    if (file.state === 'FAILED') throw new Error('Gemini could not process the uploaded file. Check that it is a valid file of its type, upload it again and try again.');
  } catch (error) {
    // Not uploaded yet: free again, with its own time. Anything else: kept a while, to try again.
    if (!peek) await ctx.uploads.settle(name, error.notUploaded ? 'released' : 'failed');
    throw error;
  }
  // Deep Research reads it after its call: the host deletes it later.
  if (keep) await ctx.uploads.settle(name, 'kept');
  return {
    block: { type: kind, uri: file.uri, mime_type: entry.mimeType },
    cleanup: async (failed) => {
      if (keep || peek) return;
      // A failed analysis keeps the file a while, to try again; a finished one deletes it now, or when it is due.
      await ctx.uploads.settle(name, failed ? 'failed' : 'done');
      if (failed) return;
      try {
        await ctx.ai.files.delete({ name });
        await ctx.uploads.deleted(name);
      } catch (error) {
        if (isMissing(error)) await ctx.uploads.deleted(name);
      }
    },
  };
}

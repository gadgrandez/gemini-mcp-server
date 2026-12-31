// Source resolution works without Node built-ins so the server also runs on
// Workers. Local paths and Files API names are only accepted when ctx.local is
// provided: a hosted server never uploads to the Files API, so a Files API
// name could only reach files stored under the host's own API key.

import { LinkError, openLink } from './links.js';
import { resolveUpload, uploadNameOf } from './uploads.js';

// MIME types accepted by the Gemini Interactions API, keyed by file extension.
export const MIME_BY_KIND = {
  video: {
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mpeg: 'video/mpeg',
    mpg: 'video/mpg',
    mov: 'video/mov',
    avi: 'video/avi',
    flv: 'video/x-flv',
    webm: 'video/webm',
    wmv: 'video/wmv',
    '3gp': 'video/3gpp',
  },
  audio: {
    wav: 'audio/wav',
    mp3: 'audio/mp3',
    aiff: 'audio/aiff',
    aif: 'audio/aiff',
    aac: 'audio/aac',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    flac: 'audio/flac',
    m4a: 'audio/m4a',
    opus: 'audio/opus',
    webm: 'audio/webm',
  },
  image: {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    heic: 'image/heic',
    heif: 'image/heif',
    gif: 'image/gif',
    bmp: 'image/bmp',
    tif: 'image/tiff',
    tiff: 'image/tiff',
  },
  document: {
    pdf: 'application/pdf',
    csv: 'text/csv',
  },
};

const YOUTUBE_RE = /^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//i;
const FILE_NAME_RE = /^files\/[\w-]+$/;
// Files API names, and URIs of Files API files, by any spelling.
const FILES_API_RE = /^files\/|^https?:\/\/[^/]*generativelanguage\.googleapis\.com\/(?:.*\/)?files\//i;

const HOSTED_SOURCES = 'an https:// URL, a gs:// URI, or a YouTube URL';

function basename(pathOrUrl) {
  const clean = pathOrUrl.split(/[?#]/)[0].replace(/[\\/]+$/, '');
  return clean.slice(clean.search(/[^\\/]*$/));
}

function extensionOf(pathOrUrl) {
  const name = basename(pathOrUrl);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

const KINDS = ['video', 'audio', 'image', 'document'];

/** What a tool that reads each kind asks for, in messages. */
const NOUNS = { video: 'a video', audio: 'an audio file', image: 'an image', document: 'a PDF or CSV document' };

/** The formats each kind accepts, in messages. */
const FORMATS = {
  video: 'an MP4, MPEG, MOV, AVI, FLV, WEBM, WMV or 3GP video',
  audio: 'a WAV, MP3, AIFF, AAC, OGG, FLAC, M4A, OPUS or WEBM audio file',
  image: 'a PNG, JPEG, WEBP, HEIC, HEIF, GIF, BMP or TIFF image',
  document: 'a PDF or CSV document',
};

/** Whether the source is a YouTube URL, which Gemini reads by reference. */
export const isYouTube = (source) => YOUTUBE_RE.test(String(source).trim());

/** Whether the source is a Files API name or URI, by any spelling. */
export const isFilesApi = (source) => FILES_API_RE.test(String(source).trim());

/** Whether the source is the ID of an image this server created (createServer's `images`). */
export const isImageId = (ctx, source) => Boolean(ctx.images?.isId(String(source).trim()));

/** The kind of a MIME type this server accepts. */
export const kindOfMime = (mime) => KINDS.find((kind) => Object.values(MIME_BY_KIND[kind]).includes(mime));

/** A Files API name or URI on a hosted server that keeps the person's uploads (createServer's `uploads`). */
const isUpload = (ctx, source) => !ctx.local && Boolean(ctx.uploads) && FILES_API_RE.test(String(source).trim());

const kindOfExtension = (extension) => KINDS.find((kind) => MIME_BY_KIND[kind][extension]);

/** An http(s) link this server opens to find its file type: not YouTube, not a Files API file. */
const isOpenableLink = (source) => /^https?:\/\//i.test(source) && !YOUTUBE_RE.test(source) && !FILES_API_RE.test(source);

/**
 * Opens a link once per request: a tool that found a source's kind by opening it does not open it again to check it
 * is no web page.
 */
function openOnce(ctx, url) {
  ctx.openedLinks ??= new Map();
  if (!ctx.openedLinks.has(url)) {
    ctx.openedLinks.set(url, openLink(url, { fetch: ctx.fetch, refusedHosts: ctx.refusedHosts, publicAddress: ctx.publicAddress, mimeByExtension: MIME_BY_KIND }));
  }
  return ctx.openedLinks.get(url);
}

/**
 * A link whose type was given or comes from its extension is still opened before it goes to Gemini: a link to
 * share a video, even one ending in .mp4, can open a web page, which Gemini would read, and charge for, as the
 * file. Only what is surely a web page is refused, and an address that may not be opened. A site that cannot be
 * opened, or answers with anything else, keeps the type given, as before.
 */
async function refusePage(ctx, kind, url, given) {
  if (!isOpenableLink(url)) return given;
  try {
    await typesBehind(ctx, url, NOUNS[kind]);
  } catch (error) {
    if (!(error instanceof LinkError) || error.code === 'unreachable' || error.code === 'timeout') return given;
    throw error;
  }
  return given;
}

/**
 * Opens a link and returns the extensions that may name its file, best first (lib/links.js). `wanted` says what
 * the tool reads, for the message when the link opens a web page.
 */
async function typesBehind(ctx, url, wanted) {
  const found = await openOnce(ctx, url);
  if (found === 'page') throw new LinkError(`That link opens a web page, not ${wanted}. Use the file’s direct link and try again.`);
  return found;
}

/** The kind of a file type, preferring the one the server named (audio or video) for a container of both. */
const kindFor = (extension, media) => (media && MIME_BY_KIND[media][extension] ? media : kindOfExtension(extension));

/** The MIME type of the file behind a link, for a tool that reads `kind`. */
async function mimeBehind(ctx, kind, url) {
  const { types, media } = await typesBehind(ctx, url, NOUNS[kind]);
  const extension = types.find((e) => MIME_BY_KIND[kind][e]);
  if (extension) return MIME_BY_KIND[kind][extension];
  const other = types.map((e) => kindFor(e, media)).find(Boolean);
  if (other) throw new LinkError(`That link opens ${NOUNS[other]}, not ${NOUNS[kind]}. Use a link to ${NOUNS[kind]} and try again.`);
  // A CSV has no signature: a site that sends it without saying so needs its type given.
  const csv = kind === 'document' ? ', or pass mimeType text/csv for a CSV,' : '';
  throw new LinkError(`That link opens an unsupported file type. Use a link to ${FORMATS[kind]}${csv} and try again.`);
}

/**
 * The kind of a source for tools that take files of any kind, and its MIME type when it had to be found: by
 * extension, else, for an http(s) link, by opening it. `accepts` narrows the extensions a tool takes; `formats`
 * names them for the person.
 *
 * @returns {Promise<{ kind: string, extension?: string, mimeType?: string }>}
 */
export async function sourceType(ctx, source, { accepts = () => true, formats = 'a video, audio file, image, PDF or CSV' } = {}) {
  const trimmed = String(source).trim();
  if (isImageId(ctx, trimmed)) return { kind: 'image' };
  if (isUpload(ctx, trimmed)) {
    // The kind of the person's own upload is its declared type; any other name is refused when it is resolved.
    const name = uploadNameOf(trimmed);
    const entry = name ? await ctx.uploads.get(name) : undefined;
    return { kind: (entry && kindOfMime(entry.mimeType)) || 'document' };
  }
  if (/^files\//.test(trimmed)) return { kind: 'document' };
  const known = kindOf(trimmed);
  if (known) return { kind: known, extension: extensionOf(trimmed) };
  if (!isOpenableLink(trimmed)) throw new Error(`Cannot infer the media kind of "${trimmed}" from its extension`);
  const { types, media } = await typesBehind(ctx, trimmed, 'a file');
  const extension = types.find((e) => kindOfExtension(e) && accepts(e));
  if (!extension) throw new LinkError(`That link opens an unsupported file type. Use a link to ${formats} and try again.`);
  const kind = kindFor(extension, media);
  return { kind, extension, mimeType: MIME_BY_KIND[kind][extension] };
}

export function guessMime(pathOrUrl) {
  const ext = extensionOf(pathOrUrl);
  for (const kind of ['video', 'audio', 'image', 'document']) {
    if (MIME_BY_KIND[kind][ext]) return MIME_BY_KIND[kind][ext];
  }
  return undefined;
}

export function kindOf(pathOrUrl) {
  const ext = extensionOf(pathOrUrl);
  for (const kind of ['video', 'audio', 'image', 'document']) {
    if (MIME_BY_KIND[kind][ext]) return kind;
  }
  return undefined;
}

/** Converts an Interactions API content block into a generateContent Part. */
export function toPart(block) {
  if (block.data) return { inlineData: { data: block.data, mimeType: block.mime_type } };
  const fileData = { fileUri: block.uri };
  if (block.mime_type) fileData.mimeType = block.mime_type;
  return { fileData };
}

export function mimeFor(kind, pathOrUrl, override) {
  if (override) return override;
  const ext = extensionOf(pathOrUrl);
  const mime = MIME_BY_KIND[kind][ext];
  if (!mime) {
    const supported = Object.keys(MIME_BY_KIND[kind]).join(', ');
    throw new Error(
      `Cannot infer a supported ${kind} MIME type from "${basename(pathOrUrl)}". ` +
        `Supported extensions: ${supported}. Pass mimeType explicitly, or convert the file ` +
        `(for example with ffmpeg) to a supported format.`,
    );
  }
  return mime;
}

async function waitUntilActive(ctx, file) {
  const { ai, config } = ctx;
  let current = file;
  const deadline = Date.now() + config.timeoutMs;
  while (current.state === 'PROCESSING') {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${current.name} to finish processing`);
    await new Promise((r) => setTimeout(r, 3000));
    current = await ai.files.get({ name: current.name });
  }
  if (current.state === 'FAILED') {
    throw new Error(`Gemini failed to process ${current.name}: ${current.error?.message || 'unknown error'}`);
  }
  return current;
}

/** Uploads a local file (local mode only) and waits until Gemini can use it. */
export async function uploadFile(ctx, filePath, mimeType, displayName) {
  const uploaded = await ctx.ai.files.upload({
    file: filePath,
    config: { mimeType, displayName: displayName || basename(filePath) },
  });
  return waitUntilActive(ctx, uploaded);
}

/** Text describing which sources this server accepts, for tool schemas. */
export function sourceDescription(ctx) {
  return ctx.local
    ? 'Absolute local file path, Files API name (files/...), https:// URL or gs:// URI'
    : 'https:// URL or gs:// URI';
}

/**
 * Turns a user-supplied source into an Interactions API content block.
 *
 * Accepted sources: an absolute local path, a Files API name ("files/abc123"),
 * an https URL, a gs:// URI, or (for video) a public YouTube URL. Without
 * ctx.local, local paths and Files API names (or Files API URIs) are rejected.
 *
 * Returns { block, cleanup } where cleanup deletes any file uploaded on the
 * caller's behalf, unless GEMINI_KEEP_UPLOADS or options.keepUpload is set.
 */
export async function resolveSource(ctx, kind, source, mimeTypeOverride, options = {}) {
  const { ai, config, local } = ctx;
  const noop = async () => {};
  if (!source || typeof source !== 'string') throw new Error('source is required');
  const trimmed = source.trim();

  // An image this server created, by the ID it returned: read from the host's store, never from the network.
  if (isImageId(ctx, trimmed)) {
    if (kind !== 'image') throw new Error(`An image ID must be passed where an image is expected, not as ${NOUNS[kind]}.`);
    const image = await ctx.images.get(trimmed);
    if (!image) {
      throw new Error(
        `That image ID was not found: an image ID lasts ${ctx.images.lifetime} from when the image is created, and works ` +
          'only for whoever created it. Create the image again and try again.',
      );
    }
    return { block: { type: 'image', data: image.data, mime_type: image.mimeType }, cleanup: noop };
  }

  if (isUpload(ctx, trimmed)) {
    return resolveUpload(ctx, kind, trimmed, { kindOfMime, nounOf: (k) => NOUNS[k], waitUntilActive, keep: Boolean(options.keepUpload), peek: Boolean(options.peekUpload) });
  }

  if (!local && FILES_API_RE.test(trimmed)) {
    throw new Error(
      `This server does not accept Files API files ("${trimmed}"). Pass ${HOSTED_SOURCES} instead.`,
    );
  }

  if (FILE_NAME_RE.test(trimmed)) {
    const file = await waitUntilActive(ctx, await ai.files.get({ name: trimmed }));
    return {
      block: { type: kind, uri: file.uri, mime_type: mimeTypeOverride || file.mimeType },
      cleanup: noop,
      note: `Files API: ${file.name}`,
    };
  }

  if (YOUTUBE_RE.test(trimmed)) {
    if (kind !== 'video') throw new Error('YouTube URLs are only supported by gemini_analyze_video');
    return { block: { type: 'video', uri: trimmed }, cleanup: noop };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    // A type given, or the extension's, is checked against a web page; without either, the link says its type.
    const given = mimeTypeOverride || MIME_BY_KIND[kind][extensionOf(trimmed)];
    const mimeType = given ? await refusePage(ctx, kind, trimmed, given) : await mimeBehind(ctx, kind, trimmed);
    return { block: { type: kind, uri: trimmed, mime_type: mimeType }, cleanup: noop };
  }

  if (/^gs:\/\//i.test(trimmed)) {
    return {
      block: { type: kind, uri: trimmed, mime_type: mimeFor(kind, trimmed, mimeTypeOverride) },
      cleanup: noop,
    };
  }

  if (!local) {
    throw new Error(`source must be ${HOSTED_SOURCES}. This server cannot read files on your computer.`);
  }

  if (!local.isAbsolute(trimmed)) {
    throw new Error(
      'source must be an absolute local path, a Files API name (files/...), an https:// URL, ' +
        'a gs:// URI, or a YouTube URL',
    );
  }

  const filePath = local.resolve(trimmed);
  const info = await local.statFile(filePath);
  const mimeType = mimeFor(kind, filePath, mimeTypeOverride);

  if (info.size <= config.inlineMaxBytes) {
    const data = await local.readBase64(filePath);
    return { block: { type: kind, data, mime_type: mimeType }, cleanup: noop };
  }

  const file = await uploadFile(ctx, filePath, mimeType);
  const keep = config.keepUploads || options.keepUpload;
  const cleanup = keep
    ? noop
    : async () => {
        try {
          await ai.files.delete({ name: file.name });
        } catch (e) {
          local.warn(`Could not delete ${file.name}: ${e.message}`);
        }
      };
  return {
    block: { type: kind, uri: file.uri, mime_type: file.mimeType || mimeType },
    cleanup,
    note: keep
      ? `Uploaded to Files API as ${file.name} (kept for 48 hours; reuse it as source to skip the upload)`
      : undefined,
  };
}

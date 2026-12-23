// Finding the type of a file behind an http(s) link that does not say it in its name. The link is opened with a
// GET for its first few kilobytes, never HEAD, which some sites refuse. Only public addresses are opened, each
// redirect target is checked like the first, and nothing from the link or its content is logged or returned:
// callers get a type, or an error that names neither.
//
// Works without Node built-ins, so it runs on Workers too. A name that resolves to a private address is only
// stopped by the platform (on Workers, the global_fetch_strictly_public compatibility flag).

/** Bytes read from a link: enough for every signature below and the start of a web page. */
const PEEK_BYTES = 4096;
/** Time for the whole check: every redirect and the bytes read. */
const LINK_TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 5;

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
// Names only a local network resolves.
const LOCAL_NAMES = /(^|\.)(localhost|local|internal|intranet|lan|home\.arpa|localdomain|corp|private)$/i;

function privateIpv4(host) {
  const m = host.match(IPV4);
  if (!m) return undefined;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (m.slice(1).some((p) => Number(p) > 255)) return true;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function privateIpv6(host) {
  if (!host.includes(':')) return undefined;
  const h = host.toLowerCase();
  return (
    h === '::' ||
    h === '::1' ||
    /^f[cd]/.test(h) ||
    /^fe[89ab]/.test(h) ||
    h.startsWith('::ffff:') ||
    h.startsWith('64:ff9b:') ||
    h.startsWith('ff')
  );
}

/**
 * Whether this server may open the address: http or https, no user name or password, no private, loopback,
 * link-local, shared (CGNAT), benchmark or multicast address, no local name and no host in refusedHosts (or
 * under one).
 */
export function mayOpen(address, refusedHosts = []) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  // "localhost." is localhost: the trailing dot only makes the name absolute.
  const host = (url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname).replace(/\.$/, '').toLowerCase();
  const ip = privateIpv4(host) ?? privateIpv6(host);
  if (ip === true) return false;
  if (ip === undefined) {
    // A bare number such as http://2130706433/ is an IPv4 address the URL parser already rewrote; any other name
    // without a dot only a local network resolves.
    if (!host.includes('.') || LOCAL_NAMES.test(host)) return false;
  }
  return !refusedHost(address, refusedHosts);
}

/** Whether the address's host is one of refusedHosts, or under one. */
function refusedHost(address, refusedHosts) {
  const host = new URL(address).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  return refusedHosts.some((refused) => host === refused || host.endsWith(`.${refused}`));
}

/**
 * Why a link could not be used. The message is for the person; it never contains the link or its content. `code`:
 * not_allowed (the address may not be opened), unreachable (the site failed or refused) or timeout.
 */
export class LinkError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const ascii = (bytes, start, end) => String.fromCharCode(...bytes.subarray(start, end));
const startsWith = (bytes, signature, at = 0) => signature.every((b, i) => bytes[at + i] === b);

// ISO base media brands, by what they hold. Any other brand is an MP4 that may be audio or video.
const AUDIO_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B ']);
const MOV_BRANDS = new Set(['qt  ']);
const GPP_BRANDS = /^3g/;
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx']);
const HEIF_BRANDS = new Set(['mif1', 'msf1', 'heif']);
// AVIF and other ISO image formats Gemini does not read: neither images it accepts nor MP4.
const OTHER_IMAGE_BRANDS = new Set(['avif', 'avis', 'avio', 'jxl ', 'crx ']);
const BMP_HEADERS = new Set([12, 40, 52, 56, 64, 108, 124]);

/**
 * The file's type from its first bytes, as file extensions (lib/sources.js) in order of preference: a container
 * that holds audio or video gives both, and the tool picks. Undefined when the bytes say nothing, as for CSV.
 */
export function typeFromBytes(bytes) {
  if (bytes.length < 4) return undefined;
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return ['png'];
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return ['jpg'];
  if (ascii(bytes, 0, 4) === 'GIF8') return ['gif'];
  // BMP: "BM", reserved bytes at zero and a known DIB header size, so a text that starts with "BM" is not one.
  if (ascii(bytes, 0, 2) === 'BM' && bytes.length >= 18 && bytes.subarray(6, 10).every((b) => b === 0) && BMP_HEADERS.has(bytes[14] | (bytes[15] << 8))) {
    return ['bmp'];
  }
  if (startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])) return ['tiff'];
  if (ascii(bytes, 0, 5) === '%PDF-') return ['pdf'];
  if (ascii(bytes, 0, 4) === 'RIFF' && bytes.length >= 12) {
    const form = ascii(bytes, 8, 12);
    if (form === 'WEBP') return ['webp'];
    if (form === 'WAVE') return ['wav'];
    if (form === 'AVI ') return ['avi'];
    return undefined;
  }
  if (ascii(bytes, 0, 4) === 'FORM' && bytes.length >= 12 && /^AIF[FC]$/.test(ascii(bytes, 8, 12))) return ['aiff'];
  if (ascii(bytes, 0, 4) === 'fLaC') return ['flac'];
  if (ascii(bytes, 0, 4) === 'OggS') return ['ogg'];
  if (ascii(bytes, 0, 3) === 'FLV') return ['flv'];
  if (startsWith(bytes, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11])) return ['wmv'];
  if (startsWith(bytes, [0x00, 0x00, 0x01, 0xba]) || startsWith(bytes, [0x00, 0x00, 0x01, 0xb3])) return ['mpeg'];
  // Matroska: only its WebM profile is accepted.
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return ascii(bytes, 0, Math.min(bytes.length, 64)).includes('webm') ? ['webm'] : undefined;
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === 'ftyp') {
    const brand = ascii(bytes, 8, 12);
    if (HEIC_BRANDS.has(brand)) return ['heic'];
    if (HEIF_BRANDS.has(brand)) return ['heif'];
    if (OTHER_IMAGE_BRANDS.has(brand)) return undefined;
    if (AUDIO_BRANDS.has(brand)) return ['m4a', 'mp4'];
    if (MOV_BRANDS.has(brand)) return ['mov'];
    if (GPP_BRANDS.test(brand)) return ['3gp'];
    return ['mp4', 'm4a'];
  }
  if (ascii(bytes, 0, 3) === 'ID3') return ['mp3'];
  // MPEG audio frames, with every field checked, so text in UTF-16 (FF FE) or other bytes are not taken for them.
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) {
    // ADTS: layer 00, protection bit either way, and a defined sampling frequency.
    if ((bytes[1] & 0xf6) === 0xf0 && ((bytes[2] >> 2) & 0x0f) < 13) return ['aac'];
    // MP3: layer III, a version that exists, a bitrate that is neither free nor invalid, a defined sample rate.
    const version = (bytes[1] >> 3) & 0x03;
    const bitrate = bytes[2] >> 4;
    if ((bytes[1] & 0x06) === 0x02 && version !== 1 && bitrate !== 0 && bitrate !== 15 && ((bytes[2] >> 2) & 0x03) !== 3) return ['mp3'];
  }
  return undefined;
}

const PAGE_START = /^(?:\ufeff)?\s*(<!doctype html|<html|<head|<body|<!--|<meta|<title|<script)/i;
const PAGE_TYPES = new Set(['text/html', 'application/xhtml+xml']);

/** Content types that name no particular file type. */
const VAGUE_TYPES = new Set(['application/octet-stream', 'binary/octet-stream', 'application/download', 'application/force-download', 'text/plain', '']);

/** Content types whose name differs from the one lib/sources.js uses, by extension. */
const TYPE_ALIASES = {
  'image/jpg': 'jpg',
  'image/pjpeg': 'jpg',
  'audio/mpeg': 'mp3',
  'audio/mpeg3': 'mp3',
  'audio/x-mp3': 'mp3',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/vnd.wave': 'wav',
  'audio/x-aiff': 'aiff',
  'audio/x-flac': 'flac',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aacp': 'aac',
  'audio/x-aac': 'aac',
  'video/quicktime': 'mov',
  'video/x-msvideo': 'avi',
  'video/msvideo': 'avi',
  'video/x-ms-wmv': 'wmv',
  'video/3gpp2': '3gp',
  'application/csv': 'csv',
  'text/comma-separated-values': 'csv',
};

/**
 * What a response says the file is: `types`, extensions in order of preference, from its first bytes, else its
 * Content-Type, else the file name in its Content-Disposition; and `media`, 'audio' or 'video' when the
 * Content-Type says so, which settles a container that holds either. `page` when it is a web page.
 *
 * @returns {'page' | { types: string[], media?: 'audio' | 'video' }}
 */
export function typeOfResponse(bytes, headers, mimeByExtension) {
  const contentType = (headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const top = contentType.split('/')[0];
  const media = top === 'audio' || top === 'video' ? top : undefined;
  const found = (types) => ({ types, ...(media ? { media } : {}) });
  const fromBytes = typeFromBytes(bytes);
  if (fromBytes) {
    if (!media || fromBytes.length < 2) return found(fromBytes);
    const said = (extension) => Boolean(mimeByExtension[media][extension]);
    return found([...fromBytes.filter(said), ...fromBytes.filter((extension) => !said(extension))]);
  }
  if (PAGE_TYPES.has(contentType) || PAGE_START.test(new TextDecoder().decode(bytes.subarray(0, 512)))) return 'page';
  if (!VAGUE_TYPES.has(contentType)) {
    const extension = TYPE_ALIASES[contentType] ?? extensionOfType(contentType, mimeByExtension);
    if (extension) return found([extension]);
  }
  const name = fileNameOf(headers.get('content-disposition') || '');
  const dot = name.lastIndexOf('.');
  return found(dot > 0 ? [name.slice(dot + 1).toLowerCase()] : []);
}

function extensionOfType(contentType, mimeByExtension) {
  for (const kind of Object.keys(mimeByExtension)) {
    for (const [extension, mime] of Object.entries(mimeByExtension[kind])) if (mime === contentType) return extension;
  }
  return undefined;
}

/** The file name a Content-Disposition gives, from filename* (RFC 5987) or filename. */
function fileNameOf(disposition) {
  const extended = disposition.match(/filename\*\s*=\s*[^']*'[^']*'([^;]+)/i);
  if (extended) {
    try {
      return decodeURIComponent(extended[1].trim());
    } catch {
      // Falls back to the plain name.
    }
  }
  return disposition.match(/filename\s*=\s*"?([^";]+)"?/i)?.[1]?.trim() ?? '';
}

const cantOpen = (reason) =>
  new LinkError(
    `Could not open that link: ${reason}. Check that the link opens the file without signing in and try again, ` +
      'or pass mimeType if you know the file’s type.',
    'unreachable',
  );
const NOT_ALLOWED =
  'That link leads to an address Gemini may not open, such as a private network or one with a user name and ' +
  'password. Use a public link and try again.';
const TOO_SLOW = 'The site of that link took too long to answer. Try again in a moment, or use another link.';

/** Reads up to `max` bytes of the body, then stops, whatever the server sends. */
async function peek(response, max, signal) {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  const aborted = new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  try {
    while (size < max) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(Math.min(size, max));
  let at = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, bytes.length - at);
    bytes.set(part, at);
    at += part.byteLength;
    if (at >= bytes.length) break;
  }
  return bytes;
}

/**
 * Opens a link to find what file it serves: what typeOfResponse says of the answer.
 * Throws a LinkError when the address may not be opened, the site fails or answers too slowly.
 *
 * @param {string} address
 * @param {{ fetch?: typeof fetch, refusedHosts?: string[], publicAddress?: (address: string) => boolean, mimeByExtension: object, timeoutMs?: number }} options
 *   `publicAddress` replaces the built-in rule for public addresses (mayOpen) with the host's own; refusedHosts still apply.
 */
export async function openLink(address, { fetch: fetchImpl = globalThis.fetch, refusedHosts = [], publicAddress, mimeByExtension, timeoutMs = LINK_TIMEOUT_MS }) {
  const opens = (url) => (publicAddress ? publicAddress(url) && !refusedHost(url, refusedHosts) : mayOpen(url, refusedHosts));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new LinkError(TOO_SLOW, 'timeout')), timeoutMs);
  try {
    let url = address;
    for (let hop = 0; ; hop++) {
      if (!opens(url)) throw new LinkError(NOT_ALLOWED, 'not_allowed');
      let response;
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          headers: { range: `bytes=0-${PEEK_BYTES - 1}`, accept: '*/*', 'user-agent': 'gemini-mcp-server' },
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason;
        throw cantOpen('the site could not be reached');
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        const location = response.headers.get('location');
        if (!location) throw cantOpen(`the site answered with status ${response.status} and no address`);
        if (hop >= MAX_REDIRECTS) throw cantOpen('it redirects too many times');
        try {
          url = new URL(location, url).toString();
        } catch {
          throw cantOpen('it redirects to an invalid address');
        }
        continue;
      }
      if (response.status >= 400 || response.status < 200) {
        await response.body?.cancel().catch(() => {});
        throw cantOpen(`the site answered with status ${response.status}`);
      }
      const bytes = await peek(response, PEEK_BYTES, controller.signal);
      return typeOfResponse(bytes, response.headers, mimeByExtension);
    }
  } catch (error) {
    if (error instanceof LinkError) throw error;
    throw controller.signal.aborted ? new LinkError(TOO_SLOW, 'timeout') : cantOpen('the site could not be reached');
  } finally {
    clearTimeout(timer);
  }
}

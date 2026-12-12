import { GoogleGenAI } from '@google/genai';

export const THINKING_LEVELS = ['low', 'medium', 'high'];
export const MEDIA_RESOLUTIONS = ['low', 'medium', 'high', 'ultra_high'];

function readBool(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

function readEnum(env, name, allowed, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  if (!allowed.includes(value)) {
    throw new Error(`${name} must be one of: ${allowed.join(', ')} (got "${raw}")`);
  }
  return value;
}

function readInt(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer (got "${raw}")`);
  }
  return value;
}

function readNonNegativeInt(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be zero or a positive integer (got "${raw}")`);
  }
  return value;
}

/**
 * Builds the server settings from GEMINI_* variables. `env` is any object
 * with string values: process.env for the stdio server, or the settings a
 * hosting platform passes per user.
 */
export function buildConfig(env = {}) {
  return Object.freeze({
    model: env.GEMINI_MODEL || 'gemini-3.8-flash',
    transcribeModel: env.GEMINI_TRANSCRIBE_MODEL || 'gemini-3.5-transcribe',
    imageModel: env.GEMINI_IMAGE_MODEL || 'gemini-nano-banana-3',
    embeddingModel: env.GEMINI_EMBEDDING_MODEL || 'gemini-embedding-2',
    researchAgent: env.GEMINI_RESEARCH_AGENT || 'deep-research-preview-04-2026',
    researchMaxAgent: env.GEMINI_RESEARCH_MAX_AGENT || 'deep-research-max-preview-04-2026',
    thinkingLevel: readEnum(env, 'GEMINI_THINKING_LEVEL', THINKING_LEVELS, 'low'),
    mediaResolution: readEnum(env, 'GEMINI_MEDIA_RESOLUTION', MEDIA_RESOLUTIONS, 'medium'),
    store: readBool(env, 'GEMINI_STORE', false),
    keepUploads: readBool(env, 'GEMINI_KEEP_UPLOADS', false),
    timeoutMs: readInt(env, 'GEMINI_TIMEOUT_MS', 15 * 60 * 1000),
    syncWaitMs: readNonNegativeInt(env, 'GEMINI_SYNC_WAIT_SECONDS', 45) * 1000,
    inlineMaxBytes: readInt(env, 'GEMINI_INLINE_MAX_MB', 20) * 1024 * 1024,
    progressIntervalMs: readInt(env, 'GEMINI_PROGRESS_INTERVAL_MS', 10_000),
    researchPollMs: readInt(env, 'GEMINI_RESEARCH_POLL_MS', 10_000),
  });
}

/** Creates the Gemini client for one API key. */
export function createClient(apiKey, config, baseUrl) {
  if (!apiKey) throw new Error('A Gemini API key is required');
  const httpOptions = { timeout: config.timeoutMs };
  if (baseUrl) httpOptions.baseUrl = baseUrl;
  // @google/genai 3 defaults to the v1 API, which lacks the preview models and
  // the Deep Research agent this server uses; stay on v1beta.
  return new GoogleGenAI({ apiKey, apiVersion: 'v1beta', httpOptions });
}

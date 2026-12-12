#!/usr/bin/env node

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createJobStore, createServer } from './server.js';
import { localFiles } from './lib/local-files.js';

if (!process.env.GEMINI_API_KEY) {
  throw new Error('GEMINI_API_KEY environment variable is required. See README.md for setup.');
}

// One store for the whole process: a 2026-07-28 client may be served by a
// fresh server instance per request, and its jobs must outlive each one.
const jobs = createJobStore();

const handle = serveStdio(() =>
  createServer({ apiKey: process.env.GEMINI_API_KEY, env: process.env, local: localFiles, jobs }),
);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    void handle.close().finally(() => process.exit(0));
  });
}

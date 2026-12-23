// Editing an image this server just created: the host keeps it (createServer's `images`), and its ID goes in
// references. Gemini is the mock server; the store is a Map, as a host's would be per person.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHttpHandler, createJobStore } from '../server.js';
import { startMockGemini } from './mock-gemini.mjs';

let mock;
const handlers = [];
before(async () => void (mock = await startMockGemini()));
after(async () => {
  await Promise.all(handlers.map((h) => h.close()));
  await mock?.close();
});

/** One person's images, as a host keeps them. `failing` makes save throw. */
function imageStore({ failing = false } = {}) {
  const kept = new Map();
  return {
    kept,
    lifetime: 'one hour',
    isId: (text) => /^image_[0-9a-f]{32}$/.test(text),
    save: (image) => {
      if (failing) throw new Error('database or disk is full');
      const id = `image_${randomBytes(16).toString('hex')}`;
      kept.set(id, image);
      return id;
    },
    get: async (id) => kept.get(id),
  };
}

async function connect(options = {}) {
  const opened = [];
  const handler = createHttpHandler({
    apiKey: 'key',
    baseUrl: mock.url,
    env: { GEMINI_PROGRESS_INTERVAL_MS: '200' },
    jobs: createJobStore(),
    fetch: async (url) => {
      opened.push(url);
      return new Response('nope', { status: 404 });
    },
    ...options,
  });
  handlers.push(handler);
  const client = new Client({ name: 'images-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://mcp.test/mcp'), { fetch: (url, init) => handler.fetch(new Request(url, init)) }));
  return { client, opened };
}

const textOf = (result) => result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const lastInteraction = () => mock.requests.filter((r) => r.path.endsWith('/interactions')).at(-1).body;
const interactions = () => mock.requests.filter((r) => r.path.endsWith('/interactions')).length;
const idIn = (text) => text.match(/Image ID: (image_[0-9a-f]{32}) \(to change this image, pass this ID in references; it lasts one hour\)/)?.[1];

test('an image created can be edited by its ID, and the edit again, without opening anything', async () => {
  const images = imageStore();
  const { client, opened } = await connect({ images });
  const created = await client.callTool({ name: 'gemini_generate_image', arguments: { prompt: 'a red bicycle' } });
  assert.equal(created.content[0].type, 'image');
  const first = idIn(textOf(created));
  assert.ok(first, textOf(created));
  assert.deepEqual(images.kept.get(first), { data: created.content[0].data, mimeType: 'image/jpeg' });

  const edited = await client.callTool({ name: 'gemini_generate_image', arguments: { prompt: 'make the background blue', references: [first] } });
  assert.deepEqual(lastInteraction().input[0], { type: 'image', data: created.content[0].data, mime_type: 'image/jpeg' });
  const second = idIn(textOf(edited));
  assert.ok(second && second !== first);

  await client.callTool({ name: 'gemini_generate_image', arguments: { prompt: 'add a bell', references: [second] } });
  assert.equal(lastInteraction().input[0].data, edited.content[0].data);
  // Other tools that take an image take it too.
  await client.callTool({ name: 'gemini_analyze_image', arguments: { source: second } });
  assert.deepEqual(Object.keys(lastInteraction().input[0]).sort(), ['data', 'mime_type', 'resolution', 'type']);
  await client.callTool({ name: 'gemini_chat', arguments: { prompt: 'what is this?', sources: [second] } });
  assert.equal(lastInteraction().input[0].type, 'image');
  const embedded = await client.callTool({ name: 'gemini_embed', arguments: { sources: [second] } });
  assert.equal(embedded.isError, undefined, textOf(embedded));
  assert.deepEqual(opened, []);
});

test('an ID that is unknown, altered or another person’s gives one answer, and Gemini is never called', async () => {
  const mine = imageStore();
  const theirs = imageStore();
  const { client } = await connect({ images: mine });
  const other = await connect({ images: theirs });
  const theirId = idIn(textOf(await other.client.callTool({ name: 'gemini_generate_image', arguments: { prompt: 'x' } })));
  const myId = idIn(textOf(await client.callTool({ name: 'gemini_generate_image', arguments: { prompt: 'x' } })));
  const altered = `${myId.slice(0, -1)}${myId.endsWith('0') ? '1' : '0'}`;
  for (const id of [theirId, altered, `image_${'0'.repeat(32)}`]) {
    const before = interactions();
    const result = await client.callTool({ name: 'gemini_generate_image', arguments: { prompt: 'edit', references: [id] } });
    assert.equal(
      textOf(result),
      'Error: That image ID was not found: an image ID lasts one hour from when the image is created, and works only for whoever created it. Create the image again and try again.',
    );
    assert.equal(interactions(), before);
  }
  const video = await client.callTool({ name: 'gemini_analyze_video', arguments: { source: myId } });
  assert.equal(textOf(video), 'Error: An image ID is an image, not a video. Pass it where an image is expected.');
});

test('an image the store cannot keep is still returned, without an ID', async () => {
  const { client } = await connect({ images: imageStore({ failing: true }) });
  const created = await client.callTool({ name: 'gemini_generate_image', arguments: { prompt: 'x' } });
  assert.equal(created.isError, undefined);
  assert.equal(created.content[0].type, 'image');
  assert.doesNotMatch(textOf(created), /Image ID/);
});

test('an image that arrives through gemini_job_status comes with its ID too', async () => {
  const images = imageStore();
  const { client } = await connect({ images, env: { GEMINI_SYNC_WAIT_SECONDS: '1' } });
  const started = await client.callTool({ name: 'gemini_generate_image', arguments: { prompt: 'SLOW' } });
  const jobId = textOf(started).match(/Job ID: (\S+)/)?.[1];
  assert.ok(jobId, textOf(started));
  let collected;
  for (let i = 0; i < 20 && !collected; i++) {
    const r = await client.callTool({ name: 'gemini_job_status', arguments: { jobId, waitSeconds: 1 } });
    if (!/^Still running/.test(textOf(r))) collected = r;
  }
  assert.equal(collected.content[0].type, 'image');
  assert.ok(images.kept.has(idIn(textOf(collected))));
});

test('the tool says how to edit only when the host keeps images; without a store nothing changes', async () => {
  const describe = async (options) => {
    const { client } = await connect(options);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'gemini_generate_image');
    return { description: tool.description, references: tool.inputSchema.properties.references.description, client };
  };
  const kept = await describe({ images: imageStore() });
  assert.match(kept.description, /Each image comes with an image ID: to change an image you created, pass its ID in references and say what to change\. An ID lasts one hour and only works here; it is not a link to open or share\./);
  assert.match(kept.references, /, or the image ID this tool returned with an image \(it lasts one hour\)$/);

  const plain = await describe({});
  assert.doesNotMatch(plain.description + plain.references, /image ID/);
  const created = await plain.client.callTool({ name: 'gemini_generate_image', arguments: { prompt: 'x' } });
  assert.doesNotMatch(textOf(created), /Image ID/);
  const id = await plain.client.callTool({ name: 'gemini_generate_image', arguments: { prompt: 'x', references: [`image_${'0'.repeat(32)}`] } });
  assert.match(textOf(id), /^Error: source must be an https:\/\/ URL, a gs:\/\/ URI, or a YouTube URL/);
});

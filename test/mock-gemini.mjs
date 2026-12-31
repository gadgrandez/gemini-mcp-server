// Minimal stand-in for the Gemini API used by the test suite. It records every
// request and answers the endpoints the server calls: Interactions (SSE) and
// the Files API (resumable upload, get, list, delete).
import { createServer } from 'node:http';

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const event of events) {
    res.write(`event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
}

function text(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers });
  res.end(body);
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function interactionEvents(body) {
  const id = 'int_test_1';
  const created = { event_type: 'interaction.created', interaction: { id, status: 'in_progress' } };
  const completed = {
    event_type: 'interaction.completed',
    interaction: {
      id,
      status: 'completed',
      usage: { total_input_tokens: 1200, total_output_tokens: 42, total_thought_tokens: 7 },
    },
  };

  if (body.tools?.some((t) => t.type === 'google_search')) {
    const annotations = [
      {
        type: 'url_citation',
        url: 'https://www.gob.pe/feriados',
        title: 'gob.pe',
        start_index: 0,
        end_index: 10,
      },
      { type: 'url_citation', url: 'https://www.gob.pe/feriados', title: 'gob.pe' },
    ];
    if (body.tools.some((t) => t.type === 'google_maps')) {
      annotations.push({
        type: 'place_citation',
        name: 'Café Tostado',
        url: 'https://maps.google.com/?cid=1',
      });
    }
    return [
      created,
      {
        event_type: 'step.start',
        index: 0,
        step: { type: 'google_search_call', id: 's1', arguments: { queries: ['feriados peru 2026'] } },
      },
      // The same call's arguments repeated in a delta are one query, not two.
      {
        event_type: 'step.delta',
        index: 0,
        delta: { type: 'google_search_call', arguments: { queries: ['feriados peru 2026'] } },
      },
      { event_type: 'step.stop', index: 0 },
      {
        event_type: 'step.start',
        index: 1,
        step: {
          type: 'google_search_result',
          call_id: 's1',
          result: [
            {
              search_suggestions:
                '<div class="chip"><a class="chip" href="https://www.google.com/search?q=feriados+peru+2026&amp;client=app">feriados <b>peru</b> 2026</a></div>',
            },
          ],
        },
      },
      { event_type: 'step.stop', index: 1 },
      // A second search step runs the same query again: Google bills it again.
      {
        event_type: 'step.start',
        index: 2,
        step: { type: 'google_search_call', id: 's2', arguments: { queries: ['feriados peru 2026'] } },
      },
      { event_type: 'step.stop', index: 2 },
      ...(body.tools.some((t) => t.type === 'google_maps')
        ? [
            {
              event_type: 'step.start',
              index: 3,
              step: { type: 'google_maps_call', id: 'm1', arguments: { queries: ['café de especialidad'] } },
            },
            { event_type: 'step.stop', index: 3 },
          ]
        : []),
      { event_type: 'step.start', index: 4, step: { type: 'model_output', content: [] } },
      { event_type: 'step.delta', index: 4, delta: { type: 'text', text: 'El 8 de diciembre es feriado.' } },
      { event_type: 'step.delta', index: 4, delta: { type: 'text_annotation_delta', annotations } },
      { event_type: 'step.stop', index: 4 },
      JSON.stringify(body.input || []).includes('CUTOFF') ? { ...completed, interaction: { ...completed.interaction, status: 'incomplete' } } : completed,
    ];
  }

  const input = JSON.stringify(body.input || []);

  if (input.includes('REFUSE')) {
    return [created, { event_type: 'error', error: { code: 'invalid_argument', message: 'bad request' } }];
  }

  if (input.includes('FAIL')) {
    return [
      created,
      { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } },
      { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'Partial' } },
      { event_type: 'step.stop', index: 0, usage: { total_input_tokens: 300, total_output_tokens: 5 } },
      { event_type: 'error', error: { code: 'internal', message: 'model overloaded' } },
    ];
  }

  if (input.includes('NOUSAGE')) {
    // The stream breaks after some text, and no event ever carried usage.
    return [
      created,
      { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } },
      { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'Partial answer' } },
      { event_type: 'error', error: { code: 'internal', message: 'stream broken' } },
    ];
  }

  if (input.includes('CUTOFF')) {
    // The answer reached max_output_tokens: Google ends the interaction as incomplete, as measured on 2026-12-31.
    return [
      created,
      { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } },
      { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'The video opens with' } },
      { event_type: 'step.stop', index: 0 },
      {
        event_type: 'interaction.completed',
        interaction: { id: 'int_cut', status: 'incomplete', usage: { total_input_tokens: 17622, total_output_tokens: 10, total_thought_tokens: 286 } },
      },
    ];
  }

  if (input.includes('AGENTIC')) {
    // Agentic video, as Google bills it: the frames and audio the model loaded while it watched are tool use tokens,
    // not input tokens (production charges of 2026-12-22: 36 input and 4,636 tool use tokens for a short video).
    return [
      created,
      { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } },
      { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'A cat jumps onto the table at 00:03.' } },
      { event_type: 'step.stop', index: 0 },
      {
        event_type: 'interaction.completed',
        interaction: {
          id: 'int_agentic',
          status: 'completed',
          usage: {
            total_input_tokens: 36,
            total_cached_tokens: 0,
            total_output_tokens: 440,
            total_thought_tokens: 3280,
            total_tool_use_tokens: 4636,
            input_tokens_by_modality: [{ modality: 'text', tokens: 36 }],
            tool_use_tokens_by_modality: [
              { modality: 'video', tokens: 4500 },
              { modality: 'audio', tokens: 136 },
            ],
          },
        },
      },
    ];
  }

  if (input.includes('HOPS')) {
    // Two continuation hops, as the SDK streams them with automatic continuation.
    return [
      { event_type: 'interaction.created', interaction: { id: 'hop_1', status: 'in_progress' } },
      { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } },
      { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'First half, ' } },
      { event_type: 'step.stop', index: 0 },
      {
        event_type: 'interaction.completed',
        interaction: {
          id: 'hop_1',
          status: 'requires_continuation',
          usage: {
            total_input_tokens: 100,
            total_output_tokens: 50,
            input_tokens_by_modality: [{ modality: 'text', tokens: 100 }],
          },
        },
      },
      { event_type: 'interaction.created', interaction: { id: 'hop_2', status: 'in_progress' } },
      { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } },
      { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'second half.' } },
      { event_type: 'step.stop', index: 0 },
      {
        event_type: 'interaction.completed',
        interaction: {
          id: 'hop_2',
          status: 'completed',
          usage: {
            total_input_tokens: 150,
            total_output_tokens: 20,
            input_tokens_by_modality: [{ modality: 'text', tokens: 150 }],
          },
        },
      },
    ];
  }

  if (String(body.model).includes('transcribe')) {
    return [
      created,
      { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } },
      { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'Hola Flavio. Buenos días.' } },
      {
        event_type: 'step.delta',
        index: 0,
        delta: {
          type: 'text_annotation_delta',
          annotations: [
            { type: 'word_info', text: 'Hola', speaker: 'spk_1', start_offset: '0.4s', end_offset: '0.8s' },
            { type: 'word_info', text: 'Flavio', speaker: 'spk_1', start_offset: '0.8s', end_offset: '1.2s' },
            { type: 'word_info', text: '.', speaker: 'spk_1', start_offset: '1.2s', end_offset: '1.2s' },
            {
              type: 'word_info',
              text: 'Buenos',
              speaker: 'spk_2',
              start_offset: '65.0s',
              end_offset: '65.4s',
            },
            { type: 'word_info', text: 'días', speaker: 'spk_2', start_offset: '65.4s', end_offset: '65.9s' },
          ],
        },
      },
      { event_type: 'step.stop', index: 0 },
      completed,
    ];
  }

  return [
    created,
    { event_type: 'step.start', index: 0, step: { type: 'thought' } },
    {
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'thought_summary', content: { type: 'text', text: 'private reasoning' } },
    },
    { event_type: 'step.stop', index: 0 },
    { event_type: 'step.start', index: 1, step: { type: 'model_output', content: [] } },
    { event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'A cat jumps ' } },
    { event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'onto a table at 00:12.' } },
    { event_type: 'step.stop', index: 1 },
    completed,
  ];
}

export async function startMockGemini() {
  const requests = [];
  const files = new Map();
  const uploads = new Map();
  const research = new Map();
  const flakyCounts = new Map();
  let counter = 0;

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://localhost');
    let body;
    const isJson = (req.headers['content-type'] || '').includes('json');
    if (isJson && raw.length) {
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        body = undefined; // binary upload chunk sent with a JSON content type
      }
    }
    requests.push({ method: req.method, path: url.pathname, headers: req.headers, body, bytes: raw.length });

    const port = server.address().port;

    if (req.method === 'POST' && /\/v1beta\/interactions$/.test(url.pathname) && body?.agent) {
      research.set('res_1', { polls: 0, agent: body.agent });
      return json(res, 200, { id: 'res_1', status: 'in_progress', agent: body.agent });
    }

    if (req.method === 'GET' && url.pathname === '/v1beta/interactions/res_failed') {
      return json(res, 200, {
        id: 'res_failed',
        status: 'failed',
        agent: 'deep-research-preview-04-2026',
        error: { message: 'agent crashed' },
        usage: { total_input_tokens: 900, total_output_tokens: 0 },
        steps: [{ type: 'google_search_call', arguments: { queries: ['a', 'b'] } }],
      });
    }

    if (req.method === 'GET' && url.pathname === '/v1beta/interactions/res_listed') {
      return json(res, 200, {
        id: 'res_listed',
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [
              {
                type: 'text',
                text: 'TPUs launched in 2016 [cite: 1].\n\n**Sources:**\n1. [example.com](https://example.com/tpu)',
                annotations: [{ type: 'url_citation', url: 'https://example.com/tpu', title: 'TPU paper' }],
              },
            ],
          },
        ],
      });
    }

    const researchMatch = url.pathname.match(/^\/v1beta\/interactions\/([\w-]+)$/);
    if (researchMatch && req.method === 'GET') {
      const state = research.get(researchMatch[1]);
      if (!state) return json(res, 404, { error: { code: 404, message: 'not found' } });
      state.polls += 1;
      if (state.polls < 3) return json(res, 200, { id: researchMatch[1], status: 'in_progress' });
      return json(res, 200, {
        id: researchMatch[1],
        status: 'completed',
        agent: state.agent,
        usage: {
          total_input_tokens: 250000,
          total_cached_tokens: 50000,
          total_output_tokens: 8000,
          total_thought_tokens: 2000,
          total_tool_use_tokens: 120000,
        },
        steps: [
          { type: 'user_input', content: [{ type: 'text', text: 'question' }] },
          // Planning text before the searches is not part of the report.
          { type: 'model_output', content: [{ type: 'text', text: 'Research plan: search TPU launches.' }] },
          { type: 'google_search_call', arguments: { queries: ['TPU history'] } },
          { type: 'google_search_result', result: [] },
          { type: 'google_search_call', arguments: { queries: ['TPU v4', 'TPU history'] } },
          { type: 'google_search_result', result: [] },
          { type: 'thought', summary: [] },
          {
            type: 'model_output',
            content: [
              {
                type: 'text',
                text: '# TPU history\n\nGoogle announced the first TPU in 2016.',
                annotations: [
                  { type: 'url_citation', url: 'https://example.com/tpu', title: 'TPU paper' },
                  { type: 'url_citation', url: 'https://example.com/tpu', title: 'TPU paper' },
                ],
              },
            ],
          },
          { type: 'thought', summary: [] },
          // The report continues in a second step.
          {
            type: 'model_output',
            content: [
              {
                type: 'text',
                text: '\n\n## Later generations\n\nTPU v4 followed in 2021.',
                annotations: [{ type: 'url_citation', url: 'https://example.com/v4', title: 'TPU v4' }],
              },
            ],
          },
        ],
      });
    }

    if (req.method === 'GET' && url.pathname === '/v1beta/models') {
      return json(res, 200, {
        models: [
          {
            name: 'models/gemini-3.8-flash',
            displayName: 'Gemini 3.8 Flash',
            inputTokenLimit: 1048576,
            outputTokenLimit: 65536,
            supportedActions: ['generateContent', 'countTokens'],
          },
          {
            name: 'models/gemini-embedding-2',
            displayName: 'Gemini Embedding 2',
            inputTokenLimit: 8192,
            outputTokenLimit: 1,
            supportedActions: ['embedContent'],
          },
        ],
      });
    }

    if (req.method === 'POST' && /:countTokens$/.test(url.pathname)) {
      const counted = body?.generateContentRequest;
      if (!counted) return json(res, 200, { totalTokens: 4321 });
      // A video counted as the quote asks (generateContentRequest), with Google's per-modality counts as measured on
      // 2026-12-31 for a 19 s YouTube video: video 1,292, audio 609 (19 s × 32), text 24. The file's address picks the
      // case: missing or deadbeef (Google's 400, as for a video that does not exist, or a live stream), slow, noaudio,
      // nodetails.
      const uri = (counted.contents?.[0]?.parts || []).find((p) => p.fileData)?.fileData?.fileUri || '';
      if (uri.includes('missing') || uri.includes('deadbeef')) return json(res, 400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Request contains an invalid argument.' } });
      if (uri.includes('veryslow')) await new Promise((r) => setTimeout(r, 2500));
      else if (uri.includes('slow')) await new Promise((r) => setTimeout(r, 1000));
      // down: Google failing every count; flaky: failing the first count of each address, answering the next.
      if (uri.includes('down')) return json(res, 503, { error: { code: 503, status: 'UNAVAILABLE', message: 'The service is currently unavailable.' } });
      if (uri.includes('flaky')) {
        flakyCounts.set(uri, (flakyCounts.get(uri) ?? 0) + 1);
        if (flakyCounts.get(uri) % 2 === 1) return json(res, 503, { error: { code: 503, status: 'UNAVAILABLE', message: 'The service is currently unavailable.' } });
      }
      // Its videoMetadata counts as Google counts it (measured 2026-12-31): fps multiplies the video, a clip takes its
      // share of video and audio.
      const meta = (counted.contents?.[0]?.parts || []).find((p) => p.fileData)?.videoMetadata || {};
      const full = 609 / 32;
      const at = (v, fallback) => (v === undefined ? fallback : Math.min(Number(String(v).replace(/s$/, '')), full));
      const share = (at(meta.endOffset, full) - at(meta.startOffset, 0)) / full;
      // An uploaded file's clip that doesn't start at 0 comes back without its frames, as Google counted it on 2026-12-31.
      const framesLost = uri.includes('/files/') && at(meta.startOffset, 0) > 0;
      const details = [{ modality: 'TEXT', tokenCount: 24 }, { modality: 'VIDEO', tokenCount: framesLost ? 0 : Math.round(1292 * (meta.fps ?? 1) * share) }];
      // shortaudio: a soundtrack that stops at 5 s, as the test pattern measured on 2026-12-31.
      if (uri.includes('shortaudio')) {
        const heard = Math.max(0, Math.min(at(meta.endOffset, full), 5) - at(meta.startOffset, 0));
        if (heard > 0) details.push({ modality: 'AUDIO', tokenCount: Math.round(32 * heard) });
      } else if (!uri.includes('noaudio')) details.push({ modality: 'AUDIO', tokenCount: Math.round(609 * share) });
      const totalTokens = details.reduce((sum, d) => sum + d.tokenCount, 0);
      return json(res, 200, uri.includes('nodetails') ? { totalTokens } : { totalTokens, promptTokensDetails: details });
    }

    if (req.method === 'POST' && /:batchEmbedContents$/.test(url.pathname)) {
      const n = body?.requests?.length || 1;
      const dims = body?.requests?.[0]?.outputDimensionality || 3072;
      const parts = (body?.requests || []).flatMap((r) => r.content?.parts || []);
      const textParts = parts.filter((p) => p.text !== undefined).length;
      const mediaParts = parts.length - textParts;
      const details = [];
      if (textParts) details.push({ modality: 'TEXT', tokenCount: textParts * 3 });
      if (mediaParts) details.push({ modality: 'IMAGE', tokenCount: mediaParts * 258 });
      return json(res, 200, {
        embeddings: Array.from({ length: n }, (_, i) => ({
          values: Array.from({ length: dims }, (_, j) => (i + 1) / (j + 1)),
        })),
        // The Gemini API documents usageMetadata.promptTokenDetails.
        usageMetadata: { promptTokenCount: textParts * 3 + mediaParts * 258, promptTokenDetails: details },
      });
    }
    if (req.method === 'POST' && /:embedContent$/.test(url.pathname)) {
      const dims = body?.outputDimensionality || 3072;
      return json(res, 200, { embedding: { values: Array.from({ length: dims }, (_, j) => 1 / (j + 1)) } });
    }

    // Image generation: one unary interaction. A thought step carries an interim image that is not the result.
    if (req.method === 'POST' && /\/v1beta\/interactions$/.test(url.pathname) && body?.response_format?.type === 'image') {
      const noImage = JSON.stringify(body.input || []).includes('NOIMAGE');
      if (JSON.stringify(body.input || []).includes('SLOW')) await new Promise((r) => setTimeout(r, 1500));
      const content = [{ type: 'text', text: 'Here is your hummingbird.' }];
      // BIGIMAGE: an image larger than one stored value may be (1 MiB).
      const image = JSON.stringify(body.input || []).includes('BIGIMAGE') ? Buffer.alloc(3 * 1024 * 1024 + 7, 'big-image') : Buffer.from('final-image');
      if (!noImage) content.push({ type: 'image', mime_type: 'image/jpeg', data: image.toString('base64') });
      return json(res, 200, {
        id: 'int_image_1',
        status: 'completed',
        model: body.model,
        steps: [
          { type: 'thought', summary: [{ type: 'image', mime_type: 'image/jpeg', data: Buffer.from('draft').toString('base64') }] },
          { type: 'model_output', content },
        ],
        usage: {
          total_input_tokens: 25,
          total_output_tokens: noImage ? 8 : 1128,
          total_thought_tokens: 150,
          output_tokens_by_modality: noImage
            ? [{ modality: 'text', tokens: 8 }]
            : [{ modality: 'text', tokens: 8 }, { modality: 'image', tokens: 1120 }],
        },
      });
    }

    if (req.method === 'POST' && /\/v1beta\/interactions$/.test(url.pathname)) {
      // Google refuses the request before any processing: nothing is billed.
      if (JSON.stringify(body?.input || []).includes('REJECT')) {
        return json(res, 400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Request contains an invalid argument.' } });
      }
      // Google fails on its side, with nothing said about usage. No wait between the SDK's retries.
      if (JSON.stringify(body?.input || []).includes('OVERLOADED')) {
        return json(res, 500, { error: { code: 500, status: 'INTERNAL', message: 'Internal error.' } }, { 'retry-after-ms': '0' });
      }
      const slow = JSON.stringify(body?.input || []).includes('SLOW');
      if (slow) await new Promise((r) => setTimeout(r, 1500));
      return sse(res, interactionEvents(body || {}));
    }

    // Resumable uploads as the real Files API answered on 2026-12-23: a name of the caller's own is kept, the same name
    // twice is 409, the declared size is enforced when the upload is finalized, and a finished link takes no more.
    if (req.method === 'POST' && url.pathname === '/upload/v1beta/files' && !url.searchParams.has('upload_id')) {
      const wanted = body?.file?.name;
      if (wanted && !/^files\/[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(wanted)) {
        return json(res, 400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'File resource name may only contain lowercase alphanumeric characters or dashes (-)' } });
      }
      // A declared size of 1234567 bytes stands for Google's shared storage being full.
      if (req.headers['x-goog-upload-header-content-length'] === '1234567') {
        return json(res, 429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'File storage quota exceeded.' } });
      }
      counter += 1;
      const name = wanted || `files/mock${counter}`;
      uploads.set(name, {
        name,
        displayName: body?.file?.displayName ?? body?.file?.display_name,
        mimeType: body?.file?.mimeType || req.headers['x-goog-upload-header-content-type'],
        declared: Number(req.headers['x-goog-upload-header-content-length'] || 0),
        received: 0,
        status: 'active',
      });
      return json(
        res,
        200,
        {},
        {
          'x-goog-upload-url': `http://127.0.0.1:${port}/upload/v1beta/files?upload_id=${name.slice('files/'.length)}-${counter}&upload_protocol=resumable`,
          'x-goog-upload-status': 'active',
        },
      );
    }

    if (req.method === 'POST' && url.searchParams.get('upload_protocol') === 'resumable') {
      const name = `files/${url.searchParams.get('upload_id').replace(/-\d+$/, '')}`;
      const upload = uploads.get(name);
      const command = String(req.headers['x-goog-upload-command'] || '');
      if (!upload) return json(res, 404, { error: { code: 404, message: 'unknown upload' } });
      if (upload.status !== 'active') return text(res, 400, 'Upload has already been terminated.', { 'x-goog-upload-status': upload.status });
      if (command.includes('cancel')) {
        upload.status = 'cancelled';
        return text(res, 200, '', { 'x-goog-upload-status': 'cancelled' });
      }
      upload.received += raw.length;
      if (!command.includes('finalize')) return text(res, 200, '', { 'x-goog-upload-status': 'active' });
      if (upload.declared && upload.received !== upload.declared) {
        upload.status = 'final';
        return text(res, 400, `Can not finalize upload.  Current size is ${upload.received}.  Expected final size is ${upload.declared}.`);
      }
      if (files.has(name)) {
        upload.status = 'final';
        return json(res, 409, { error: { code: 409, status: 'ALREADY_EXISTS', message: `${name.slice(6)} already exists.` } });
      }
      upload.status = 'final';
      const file = {
        name,
        displayName: upload.displayName,
        mimeType: upload.mimeType,
        uri: `https://generativelanguage.googleapis.com/v1beta/${name}`,
        sizeBytes: String(upload.received),
        state: 'PROCESSING',
        createTime: new Date().toISOString(),
      };
      files.set(name, file);
      return json(res, 200, { file }, { 'x-goog-upload-status': 'final' });
    }

    const fileMatch = url.pathname.match(/^\/v1beta\/(files\/[\w-]+)$/);
    if (fileMatch && req.method === 'GET') {
      const file = files.get(fileMatch[1]);
      // Google answers 403 for a file that does not exist, or no longer does (2026-12-23).
      if (!file) return json(res, 403, { error: { code: 403, message: 'You do not have permission to access the File or it may not exist.', status: 'PERMISSION_DENIED' } });
      file.state = 'ACTIVE';
      return json(res, 200, file);
    }
    if (fileMatch && req.method === 'DELETE') {
      if (!files.delete(fileMatch[1])) return json(res, 403, { error: { code: 403, message: 'You do not have permission to access the File or it may not exist.', status: 'PERMISSION_DENIED' } });
      return json(res, 200, {});
    }
    if (req.method === 'GET' && url.pathname === '/v1beta/files') {
      return json(res, 200, { files: [...files.values()] });
    }

    json(res, 404, { error: { code: 404, message: `unhandled ${req.method} ${url.pathname}` } });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    files,
    close: () => new Promise((r) => server.close(r)),
  };
}

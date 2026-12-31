# Gemini MCP Server

A [Model Context Protocol](https://modelcontextprotocol.io) server that gives Claude, or any MCP client, the ability to watch video, listen to audio and read documents through the Gemini API. The client sends a file or URL and a question; Gemini processes the media and returns text the client can keep working with. It also exposes Gemini capabilities an MCP client does not have on its own: Google Search and Google Maps grounding, Deep Research reports, image generation and editing, multimodal embeddings, Gemini token counts and an independent second opinion.

Built on the [`@google/genai`](https://www.npmjs.com/package/@google/genai) SDK and the Gemini Interactions API. Fork of [salviz/gemini-mcp-server](https://github.com/salviz/gemini-mcp-server).

## Tools

| Tool | Purpose |
| --- | --- |
| `gemini_analyze_video` | Watch a video (frames and soundtrack) and answer a question. Local file, Files API name, https/gs URL or public YouTube URL. |
| `gemini_analyze_audio` | Listen to audio and answer a question: summary, speakers, tone, music, sound events, moments by `MM:SS`. |
| `gemini_transcribe_audio` | Transcript from the dedicated transcription model, with speaker labels and `MM:SS` timestamps. |
| `gemini_analyze_image` | Ask about an image, up to `ultra_high` resolution for dense text and small details. |
| `gemini_analyze_document` | Ask about a PDF or CSV, including scanned pages and figures. |
| `gemini_deep_research` | Start a Deep Research task: an agent that searches the web and writes a cited report. Optional PDFs or images as extra sources. |
| `gemini_check_research` | Collect a Deep Research report; call it again until the report is ready. |
| `gemini_search` | Answer with Google Search grounding, returning sources and Google's search suggestions. `maps: true` adds Google Maps grounding for places. |
| `gemini_embed` | Embeddings with `gemini-embedding-2` for text, images, audio, video and PDFs in one vector space. |
| `gemini_count_tokens` | Count input tokens for a prompt and files, to estimate cost before a large analysis. |
| `gemini_list_models` | List the Gemini models available to the API key, or those the host offers. |
| `gemini_chat` | Ask a Gemini model directly, for a second opinion or review, with optional files as context. |
| `gemini_generate_image` | Create an image from a description, or edit and combine reference images. Returns the image. |
| `gemini_upload_file` | Upload a file once and reuse its `files/...` name across several questions. |
| `gemini_job_status` | Collect the result of a call that returned a job ID because it was still running. |
| `gemini_list_files` | List files stored in the Files API. |
| `gemini_delete_file` | Delete a file from the Files API. |

`gemini_upload_file`, `gemini_list_files` and `gemini_delete_file` are offered by the local (stdio) server only; see [Hosted use](#hosted-use).

### Sources

Every analysis tool takes a `source`:

- An absolute local path. Files up to 20 MB are sent inline; larger files are uploaded to the Files API, used, and deleted afterwards.
- A Files API name such as `files/abc123`, returned by `gemini_upload_file`.
- An `https://` URL or a `gs://` URI.
- A public YouTube URL (video only).

Hosted servers accept only `https://` URLs, `gs://` URIs and YouTube URLs.

The type of a file comes from `mimeType` when given, else from the extension. Every `http` or `https` link except YouTube is opened before it goes to Gemini: a link to share a video, even one ending in `.mp4`, can open a web page, which Gemini would read, and bill, as the file. With a type given or a known extension, only a web page and an address that may not be opened are refused; a site that cannot be opened keeps the type given. A link whose name has no known extension, such as `https://picsum.photos/200`, is opened to find its type: a `GET` for its first 4 KB (never `HEAD`, which some sites refuse), read from the file's first bytes, else its `Content-Type`, else the file name in its `Content-Disposition`. A container that holds audio or video, such as WebM or MP4, is audio for the audio tools and video for the video tool. Only public `http` and `https` addresses are opened: never private, loopback, link-local, shared or multicast addresses, local names, or addresses with a user name and password, and each redirect (at most 5) is checked again. The whole check takes at most 5 seconds, sends no credentials or cookies, and never logs or returns the link or its content. A link that opens a web page, such as a file viewer, is refused with a message asking for the file's direct link. `gs://` URIs still need an extension or `mimeType`.

Supported formats: MP4, MPEG, MOV, AVI, FLV, WebM, WMV and 3GP for video; WAV, MP3, AIFF, AAC, OGG, FLAC, M4A, Opus and WebM for audio; PNG, JPEG, WebP, HEIC, HEIF, GIF, BMP and TIFF for images; PDF and CSV for documents. Other containers, such as MKV, need conversion first (`ffmpeg -i in.mkv -c copy out.mp4`).

### Video processing

`gemini_analyze_video` uses agentic processing by default: the model navigates the timeline and loads transcript, frames or audio segments as it needs them, which uses far fewer tokens on long videos. Static processing samples frames at a fixed rate and is selected automatically when `startOffset`, `endOffset` or `fps` are set.

### Transcription

`gemini_transcribe_audio` labels speakers and adds timestamps by default. With either option enabled, audio is limited to 30 minutes; with both disabled, the limit is 1 hour. `customVocabulary` and `smart` mode require both options disabled.

### Deep Research

Deep Research takes several minutes. `gemini_deep_research` returns the report if it finishes within the call window and an interaction ID otherwise; `gemini_check_research` polls for up to `waitSeconds` per call and returns the report once it is ready. Both tools accept `outputPath` to save the report as Markdown. `depth: "max"` uses the more thorough agent. Deep Research runs in the background on Google's side, which stores the interaction there whatever `GEMINI_STORE` says. Documents passed to it stay in the Files API for 48 hours.

### Google Search

`gemini_search` returns Gemini's grounded answer followed by its sources, any Google Maps sources and Google's search suggestions as links. Google's terms for grounded results require showing them to the user together with their search suggestions and without modifying the grounded answer. With Gemini 3 and newer models, the first 5,000 search queries per month are free, shared across those models; after that, each query costs $14 per 1,000. One call can run several queries, and the response reports how many it ran.

### Embeddings

`gemini_embed` returns one vector per item by default, or a single vector for all items with `mode: "aggregate"`. Limits per request: 8,192 tokens, 6 images (PNG, JPEG), 180 seconds of audio (MP3, WAV), 120 seconds of video (MP4, MOV) and one PDF of up to 6 pages. Dimensions range from 128 to 3072 (default 3072). The response shows a preview; `outputPath` saves the full vectors as JSON.

### Image generation

`gemini_generate_image` uses Nano Banana 3 (`gemini-nano-banana-3`) by default and returns the image as MCP image content, followed by any text Gemini wrote. Pass up to 14 `references` to edit an image, combine several, or keep a character or style. `aspectRatio` takes 1:1, 2:3, 3:2, 3:4, 4:3, 4:5, 5:4, 9:16, 16:9, 21:9, 1:4, 4:1, 1:8 or 8:1; without it Gemini follows the references, or makes a square. `imageSize` is `1K` (default), `2K` or `4K`; hosted servers offer 1K and 2K only, since a 4K image is several megabytes in one tool result. The local server also takes `outputPath` to save the image. Images Gemini draws while thinking are not returned. Every image carries Google's SynthID watermark. Nano Banana 3 costs US$0.0336 for a 1K image and US$0.0504 for a 2K one, plus prompt and thinking tokens.

## Requirements

- Node.js 24 LTS or later
- A Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey)

## Installation

```bash
git clone https://github.com/gadgrandez/gemini-mcp-server.git
cd gemini-mcp-server
npm ci
npm test
```

### Claude Desktop

From the Claude menu in the system menu bar, open **Settings…**, go to the **Developer** tab and click **Edit Config**. The file lives at:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

Add the server under `mcpServers`, using the absolute path to `node` (`which node` on macOS, `where node` on Windows) and to `index.js`:

```json
{
  "mcpServers": {
    "gemini": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/you/gemini-mcp-server/index.js"],
      "env": {
        "GEMINI_API_KEY": "your-api-key"
      }
    }
  }
}
```

Quit Claude Desktop completely and open it again. To confirm the server loaded, click **Add files, connectors, and more** in the message box, open **Connectors → Manage connectors** and select **gemini**.

If it does not appear, the server's stderr is in `~/Library/Logs/Claude/mcp-server-gemini.log` on macOS and `%APPDATA%\Claude\logs\mcp-server-gemini.log` on Windows.

### Claude Code

```bash
claude mcp add gemini --scope user -e GEMINI_API_KEY=your-api-key -- node /absolute/path/to/gemini-mcp-server/index.js
```

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `GEMINI_API_KEY` | (required) | Gemini API key. |
| `GEMINI_MODEL` | `gemini-3.8-flash` | Model for video, audio, image and document analysis. `gemini-4-argon` for the most demanding questions. |
| `GEMINI_TRANSCRIBE_MODEL` | `gemini-3.5-transcribe` | Model for `gemini_transcribe_audio`. |
| `GEMINI_EMBEDDING_MODEL` | `gemini-embedding-2` | Model for `gemini_embed`. |
| `GEMINI_IMAGE_MODEL` | `gemini-nano-banana-3` | Model for `gemini_generate_image`. |
| `GEMINI_RESEARCH_AGENT` | `deep-research-preview-04-2026` | Deep Research agent for `depth: "standard"`. |
| `GEMINI_RESEARCH_MAX_AGENT` | `deep-research-max-preview-04-2026` | Deep Research agent for `depth: "max"`. |
| `GEMINI_THINKING_LEVEL` | `low` | `low`, `medium` or `high`. Each call can override it with `thinkingLevel`. |
| `GEMINI_MEDIA_RESOLUTION` | `medium` | `low`, `medium`, `high` or `ultra_high` tokens per image or video frame. Each call can override it with `resolution`. |
| `GEMINI_STORE` | `false` | Whether Google stores requests in the AI Studio logs of the API key's project. |
| `GEMINI_KEEP_UPLOADS` | `false` | Keep files uploaded on the client's behalf for 48 hours instead of deleting them after the call. |
| `GEMINI_INLINE_MAX_MB` | `20` | Largest file sent inline; larger files go through the Files API. |
| `GEMINI_TIMEOUT_MS` | `900000` | Maximum time for a single request to Gemini, including uploads. |
| `GEMINI_SYNC_WAIT_SECONDS` | `45` | Call window: how long a tool call waits before returning a job ID. `0` waits until the work finishes. |

Model IDs change as Google releases and retires models; the [Gemini API release notes](https://ai.google.dev/gemini-api/docs/changelog) list the current ones.

## Behavior notes

- The server speaks MCP 2026-07-28 and still serves clients that use the 2025 protocol revisions.
- Hosted use: see [Hosted use](#hosted-use).
- Responses stream from the Interactions API, which keeps long video analyses alive without server-side storage.
- Every tool call returns within the call window (45 seconds by default), which keeps it under client and remote-bridge timeouts such as the 60-second limit when a claude.ai session reaches the server through the Claude desktop app. Work that takes longer keeps running in the server process and the call returns a job ID; `gemini_job_status` returns the result. Results are kept in memory for up to an hour after the job finishes and are lost if the server restarts.
- During long calls the server sends MCP progress notifications every 10 seconds.
- Each response ends with the model used and its token counts.
- Uploaded files count toward the Files API quota and expire after 48 hours.

## Hosted use

`createHttpHandler({ apiKey, jobs, onUsage })` from the package returns a web-standard `{ fetch }` handler (Cloudflare Workers, Deno, Bun). Give each user their own `createJobStore()` and reuse it across their requests. `createServer` takes the same options.

`createJobStore()` keeps results in memory, so they are lost when the platform restarts or unloads the process. A host can pass its own store instead, for example one that writes to a database: see `JobStore` in `lib/jobs.js`. Its `get` may be asynchronous, and its optional `handOver(job)` is called before a tool call returns a job ID, so it only has to store results that someone will collect.

A host that accepts only some models passes `models`, the model IDs each tool accepts, for example `{ gemini_chat: ['gemini-3.8-flash'], gemini_generate_image: ['gemini-nano-banana-3'] }`. Each tool's `model` argument then names them, and `gemini_list_models` lists only them, with the tools each one works with and the token limits Google gives. Tools left out accept any model ID. `refusedHosts` names hosts (and their subdomains) never opened to find a link's type, such as the host's own; `publicAddress`, a function that takes an address and says whether it is public, replaces the built-in rule for a host that keeps its own (refused hosts still apply); `fetch` replaces the global `fetch` used to open them.

`images` lets the person edit an image `gemini_generate_image` just created, in the same conversation: the host keeps each image for a while and the result gives its ID, such as `image_…`, which `references` (and any other image source) accepts. The image is read from the host's store, never fetched; an unknown, altered or expired ID, or another person's, gets one answer asking to create the image again. It is an object with `save({ data, mimeType })` returning the ID (or `undefined` when it could not keep the image, which is then returned without one), `get(id)`, `isId(text)` and `lifetime`, such as `"one hour"`. Give each person a store of their own. Without it, images come without an ID.

`uploads` lets the person upload a large file (up to 2 GB) from their own computer straight to the Files API: `gemini_upload_link` takes the file's size and type, opens a resumable upload under a name the server picks (`files/<32 hex>`), records it in the host's store, and returns that name with a `curl` command for macOS, Linux and Windows whose only blank is the file's path. The bytes never pass through the server, and the link is never stored or logged. The analysis tools then accept that name, by any spelling, only for whoever uploaded it; any other gets the same answer as a name that never existed, without asking Google. The file is deleted after one analysis; a failed analysis keeps it a while to try again, and an unused upload is deleted when the store says it is due (`sweepUploads`, with the person's key, at their next call). It needs an agent that can run commands on that computer, such as Claude Code. See `UploadStore` in `server.js`.

`limits` are the host's limits for the call in that request (`CallLimits` in `server.js`), obeyed as they come: `maxOutputTokens` goes to Google as `generation_config.max_output_tokens` (thinking tokens included) in the analysis tools, `gemini_chat` and `gemini_search` (not yet in transcription, image creation, Deep Research or embeddings), and an answer cut at it tells the agent the limit and to ask a narrower question or a shorter clip; `processing: 'static'` makes `gemini_analyze_video` static even if the agent asked for agentic, and the answer says so in one line; `forced: 'balance'`, when the video runs static, replaces that line with one saying the balance does not cover agentic mode. Without `limits`, calls run as before.

`quote({ apiKey, tool, arguments, limits, uploads })` says what a call will read before it runs, for a host that charges first (`Quote` in `server.js`). For `gemini_analyze_video` with a YouTube URL, or the person's own upload when the host passes `uploads` (looked at, never taken), it asks Google's `countTokens` (free) with the video, the prompt and the resolution the call will send: the input is text + audio + video × frames per second for static processing, Google's count as is for agentic; the duration is the audio tokens over 32; a clip takes its share of the media tokens, rounded up. Google's 400 to a YouTube video (one that does not exist, private or live, as measured) gives `rejected: 'video_unavailable'`; to an upload, `counted_by: 'none'`; a count that fails or takes over 5 seconds gives `counted_by: 'none'`. Other sources and other tools are not counted yet (`counted_by: 'none'`), with their output cap and what they may add (`extras`). It never throws.

Without the `local` option, the server reads no local files and never uploads to the Files API, so it also refuses Files API names (`files/...`) and Files API URIs as sources, except the person's own uploads when the host passes `uploads`, including Deep Research documents, and does not offer `gemini_upload_file`, `gemini_list_files` or `gemini_delete_file`. Those would only reach the storage of the host's own API key.

### Usage reports

`onUsage(report)` is called once at the end of every unit of work Google bills, so a host that pays with one API key can charge each user for exactly what Google charged. The stdio server does not use it.

```ts
interface UsageReport {
  tool: string;              // gemini_chat, gemini_search, gemini_analyze_video, gemini_analyze_audio,
                             // gemini_transcribe_audio, gemini_analyze_image, gemini_analyze_document,
                             // gemini_deep_research, gemini_check_research, gemini_embed or
                             // gemini_generate_image
  model: string;             // model or agent ID actually used
  state: 'done' | 'pending';
  usage?: object;            // Interactions API `usage` as Google returned it (total_input_tokens,
                             // total_cached_tokens, total_output_tokens, total_thought_tokens,
                             // total_tool_use_tokens, *_by_modality, grounding_tool_count)
  embedding?: { modality: string; tokens: number }[]; // gemini_embed input tokens per modality
  searchQueries: number;     // every Google Search and Maps query Gemini ran, not deduplicated
  workRef?: string;          // Deep Research interaction ID
  billed?: false;            // Google refused the request before processing it (a 4xx to its creation)
  counted_input_tokens?: number | null; // without Google's usage: the input as quote() counts it
  output_tokens?: number | null;        // without Google's usage: the returned text, by countTokens
  output_cap?: number;       // without Google's usage: the max_output_tokens sent, else 8192
}
```

- Interactions (chat, search, media and transcription) report `done` when the stream ends, also when it fails; `usage` is omitted when Google returned none. Continuation hops of one call are summed.
- An interaction without Google's usage reports `billed: false` when Google refused the request before processing it (a 4xx before any event), and otherwise `counted_input_tokens` (counted again as `quote()` counts it; `null` for tools it does not count), `output_tokens` (the text Google returned, by `countTokens`) and `output_cap`. A count that fails is `null`.
- `gemini_generate_image` reports `done` when its call ends, also when it fails, with the interaction's `usage`; its image tokens are in `usage.output_tokens_by_modality` (modality `image`), which Google bills at the image rate.
- `gemini_embed` reports `embedding` from the response's `usageMetadata.promptTokenDetails`, lowercased (`text`, `image`, `audio`, `video`, `document`). When only a total is present, it is reported as `text` for text-only requests and as `unspecified` otherwise; with no token counts, `embedding` is omitted.
- `gemini_deep_research` reports `pending` with the interaction ID as `workRef` as soon as Google returns it, before waiting for the report, so a host that restarts meanwhile still knows whose it is. The first call that sees the research finished (completed or failed), from either research tool, reports `done` with its `usage` and the queries counted from its steps. Later checks by the same user (same job store) report nothing; hosts should still dedupe by `workRef`.
- Work that outlives its call in a background job reports through the `onUsage` of the request that started it, when it finishes.
- Validation errors, `gemini_list_models`, `gemini_count_tokens` and `gemini_job_status` report nothing.
- Errors and rejections from `onUsage` are ignored. It is awaited before the tool result is returned.

## Changes

- Unreleased: `quote()` counts a video call before it runs; hosts pass each call's `limits` (output cap, static processing); usage reports without Google's usage say whether Google billed it and what could be counted. `gemini_generate_image` creates and edits images with Nano Banana 3. Links without a known extension are opened to find their file type. Hosts can limit the models each tool offers (`models`), keep created images so they can be edited by ID (`images`), and let the person upload large files straight to the Files API (`uploads`, `gemini_upload_link`).
- 4.1.0: `onUsage` usage reports for hosted servers; hosted servers no longer offer the Files API tools or accept Files API sources.

## Development

```bash
npm test
```

The test suite starts the server over stdio against a local mock of the Gemini API and checks the requests it sends. It needs no API key.

## License

MIT

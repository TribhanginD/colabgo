# colabgo

Run **open-source GGUF models** on your **Google Colab compute credits** — from Node.js, a terminal, or any webapp.

Pure TypeScript client for **Google Colab's official APIs** + **Jupyter REST/WebSockets** + **Ollama**, with streaming chat, automatic model pulls, idle auto-shutdown, and an OpenAI-compatible HTTP server.

## Highlights

- **Zero browser automation or tunnels for inference.** Talks to Colab runtimes through their documented `connectionInfo` and standard **Jupyter kernel WebSockets**. Ollama listens only on `127.0.0.1` inside the Colab VM; tokens stream back over Jupyter's `iopub` channel as base64 JSON frames.
- **Two Colab backends, automatic selection.** `backend: "auto"` probes the official **Public Colab API** (`colaboratory.googleapis.com/v1beta`) and falls back to Colab's **session backend** (`colab.research.google.com/tun/m/...`), the same backend Google's official `google-colab-cli` uses by default.
- **Bring any open-weight model.** Curated catalog (Qwen, Gemma, Llama, Mistral, DeepSeek, Phi, `gpt-oss`), plus any **Ollama tag** (`qwen3:4b`) or **Hugging Face GGUF reference** (`hf.co/org/repo:Q4_K_M`).
- **Real streaming + real cancellation.** Tokens arrive token-by-token; aborting the `AbortSignal` interrupts the Jupyter kernel, closing Ollama's HTTP socket so generation stops immediately.
- **Credit-saving guardrails.** Idle auto-shutdown (default 10 min), hard per-VM lifetime cap (default 60 min), concurrency and queue limits, automatic re-adoption of runtimes after a restart, and strict ownership tracking so **your other Colab notebooks are never unassigned**.

## Install

```bash
npm install colabgo
```

Requires Node.js 20+.

## Quick start

### 1. Sign in once

```bash
npx colabgo auth
```

This opens Google sign-in on loopback (`127.0.0.1`) with **least-privilege scopes** (`openid`, `userinfo.email`, `colaboratory`) and saves a refresh token to `~/.config/colabgo/credentials.json` (`0600` permissions). Access tokens refresh automatically.

### 2. Run a model

```bash
# Interactive chat REPL
npx colabgo run qwen3:4b

# One-shot prompt
npx colabgo run gemma3:1b "Explain recursion in one sentence"

# Pull any model from Ollama or Hugging Face GGUF
npx colabgo pull hf.co/unsloth/Qwen3-4B-GGUF:Q4_K_M

# Release the Colab VM immediately (stops spending credits)
npx colabgo stop
```

### 3. Use from Node.js / TypeScript

```ts
import { ColabGo } from 'colabgo';

const cg = new ColabGo({
  accelerator: 'auto',     // picks cheapest eligible GPU that fits model VRAM (usually T4)
  idleTimeoutMs: 10 * 60_000,
  maxRuntimeMs: 60 * 60_000,
  maxConcurrent: 2,
});

// Stream tokens
for await (const ev of cg.chatStream({
  model: 'qwen3:4b',
  messages: [{ role: 'user', content: 'Write a haiku about GPUs.' }],
  maxTokens: 256,
})) {
  if (ev.type === 'status') console.error(`[${ev.stage}] ${ev.message}`);
  if (ev.type === 'token') process.stdout.write(ev.content);
  if (ev.type === 'done') console.log('\nStats:', ev.result.evalCount, ev.result.evalDurationMs);
}

// Or await the full completion
const res = await cg.chat({
  model: 'gemma3:1b',
  messages: [{ role: 'user', content: 'Hello!' }],
});
console.log(res.content);

// Stop the VM and unassign it on Colab when finished
await cg.stop();
```

### 4. Use any OpenAI-compatible client

`colabgo` can run a local **OpenAI-compatible server** backed by Colab credits:

```bash
npx colabgo serve --port 11435
```

Then point the `openai` npm package, Continue, Cursor, LangChain, or any OpenAI-compatible app at it:

```ts
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://127.0.0.1:11435/v1',
  apiKey: 'not-needed-unless-COLABGO_SERVE_KEY-set',
});

const stream = await client.chat.completions.create({
  model: 'qwen3:4b',
  messages: [{ role: 'user', content: 'Hello from OpenAI SDK!' }],
  stream: true,
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
}
```

Endpoints: `GET /v1/models` and `POST /v1/chat/completions` (streaming SSE + non-streaming). Set `COLABGO_SERVE_KEY` to require a bearer token.

## How it works

```
┌─────────────────────┐   HTTPS (OAuth2 Bearer)    ┌──────────────────────────────────┐
│ Your Node.js app    │ ─────────────────────────▶ │ Colab control plane              │
│ or Next.js server   │                            │ colaboratory.googleapis.com      │
│   colabgo SDK       │                            │ (or colab.research.google.com)   │
│                     │   Jupyter REST + WSS       └──────────────────────────────────┘
│                     │   X-Colab-Runtime-Proxy-Token           │
│                     │ ◀─────────────────────────────────────┤ VM assignment +
│                     │   (allocate / list / unassign / ccu)    │ connectionInfo
└─────────┬───────────┘                                       ▼
          │                                ┌───────────────────────────────────────────┐
          │ execute_request (Python bridge)│ Colab VM (T4 / L4 / A100 / ...)            │
          │ ◀────── iopub stream frames ───│  Jupyter kernel                           │
          │                                │    └── urllib -> 127.0.0.1:11434          │
          │                                │         └── Ollama (open-weight GGUF GPU) │
          │                                └───────────────────────────────────────────┘
```

1. **Allocate** a runtime matching `accelerator` (`variant`, `shape`, accelerator name) via `POST /v1beta/runtimes` (Public API, LRO-polled) or 2-step XSRF `assign` on `/tun/m/assign` (session backend).
2. **Connect** to Jupyter over `https://` + `wss://` from `connectionInfo.url` using header `X-Colab-Runtime-Proxy-Token` (refreshed automatically before expiry). No public tunnel is opened; Ollama is bound to `127.0.0.1` only.
3. **Bootstrap** Ollama (`install.sh` if missing, then `ollama serve` with `OLLAMA_MODELS=/content/.ollama/models`) and create a pool of Python kernels.
4. **Stream** `/api/chat` (native Ollama NDJSON) via a tiny Python helper whose framed output is decoded from Jupyter `stream` messages.
5. **Protect credits** with idle auto-shutdown, wall-clock lifetime cap, and owned-runtime persistence in `~/.config/colabgo/managed-runtimes.json`.

## API reference

### `new ColabGo(options?: ColabGoOptions)`

| Option | Default | Description |
| --- | --- | --- |
| `backend` | `'auto'` | `'auto'` (probe public, fallback tunnel), `'public'`, or `'tunnel'`. |
| `accelerator` | `'auto'` | GPU accelerator (`T4`, `L4`, `A100`, `H100`, `G4`, `NONE`) or `auto` (picks cheapest eligible GPU fitting the model's `minVramGb`). |
| `highMemory` | `false` | Request High-RAM shape (only on accelerators supporting it: `NONE`, `T4`, `A100`). |
| `idleTimeoutMs` | `600_000` | Unassign VM after this much inactivity. |
| `maxRuntimeMs` | `3_600_000` | Hard wall-clock lifetime cap per VM. |
| `maxConcurrent` | `2` | Max simultaneous chat generations. |
| `maxQueue` | `20` | Max queued chat requests before `QUEUE_FULL`. |
| `kernelPoolSize` | `4` | Number of Jupyter kernels to pre-warm on the VM. |
| `requirePositiveBalance` | `false` | Refuse to start runtimes when paid compute-unit balance is `<= 0`. |
| `autoPull` | `true` | During `chat`/`chatStream`, pull a model automatically if missing on the VM. |
| `flashAttention` | `false` | Set `OLLAMA_FLASH_ATTENTION=1`. Off by default because FlashAttention warmup hangs on some T4 / sliding-window-attention builds. |
| `ollamaLibrary` | `''` (auto) | Override `OLLAMA_LLM_LIBRARY` (e.g. `'cuda_v12'`). By default colabgo prefers `cuda_v12` when Ollama ships it for better T4 Turing compatibility. |
| `auth` / `authOptions` | default `ColabAuth` | Custom `ColabAuth` instance or constructor options. |
| `statePath` | `~/.config/colabgo/managed-runtimes.json` | Ownership tracking file. |

Methods:

- `start(opts?: { model?, accelerator?, signal?, onProgress? }): Promise<RuntimeStatus>` — allocate/reuse VM, install Ollama, optionally pull `model`. Emits `ProgressEvent`s (`provisioning`, `connecting`, `installing-ollama`, `pulling-model`, `log`, `ready`).
- `chat(opts: ChatOptions): Promise<ChatResult>` — non-streaming completion (`onToken` also supported).
- `chatStream(opts: ChatOptions): AsyncGenerator<ChatStreamEvent>` — async iterable of `start`, `status` (including pull progress), `token` (`content` + `thinking` for reasoning models like Qwen3/DeepSeek), and `done` events. `break`ing out or aborting `signal` cancels generation.
- `pullModel(model, { onProgress?, signal? })` — pull any Ollama tag or `hf.co/...` GGUF model with progress callbacks.

`ChatOptions` supports `temperature`, `topP`, `maxTokens` (mapped to Ollama `num_predict`), `contextLength` (`num_ctx`), `stop`, `keepAlive`, `signal`, `onToken`, `autoPull`, and `think` (`true` | `false` | `'low'` | `'medium'` | `'high'`, passed through to Ollama for reasoning models like Qwen3, DeepSeek R1, and `gpt-oss`). `ChatResult` includes `content`, `thinking`, `evalCount`, `evalDurationMs`, `promptEvalCount`, and `doneReason` (`'stop'` or `'length'`).

> **T4 / Colab image notes:** colabgo automatically installs `zstd` via `apt-get` on fresh Colab VMs if missing (Ollama's installer requires it), prefers Ollama's `cuda_v12` backend over `cuda_v13` when available, and disables FlashAttention by default. All three defaults can be adjusted. Ollama is installed on each fresh VM (models in `/content/.ollama/models` are cached for that VM's lifetime); a cold start with a ~1 GB model takes ~60s end-to-end, and subsequent replies take ~1–3s.
- `listModels()` — catalog + installed and running models on the VM.
- `status()` / `refreshStatus()` — current runtime state, GPU/VRAM info, remaining idle/lifetime timers.
- `getAccountInfo()` — authenticated email, Colab tier (when available), compute-unit balance & burn rate, eligible/ineligible GPUs, and warnings.
- `listRuntimeSpecs()` / `listRemoteRuntimes()` — runtime specs and currently assigned Colab VMs.
- `cancelActiveGenerations()` — interrupt active chats without stopping the VM.
- `stop()` / `stopAllOwned()` — unassign Colab VMs owned by colabgo.

### `ColabAuth`

```ts
import { ColabAuth } from 'colabgo';

const auth = new ColabAuth({ credentialsPath: '/secure/path/creds.json' });
const token = await auth.getAccessToken(); // auto-refreshes from refresh_token
```

- `loginLoopback({ onUrl, openBrowser })` — full OAuth loopback flow on `127.0.0.1`.
- `buildAuthorizationUrl(redirectUri, { state, loginHint })` and `exchangeCode(code, redirectUri)` — build your own OAuth flow (e.g., in a Next.js route) and persist tokens with `saveCredentials`.
- Custom OAuth client: pass `clientId`/`clientSecret` (or env `COLABGO_CLIENT_ID` / `COLABGO_CLIENT_SECRET`). **Note:** the Public Colab API (`colaboratory.googleapis.com`) additionally allowlists OAuth clients/quota projects; if your OAuth client is not allowlisted, use `backend: 'tunnel'` (the default `'auto'` detects this automatically). `getComputeUnits()` always reads `/tun/m/ccu-info`, matching Google's official `google-colab-cli`.

### Low-level exports

`PublicColabApi`, `TunnelColabApi`, `JupyterRuntimeSession`, `JupyterKernel`, `RuntimeInstance`, `MODEL_CATALOG`, `DEFAULT_MODEL`, `ColabGoError` are all exported for advanced use.

## CLI reference

Run `npx colabgo help` for the full list:

| Command | Description |
| --- | --- |
| `colabgo auth` | OAuth sign-in on loopback and save refresh token. |
| `colabgo logout` | Revoke token and delete saved credentials. |
| `colabgo status` | Show account, compute units, eligible GPUs, and runtime state. |
| `colabgo models` | Print built-in open-weight catalog. |
| `colabgo start [--model m] [--gpu g]` | Provision VM, start Ollama, pull model. |
| `colabgo pull <model>` | Pull model with live progress bar. |
| `colabgo run [model] [prompt]` | One-shot prompt or interactive REPL. Add `--stop-on-exit` to unassign VM on Ctrl+C. |
| `colabgo serve [--port 11435]` | Local OpenAI-compatible HTTP server. |
| `colabgo stop [--all]` | Stop ColabGo-managed VMs immediately. |

## Built-in open model catalog

| Tag | License | Approx. download | Min VRAM |
| --- | --- | --- | --- |
| `qwen3:4b` | Apache-2.0 | 2.6 GB | 8 GB |
| `gemma3:1b` | Gemma Terms of Use | 0.8 GB | 4 GB |
| `gemma3:4b` | Gemma Terms of Use | 3.3 GB | 8 GB |
| `llama3.2:3b` | Llama 3.2 Community | 2.0 GB | 8 GB |
| `gpt-oss:20b` | Apache-2.0 | 13 GB | 16 GB |
| `deepseek-r1:8b` | MIT | 4.9 GB | 12 GB |
| `deepseek-r1:1.5b` | MIT | 1.1 GB | 4 GB |
| `qwen2.5-coder:7b` | Apache-2.0 | 4.7 GB | 12 GB |
| `mistral:7b` | Apache-2.0 | 4.4 GB | 12 GB |
| `phi4-mini` | MIT | 2.5 GB | 8 GB |
| `llama3.2:1b` | Llama 3.2 Community | 1.3 GB | 4 GB |

Any model on [ollama.com](https://ollama.com/search) or any GGUF repo on Hugging Face (`hf.co/<org>/<repo>:<quant>`) works via `pullModel` or custom `model` strings.

## Important: Colab rules & compute credits

Please read and follow Google’s [Colab FAQ](https://research.google.com/colaboratory/faq.html) and [Additional Terms of Service](https://research.google.com/colaboratory/tos.html):

- **Paid compute-unit balance:** Colab’s FAQ restricts remote shells and non-notebook web interfaces on runtimes running **free of charge (0 compute-unit balance)** — they may be terminated without warning. Those restrictions are removed when you maintain a **positive paid compute-unit balance** (or subscription). This package shows your live balance and can enforce `requirePositiveBalance: true`.
- **Your own account only:** You may not share access to your Google/Colab account or provide third parties direct or indirect access to Colab, nor use multiple accounts to evade limits. If you put a webapp in front of a single owner's Colab credits, gate access to yourself/invited users and follow Google's rules.
- **Ephemeral compute:** Colab VMs have maximum lifetimes (typically ~12h) and GPU capacity fluctuates. Re-pulling a model on a fresh VM is fast and automatic.

## License

**MIT + NO CLAUDE License (MITNC-1.0)** — see [LICENSE](LICENSE) (`SPDX-License-Identifier: LicenseRef-MITNC-1.0`). Grants MIT-style freedoms to all parties except Anthropic, PBC and systems it operates (including Claude). Independent developers can use, modify, and sell it freely with their own tools. Dependencies (`ws`, etc.) retain their own MIT licenses.

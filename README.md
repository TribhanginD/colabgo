# ColabGo — Open-source models on the go, powered by Colab credits

Use open-source models (Qwen, Llama, Gemma, DeepSeek, Mistral, Phi, `gpt-oss`, or any Hugging Face GGUF) **from a webapp on the go**, running inference on **Google Colab GPUs** paid with **Colab compute-unit credits** — driven by **`colabgo`**, an npm package licensed under **MITNC-1.0 (MIT + NO CLAUDE)**.

This monorepo contains two pieces that work together:

| Package | Path | What it is |
| --- | --- | --- |
| **`colabgo`** | [`packages/colabgo`](packages/colabgo) | Open-source npm package + CLI. Pure TypeScript client for Colab's APIs + Jupyter WebSockets + Ollama, with streaming chat, auto model pulls, idle auto-shutdown, and an OpenAI-compatible local server. |
| **`@colabgo/web`** | [`apps/web`](apps/web) | Next.js webapp ("models on the go") that uses `colabgo` on the server to start/stop Colab VMs, pick GPU specs, pull models with live progress bars, and stream chat tokens. |

Full SDK and CLI documentation: **[packages/colabgo/README.md](packages/colabgo/README.md)**.
Comparisons vs local LM Studio, hosted APIs, and other Colab npm packages: **[COMPARISON.md](COMPARISON.md)**.

---

## Quick start

### Prerequisites

- **Node.js 20.19+** (Node 22 recommended)
- A **Google account** with access to [Google Colab](https://colab.research.google.com)
- **Colab compute units** (paid CU balance) for reliable non-notebook web inference. Per [Colab's FAQ](https://research.google.com/colaboratory/faq.html), free runtimes with a **0 CU balance** may be terminated without warning for non-notebook UI / remote access and only T4 GPUs are eligible. The webapp displays your live CU balance and warns when it is 0.

### 1. Install & build the SDK

```bash
npm install
npm run build -w colabgo
```

### 2. Authenticate with Google (saves a refresh token locally)

```bash
node packages/colabgo/dist/cli.js auth
# or after linking globally / installing from npm:
# npx colabgo auth
```

This opens your browser to a Google consent screen requesting only:
- `openid`
- `userinfo.email`
- `colaboratory` (*Read, write, and delete your Colab resources*)

Tokens are saved to `~/.config/colabgo/credentials.json` with `0600` permissions and refresh automatically. **Tokens never go to the browser or webapp client.**

### 3. Run the webapp

```bash
cp apps/web/.env.example apps/web/.env.local
# Edit apps/web/.env.local and set a strong COLABGO_WEB_PASSCODE

npm run dev
# Open http://localhost:5173
```

For production on this machine:

```bash
npm run build
npm start
```

In the webapp:

1. **Unlock** with `COLABGO_WEB_PASSCODE`.
2. Check your **Compute credits** card (balance, eligible GPUs) and choose a GPU (default `Auto` picks the cheapest eligible GPU that fits the model — usually T4).
3. Pick a model (or choose **Custom Ollama / HF GGUF model…** and enter e.g. `hf.co/unsloth/Qwen3-4B-GGUF:Q4_K_M`).
4. Click **Start VM** to pre-warm, or just type a message — it auto-provisions, installs Ollama if needed, pulls the model if missing, and streams tokens.
5. Click **Stop & release** whenever you're done. The idle timer also auto-unassigns the VM so it stops spending credits.

---

## How the pieces fit together

```
Browser (React webapp)                         Server (Next.js route handlers)
┌───────────────────────┐   HTTPS (SSE)       ┌────────────────────────────────┐
│ Model picker          │ ──────────────────▶ │ Passcode auth + cookie session │
│ CU / GPU / VRAM meter │ ◀── tokens/status ── │  └─ ColabGo (from 'colabgo')   │
│ Streaming chat UI     │                     │       ├─ Colab API / tunnel    │
│ Stop generation / VM  │                     │       └─ Jupyter WSS kernels   │
└───────────────────────┘                     └────────────────────────────────┘
                                                        │
                                     No public tunnel │ (Ollama stays on 127.0.0.1)
                                                        ▼
                                     ┌──────────────────────────────────────────┐
                                     │ Google Colab VM (your Google account)    │
                                     │  Jupyter kernel ←→ Ollama (GPU, GGUF)    │
                                     └──────────────────────────────────────────┘
```

### Why tokens are streamed over Jupyter instead of exposing a public tunnel

- **No public URL for your Colab VM.** Ollama binds to `127.0.0.1:11434` only. Your OAuth token and proxy tokens stay on the server; the browser never sees them.
- **Official endpoints.** `connectionInfo.url` + `X-Colab-Runtime-Proxy-Token` + Jupyter REST/WebSockets is exactly what Google documents for the Colab API and uses in `google-colab-cli`.
- **Real cancellation.** Clicking **Stop** in the webapp interrupts the Jupyter kernel, dropping the localhost connection to Ollama so GPU generation halts immediately.

### Backend modes (`COLABGO_API_MODE`)

| Mode | Endpoint | When it works |
| --- | --- | --- |
| `auto` (default) | Probes `colaboratory.googleapis.com/v1beta`, falls back to `/tun/m` | Recommended — works with Google's bundled OAuth client out of the box. |
| `public` | Official Public Colab API (`colaboratory.googleapis.com/v1beta/runtimes`) | Requires an OAuth client / quota project allowlisted by Google for `colaboratory.googleapis.com`. |
| `tunnel` | Colab session backend (`colab.research.google.com/tun/m/...`) | Default backend of Google's official `google-colab-cli`; works with `colaboratory` + `userinfo.email` scopes. |

Compute-unit balance (`currentBalance`, `consumptionRateHourly`, eligible GPUs) is always read from `/tun/m/ccu-info`, the same endpoint Google's official CLI uses for `colab usage`.

---

## Configuration (`apps/web/.env.local`)

See [`apps/web/.env.example`](apps/web/.env.example):

| Variable | Default | Purpose |
| --- | --- | --- |
| `COLABGO_WEB_PASSCODE` | — | Passcode required to unlock the webapp. Set `""` to disable on trusted localhost only. |
| `COLABGO_API_MODE` | `auto` | `auto` \| `public` \| `tunnel` |
| `COLABGO_ACCELERATOR` | `auto` | Default accelerator (`auto`, `T4`, `L4`, `A100`, `H100`, `G4`, `NONE`) |
| `COLABGO_IDLE_TIMEOUT_MIN` | `10` | Auto-unassign VM after N idle minutes |
| `COLABGO_MAX_RUNTIME_MIN` | `60` | Hard lifetime cap per VM in minutes |
| `COLABGO_MAX_CONCURRENT` | `2` | Max concurrent generations |
| `COLABGO_MAX_TOKENS` | `2048` | Server-enforced ceiling on `maxTokens` per reply |
| `COLABGO_REQUIRE_POSITIVE_BALANCE` | `false` | Refuse VM allocation when paid CU balance is 0 |

## Credit & account safety features built in

1. **Strict ownership tracking.** `colabgo` records VM IDs it creates in `~/.config/colabgo/managed-runtimes.json` and **only ever unassigns IDs in that file** — VMs you opened manually in Colab notebooks are never touched.
2. **Automatic cleanup on failure.** If VM bootstrap or Ollama startup fails halfway, the VM is unassigned immediately rather than left running and billing.
3. **Idle timeout + lifetime cap.** A 15-second watchdog stops VMs that have been idle too long or exceeded the hard session cap.
4. **Concurrency and token caps.** Prevents visitors (if you share the passcode) from running hundreds of concurrent 32k-token jobs on your card.
5. **Owner-only passcode by default.** Sessions use an HMAC HttpOnly cookie (`SameSite=Lax`).

> ⚠️ **Colab Terms of Service notice:** Google's [Colab Additional Terms of Service](https://research.google.com/colaboratory/tos.html) prohibit sharing account access or providing direct/indirect access to Colab to third parties, and using multiple accounts to work around limits. Using one owner's Colab credits for a multi-user public service is **not** permitted by those terms. Keep access limited to yourself (and understand the restrictions before inviting anyone). For multi-tenant production inference, use a dedicated inference provider.

---

## Using the `colabgo` npm package on its own

### In code

```ts
import { ColabGo } from 'colabgo';

const cg = new ColabGo();
const reply = await cg.chat({
  model: 'qwen3:4b',
  messages: [{ role: 'user', content: 'Give me 3 ideas for a weekend project.' }],
});
console.log(reply.content);
await cg.stop();
```

### CLI

```bash
node packages/colabgo/dist/cli.js run qwen3:4b "Explain quantum computing simply"
node packages/colabgo/dist/cli.js serve --port 11435   # OpenAI-compatible http://127.0.0.1:11435/v1
node packages/colabgo/dist/cli.js status
node packages/colabgo/dist/cli.js stop
```

See **[packages/colabgo/README.md](packages/colabgo/README.md)** for full SDK and CLI docs.

### Publishing the npm package yourself

`colabgo` is unscoped and MIT-licensed:

```bash
cd packages/colabgo
npm login
npm publish --access public
```

`prepublishOnly` runs typecheck, unit tests, and a full ESM+CJS+DTS build (`tsup`) automatically. If you prefer a scoped name under your npm account, change `"name"` in `packages/colabgo/package.json` (e.g. `"@youruser/colabgo"`) and run `npm publish --access public`.

---

## Deploy to Render Free (24/7 cloud hosting)

This webapp uses **persistent WebSockets** to Colab Jupyter kernels and in-memory idle timers, so deploy it to a **persistent Node web service** — **not** Vercel serverless functions (stateless lambdas drop WebSocket state and stop idle timers after each request, which can leave VMs running and spending credits).

The included [`render.yaml`](render.yaml) Blueprint deploys to **Render Free**:
- **No credit card required** on Render's free tier, so it never bills you.
- **Colab VM idle timeout is 5 minutes** (and hard lifetime cap 45 minutes) — Colab VMs unassign well before Render's free-tier host sleeps after 15 minutes of no inbound traffic.
- `/api/health` is a lightweight unauthenticated health check that never touches Colab.
- Your Google OAuth refresh token is stored in Render's **encrypted environment variables** (`COLABGO_CREDENTIALS_JSON`), never in git or a disk file.

### One-click Blueprint deploy

1. Push this repo to your GitHub (already hosted at `https://github.com/TribhanginD/colabgo`).
2. Open **`https://render.com/deploy?repo=https://github.com/TribhanginD/colabgo`** and sign in with GitHub (create a free Render account — no card needed).
3. Grant Render access to the `colabgo` repository (you can choose "Only select repositories").
4. On the Blueprint settings page (`colabgo-web`, plan **Free**), fill the two secret fields:
   - **`COLABGO_CREDENTIALS_JSON`**: paste the compact JSON contents of your local `~/.config/colabgo/credentials.json` (contains `accessToken`, `refreshToken`, `expiresAt`, `clientId`, `clientSecret`). Create it with:
     ```bash
     python3 -c 'import json,os; p=os.path.expanduser("~/.config/colabgo/credentials.json"); print(json.dumps(json.load(open(p))))'
     ```
   - **`COLABGO_WEB_PASSCODE`**: choose a strong passcode for unlocking the hosted webapp.
5. Click **Deploy Blueprint**. After ~3–5 minutes you'll get a public URL like `https://colabgo-web-xxxx.onrender.com` that you can open from your phone or anywhere.

**Notes on Render Free:**
- Render spins the host down after 15 minutes with no visitors; the next visit wakes it in ~30–60 seconds. Colab VMs already auto-unassigned after 5 idle minutes, so sleeping never strands a running VM.
- Render's container disk is ephemeral: if the host restarts, in-memory WebSockets close cleanly. Use **Stop & release** or the 5-minute idle timer before leaving your Mac/browser closed for long periods.
- To run locally on a custom port (including Render's `PORT`), `npm run start` / `npm run dev` use `PORT` env var and default to `5173` when unset.

## Monorepo scripts

| Command | Description |
| --- | --- |
| `npm run build` | Build `colabgo` (tsup) then build Next.js webapp (`next build`). |
| `npm test` | Run `colabgo` unit tests (`node:test` + `tsx`). |
| `npm run typecheck` | Typecheck SDK and webapp with `tsc --noEmit`. |
| `npm run dev` | Start Next.js dev server on port 5173. |
| `npm start` | Start built Next.js server on port 5173. |

## Repository layout

```
colabgo/
├── packages/
│   └── colabgo/              # Open-source npm package + CLI
│       ├── src/
│       │   ├── auth.ts       # OAuth2 loopback login, token storage & refresh
│       │   ├── api/
│       │   │   ├── public.ts # Official Colab Public API v1beta client (LRO polling)
│       │   │   ├── tunnel.ts # Session/tunnel API client (assign, unassign, ccu-info)
│       │   │   └── http.ts   # Fetch wrapper, XSSI stripping, retries, error mapping
│       │   ├── jupyter.ts    # Jupyter kernel REST + WebSocket JSON protocol client
│       │   ├── bridge.ts     # Python bridge injected into kernels + frame decoder
│       │   ├── session.ts    # Per-VM kernel pool, Ollama install/pull/chat streaming
│       │   ├── manager.ts    # ColabGo high-level lifecycle, budgets & concurrency
│       │   ├── models.ts     # Curated open-weight catalog & model validation
│       │   ├── cli.ts        # colabgo CLI (auth, run, serve, status, stop, ...)
│       │   └── index.ts      # Public exports
│       └── test/             # Unit tests
└── apps/
    └── web/                  # Next.js webapp ("models on the go")
        ├── app/
        │   ├── page.tsx
        │   ├── layout.tsx
        │   ├── globals.css
        │   └── api/          # auth, status, models, models/pull, runtime/start|stop, chat, chat/cancel
        ├── components/       # ChatApp, Markdown, AccessGate, Icons
        └── lib/              # Manager singleton (survives HMR), auth gate, SSE helpers
```

## License

**MIT + NO CLAUDE License (MITNC-1.0)** — see [LICENSE](LICENSE) (`SPDX-License-Identifier: LicenseRef-MITNC-1.0`).

MITNC-1.0 grants standard MIT-style freedoms (use, copy, modify, merge, publish, distribute, sublicense, sell) to everyone **except** Anthropic, PBC, its affiliates, and systems it operates (including Claude, Claude Code, and ClaudeBot crawlers). Independent developers may freely use the Work with their own chosen tools for their own purposes (Section 2(c)), and merely hosting or publishing it on a public repo does not breach the license.

Note: MITNC-1.0 is a **source-available** license (it restricts specific parties, so it is not an OSI-approved open-source license). Third-party dependencies (`next`, `react`, `ws`, `ollama`, etc.) remain under their own licenses. Individual model licenses also apply to the models you download and run (listed in the catalog).

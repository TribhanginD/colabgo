# ColabGo vs alternatives — honest comparison

Last updated: December 28, 2026.
Competitor facts below come from each project's published npm README at the time of writing. Benchmarks are labeled either **measured** (run in this environment) or **typical published ranges** (vendor/project-reported, not measured here).

---

## 1. Measured speed & startup benchmarks

Measured on the author's actual machines and Colab account:

- **Local machine:** Apple M1, **16 GB** unified memory, LM Studio with `qwen3-vl-4b-instruct` (4B, Q4_K_M GGUF, already cached on disk).
- **Colab runtime:** T4 GPU (**16 GB VRAM**) via `colabgo` (`backend: tunnel`, Ollama over Jupyter WebSockets). Account compute-unit balance was `0` during measurement (free-tier T4; measured burn rate when metered was `1.32 CU/hr`).

| Metric | Local LM Studio on M1 (4B Q4_K_M) | Colab T4 + `colabgo` (`qwen3:4b`) | Colab T4 + `colabgo` (`gemma3:1b`) |
|---|---|---|---|
| **Generation speed** | **14.7 tok/s** *(measured)* | **57–59 tok/s** *(measured)* | **110–123 tok/s** *(measured)* |
| **Time to first token (warm)** | **0.56s** *(measured)* | ~0.1–0.5s once model is in VRAM *(short prompts; see note)* | ~0.05–0.2s once in VRAM |
| **Model load into RAM / VRAM** | ~14–15s from SSD into 16 GB unified RAM *(measured)* | **~2.6–2.9s** from VM disk into VRAM *(measured for 1B)* | **~2.6–2.9s** *(measured)* |
| **Cold start from "nothing running"** (allocate VM + install Ollama + download model + reply) | **19s** total process wall time including disk load *(measured; ~4s warm CLI run)* | **80.3s** *(measured, incl. 2.6 GB model download)* | **61.4s** to ready *(measured, incl. 0.8 GB model download)* |
| **Switching to another model on an already-warm VM** | ~15s disk reload | **16.2s** *(measured in webapp: re-adopt VM + pull 0.8 GB model + generate code answer)* | 16.2s for gemma3:1b |
| **Max model size that fits comfortably** | ~7–14B Q4_K_M (16 GB RAM shared with macOS) | Up to ~14B Q4 on T4 (16 GB VRAM); larger with L4/A100 (requires CU balance) | Up to ~14B Q4 on T4 |
| **Cost** | **$0** (electricity/battery only) | **0 CU** on free tier (may be preempted); **1.32 CU/hr** metered T4 rate observed | Same as left |
| **Works offline?** | **Yes** | No (needs internet + Google session) | No |
| **Session limit / preemption risk** | None | Colab VM limits (~12h max, idle reclaims, free-tier non-notebook reclamation when CU = 0) | Same |
| **Can you use it from a phone / another device while Mac sleeps?** | Only if separately hosted over LAN/VPN | **Yes** — browser talks to webapp server; compute is on Colab | Yes |

*Note on Colab TTFT:* Ollama's internal prompt-eval was ~63ms and eval duration ~81ms for a 9-token answer after a 2.9s load (measured). End-to-end browser time-to-first-token over HTTPS + Jupyter WebSocket is dominated by network RTT (~50–150ms) and token batching, not the transport — but long prompts or concurrent load increase it. We report ranges honestly rather than claiming sub-100ms browser TTFT.

### Hosted API speed for scale (typical vendor-published ranges, not measured here)

- **Groq / Cerebras (LPU / wafer-scale inference):** often **200–1,000+ tok/s** on Llama/Qwen-class open models, TTFT **~0.2–0.6s**.
- **OpenRouter / Together / Fireworks / HF Inference Providers:** commonly **30–150 tok/s** depending on model and backend provider, TTFT **~0.3–1.5s**.
- Compare to **~59 tok/s** for `qwen3:4b` on a single Colab T4: ColabGo is **much faster than your M1 Mac (~4×)** on 4B models, and lets you run models too big for 16 GB unified memory — but **slower than specialized LPU inference providers** for pure token throughput, with per-second/per-token billing vs prepaid Colab CUs.

---

## 2. Colab-specific open-source tools compared

| Feature | **`colabgo` + ColabGo webapp** (this project) | **`@mcptoolshop/colab-compute`** | **`@microck/cllm`** | **`colab-hf-chat`** | **Official `google-colab-cli`** | **DIY Notebook + ngrok / Cloudflare tunnel** |
|---|---|---|---|---|---|---|
| **Primary use case** | Browser chat on the go + embeddable Node SDK + OpenAI local API | Batch pipelines, MCP tools, task sharding on Colab CUs | Local gateway for coding agents (terminal agents, Continue, Open WebUI) | Terminal-based heavy GGUF chat server (L4, huge context) | General-purpose Colab VM/notebook automation from terminal | Classic hack: run Ollama in a notebook, expose via tunnel to a UI |
| **Packaging** | npm library + CLI + Next.js webapp | npm zero-dependency library + CLI | Global npm CLI daemon (`cllm serve`) | Global npm interactive CLI | Python package (`uv tool install`) | Manual notebook cells + tunnel binary |
| **Requires Python `google-colab-cli` installed locally?** | **No** (pure Node `fetch` + WebSockets) | **Yes** (`spawn`s `colab`) | **Yes** | **Yes** (auto-installs) | N/A (is the Python CLI) | No (runs inside browser notebook) |
| **Requires OpenSSH / SSH tunnels locally?** | **No** | No (uses `colab exec`) | **Yes** (`colab ssh` port-forward) | **Yes** (SSH local forwarding) | Only for `colab ssh` | No (public tunnel from VM instead) |
| **How requests reach Ollama / engine** | **Jupyter kernel WebSocket** (`iopub` base64 NDJSON frames) | `colab exec` stdin with base64 + random 64-bit nonces | SSH-forwarded HTTP to engine | SSH-forwarded HTTP to Strata / llama.cpp / vLLM | N/A (runs scripts/notebooks) | Public HTTPS URL from `ngrok` / `cloudflared` |
| **Ollama / model server network binding** | `127.0.0.1` loopback only (never public) | `127.0.0.1` loopback only | Localhost on VM + SSH forward | Localhost on VM + SSH forward | N/A | **Public URL** (Ollama itself has no auth by default) |
| **Token-level streaming in SDK + UI** | **Yes** (`AsyncGenerator` of tokens + `thinking` deltas, interrupt cancellation) | Non-streaming response object in README chat example | SSE through local gateway | SSE via local OpenAI endpoint | N/A (script stdout streaming) | SSE through public tunnel |
| **Built-in browser chat UI** | **Yes** (model picker, CU gauge, VRAM bar, thinking panels, code copy, Stop VM, passcode gate) | No (batch CLI / library) | No (connects external Open WebUI or terminal clients) | Terminal wizard only | No | You supply one (e.g. Open WebUI) and paste a changing tunnel URL |
| **Colab backends supported** | Public API `v1beta` + `/tun/m` session API with `auto` fallback | Via `google-colab-cli` (its tunnel/exec path) | Via `google-colab-cli` SSH/exec | Via `google-colab-cli` (`colab new`) | Both (tunnel default, public `--public-api`) | Notebook assignment via Colab web UI |
| **Multiple cloud providers** | Colab only | Colab only | **Colab + Kaggle** | Colab only | Colab only | Colab only |
| **Multi-VM task sharding / resume** | No (single VM with kernel-pool concurrency & request queue) | **Yes — 2× T4 sharding, work-stealing, JSONL checkpoints + `--resume`** | Model rotation (`cllm rotate`), single active model focus | Single VM focus | Manual via scripts | Manual |
| **CU / budget protection** | Idle auto-shutdown (default 10m), hard per-VM lifetime cap (60m), concurrency & max-token caps, `requirePositiveBalance` switch, ownership journal so foreign VMs are never stopped | **Budget caps in CU** (`minBalanceCu`, `capCu`, `wallMs`), process cleanup hooks, owned-session tracking | Idle GPU auto-stop (default 25m), `cllm down`/`stop` | Ctrl+C releases session; notebook-side session timeout | `colab stop` | **Manual — easy to forget and burn CUs** |
| **OpenAI-compatible local endpoint** | Yes (`colabgo serve`, `:11435`) | Library calls / MCP tools | **Yes (`:8080/v1`) + second Messages-style API** | **Yes (`:8000/v1`)** | No | Yes, if you point a client at the tunnel URL |
| **Models / engines** | Ollama (any Ollama tag or `hf.co/...` GGUF) | Ollama (chat, generate, **embeddings**, `ps`, `tags`, explicit VRAM unload) | Multiple engines/adapters (PyTorch, ComfyUI adapters, etc.) | **Strata (speculative decoding), llama.cpp, vLLM GGUF**, `aria2c` 16-way HF downloads | Any user script | Whatever you install in notebook |
| **Maturity / testing signal** | 17 unit tests + live-verified T4 end-to-end runs (SDK & browser UI); brand new (v0.1.0) | CI, coverage, OpenSSF badge, hardware catalog, documented security model | Test suite, background service installer, v0.9.x releases | Preset-specific benchmark tables on L4 (256K context runs) | Official Google repo, actively maintained | Depends on your notebook snippet |

### Honest summary of where ColabGo wins and loses vs those packages

- **vs `@mcptoolshop/colab-compute`:** They are stronger for **serious batch workloads**: 2× T4 horizontal sharding, resumable JSONL checkpoints, hard CU caps (`capCu`), secret redaction, embeddings, and zero npm runtime dependencies. We are stronger for **interactive streaming chat in a browser or a TS app without installing Python's `google-colab-cli`**, and we ship a real chat webapp. (Their "100% ToS-compliant" phrasing refers to running loopback Ollama; our stance is more conservative — always show CU balance and warn about Colab's 0-CU free-runtime FAQ restrictions.)
- **vs `@microck/cllm`:** They are a more mature **coding-agent gateway**: a second Messages-style API for terminal coding agents, Kaggle support, background daemon service, multi-model rotation. We are an **embeddable SDK + self-contained chat webapp** with a tunnel-free Jupyter transport and no SSH/CLI dependencies.
- **vs `colab-hf-chat`:** They target **large L4 models and maximum throughput/context** — Qwen4-35B-A3B at 256K context with speculative decoding (`Strata` / DFlash 2) and `aria2c` 16-way weight downloads. If you want a 35B MoE on an L4, they are ahead of us. Our webapp and SDK are broader for everyday open-model selection, pure Node embedding, and browser UX.
- **vs `google-colab-cli`:** Not really competitors — it's the official engine room. We talk to the same Colab backends directly over HTTP/WebSockets in TypeScript so Node apps don't have to install Python.

---

## 3. When to pick which option

| Your situation | Best choice |
|---|---|
| "I'm on my Mac right now, want quick private chat with a ≤8B model, zero setup and $0" | **Local LM Studio** (14.7 tok/s on 4B, 0.56s warm TTFT, works offline) |
| "I want to chat from my phone / laptop / browser using my Colab GPU or Colab CUs without installing Python tools" | **ColabGo** (`colabgo` + webapp) |
| "I'm building a Node/TypeScript app and want OpenAI-compatible local inference from Colab credits via `npm install`" | **ColabGo** (`colabgo serve` or `new ColabGo()`) |
| "I'm running a 35B MoE model with 128K–256K context on an L4 from my terminal" | **`colab-hf-chat`** (Strata / llama.cpp / vLLM with speculative decoding & fast HF downloads) |
| "I have 5,000 rows to translate/summarize and need 2× T4 sharding with resumable checkpoints and hard CU budget caps" | **`@mcptoolshop/colab-compute`** |
| "I want a terminal coding agent using a Messages-style API running on Colab or Kaggle GPUs" | **`@microck/cllm`** |
| "I want interactive notebook cells I can inspect and edit by hand, for free" | **Plain Colab notebook UI** (official free-tier intended usage) |
| "I'm serving real users / a business product and need <1s TTFT, 300+ tok/s, uptime SLA, no ToS gray area" | **Hosted APIs (Groq, Cerebras, Together, Fireworks, OpenRouter)** — not Colab |

---

## 4. Pricing / cost framing (fair comparison)

- **Local M1:** $0 marginal cost. Bounded by 16 GB unified memory and laptop thermals (~14.7 tok/s on 4B Q4_K_M measured).
- **Colab free tier (CU balance = 0):** $0 marginal cost. Only T4 was eligible on this account; non-notebook/remote access may be terminated at any time per Colab's FAQ.
- **Colab prepaid compute units:** You pre-buy CU packs; observed metered T4 rate on this account was **1.32 CU/hr** (competitor's hardware table lists minimums around ~1.07 CU/hr for T4 — Colab adjusts consumption rates dynamically by GPU demand/plan, so check `/tun/m/ccu-info` `consumptionRateHourly` live in the sidebar!). With 10-minute idle auto-stop, an idle T4 session costs at most ~`0.22 CU` on average when idle-timered (up to `~1.32 CU` for 60 minutes at our hard lifetime cap).
- **Hosted APIs:** Typically $0.05–$0.60 per 1M input tokens and $0.10–$1.50 per 1M output tokens for small/mid open models (varies widely by model & provider — check current pricing), with free tiers/rate limits on some providers. Costs nothing while idle; scales per request. For heavy production traffic, hosted open-model APIs are often cheaper than buying Colab CUs for a 24/7 GPU.

#!/usr/bin/env node
import http from 'node:http';
import readline from 'node:readline/promises';
import process from 'node:process';
import { ColabAuth } from './auth.js';
import { ColabGoError, toErrorMessage } from './errors.js';
import { DEFAULT_MODEL, MODEL_CATALOG } from './models.js';
import { ColabGo } from './manager.js';
import type { ChatMessage, ModelPullProgress } from './types.js';

interface ParsedArgs {
  _: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const _: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[arg.slice(2)] = next;
          i++;
        } else {
          flags[arg.slice(2)] = true;
        }
      }
    } else {
      _.push(arg);
    }
  }
  return { _: _, flags };
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === 'string' ? v : undefined;
}

function numFlag(flags: Record<string, string | boolean>, name: string, fallback: number): number {
  const s = strFlag(flags, name);
  const n = s !== undefined ? Number(s) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

const HELP = `colabgo — run open-source models on the go using Google Colab credits

Usage:
  colabgo auth [--port <port>]                 Sign in with Google (loopback OAuth) and save token
  colabgo logout                               Revoke token and delete saved credentials
  colabgo status                               Show Colab account, compute-unit balance, and runtime state
  colabgo models                               List built-in open-weight model catalog
  colabgo start [--model <tag>] [--gpu <gpu>]   Start a Colab GPU VM, install Ollama, pull a model
  colabgo pull <model>                         Pull a model tag (e.g. qwen3:4b or hf.co/org/repo:Q4_K_M)
  colabgo run [model] [prompt...]              One-shot prompt, or interactive chat REPL (default model: ${DEFAULT_MODEL})
      --gpu <gpu>                              Accelerator: T4, L4, A100, H100, G4, NONE, or auto (default: auto)
      --system <prompt>                        System prompt for one-shot/REPL sessions
      --stop-on-exit                           Unassign the Colab VM on exit (otherwise idle timer handles it)
  colabgo serve [--port 11435] [--gpu <gpu>]   Start an OpenAI-compatible local HTTP server backed by Colab
      --host <host>                            Bind host (default 127.0.0.1; keep loopback for safety)
  colabgo stop [--all]                         Stop the ColabGo runtime and unassign its VM immediately

Environment:
  COLABGO_CREDENTIALS_PATH   Override saved OAuth token location (~/.config/colabgo/credentials.json)
  COLABGO_ACCESS_TOKEN       Supply a ready access token instead of interactive auth
  COLABGO_API_MODE           auto | public | tunnel (default: auto)
  COLABGO_IDLE_TIMEOUT_MIN   Idle auto-shutdown in minutes (default: 10)
  COLABGO_REQUIRE_POSITIVE_BALANCE=true  Refuse free-tier runtimes when CU balance is 0
`;

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const cmd = parsed._.shift() || 'help';
  const flags = parsed.flags;

  if (cmd === 'help' || cmd === '--help' || cmd === '-h' || flags.help) {
    process.stdout.write(HELP);
    return;
  }

  if (cmd === 'auth') {
    const auth = new ColabAuth();
    await auth.loginLoopback({
      port: numFlag(flags, 'port', 0),
      onUrl: (url) => {
        process.stdout.write(`\nOpen this URL if a browser did not open automatically:\n${url}\n\nWaiting for Google authorization…\n`);
      },
    });
    const cg = new ColabGo({ auth });
    const info = await cg.getAccountInfo().catch(() => undefined);
    process.stdout.write(
      `✓ Signed in${info?.email ? ` as ${info.email}` : ''}. Credentials saved to ${auth.credentialsPath}\n`,
    );
    if (info?.computeUnits) {
      process.stdout.write(
        `Compute units: ${info.computeUnits.balance.toFixed(2)} CU · Eligible GPUs: ${info.computeUnits.eligibleGpus.join(', ') || 'none'}\n`,
      );
    }
    return;
  }

  if (cmd === 'logout') {
    await new ColabAuth().logout();
    process.stdout.write('Signed out and removed saved credentials.\n');
    return;
  }

  const cg = new ColabGo({
    backend: (strFlag(flags, 'backend') as 'auto' | 'public' | 'tunnel') ||
      (process.env.COLABGO_API_MODE as 'auto' | 'public' | 'tunnel') ||
      'auto',
    accelerator: strFlag(flags, 'gpu') ?? process.env.COLABGO_ACCELERATOR ?? 'auto',
    idleTimeoutMs:
      numFlag(flags, 'idle-minutes', Number(process.env.COLABGO_IDLE_TIMEOUT_MIN ?? 10)) * 60_000,
    requirePositiveBalance:
      process.env.COLABGO_REQUIRE_POSITIVE_BALANCE === 'true',
  });

  const stopOnExit = Boolean(flags['stop-on-exit']);
  if (stopOnExit) {
    const cleanup = () => {
      void cg.stop().finally(() => process.exit(0));
    };
    process.once('SIGINT', cleanup);
    process.once('SIGTERM', cleanup);
  }

  if (cmd === 'status' || cmd === 'whoami') {
    const info = await cg.getAccountInfo();
    process.stdout.write(`Account:        ${info.email ?? 'unknown'}\n`);
    process.stdout.write(`Backend:        ${info.backend} (${info.tier ?? 'tier unknown'})\n`);
    if (info.computeUnits) {
      const c = info.computeUnits;
      process.stdout.write(
        `Compute units:  ${c.balance.toFixed(2)} CU (burn ${c.consumptionRateHourly.toFixed(2)}/hr)\n`,
      );
      process.stdout.write(
        `Eligible GPUs:  ${c.eligibleGpus.join(', ') || 'none'} · Active assignments: ${c.assignmentsCount}\n`,
      );
    }
    for (const w of info.warnings) process.stdout.write(`⚠ ${w}\n`);
    process.stdout.write(`Local runtime:  ${JSON.stringify(cg.status(), null, 2)}\n`);
    return;
  }

  if (cmd === 'models') {
    for (const m of MODEL_CATALOG) {
      process.stdout.write(
        `${m.id.padEnd(20)} ${m.parameters.padEnd(6)} VRAM>=${String(m.minVramGb).padEnd(3)}GB DL~${m.approxDownloadGb}GB  ${m.license.padEnd(22)} ${m.name}\n`,
      );
    }
    return;
  }

  if (cmd === 'start') {
    const model = strFlag(flags, 'model');
    const st = await cg.start({
      model,
      accelerator: strFlag(flags, 'gpu'),
      onProgress: (e) => {
        const pct = e.pull?.percent !== undefined ? ` (${e.pull.percent.toFixed(1)}%)` : '';
        process.stdout.write(`[${e.stage}] ${e.message}${pct}\n`);
      },
    });
    process.stdout.write(`Runtime ready: ${st.runtimeId} (${st.accelerator}) · GPU: ${st.gpu?.name ?? 'n/a'}\n`);
    process.stdout.write('Idle auto-shutdown is active. Run `npx colabgo stop` to release the VM immediately.\n');
    return;
  }

  if (cmd === 'pull') {
    const model = parsed._[0];
    if (!model) throw new Error('Usage: colabgo pull <model>');
    await cg.pullModel(model, {
      onProgress: (p: ModelPullProgress) => {
        const pct = p.percent !== undefined ? ` ${p.percent.toFixed(1)}%` : '';
        const gb = p.completed && p.total
          ? ` ${(p.completed / 1e9).toFixed(2)}/${(p.total / 1e9).toFixed(2)} GB`
          : '';
        process.stdout.write(`\r${p.status}${pct}${gb}          `);
      },
    });
    process.stdout.write(`\n✓ Pulled ${model}\n`);
    return;
  }

  if (cmd === 'run') {
    let model = DEFAULT_MODEL;
    let promptParts = parsed._;
    if (parsed._.length > 0) {
      const first = parsed._[0]!;
      // If first arg looks like a model tag (known id, contains ':', or /), treat it as model.
      if (MODEL_CATALOG.some((m) => m.id === first) || first.includes(':')) {
        model = first;
        promptParts = parsed._.slice(1);
      }
    }
    const system = strFlag(flags, 'system');
    const history: ChatMessage[] = system ? [{ role: 'system', content: system }] : [];

    const oneShot = async (text: string) => {
      history.push({ role: 'user', content: text });
      let out = '';
      let thinkOpen = false;
      for await (const ev of cg.chatStream({
        model,
        messages: history,
        maxTokens: numFlag(flags, 'max-tokens', 2048),
      })) {
        if (ev.type === 'status') {
          process.stderr.write(`\n[${ev.stage}] ${ev.message}\n`);
        } else if (ev.type === 'token') {
          if (ev.thinking) {
            if (!thinkOpen) {
              process.stdout.write('\x1b[2m<thinking>\n');
              thinkOpen = true;
            }
            process.stdout.write(`\x1b[2m${ev.thinking}\x1b[0m`);
          }
          if (ev.content) {
            if (thinkOpen) {
              process.stdout.write('\n</thinking>\x1b[0m\n');
              thinkOpen = false;
            }
            process.stdout.write(ev.content);
            out += ev.content;
          }
        } else if (ev.type === 'done') {
          if (thinkOpen) process.stdout.write('\n</thinking>\x1b[0m\n');
          process.stdout.write('\n');
          if (ev.result.evalCount && ev.result.evalDurationMs) {
            const tps = (ev.result.evalCount / (ev.result.evalDurationMs / 1000)).toFixed(1);
            process.stderr.write(`(${tps} tok/s · ${ev.result.evalCount} tokens)\n`);
          }
        }
      }
      history.push({ role: 'assistant', content: out });
    };

    if (promptParts.length > 0) {
      await oneShot(promptParts.join(' '));
      return;
    }

    await cg.start({ model, onProgress: (e) => process.stderr.write(`[${e.stage}] ${e.message}\n`) });
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    process.stdout.write(`ColabGo REPL — model ${model}. Type /exit to quit (VM stays managed by idle timer) or /stop to stop VM.\n`);
    try {
      while (true) {
        const line = (await rl.question('you> ')).trim();
        if (!line) continue;
        if (line === '/exit' || line === '/quit') break;
        if (line === '/stop') {
          await cg.stop();
          process.stdout.write('Colab VM unassigned.\n');
          break;
        }
        process.stdout.write('model> ');
        try {
          await oneShot(line);
        } catch (err) {
          process.stderr.write(`\nError: ${toErrorMessage(err)}\n`);
        }
      }
    } finally {
      rl.close();
    }
    return;
  }

  if (cmd === 'serve') {
    const host = strFlag(flags, 'host') ?? '127.0.0.1';
    const port = numFlag(flags, 'port', 11435);
    const apiKey = strFlag(flags, 'api-key') ?? process.env.COLABGO_SERVE_KEY;

    const server = http.createServer(async (req, res) => {
      const sendJson = (status: number, obj: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      try {
        if (apiKey && req.headers.authorization !== `Bearer ${apiKey}`) {
          sendJson(401, { error: { message: 'Invalid API key' } });
          return;
        }
        const url = new URL(req.url || '/', `http://${host}:${port}`);
        if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
          const models = await cg.listModels();
          const names = models.installed.length
            ? models.installed.map((m) => m.name)
            : MODEL_CATALOG.map((m) => m.id);
          sendJson(200, {
            object: 'list',
            data: names.map((id) => ({ id, object: 'model', created: 0, owned_by: 'colabgo' })),
          });
          return;
        }
        if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
          let raw = '';
          for await (const chunk of req) {
            raw += chunk;
            if (raw.length > 2_000_000) {
              sendJson(413, { error: { message: 'Request too large' } });
              return;
            }
          }
          const body = JSON.parse(raw || '{}') as {
            model?: string;
            messages?: ChatMessage[];
            temperature?: number;
            top_p?: number;
            max_tokens?: number;
            stream?: boolean;
            stop?: string[];
          };
          if (!body.model || !Array.isArray(body.messages)) {
            sendJson(400, { error: { message: 'model and messages are required' } });
            return;
          }
          const controller = new AbortController();
          res.on('close', () => {
            if (!res.writableFinished) controller.abort();
          });

          const common = {
            model: body.model,
            messages: body.messages,
            temperature: body.temperature,
            topP: body.top_p,
            maxTokens: body.max_tokens,
            stop: body.stop,
            signal: controller.signal,
          };

          if (body.stream) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
            });
            const id = `chatcmpl-cg-${Date.now()}`;
            for await (const ev of cg.chatStream(common)) {
              if (ev.type === 'token') {
                const payload = {
                  id,
                  object: 'chat.completion.chunk',
                  created: Math.floor(Date.now() / 1000),
                  model: body.model,
                  choices: [{ index: 0, delta: { content: ev.content }, finish_reason: null }],
                };
                res.write(`data: ${JSON.stringify(payload)}\n\n`);
              } else if (ev.type === 'done') {
                const payload = {
                  id,
                  object: 'chat.completion.chunk',
                  created: Math.floor(Date.now() / 1000),
                  model: body.model,
                  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                };
                res.write(`data: ${JSON.stringify(payload)}\n\n`);
                res.write('data: [DONE]\n\n');
              }
            }
            res.end();
          } else {
            const r = await cg.chat(common);
            sendJson(200, {
              id: `chatcmpl-cg-${Date.now()}`,
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: body.model,
              choices: [
                { index: 0, message: { role: 'assistant', content: r.content }, finish_reason: 'stop' },
              ],
              usage: {
                prompt_tokens: r.promptEvalCount ?? 0,
                completion_tokens: r.evalCount ?? 0,
                total_tokens: (r.promptEvalCount ?? 0) + (r.evalCount ?? 0),
              },
            });
          }
          return;
        }
        sendJson(404, { error: { message: 'Not found' } });
      } catch (err) {
        const status = err instanceof ColabGoError && err.status ? err.status : 500;
        if (!res.headersSent) {
          sendJson(status, { error: { message: toErrorMessage(err), type: 'colabgo_error' } });
        } else {
          res.end();
        }
      }
    });

    server.listen(port, host, () => {
      process.stdout.write(`ColabGo OpenAI-compatible server listening on http://${host}:${port}/v1\n`);
      process.stdout.write('Any OpenAI SDK can connect with baseURL "http://127.0.0.1:' + port + '/v1".\n');
      process.stdout.write('Press Ctrl+C to exit (idle auto-shutdown still protects your Colab VM).\n');
    });
    return;
  }

  if (cmd === 'stop') {
    if (flags.all) {
      const n = await cg.stopAllOwned();
      process.stdout.write(`Stopped ${n} ColabGo-managed runtime(s).\n`);
    } else {
      // For CLI stop, sweep all owned runtimes if this process has none running in memory.
      const remote = await cg.listRemoteRuntimes().catch(() => []);
      const st = cg.status();
      if (!st.runtimeId && remote.length === 0) {
        process.stdout.write('No active Colab runtimes.\n');
        return;
      }
      const n = await cg.stopAllOwned();
      process.stdout.write(`Stopped ${n} ColabGo-managed runtime(s). (Non-ColabGo VMs are never touched.)\n`);
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run \`colabgo help\`.`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${toErrorMessage(err)}\n`);
  if (err instanceof ColabGoError && err.hint) {
    process.stderr.write(`Hint: ${err.hint}\n`);
  }
  process.exit(1);
});

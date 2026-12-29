import { AsyncQueue } from './async-queue.js';
import {
  BRIDGE_PORT,
  StreamFrameDecoder,
  buildBootstrapCode,
  buildChatCode,
  buildEnsureOllamaCode,
  buildJsonCallCode,
  buildPullCode,
  type BridgeFrame,
} from './bridge.js';
import { ColabGoError } from './errors.js';
import { JupyterKernel, JupyterRuntimeSession } from './jupyter.js';
import type {
  AssignedRuntime,
  ChatOptions,
  ChatResult,
  ChatStreamEvent,
  ConnectionInfo,
  GpuInfo,
  InstalledModelInfo,
  ModelPullProgress,
  RunningModelInfo,
} from './types.js';

export function parseOllamaErrorBody(status: number | undefined, body: string | undefined): { message: string; code: 'MODEL_NOT_FOUND' | 'INFERENCE_ERROR' } {
  let msg = body || '';
  try {
    const parsed = JSON.parse(msg);
    if (parsed?.error) msg = String(parsed.error);
  } catch {
    // plain text body
  }
  const lower = msg.toLowerCase();
  const isMissing =
    status === 404 ||
    lower.includes('not found') ||
    lower.includes('pull it') ||
    lower.includes('try pulling');
  return {
    message: msg || `Ollama request failed (HTTP ${status ?? 'unknown'})`,
    code: isMissing ? 'MODEL_NOT_FOUND' : 'INFERENCE_ERROR',
  };
}

function modelMatches(installedName: string, requested: string): boolean {
  const norm = (s: string) => (s.includes(':') ? s : `${s}:latest`);
  return norm(installedName) === norm(requested);
}

export interface RuntimeInstanceOptions {
  kernelPoolSize?: number;
  port?: number;
  ollamaEnv?: Record<string, string>;
  onActivity?: () => void;
  onModelsChanged?: (installed: string[], running: RunningModelInfo[]) => void;
}

export class RuntimeInstance {
  runtime: AssignedRuntime;
  readonly jupyter: JupyterRuntimeSession;
  private kernels: JupyterKernel[] = [];
  private rr = 0;
  private opts: RuntimeInstanceOptions;
  readonly port: number;
  gpu?: GpuInfo;
  ollamaReady = false;

  constructor(
    runtime: AssignedRuntime,
    refreshConnection: () => Promise<ConnectionInfo>,
    opts: RuntimeInstanceOptions = {},
  ) {
    this.runtime = runtime;
    this.port = opts.port ?? BRIDGE_PORT;
    this.opts = opts;
    this.jupyter = new JupyterRuntimeSession({
      connection: runtime.connection,
      refreshConnection: async () => {
        const next = await refreshConnection();
        this.runtime = { ...this.runtime, connection: next };
        return next;
      },
    });
  }

  get kernelCount(): number {
    return this.kernels.length;
  }

  private touch(): void {
    this.opts.onActivity?.();
  }

  private async injectBootstrap(kernel: JupyterKernel): Promise<void> {
    const res = await kernel.execute(buildBootstrapCode(this.port, this.opts.ollamaEnv ?? {}), {
      idleTimeoutMs: 90_000,
      timeoutMs: 120_000,
    });
    if (res.status !== 'ok' || !res.stdout.includes('COLABGO_BRIDGE_READY')) {
      throw new ColabGoError(
        'KERNEL_LOST',
        `Kernel bootstrap failed: ${res.errorName ?? 'unknown'} ${res.errorValue ?? res.stderr.slice(0, 300)}`,
      );
    }
  }

  async init(opts: { onProgress?: (message: string) => void } = {}): Promise<void> {
    this.kernels = [];
    const first = await this.jupyter.createKernel('python3');
    await this.injectBootstrap(first);
    this.kernels.push(first);

    let ensureError: string | undefined;
    let gotReady = false;
    const decoder = new StreamFrameDecoder();
    const handleFrame = (f: BridgeFrame) => {
      if (f.t === 'log' && f.message) opts.onProgress?.(String(f.message));
      else if (f.t === 'ready') {
        gotReady = true;
        this.gpu = f.gpu ?? undefined;
        this.ollamaReady = true;
      } else if (f.t === 'error') {
        ensureError = String(f.message || 'Ollama setup failed');
      }
    };

    const res = await first.execute(buildEnsureOllamaCode(this.port), {
      idleTimeoutMs: 150_000,
      timeoutMs: 20 * 60_000,
      onStdout: (chunk) => {
        this.touch();
        for (const f of decoder.push(chunk)) handleFrame(f);
      },
    });
    for (const f of decoder.flush()) handleFrame(f);

    if (ensureError || !gotReady || res.status !== 'ok') {
      throw new ColabGoError(
        'OLLAMA_NOT_READY',
        ensureError ||
          `Ollama failed to initialize: ${res.errorName ? `${res.errorName}: ${res.errorValue}` : 'no ready signal from kernel'}`,
        { hint: 'Try starting again on a fresh runtime.' },
      );
    }

    // Spin up the remaining pooled kernels in parallel for concurrent inference.
    const targetPool = Math.max(1, this.opts.kernelPoolSize ?? 4);
    const rest = await Promise.allSettled(
      Array.from({ length: targetPool - 1 }, async () => {
        const k = await this.jupyter.createKernel('python3');
        try {
          await this.injectBootstrap(k);
          return k;
        } catch (err) {
          await k.dispose(true).catch(() => {});
          throw err;
        }
      }),
    );
    for (const r of rest) {
      if (r.status === 'fulfilled') this.kernels.push(r.value);
    }
    this.touch();
  }

  private async replaceKernel(dead: JupyterKernel): Promise<JupyterKernel> {
    await dead.dispose(true).catch(() => {});
    this.kernels = this.kernels.filter((k) => k !== dead);
    const k = await this.jupyter.createKernel('python3');
    await this.injectBootstrap(k);
    this.kernels.push(k);
    return k;
  }

  private pickKernel(): JupyterKernel {
    if (this.kernels.length === 0) {
      throw new ColabGoError('KERNEL_LOST', 'No Jupyter kernels available.');
    }
    // Prefer an idle kernel first; fall back to round-robin.
    for (let i = 0; i < this.kernels.length; i++) {
      const k = this.kernels[(this.rr + i) % this.kernels.length]!;
      if (!k.busy) {
        this.rr = (this.rr + i + 1) % this.kernels.length;
        return k;
      }
    }
    const k = this.kernels[this.rr % this.kernels.length]!;
    this.rr = (this.rr + 1) % this.kernels.length;
    return k;
  }

  async callJson<T = Record<string, unknown>>(
    path: string,
    payload?: unknown,
    method = 'GET',
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<T> {
    const decoder = new StreamFrameDecoder();
    let result: T | undefined;
    let errFrame: BridgeFrame | undefined;

    const runOnce = async () => {
      let k = this.pickKernel();
      const onChunk = (chunk: string) => {
        this.touch();
        for (const f of decoder.push(chunk)) {
          if (f.t === 'result') result = f.d as T;
          else if (f.t === 'http_error' || f.t === 'error') errFrame = f;
        }
      };
      try {
        return await k.execute(buildJsonCallCode(path, payload, method), {
          idleTimeoutMs: 90_000,
          timeoutMs: opts.timeoutMs ?? 120_000,
          signal: opts.signal,
          onStdout: onChunk,
        });
      } catch (err) {
        if (err instanceof ColabGoError && err.code === 'KERNEL_LOST' && !opts.signal?.aborted) {
          k = await this.replaceKernel(k);
          return k.execute(buildJsonCallCode(path, payload, method), {
            idleTimeoutMs: 90_000,
            timeoutMs: opts.timeoutMs ?? 120_000,
            signal: opts.signal,
            onStdout: onChunk,
          });
        }
        throw err;
      }
    };

    const res = await runOnce();
    for (const f of decoder.flush()) {
      if (f.t === 'result') result = f.d as T;
      else if (f.t === 'http_error' || f.t === 'error') errFrame = f;
    }

    if (errFrame) {
      if (errFrame.t === 'http_error') {
        const e = parseOllamaErrorBody(errFrame.status, errFrame.body);
        throw new ColabGoError(e.code, e.message);
      }
      throw new ColabGoError('INFERENCE_ERROR', errFrame.message || 'Ollama bridge error');
    }
    if (res.status !== 'ok') {
      throw new ColabGoError(
        'INFERENCE_ERROR',
        `${res.errorName ?? 'PythonError'}: ${res.errorValue ?? 'execution failed'} ${res.stderr.slice(0, 200)}`,
      );
    }
    return (result ?? ({} as T));
  }

  async tags(opts: { signal?: AbortSignal } = {}): Promise<InstalledModelInfo[]> {
    const res = await this.callJson<{ models?: InstalledModelInfo[] }>('/api/tags', undefined, 'GET', opts);
    const models = res.models ?? [];
    this.opts.onModelsChanged?.(models.map((m) => m.name || m.model), []);
    return models;
  }

  async ps(opts: { signal?: AbortSignal } = {}): Promise<RunningModelInfo[]> {
    const res = await this.callJson<{ models?: RunningModelInfo[] }>('/api/ps', undefined, 'GET', opts);
    return res.models ?? [];
  }

  async pullModel(
    model: string,
    opts: { signal?: AbortSignal; onProgress?: (p: ModelPullProgress) => void } = {},
  ): Promise<void> {
    let pullErr: string | undefined;
    let httpErr: { status?: number; body?: string } | undefined;
    const decoder = new StreamFrameDecoder();

    const handle = (f: BridgeFrame) => {
      if (f.t === 'pull' && f.d) {
        const d = f.d as Record<string, unknown>;
        const total = typeof d.total === 'number' ? d.total : undefined;
        const completed = typeof d.completed === 'number' ? d.completed : undefined;
        const progress: ModelPullProgress = {
          status: String(d.status ?? ''),
          digest: d.digest as string | undefined,
          total,
          completed,
          percent: total && total > 0 && completed !== undefined
            ? Math.min(100, Math.round((completed / total) * 1000) / 10)
            : undefined,
        };
        this.touch();
        try {
          opts.onProgress?.(progress);
        } catch {
          // ignore consumer callback errors
        }
      } else if (f.t === 'error') {
        pullErr = f.message || 'Model pull failed';
      } else if (f.t === 'http_error') {
        httpErr = { status: f.status, body: f.body };
      }
    };

    const runOn = async (k: JupyterKernel) =>
      k.execute(buildPullCode(model), {
        idleTimeoutMs: 180_000,
        timeoutMs: 45 * 60_000,
        signal: opts.signal,
        onStdout: (chunk) => {
          for (const f of decoder.push(chunk)) handle(f);
        },
      });

    let res: Awaited<ReturnType<JupyterKernel['execute']>>;
    let k = this.pickKernel();
    try {
      res = await runOn(k);
    } catch (err) {
      if (err instanceof ColabGoError && err.code === 'KERNEL_LOST' && !opts.signal?.aborted) {
        k = await this.replaceKernel(k);
        res = await runOn(k);
      } else {
        throw err;
      }
    }
    for (const f of decoder.flush()) handle(f);

    if (opts.signal?.aborted || pullErr === undefined && res.status === 'abort') {
      throw new ColabGoError('CANCELLED', 'Model pull cancelled.');
    }
    if (httpErr) {
      const e = parseOllamaErrorBody(httpErr.status, httpErr.body);
      throw new ColabGoError('MODEL_PULL_FAILED', `Failed to pull "${model}": ${e.message}`, {
        hint: 'Check the model tag on ollama.com or try a Hugging Face GGUF ref like hf.co/org/repo:Q4_K_M.',
      });
    }
    if (pullErr || res.status !== 'ok') {
      throw new ColabGoError('MODEL_PULL_FAILED', pullErr || `Model pull failed: ${res.errorValue ?? ''}`, {
        hint: 'Check the model name or GPU disk space.',
      });
    }
    await this.tags().catch(() => {});
  }

  /**
   * Streams chat from Ollama's localhost /api/chat endpoint through the Jupyter kernel.
   * Cancelling via opts.signal or returning early from the iterator interrupts the kernel,
   * which closes the localhost HTTP socket so Ollama immediately stops generating.
   */
  streamChat(opts: ChatOptions): AsyncGenerator<ChatStreamEvent, void, unknown> {
    const queue = new AsyncQueue<ChatStreamEvent>();
    const internalAbort = new AbortController();
    const signal = opts.signal
      ? AbortSignal.any([opts.signal, internalAbort.signal])
      : internalAbort.signal;
    queue.onClose(() => {
      if (!internalAbort.signal.aborted) internalAbort.abort();
    });

    const started = Date.now();
    this.touch();

    const producer = (async () => {
      try {
        queue.push({ type: 'start', model: opts.model });
        const payload: Record<string, unknown> = {
          model: opts.model,
          messages: opts.messages.map((m) => ({
            role: m.role,
            content: m.content,
            ...(m.images?.length ? { images: m.images } : {}),
          })),
          options: {
            ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
            ...(opts.topP !== undefined ? { top_p: opts.topP } : {}),
            ...(opts.maxTokens !== undefined ? { num_predict: opts.maxTokens } : {}),
            ...(opts.contextLength !== undefined ? { num_ctx: opts.contextLength } : {}),
            ...(opts.stop?.length ? { stop: opts.stop } : {}),
          },
          ...(opts.keepAlive !== undefined ? { keep_alive: opts.keepAlive } : {}),
          ...(opts.think !== undefined ? { think: opts.think } : {}),
          _http_timeout: 600,
        };

        const decoder = new StreamFrameDecoder();
        let finalData: Record<string, any> | undefined;
        let streamErr: { code: 'MODEL_NOT_FOUND' | 'INFERENCE_ERROR'; message: string } | undefined;
        let cancelled = false;

        let handle = (f: BridgeFrame) => {
          if (f.t === 'chunk' && f.d) {
            this.touch();
            const d = f.d as Record<string, any>;
            if (d.error) {
              streamErr = { code: 'INFERENCE_ERROR', message: String(d.error) };
              return;
            }
            const msg = d.message ?? {};
            const content = typeof msg.content === 'string' ? msg.content : '';
            const thinking = typeof msg.thinking === 'string' && msg.thinking.length ? msg.thinking : undefined;
            if (d.done) {
              finalData = d;
              if (content || thinking) queue.push({ type: 'token', content, thinking });
            } else if (content || thinking) {
              queue.push({ type: 'token', content, thinking });
            }
          } else if (f.t === 'http_error') {
            streamErr = parseOllamaErrorBody(f.status, f.body);
          } else if (f.t === 'error') {
            streamErr = { code: 'INFERENCE_ERROR', message: f.message || 'Inference error' };
          } else if (f.t === 'cancelled') {
            cancelled = true;
          }
        };

        const code = buildChatCode(payload);
        let k = this.pickKernel();
        const execOpts = {
          idleTimeoutMs: 120_000,
          timeoutMs: 30 * 60_000,
          signal,
          onStdout: (chunk: string) => {
            for (const f of decoder.push(chunk)) handle(f);
          },
        };

        let emittedTokens = false;
        const rawHandle = handle;
        const wrappedHandle = (f: BridgeFrame) => {
          if (f.t === 'chunk' && f.d && !(f.d as Record<string, unknown>).done) {
            const m = (f.d as Record<string, any>).message ?? {};
            if (m.content || m.thinking) emittedTokens = true;
          }
          rawHandle(f);
        };
        // Re-bind handle used by onStdout to track whether tokens were already emitted.
        handle = wrappedHandle;

        let res;
        try {
          res = await k.execute(code, execOpts);
        } catch (err) {
          if (
            err instanceof ColabGoError &&
            err.code === 'KERNEL_LOST' &&
            !signal.aborted &&
            !emittedTokens
          ) {
            k = await this.replaceKernel(k);
            res = await k.execute(code, execOpts);
          } else {
            throw err;
          }
        }
        for (const f of decoder.flush()) handle(f);

        if (signal.aborted || cancelled || res.status === 'abort') {
          throw new ColabGoError('CANCELLED', 'Generation cancelled.');
        }
        if (streamErr) {
          throw new ColabGoError(streamErr.code, streamErr.message, {
            hint: streamErr.code === 'MODEL_NOT_FOUND'
              ? `Pull it first with pullModel(${JSON.stringify(opts.model)}).`
              : undefined,
          });
        }
        if (res.status !== 'ok' && !finalData) {
          throw new ColabGoError('INFERENCE_ERROR', `${res.errorName ?? 'Error'}: ${res.errorValue ?? res.stderr.slice(0, 200)}`);
        }

        const result: ChatResult = {
          model: finalData?.model || opts.model,
          content: '',
          done: true,
          promptEvalCount: finalData?.prompt_eval_count,
          evalCount: finalData?.eval_count,
          evalDurationMs: finalData?.eval_duration ? Number(finalData.eval_duration) / 1e6 : undefined,
          totalDurationMs: finalData?.total_duration
            ? Number(finalData.total_duration) / 1e6
            : Date.now() - started,
          loadDurationMs: finalData?.load_duration ? Number(finalData.load_duration) / 1e6 : undefined,
          doneReason: finalData?.done_reason ? String(finalData.done_reason) : undefined,
        };
        queue.push({ type: 'done', result });
        queue.close();
      } catch (err) {
        queue.close(err);
      }
    })();

    const self = this;
    return (async function* () {
      try {
        for await (const ev of queue) {
          yield ev;
        }
        await producer;
      } finally {
        await queue.return();
      }
    })();
  }

  async chat(opts: ChatOptions): Promise<ChatResult> {
    let content = '';
    let thinking = '';
    let final: ChatResult | undefined;
    for await (const ev of this.streamChat(opts)) {
      if (ev.type === 'token') {
        content += ev.content;
        if (ev.thinking) thinking += ev.thinking;
        if (ev.content || ev.thinking) {
          await opts.onToken?.({ content: ev.content, thinking: ev.thinking });
        }
      } else if (ev.type === 'done') {
        final = { ...ev.result, content, thinking: thinking || undefined };
      }
    }
    if (!final) {
      final = { model: opts.model, content, thinking: thinking || undefined, done: true };
    }
    return final;
  }

  async refreshModels(): Promise<{ installed: string[]; running: RunningModelInfo[] }> {
    const [tags, ps] = await Promise.all([
      this.tags().catch(() => [] as InstalledModelInfo[]),
      this.ps().catch(() => [] as RunningModelInfo[]),
    ]);
    const installed = tags.map((t) => t.name || t.model);
    this.opts.onModelsChanged?.(installed, ps);
    return { installed, running: ps };
  }

  async isModelInstalled(model: string): Promise<boolean> {
    const tags = await this.tags();
    return tags.some((t) => modelMatches(t.name || t.model, model));
  }

  async dispose(): Promise<void> {
    this.ollamaReady = false;
    const ks = this.kernels.splice(0);
    await Promise.allSettled(ks.map((k) => k.dispose(true)));
  }
}

import crypto from 'node:crypto';
import WebSocket from 'ws';
import { ColabGoError } from './errors.js';
import { stripXssi } from './api/http.js';
import type { ConnectionInfo } from './types.js';

export interface ExecutionOptions {
  /** Idle timeout: resets on every message belonging to this execution. Default 60_000 ms. */
  idleTimeoutMs?: number;
  /** Hard wall-clock timeout. Default 600_000 ms (0 disables). */
  timeoutMs?: number;
  signal?: AbortSignal;
  onStdout?: (text: string) => void;
  onStderr?: (text: string) => void;
}

export interface ExecutionResult {
  status: 'ok' | 'error' | 'abort';
  stdout: string;
  stderr: string;
  resultText?: string;
  errorName?: string;
  errorValue?: string;
  traceback?: string[];
  executionCount?: number;
}

interface ActiveExecution {
  msgId: string;
  opts: ExecutionOptions;
  resolve: (r: ExecutionResult) => void;
  reject: (e: unknown) => void;
  stdout: string;
  stderr: string;
  resultText: string;
  errorName?: string;
  errorValue?: string;
  traceback?: string[];
  shellDone: boolean;
  iopubIdle: boolean;
  replyStatus: string;
  executionCount?: number;
  settled: boolean;
  idleTimer?: NodeJS.Timeout;
  hardTimer?: NodeJS.Timeout;
  graceTimer?: NodeJS.Timeout;
  onAbort?: () => void;
}

function joinUrl(base: string, suffix: string): string {
  return `${base.replace(/\/+$/, '')}/${suffix.replace(/^\/+/, '')}`;
}

export function toWsUrl(httpUrl: string): string {
  if (httpUrl.startsWith('https://')) return 'wss://' + httpUrl.slice('https://'.length);
  if (httpUrl.startsWith('http://')) return 'ws://' + httpUrl.slice('http://'.length);
  return httpUrl;
}

export class JupyterRuntimeSession {
  private conn: ConnectionInfo;
  private refreshConnection: () => Promise<ConnectionInfo>;
  private fetchImpl: typeof fetch;

  constructor(opts: {
    connection: ConnectionInfo;
    refreshConnection: () => Promise<ConnectionInfo>;
    fetchImpl?: typeof fetch;
  }) {
    this.conn = { ...opts.connection };
    this.refreshConnection = opts.refreshConnection;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get connection(): ConnectionInfo {
    return this.conn;
  }

  async updateConnection(next: ConnectionInfo): Promise<void> {
    this.conn = { ...next };
  }

  async request<T = unknown>(method: string, apiPath: string, body?: unknown): Promise<T> {
    return this.doRequest<T>(method, apiPath, body, false);
  }

  private async doRequest<T>(method: string, apiPath: string, body: unknown, retried: boolean): Promise<T> {
    const url = new URL(joinUrl(this.conn.url, `/api/${apiPath.replace(/^\/+/, '')}`));
    url.searchParams.set('colab-runtime-proxy-token', this.conn.token);
    url.searchParams.set('token', this.conn.token);

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Colab-Runtime-Proxy-Token': this.conn.token,
      'X-Colab-Client-Agent': 'colabgo/0.1.0',
    };
    let payload: string | undefined;
    if (body !== undefined || method === 'POST') {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body ?? {});
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(45_000),
      });
    } catch (err) {
      throw new ColabGoError('JUPYTER_HTTP_ERROR', `Jupyter ${method} ${apiPath} network error: ${(err as Error).message}`, {
        cause: err,
      });
    }

    if ((res.status === 401 || res.status === 403) && !retried) {
      this.conn = await this.refreshConnection();
      return this.doRequest<T>(method, apiPath, body, true);
    }

    const text = await res.text();
    if (!res.ok) {
      throw new ColabGoError(
        'JUPYTER_HTTP_ERROR',
        `Jupyter ${method} ${apiPath} failed (HTTP ${res.status}): ${stripXssi(text).slice(0, 300)}`,
        { status: res.status },
      );
    }
    const cleaned = stripXssi(text);
    return (cleaned.trim() ? JSON.parse(cleaned) : {}) as T;
  }

  async createKernel(name = 'python3'): Promise<JupyterKernel> {
    const model = await this.request<{ id: string }>('POST', '/kernels', { name });
    const kernel = new JupyterKernel(this, model.id);
    await kernel.connect();
    return kernel;
  }

  async interruptKernel(kernelId: string): Promise<void> {
    await this.request('POST', `/kernels/${encodeURIComponent(kernelId)}/interrupt`, {});
  }

  async deleteKernel(kernelId: string): Promise<void> {
    await this.request('DELETE', `/kernels/${encodeURIComponent(kernelId)}`);
  }
}

export class JupyterKernel {
  readonly id: string;
  private session: JupyterRuntimeSession;
  private ws: WebSocket | null = null;
  private sessionId = crypto.randomUUID();
  private queue: Promise<unknown> = Promise.resolve();
  private active: ActiveExecution | null = null;
  private pingTimer?: NodeJS.Timeout;
  private connecting: Promise<void> | null = null;
  private disposed = false;

  constructor(session: JupyterRuntimeSession, id: string) {
    this.session = session;
    this.id = id;
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  get busy(): boolean {
    return this.active !== null;
  }

  async connect(): Promise<void> {
    if (this.disposed) throw new ColabGoError('KERNEL_LOST', 'Kernel client is disposed.');
    if (this.isConnected) return;
    if (this.connecting) return this.connecting;

    this.connecting = this.openSocket().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async openSocket(): Promise<void> {
    const conn = this.session.connection;
    const base = toWsUrl(conn.url);
    const wsUrl = new URL(joinUrl(base, `/api/kernels/${encodeURIComponent(this.id)}/channels`));
    wsUrl.searchParams.set('session_id', this.sessionId);
    wsUrl.searchParams.set('colab-runtime-proxy-token', conn.token);
    wsUrl.searchParams.set('token', conn.token);

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl.toString(), {
        headers: {
          'X-Colab-Runtime-Proxy-Token': conn.token,
          'X-Colab-Client-Agent': 'colabgo/0.1.0',
        },
        handshakeTimeout: 20_000,
        perMessageDeflate: false,
        maxPayload: 128 * 1024 * 1024,
      });
      this.ws = ws;

      const onOpen = () => {
        cleanupEarly();
        ws.on('message', (data: WebSocket.RawData) => this.onMessage(data));
        ws.on('close', () => this.onClose());
        ws.on('error', () => {});
        this.pingTimer = setInterval(() => {
          if (this.ws?.readyState === WebSocket.OPEN) {
            try {
              this.ws.ping();
            } catch {
              // ignore
            }
          }
        }, 25_000);
        this.pingTimer.unref?.();
        resolve();
      };
      const onError = (err: Error) => {
        cleanupEarly();
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(
          new ColabGoError('KERNEL_LOST', `WebSocket connection failed: ${err.message}`, { cause: err }),
        );
      };
      const cleanupEarly = () => {
        ws.off('open', onOpen);
        ws.off('error', onError);
      };
      ws.once('open', onOpen);
      ws.once('error', onError);
    });
  }

  private onClose(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = undefined;
    this.ws = null;
    const exec = this.active;
    if (exec && !exec.settled) {
      this.finishError(exec, new ColabGoError('KERNEL_LOST', 'Jupyter WebSocket closed during execution.'));
    }
  }

  private onMessage(raw: WebSocket.RawData): void {
    const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    const exec = this.active;
    if (!exec || exec.settled) return;

    const header = msg.header ?? {};
    const msgType: string = header.msg_type ?? msg.msg_type ?? '';
    const parentId: string | undefined = msg.parent_header?.msg_id;
    if (parentId && parentId !== exec.msgId) return;
    if (!parentId && msgType !== 'status') return;

    this.resetIdleTimer(exec);

    const content = msg.content ?? {};
    switch (msgType) {
      case 'stream': {
        const chunk = String(content.text ?? '');
        if (content.name === 'stderr') {
          exec.stderr += chunk;
          try {
            exec.opts.onStderr?.(chunk);
          } catch {
            // callback errors must not break protocol
          }
        } else {
          exec.stdout += chunk;
          try {
            exec.opts.onStdout?.(chunk);
          } catch {
            // ignore
          }
        }
        break;
      }
      case 'error': {
        exec.errorName = content.ename ? String(content.ename) : 'Error';
        exec.errorValue = content.evalue ? String(content.evalue) : '';
        exec.traceback = Array.isArray(content.traceback) ? content.traceback.map(String) : [];
        break;
      }
      case 'execute_result':
      case 'display_data': {
        const plain = content.data?.['text/plain'];
        if (plain !== undefined) {
          const s = typeof plain === 'string' ? plain : JSON.stringify(plain);
          exec.resultText += (exec.resultText ? '\n' : '') + s;
        }
        break;
      }
      case 'execute_reply': {
        exec.shellDone = true;
        exec.replyStatus = String(content.status ?? 'ok');
        if (typeof content.execution_count === 'number') exec.executionCount = content.execution_count;
        if (content.status === 'error' && !exec.errorName) {
          exec.errorName = content.ename ? String(content.ename) : 'Error';
          exec.errorValue = content.evalue ? String(content.evalue) : '';
          if (Array.isArray(content.traceback)) exec.traceback = content.traceback.map(String);
        }
        this.maybeFinish(exec);
        break;
      }
      case 'status': {
        const state = String(content.execution_state ?? '');
        if (state === 'dead' || state === 'restarting') {
          this.finishError(
            exec,
            new ColabGoError('KERNEL_LOST', `Kernel entered '${state}' state during execution.`),
          );
          return;
        }
        if (state === 'idle') {
          exec.iopubIdle = true;
          this.maybeFinish(exec);
        }
        break;
      }
      default:
        // Ignore colab_request, comm_open, clear_output, etc. safely.
        break;
    }
  }

  private maybeFinish(exec: ActiveExecution): void {
    if (exec.settled) return;
    if (exec.iopubIdle && exec.shellDone) {
      this.finishOk(exec);
      return;
    }
    // Jupyter normally emits execute_reply on shell before idle on iopub.
    // Keep a short grace timer in case one of the two was already consumed/dropped.
    if (exec.iopubIdle && !exec.graceTimer) {
      exec.graceTimer = setTimeout(() => {
        if (!exec.settled) this.finishOk(exec);
      }, 3000);
      exec.graceTimer.unref?.();
    }
  }

  private clearExecTimers(exec: ActiveExecution): void {
    if (exec.idleTimer) clearTimeout(exec.idleTimer);
    if (exec.hardTimer) clearTimeout(exec.hardTimer);
    if (exec.graceTimer) clearTimeout(exec.graceTimer);
    if (exec.onAbort) exec.opts.signal?.removeEventListener('abort', exec.onAbort);
  }

  private resetIdleTimer(exec: ActiveExecution): void {
    if (exec.idleTimer) clearTimeout(exec.idleTimer);
    const idleMs = exec.opts.idleTimeoutMs ?? 60_000;
    if (idleMs <= 0) return;
    exec.idleTimer = setTimeout(() => {
      void this.interrupt().catch(() => {});
      this.finishError(
        exec,
        new ColabGoError('RUNTIME_TIMEOUT', `No kernel activity for ${Math.round(idleMs / 1000)}s; interrupted kernel.`),
      );
    }, idleMs);
    exec.idleTimer.unref?.();
  }

  private finishOk(exec: ActiveExecution): void {
    if (exec.settled) return;
    exec.settled = true;
    this.clearExecTimers(exec);
    if (this.active === exec) this.active = null;
    exec.resolve({
      status: (exec.replyStatus as 'ok' | 'error' | 'abort') || (exec.errorName ? 'error' : 'ok'),
      stdout: exec.stdout,
      stderr: exec.stderr,
      resultText: exec.resultText || undefined,
      errorName: exec.errorName,
      errorValue: exec.errorValue,
      traceback: exec.traceback,
      executionCount: exec.executionCount,
    });
  }

  private finishError(exec: ActiveExecution, err: unknown): void {
    if (exec.settled) return;
    exec.settled = true;
    this.clearExecTimers(exec);
    if (this.active === exec) this.active = null;
    exec.reject(err);
  }

  async interrupt(): Promise<void> {
    const exec = this.active;
    if (exec && !exec.settled) {
      this.finishError(exec, new ColabGoError('CANCELLED', 'Execution interrupted.'));
    }
    await this.session.interruptKernel(this.id).catch(() => {});
  }

  execute(code: string, opts: ExecutionOptions = {}): Promise<ExecutionResult> {
    const run = async (): Promise<ExecutionResult> => {
      if (this.disposed) throw new ColabGoError('KERNEL_LOST', 'Kernel is disposed.');
      if (!this.isConnected) {
        try {
          await this.connect();
        } catch (firstErr) {
          // Proxy token may have expired: trigger a session request (which refreshes on 401/403)
          // and retry the WebSocket handshake once with the fresh token.
          try {
            await this.session.request('GET', '/kernels');
            await this.connect();
          } catch {
            throw firstErr;
          }
        }
      }
      if (opts.signal?.aborted) {
        throw new ColabGoError('CANCELLED', 'Execution cancelled before start.');
      }

      return new Promise<ExecutionResult>((resolve, reject) => {
        const msgId = crypto.randomUUID();
        const exec: ActiveExecution = {
          msgId,
          opts,
          resolve,
          reject,
          stdout: '',
          stderr: '',
          resultText: '',
          shellDone: false,
          iopubIdle: false,
          replyStatus: 'ok',
          settled: false,
        };
        this.active = exec;
        this.resetIdleTimer(exec);

        const timeoutMs = opts.timeoutMs ?? 600_000;
        if (timeoutMs > 0) {
          exec.hardTimer = setTimeout(() => {
            void this.interrupt().catch(() => {});
            this.finishError(exec, new ColabGoError('RUNTIME_TIMEOUT', `Kernel execution exceeded ${timeoutMs}ms.`));
          }, timeoutMs);
          exec.hardTimer.unref?.();
        }

        if (opts.signal) {
          exec.onAbort = () => {
            void this.interrupt().catch(() => {});
            this.finishError(exec, new ColabGoError('CANCELLED', 'Execution cancelled.'));
          };
          opts.signal.addEventListener('abort', exec.onAbort, { once: true });
        }

        const payload = {
          header: {
            msg_id: msgId,
            username: 'colabgo',
            session: this.sessionId,
            date: new Date().toISOString(),
            msg_type: 'execute_request',
            version: '5.3',
          },
          parent_header: {},
          metadata: {},
          content: {
            code,
            silent: false,
            store_history: false,
            user_expressions: {},
            allow_stdin: false,
            stop_on_error: true,
          },
          msg_id: msgId,
          msg_type: 'execute_request',
          channel: 'shell',
        };
        try {
          this.ws!.send(JSON.stringify(payload));
        } catch (err) {
          this.finishError(exec, new ColabGoError('KERNEL_LOST', 'Failed to send execute_request.', { cause: err }));
        }
      });
    };

    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async dispose(destroyKernel = true): Promise<void> {
    this.disposed = true;
    if (this.active) {
      this.finishError(this.active, new ColabGoError('KERNEL_LOST', 'Kernel disposed.'));
    }
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close(1000);
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (destroyKernel) {
      await this.session.deleteKernel(this.id).catch(() => {});
    }
  }
}

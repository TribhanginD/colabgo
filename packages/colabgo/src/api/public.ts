import crypto from 'node:crypto';
import { ColabGoError } from '../errors.js';
import type {
  AssignedRuntime,
  ConnectionInfo,
  RuntimeSpecInfo,
  RuntimeSpecKey,
} from '../types.js';
import { fetchJson, sleep } from './http.js';

export const PUBLIC_API_BASE = 'https://colaboratory.googleapis.com';

interface RawKey {
  shape?: string;
  variant?: string;
  accelerator?: string;
}

interface RawRuntime {
  name?: string;
  runtimeSpec?: RawKey;
  connectionInfo?: {
    url?: string;
    token?: string;
    expireTime?: string;
    endpoint?: string;
  };
  version?: string;
}

interface RawOperation {
  name?: string;
  done?: boolean;
  response?: Record<string, unknown>;
  error?: { code?: number; message?: string; details?: unknown[] };
  metadata?: Record<string, unknown>;
}

function normalizeSpec(raw: RawKey | undefined): RuntimeSpecKey {
  return {
    variant:
      raw?.variant === 'VARIANT_GPU' || raw?.variant === 'VARIANT_TPU'
        ? raw.variant
        : raw?.variant === 'VARIANT_CPU'
          ? 'VARIANT_CPU'
          : 'VARIANT_GPU',
    accelerator: raw?.accelerator || (raw?.variant === 'VARIANT_CPU' ? 'NONE' : 'T4'),
    shape: raw?.shape === 'SHAPE_HIGHMEM' ? 'SHAPE_HIGHMEM' : 'SHAPE_STANDARD',
  };
}

export function mapPublicRuntime(r: RawRuntime): AssignedRuntime {
  const name = r.name || '';
  const id = name.replace(/^runtimes\//, '');
  const endpoint = r.connectionInfo?.endpoint || id;
  const conn: ConnectionInfo = {
    url: r.connectionInfo?.url || '',
    token: r.connectionInfo?.token || '',
    expireTime: r.connectionInfo?.expireTime,
  };
  return {
    id: name || `runtimes/${id}`,
    name: name || undefined,
    endpoint,
    spec: normalizeSpec(r.runtimeSpec),
    connection: conn,
    backend: 'public',
  };
}

function encodeResourceName(name: string): string {
  return name.split('/').map(encodeURIComponent).join('/');
}

export class PublicColabApi {
  private getToken: (forceRefresh?: boolean) => Promise<string>;
  private fetchImpl?: typeof fetch;

  constructor(opts: { getToken: (forceRefresh?: boolean) => Promise<string>; fetchImpl?: typeof fetch }) {
    this.getToken = opts.getToken;
    this.fetchImpl = opts.fetchImpl;
  }

  private async req<T>(path: string, opts: { method?: string; body?: unknown; query?: Record<string, string | number | boolean | undefined>; timeoutMs?: number } = {}): Promise<T> {
    const token = await this.getToken();
    try {
      return await fetchJson<T>(PUBLIC_API_BASE, path, {
        method: opts.method,
        body: opts.body,
        query: opts.query,
        accessToken: token,
        timeoutMs: opts.timeoutMs ?? 60_000,
        fetchImpl: this.fetchImpl,
      });
    } catch (err) {
      if (err instanceof ColabGoError && err.code === 'AUTH_EXPIRED') {
        const fresh = await this.getToken(true);
        return fetchJson<T>(PUBLIC_API_BASE, path, {
          method: opts.method,
          body: opts.body,
          query: opts.query,
          accessToken: fresh,
          timeoutMs: opts.timeoutMs ?? 60_000,
          fetchImpl: this.fetchImpl,
        });
      }
      throw err;
    }
  }

  async probe(): Promise<boolean> {
    try {
      await this.listRuntimes();
      return true;
    } catch {
      return false;
    }
  }

  async listSpecs(): Promise<RuntimeSpecInfo[]> {
    const res = await this.req<{ runtimeSpecs?: Array<{ key: RawKey; eligible?: boolean }> }>(
      '/v1beta/runtimespecs',
    );
    return (res.runtimeSpecs ?? []).map((s) => ({
      key: normalizeSpec(s.key),
      eligible: Boolean(s.eligible),
    }));
  }

  async listRuntimes(): Promise<AssignedRuntime[]> {
    const res = await this.req<{ runtimes?: RawRuntime[] }>('/v1beta/runtimes');
    return (res.runtimes ?? []).map(mapPublicRuntime);
  }

  async getRuntime(nameOrId: string): Promise<AssignedRuntime> {
    const name = nameOrId.startsWith('runtimes/') ? nameOrId : `runtimes/${nameOrId}`;
    const res = await this.req<RawRuntime>(`/v1beta/${encodeResourceName(name)}`);
    return mapPublicRuntime(res);
  }

  async getSubscription(): Promise<string | undefined> {
    const res = await this.req<{ tier?: string }>('/v1beta/subscription');
    return res.tier;
  }

  async createRuntime(
    spec: RuntimeSpecKey,
    opts: { runtimeId?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<AssignedRuntime> {
    const runtimeId = opts.runtimeId ?? `cg-${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const requestId = crypto.randomUUID();
    const timeoutMs = opts.timeoutMs ?? 180_000;

    let op = await this.req<RawOperation>('/v1beta/runtimes', {
      method: 'POST',
      body: { runtimeSpec: spec },
      query: { requestId, runtimeId },
      timeoutMs: 60_000,
    });

    const started = Date.now();
    let usedWait = true;
    while (!op.done) {
      if (Date.now() - started > timeoutMs) {
        throw new ColabGoError('RUNTIME_TIMEOUT', 'Timed out waiting for Colab runtime allocation.', {
          hint: 'Colab GPU capacity fluctuates. Try again shortly or pick another accelerator.',
        });
      }
      if (opts.signal?.aborted) {
        throw new ColabGoError('CANCELLED', 'Runtime allocation cancelled.');
      }
      await sleep(2000, opts.signal);
      try {
        if (usedWait && op.name) {
          op = await this.req<RawOperation>(`/v1beta/${encodeResourceName(op.name)}:wait`, {
            query: { timeout: '30s' },
            timeoutMs: 45_000,
          });
        } else if (op.name) {
          op = await this.req<RawOperation>(`/v1beta/${encodeResourceName(op.name)}`, {
            timeoutMs: 30_000,
          });
        } else {
          throw new ColabGoError('API_ERROR', 'CreateRuntime returned an operation without a name.');
        }
      } catch (err) {
        if (err instanceof ColabGoError && err.status === 404 && usedWait) {
          usedWait = false;
          continue;
        }
        throw err;
      }
    }

    if (op.error) {
      const code = op.error.code;
      const message = op.error.message || 'Runtime creation failed';
      if (code === 6) {
        return this.getRuntime(`runtimes/${runtimeId}`);
      }
      if (code === 9 || code === 8) {
        const lower = message.toLowerCase();
        const insufficient = /credit|compute unit|balance|quota|capacity|entitle/.test(lower);
        throw new ColabGoError(
          insufficient ? 'INSUFFICIENT_CREDITS' : 'TOO_MANY_ASSIGNMENTS',
          message,
          {
            hint: insufficient
              ? 'Your account may lack Colab compute units or entitlement for this GPU. Check balance and eligible GPUs, or try T4.'
              : 'Too many active assignments or concurrent creations. Stop unused runtimes first.',
            details: op.error,
          },
        );
      }
      throw new ColabGoError('API_ERROR', `Colab CreateRuntime failed (code ${code}): ${message}`, {
        details: op.error,
      });
    }

    if (!op.response) {
      return this.getRuntime(`runtimes/${runtimeId}`);
    }
    return mapPublicRuntime(op.response as RawRuntime);
  }

  async deleteRuntime(nameOrId: string): Promise<void> {
    const name = nameOrId.startsWith('runtimes/') ? nameOrId : `runtimes/${nameOrId}`;
    await this.req(`/v1beta/${encodeResourceName(name)}`, {
      method: 'DELETE',
      query: { allowMissing: true },
      timeoutMs: 30_000,
    });
  }
}

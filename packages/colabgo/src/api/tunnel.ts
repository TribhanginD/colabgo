import crypto from 'node:crypto';
import { ColabGoError } from '../errors.js';
import type {
  AssignedRuntime,
  ComputeUnitInfo,
  RuntimeShape,
  RuntimeSpecKey,
  RuntimeVariant,
} from '../types.js';
import { fetchJson } from './http.js';

export const TUNNEL_API_BASE = 'https://colab.research.google.com';
const HIGH_MEM_ACCELERATORS = new Set(['NONE', 'T4', 'A100']);

function parseAssignmentVariant(v: unknown): RuntimeVariant {
  if (v === 1 || v === '1' || v === 'GPU' || v === 'VARIANT_GPU') return 'VARIANT_GPU';
  if (v === 2 || v === '2' || v === 'TPU' || v === 'VARIANT_TPU') return 'VARIANT_TPU';
  return 'VARIANT_CPU';
}

function parseShape(v: unknown): RuntimeShape {
  if (v === 1 || v === '1' || v === 'HIGH_RAM' || v === 'SHAPE_HIGHMEM' || v === 'hm') {
    return 'SHAPE_HIGHMEM';
  }
  return 'SHAPE_STANDARD';
}

function toInt(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export function uuidToNotebookHash(uuid: string = crypto.randomUUID()): string {
  // Matches google-colab-cli's uuid_to_web_safe_base64(): 36 chars with _ plus '.' padding to 44.
  const transformed = uuid.replace(/-/g, '_');
  return transformed + '.'.repeat(Math.max(0, 44 - transformed.length));
}

interface RawAssignment {
  endpoint?: string;
  accelerator?: string;
  variant?: number | string;
  machineShape?: number | string;
  shape?: number | string;
  runtimeProxyInfo?: {
    url?: string;
    token?: string;
    tokenExpiresInSeconds?: number;
  };
}

export function mapTunnelAssignment(a: RawAssignment): AssignedRuntime {
  const endpoint = a.endpoint || '';
  const spec: RuntimeSpecKey = {
    variant: parseAssignmentVariant(a.variant),
    accelerator: a.accelerator || (parseAssignmentVariant(a.variant) === 'VARIANT_CPU' ? 'NONE' : 'T4'),
    shape: parseShape(a.machineShape ?? a.shape),
  };
  const ttlSec = toInt(a.runtimeProxyInfo?.tokenExpiresInSeconds ?? 3600);
  return {
    id: endpoint,
    endpoint,
    spec,
    connection: {
      url: a.runtimeProxyInfo?.url || '',
      token: a.runtimeProxyInfo?.token || '',
      expireTime: new Date(Date.now() + Math.max(ttlSec, 60) * 1000).toISOString(),
    },
    backend: 'tunnel',
  };
}

export class TunnelColabApi {
  private getToken: (forceRefresh?: boolean) => Promise<string>;
  private fetchImpl?: typeof fetch;

  constructor(opts: { getToken: (forceRefresh?: boolean) => Promise<string>; fetchImpl?: typeof fetch }) {
    this.getToken = opts.getToken;
    this.fetchImpl = opts.fetchImpl;
  }

  private async req<T>(
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      xsrfToken?: string;
      query?: Record<string, string | number | undefined>;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const query = { authuser: 0, ...opts.query };
    const token = await this.getToken();
    try {
      return await fetchJson<T>(TUNNEL_API_BASE, `/tun/m${path}`, {
        method: opts.method,
        body: opts.body,
        query,
        xsrfToken: opts.xsrfToken,
        accessToken: token,
        timeoutMs: opts.timeoutMs ?? 45_000,
        fetchImpl: this.fetchImpl,
      });
    } catch (err) {
      if (err instanceof ColabGoError && err.code === 'AUTH_EXPIRED') {
        const fresh = await this.getToken(true);
        return fetchJson<T>(TUNNEL_API_BASE, `/tun/m${path}`, {
          method: opts.method,
          body: opts.body,
          query,
          xsrfToken: opts.xsrfToken,
          accessToken: fresh,
          timeoutMs: opts.timeoutMs ?? 45_000,
          fetchImpl: this.fetchImpl,
        });
      }
      throw err;
    }
  }

  async ccuInfo(): Promise<ComputeUnitInfo> {
    const res = await this.req<Record<string, unknown>>('/ccu-info');
    return {
      balance: Number(res.currentBalance ?? 0),
      consumptionRateHourly: Number(res.consumptionRateHourly ?? 0),
      assignmentsCount: Number(res.assignmentsCount ?? 0),
      eligibleGpus: Array.isArray(res.eligibleGpus) ? (res.eligibleGpus as string[]) : [],
      ineligibleGpus: Array.isArray(res.ineligibleGpus) ? (res.ineligibleGpus as string[]) : [],
      eligibleTpus: Array.isArray(res.eligibleTpus) ? (res.eligibleTpus as string[]) : [],
      ineligibleTpus: Array.isArray(res.ineligibleTpus) ? (res.ineligibleTpus as string[]) : [],
    };
  }

  async listAssignments(): Promise<AssignedRuntime[]> {
    const res = await this.req<{ assignments?: RawAssignment[] }>('/assignments');
    return (res.assignments ?? []).map(mapTunnelAssignment).filter((r) => r.endpoint);
  }

  async assign(opts: {
    accelerator?: string;
    variant?: 'CPU' | 'GPU' | 'TPU' | 'DEFAULT';
    highMemory?: boolean;
    notebookHash?: string;
    signal?: AbortSignal;
  } = {}): Promise<AssignedRuntime> {
    const variantParam =
      opts.variant ?? (opts.accelerator && opts.accelerator !== 'NONE' ? 'GPU' : 'DEFAULT');
    const query: Record<string, string> = {
      nbh: opts.notebookHash ?? uuidToNotebookHash(),
      variant: variantParam,
    };
    if (opts.accelerator && opts.accelerator !== 'NONE') query.accelerator = opts.accelerator;
    if (opts.highMemory && HIGH_MEM_ACCELERATORS.has(opts.accelerator ?? 'NONE')) {
      query.shape = 'hm';
    }

    // Step 1: GET assignment to obtain XSRF token (or reuse an already-assigned matching VM).
    const pre = await this.req<Record<string, unknown>>('/assign', {
      query,
      timeoutMs: 45_000,
    });

    if (pre.endpoint && pre.runtimeProxyInfo) {
      return mapTunnelAssignment(pre as RawAssignment);
    }

    const xsrf = pre.token as string | undefined;
    if (!xsrf) {
      throw new ColabGoError('API_ERROR', 'Colab /tun/m/assign did not return an XSRF token.', {
        details: pre,
      });
    }

    // Step 2: POST with X-Goog-Colab-Token header.
    const post = await this.req<RawAssignment>('/assign', {
      method: 'POST',
      query,
      xsrfToken: xsrf,
      body: {},
      timeoutMs: 90_000,
    });

    if (!post.endpoint) {
      throw new ColabGoError('API_ERROR', 'Colab assignment response missing endpoint.', {
        details: post,
      });
    }
    return mapTunnelAssignment(post);
  }

  async unassign(endpoint: string): Promise<void> {
    let pre: { token?: string };
    try {
      pre = await this.req<{ token?: string }>(`/unassign/${encodeURIComponent(endpoint)}`, {
        timeoutMs: 30_000,
      });
    } catch (err) {
      // 404 means the assignment is already gone — unassign is idempotent.
      if (err instanceof ColabGoError && err.status === 404) return;
      throw err;
    }
    if (!pre.token) return; // already unassigned
    try {
      await this.req(`/unassign/${encodeURIComponent(endpoint)}`, {
        method: 'POST',
        xsrfToken: pre.token,
        body: {},
        timeoutMs: 30_000,
      });
    } catch (err) {
      if (err instanceof ColabGoError && err.status === 404) return;
      throw err;
    }
  }
}

import { ColabGoError, type ColabGoErrorCode } from '../errors.js';

export const COLAB_CLIENT_AGENT = 'colabgo/0.1.0';
const XSSI_PREFIX = ")]}'";

export function stripXssi(text: string): string {
  if (text.startsWith(XSSI_PREFIX)) {
    const nl = text.indexOf('\n');
    return nl >= 0 ? text.slice(nl + 1) : '';
  }
  return text;
}

export interface HttpRequestOptions {
  method?: string;
  accessToken?: string;
  headers?: Record<string, string>;
  body?: unknown;
  xsrfToken?: string;
  query?: Record<string, string | number | boolean | undefined>;
  timeoutMs?: number;
  retries?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export function buildUrl(base: string, pathOrUrl: string, query?: HttpRequestOptions['query']): string {
  const url = /^https?:\/\//i.test(pathOrUrl)
    ? new URL(pathOrUrl)
    : new URL(`${base.replace(/\/+$/, '')}/${pathOrUrl.replace(/^\/+/, '')}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

export async function fetchJson<T = unknown>(
  base: string,
  pathOrUrl: string,
  opts: HttpRequestOptions = {},
): Promise<T> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const method = (opts.method ?? 'GET').toUpperCase();
  const retries = opts.retries ?? 2;
  const url = buildUrl(base, pathOrUrl, opts.query);

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Colab-Client-Agent': COLAB_CLIENT_AGENT,
    ...opts.headers,
  };
  if (opts.accessToken) headers.Authorization = `Bearer ${opts.accessToken}`;
  if (opts.xsrfToken) headers['X-Goog-Colab-Token'] = opts.xsrfToken;

  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  } else if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    // Google frontends can return 411 Length Required on bodyless POSTs.
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = '2';
    body = '{}';
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? 60_000);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
    let res: Response;
    try {
      res = await fetchImpl(url, { method, headers, body, signal });
    } catch (err) {
      lastErr = err;
      if (opts.signal?.aborted) {
        throw new ColabGoError('CANCELLED', 'Request cancelled.', { cause: err });
      }
      if (attempt < retries) {
        await sleep(400 * 2 ** attempt);
        continue;
      }
      throw new ColabGoError('API_ERROR', `Network error contacting ${url}: ${(err as Error).message}`, {
        cause: err,
      });
    }

    if ([429, 502, 503, 504].includes(res.status) && attempt < retries) {
      const retryAfter = Number(res.headers.get('retry-after') || 0);
      const delay = retryAfter > 0 ? retryAfter * 1000 : 600 * 2 ** attempt + Math.random() * 200;
      await res.text().catch(() => '');
      await sleep(Math.min(delay, 15_000));
      continue;
    }

    const text = await res.text();
    const cleaned = stripXssi(text);
    let parsed: unknown = {};
    if (cleaned.trim()) {
      try {
        parsed = JSON.parse(cleaned);
      } catch {
        parsed = { raw: cleaned.slice(0, 2000) };
      }
    }

    if (!res.ok) {
      const errObj = (parsed as { error?: { message?: string; code?: number; status?: string; details?: Array<Record<string, unknown>> } })?.error;
      const msg =
        errObj?.message ||
        (parsed as { message?: string })?.message ||
        (parsed as { raw?: string })?.raw ||
        res.statusText ||
        `HTTP ${res.status}`;
      let reason: string | undefined;
      if (Array.isArray(errObj?.details)) {
        for (const d of errObj.details) {
          if (typeof d.reason === 'string') reason = d.reason;
          if (typeof d['@type'] === 'string' && d['@type'].includes('ErrorInfo') && typeof d.metadata === 'object' && d.metadata) {
            const md = d.metadata as Record<string, string>;
            if (md.quota_limit || md.service) reason = reason || md.quota_limit || md.service;
          }
        }
      }

      let code: ColabGoErrorCode = 'API_ERROR';
      if (res.status === 401) code = 'AUTH_EXPIRED';
      else if (res.status === 403) code = 'PUBLIC_API_FORBIDDEN';
      else if (res.status === 412 || (errObj?.code === 9)) code = 'TOO_MANY_ASSIGNMENTS';
      else if (res.status === 429 || errObj?.code === 8) code = 'TOO_MANY_ASSIGNMENTS';

      throw new ColabGoError(code, `[HTTP ${res.status}${reason ? ` ${reason}` : ''}] ${msg}`, {
        status: res.status,
        details: parsed,
      });
    }

    return parsed as T;
  }
  throw lastErr instanceof Error ? lastErr : new ColabGoError('API_ERROR', 'Request failed');
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ColabGoError('CANCELLED', 'Operation cancelled.'));
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new ColabGoError('CANCELLED', 'Operation cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

import { ColabGo, type AccountInfo } from 'colabgo';

declare global {
  // eslint-disable-next-line no-var
  var __colabgoManager: ColabGo | undefined;
  // eslint-disable-next-line no-var
  var __colabgoAccountCache: { data: AccountInfo | null; error?: string; at: number } | undefined;
  // eslint-disable-next-line no-var
  var __colabgoActiveChats: Map<string, AbortController> | undefined;
}

export function getManager(): ColabGo {
  if (!globalThis.__colabgoManager) {
    const mode = process.env.COLABGO_API_MODE as 'auto' | 'public' | 'tunnel' | undefined;
    globalThis.__colabgoManager = new ColabGo({
      backend: mode === 'public' || mode === 'tunnel' ? mode : 'auto',
      accelerator: process.env.COLABGO_ACCELERATOR || 'auto',
      idleTimeoutMs: Number(process.env.COLABGO_IDLE_TIMEOUT_MIN || 10) * 60_000,
      maxRuntimeMs: Number(process.env.COLABGO_MAX_RUNTIME_MIN || 60) * 60_000,
      maxConcurrent: Math.max(1, Number(process.env.COLABGO_MAX_CONCURRENT || 2)),
      maxQueue: 20,
      kernelPoolSize: Math.max(2, Number(process.env.COLABGO_MAX_CONCURRENT || 2) + 1),
      requirePositiveBalance: process.env.COLABGO_REQUIRE_POSITIVE_BALANCE === 'true',
      autoPull: true,
    });
  }
  return globalThis.__colabgoManager;
}

export function activeChats(): Map<string, AbortController> {
  if (!globalThis.__colabgoActiveChats) {
    globalThis.__colabgoActiveChats = new Map();
  }
  return globalThis.__colabgoActiveChats;
}

export function invalidateAccountCache(): void {
  globalThis.__colabgoAccountCache = { data: globalThis.__colabgoAccountCache?.data ?? null, at: 0 };
}

export async function getCachedAccountInfo(): Promise<{ data: AccountInfo | null; error?: string }> {
  const cache = globalThis.__colabgoAccountCache;
  if (cache && Date.now() - cache.at < 20_000) {
    return { data: cache.data, error: cache.error };
  }
  const cg = getManager();
  try {
    const data = await cg.getAccountInfo();
    globalThis.__colabgoAccountCache = { data, at: Date.now() };
    return { data, error: undefined };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    globalThis.__colabgoAccountCache = { data: cache?.data ?? null, error, at: Date.now() };
    return { data: cache?.data ?? null, error };
  }
}

export function sseResponse(stream: ReadableStream<Uint8Array>, requestId?: string): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  };
  if (requestId) headers['X-Request-Id'] = requestId;
  return new Response(stream, { status: 200, headers });
}

export function sseEncoder() {
  const enc = new TextEncoder();
  return {
    frame(obj: unknown): Uint8Array {
      return enc.encode(`data: ${JSON.stringify(obj)}\n\n`);
    },
    comment(text: string): Uint8Array {
      return enc.encode(`: ${text}\n\n`);
    },
  };
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { stripXssi } from '../src/api/http.ts';
import { PublicColabApi } from '../src/api/public.ts';
import { TunnelColabApi, uuidToNotebookHash } from '../src/api/tunnel.ts';
import { ColabGoError } from '../src/errors.ts';

const XSSI = ")]}'\n";

test('stripXssi removes Google anti-XSSI prefix only when present', () => {
  assert.equal(stripXssi(`${XSSI}{"a":1}`), '{"a":1}');
  assert.equal(stripXssi('{"a":1}'), '{"a":1}');
});

test('uuidToNotebookHash matches google-colab-cli format (44 chars, underscores, dot padding)', () => {
  const nbh = uuidToNotebookHash('12345678-1234-1234-1234-123456789012');
  assert.equal(nbh.length, 44);
  assert.equal(nbh, '12345678_1234_1234_1234_123456789012........');
});

test('TunnelColabApi performs 2-step XSRF assign and maps integer enums', async () => {
  const seen: Array<{ url: string; headers: Record<string, string>; method: string }> = [];
  const fakeFetch = (async (input: any, init: any) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url, headers, method: init?.method ?? 'GET' });
    if ((init?.method ?? 'GET') === 'GET') {
      return new Response(`${XSSI}{"token":"xsrf-123"}`, { status: 200 });
    }
    return new Response(
      JSON.stringify({
        endpoint: 'm-s-abc123',
        accelerator: 'T4',
        variant: 1,
        machineShape: 0,
        runtimeProxyInfo: {
          url: 'https://colab.research.google.com/tun/m/m-s-abc123',
          token: 'proxy-tok',
          tokenExpiresInSeconds: 3600,
        },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;

  const api = new TunnelColabApi({ getToken: async () => 'oauth-tok', fetchImpl: fakeFetch });
  const rt = await api.assign({ accelerator: 'T4', highMemory: false });
  assert.equal(seen.length, 2);
  assert.equal(seen[1]!.method, 'POST');
  assert.equal(seen[1]!.headers['X-Goog-Colab-Token'], 'xsrf-123');
  assert.ok(new URL(seen[0]!.url).searchParams.get('nbh')!.length === 44);
  assert.ok(new URL(seen[0]!.url).searchParams.get('authuser') === '0');

  assert.equal(rt.endpoint, 'm-s-abc123');
  assert.equal(rt.spec.variant, 'VARIANT_GPU');
  assert.equal(rt.spec.shape, 'SHAPE_STANDARD');
  assert.equal(rt.connection.token, 'proxy-tok');
});

test('TunnelColabApi does not request shape=hm on L4 (unsupported -> HTTP 400)', async () => {
  const urls: string[] = [];
  const fakeFetch = (async (input: any, init: any) => {
    urls.push(String(input));
    if ((init?.method ?? 'GET') === 'GET') return new Response('{"token":"x"}');
    return new Response(JSON.stringify({
      endpoint: 'e1', accelerator: 'L4', variant: 1, machineShape: 0,
      runtimeProxyInfo: { url: 'https://example.com', token: 't', tokenExpiresInSeconds: 100 },
    }));
  }) as unknown as typeof fetch;
  const api = new TunnelColabApi({ getToken: async () => 'tok', fetchImpl: fakeFetch });
  await api.assign({ accelerator: 'L4', highMemory: true });
  for (const u of urls) assert.equal(new URL(u).searchParams.get('shape'), null);
});

test('PublicColabApi createRuntime polls :wait LRO and handles insufficient credits error', async () => {
  let step = 0;
  const fakeFetch = (async (input: any, init: any) => {
    step++;
    const url = String(input);
    if (step === 1) {
      assert.equal(init.method, 'POST');
      assert.ok(url.startsWith('https://colaboratory.googleapis.com/v1beta/runtimes?'));
      return new Response(JSON.stringify({ name: 'operations/op-1', done: false }));
    }
    assert.ok(url.includes('/v1beta/operations/op-1:wait'));
    return new Response(
      JSON.stringify({
        name: 'operations/op-1',
        done: true,
        error: { code: 9, message: 'Insufficient compute unit balance for this runtime.' },
      }),
    );
  }) as unknown as typeof fetch;

  const api = new PublicColabApi({ getToken: async () => 'tok', fetchImpl: fakeFetch });
  await assert.rejects(
    () => api.createRuntime({ variant: 'VARIANT_GPU', accelerator: 'L4', shape: 'SHAPE_STANDARD' }),
    (err: unknown) => {
      assert.ok(err instanceof ColabGoError);
      assert.ok(err.code === 'INSUFFICIENT_CREDITS' || err.code === 'TOO_MANY_ASSIGNMENTS');
      return true;
    },
  );
});

test('TunnelColabApi unassign performs 2-step XSRF and treats 404 as already released', async () => {
  const calls: Array<{ method: string; xsrf?: string }> = [];
  const fakeFetch = (async (input: any, init: any) => {
    const method = init?.method ?? 'GET';
    calls.push({ method, xsrf: init?.headers?.['X-Goog-Colab-Token'] });
    if (String(input).includes('gone-vm')) return new Response('not found', { status: 404 });
    if (method === 'GET') return new Response('{"token":"u-xsrf"}');
    return new Response('{}');
  }) as unknown as typeof fetch;
  const api = new TunnelColabApi({ getToken: async () => 'tok', fetchImpl: fakeFetch });
  await api.unassign('live-vm');
  assert.deepEqual(calls.map(c => c.method), ['GET', 'POST']);
  assert.equal(calls[1]!.xsrf, 'u-xsrf');
  // 404 must not throw
  await api.unassign('gone-vm');
});

test('PublicColabApi deleteRuntime uses runtimes/{id} with allowMissing=true', async () => {
  let calledUrl = '';
  const fakeFetch = (async (input: any) => {
    calledUrl = String(input);
    return new Response('{}');
  }) as unknown as typeof fetch;
  const api = new PublicColabApi({ getToken: async () => 'tok', fetchImpl: fakeFetch });
  await api.deleteRuntime('abc-id');
  const u = new URL(calledUrl);
  assert.equal(u.pathname, '/v1beta/runtimes/abc-id');
  assert.equal(u.searchParams.get('allowMissing'), 'true');
});

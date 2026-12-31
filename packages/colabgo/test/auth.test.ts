import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ColabAuth, normalizeStoredCredentials } from '../src/auth.ts';
import { ColabGoError } from '../src/errors.ts';

test('buildAuthorizationUrl includes offline access, prompt=consent, and scopes', () => {
  const auth = new ColabAuth({ persist: false });
  const url = new URL(auth.buildAuthorizationUrl('http://127.0.0.1:54321/callback', { state: 'abc' }));
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/auth');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:54321/callback');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('state'), 'abc');
  assert.ok(url.searchParams.get('scope')?.includes('colaboratory'));
});

test('normalizeStoredCredentials supports both snake_case and camelCase token files', () => {
  const snake = normalizeStoredCredentials({ access_token: 'a1', refresh_token: 'r1', expires_at: 123 });
  assert.equal(snake?.accessToken, 'a1');
  assert.equal(snake?.refreshToken, 'r1');
  assert.equal(snake?.expiresAt, 123);

  const camel = normalizeStoredCredentials({ accessToken: 'b2', refreshToken: 'r2', expiresAt: 456 });
  assert.equal(camel?.accessToken, 'b2');
  assert.equal(normalizeStoredCredentials({}), null);
});

test('getAccessToken refreshes expired tokens once across concurrent calls and persists mode 0600', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colabgo-auth-'));
  const credPath = path.join(dir, 'credentials.json');
  fs.writeFileSync(
    credPath,
    JSON.stringify({ accessToken: 'old', refreshToken: 'refresh-me', expiresAt: 1 }),
    { mode: 0o600 },
  );

  let calls = 0;
  const fakeFetch = (async () => {
    calls++;
    return new Response(
      JSON.stringify({ access_token: 'fresh-token', refresh_token: 'refresh-me', expires_in: 3600 }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const auth = new ColabAuth({ credentialsPath: credPath, fetchImpl: fakeFetch });
  const [t1, t2, t3] = await Promise.all([
    auth.getAccessToken(),
    auth.getAccessToken(),
    auth.getAccessToken(),
  ]);
  assert.equal(t1, 'fresh-token');
  assert.equal(t2, 'fresh-token');
  assert.equal(t3, 'fresh-token');
  assert.equal(calls, 1, 'concurrent refreshes must coalesce');

  const mode = fs.statSync(credPath).mode & 0o777;
  assert.equal(mode, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('COLABGO_CREDENTIALS_JSON env var supplies credentials without touching disk', async () => {
  const prev = process.env.COLABGO_CREDENTIALS_JSON;
  process.env.COLABGO_CREDENTIALS_JSON = JSON.stringify({
    accessToken: 'env-json-token',
    refreshToken: 'env-json-refresh',
    expiresAt: Date.now() + 3600_000,
    clientId: 'custom-client',
  });
  try {
    const auth = new ColabAuth({ persist: false });
    const token = await auth.getAccessToken();
    assert.equal(token, 'env-json-token');
    assert.equal(auth.clientConfig.clientId, 'custom-client');
  } finally {
    if (prev === undefined) delete process.env.COLABGO_CREDENTIALS_JSON;
    else process.env.COLABGO_CREDENTIALS_JSON = prev;
  }
});

test('getAccessToken throws AUTH_REQUIRED when no credentials exist', async () => {
  const auth = new ColabAuth({
    persist: false,
    credentialsPath: '/nonexistent/path.json',
  });
  await assert.rejects(
    () => auth.getAccessToken(),
    (err: unknown) => err instanceof ColabGoError && err.code === 'AUTH_REQUIRED',
  );
});

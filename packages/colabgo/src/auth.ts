import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ColabGoError } from './errors.js';

/**
 * Public installed-app OAuth client used by Google's official `google-colab-cli`
 * and gcloud (`src/colab_cli/oauth_config.json` in googlecolab/google-colab-cli).
 * Installed-app client secrets are public identifiers, not confidential secrets.
 * You can override both with `clientId`/`clientSecret` or env vars.
 */
export const DEFAULT_CLIENT_ID =
  '764086051850-6qr4p6gpi6hn506pt8ejuq83di341hur.apps.googleusercontent.com';
export const DEFAULT_CLIENT_SECRET = 'd-FL95Q19q7MQmFpd7hHD0Ty';

/**
 * Least-privilege scopes required by Colab's session backend and Public API.
 * Intentionally omits cloud-platform (broad GCP IAM access is not needed to run Colab
 * and triggers Google's extra re-auth prompts) and Drive scopes.
 */
export const DEFAULT_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/colaboratory',
];

export interface StoredCredentials {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope?: string;
  tokenType?: string;
  clientId?: string;
  clientSecret?: string;
}

export interface ColabAuthOptions {
  credentialsPath?: string;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  accessToken?: string;
  refreshToken?: string;
  /** Disable reading/writing the credentials file (useful for tests or env-only tokens). */
  persist?: boolean;
  fetchImpl?: typeof fetch;
}

export interface LoopbackLoginOptions {
  /** Port on 127.0.0.1. Default 0 (ephemeral free port). */
  port?: number;
  /** Called with the authorization URL as soon as it is ready. */
  onUrl?: (url: string) => void;
  /** Open the URL in the system default browser. Default true. */
  openBrowser?: boolean;
  timeoutMs?: number;
}

function defaultCredentialsPath(): string {
  return (
    process.env.COLABGO_CREDENTIALS_PATH ||
    path.join(os.homedir(), '.config', 'colabgo', 'credentials.json')
  );
}

export function normalizeStoredCredentials(raw: Record<string, unknown>): StoredCredentials | null {
  const accessToken = (raw.accessToken ?? raw.access_token) as string | undefined;
  if (!accessToken) return null;
  const refreshToken = (raw.refreshToken ?? raw.refresh_token) as string | undefined;
  let expiresAt = Number(raw.expiresAt ?? raw.expires_at ?? 0);
  if (!expiresAt && typeof raw.expiry === 'string') {
    const t = Date.parse(raw.expiry);
    if (Number.isFinite(t)) expiresAt = t;
  }
  return {
    accessToken,
    refreshToken,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
    scope: (raw.scope as string) ?? undefined,
    tokenType: (raw.tokenType as string) ?? (raw.token_type as string) ?? 'Bearer',
    clientId: (raw.clientId as string) ?? undefined,
    clientSecret: (raw.clientSecret as string) ?? undefined,
  };
}

export class ColabAuth {
  readonly credentialsPath: string;
  private clientId: string;
  private clientSecret: string;
  private scopes: string[];
  private persist: boolean;
  private fetchImpl: typeof fetch;
  private memory: StoredCredentials | null;
  private refreshing: Promise<string> | null = null;

  constructor(opts: ColabAuthOptions = {}) {
    this.credentialsPath = opts.credentialsPath ?? defaultCredentialsPath();
    this.clientId = opts.clientId ?? process.env.COLABGO_CLIENT_ID ?? DEFAULT_CLIENT_ID;
    this.clientSecret =
      opts.clientSecret ?? process.env.COLABGO_CLIENT_SECRET ?? DEFAULT_CLIENT_SECRET;
    this.scopes = opts.scopes ?? DEFAULT_SCOPES;
    this.persist = opts.persist ?? true;
    this.fetchImpl = opts.fetchImpl ?? fetch;

    const envAccess = process.env.COLABGO_ACCESS_TOKEN;
    const envRefresh = process.env.COLABGO_REFRESH_TOKEN;
    const envCredsJson = process.env.COLABGO_CREDENTIALS_JSON;
    let fromJson: StoredCredentials | null = null;
    if (envCredsJson) {
      try {
        fromJson = normalizeStoredCredentials(JSON.parse(envCredsJson));
        if (fromJson?.clientId) this.clientId = fromJson.clientId;
        if (fromJson?.clientSecret) this.clientSecret = fromJson.clientSecret;
      } catch {
        // ignore malformed COLABGO_CREDENTIALS_JSON
      }
    }
    this.memory = fromJson
      ? fromJson
      : opts.accessToken || opts.refreshToken
      ? {
          accessToken: opts.accessToken ?? '',
          refreshToken: opts.refreshToken,
          expiresAt: opts.accessToken ? Date.now() + 3600_000 : 0,
        }
      : envAccess || envRefresh
        ? {
            accessToken: envAccess ?? '',
            refreshToken: envRefresh,
            expiresAt: envAccess ? Date.now() + 3600_000 : 0,
          }
        : null;
  }

  get clientConfig(): { clientId: string; clientSecret: string } {
    return { clientId: this.clientId, clientSecret: this.clientSecret };
  }

  readStoredSync(): StoredCredentials | null {
    if (!this.persist) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.credentialsPath, 'utf8'));
      return normalizeStoredCredentials(raw);
    } catch {
      return null;
    }
  }

  saveCredentials(creds: StoredCredentials): void {
    this.memory = creds;
    if (creds.clientId) this.clientId = creds.clientId;
    if (creds.clientSecret) this.clientSecret = creds.clientSecret;
    if (!this.persist) return;
    fs.mkdirSync(path.dirname(this.credentialsPath), { recursive: true, mode: 0o700 });
    const tmp = `${this.credentialsPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(creds, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.credentialsPath);
    try {
      fs.chmodSync(this.credentialsPath, 0o600);
    } catch {
      // best-effort on filesystems without POSIX permissions
    }
  }

  async getAccessToken(opts: { forceRefresh?: boolean } = {}): Promise<string> {
    const stored = this.memory ?? this.readStoredSync();
    if (stored && stored.accessToken && !opts.forceRefresh && stored.expiresAt > Date.now() + 60_000) {
      this.memory = stored;
      return stored.accessToken;
    }
    const refreshToken = stored?.refreshToken;
    if (!refreshToken) {
      if (stored?.accessToken && !opts.forceRefresh) return stored.accessToken;
      throw new ColabGoError(
        'AUTH_REQUIRED',
        'No valid Google OAuth token for Colab. Sign in first.',
        {
          hint: 'Run `npx colabgo auth` in a terminal, or set COLABGO_ACCESS_TOKEN / configure a refresh token.',
        },
      );
    }
    if (!this.refreshing) {
      this.refreshing = this.refreshTokenRequest(refreshToken).finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async refreshTokenRequest(refreshToken: string): Promise<string> {
    const body = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });
    let res: Response;
    try {
      res = await this.fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new ColabGoError('AUTH_FAILED', 'Network error refreshing Google OAuth token.', {
        cause: err,
      });
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || !data.access_token) {
      throw new ColabGoError(
        'AUTH_FAILED',
        `Google token refresh failed: ${String(data.error_description || data.error || res.status)}`,
        {
          status: res.status,
          hint: 'Re-run `npx colabgo auth` to obtain a fresh refresh token.',
        },
      );
    }
    this.saveCredentials({
      accessToken: String(data.access_token),
      refreshToken: (data.refresh_token as string) || refreshToken,
      expiresAt: Date.now() + Number(data.expires_in ?? 3600) * 1000,
      scope: (data.scope as string) || this.scopes.join(' '),
      tokenType: (data.token_type as string) || 'Bearer',
      clientId: this.clientId,
      clientSecret: this.clientSecret,
    });
    return String(data.access_token);
  }

  buildAuthorizationUrl(
    redirectUri: string,
    opts: { state?: string; loginHint?: string; scopes?: string[] } = {},
  ): string {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: (opts.scopes ?? this.scopes).join(' '),
      access_type: 'offline',
      prompt: 'consent',
    });
    if (opts.state) params.set('state', opts.state);
    if (opts.loginHint) params.set('login_hint', opts.loginHint);
    return `https://accounts.google.com/o/oauth2/auth?${params.toString()}`;
  }

  async exchangeCode(code: string, redirectUri: string): Promise<StoredCredentials> {
    const body = new URLSearchParams({
      code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    });
    const res = await this.fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || !data.access_token) {
      throw new ColabGoError(
        'AUTH_FAILED',
        `OAuth code exchange failed: ${String(data.error_description || data.error || res.status)}`,
        { status: res.status },
      );
    }
    this.saveCredentials({
      accessToken: String(data.access_token),
      refreshToken: data.refresh_token as string | undefined,
      expiresAt: Date.now() + Number(data.expires_in ?? 3600) * 1000,
      scope: data.scope as string | undefined,
      tokenType: (data.token_type as string) || 'Bearer',
      clientId: this.clientId,
      clientSecret: this.clientSecret,
    });
    return this.memory!;
  }

  async getEmail(): Promise<string | undefined> {
    try {
      const token = await this.getAccessToken();
      const res = await this.fetchImpl(
        `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`,
        { signal: AbortSignal.timeout(10_000) },
      );
      if (!res.ok) return undefined;
      const data = (await res.json()) as { email?: string };
      return data.email;
    } catch {
      return undefined;
    }
  }

  async loginLoopback(opts: LoopbackLoginOptions = {}): Promise<StoredCredentials> {
    const state = crypto.randomBytes(16).toString('hex');
    let server: http.Server | undefined;
    let timer: NodeJS.Timeout | undefined;

    try {
      const codePromise = new Promise<string>((resolve, reject) => {
        server = http.createServer((req, res) => {
          try {
            const u = new URL(req.url || '/', 'http://127.0.0.1');
            if (u.pathname !== '/callback') {
              res.writeHead(404).end('Not found');
              return;
            }
            const err = u.searchParams.get('error');
            const returnedState = u.searchParams.get('state');
            if (returnedState !== state) {
              res.writeHead(400, { 'Content-Type': 'text/plain' }).end('State mismatch.');
              reject(new ColabGoError('AUTH_FAILED', 'OAuth state mismatch.'));
              return;
            }
            if (err || !u.searchParams.get('code')) {
              res.writeHead(400, { 'Content-Type': 'text/html' }).end(
                '<h2>Authorization failed</h2><p>You can close this tab.</p>',
              );
              reject(
                new ColabGoError(
                  'AUTH_FAILED',
                  `Google authorization failed: ${err || 'missing code'} ${u.searchParams.get('error_description') || ''}`.trim(),
                ),
              );
              return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(
              '<!doctype html><meta charset="utf-8"><title>ColabGo authorized</title>' +
                '<body style="font-family:system-ui;background:#0b1020;color:#e5e7eb;display:grid;place-items:center;height:100vh;margin:0">' +
                '<div><h2>ColabGo is authorized ✅</h2><p>You can close this tab and return to your terminal.</p></div></body>',
            );
            resolve(u.searchParams.get('code')!);
          } catch (e) {
            reject(e);
          }
        });
        server.once('error', reject);
      });

      await new Promise<void>((resolve, reject) => {
        server!.once('listening', () => resolve());
        server!.once('error', reject);
        server!.listen(opts.port ?? 0, '127.0.0.1');
      });

      const addr = server!.address();
      if (!addr || typeof addr === 'string') {
        throw new ColabGoError('AUTH_FAILED', 'Could not bind loopback OAuth callback port.');
      }
      const redirectUri = `http://127.0.0.1:${addr.port}/callback`;
      const url = this.buildAuthorizationUrl(redirectUri, { state });

      const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new ColabGoError('AUTH_FAILED', `OAuth login timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      });

      opts.onUrl?.(url);
      if (opts.openBrowser !== false) {
        openInBrowser(url);
      }

      const code = await Promise.race([codePromise, timeoutPromise]);
      return await this.exchangeCode(code, redirectUri);
    } finally {
      if (timer) clearTimeout(timer);
      if (server) server.close();
    }
  }

  async logout(): Promise<void> {
    const creds = this.memory ?? this.readStoredSync();
    const token = creds?.refreshToken || creds?.accessToken;
    if (token) {
      try {
        await this.fetchImpl('https://oauth2.googleapis.com/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        // best-effort revoke
      }
    }
    this.memory = null;
    try {
      if (this.persist) fs.unlinkSync(this.credentialsPath);
    } catch {
      // already gone
    }
  }
}

export function openInBrowser(url: string): void {
  const cmd =
    process.platform === 'darwin'
      ? 'open'
      : process.platform === 'win32'
        ? 'cmd'
        : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // ignore if no browser is available (headless)
  }
}

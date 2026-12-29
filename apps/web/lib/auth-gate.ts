import crypto from 'node:crypto';

export function getPasscode(): string {
  const v = process.env.COLABGO_WEB_PASSCODE;
  return v === undefined ? '' : v.trim();
}

export function isGateEnabled(): boolean {
  return getPasscode().length > 0;
}

export function sessionTokenFor(passcode: string): string {
  return crypto.createHmac('sha256', 'colabgo-session-v1').update(passcode).digest('hex');
}

export function verifyPasscode(input: unknown): boolean {
  const expected = getPasscode();
  if (!expected) return true;
  if (typeof input !== 'string') return false;
  const a = Buffer.from(input.trim());
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseCookieHeader(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = v;
  }
  return out;
}

export function isAuthenticatedRequest(req: Request): boolean {
  const pass = getPasscode();
  if (!pass) return true;
  const cookies = parseCookieHeader(req.headers.get('cookie'));
  const token = cookies['cg_session'];
  if (!token) return false;
  const expected = sessionTokenFor(pass);
  if (token.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
  } catch {
    return false;
  }
}

export function unauthorizedResponse(): Response {
  return Response.json(
    { error: 'Authentication required. Enter the webapp access passcode.' },
    { status: 401 },
  );
}

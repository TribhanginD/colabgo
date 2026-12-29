import {
  isGateEnabled,
  sessionTokenFor,
  verifyPasscode,
  getPasscode,
} from '../../../lib/auth-gate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  let body: { passcode?: unknown } = {};
  try {
    body = await req.json();
  } catch {
    // ignore malformed body
  }
  if (!isGateEnabled() || verifyPasscode(body.passcode)) {
    const token = isGateEnabled() ? sessionTokenFor(getPasscode()) : '';
    const proto = req.headers.get('x-forwarded-proto') || 'http';
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (token) {
      headers.set(
        'Set-Cookie',
        `cg_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${proto === 'https' ? '; Secure' : ''}`,
      );
    }
    return new Response(JSON.stringify({ ok: true }), { headers });
  }
  return Response.json({ error: 'Incorrect passcode.' }, { status: 401 });
}

export async function DELETE() {
  return new Response(JSON.stringify({ ok: true }), {
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': 'cg_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
    },
  });
}

import { isAuthenticatedRequest, unauthorizedResponse } from '../../../../lib/auth-gate';
import { activeChats, getManager } from '../../../../lib/manager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  if (!isAuthenticatedRequest(req)) return unauthorizedResponse();
  const body = (await req.json().catch(() => ({}))) as { requestId?: string; all?: boolean };
  if (body.all) {
    getManager().cancelActiveGenerations();
    return Response.json({ cancelled: true });
  }
  if (body.requestId) {
    const c = activeChats().get(body.requestId);
    if (c) {
      c.abort();
      return Response.json({ cancelled: true });
    }
  }
  return Response.json({ cancelled: false });
}

import { isAuthenticatedRequest, unauthorizedResponse } from '../../../../lib/auth-gate';
import { getManager } from '../../../../lib/manager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  if (!isAuthenticatedRequest(req)) return unauthorizedResponse();
  const manager = getManager();
  await manager.stop();
  return Response.json({ ok: true, runtime: manager.status() });
}

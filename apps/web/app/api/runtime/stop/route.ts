import { isAuthenticatedRequest, unauthorizedResponse } from '../../../../lib/auth-gate';
import { getManager, invalidateAccountCache } from '../../../../lib/manager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  if (!isAuthenticatedRequest(req)) return unauthorizedResponse();
  const manager = getManager();
  try {
    await manager.stop();
    invalidateAccountCache();
    return Response.json({ ok: true, runtime: manager.status() });
  } catch (err) {
    invalidateAccountCache();
    return Response.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        hint: err instanceof Error && 'hint' in err ? (err as { hint?: string }).hint : undefined,
        runtime: manager.status(),
      },
      { status: 500 },
    );
  }
}

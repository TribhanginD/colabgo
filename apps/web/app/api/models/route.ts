import { isAuthenticatedRequest, unauthorizedResponse } from '../../../lib/auth-gate';
import { getManager } from '../../../lib/manager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  if (!isAuthenticatedRequest(req)) return unauthorizedResponse();
  const manager = getManager();
  try {
    const models = await manager.listModels();
    return Response.json(models);
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}

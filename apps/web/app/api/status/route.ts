import { isGateEnabled, isAuthenticatedRequest } from '../../../lib/auth-gate';
import { getCachedAccountInfo, getManager } from '../../../lib/manager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const authRequired = isGateEnabled();
  if (!isAuthenticatedRequest(req)) {
    return Response.json({ authRequired, authenticated: false });
  }
  const manager = getManager();
  const { data: account, error: accountError } = await getCachedAccountInfo();
  return Response.json({
    authRequired,
    authenticated: true,
    runtime: manager.status(),
    account,
    accountError,
  });
}

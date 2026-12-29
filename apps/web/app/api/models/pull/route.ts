import { assertValidModelRef } from 'colabgo';
import { isAuthenticatedRequest, unauthorizedResponse } from '../../../../lib/auth-gate';
import { getManager, sseEncoder, sseResponse } from '../../../../lib/manager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 900;

export async function POST(req: Request) {
  if (!isAuthenticatedRequest(req)) return unauthorizedResponse();
  const body = (await req.json().catch(() => ({}))) as { model?: string; accelerator?: string };
  const model = body.model?.trim();
  if (!model) return Response.json({ error: 'model is required' }, { status: 400 });
  try {
    assertValidModelRef(model);
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }

  const manager = getManager();
  const s = sseEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (obj: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(s.frame(obj));
        } catch {
          closed = true;
        }
      };
      send({ type: 'open' });
      try {
        const status = await manager.start({
          model,
          accelerator: body.accelerator,
          onProgress: (e) => {
            send({ type: 'progress', stage: e.stage, message: e.message, pull: e.pull });
          },
        });
        // manager.start skips pull when already installed; ensure explicit refresh happened.
        send({ type: 'done', runtime: status });
      } catch (err) {
        send({
          type: 'error',
          message: err instanceof Error ? err.message : String(err),
          hint: err instanceof Error && 'hint' in err ? (err as { hint?: string }).hint : undefined,
        });
      } finally {
        closed = true;
        try {
          controller.close();
        } catch {
          // already closed
        }
      }
    },
  });

  return sseResponse(stream);
}

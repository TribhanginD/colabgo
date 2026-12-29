import { isAuthenticatedRequest, unauthorizedResponse } from '../../../../lib/auth-gate';
import { getManager, invalidateAccountCache, sseEncoder, sseResponse } from '../../../../lib/manager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 900;

export async function POST(req: Request) {
  if (!isAuthenticatedRequest(req)) return unauthorizedResponse();
  const body = (await req.json().catch(() => ({}))) as {
    accelerator?: string;
    model?: string;
  };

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
      // Flush headers immediately and keep proxies from timing out.
      try {
        controller.enqueue(s.comment('connected'));
      } catch {
        closed = true;
      }
      try {
        const status = await manager.start({
          accelerator: body.accelerator,
          model: body.model,
          onProgress: (e) => {
            send({ type: 'progress', stage: e.stage, message: e.message, pull: e.pull });
          },
        });
        invalidateAccountCache();
        send({ type: 'done', runtime: status });
      } catch (err) {
        invalidateAccountCache();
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
          // ignore
        }
      }
    },
  });

  return sseResponse(stream);
}

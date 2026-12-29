import crypto from 'node:crypto';
import { assertValidModelRef } from 'colabgo';
import { isAuthenticatedRequest, unauthorizedResponse } from '../../../lib/auth-gate';
import { activeChats, getManager, invalidateAccountCache, sseEncoder, sseResponse } from '../../../lib/manager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 600;

export async function POST(req: Request) {
  if (!isAuthenticatedRequest(req)) return unauthorizedResponse();

  const body = (await req.json().catch(() => ({}))) as {
    model?: string;
    messages?: Array<{ role: string; content: string }>;
    temperature?: number;
    topP?: number;
    maxTokens?: number;
    think?: boolean | 'low' | 'medium' | 'high';
    requestId?: string;
  };

  if (!body.model || typeof body.model !== 'string') {
    return Response.json({ error: 'model is required' }, { status: 400 });
  }
  try {
    assertValidModelRef(body.model);
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 200) {
    return Response.json({ error: 'messages must be a non-empty array (max 200)' }, { status: 400 });
  }
  let totalChars = 0;
  for (const m of body.messages) {
    if (!m || typeof m.content !== 'string' || m.content.length > 32_000) {
      return Response.json({ error: 'each message must have content <= 32,000 chars' }, { status: 400 });
    }
    if (!['system', 'user', 'assistant', 'tool'].includes(m.role)) {
      return Response.json({ error: `invalid message role: ${m.role}` }, { status: 400 });
    }
    totalChars += m.content.length;
  }
  if (totalChars > 120_000) {
    return Response.json({ error: 'conversation is too long (120,000 char limit)' }, { status: 400 });
  }

  const ownerMaxTokens = Math.max(64, Number(process.env.COLABGO_MAX_TOKENS || 2048));
  const maxTokens = Math.min(
    ownerMaxTokens,
    Math.max(16, Math.floor(Number(body.maxTokens ?? 1024) || 1024)),
  );
  const temperature =
    body.temperature !== undefined ? Math.min(2, Math.max(0, Number(body.temperature))) : undefined;
  const topP = body.topP !== undefined ? Math.min(1, Math.max(0, Number(body.topP))) : undefined;

  const requestId =
    typeof body.requestId === 'string' && body.requestId.length <= 128
      ? body.requestId
      : crypto.randomUUID();
  const controller = new AbortController();
  activeChats().set(requestId, controller);

  if (req.signal.aborted) controller.abort();
  req.signal.addEventListener('abort', () => controller.abort(), { once: true });

  const think =
    body.think === true || body.think === false || body.think === 'low' || body.think === 'medium' || body.think === 'high'
      ? body.think
      : undefined;

  const manager = getManager();
  const s = sseEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(streamController) {
      let closed = false;
      const send = (obj: unknown) => {
        if (closed || controller.signal.aborted) return;
        try {
          streamController.enqueue(s.frame(obj));
        } catch {
          closed = true;
        }
      };
      try {
        streamController.enqueue(s.comment('connected'));
      } catch {
        closed = true;
      }

      try {
        for await (const ev of manager.chatStream({
          model: body.model!,
          messages: body.messages as never,
          temperature,
          topP,
          maxTokens,
          think,
          signal: controller.signal,
        })) {
          if (controller.signal.aborted) break;
          if (ev.type === 'token') {
            send({ type: 'token', content: ev.content, thinking: ev.thinking });
          } else if (ev.type === 'status') {
            send({
              type: 'status',
              stage: ev.stage,
              message: ev.message,
              progress: ev.progress,
            });
          } else if (ev.type === 'done') {
            send({ type: 'done', result: ev.result });
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          send({
            type: 'error',
            code: err instanceof Error && 'code' in err ? String((err as { code: string }).code) : 'ERROR',
            message: err instanceof Error ? err.message : String(err),
            hint: err instanceof Error && 'hint' in err ? (err as { hint?: string }).hint : undefined,
          });
        }
      } finally {
        activeChats().delete(requestId);
        invalidateAccountCache();
        closed = true;
        try {
          streamController.close();
        } catch {
          // already closed
        }
      }
    },
    cancel() {
      controller.abort();
      activeChats().delete(requestId);
    },
  });

  return sseResponse(stream, requestId);
}

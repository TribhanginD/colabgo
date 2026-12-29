export type ColabGoErrorCode =
  | 'AUTH_REQUIRED'
  | 'AUTH_FAILED'
  | 'AUTH_EXPIRED'
  | 'API_ERROR'
  | 'PUBLIC_API_FORBIDDEN'
  | 'NO_ELIGIBLE_RUNTIME'
  | 'TOO_MANY_ASSIGNMENTS'
  | 'INSUFFICIENT_CREDITS'
  | 'GPU_UNAVAILABLE'
  | 'GPU_INSUFFICIENT_VRAM'
  | 'RUNTIME_TIMEOUT'
  | 'OLLAMA_NOT_READY'
  | 'MODEL_PULL_FAILED'
  | 'MODEL_NOT_FOUND'
  | 'INFERENCE_ERROR'
  | 'JUPYTER_HTTP_ERROR'
  | 'JUPYTER_AUTH_EXPIRED'
  | 'KERNEL_LOST'
  | 'CANCELLED'
  | 'BUDGET_EXCEEDED'
  | 'QUEUE_FULL'
  | 'INVALID_MODEL'
  | 'INVALID_ARGUMENT';

export class ColabGoError extends Error {
  override name = 'ColabGoError';
  readonly code: ColabGoErrorCode;
  readonly status?: number;
  readonly details?: unknown;
  readonly hint?: string;

  constructor(
    code: ColabGoErrorCode,
    message: string,
    opts: { status?: number; details?: unknown; hint?: string; cause?: unknown } = {},
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.code = code;
    this.status = opts.status;
    this.details = opts.details;
    this.hint = opts.hint;
  }
}

export function toErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

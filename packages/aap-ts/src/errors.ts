export type RpcErrorCode =
  | "invalid_argument"
  | "not_found"
  | "unauthenticated"
  | "unsupported_capability"
  | "epoch_mismatch"
  | "interaction_closed"
  | "busy"
  | "payload_too_large"
  | "cancelled"
  | "internal";

export interface RpcErrorShape {
  code: RpcErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

const DEFAULT_RETRYABLE: Record<RpcErrorCode, boolean> = {
  invalid_argument: false,
  not_found: false,
  unauthenticated: false,
  unsupported_capability: false,
  epoch_mismatch: false,
  interaction_closed: false,
  busy: true,
  payload_too_large: false,
  cancelled: false,
  internal: false,
};

export class AapError extends Error {
  readonly code: RpcErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: RpcErrorCode,
    message: string,
    options?: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AapError";
    this.code = code;
    this.retryable = options?.retryable ?? DEFAULT_RETRYABLE[code];
    this.details = options?.details;
  }

  toJSON(): RpcErrorShape {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }

  static fromShape(shape: RpcErrorShape): AapError {
    return new AapError(shape.code, shape.message, {
      retryable: shape.retryable,
      details: shape.details,
    });
  }

  static fromUnknown(err: unknown): AapError {
    if (err instanceof AapError) return err;
    if (err instanceof Error && err.name === "AbortError") {
      return new AapError("cancelled", err.message || "Operation cancelled");
    }
    const message = err instanceof Error ? err.message : String(err);
    return new AapError("internal", message, { cause: err });
  }
}

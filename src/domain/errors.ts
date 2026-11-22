export type AppErrorCode =
  | "auth-required"
  | "token-refresh-failed"
  | "provider-not-configured"
  | "host-permission-denied"
  | "unsupported-page"
  | "extraction-failed"
  | "upload-failed"
  | "parse-failed"
  | "api-contract"
  | "api-auth"
  | "security-check-required"
  | "rate-limit"
  | "context-limit"
  | "api-unavailable"
  | "cancelled";

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly cause?: unknown;
  readonly retryable: boolean;
  readonly diagnostic?: unknown;
  readonly externalUrl?: string;

  constructor(code: AppErrorCode, message: string, options: { cause?: unknown; retryable?: boolean; diagnostic?: unknown; externalUrl?: string } = {}) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.cause = options.cause;
    this.retryable = options.retryable ?? false;
    this.diagnostic = options.diagnostic;
    this.externalUrl = options.externalUrl;
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (isAbortError(error)) return new AppError("cancelled", "已取消");
  if (error instanceof Error) return new AppError("api-unavailable", error.message, { cause: error });
  return new AppError("api-unavailable", "未知错误", { cause: error });
}

export interface SerializedAppError {
  code: AppErrorCode;
  message: string;
  retryable: boolean;
  externalUrl?: string;
}

export function serializeAppError(error: unknown, fallbackMessage = "请求失败"): SerializedAppError {
  if (error && typeof error === "object") {
    const value = error as { code?: unknown; message?: unknown; retryable?: unknown; externalUrl?: unknown };
    if (typeof value.code === "string" && typeof value.message === "string") {
      return {
        code: value.code as AppErrorCode,
        message: value.message,
        retryable: value.retryable === true,
        ...(typeof value.externalUrl === "string" ? { externalUrl: value.externalUrl } : {}),
      };
    }
  }
  return { code: "api-unavailable", message: error instanceof Error ? error.message : fallbackMessage, retryable: true };
}

export function deserializeAppError(error: SerializedAppError): AppError {
  return new AppError(error.code, error.message, {
    retryable: error.retryable,
    ...(error.externalUrl ? { externalUrl: error.externalUrl } : {}),
  });
}

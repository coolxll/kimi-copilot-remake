import {
  deserializeAppError,
  serializeAppError as serializeDomainAppError,
  type SerializedAppError,
} from "../../domain/errors";
import type { WebSessionProviderId } from "../../domain/types";
import type { GeminiDiagnosticEvent, GeminiDiagnosticMode, GeminiDiagnosticReport } from "./gemini-diagnostics";

export { deserializeAppError, type SerializedAppError };

export const WEB_SESSION_PORT_NAME = "web-session-stream";
export const WEB_SESSION_LOGIN_MESSAGE = "kimi-copilot:web-session-login" as const;
export const WEB_SESSION_LOGIN_CANCEL_MESSAGE = "kimi-copilot:web-session-login-cancel" as const;

export interface WebSessionLoginOptions {
  sourceTabId?: number;
}

export interface WebSessionLoginMessage {
  type: typeof WEB_SESSION_LOGIN_MESSAGE;
  requestId: string;
  providerId: WebSessionProviderId;
  timeoutMs: number;
  sourceTabId?: number;
}

export interface WebSessionLoginCancelMessage {
  type: typeof WEB_SESSION_LOGIN_CANCEL_MESSAGE;
  requestId: string;
}

export type WebSessionLoginResponse =
  | { ok: true }
  | { ok: false; error: SerializedAppError };

/** File metadata sent in the JSON-safe start message. */
export interface WebSessionFileMetadata {
  name: string;
  type: string;
  size: number;
}

/** The reconstructed file payload used by provider-specific upload adapters. */
export interface WebSessionFilePayload extends WebSessionFileMetadata {
  data: ArrayBuffer;
}

export type WebSessionPortRequest =
  | { type: "start"; requestId: string; providerId: WebSessionProviderId; prompt: string; file?: WebSessionFileMetadata }
  | { type: "file-chunk"; requestId: string; index: number; data: string }
  | { type: "test"; requestId: string; providerId: WebSessionProviderId }
  | { type: "gemini-diagnostic"; requestId: string; mode: GeminiDiagnosticMode }
  | { type: "cancel"; requestId: string }
  | { type: "heartbeat"; requestId: string };

export type WebSessionPortMessage =
  | { type: "snapshot"; requestId: string; text: string }
  | { type: "done"; requestId: string; externalUrl?: string; message?: string }
  | { type: "diagnostic-event"; requestId: string; event: GeminiDiagnosticEvent }
  | { type: "diagnostic-done"; requestId: string; report: GeminiDiagnosticReport; externalUrl?: string }
  | { type: "error"; requestId: string; error: SerializedAppError; diagnostic?: GeminiDiagnosticReport; externalUrl?: string };

export function serializeAppError(error: unknown): SerializedAppError {
  return serializeDomainAppError(error, "网页协议请求失败");
}

export function isWebSessionPortRequest(value: unknown): value is WebSessionPortRequest {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (!(record.type === "start" || record.type === "file-chunk" || record.type === "test" || record.type === "gemini-diagnostic" || record.type === "cancel" || record.type === "heartbeat")
    || typeof record.requestId !== "string") return false;
  if (record.type === "gemini-diagnostic") {
    return record.mode === "context" || record.mode === "background" || record.mode === "page";
  }
  return true;
}

export function isWebSessionLoginMessage(value: unknown): value is WebSessionLoginMessage {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.type === WEB_SESSION_LOGIN_MESSAGE
    && typeof record.requestId === "string"
    && (record.providerId === "chatgpt-web" || record.providerId === "gemini-web" || record.providerId === "deepseek-web")
    && typeof record.timeoutMs === "number"
    && Number.isFinite(record.timeoutMs)
    && record.timeoutMs > 0
    && (record.sourceTabId === undefined || typeof record.sourceTabId === "number");
}

export function isWebSessionLoginCancelMessage(value: unknown): value is WebSessionLoginCancelMessage {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.type === WEB_SESSION_LOGIN_CANCEL_MESSAGE && typeof record.requestId === "string";
}

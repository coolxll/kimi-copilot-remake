import { browser } from "wxt/browser";
import {
  AppError,
  deserializeAppError,
  isAbortError,
  serializeAppError,
  toAppError,
  type SerializedAppError,
} from "../../domain/errors";
import type { KimiTokens } from "../../domain/types";
import { createSettingsRepository, type SettingsRepository } from "../../platform/chrome/storage";
import { isMissingTabError } from "../../platform/chrome/tab-errors";
import { abortableDelay, throwIfAborted, withAbort } from "../../shared/abort";

export const KIMI_LOGIN_MESSAGE = "kimi-copilot:kimi-login" as const;
export const KIMI_LOGIN_CANCEL_MESSAGE = "kimi-copilot:kimi-login-cancel" as const;

export interface KimiLoginOptions {
  sourceTabId?: number;
}

export interface KimiLoginMessage {
  type: typeof KIMI_LOGIN_MESSAGE;
  requestId: string;
  timeoutMs: number;
  sourceTabId?: number;
}

export interface KimiLoginCancelMessage {
  type: typeof KIMI_LOGIN_CANCEL_MESSAGE;
  requestId: string;
}

export type KimiLoginResponse =
  | { ok: true; tokens: KimiTokens }
  | { ok: false; error: SerializedAppError };

export function isKimiLoginMessage(value: unknown): value is KimiLoginMessage {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.type === KIMI_LOGIN_MESSAGE
    && typeof record.requestId === "string"
    && typeof record.timeoutMs === "number"
    && Number.isFinite(record.timeoutMs)
    && record.timeoutMs > 0
    && (record.sourceTabId === undefined || typeof record.sourceTabId === "number");
}

export function isKimiLoginCancelMessage(value: unknown): value is KimiLoginCancelMessage {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.type === KIMI_LOGIN_CANCEL_MESSAGE && typeof record.requestId === "string";
}

export function installKimiAuthBackground(storage: SettingsRepository = createSettingsRepository()): void {
  const authService = new KimiAuthService(storage);
  const loginRequests = new Map<string, AbortController>();

  browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (isKimiLoginCancelMessage(message)) {
      loginRequests.get(message.requestId)?.abort(new DOMException("Aborted", "AbortError"));
      return undefined;
    }
    if (!isKimiLoginMessage(message)) return undefined;
    const controller = new AbortController();
    loginRequests.set(message.requestId, controller);
    void authService.openLoginDirectly(
      message.timeoutMs,
      controller.signal,
      typeof message.sourceTabId === "number" ? { sourceTabId: message.sourceTabId } : undefined,
    )
      .then((tokens) => {
        if (!controller.signal.aborted) {
          safeSendResponse(sendResponse, { ok: true, tokens } satisfies KimiLoginResponse);
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted && !isAbortError(error)) {
          safeSendResponse(sendResponse, {
            ok: false,
            error: serializeAppError(toAppError(error), "Kimi 登录失败"),
          } satisfies KimiLoginResponse);
        }
      })
      .finally(() => {
        loginRequests.delete(message.requestId);
      });
    return true;
  });
}

export class KimiAuthService {
  constructor(private readonly storage: SettingsRepository) {}

  getStoredTokens(): Promise<KimiTokens | null> {
    return this.storage.getKimiTokens();
  }

  async clear(): Promise<void> {
    await this.storage.clearKimiTokens();
  }

  async openLoginAndWait(timeoutMs = 120_000, signal?: AbortSignal, options?: KimiLoginOptions): Promise<KimiTokens> {
    if (signal) throwIfAborted(signal);
    if (typeof browser.runtime?.sendMessage === "function") {
      const requestId = generateKimiLoginRequestId();
      const message: KimiLoginMessage = {
        type: KIMI_LOGIN_MESSAGE,
        requestId,
        timeoutMs,
        ...(typeof options?.sourceTabId === "number" ? { sourceTabId: options.sourceTabId } : {}),
      };
      const responsePromise = browser.runtime.sendMessage(message) as Promise<unknown>;
      let response: unknown;
      try {
        response = signal ? await withAbort(responsePromise, signal) : await responsePromise;
      } finally {
        if (signal?.aborted) {
          void browser.runtime.sendMessage({
            type: KIMI_LOGIN_CANCEL_MESSAGE,
            requestId,
          } satisfies KimiLoginCancelMessage).catch(() => undefined);
        }
      }
      return parseKimiLoginResponse(response);
    }
    return this.openLoginDirectly(timeoutMs, signal, options);
  }

  async openLoginDirectly(timeoutMs = 120_000, signal?: AbortSignal, options?: KimiLoginOptions): Promise<KimiTokens> {
    if (signal) throwIfAborted(signal);
    const tab = await browser.tabs.create({ url: "https://www.kimi.com/", active: true });
    if (!tab.id) throw new AppError("auth-required", "无法打开 Kimi 登录页");
    const deadline = Date.now() + timeoutMs;
    let succeeded = false;
    try {
      while (Date.now() < deadline) {
        if (signal) throwIfAborted(signal);
        let tokens: KimiTokens | undefined;
        try {
          tokens = signal
            ? await withAbort(this.readTokens(tab.id), signal)
            : await this.readTokens(tab.id);
        } catch (error) {
          if (signal?.aborted) throw error;
          if (isMissingTabError(error)) {
            throw new AppError("auth-required", "Kimi 登录页已关闭，请重新点击登录并保持页面打开", {
              cause: error,
              retryable: true,
            });
          }
        }
        if (tokens && (tokens.refreshToken || tokens.accessToken)) {
          if (signal) throwIfAborted(signal);
          await this.storage.saveKimiTokens(tokens);
          succeeded = true;
          return tokens;
        }
        if (signal) await abortableDelay(1_000, signal);
        else await delay(1_000);
      }
      throw new AppError("auth-required", "等待 Kimi 登录超时", { retryable: true });
    } finally {
      await browser.tabs.remove(tab.id).catch(() => undefined);
      if (succeeded && typeof options?.sourceTabId === "number") {
        await browser.tabs.update(options.sourceTabId, { active: true }).catch(() => undefined);
      }
    }
  }

  private async readTokens(tabId: number): Promise<KimiTokens | undefined> {
    const result = await browser.scripting.executeScript({
      target: { tabId },
      func: () => ({
        accessToken: window.localStorage.getItem("access_token") || undefined,
        refreshToken: window.localStorage.getItem("refresh_token") || undefined,
      }),
    });
    const item = result[0]?.result;
    if (item && (item.refreshToken || item.accessToken)) {
      return {
        accessToken: typeof item.accessToken === "string" ? item.accessToken : undefined,
        refreshToken: typeof item.refreshToken === "string" ? item.refreshToken : undefined,
      };
    }
    return undefined;
  }
}

function parseKimiLoginResponse(response: unknown): KimiTokens {
  if (response && typeof response === "object") {
    const record = response as Record<string, unknown>;
    if (record.ok === true && record.tokens && typeof record.tokens === "object") {
      return record.tokens as KimiTokens;
    }
    if (record.ok === false && record.error && typeof record.error === "object") {
      throw deserializeAppError(record.error as SerializedAppError);
    }
  }
  throw new AppError("api-unavailable", "Kimi 后台登录返回了无效结果", { retryable: true });
}

function safeSendResponse(sendResponse: (response?: unknown) => void, payload: KimiLoginResponse): void {
  try {
    sendResponse(payload);
  } catch {
    // The caller page (for example, a tab-specific side panel) may have closed mid-login.
  }
}

function generateKimiLoginRequestId(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `kimi-login-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

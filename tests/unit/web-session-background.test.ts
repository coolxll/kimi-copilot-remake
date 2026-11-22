import { afterEach, describe, expect, it, vi } from "vitest";

const browserMock = vi.hoisted(() => ({
  tabs: {
    query: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
  },
  scripting: {
    executeScript: vi.fn(),
  },
  runtime: {
    onMessage: {
      addListener: vi.fn(),
    },
    onConnect: {
      addListener: vi.fn(),
    },
  },
}));

vi.mock("wxt/browser", () => ({ browser: browserMock }));

import { installWebSessionBackground } from "../../src/integrations/web-session/background";
import {
  WEB_SESSION_LOGIN_CANCEL_MESSAGE,
  WEB_SESSION_LOGIN_MESSAGE,
} from "../../src/integrations/web-session/messages";
import type { SettingsRepository } from "../../src/platform/chrome/storage";

function makeStorage(overrides: Partial<SettingsRepository> = {}): SettingsRepository {
  return {
    getSettings: vi.fn(),
    saveSettings: vi.fn(),
    getOpenAISecret: vi.fn(),
    saveOpenAISecret: vi.fn(),
    clearOpenAISecret: vi.fn(),
    getKimiTokens: vi.fn(async () => null),
    saveKimiTokens: vi.fn(async () => undefined),
    clearKimiTokens: vi.fn(async () => undefined),
    getWebSessionCredential: vi.fn(async () => null),
    saveWebSessionCredential: vi.fn(async () => undefined),
    clearWebSessionCredential: vi.fn(async () => undefined),
    getGeminiDiagnosticReports: vi.fn(async () => []),
    saveGeminiDiagnosticReport: vi.fn(async () => undefined),
    clearGeminiDiagnosticReports: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("installWebSessionBackground login handler", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("captures web-session credentials in background, saves them, closes temporary tab, and focuses sourceTabId", async () => {
    const storage = makeStorage();
    installWebSessionBackground(storage);
    const listener = browserMock.runtime.onMessage.addListener.mock.calls[0]?.[0] as (
      message: unknown,
      sender: unknown,
      sendResponse: (response?: unknown) => void,
    ) => unknown;

    browserMock.tabs.query.mockResolvedValue([]);
    browserMock.tabs.create.mockResolvedValue({ id: 90, url: "https://chatgpt.com/", status: "complete" });
    browserMock.tabs.get.mockResolvedValue({ id: 90, url: "https://chatgpt.com/", status: "complete" });
    browserMock.tabs.remove.mockResolvedValue(undefined);
    browserMock.tabs.update.mockResolvedValue({ id: 18, active: true });
    browserMock.scripting.executeScript.mockResolvedValue([{
      result: {
        status: "ok",
        credential: { providerId: "chatgpt-web", accessToken: "bg-token", capturedAt: 42 },
      },
    }]);

    const response = await new Promise<unknown>((resolve) => {
      const keepAlive = listener({
        type: WEB_SESSION_LOGIN_MESSAGE,
        requestId: "ws-1",
        providerId: "chatgpt-web",
        timeoutMs: 30_000,
        sourceTabId: 18,
      }, {}, resolve);
      expect(keepAlive).toBe(true);
    });

    expect(response).toEqual({ ok: true });
    expect(storage.saveWebSessionCredential).toHaveBeenCalledWith(expect.objectContaining({
      providerId: "chatgpt-web",
      accessToken: "bg-token",
    }));
    expect(browserMock.tabs.remove).toHaveBeenCalledWith(90);
    expect(browserMock.tabs.update).toHaveBeenCalledWith(18, { active: true });
  });

  it("serializes closed-tab errors back to the caller", async () => {
    installWebSessionBackground(makeStorage());
    const listener = browserMock.runtime.onMessage.addListener.mock.calls[0]?.[0] as (
      message: unknown,
      sender: unknown,
      sendResponse: (response?: unknown) => void,
    ) => unknown;

    browserMock.tabs.query.mockResolvedValue([]);
    browserMock.tabs.create.mockResolvedValue({ id: 91, url: "https://gemini.google.com/", status: "loading" });
    browserMock.tabs.get.mockRejectedValueOnce(new Error("No tab with id: 91"));
    browserMock.tabs.remove.mockResolvedValue(undefined);

    const response = await new Promise<unknown>((resolve) => {
      listener({
        type: WEB_SESSION_LOGIN_MESSAGE,
        requestId: "ws-2",
        providerId: "gemini-web",
        timeoutMs: 30_000,
        sourceTabId: 18,
      }, {}, resolve);
    });

    expect(response).toEqual({
      ok: false,
      error: {
        code: "auth-required",
        message: "Gemini Web 登录页已关闭，请重新点击登录并保持页面打开",
        retryable: true,
      },
    });
    expect(browserMock.tabs.update).not.toHaveBeenCalled();
  });

  it("aborts an in-flight web-session login on cancel message and closes the temporary tab", async () => {
    installWebSessionBackground(makeStorage());
    const listener = browserMock.runtime.onMessage.addListener.mock.calls[0]?.[0] as (
      message: unknown,
      sender: unknown,
      sendResponse: (response?: unknown) => void,
    ) => unknown;

    browserMock.tabs.query.mockResolvedValue([]);
    browserMock.tabs.create.mockResolvedValue({ id: 92, url: "https://chat.deepseek.com/", status: "complete" });
    browserMock.tabs.get.mockResolvedValue({ id: 92, url: "https://chat.deepseek.com/", status: "complete" });
    browserMock.tabs.remove.mockResolvedValue(undefined);
    browserMock.scripting.executeScript.mockImplementation(() => new Promise(() => undefined));

    const sendResponse = vi.fn();
    listener({
      type: WEB_SESSION_LOGIN_MESSAGE,
      requestId: "ws-cancel",
      providerId: "deepseek-web",
      timeoutMs: 60_000,
      sourceTabId: 25,
    }, {}, sendResponse);

    await vi.waitFor(() => expect(browserMock.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({
      target: { tabId: 92 },
    })));

    listener({ type: WEB_SESSION_LOGIN_CANCEL_MESSAGE, requestId: "ws-cancel" }, {}, vi.fn());

    await vi.waitFor(() => expect(browserMock.tabs.remove).toHaveBeenCalledWith(92));
    expect(sendResponse).not.toHaveBeenCalled();
    expect(browserMock.tabs.update).not.toHaveBeenCalled();
  });
});

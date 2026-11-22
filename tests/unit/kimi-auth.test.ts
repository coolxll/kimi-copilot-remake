import { afterEach, describe, expect, it, vi } from "vitest";

const browserMock = vi.hoisted(() => ({
  tabs: {
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
  },
  scripting: {
    executeScript: vi.fn(),
  },
  runtime: {
    sendMessage: undefined as ReturnType<typeof vi.fn> | undefined,
    onMessage: {
      addListener: vi.fn(),
    },
  },
}));

vi.mock("wxt/browser", () => ({ browser: browserMock }));

import {
  installKimiAuthBackground,
  KIMI_LOGIN_CANCEL_MESSAGE,
  KIMI_LOGIN_MESSAGE,
  KimiAuthService,
} from "../../src/integrations/kimi/auth";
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

describe("KimiAuthService", () => {
  afterEach(() => {
    vi.clearAllMocks();
    browserMock.runtime.sendMessage = undefined;
  });

  it("captures tokens directly when runtime.sendMessage is unavailable and returns focus to sourceTabId", async () => {
    browserMock.tabs.create.mockResolvedValue({ id: 55 });
    browserMock.tabs.remove.mockResolvedValue(undefined);
    browserMock.tabs.update.mockResolvedValue({ id: 12, active: true });
    browserMock.scripting.executeScript.mockResolvedValue([
      { result: { accessToken: "acc-1", refreshToken: "ref-1" } },
    ]);
    const storage = makeStorage();

    const tokens = await new KimiAuthService(storage).openLoginAndWait(5_000, undefined, { sourceTabId: 12 });

    expect(tokens).toEqual({ accessToken: "acc-1", refreshToken: "ref-1" });
    expect(storage.saveKimiTokens).toHaveBeenCalledWith({ accessToken: "acc-1", refreshToken: "ref-1" });
    expect(browserMock.tabs.remove).toHaveBeenCalledWith(55);
    expect(browserMock.tabs.update).toHaveBeenCalledWith(12, { active: true });
  });

  it("fails fast with auth-required when the Kimi login tab is manually closed", async () => {
    browserMock.tabs.create.mockResolvedValue({ id: 56 });
    browserMock.tabs.remove.mockResolvedValue(undefined);
    browserMock.scripting.executeScript.mockRejectedValueOnce(new Error("No tab with id: 56."));
    const storage = makeStorage();

    await expect(new KimiAuthService(storage).openLoginAndWait(120_000, undefined, { sourceTabId: 12 }))
      .rejects.toMatchObject({
        code: "auth-required",
        retryable: true,
        message: "Kimi 登录页已关闭，请重新点击登录并保持页面打开",
      });
    expect(browserMock.scripting.executeScript).toHaveBeenCalledTimes(1);
    expect(browserMock.tabs.remove).toHaveBeenCalledWith(56);
    expect(browserMock.tabs.update).not.toHaveBeenCalled();
  });

  it("delegates login to background via runtime.sendMessage when available", async () => {
    const sendMessage = vi.fn().mockResolvedValue({
      ok: true,
      tokens: { accessToken: "bg-acc", refreshToken: "bg-ref" },
    });
    browserMock.runtime.sendMessage = sendMessage;

    const tokens = await new KimiAuthService(makeStorage()).openLoginAndWait(30_000, undefined, { sourceTabId: 88 });

    expect(tokens).toEqual({ accessToken: "bg-acc", refreshToken: "bg-ref" });
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: KIMI_LOGIN_MESSAGE,
      timeoutMs: 30_000,
      sourceTabId: 88,
      requestId: expect.any(String),
    }));
    expect(browserMock.tabs.create).not.toHaveBeenCalled();
  });

  it("deserializes AppError responses from background login", async () => {
    browserMock.runtime.sendMessage = vi.fn().mockResolvedValue({
      ok: false,
      error: {
        code: "auth-required",
        message: "Kimi 登录页已关闭，请重新点击登录并保持页面打开",
        retryable: true,
      },
    });

    await expect(new KimiAuthService(makeStorage()).openLoginAndWait(30_000))
      .rejects.toMatchObject({
        name: "AppError",
        code: "auth-required",
        message: "Kimi 登录页已关闭，请重新点击登录并保持页面打开",
        retryable: true,
      });
  });

  it("sends a cancel message to background when the caller aborts mid-login", async () => {
    const sendMessage = vi.fn((message: { type: string; requestId?: string }) => {
      if (message.type === KIMI_LOGIN_MESSAGE) return new Promise(() => undefined);
      return Promise.resolve(undefined);
    });
    browserMock.runtime.sendMessage = sendMessage;

    const controller = new AbortController();
    const pending = new KimiAuthService(makeStorage()).openLoginAndWait(30_000, controller.signal, { sourceTabId: 9 });
    await Promise.resolve();
    const requestId = sendMessage.mock.calls[0]?.[0]?.requestId;
    controller.abort("new login");

    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    expect(sendMessage).toHaveBeenCalledWith({
      type: KIMI_LOGIN_CANCEL_MESSAGE,
      requestId,
    });
  });
});

describe("installKimiAuthBackground", () => {
  afterEach(() => {
    vi.clearAllMocks();
    browserMock.runtime.sendMessage = undefined;
  });

  it("handles background Kimi login, saves tokens, closes tab, focuses sourceTabId, and responds", async () => {
    const storage = makeStorage();
    installKimiAuthBackground(storage);
    const listener = browserMock.runtime.onMessage.addListener.mock.calls[0]?.[0] as (
      message: unknown,
      sender: unknown,
      sendResponse: (response?: unknown) => void,
    ) => unknown;

    browserMock.tabs.create.mockResolvedValue({ id: 70 });
    browserMock.tabs.remove.mockResolvedValue(undefined);
    browserMock.tabs.update.mockResolvedValue({ id: 15, active: true });
    browserMock.scripting.executeScript.mockResolvedValue([
      { result: { accessToken: "a", refreshToken: "r" } },
    ]);

    const response = await new Promise<unknown>((resolve) => {
      const keepAlive = listener({
        type: KIMI_LOGIN_MESSAGE,
        requestId: "req-1",
        timeoutMs: 10_000,
        sourceTabId: 15,
      }, {}, resolve);
      expect(keepAlive).toBe(true);
    });

    expect(response).toEqual({ ok: true, tokens: { accessToken: "a", refreshToken: "r" } });
    expect(storage.saveKimiTokens).toHaveBeenCalledWith({ accessToken: "a", refreshToken: "r" });
    expect(browserMock.tabs.remove).toHaveBeenCalledWith(70);
    expect(browserMock.tabs.update).toHaveBeenCalledWith(15, { active: true });
  });

  it("serializes errors when the background Kimi login tab is closed", async () => {
    installKimiAuthBackground(makeStorage());
    const listener = browserMock.runtime.onMessage.addListener.mock.calls[0]?.[0] as (
      message: unknown,
      sender: unknown,
      sendResponse: (response?: unknown) => void,
    ) => unknown;

    browserMock.tabs.create.mockResolvedValue({ id: 71 });
    browserMock.tabs.remove.mockResolvedValue(undefined);
    browserMock.scripting.executeScript.mockRejectedValueOnce(new Error("Could not find tab with id: 71"));

    const response = await new Promise<unknown>((resolve) => {
      listener({
        type: KIMI_LOGIN_MESSAGE,
        requestId: "req-2",
        timeoutMs: 10_000,
      }, {}, resolve);
    });

    expect(response).toEqual({
      ok: false,
      error: {
        code: "auth-required",
        message: "Kimi 登录页已关闭，请重新点击登录并保持页面打开",
        retryable: true,
      },
    });
  });

  it("aborts an in-flight background Kimi login on cancel message and cleans up the tab", async () => {
    installKimiAuthBackground(makeStorage());
    const listener = browserMock.runtime.onMessage.addListener.mock.calls[0]?.[0] as (
      message: unknown,
      sender: unknown,
      sendResponse: (response?: unknown) => void,
    ) => unknown;

    let resolveCreate!: (tab: { id: number }) => void;
    browserMock.tabs.create.mockReturnValue(new Promise<{ id: number }>((resolve) => {
      resolveCreate = resolve;
    }));
    browserMock.tabs.remove.mockResolvedValue(undefined);
    browserMock.scripting.executeScript.mockImplementation(() => new Promise(() => undefined));

    const sendResponse = vi.fn();
    listener({
      type: KIMI_LOGIN_MESSAGE,
      requestId: "req-cancel",
      timeoutMs: 60_000,
      sourceTabId: 22,
    }, {}, sendResponse);

    resolveCreate({ id: 72 });
    await vi.waitFor(() => expect(browserMock.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({
      target: { tabId: 72 },
    })));

    listener({ type: KIMI_LOGIN_CANCEL_MESSAGE, requestId: "req-cancel" }, {}, vi.fn());

    await vi.waitFor(() => expect(browserMock.tabs.remove).toHaveBeenCalledWith(72));
    expect(sendResponse).not.toHaveBeenCalled();
    expect(browserMock.tabs.update).not.toHaveBeenCalled();
  });
});

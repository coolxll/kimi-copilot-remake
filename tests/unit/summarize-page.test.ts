import { describe, expect, it, vi } from "vitest";
import { AppError } from "../../src/domain/errors";
import { createDefaultSettings, type ExtractedDocument, type PageContext, type SummaryProvider } from "../../src/domain/types";
import { runSummary } from "../../src/application/summarize-page";
import type { AppServices } from "../../src/application/services";
import type { TaskAction } from "../../src/application/task-state";

function makeServices(
  provider: SummaryProvider,
  overrides?: {
    getProvider?: () => Promise<SummaryProvider>;
    extract?: (context: PageContext, signal: AbortSignal) => Promise<ExtractedDocument>;
    getSettings?: () => Promise<ReturnType<typeof createDefaultSettings>>;
  },
): AppServices {
  return {
    storage: {
      getSettings: overrides?.getSettings ?? vi.fn(async () => createDefaultSettings()),
    } as never,
    auth: {} as never,
    webSessions: {} as never,
    extractors: [{
      descriptor: { id: "webpage", label: "普通网页", outputKind: "webpage" },
      canHandle: () => true,
      extract: overrides?.extract ?? vi.fn(async () => ({
        kind: "webpage" as const,
        title: "Test",
        sourceUrl: "https://example.com",
        sourceText: "body",
        warnings: [],
      })),
    }],
    getProvider: overrides?.getProvider ?? vi.fn(async () => provider),
    testOpenAIConnection: vi.fn(async () => ({ ok: true, message: "ok" })),
    testProviderConnection: vi.fn(async () => ({ ok: true, message: "ok" })),
    testKimiUpload: vi.fn(async () => ({ ok: true, fileId: "mock_file", status: "parsed", message: "ok" })),
  };
}

describe("createDefaultSettings", () => {
  it("leaves openAICompatible undefined on fresh install", () => {
    const defaults = createDefaultSettings();
    expect(defaults).toEqual({
      version: 2,
      defaultProvider: "kimi-web",
      promptOverride: undefined,
      openAICompatible: undefined,
    });
  });
});

describe("runSummary abort handling", () => {
  it("returns immediately without dispatching start when already aborted", async () => {
    const controller = new AbortController();
    controller.abort("pre-aborted");
    const actions: TaskAction[] = [];
    const provider: SummaryProvider = {
      id: "kimi-web",
      validateReady: vi.fn(async () => undefined),
      summarize: async function* () { yield { type: "done" }; },
    };
    const services = makeServices(provider);

    const doc = await runSummary(services, "kimi-web", { tabId: 1, url: "https://example.com" }, controller.signal, (a) => actions.push(a));

    expect(doc).toBeUndefined();
    expect(actions).toEqual([]);
    expect(services.getProvider).not.toHaveBeenCalled();
  });

  it("stops dispatching stream events once aborted mid-stream", async () => {
    const controller = new AbortController();
    const actions: TaskAction[] = [];
    const provider: SummaryProvider = {
      id: "openai-compatible",
      validateReady: vi.fn(async () => undefined),
      summarize: async function* () {
        yield { type: "delta", text: "first" };
        controller.abort("switched provider");
        yield { type: "delta", text: "stale" };
        yield { type: "done" };
      },
    };
    const services = makeServices(provider);

    await runSummary(services, "openai-compatible", { tabId: 1, url: "https://example.com" }, controller.signal, (a) => actions.push(a));

    expect(actions).toEqual([
      { type: "start", provider: "openai-compatible" },
      { type: "phase", phase: "extracting" },
      { type: "delta", text: "first" },
    ]);
  });

  it("does not dispatch error or auth-required when an error occurs after abort", async () => {
    const controller = new AbortController();
    const actions: TaskAction[] = [];
    const provider: SummaryProvider = {
      id: "kimi-web",
      validateReady: vi.fn(async () => {
        controller.abort("provider changed");
        throw new AppError("auth-required", "not logged in");
      }),
      summarize: async function* () { yield { type: "done" }; },
    };
    const services = makeServices(provider);

    await runSummary(services, "kimi-web", { tabId: 1, url: "https://example.com" }, controller.signal, (a) => actions.push(a));

    expect(actions).toEqual([
      { type: "start", provider: "kimi-web" },
    ]);
  });
});

import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/platform/chrome/permissions", () => ({
  hasApiHostPermission: vi.fn(async () => true),
  validateApiRoot: (value: string) => new URL(value),
}));

import { OpenAICompatibleProvider } from "../../src/integrations/openai-compatible/provider";

describe("OpenAICompatibleProvider", () => {
  it("maps fragmented Chat Completions SSE deltas", async () => {
    const chunks = [`data: {"choices":[{"delta":{"content":"你`, `好"}}]}\n\n`, "data: [DONE]\n\n"];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const fetchMock = vi.fn(async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OpenAICompatibleProvider({
      config: { apiRoot: "https://example.com/v1", model: "demo", chunkChars: 12_000, maxSourceChars: 200_000 },
      secret: { apiToken: "test-token" },
    });
    const events: Array<{ type: string; text?: string }> = [];
    for await (const event of provider.summarize({ document: { kind: "webpage", title: "A", sourceUrl: "https://a", sourceText: "body", warnings: [] }, prompt: "summarize" }, new AbortController().signal)) events.push(event as typeof events[number]);
    expect(events).toEqual([{ type: "phase", phase: "summarizing", current: 1, total: 1 }, { type: "delta", text: "你好" }, { type: "done" }]);
    expect(fetchMock).toHaveBeenCalledWith("https://example.com/v1/chat/completions", expect.objectContaining({ method: "POST" }));
  });

  it("accepts a non-stream JSON response when the service ignores stream=true", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "普通 JSON 总结" } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OpenAICompatibleProvider({
      config: { apiRoot: "https://example.com/v1", model: "demo", chunkChars: 12_000, maxSourceChars: 200_000 },
      secret: { apiToken: "test-token" },
    });
    const events: Array<{ type: string; text?: string }> = [];
    for await (const event of provider.summarize({ document: { kind: "webpage", title: "A", sourceUrl: "https://a", sourceText: "body", warnings: [] }, prompt: "summarize" }, new AbortController().signal)) events.push(event as typeof events[number]);
    expect(events).toEqual([{ type: "phase", phase: "summarizing", current: 1, total: 1 }, { type: "delta", text: "普通 JSON 总结" }, { type: "done" }]);
  });

  it("terminates map-reduce summarization when intermediate summaries exceed chunkChars / 2", async () => {
    let callCount = 0;
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body));
      if (body.stream) {
        const sse = "data: {\"choices\":[{\"delta\":{\"content\":\"最终归并总结\"}}]}\n\ndata: [DONE]\n\n";
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      // Return a summary longer than chunkChars / 2 (2500 > 4000 / 2)
      return new Response(JSON.stringify({ choices: [{ message: { content: "S".repeat(2_500) } }] }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = new OpenAICompatibleProvider({
      config: { apiRoot: "https://example.com/v1", model: "demo", chunkChars: 4_000, maxSourceChars: 200_000 },
      secret: { apiToken: "test-token" },
    });

    const sourceText = `${"A".repeat(3_500)}\n\n${"B".repeat(3_500)}\n\n${"C".repeat(3_500)}`;
    const events: Array<{ type: string; text?: string }> = [];
    for await (const event of provider.summarize({
      document: { kind: "webpage", title: "Long", sourceUrl: "https://a", sourceText, warnings: [] },
      prompt: "summarize",
    }, new AbortController().signal)) {
      events.push(event as typeof events[number]);
    }

    // 3 map calls + 2 reduction calls (3 -> 2 -> 1) + 1 final stream call = 7 total?
    // Round 1 groups: [0,1], [2] -> 2 calls; Round 2 groups: [0,1] -> 1 call; Final stream -> 1 call => 3 + 2 + 1 + 1 = 7
    expect(callCount).toBe(7);
    expect(events.some((e) => e.type === "delta" && e.text === "最终归并总结")).toBe(true);
    expect(events[events.length - 1]).toEqual({ type: "done" });
  });

  it("immediately rethrows custom abort reasons without retrying", async () => {
    const controller = new AbortController();
    const customReason = new Error("custom-cancel-reason");
    const fetchMock = vi.fn(async () => {
      controller.abort(customReason);
      throw customReason;
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = new OpenAICompatibleProvider({
      config: { apiRoot: "https://example.com/v1", model: "demo", chunkChars: 12_000, maxSourceChars: 200_000 },
      secret: { apiToken: "test-token" },
    });

    const run = async () => {
      for await (const _event of provider.summarize({
        document: { kind: "webpage", title: "A", sourceUrl: "https://a", sourceText: "body", warnings: [] },
        prompt: "summarize",
      }, controller.signal)) {
        // iterate
      }
    };

    await expect(run()).rejects.toBe(customReason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("removes abort listener after retry backoff timer completes", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const addSpy = vi.spyOn(controller.signal, "addEventListener");
      const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
      let calls = 0;

      const fetchMock = vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          return new Response("Rate limited", { status: 429, headers: { "Retry-After": "1" } });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: "重试成功" } }] }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);

      const provider = new OpenAICompatibleProvider({
        config: { apiRoot: "https://example.com/v1", model: "demo", chunkChars: 12_000, maxSourceChars: 200_000 },
        secret: { apiToken: "test-token" },
      });

      const events: Array<{ type: string; text?: string }> = [];
      const runPromise = (async () => {
        for await (const event of provider.summarize({
          document: { kind: "webpage", title: "A", sourceUrl: "https://a", sourceText: "body", warnings: [] },
          prompt: "summarize",
        }, controller.signal)) {
          events.push(event as typeof events[number]);
        }
      })();

      await vi.advanceTimersByTimeAsync(1_000);
      await runPromise;

      expect(calls).toBe(2);
      expect(events.some((e) => e.type === "delta" && e.text === "重试成功")).toBe(true);
      expect(addSpy).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    } finally {
      vi.useRealTimers();
    }
  });
});

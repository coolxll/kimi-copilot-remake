import { afterEach, describe, expect, it, vi } from "vitest";

const browserMock = vi.hoisted(() => ({
  tabs: {
    query: vi.fn(),
  },
  scripting: {
    executeScript: vi.fn(),
  },
}));

vi.mock("wxt/browser", () => ({ browser: browserMock }));

import {
  buildGeminiWebRequest,
  completeGeminiWebRpc,
  extractFromHtml,
  extractGeminiWebContext,
  fetchGeminiPageContext,
  getOrFetchGeminiContext,
  parseGeminiLine,
  parseGeminiProtocolErrorCode,
  readGeminiWebResponse,
  streamGeminiWebRpc,
} from "../../src/integrations/web-session/gemini-rpc";

function buildGeminiLine(text: string): string {
  const candidate: unknown[] = [];
  candidate[0] = "choice-1";
  candidate[1] = [text];
  const payload: unknown[] = [];
  payload[1] = ["conversation-1", "response-1"];
  payload[4] = [candidate];
  return `)]}'${JSON.stringify([["wrb.fr", null, JSON.stringify(payload)]])}\n`;
}

function buildGeminiStream(...texts: string[]): string {
  return texts.map((text) => buildGeminiLine(text)).join("");
}

function streamFrom(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

describe("Gemini Web RPC", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    browserMock.tabs.query.mockReset();
    browserMock.scripting.executeScript.mockReset();
  });

  it("extracts the short-lived request context from Gemini HTML", () => {
    const html = '<html lang="zh-CN"><script>"SNlM0e":"at-token","cfb2h":"bl-token","FdrFJe":"sid-token"</script><div data-index="2"></div></html>';
    expect(extractGeminiWebContext(html)).toEqual({
      atValue: "at-token",
      blValue: "bl-token",
      fSid: "sid-token",
      locale: "zh-CN",
      authUser: "2",
    });
  });

  it("accepts the current thykhd token and account redirect", () => {
    const html = '<html lang="en-US"><script>"thykhd" : "new-at-token", "cfb2h":"bl-token","FdrFJe":"sid-token"</script></html>';
    expect(extractGeminiWebContext(html, "0", "https://gemini.google.com/u/3/app")).toMatchObject({
      atValue: "new-at-token",
      authUser: "3",
      accountPrefix: "/u/3",
    });
  });

  it("prefers the StreamGenerate SNlM0e token when both page token keys exist", () => {
    const html = '<html lang="en-US"><script>"SNlM0e":"stream-at-token", "thykhd":"other-token", "cfb2h":"bl-token", "FdrFJe":"sid-token"</script></html>';
    expect(extractGeminiWebContext(html).atValue).toBe("stream-at-token");
  });

  it("extracts tokens from single quotes, unquoted keys, or tuple arrays", () => {
    const singleQuotes = "<script>'SNlM0e':'sq-token'</script>";
    expect(extractFromHtml("SNlM0e", singleQuotes)).toBe("sq-token");

    const mixedQuotes = '<script>SNlM0e: "mixed-token"</script>';
    expect(extractFromHtml("SNlM0e", mixedQuotes)).toBe("mixed-token");

    const tupleArray = '<script>["SNlM0e", "tuple-token"]</script>';
    expect(extractFromHtml("SNlM0e", tupleArray)).toBe("tuple-token");

    const html = `<html lang="zh-CN"><script>'SNlM0e':'at-1', cfb2h: "bl-1", ["FdrFJe", "sid-1"]</script></html>`;
    expect(extractGeminiWebContext(html)).toEqual({
      atValue: "at-1",
      blValue: "bl-1",
      fSid: "sid-1",
      locale: "zh-CN",
      authUser: "0",
    });
  });

  it("builds the current account-routed StreamGenerate request", () => {
    const request = buildGeminiWebRequest("只回复 PROJECT_OK", {
      atValue: "at-token",
      blValue: "bl-token",
      fSid: "sid-token",
      locale: "zh-CN",
      authUser: "0",
    });
    const body = request.init.body as URLSearchParams;
    const modelHeader = JSON.parse((request.init.headers as Record<string, string>)["x-goog-ext-525001261-jspb"]);
    const requestPayload = JSON.parse(JSON.parse(body.get("f.req") || "[]")[1]);

    expect(request.url).toContain("https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?");
    expect(request.url).toContain("bl=bl-token");
    expect(request.url).toContain("f.sid=sid-token");
    expect(request.url).not.toContain("pageId=none");
    expect(modelHeader[4]).toBe("fbb127bbb056c959");
    expect(modelHeader[8]).toEqual([4, 5, 6, 8]);
    expect(modelHeader[11]).toBe(1);
    expect(modelHeader[14]).toBe(1);
    expect(modelHeader[15]).toBe(1);
    expect(requestPayload).toHaveLength(3);
    expect((requestPayload[0] as unknown[])[0]).toBe("只回复 PROJECT_OK");
    expect((request.init.headers as Record<string, string>)["x-goog-ext-525005358-jspb"]).toBeTruthy();
    expect((request.init.headers as Record<string, string>)["x-goog-ext-73010989-jspb"]).toBe("[0]");
    expect((request.init.headers as Record<string, string>)["x-goog-ext-73010990-jspb"]).toBe("[0,0,0]");
    expect(request.init.credentials).toBe("include");
  });

  it("routes non-zero Gemini accounts through the account prefix and header", () => {
    const request = buildGeminiWebRequest("只回复 PROJECT_OK", {
      atValue: "at-token",
      blValue: "bl-token",
      fSid: "sid-token",
      locale: "en-US",
      authUser: "2",
    });
    expect(request.url).toContain("https://gemini.google.com/u/2/_/BardChatUi");
    expect((request.init.headers as Record<string, string>)["X-Goog-AuthUser"]).toBe("2");
  });

  it("places an uploaded file reference in the file-enabled StreamGenerate envelope", () => {
    const request = buildGeminiWebRequest("请总结附件", {
      atValue: "at-token",
      blValue: "bl-token",
      fSid: "sid-token",
      locale: "zh-CN",
      authUser: "0",
    }, { uploadUrl: "/contrib_service/file-1", name: "notes.txt" });
    const body = request.init.body as URLSearchParams;
    const requestPayload = JSON.parse(JSON.parse(body.get("f.req") || "[]")[1]) as unknown[];
    const message = requestPayload[0] as unknown[];

    expect(requestPayload).toHaveLength(3);
    expect(message[0]).toBe("请总结附件");
    expect(message[3]).toEqual([[ ["/contrib_service/file-1"], "notes.txt" ]]);
  });

  it("parses the prefixed Gemini RPC response line", () => {
    expect(parseGeminiLine(buildGeminiLine("PROJECT_OK"))).toEqual({
      text: "PROJECT_OK",
      thoughts: null,
      conversationId: "conversation-1",
      responseId: "response-1",
      choiceId: "choice-1",
    });
  });

  it("recognizes Gemini protocol error events", () => {
    expect(parseGeminiProtocolErrorCode(`)]}'${JSON.stringify([["e", 5, null, null, 469]])}`)).toBe(469);
  });

  it("refreshes page parameters and reads the streamed answer", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        url: "https://gemini.google.com/app",
        text: async () => '<html lang="en-US">"SNlM0e":"at-token","cfb2h":"bl-token","FdrFJe":"sid-token"</html>',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: streamFrom(buildGeminiStream("PROJECT", "PROJECT_OK")),
      });
    vi.stubGlobal("fetch", fetchMock);

    await expect(completeGeminiWebRpc("只回复 PROJECT_OK", new AbortController().signal)).resolves.toBe("PROJECT_OK");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe("https://gemini.google.com/app");
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ credentials: "include" });
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ credentials: "include", method: "POST" });
  });

  it("preserves the first protocol error without retrying the accepted request", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        url: "https://gemini.google.com/app",
        text: async () => '<html lang="en-US">"thykhd":"at-token-1","cfb2h":"bl-token-1","FdrFJe":"sid-token-1"</html>',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: streamFrom(`)]}'${JSON.stringify([["e", 5, null, null, 469]])}\n`),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        url: "https://gemini.google.com/app",
        text: async () => '<html lang="en-US">"thykhd":"at-token-2","cfb2h":"bl-token-2","FdrFJe":"sid-token-2"</html>',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: streamFrom(buildGeminiStream("PROJECT_OK")),
      });
    vi.stubGlobal("fetch", fetchMock);

    await expect(completeGeminiWebRpc("只回复 PROJECT_OK", new AbortController().signal)).rejects.toMatchObject({
      code: "api-contract",
      message: expect.stringContaining("469"),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps a protocol warning when a usable answer follows it", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        url: "https://gemini.google.com/app",
        text: async () => '<html lang="en-US">"SNlM0e":"at-token","cfb2h":"bl-token","FdrFJe":"sid-token"</html>',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: streamFrom(`)]}'${JSON.stringify([["e", 5, null, null, 6757]])}\n${buildGeminiStream("PROJECT_OK")}`),
      });
    vi.stubGlobal("fetch", fetchMock);

    await expect(streamGeminiWebRpc("只回复 PROJECT_OK", new AbortController().signal, () => undefined)).resolves.toMatchObject({
      conversationId: "conversation-1",
      protocolCodes: [6757],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the requested account when refreshing context", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      url: "https://gemini.google.com/u/2/app",
      text: async () => '<html lang="en-US">"SNlM0e":"at-token","cfb2h":"bl-token","FdrFJe":"sid-token"</html>',
    });
    vi.stubGlobal("fetch", fetchMock);
    const { fetchGeminiWebContext } = await import("../../src/integrations/web-session/gemini-rpc");
    await expect(fetchGeminiWebContext(new AbortController().signal, "2")).resolves.toMatchObject({ authUser: "2" });
    expect(fetchMock.mock.calls[0][0]).toBe("https://gemini.google.com/u/2/app");
  });

  it("uploads a file to Gemini before sending StreamGenerate", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        url: "https://gemini.google.com/app",
        text: async () => '<html lang="en-US">"SNlM0e":"at-token","cfb2h":"bl-token","FdrFJe":"sid-token","qKIAYe":"push-id"</html>',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => "/contrib_service/file-1",
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: streamFrom(buildGeminiStream("PROJECT_OK")),
      });
    vi.stubGlobal("fetch", fetchMock);

    await expect(streamGeminiWebRpc(
      "请总结附件",
      new AbortController().signal,
      () => undefined,
      "0",
      { name: "notes.txt", type: "text/plain", size: 5, data: new TextEncoder().encode("hello").buffer as ArrayBuffer },
    )).resolves.toEqual({ conversationId: "conversation-1" });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://content-push.googleapis.com/upload");
    expect((fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>)["Push-ID"]).toBe("push-id");
    const streamRequest = fetchMock.mock.calls[2]?.[1];
    const streamBody = streamRequest?.body as URLSearchParams;
    const payload = JSON.parse(JSON.parse(streamBody.get("f.req") || "[]")[1]) as unknown[];
    expect((payload[0] as unknown[])[3]).toEqual([[ ["/contrib_service/file-1"], "notes.txt" ]]);
  });

  it("updates streamed text with full snapshots without repeating preamble or earlier content", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        url: "https://gemini.google.com/app",
        text: async () => '<html lang="en-US">"SNlM0e":"at-token","cfb2h":"bl-token","FdrFJe":"sid-token"</html>',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: streamFrom(buildGeminiStream(
          "正在分析视频...",
          "## 视频核心总结\n1. 第一要点",
          "## 视频核心总结\n1. 第一要点\n2. 第二要点",
        )),
      });
    vi.stubGlobal("fetch", fetchMock);

    const updates: string[] = [];
    await streamGeminiWebRpc("请总结视频", new AbortController().signal, (update) => {
      updates.push(update.text);
    });

    expect(updates).toEqual([
      "正在分析视频...",
      "## 视频核心总结\n1. 第一要点",
      "## 视频核心总结\n1. 第一要点\n2. 第二要点",
    ]);
  });

  it("continues parsing Gemini envelopes after non-JSON or metadata-only entries", () => {
    const metadataOnlyPayload: unknown[] = [];
    metadataOnlyPayload[1] = ["conversation-meta", "response-meta"];
    metadataOnlyPayload[4] = [["choice-meta", [""]]];

    const textPayload: unknown[] = [];
    textPayload[4] = [["choice-final", ["FINAL_TEXT"]]];

    const line = `)]}'${JSON.stringify([
      ["di", null, "not-valid-json"],
      ["wrb.fr", null, JSON.stringify(metadataOnlyPayload)],
      ["wrb.fr", null, JSON.stringify(textPayload)],
    ])}`;

    expect(parseGeminiLine(line)).toEqual({
      text: "FINAL_TEXT",
      thoughts: null,
      conversationId: "conversation-meta",
      responseId: "response-meta",
      choiceId: "choice-final",
    });
  });

  it("detects multi-line HTML login pages across stream chunks as auth-required", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode("<!doctype html>\n<html>\n<head><title>Google</title></head>\n"));
        controller.enqueue(encoder.encode("<body>\n<form action=\"https://accounts.google.com/ServiceLogin\">\n"));
        controller.enqueue(encoder.encode("<button>Sign in</button>\n</form>\n</body>\n</html>\n"));
        controller.close();
      },
    });

    await expect(readGeminiWebResponse(new Response(stream, { status: 200 })))
      .rejects.toMatchObject({ code: "auth-required" });
  });

  it("prefers the Gemini tab matching requestedUser and falls back in auto mode on account mismatch", async () => {
    browserMock.tabs.query.mockResolvedValueOnce([
      { id: 10, active: true, url: "https://gemini.google.com/app" },
      { id: 20, active: false, url: "https://gemini.google.com/u/2/app" },
    ]);
    browserMock.scripting.executeScript.mockResolvedValueOnce([
      {
        result: {
          atValue: "at-2",
          blValue: "bl-2",
          fSid: "sid-2",
          locale: "en-US",
          authUser: "2",
          accountPrefix: "/u/2",
        },
      },
    ]);

    await expect(fetchGeminiPageContext("2")).resolves.toMatchObject({ authUser: "2", atValue: "at-2" });
    expect(browserMock.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: 20 } }));

    // Now simulate only an account-0 tab being open when account 3 is requested
    browserMock.tabs.query.mockResolvedValueOnce([
      { id: 10, active: true, url: "https://gemini.google.com/app" },
    ]);
    browserMock.scripting.executeScript.mockResolvedValueOnce([
      {
        result: {
          atValue: "at-0",
          blValue: "bl-0",
          fSid: "sid-0",
          locale: "en-US",
          authUser: "0",
        },
      },
    ]);
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      url: "https://gemini.google.com/u/3/app",
      text: async () => '<html lang="en-US">"SNlM0e":"at-3","cfb2h":"bl-3","FdrFJe":"sid-3"</html>',
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getOrFetchGeminiContext(new AbortController().signal, "3", "auto"))
      .resolves.toMatchObject({ authUser: "3", atValue: "at-3" });
    expect(fetchMock).toHaveBeenCalledWith("https://gemini.google.com/u/3/app", expect.anything());
  });

  it("ignores non-numeric authuser query parameter in injected Gemini page context script", async () => {
    browserMock.tabs.query.mockResolvedValueOnce([
      { id: 11, active: true, url: "https://gemini.google.com/app?authuser=user@example.com" },
    ]);
    browserMock.scripting.executeScript.mockImplementationOnce(async (injection: {
      func?: (...args: unknown[]) => unknown;
      args?: unknown[];
    }) => {
      const originalLocation = globalThis.location;
      const originalWindow = globalThis.window;
      const originalDocument = globalThis.document;
      vi.stubGlobal("location", {
        origin: "https://gemini.google.com",
        pathname: "/app",
        href: "https://gemini.google.com/app?authuser=user@example.com",
      });
      vi.stubGlobal("window", {
        WIZ_global_data: { SNlM0e: "at-tok", cfb2h: "bl-tok", FdrFJe: "sid-tok" },
      });
      vi.stubGlobal("document", {
        documentElement: { lang: "en-US", outerHTML: "<html lang=\"en-US\"></html>" },
      });
      try {
        return [{ result: injection.func?.(...(injection.args ?? [])) }];
      } finally {
        vi.stubGlobal("location", originalLocation);
        vi.stubGlobal("window", originalWindow);
        vi.stubGlobal("document", originalDocument);
      }
    });

    await expect(fetchGeminiPageContext("0")).resolves.toEqual({
      atValue: "at-tok",
      blValue: "bl-tok",
      fSid: "sid-tok",
      locale: "en-US",
      authUser: "0",
    });
  });

  it("rethrows abort errors directly in streamGeminiWebRpc and uploadGeminiWebFile", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        url: "https://gemini.google.com/app",
        text: async () => '<html lang="en-US">"SNlM0e":"at-token","cfb2h":"bl-token","FdrFJe":"sid-token"</html>',
      })
      .mockImplementationOnce(async () => {
        controller.abort(new DOMException("User aborted", "AbortError"));
        throw controller.signal.reason;
      });
    vi.stubGlobal("fetch", fetchMock);

    await expect(streamGeminiWebRpc("test", controller.signal, () => undefined, "0", undefined, { contextSource: "background" }))
      .rejects.toMatchObject({ name: "AbortError" });

    const uploadController = new AbortController();
    const uploadFetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        url: "https://gemini.google.com/app",
        text: async () => '<html lang="en-US">"SNlM0e":"at-token","cfb2h":"bl-token","FdrFJe":"sid-token"</html>',
      })
      .mockImplementationOnce(async () => {
        uploadController.abort(new DOMException("Upload aborted", "AbortError"));
        throw uploadController.signal.reason;
      });
    vi.stubGlobal("fetch", uploadFetchMock);

    await expect(streamGeminiWebRpc(
      "test",
      uploadController.signal,
      () => undefined,
      "0",
      { name: "notes.txt", type: "text/plain", size: 5, data: new TextEncoder().encode("hello").buffer as ArrayBuffer },
      { contextSource: "background" },
    )).rejects.toMatchObject({ name: "AbortError" });
  });
});


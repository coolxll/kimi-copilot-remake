import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDeepSeekPowResponse } from "../../src/integrations/web-session/deepseek-pow";
import { buildDeepSeekCompletionRequest, streamDeepSeekWebRpc, testDeepSeekWebConnection } from "../../src/integrations/web-session/deepseek-rpc";

function streamFrom(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

describe("DeepSeek Web RPC", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("builds a completion request with the web bearer token and PoW header", () => {
    const request = buildDeepSeekCompletionRequest("PROJECT_OK", "session-1", null, { userToken: "token-1", accessToken: "access-token-1" }, "pow-1");
    const body = JSON.parse(String(request.init.body)) as Record<string, unknown>;
    expect(request.url).toBe("https://chat.deepseek.com/api/v0/chat/completion");
    expect((request.init.headers as Record<string, string>).Authorization).toBe("Bearer access-token-1");
    expect((request.init.headers as Record<string, string>)["x-ds-pow-response"]).toBe("pow-1");
    expect(body).toMatchObject({ chat_session_id: "session-1", parent_message_id: null, prompt: "PROJECT_OK", thinking_enabled: false });
  });

  it("includes uploaded file ids in the completion request", () => {
    const request = buildDeepSeekCompletionRequest("请总结附件", "session-1", null, { userToken: "token-1" }, "pow-1", ["file-1"]);
    const body = JSON.parse(String(request.init.body)) as Record<string, unknown>;
    expect(body.ref_file_ids).toEqual(["file-1"]);
  });

  it("probes the account endpoint without creating a chat session", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({
      code: 0,
      data: { biz_data: { token: "access-token-1" } },
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(testDeepSeekWebConnection({ userToken: "user-token-1" }, new AbortController().signal))
      .resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe("https://chat.deepseek.com/api/v0/users/current");
  });

  it("builds the signed PoW response without network access", async () => {
    const value = await buildDeepSeekPowResponse({
      algorithm: "sha256",
      challenge: "challenge",
      difficulty: 0,
      salt: "salt",
      signature: "signature",
      expire_at: 123,
    }, "/api/v0/chat/completion");
    const decoded = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(value), (character) => character.charCodeAt(0)))) as Record<string, unknown>;
    expect(decoded).toMatchObject({ algorithm: "sha256", challenge: "challenge", salt: "salt", answer: 0, target_path: "/api/v0/chat/completion" });
  });

  it("streams response fragments and captures the assistant message id", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "access-token-1" } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: "session-1" } } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { challenge: {
        algorithm: "sha256", challenge: "challenge", difficulty: 0, salt: "salt", signature: "signature", expire_at: 123,
      } } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(streamFrom([
        'data: {"v":{"response":{"message_id":9,"fragments":[{"type":"RESPONSE","content":"# 标题"}]}}}\n\n',
        'data: {"p":"response/fragments/-1/content","o":"APPEND","v":"\\n正文"}\n\n',
        "data: [DONE]\n\n",
      ].join("")), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const updates: string[] = [];

    await expect(streamDeepSeekWebRpc("PROJECT_OK", { userToken: "token-1" }, new AbortController().signal, ({ text }) => updates.push(text)))
      .resolves.toEqual({ sessionId: "session-1", messageId: 9 });
    expect(updates).toEqual(["# 标题", "# 标题\n正文"]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://chat.deepseek.com/api/v0/users/current");
    expect((fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>).Authorization).toBe("Bearer token-1");
    expect((fetchMock.mock.calls[3]?.[1]?.headers as Record<string, string>).Authorization).toBe("Bearer access-token-1");
  });

  it("uploads and waits for a file before sending its reference", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "access-token-1" } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: "session-1" } } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { challenge: {
        algorithm: "sha256", challenge: "challenge", difficulty: 0, salt: "salt", signature: "signature", expire_at: 123,
      } } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { id: "file-1" } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { files: [{ id: "file-1", status: "SUCCESS" }] } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { challenge: {
        algorithm: "sha256", challenge: "challenge", difficulty: 0, salt: "salt", signature: "signature", expire_at: 123,
      } } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response([
        'data: {"v":{"response":{"message_id":9,"fragments":[{"type":"RESPONSE","content":"PROJECT_OK"}]}}}\n\n',
        "data: [DONE]\n\n",
      ].join(""), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(streamDeepSeekWebRpc(
      "请总结附件",
      { userToken: "token-file" },
      new AbortController().signal,
      () => undefined,
      { name: "notes.txt", type: "text/plain", size: 5, data: new TextEncoder().encode("hello").buffer as ArrayBuffer },
    )).resolves.toEqual({ sessionId: "session-1", messageId: 9 });

    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(fetchMock.mock.calls[3]?.[0]).toBe("https://chat.deepseek.com/api/v0/file/upload_file");
    expect(fetchMock.mock.calls[3]?.[1]?.body).toBeInstanceOf(FormData);
    const completionBody = JSON.parse(String(fetchMock.mock.calls[6]?.[1]?.body)) as Record<string, unknown>;
    expect(completionBody.ref_file_ids).toEqual(["file-1"]);
  });

  it("invalidates stale cached access token and retries once on auth-required", async () => {
    const fetchMock = vi.fn()
      // First call populates cache with stale-access-token
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "stale-access-token" } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: "session-0" } } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { challenge: {
        algorithm: "sha256", challenge: "challenge", difficulty: 0, salt: "salt", signature: "signature", expire_at: 123,
      } } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(streamFrom('data: {"v":{"response":{"message_id":1,"fragments":[{"type":"RESPONSE","content":"OK1"}]}}}\n\ndata: [DONE]\n\n'), { status: 200 }))
      // Second call uses cached stale-access-token, fails createChatSession with biz_code 40002
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_code: 40002, biz_data: {} } }), { status: 200 }))
      // Retry refreshes token via /users/current and succeeds
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "fresh-access-token" } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: "session-2" } } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { challenge: {
        algorithm: "sha256", challenge: "challenge", difficulty: 0, salt: "salt", signature: "signature", expire_at: 123,
      } } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(streamFrom('data: {"v":{"response":{"message_id":2,"fragments":[{"type":"RESPONSE","content":"OK2"}]}}}\n\ndata: [DONE]\n\n'), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await streamDeepSeekWebRpc("first", { userToken: "token-retry" }, new AbortController().signal, () => undefined);
    const updates: string[] = [];
    await expect(streamDeepSeekWebRpc("second", { userToken: "token-retry" }, new AbortController().signal, ({ text }) => updates.push(text)))
      .resolves.toEqual({ sessionId: "session-2", messageId: 2 });

    expect(updates).toEqual(["OK2"]);
    expect(fetchMock.mock.calls[5]?.[0]).toBe("https://chat.deepseek.com/api/v0/users/current");
    expect((fetchMock.mock.calls[8]?.[1]?.headers as Record<string, string>).Authorization).toBe("Bearer fresh-access-token");
  });

  it("parses SSE events with omitted o, SET o, and array response/fragments payloads", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "access-token-sse" } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: "session-sse" } } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { challenge: {
        algorithm: "sha256", challenge: "challenge", difficulty: 0, salt: "salt", signature: "signature", expire_at: 123,
      } } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(streamFrom([
        'data: {"p":"response/fragments","o":"APPEND","v":[{"type":"RESPONSE","content":"Hello"}]}\n\n',
        'data: {"v":" world"}\n\n',
        'data: {"p":"response/fragments/-1/content","v":"!"}\n\n',
        'data: {"p":"response/fragments/-1/content","o":"SET","v":"Final answer"}\n\n',
        "data: [DONE]\n\n",
      ].join("")), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const updates: string[] = [];
    await expect(streamDeepSeekWebRpc("test", { userToken: "token-sse" }, new AbortController().signal, ({ text }) => updates.push(text)))
      .resolves.toEqual({ sessionId: "session-sse", messageId: undefined });
    expect(updates).toEqual(["Hello", "Hello world", "Hello world!", "Final answer"]);
  });

  it("aborts PoW solving when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("Cancelled", "AbortError"));
    await expect(buildDeepSeekPowResponse({
      algorithm: "sha256",
      challenge: "challenge",
      difficulty: 16,
      salt: "salt",
      signature: "signature",
    }, "/api/v0/chat/completion", controller.signal)).rejects.toThrow("Cancelled");
  });

  it("rejects non-finite or negative PoW difficulty and invalid JSON responses as api-contract", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("not-json", { status: 200 }))
      .mockResolvedValueOnce(new Response("null", { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "access-token-bad-pow" } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: "session-bad-pow" } } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { challenge: {
        algorithm: "sha256", challenge: "challenge", difficulty: -1, salt: "salt", signature: "signature",
      } } } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(testDeepSeekWebConnection({ userToken: "token-bad-json" }, new AbortController().signal))
      .rejects.toMatchObject({ code: "api-contract" });
    await expect(testDeepSeekWebConnection({ userToken: "token-null-json" }, new AbortController().signal))
      .rejects.toMatchObject({ code: "api-contract" });
    await expect(streamDeepSeekWebRpc("test", { userToken: "token-bad-pow" }, new AbortController().signal, () => undefined))
      .rejects.toMatchObject({ code: "api-contract" });
  });

  it("rethrows abort error during file upload instead of misclassifying as upload-failed", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "access-token-abort" } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: "session-abort" } } } }), { status: 200 }))
      .mockImplementationOnce(async () => {
        controller.abort(new DOMException("User aborted", "AbortError"));
        throw controller.signal.reason;
      });
    vi.stubGlobal("fetch", fetchMock);

    await expect(streamDeepSeekWebRpc(
      "请总结附件",
      { userToken: "token-abort-upload" },
      controller.signal,
      () => undefined,
      { name: "notes.txt", type: "text/plain", size: 5, data: new TextEncoder().encode("hello").buffer as ArrayBuffer },
    )).rejects.toMatchObject({ name: "AbortError" });
  });
});

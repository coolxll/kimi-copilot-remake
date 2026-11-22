import { describe, expect, it } from "vitest";
import { readSseStream, SseParser } from "../../src/integrations/shared/sse";

describe("SseParser", () => {
  it("parses CRLF and LF events across arbitrary chunks", () => {
    const parser = new SseParser();
    const events = [
      ...parser.feed("event: cmpl\r\ndata: {\"text\":\"你"),
      ...parser.feed("好\"}\r\n\r\ndata: [DONE]\n\n"),
    ];
    expect(events).toEqual([
      { event: "cmpl", data: '{"text":"你好"}' },
      { data: "[DONE]" },
    ]);
  });

  it("joins multiple data lines with a newline", () => {
    const parser = new SseParser();
    expect(parser.feed("data: one\ndata: two\n\n")).toEqual([{ data: "one\ntwo" }]);
  });

  it("emits the final event on end() when the stream lacks a trailing newline", () => {
    const parser = new SseParser();
    expect(parser.feed("event: final\ndata: tail-without-newline")).toEqual([]);
    expect(parser.end()).toEqual([{ event: "final", data: "tail-without-newline" }]);
  });

  it("handles CRLF split across chunk boundaries without prematurely flushing", () => {
    const parser = new SseParser();
    expect(parser.feed("data: first\r")).toEqual([]);
    expect(parser.feed("\ndata: second\r\n\r")).toEqual([{ data: "first\nsecond" }]);
    expect(parser.feed("\ndata: third")).toEqual([]);
    expect(parser.end()).toEqual([{ data: "third" }]);
  });
});

describe("readSseStream", () => {
  it("cancels the underlying stream on early break", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: first\n\ndata: second\n\n"));
      },
      cancel() {
        cancelled = true;
      },
    });

    const received: string[] = [];
    for await (const event of readSseStream(stream)) {
      received.push(event.data);
      break;
    }

    expect(received).toEqual(["first"]);
    expect(cancelled).toBe(true);
  });

  it("cancels and rejects promptly when aborted while waiting for stream data", async () => {
    let cancelledReason: unknown;
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {
          // Intentionally never resolves unless cancelled
        });
      },
      cancel(reason) {
        cancelledReason = reason;
      },
    });

    const controller = new AbortController();
    const abortReason = new Error("abort-sse-stream");
    const run = async () => {
      for await (const _event of readSseStream(stream, controller.signal)) {
        // iterate
      }
    };

    const promise = run();
    controller.abort(abortReason);

    await expect(promise).rejects.toBe(abortReason);
    expect(cancelledReason).toBe(abortReason);
  });
});

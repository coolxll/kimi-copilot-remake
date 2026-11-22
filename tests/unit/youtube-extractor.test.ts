import { afterEach, describe, expect, it, vi } from "vitest";

const browserMock = vi.hoisted(() => ({
  scripting: { executeScript: vi.fn() },
}));

vi.mock("wxt/browser", () => ({ browser: browserMock }));

import { YoutubeExtractor } from "../../src/extractors/youtube";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("YoutubeExtractor", () => {
  it("ignores stale ytInitialPlayerResponse from a previous video after SPA navigation", async () => {
    const stalePlayer = {
      videoDetails: { videoId: "oldVideoId", title: "Old Title", shortDescription: "Old Desc" },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [{ languageCode: "en", baseUrl: "https://www.youtube.com/api/timedtext?v=oldVideoId" }],
        },
      },
    };
    const currentPlayer = {
      videoDetails: { videoId: "newVideoId", title: "New Title", shortDescription: "New Desc" },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [{ languageCode: "en", baseUrl: "https://www.youtube.com/api/timedtext?v=newVideoId" }],
        },
      },
    };

    vi.stubGlobal("location", { href: "https://www.youtube.com/watch?v=newVideoId" });
    vi.stubGlobal("window", { ytInitialPlayerResponse: stalePlayer });
    vi.stubGlobal("document", {
      title: "New Title - YouTube",
      querySelector: (selector: string) => {
        if (selector === "ytd-app") return { data: { playerResponse: currentPlayer } };
        return null;
      },
    });
    vi.stubGlobal("performance", { getEntriesByType: () => [] });

    let callIndex = 0;
    browserMock.scripting.executeScript.mockImplementation(async (details: { func: (...args: unknown[]) => Promise<unknown>; args?: unknown[] }) => {
      callIndex += 1;
      if (callIndex === 1) {
        return [{ result: await details.func() }];
      }
      return [{
        result: {
          body: '<transcript><text start="0">Fresh subtitle</text></transcript>',
          status: 200,
          contentType: "text/xml",
        },
      }];
    });

    const doc = await new YoutubeExtractor().extract(
      { tabId: 1, url: "https://www.youtube.com/watch?v=newVideoId" },
      new AbortController().signal,
    );

    expect(doc.title).toBe("New Title");
    expect(doc.sourceText).toContain("New Desc");
    expect(doc.sourceText).not.toContain("Old Desc");
    expect(doc.sourceText).toContain("Fresh subtitle");
    const captionCallArgs = browserMock.scripting.executeScript.mock.calls[1]?.[0]?.args as unknown[];
    expect(String(captionCallArgs?.[0])).toContain("v=newVideoId");
  });

  it("stops before DOM transcript fallback when aborted during caption fetch", async () => {
    const controller = new AbortController();
    let callCount = 0;
    browserMock.scripting.executeScript.mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        return [{
          result: {
            title: "Demo",
            description: "",
            tracks: [{ languageCode: "en", baseUrl: "https://www.youtube.com/api/timedtext?v=abc&exp=xpe" }],
            captionRequestUrls: [],
          },
        }];
      }
      controller.abort();
      return [{ result: { body: "", status: 200, contentType: "text/xml" } }];
    });

    await expect(
      new YoutubeExtractor().extract(
        { tabId: 1, url: "https://www.youtube.com/watch?v=abc" },
        controller.signal,
      ),
    ).rejects.toMatchObject({ code: "cancelled" });
    // Call 1 = snapshot, Call 2 = first caption fetch (aborts); must not invoke DOM fallback.
    expect(callCount).toBe(2);
  });

  it("keeps spoken lines containing a time like 10:30 in the DOM transcript fallback", async () => {
    class MockElement {
      tagName: string;
      className: string;
      id = "";
      children: MockElement[] = [];
      innerText: string;
      textContent: string;
      constructor(tagName: string, className = "", text = "", children: MockElement[] = []) {
        this.tagName = tagName;
        this.className = className;
        this.innerText = text;
        this.textContent = text;
        this.children = children;
      }
      getClientRects() {
        return [{}];
      }
    }

    const row1 = new MockElement("YTD-TRANSCRIPT-SEGMENT-RENDERER", "transcript-segment", "", [
      new MockElement("DIV", "segment-timestamp", "0:05"),
      new MockElement("YT-FORMATTED-STRING", "segment-text", "We start at 10:30 today"),
    ]);
    const row2 = new MockElement("YTD-TRANSCRIPT-SEGMENT-RENDERER", "transcript-segment", "0:12\nSee you at 10:30 sharp");
    const row3 = new MockElement("YTD-TRANSCRIPT-SEGMENT-RENDERER", "transcript-segment", "", [
      new MockElement("DIV", "segment-timestamp", "0:20"),
      new MockElement("YT-FORMATTED-STRING", "segment-text", "0:20"),
    ]);

    vi.stubGlobal("Element", MockElement);
    vi.stubGlobal("document", {
      children: [new MockElement("BODY", "", "", [row1, row2, row3])],
    });

    let callIndex = 0;
    browserMock.scripting.executeScript.mockImplementation(async (details: { func: (...args: unknown[]) => Promise<unknown> }) => {
      callIndex += 1;
      if (callIndex === 1) {
        return [{
          result: {
            title: "Time Demo",
            description: "",
            tracks: [{ languageCode: "en", baseUrl: "https://www.youtube.com/api/timedtext?v=abc&exp=xpe" }],
            captionRequestUrls: [],
          },
        }];
      }
      if (callIndex <= 3) {
        // strip-format and null attempts return empty body for PO-token gated track
        return [{ result: { body: "", status: 200, contentType: "text/xml" } }];
      }
      // Call 4 is fetchYoutubeTranscriptFromPage
      return [{ result: await details.func() }];
    });

    const doc = await new YoutubeExtractor().extract(
      { tabId: 1, url: "https://www.youtube.com/watch?v=abc" },
      new AbortController().signal,
    );

    expect(doc.sourceText).toContain("[5] We start at 10:30 today");
    expect(doc.sourceText).toContain("[12] See you at 10:30 sharp");
    expect(doc.sourceText).not.toContain("[20]");
  });
});

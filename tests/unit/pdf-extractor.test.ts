import { afterEach, describe, expect, it, vi } from "vitest";

const browserMock = vi.hoisted(() => ({
  scripting: { executeScript: vi.fn() },
  runtime: { getURL: vi.fn((path: string) => `chrome-extension://test${path}`) },
}));

const pdfjsMock = vi.hoisted(() => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: vi.fn(),
}));

vi.mock("wxt/browser", () => ({ browser: browserMock }));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => pdfjsMock);

import { PdfExtractor } from "../../src/extractors/pdf";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("PdfExtractor", () => {
  it("transfers PDF bytes as base64, preserves intact uploadFile bytes, and destroys the pdfjs document", async () => {
    const rawBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55]); // "%PDF-1.7"
    vi.stubGlobal("window", { location: { href: "https://example.com/paper.pdf" } });
    vi.stubGlobal("document", { title: "Demo Paper" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(rawBytes, { status: 200 })));

    const destroy = vi.fn(async () => undefined);
    let capturedPdfBytes: Uint8Array | undefined;
    pdfjsMock.getDocument.mockImplementation(({ data }: { data: Uint8Array }) => {
      capturedPdfBytes = data;
      // Simulate pdf.js mutating/transferring the buffer passed to it.
      data.fill(0);
      return {
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({
            getTextContent: async () => ({ items: [{ str: "Hello" }, { str: "PDF" }] }),
          }),
          destroy,
        }),
      };
    });

    browserMock.scripting.executeScript.mockImplementation(async ({ func }: { func: () => Promise<unknown> }) => {
      const result = await func();
      // Verify the returned value survives JSON round-trip (like chrome.scripting.executeScript).
      return [{ result: JSON.parse(JSON.stringify(result)) }];
    });

    const extractor = new PdfExtractor();
    const doc = await extractor.extract(
      { tabId: 1, url: "https://example.com/paper.pdf" },
      new AbortController().signal,
    );

    expect(doc.title).toBe("Demo Paper");
    expect(doc.sourceText).toBe("## 第 1 页\n\nHello PDF");
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(capturedPdfBytes).toBeDefined();
    expect(doc.uploadFile).toBeInstanceOf(File);
    const uploadedBytes = new Uint8Array(await doc.uploadFile!.arrayBuffer());
    expect(Array.from(uploadedBytes)).toEqual(Array.from(rawBytes));
  });

  it("throws extraction-failed when the PDF fetch returns a non-OK HTTP status", async () => {
    vi.stubGlobal("window", { location: { href: "https://example.com/missing.pdf" } });
    vi.stubGlobal("document", { title: "Missing" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Not Found", { status: 404 })));

    browserMock.scripting.executeScript.mockImplementation(async ({ func }: { func: () => Promise<unknown> }) => {
      return [{ result: await func() }];
    });

    const extractor = new PdfExtractor();
    await expect(
      extractor.extract({ tabId: 1, url: "https://example.com/missing.pdf" }, new AbortController().signal),
    ).rejects.toMatchObject({ code: "extraction-failed" });
  });

  it("still destroys the pdfjs document when page extraction fails", async () => {
    const destroy = vi.fn(async () => undefined);
    pdfjsMock.getDocument.mockReturnValue({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => {
          throw new Error("corrupt page");
        },
        destroy,
      }),
    });

    browserMock.scripting.executeScript.mockResolvedValueOnce([
      { result: { title: "Broken", base64: btoa("%PDF-1.7") } },
    ]);

    const extractor = new PdfExtractor();
    await expect(
      extractor.extract({ tabId: 1, url: "https://example.com/broken.pdf" }, new AbortController().signal),
    ).rejects.toThrow("corrupt page");
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});

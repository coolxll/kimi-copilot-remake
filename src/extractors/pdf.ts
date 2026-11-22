import { browser } from "wxt/browser";
import { AppError } from "../domain/errors";
import type { ContentExtractor, ExtractorDescriptor } from "./extractor";
import type { ExtractedDocument, PageContext } from "../domain/types";
import { safeFilename } from "../shared/filename";
import { throwIfAborted } from "../shared/abort";

export class PdfExtractor implements ContentExtractor {
  readonly descriptor: ExtractorDescriptor = {
    id: "pdf",
    label: "PDF",
    outputKind: "pdf",
  };

  canHandle(context: PageContext): boolean {
    return /\.pdf(?:$|[?#])/i.test(context.url) || /arxiv\.org\/pdf\//i.test(context.url);
  }

  async extract(context: PageContext, signal: AbortSignal): Promise<ExtractedDocument> {
    throwIfAborted(signal);
    let value: { title: string; base64?: string; buffer?: ArrayBuffer } | undefined;
    try {
      const result = await browser.scripting.executeScript({
        target: { tabId: context.tabId },
        func: async () => {
          const response = await fetch(window.location.href);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const bytes = new Uint8Array(await response.arrayBuffer());
          const chunkSize = 0x8000;
          let binary = "";
          for (let index = 0; index < bytes.length; index += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
          }
          return { title: document.title, base64: btoa(binary) };
        },
      });
      value = result[0]?.result;
      throwIfAborted(signal);
    } catch (error) {
      if (signal.aborted) throw error;
      throw new AppError("extraction-failed", "无法读取 PDF，请检查扩展的网页或文件网址访问权限", { cause: error });
    }
    const bytes = value?.base64
      ? decodeBase64ToBytes(value.base64)
      : value?.buffer instanceof ArrayBuffer
        ? new Uint8Array(value.buffer)
        : undefined;
    if (!bytes || bytes.byteLength === 0) throw new AppError("extraction-failed", "无法读取 PDF 文件");
    const text = await extractPdfText(bytes, signal);
    const title = value?.title || context.title || "file";
    return {
      kind: "pdf",
      title,
      sourceUrl: context.url,
      sourceText: text,
      uploadFile: new File([bytes], `${safeFilename(title, "file")}.pdf`, { type: "application/pdf" }),
      warnings: text ? [] : ["该 PDF 没有可提取的文本，兼容 API 无法处理扫描图片"],
    };
  }
}

function decodeBase64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function extractPdfText(bytes: Uint8Array, signal: AbortSignal): Promise<string> {
  throwIfAborted(signal);
  const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");
  throwIfAborted(signal);
  pdfjsLib.GlobalWorkerOptions.workerSrc = browser.runtime.getURL("/pdf.worker.mjs");
  const loadingTask = pdfjsLib.getDocument({ data: bytes.slice() });
  const document = await loadingTask.promise;
  try {
    const pages: string[] = [];
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      throwIfAborted(signal);
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      const text = content.items.map((item) => ("str" in item ? item.str : "")).join(" ").replace(/\s+/g, " ").trim();
      if (text) pages.push(`## 第 ${pageNumber} 页\n\n${text}`);
    }
    return pages.join("\n\n");
  } finally {
    const destroyable = document as { destroy?: () => Promise<void> };
    if (typeof destroyable.destroy === "function") {
      await destroyable.destroy();
    } else if (typeof loadingTask.destroy === "function") {
      await loadingTask.destroy();
    }
  }
}

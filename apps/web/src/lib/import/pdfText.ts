/** 用 pdf.js 在瀏覽器內讀出 PDF 文字與座標（PDF 不上傳） */
import type { TextItem } from './types';

// pdf.js 的最小型別（避免整包型別進入主程式）
interface PdfJsLike {
  getDocument(src: { data: Uint8Array; disableFontFace?: boolean; isEvalSupported?: boolean }): { promise: Promise<PdfDoc>; destroy(): Promise<void> };
}
interface PdfDoc {
  numPages: number;
  getPage(n: number): Promise<{
    getViewport(o: { scale: number }): { height: number };
    getTextContent(): Promise<{ items: Array<{ str?: string; transform?: number[]; width?: number }> }>;
  }>;
}

/**
 * 讀出所有文字片段。斜向文字（富邦人壽的「個資文件嚴禁外流」浮水印）會被略過。
 * @returns items；若整份 PDF 幾乎沒有文字，代表是掃描或圖片檔
 */
export async function extractTextItems(pdfjs: PdfJsLike, data: Uint8Array): Promise<TextItem[]> {
  const task = pdfjs.getDocument({ data, disableFontFace: true, isEvalSupported: false });
  const doc = await task.promise;
  const out: TextItem[] = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const vh = page.getViewport({ scale: 1 }).height;
      const tc = await page.getTextContent();
      for (const it of tc.items) {
        if (!it.str || !it.str.trim() || !it.transform) continue;
        const [a, b, c, d, e, f] = it.transform;
        if (Math.abs(b) > 0.01 || Math.abs(c) > 0.01) continue; // 旋轉文字＝浮水印
        const h = Math.hypot(c, d) || Math.abs(d);
        out.push({ page: p, x: e, y: vh - f, w: it.width ?? 0, h, str: it.str });
      }
    }
  } finally {
    await task.destroy();
  }
  return out;
}

let loaded: Promise<PdfJsLike> | null = null;

/** 瀏覽器端：第一次用到時才下載 pdf.js（約 1 MB），不影響其他頁面速度 */
export function loadPdfJs(): Promise<PdfJsLike> {
  loaded ??= (async () => {
    const [lib, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
    lib.GlobalWorkerOptions.workerSrc = worker.default;
    return lib as unknown as PdfJsLike;
  })();
  return loaded;
}

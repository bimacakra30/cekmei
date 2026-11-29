import type { LuminanceSource } from "@zxing/library";

export type DetectedImei = {
  imei: string;
  slotIndex: number;
  slotLabel: string;
  slotHint: string;
  source: "barcode" | "ocr";
};

export type ScanImeiResult = {
  items: DetectedImei[];
  method: "barcode" | "ocr" | "none";
  durationMs: number;
};

type NativeBarcode = {
  rawValue?: string;
  boundingBox?: { y?: number };
};

type NativeBarcodeDetectorCtor = new (opts?: { formats?: string[] }) => {
  detect: (source: ImageBitmapSource) => Promise<NativeBarcode[]>;
};

/**
 * Validates a 15-digit IMEI using the standard Luhn checksum algorithm.
 */
export function isValidImeiLuhn(imei: string): boolean {
  if (!/^\d{15}$/.test(imei)) return false;
  let sum = 0;
  for (let i = 0; i < 15; i++) {
    let digit = imei.charCodeAt(i) - 48;
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/**
 * Extracts standalone 15-digit Luhn-valid IMEIs from raw text/barcode value.
 * Never slices inside longer numbers like 32-digit EIDs.
 */
function extractValidImeisFromString(raw: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();

  const pushIfValid = (candidate: string) => {
    if (candidate.length === 15 && isValidImeiLuhn(candidate) && !seen.has(candidate)) {
      seen.add(candidate);
      found.push(candidate);
    }
  };

  // 1. Contiguous digit tokens of exact length 15
  const tokens = raw.match(/\d+/g) ?? [];
  for (const token of tokens) {
    if (token.length === 15) {
      pushIfValid(token);
    }
  }

  // 2. Line-by-line check for spaced/dashed IMEIs (e.g. "35 750427 329100 5") while skipping EID lines
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (/\bEID\b/i.test(line)) continue;
    // Remove common prefixes like "IMEI 1:", "IMEI2", "IMEI (SIM 1)" before collapsing digits
    const cleaned = line
      .replace(/IMEI\s*[12]\s*[:#-]?/gi, " ")
      .replace(/SIM\s*[12]\s*[:#-]?/gi, " ")
      .replace(/eSIM\s*[:#-]?/gi, " ");
    const groups = cleaned.match(/[\d\s-]{15,24}/g) ?? [];
    for (const g of groups) {
      const digits = g.replace(/\D/g, "");
      if (digits.length === 15) {
        pushIfValid(digits);
      }
    }
  }

  return found;
}

function buildDetectedItems(imeis: string[], source: "barcode" | "ocr"): DetectedImei[] {
  return imeis.map((imei, idx) => {
    if (idx === 0) {
      return {
        imei,
        slotIndex: 1,
        slotLabel: "IMEI 1",
        slotHint: "SIM Fisik",
        source,
      };
    }
    if (idx === 1) {
      return {
        imei,
        slotIndex: 2,
        slotLabel: "IMEI 2",
        slotHint: "eSIM",
        source,
      };
    }
    return {
      imei,
      slotIndex: idx + 1,
      slotLabel: `IMEI ${idx + 1}`,
      slotHint: "Slot Tambahan",
      source,
    };
  });
}

function loadImageToCanvas(file: File, maxDimension = 1800): Promise<HTMLCanvasElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { naturalWidth: w, naturalHeight: h } = img;
      if (!w || !h) {
        reject(new Error("Gambar tidak valid"));
        return;
      }
      if (w > maxDimension || h > maxDimension) {
        const scale = Math.min(maxDimension / w, maxDimension / h);
        w = Math.round(w * scale);
        h = Math.round(h * scale);
      }
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) {
        reject(new Error("Canvas tidak didukung browser"));
        return;
      }
      ctx.drawImage(img, 0, 0, w, h);
      resolve(canvas);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Gagal membaca file gambar"));
    };
    img.src = url;
  });
}

async function scanWithNativeBarcodeDetector(canvas: HTMLCanvasElement): Promise<string[]> {
  const ctor = (window as unknown as { BarcodeDetector?: NativeBarcodeDetectorCtor }).BarcodeDetector;
  if (!ctor) return [];

  try {
    const detector = new ctor({
      formats: ["code_128", "code_39", "itf", "codabar", "ean_13"],
    });
    const barcodes = await detector.detect(canvas);
    if (!barcodes || barcodes.length === 0) return [];

    const sorted = [...barcodes].sort(
      (a, b) => (a.boundingBox?.y ?? 0) - (b.boundingBox?.y ?? 0)
    );

    const results: string[] = [];
    const seen = new Set<string>();
    for (const bc of sorted) {
      if (!bc.rawValue) continue;
      for (const imei of extractValidImeisFromString(bc.rawValue)) {
        if (!seen.has(imei)) {
          seen.add(imei);
          results.push(imei);
        }
      }
    }
    return results;
  } catch {
    return [];
  }
}

async function scanWithZxingStrips(canvas: HTMLCanvasElement): Promise<string[]> {
  try {
    const zxing = await import("@zxing/library");
    const hints = new Map();
    hints.set(zxing.DecodeHintType.TRY_HARDER, true);
    hints.set(zxing.DecodeHintType.POSSIBLE_FORMATS, [
      zxing.BarcodeFormat.CODE_128,
      zxing.BarcodeFormat.CODE_39,
      zxing.BarcodeFormat.ITF,
      zxing.BarcodeFormat.CODABAR,
    ]);

    const reader = new zxing.MultiFormatReader();
    reader.setHints(hints);

    const source = new zxing.HTMLCanvasElementLuminanceSource(canvas, false);
    const width = canvas.width;
    const height = canvas.height;

    const results: string[] = [];
    const seen = new Set<string>();

    const tryDecodeLuminance = (lum: LuminanceSource) => {
      try {
        const bitmap = new zxing.BinaryBitmap(new zxing.HybridBinarizer(lum));
        const decoded = reader.decodeWithState(bitmap);
        const text = decoded?.getText();
        if (text) {
          for (const imei of extractValidImeisFromString(text)) {
            if (!seen.has(imei)) {
              seen.add(imei);
              results.push(imei);
            }
          }
        }
      } catch {
        // Barcode not found in this strip
      }
    };

    // Scan overlapping horizontal bands strictly top-to-bottom so IMEI 1 comes before IMEI 2
    const bandHeight = Math.max(80, Math.round(height * 0.2));
    const step = Math.max(30, Math.round(height * 0.075));

    for (let y = 0; y < height; y += step) {
      const h = Math.min(bandHeight, height - y);
      if (h < 40) break;
      tryDecodeLuminance(source.crop(0, y, width, h));
      if (y + h >= height) break;
    }

    // Fallback: also try full image once if bands missed anything
    if (results.length === 0) {
      tryDecodeLuminance(source);
    }

    reader.reset();
    return results;
  } catch {
    return [];
  }
}

function buildOcrPreprocessedCanvas(srcCanvas: HTMLCanvasElement): HTMLCanvasElement {
  const out = document.createElement("canvas");
  out.width = srcCanvas.width;
  out.height = srcCanvas.height;
  const ctx = out.getContext("2d", { willReadFrequently: true });
  if (!ctx) return srcCanvas;

  ctx.drawImage(srcCanvas, 0, 0);
  const imgData = ctx.getImageData(0, 0, out.width, out.height);
  const data = imgData.data;

  // Measure average brightness to detect dark-mode screenshots
  let lumSum = 0;
  const totalPixels = out.width * out.height;
  for (let i = 0; i < data.length; i += 4) {
    lumSum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }
  const isDarkMode = totalPixels > 0 && lumSum / totalPixels < 128;

  // Convert to high-contrast black-on-white grayscale for sharper OCR
  for (let i = 0; i < data.length; i += 4) {
    let gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    if (isDarkMode) {
      gray = 255 - gray;
    }
    // Stretch contrast gently
    gray = Math.min(255, Math.max(0, (gray - 128) * 1.45 + 128));
    data[i] = gray;
    data[i + 1] = gray;
    data[i + 2] = gray;
  }

  ctx.putImageData(imgData, 0, 0);
  return out;
}

async function scanWithOcr(
  canvas: HTMLCanvasElement,
  onProgress?: (stage: string) => void
): Promise<string[]> {
  onProgress?.("Membaca teks IMEI dari gambar (OCR)...");
  const processed = buildOcrPreprocessedCanvas(canvas);
  const { createWorker } = await import("tesseract.js");
  const worker = await createWorker("eng");
  try {
    const { data } = await worker.recognize(processed);
    return extractValidImeisFromString(data.text ?? "");
  } finally {
    await worker.terminate();
  }
}

/**
 * Multi-stage client-side IMEI extractor for *#06# screenshots and device info photos:
 * 1. Native BarcodeDetector (Chrome/Edge/Android — instant)
 * 2. Pure-JS ZXing multi-band Code-128 decoder (Safari iOS/Firefox/all browsers)
 * 3. Lazy-loaded Tesseract.js OCR fallback (for text-only screenshots without barcodes)
 */
export async function scanImeiFromImage(
  file: File,
  onProgress?: (stage: string) => void
): Promise<ScanImeiResult> {
  const t0 = performance.now();
  onProgress?.("Memproses gambar...");
  const canvas = await loadImageToCanvas(file);

  // Stage 1: Native BarcodeDetector
  onProgress?.("Memindai barcode IMEI...");
  let barcodeImeis = await scanWithNativeBarcodeDetector(canvas);

  // Stage 2: ZXing strip scanner (if native detector unsupported or found < 2 IMEIs)
  if (barcodeImeis.length < 2) {
    const zxingImeis = await scanWithZxingStrips(canvas);
    if (zxingImeis.length > barcodeImeis.length) {
      barcodeImeis = zxingImeis;
    } else if (zxingImeis.length > 0 && barcodeImeis.length === 1) {
      // Merge while preserving order
      const merged = [...barcodeImeis];
      for (const imei of zxingImeis) {
        if (!merged.includes(imei)) merged.push(imei);
      }
      barcodeImeis = merged;
    }
  }

  if (barcodeImeis.length > 0) {
    return {
      items: buildDetectedItems(barcodeImeis, "barcode"),
      method: "barcode",
      durationMs: Math.round(performance.now() - t0),
    };
  }

  // Stage 3: OCR fallback for screenshots without barcodes
  const ocrImeis = await scanWithOcr(canvas, onProgress);
  if (ocrImeis.length > 0) {
    return {
      items: buildDetectedItems(ocrImeis, "ocr"),
      method: "ocr",
      durationMs: Math.round(performance.now() - t0),
    };
  }

  return {
    items: [],
    method: "none",
    durationMs: Math.round(performance.now() - t0),
  };
}

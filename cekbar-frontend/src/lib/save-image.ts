export function isIosDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (ua.includes("Macintosh") && navigator.maxTouchPoints > 1)
  );
}

function dataUrlToBlob(dataUrl: string): Blob {
  const [header, base64] = dataUrl.split(",");
  const mimeMatch = header?.match(/data:([^;]+);/);
  const mime = mimeMatch ? mimeMatch[1] : "image/png";
  const binary = atob(base64 ?? "");
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

export async function srcToBlob(src: string): Promise<Blob> {
  if (src.startsWith("data:")) {
    return dataUrlToBlob(src);
  }
  const res = await fetch(src);
  if (!res.ok) {
    throw new Error("Gagal mengambil gambar");
  }
  return res.blob();
}

export async function saveImageBlob(
  blob: Blob,
  filename: string,
  options?: {
    title?: string;
    text?: string;
    forceShare?: boolean;
    preferShareOnIos?: boolean;
  }
): Promise<"shared" | "downloaded"> {
  const shouldTryShare =
    options?.forceShare === true ||
    (options?.preferShareOnIos !== false && isIosDevice());

  if (shouldTryShare) {
    const file = new File([blob], filename, { type: blob.type || "image/png" });
    if (
      typeof navigator !== "undefined" &&
      typeof navigator.share === "function" &&
      typeof navigator.canShare === "function" &&
      navigator.canShare({ files: [file] })
    ) {
      try {
        await navigator.share({
          files: [file],
          title: options?.title,
          text: options?.text,
        });
        return "shared";
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return "shared";
        }
      }
    }
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return "downloaded";
}

export async function saveImageFromSrc(
  src: string,
  filename: string,
  options?: {
    title?: string;
    text?: string;
    forceShare?: boolean;
    preferShareOnIos?: boolean;
  }
): Promise<"shared" | "downloaded"> {
  try {
    const blob = await srcToBlob(src);
    return await saveImageBlob(blob, filename, options);
  } catch {
    if (src.startsWith("data:")) {
      const link = document.createElement("a");
      link.href = src;
      link.download = filename;
      link.click();
    } else {
      window.open(src, "_blank", "noopener,noreferrer");
    }
    return "downloaded";
  }
}

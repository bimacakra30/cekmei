import { formatDate } from "@/lib/utils";
import { getServiceLabel, isCeirResults, type CeirResultsData, type OrderResult } from "@/lib/ceir-helpers";

export type CertificateOrderInput = {
  orderId: string;
  serviceName: string;
  imeiList: string[];
  status: string;
  createdAt: string;
  results: OrderResult[] | CeirResultsData | null;
};

type ParsedRow = {
  imei: string;
  badgeText: string;
  tone: "emerald" | "red" | "amber" | "slate";
  sublines: string[];
};

const TONE_PALETTE: Record<ParsedRow["tone"], { bg: string; text: string; border: string }> = {
  emerald: { bg: "#ECFDF5", text: "#047857", border: "#A7F3D0" },
  red: { bg: "#FEF2F2", text: "#B91C1C", border: "#FECACA" },
  amber: { bg: "#FFFBEB", text: "#B45309", border: "#FDE68A" },
  slate: { bg: "#F1F5F9", text: "#334155", border: "#CBD5E1" },
};

function toneForStatus(status: string): ParsedRow["tone"] {
  const s = status.toUpperCase();
  if (s === "REGISTERED" || s === "ROAMER" || s.includes("AKTIF") || s.includes("BERHASIL") || s === "SUCCESS") {
    return "emerald";
  }
  if (s === "UNREGISTERED" || s === "NOT_ROAMER" || s === "ERROR" || s.includes("GAGAL") || s.includes("BLOCKED") || s.includes("INVALID")) {
    return "red";
  }
  if (s === "UNKNOWN" || s === "EXPIRED") {
    return "amber";
  }
  return "slate";
}

function parseCertificateRows(order: CertificateOrderInput): { serviceTitle: string; rows: ParsedRow[] } {
  const rows: ParsedRow[] = [];
  let serviceTitle = order.serviceName;

  if (order.results && isCeirResults(order.results)) {
    const ceir = order.results as CeirResultsData;
    const sid = ceir.service_id;
    if (sid) {
      serviceTitle = getServiceLabel(sid);
    }

    const res = ceir.result;
    if (sid === 30 && res && typeof res === "object" && !Array.isArray(res)) {
      const map = res as Record<string, string[]>;
      for (const [status, imeis] of Object.entries(map)) {
        if (!Array.isArray(imeis)) continue;
        for (const imei of imeis) {
          rows.push({
            imei,
            badgeText: status.toUpperCase(),
            tone: toneForStatus(status),
            sublines: [],
          });
        }
      }
    } else if (sid === 38 && Array.isArray(res)) {
      type ValidityItem = { imei: string; status: string; valid_until?: string | null };
      const labelMap: Record<string, string> = {
        ROAMER: "ROAMER AKTIF",
        NOT_ROAMER: "BUKAN ROAMER",
        EXPIRED: "EXPIRED",
      };
      for (const item of res as ValidityItem[]) {
        rows.push({
          imei: item.imei,
          badgeText: labelMap[item.status] ?? item.status,
          tone: toneForStatus(item.status),
          sublines: item.valid_until ? [`Berlaku s/d: ${item.valid_until}`] : [],
        });
      }
    } else if (sid === 39 && Array.isArray(res)) {
      type BeaCukaiItem = { imei: string; status: string; registered_at?: string | null; checked_at?: string | null };
      for (const item of res as BeaCukaiItem[]) {
        const sub: string[] = [];
        if (item.registered_at) sub.push(`Terdaftar: ${item.registered_at}`);
        if (item.checked_at) sub.push(`Dicek: ${item.checked_at}`);
        rows.push({
          imei: item.imei,
          badgeText: item.status.toUpperCase(),
          tone: toneForStatus(item.status),
          sublines: sub,
        });
      }
    } else if (sid === 31 && Array.isArray(res)) {
      type HistoryEntry = { no: number; date: string; action: string; note: string };
      type HistoryItem = { imei: string; history?: HistoryEntry[] };
      for (const item of res as HistoryItem[]) {
        const entries = item.history ?? [];
        const sublines =
          entries.length > 0
            ? entries.slice(0, 6).map((h) => {
                const act = h.action === "----" ? "-" : h.action;
                const note = h.note && h.note !== "----" ? ` · ${h.note}` : "";
                return `${h.no}. ${h.date} · ${act}${note}`;
              })
            : ["Tidak ada riwayat tercatat"];
        if (entries.length > 6) {
          sublines.push(`... (+${entries.length - 6} riwayat lainnya)`);
        }
        rows.push({
          imei: item.imei,
          badgeText: entries.length > 0 ? `${entries.length} RIWAYAT` : "BERSIH",
          tone: entries.length > 0 ? "slate" : "emerald",
          sublines,
        });
      }
    }
  } else if (Array.isArray(order.results)) {
    for (const r of order.results as OrderResult[]) {
      rows.push({
        imei: r.imei ?? "-",
        badgeText: (r.status ?? "SELESAI").toUpperCase(),
        tone: toneForStatus(r.status ?? "SUCCESS"),
        sublines: r.detail ? [r.detail] : [],
      });
    }
  }

  if (rows.length === 0) {
    for (const imei of order.imeiList) {
      rows.push({
        imei,
        badgeText: order.status.toUpperCase(),
        tone: toneForStatus(order.status),
        sublines: [],
      });
    }
  }

  return { serviceTitle, rows };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let cut = text;
  while (cut.length > 4 && ctx.measureText(`${cut}...`).width > maxWidth) {
    cut = cut.slice(0, -1);
  }
  return `${cut}...`;
}

export async function generateImeiCertificateBlob(order: CertificateOrderInput): Promise<Blob> {
  const { serviceTitle, rows } = parseCertificateRows(order);

  const W = 1080;
  const pad = 48;
  const cardX = pad;
  const cardW = W - pad * 2;
  const headerH = 186;
  const metaH = 148;
  const footerH = 92;

  // Calculate dynamic rows height
  const rowHeights = rows.map((r) => 84 + (r.sublines.length > 0 ? r.sublines.length * 30 + 16 : 0));
  const rowsGap = 16;
  const rowsSectionH =
    48 + // section label
    rowHeights.reduce((acc, h) => acc + h, 0) +
    Math.max(0, rows.length - 1) * rowsGap +
    36; // bottom breathing room

  const cardH = headerH + metaH + rowsSectionH + footerH;
  const H = cardH + pad * 2;

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas tidak didukung browser");

  // Outer background
  ctx.fillStyle = "#F1F5F9";
  ctx.fillRect(0, 0, W, H);

  // Soft card shadow
  ctx.save();
  ctx.shadowColor = "rgba(15, 23, 42, 0.10)";
  ctx.shadowBlur = 36;
  ctx.shadowOffsetY = 14;
  drawRoundedRect(ctx, cardX, pad, cardW, cardH, 28);
  ctx.fillStyle = "#FFFFFF";
  ctx.fill();
  ctx.restore();

  // Clip inside main card
  ctx.save();
  drawRoundedRect(ctx, cardX, pad, cardW, cardH, 28);
  ctx.clip();

  // Subtle diagonal watermark across card body
  ctx.save();
  ctx.translate(W / 2, H / 2);
  ctx.rotate((-24 * Math.PI) / 180);
  ctx.font = "700 30px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillStyle = "rgba(37, 99, 235, 0.045)";
  ctx.textAlign = "center";
  for (let wy = -H; wy <= H; wy += 130) {
    for (let wx = -W; wx <= W; wx += 290) {
      ctx.fillText("cekbar.com", wx, wy);
    }
  }
  ctx.restore();

  // Header gradient
  const grad = ctx.createLinearGradient(cardX, pad, cardX + cardW, pad + headerH);
  grad.addColorStop(0, "#1D4ED8");
  grad.addColorStop(0.55, "#2563EB");
  grad.addColorStop(1, "#4338CA");
  ctx.fillStyle = grad;
  ctx.fillRect(cardX, pad, cardW, headerH);

  // Decorative subtle circles in header
  ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
  ctx.beginPath();
  ctx.arc(cardX + cardW - 60, pad + 30, 120, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cardX + cardW - 190, pad + headerH + 20, 90, 0, Math.PI * 2);
  ctx.fill();

  // Cekbar vector logo mark
  const logoX = cardX + 44;
  const logoY = pad + 44;
  drawRoundedRect(ctx, logoX, logoY, 54, 54, 14);
  ctx.fillStyle = "rgba(255, 255, 255, 0.18)";
  ctx.fill();
  ctx.strokeStyle = "#FFFFFF";
  ctx.lineWidth = 4.5;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(logoX + 15, logoY + 28);
  ctx.lineTo(logoX + 24, logoY + 37);
  ctx.lineTo(logoX + 40, logoY + 19);
  ctx.stroke();

  // Brand name
  ctx.fillStyle = "#FFFFFF";
  ctx.font = "800 32px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText("Cekbar", logoX + 70, logoY + 2);

  ctx.fillStyle = "rgba(219, 234, 254, 0.92)";
  ctx.font = "600 15px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillText("PLATFORM VERIFIKASI IMEI CEIR", logoX + 70, logoY + 39);

  // Header badge (right)
  const pillText = "BUKTI HASIL CEK IMEI";
  ctx.font = "700 15px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  const pillW = ctx.measureText(pillText).width + 32;
  const pillX = cardX + cardW - 44 - pillW;
  const pillY = logoY + 9;
  drawRoundedRect(ctx, pillX, pillY, pillW, 36, 18);
  ctx.fillStyle = "rgba(255, 255, 255, 0.18)";
  ctx.fill();
  ctx.fillStyle = "#FFFFFF";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(pillText, pillX + pillW / 2, pillY + 18);

  // Service title inside header
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillStyle = "#FFFFFF";
  ctx.font = "700 24px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillText(truncateText(ctx, serviceTitle, cardW - 88), logoX, pad + 124);

  // Meta grid section
  const metaY = pad + headerH;
  ctx.fillStyle = "#F8FAFC";
  ctx.fillRect(cardX, metaY, cardW, metaH);
  ctx.strokeStyle = "#E2E8F0";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(cardX, metaY + metaH);
  ctx.lineTo(cardX + cardW, metaY + metaH);
  ctx.stroke();

  const col1X = cardX + 44;
  const col2X = cardX + cardW / 2 + 16;

  const drawMetaField = (x: number, y: number, label: string, val: string, mono = false) => {
    ctx.fillStyle = "#64748B";
    ctx.font = "700 13px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
    ctx.fillText(label, x, y);
    ctx.fillStyle = "#0F172A";
    ctx.font = mono
      ? "700 18px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
      : "700 18px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
    ctx.fillText(truncateText(ctx, val, cardW / 2 - 70), x, y + 22);
  };

  drawMetaField(col1X, metaY + 24, "ORDER ID", order.orderId, true);
  drawMetaField(col2X, metaY + 24, "WAKTU PENGECEKAN", formatDate(order.createdAt));
  drawMetaField(col1X, metaY + 86, "LAYANAN", order.serviceName);
  drawMetaField(col2X, metaY + 86, "TOTAL PERANGKAT", `${rows.length} IMEI`);

  // Results section
  let curY = metaY + metaH + 28;
  ctx.fillStyle = "#64748B";
  ctx.font = "700 14px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillText("HASIL VERIFIKASI IMEI", col1X, curY);
  curY += 32;

  const rowX = cardX + 44;
  const rowW = cardW - 88;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rh = rowHeights[i];
    const palette = TONE_PALETTE[r.tone];

    drawRoundedRect(ctx, rowX, curY, rowW, rh, 16);
    ctx.fillStyle = "#FFFFFF";
    ctx.fill();
    ctx.strokeStyle = "#E2E8F0";
    ctx.lineWidth = 2;
    ctx.stroke();

    // Left accent strip
    drawRoundedRect(ctx, rowX + 1, curY + 14, 6, rh - 28, 3);
    ctx.fillStyle = palette.text;
    ctx.fill();

    // IMEI number
    ctx.fillStyle = "#64748B";
    ctx.font = "600 12px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(`IMEI #${i + 1}`, rowX + 26, curY + 16);

    ctx.fillStyle = "#0F172A";
    ctx.font = "700 26px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
    ctx.fillText(r.imei, rowX + 26, curY + 36);

    // Status pill
    ctx.font = "800 16px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
    const badgeW = ctx.measureText(r.badgeText).width + 34;
    const badgeH = 38;
    const badgeX = rowX + rowW - 22 - badgeW;
    const badgeY = curY + 23;
    drawRoundedRect(ctx, badgeX, badgeY, badgeW, badgeH, 19);
    ctx.fillStyle = palette.bg;
    ctx.fill();
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = palette.text;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(r.badgeText, badgeX + badgeW / 2, badgeY + badgeH / 2);

    // Optional sublines
    if (r.sublines.length > 0) {
      ctx.strokeStyle = "#F1F5F9";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(rowX + 24, curY + 78);
      ctx.lineTo(rowX + rowW - 24, curY + 78);
      ctx.stroke();

      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillStyle = "#475569";
      ctx.font = "500 16px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
      r.sublines.forEach((line, idx) => {
        ctx.fillText(truncateText(ctx, line, rowW - 52), rowX + 26, curY + 90 + idx * 30);
      });
    }

    curY += rh + rowsGap;
  }

  // Footer
  const footerY = pad + cardH - footerH;
  ctx.fillStyle = "#F8FAFC";
  ctx.fillRect(cardX, footerY, cardW, footerH);
  ctx.strokeStyle = "#E2E8F0";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(cardX, footerY);
  ctx.lineTo(cardX + cardW, footerY);
  ctx.stroke();

  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#047857";
  ctx.font = "700 16px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillText("✓  Terverifikasi melalui cekbar.com", col1X, footerY + footerH / 2 - 10);

  ctx.fillStyle = "#64748B";
  ctx.font = "500 13px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillText("Simpan atau bagikan kartu ini sebagai bukti pengecekan IMEI resmi.", col1X, footerY + footerH / 2 + 14);

  ctx.textAlign = "right";
  ctx.fillStyle = "#1D4ED8";
  ctx.font = "700 17px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillText("https://cekbar.com", cardX + cardW - 44, footerY + footerH / 2);

  ctx.restore();

  // Outer card crisp border
  drawRoundedRect(ctx, cardX, pad, cardW, cardH, 28);
  ctx.strokeStyle = "#E2E8F0";
  ctx.lineWidth = 2;
  ctx.stroke();

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Gagal membuat gambar bukti cek IMEI"));
      },
      "image/png",
      1
    );
  });
}

export async function downloadImeiCertificatePng(order: CertificateOrderInput): Promise<void> {
  const blob = await generateImeiCertificateBlob(order);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `Cekbar-Bukti-${order.orderId}.png`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function shareImeiCertificatePng(
  order: CertificateOrderInput
): Promise<"shared" | "downloaded"> {
  const blob = await generateImeiCertificateBlob(order);
  const filename = `Cekbar-Bukti-${order.orderId}.png`;
  const file = new File([blob], filename, { type: "image/png" });

  if (
    typeof navigator !== "undefined" &&
    typeof navigator.share === "function" &&
    typeof navigator.canShare === "function" &&
    navigator.canShare({ files: [file] })
  ) {
    try {
      await navigator.share({
        title: `Bukti Cek IMEI — ${order.serviceName}`,
        text: `Hasil pengecekan IMEI via cekbar.com (${order.orderId})`,
        files: [file],
      });
      return "shared";
    } catch (err) {
      // User cancelled share sheet — don't force download
      if (err instanceof DOMException && err.name === "AbortError") {
        return "shared";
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

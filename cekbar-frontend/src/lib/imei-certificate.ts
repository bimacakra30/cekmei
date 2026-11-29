import { formatDate } from "@/lib/utils";
import { getServiceLabel, isCeirResults, type CeirResultsData, type OrderResult } from "@/lib/ceir-helpers";
import { saveImageBlob } from "@/lib/save-image";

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

function drawWrappedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  lineHeight: number,
  maxLines = 3
): number {
  const words = text.split(/\s+/);
  let line = "";
  let linesDrawn = 0;

  for (let i = 0; i < words.length; i++) {
    const testLine = line ? `${line} ${words[i]}` : words[i];
    if (ctx.measureText(testLine).width > maxWidth && line) {
      linesDrawn += 1;
      if (linesDrawn >= maxLines) {
        ctx.fillText(truncateText(ctx, `${line} ${words.slice(i).join(" ")}`, maxWidth), x, y + (linesDrawn - 1) * lineHeight);
        return linesDrawn;
      }
      ctx.fillText(line, x, y + (linesDrawn - 1) * lineHeight);
      line = words[i];
    } else {
      line = testLine;
    }
  }

  if (line) {
    linesDrawn += 1;
    ctx.fillText(line, x, y + (linesDrawn - 1) * lineHeight);
  }
  return linesDrawn;
}

function getStatusNote(rows: ParsedRow[]): string {
  const uniqueBadges = Array.from(new Set(rows.map((r) => r.badgeText.toUpperCase())));
  if (uniqueBadges.length === 1) {
    const badge = uniqueBadges[0];
    if (badge === "REGISTERED") {
      return "IMEI terdaftar resmi di database CEIR dan siap digunakan pada jaringan operator seluler Indonesia.";
    }
    if (badge === "UNKNOWN") {
      return "IMEI belum tercatat dalam database CEIR Indonesia pada saat pengecekan dilakukan.";
    }
    if (badge === "UNREGISTERED") {
      return "IMEI berstatus tidak terdaftar (Unregistered) pada sistem CEIR Indonesia.";
    }
    if (badge === "ROAMER AKTIF" || badge === "ROAMER") {
      return "IMEI memiliki status Roamer aktif. Perhatikan tanggal masa berlaku yang tertera pada detail di atas.";
    }
    if (badge === "EXPIRED") {
      return "Masa berlaku status Roamer untuk IMEI ini telah berakhir pada saat pengecekan dilakukan.";
    }
  }
  return "Dokumen ini dihasilkan otomatis oleh sistem cekbar.com sesuai data hasil verifikasi pada waktu pengecekan di atas.";
}

export async function generateImeiCertificateBlob(order: CertificateOrderInput): Promise<Blob> {
  const { serviceTitle, rows } = parseCertificateRows(order);

  // Portrait mobile-first canvas (3:4 minimum aspect ratio, expands dynamically for multi-IMEI)
  const W = 900;
  const pad = 32;
  const cardX = pad;
  const cardW = W - pad * 2;
  const innerPad = 40;
  const contentX = cardX + innerPad;
  const contentW = cardW - innerPad * 2;

  const headerH = 268;
  const metaH = 264;
  const infoBoxH = 122;
  const footerH = 132;

  // Dynamic per-IMEI row height (generous portrait typography)
  const rowHeights = rows.map((r) => 136 + (r.sublines.length > 0 ? r.sublines.length * 34 + 26 : 0));
  const rowsGap = 18;
  const rowsSectionH =
    32 + // top padding
    38 + // section label
    rowHeights.reduce((acc, h) => acc + h, 0) +
    Math.max(0, rows.length - 1) * rowsGap +
    32; // gap before info box

  const naturalCardH = headerH + metaH + rowsSectionH + infoBoxH + 32 + footerH;
  const minCardH = 1140; // ~3:4 portrait minimum so 1-IMEI cards fill phone screens cleanly
  const cardH = Math.max(naturalCardH, minCardH);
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
  ctx.shadowColor = "rgba(15, 23, 42, 0.12)";
  ctx.shadowBlur = 32;
  ctx.shadowOffsetY = 12;
  drawRoundedRect(ctx, cardX, pad, cardW, cardH, 32);
  ctx.fillStyle = "#FFFFFF";
  ctx.fill();
  ctx.restore();

  // Clip inside main card
  ctx.save();
  drawRoundedRect(ctx, cardX, pad, cardW, cardH, 32);
  ctx.clip();

  // Subtle diagonal watermark across card body
  ctx.save();
  ctx.translate(W / 2, H / 2);
  ctx.rotate((-24 * Math.PI) / 180);
  ctx.font = "700 32px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillStyle = "rgba(37, 99, 235, 0.045)";
  ctx.textAlign = "center";
  for (let wy = -H; wy <= H; wy += 140) {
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
  ctx.arc(cardX + cardW - 50, pad + 40, 140, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cardX + cardW - 180, pad + headerH + 20, 105, 0, Math.PI * 2);
  ctx.fill();

  // Cekbar vector logo mark
  const logoX = contentX;
  const logoY = pad + 42;
  drawRoundedRect(ctx, logoX, logoY, 64, 64, 16);
  ctx.fillStyle = "rgba(255, 255, 255, 0.18)";
  ctx.fill();
  ctx.strokeStyle = "#FFFFFF";
  ctx.lineWidth = 5;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(logoX + 18, logoY + 33);
  ctx.lineTo(logoX + 28, logoY + 44);
  ctx.lineTo(logoX + 47, logoY + 22);
  ctx.stroke();

  // Brand name
  ctx.fillStyle = "#FFFFFF";
  ctx.font = "800 38px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText("Cekbar", logoX + 82, logoY + 2);

  ctx.fillStyle = "rgba(219, 234, 254, 0.92)";
  ctx.font = "600 16px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillText("PLATFORM VERIFIKASI IMEI CEIR", logoX + 82, logoY + 46);

  // Header badge (stacked cleanly for portrait)
  const pillText = "BUKTI HASIL CEK IMEI";
  ctx.font = "700 16px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  const pillW = ctx.measureText(pillText).width + 36;
  const pillX = contentX;
  const pillY = pad + 136;
  drawRoundedRect(ctx, pillX, pillY, pillW, 38, 19);
  ctx.fillStyle = "rgba(255, 255, 255, 0.18)";
  ctx.fill();
  ctx.fillStyle = "#FFFFFF";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(pillText, pillX + pillW / 2, pillY + 19);

  // Service title inside header
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillStyle = "#FFFFFF";
  ctx.font = "800 32px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillText(truncateText(ctx, serviceTitle, contentW), contentX, pad + 194);

  // Meta section (portrait stacked rows — zero truncation on long Order ID)
  const metaY = pad + headerH;
  ctx.fillStyle = "#F8FAFC";
  ctx.fillRect(cardX, metaY, cardW, metaH);
  ctx.strokeStyle = "#E2E8F0";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(cardX, metaY + metaH);
  ctx.lineTo(cardX + cardW, metaY + metaH);
  ctx.stroke();

  const drawMetaField = (
    x: number,
    y: number,
    maxW: number,
    label: string,
    val: string,
    mono = false
  ) => {
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillStyle = "#64748B";
    ctx.font = "700 15px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
    ctx.fillText(label, x, y);
    ctx.fillStyle = "#0F172A";
    ctx.font = mono
      ? "700 23px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
      : "700 22px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
    ctx.fillText(truncateText(ctx, val, maxW), x, y + 25);
  };

  // Row 1: Full-width ORDER ID
  drawMetaField(contentX, metaY + 28, contentW, "ORDER ID", order.orderId, true);

  // Subtle divider inside meta
  ctx.strokeStyle = "#E2E8F0";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(contentX, metaY + 96);
  ctx.lineTo(contentX + contentW, metaY + 96);
  ctx.stroke();

  // Row 2: 2 columns — WAKTU PENGECEKAN & TOTAL PERANGKAT
  const col2X = contentX + Math.round(contentW * 0.58);
  drawMetaField(contentX, metaY + 112, Math.round(contentW * 0.54), "WAKTU PENGECEKAN", formatDate(order.createdAt));
  drawMetaField(col2X, metaY + 112, Math.round(contentW * 0.42), "TOTAL PERANGKAT", `${rows.length} IMEI`);

  // Row 3: Full-width LAYANAN
  drawMetaField(contentX, metaY + 190, contentW, "LAYANAN", order.serviceName);

  // Results section
  let curY = metaY + metaH + 32;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillStyle = "#64748B";
  ctx.font = "700 16px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillText("HASIL VERIFIKASI IMEI", contentX, curY);
  curY += 38;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rh = rowHeights[i];
    const palette = TONE_PALETTE[r.tone];

    drawRoundedRect(ctx, contentX, curY, contentW, rh, 20);
    ctx.fillStyle = "#FFFFFF";
    ctx.fill();
    ctx.strokeStyle = "#E2E8F0";
    ctx.lineWidth = 2;
    ctx.stroke();

    // Left accent strip
    drawRoundedRect(ctx, contentX + 1, curY + 18, 8, rh - 36, 4);
    ctx.fillStyle = palette.text;
    ctx.fill();

    // Top line: IMEI #n (left) + Status Pill (right)
    ctx.fillStyle = "#64748B";
    ctx.font = "700 16px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(`IMEI #${i + 1}`, contentX + 28, curY + 40);

    ctx.font = "800 19px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
    const badgeW = ctx.measureText(r.badgeText).width + 40;
    const badgeH = 42;
    const badgeX = contentX + contentW - 24 - badgeW;
    const badgeY = curY + 19;
    drawRoundedRect(ctx, badgeX, badgeY, badgeW, badgeH, 21);
    ctx.fillStyle = palette.bg;
    ctx.fill();
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = palette.text;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(r.badgeText, badgeX + badgeW / 2, badgeY + badgeH / 2);

    // Prominent 15-digit IMEI number
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillStyle = "#0F172A";
    ctx.font = "700 38px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
    ctx.fillText(truncateText(ctx, r.imei, contentW - 56), contentX + 28, curY + 74);

    // Optional sublines
    if (r.sublines.length > 0) {
      ctx.strokeStyle = "#F1F5F9";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(contentX + 28, curY + 130);
      ctx.lineTo(contentX + contentW - 24, curY + 130);
      ctx.stroke();

      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillStyle = "#475569";
      ctx.font = "500 19px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
      r.sublines.forEach((line, idx) => {
        ctx.fillText(truncateText(ctx, line, contentW - 56), contentX + 28, curY + 144 + idx * 34);
      });
    }

    curY += rh + rowsGap;
  }

  // Footer & Verification Note Box pinned near the bottom for balanced portrait framing
  const footerY = pad + cardH - footerH;
  const infoBoxY = footerY - infoBoxH - 32;

  drawRoundedRect(ctx, contentX, infoBoxY, contentW, infoBoxH, 18);
  ctx.fillStyle = "#F8FAFC";
  ctx.fill();
  ctx.strokeStyle = "#E2E8F0";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillStyle = "#475569";
  ctx.font = "700 14px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillText("CATATAN VERIFIKASI", contentX + 24, infoBoxY + 20);

  ctx.fillStyle = "#334155";
  ctx.font = "500 18px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  drawWrappedText(ctx, getStatusNote(rows), contentX + 24, infoBoxY + 46, contentW - 48, 26, 2);

  // Footer
  ctx.fillStyle = "#F8FAFC";
  ctx.fillRect(cardX, footerY, cardW, footerH);
  ctx.strokeStyle = "#E2E8F0";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(cardX, footerY);
  ctx.lineTo(cardX + cardW, footerY);
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#047857";
  ctx.font = "700 20px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillText("✓  Terverifikasi melalui cekbar.com", cardX + cardW / 2, footerY + 34);

  ctx.fillStyle = "#64748B";
  ctx.font = "500 15px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillText("Simpan atau bagikan kartu ini sebagai bukti pengecekan IMEI resmi.", cardX + cardW / 2, footerY + 66);

  ctx.fillStyle = "#1D4ED8";
  ctx.font = "700 19px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  ctx.fillText("https://cekbar.com", cardX + cardW / 2, footerY + 100);

  ctx.restore();

  // Outer card crisp border
  drawRoundedRect(ctx, cardX, pad, cardW, cardH, 32);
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
  await saveImageBlob(blob, `Cekbar-Bukti-${order.orderId}.png`, {
    title: `Bukti Cek IMEI — ${order.serviceName}`,
    text: `Hasil pengecekan IMEI via cekbar.com (${order.orderId})`,
    preferShareOnIos: true,
  });
}

export async function shareImeiCertificatePng(
  order: CertificateOrderInput
): Promise<"shared" | "downloaded"> {
  const blob = await generateImeiCertificateBlob(order);
  return saveImageBlob(blob, `Cekbar-Bukti-${order.orderId}.png`, {
    title: `Bukti Cek IMEI — ${order.serviceName}`,
    text: `Hasil pengecekan IMEI via cekbar.com (${order.orderId})`,
    forceShare: true,
  });
}

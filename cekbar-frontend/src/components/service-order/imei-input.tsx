import { useCallback, useRef, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  Clipboard,
  Check,
  ScanLine,
  Loader2,
  X,
  Upload,
  Smartphone,
  Cpu,
  AlertTriangle,
  CheckCircle2,
  ShieldCheck,
  ZoomIn,
  ZoomOut,
  RotateCcw,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { scanImeiFromImage, type DetectedImei } from "@/lib/imei-scanner";

type ImeiInputProps = {
  value: string;
  onChange: (value: string) => void;
  label: string;
  disabled?: boolean;
  allowSerialNumber?: boolean;
};

export function ImeiInput({ value, onChange, disabled, allowSerialNumber = false }: ImeiInputProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewContainerRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  }>({ active: false, moved: false, startX: 0, startY: 0, scrollLeft: 0, scrollTop: 0 });
  const [focused, setFocused] = useState(false);

  // Scanner modal state
  const [scanOpen, setScanOpen] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [zoomScale, setZoomScale] = useState(1);
  const [isDragging, setIsDragging] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanStage, setScanStage] = useState("Memproses gambar...");
  const [scanError, setScanError] = useState<string | null>(null);
  const [detectedItems, setDetectedItems] = useState<DetectedImei[]>([]);
  const [selectedImeis, setSelectedImeis] = useState<string[]>([]);

  const MAX_LINES = 10;

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const filtered = allowSerialNumber
        ? e.target.value.replace(/[^A-Za-z0-9\n]/g, "").toUpperCase()
        : e.target.value.replace(/[^\d\n]/g, "");
      const limited = filtered.split("\n").slice(0, MAX_LINES).join("\n");
      onChange(limited);
    },
    [onChange, allowSerialNumber]
  );

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
      textareaRef.current.style.height = Math.max(100, textareaRef.current.scrollHeight) + "px";
    }
  }, [value]);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const closeScanModal = useCallback(() => {
    setZoomScale(1);
    setIsDragging(false);
    setScanOpen(false);
    setScanning(false);
    setScanError(null);
    setDetectedItems([]);
    setSelectedImeis([]);
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }, [previewUrl]);

  useEffect(() => {
    if (!scanOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !scanning) {
        closeScanModal();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener("keydown", onKey);
    };
  }, [scanOpen, scanning, closeScanModal]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith("image/")) {
      setScanError("File harus berupa gambar (PNG, JPG, WebP).");
      setScanOpen(true);
      return;
    }

    if (previewUrl) URL.revokeObjectURL(previewUrl);
    const nextUrl = URL.createObjectURL(file);
    setPreviewUrl(nextUrl);
    setZoomScale(1);
    setScanOpen(true);
    setScanning(true);
    setScanError(null);
    setDetectedItems([]);
    setSelectedImeis([]);
    setScanStage("Memproses gambar...");

    try {
      const res = await scanImeiFromImage(file, setScanStage);
      setDetectedItems(res.items);
      if (res.items.length > 0) {
        // Default select IMEI 1 so user can easily choose IMEI 1, IMEI 2, or both
        setSelectedImeis([res.items[0].imei]);
      } else {
        setScanError(
          "Tidak ditemukan IMEI 15 digit yang valid pada gambar ini. Pastikan screenshot *#06# jelas dan tidak terpotong."
        );
      }
    } catch (err) {
      setScanError(err instanceof Error ? err.message : "Gagal memindai gambar");
    } finally {
      setScanning(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  };

  const toggleSelectImei = (imei: string) => {
    setSelectedImeis((prev) =>
      prev.includes(imei) ? prev.filter((item) => item !== imei) : [...prev, imei]
    );
  };

  const handleApplyScanned = () => {
    if (selectedImeis.length === 0) return;
    const existing = value
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const merged = [...existing];
    for (const imei of selectedImeis) {
      if (!merged.includes(imei) && merged.length < MAX_LINES) {
        merged.push(imei);
      }
    }
    onChange(merged.join("\n"));
    closeScanModal();
  };

  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text.trim()) {
        const filtered = allowSerialNumber
          ? text.replace(/[^A-Za-z0-9\n]/g, "").toUpperCase()
          : text.replace(/[^\d\n]/g, "");
        const combined = value ? value.trim() + "\n" + filtered.trim() : filtered.trim();
        const limited = combined.split("\n").slice(0, MAX_LINES).join("\n");
        onChange(limited);
      }
    } catch {
    }
  };

  const handleClear = () => onChange("");

  function lineStatus(line: string): "valid" | "invalid" | "empty" {
    const t = line.trim();
    if (!t) return "empty";
    if (allowSerialNumber) {
      return /^[A-Za-z0-9]{8,18}$/.test(t) ? "valid" : "invalid";
    }
    return /^\d{15}$/.test(t) ? "valid" : "invalid";
  }

  function validLabel(line: string): string {
    if (!allowSerialNumber) return "valid";
    return /^\d{15}$/.test(line.trim()) ? "valid · IMEI" : "valid · SN";
  }

  function invalidDetail(line: string): string {
    const t = line.trim();
    if (allowSerialNumber) {
      if (t.length < 8) return `min. 8 karakter (${t.length}/8–18)`;
      if (t.length > 18) return `maks. 18 karakter (${t.length}/18)`;
      if (!/^[A-Za-z0-9]+$/.test(t)) return "huruf & angka saja";
      return "format salah";
    }
    if (t.length < 15) return `kurang ${15 - t.length} digit (${t.length}/15)`;
    if (t.length > 15) return `kelebihan ${t.length - 15} digit (${t.length}/15)`;
    if (!/^\d+$/.test(t)) return "hanya angka";
    return "format salah";
  }

  const lines = value.split("\n").filter((l) => l.trim().length > 0);
  const allSelected =
    detectedItems.length > 1 && selectedImeis.length === detectedItems.length;

  return (
    <div className="space-y-0">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        onChange={handleFileChange}
        className="hidden"
        aria-label="Upload screenshot *#06# untuk scan IMEI"
      />

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-3">
        <div>
          <p className="text-sm text-muted-foreground">
            {allowSerialNumber
              ? `Satu IMEI (15 digit) atau Serial Number Apple (8–18 karakter) per baris (maks. ${MAX_LINES})`
              : `Satu IMEI per baris, 15 digit (maks. ${MAX_LINES} IMEI)`}
          </p>
          <p className="text-[11px] text-muted-foreground mt-0.5">
            {allowSerialNumber ? (
              <>
                Cek Serial Number iPhone di <span className="font-semibold text-foreground">Pengaturan → Umum → Mengenai</span> atau dial <span className="font-semibold text-foreground">*#06#</span>
              </>
            ) : (
              <>
                Info: <span className="font-semibold text-foreground">IMEI 1</span> = SIM Fisik ·{" "}
                <span className="font-semibold text-foreground">IMEI 2</span> = eSIM
              </>
            )}
          </p>
        </div>
        <div className="flex items-center flex-wrap gap-2 shrink-0">
          <button
            onClick={() => fileInputRef.current?.click()}
            type="button"
            disabled={disabled || lines.length >= MAX_LINES}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-brand-primary bg-brand-primary/5 border border-brand-primary/30 px-3 py-2 rounded-lg hover:bg-brand-primary/10 transition-colors disabled:opacity-40 cursor-pointer"
          >
            <ScanLine size={13} />
            Scan SS *#06#
          </button>
          <button
            onClick={handlePaste}
            type="button"
            disabled={disabled}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground bg-card border border-border px-3 py-2 rounded-lg hover:bg-muted transition-colors disabled:opacity-40 cursor-pointer"
          >
            <Clipboard size={13} />
            Tempel
          </button>
          {value.trim() && (
            <button
              onClick={handleClear}
              type="button"
              disabled={disabled}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 dark:text-red-400 bg-card border border-border px-3 py-2 rounded-lg hover:bg-red-50 dark:hover:bg-red-950/20 transition-colors disabled:opacity-40 cursor-pointer"
            >
              Kosongkan
            </button>
          )}
        </div>
      </div>

      {lines.length > 0 && (
        <div className="border border-border rounded-xl divide-y divide-border mb-3 overflow-hidden">
          {lines.map((line, i) => {
            const status = lineStatus(line);
            return (
              <div
                key={i}
                className={cn(
                  "flex items-center gap-3 px-4 py-3 text-sm transition-colors",
                  status === "invalid" ? "bg-red-50/50 dark:bg-red-950/10" : "bg-card"
                )}
              >
                <span className="text-xs text-muted-foreground/50 w-6 text-right font-mono shrink-0">{i + 1}</span>
                <span className={cn(
                  "font-mono flex-1 tracking-wide",
                  status === "invalid" ? "text-red-700 dark:text-red-400" : "text-foreground"
                )}>
                  {line.trim()}
                </span>
                {status === "valid" && (
                  <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 dark:text-emerald-400 font-medium shrink-0">
                    <Check size={12} /> {validLabel(line)}
                  </span>
                )}
                {status === "invalid" && (
                  <span className="inline-flex items-center gap-1 text-[11px] text-red-700 dark:text-red-400 font-medium shrink-0 whitespace-nowrap">
                    {invalidDetail(line)}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div
        className={cn(
          "relative rounded-xl border transition-all duration-200",
          focused
            ? "border-blue-500 ring-2 ring-blue-500/10"
            : "border-border"
        )}
      >
        <textarea
          ref={textareaRef}
          value={value}
          onChange={handleChange}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          disabled={disabled}
          className="w-full rounded-xl bg-transparent text-foreground text-sm px-4 py-3
                     placeholder:text-muted-foreground/40
                     focus:outline-none
                     disabled:opacity-50 disabled:cursor-not-allowed
                     font-mono resize-none"
          placeholder={
            lines.length >= MAX_LINES
              ? `Maks. ${MAX_LINES} ${allowSerialNumber ? "IMEI/SN" : "IMEI"} tercapai`
              : allowSerialNumber
                ? "Ketik IMEI 15 digit atau Serial Number Apple (contoh: F2LZN123ABCD)"
                : "Ketik IMEI 15 digit, tempel, atau klik Scan SS *#06#"
          }
          readOnly={lines.length >= MAX_LINES}
          inputMode={allowSerialNumber ? "text" : "numeric"}
          autoCapitalize={allowSerialNumber ? "characters" : "off"}
          spellCheck={false}
        />
      </div>

      {scanOpen && typeof document !== "undefined" && createPortal(
        <div
          className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 backdrop-blur-xs p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget && !scanning) closeScanModal();
          }}
        >
          <div className="bg-card border border-border rounded-2xl shadow-2xl w-full max-w-xl max-h-[85dvh] flex flex-col overflow-hidden">
            {/* Header */}
            <div className="flex items-center justify-between px-4 sm:px-5 py-3.5 sm:py-4 border-b border-border shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-brand-primary/10 flex items-center justify-center shrink-0">
                  <ScanLine size={16} className="text-brand-primary" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-foreground truncate">Scan IMEI dari Screenshot *#06#</h3>
                  <p className="text-[11px] text-muted-foreground truncate">
                    Pilih IMEI yang ingin dimasukkan
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeScanModal}
                disabled={scanning}
                aria-label="Tutup modal scan IMEI"
                className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-colors disabled:opacity-40 shrink-0"
              >
                <X size={18} />
              </button>
            </div>

            {/* Body */}
            <div className="p-4 sm:p-5 overflow-y-auto overscroll-contain min-h-0 space-y-3.5 sm:space-y-4">
              {previewUrl && (
                <div className="rounded-xl border border-border bg-muted/30 overflow-hidden">
                  <div className="flex items-center justify-between px-3 py-2 border-b border-border/70 bg-muted/40">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      Preview Screenshot ·{" "}
                      <strong className="text-foreground tabular-nums">
                        {Math.round(zoomScale * 100)}%
                      </strong>
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setZoomScale((z) => Math.max(1, +(z - 0.5).toFixed(2)))}
                        disabled={zoomScale <= 1}
                        aria-label="Perkecil preview"
                        className="p-1.5 rounded-md border border-border bg-card hover:bg-muted text-foreground transition-colors disabled:opacity-40 cursor-pointer"
                      >
                        <ZoomOut size={13} />
                      </button>
                      <button
                        type="button"
                        onClick={() => setZoomScale(1)}
                        disabled={zoomScale === 1}
                        aria-label="Reset zoom preview"
                        className="p-1.5 rounded-md border border-border bg-card hover:bg-muted text-foreground transition-colors disabled:opacity-40 cursor-pointer"
                      >
                        <RotateCcw size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => setZoomScale((z) => Math.min(3.5, +(z + 0.5).toFixed(2)))}
                        disabled={zoomScale >= 3.5}
                        aria-label="Perbesar preview"
                        className="p-1.5 rounded-md border border-border bg-card hover:bg-muted text-foreground transition-colors disabled:opacity-40 cursor-pointer"
                      >
                        <ZoomIn size={13} />
                      </button>
                    </div>
                  </div>

                  <div
                    ref={previewContainerRef}
                    onMouseDown={(e) => {
                      if (zoomScale <= 1 || !previewContainerRef.current) return;
                      dragStateRef.current = {
                        active: true,
                        moved: false,
                        startX: e.clientX,
                        startY: e.clientY,
                        scrollLeft: previewContainerRef.current.scrollLeft,
                        scrollTop: previewContainerRef.current.scrollTop,
                      };
                      setIsDragging(true);
                    }}
                    onMouseMove={(e) => {
                      const st = dragStateRef.current;
                      if (!st.active || !previewContainerRef.current) return;
                      const dx = e.clientX - st.startX;
                      const dy = e.clientY - st.startY;
                      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
                        st.moved = true;
                      }
                      previewContainerRef.current.scrollLeft = st.scrollLeft - dx;
                      previewContainerRef.current.scrollTop = st.scrollTop - dy;
                    }}
                    onMouseUp={() => {
                      dragStateRef.current.active = false;
                      setIsDragging(false);
                    }}
                    onMouseLeave={() => {
                      dragStateRef.current.active = false;
                      setIsDragging(false);
                    }}
                    className={cn(
                      "h-40 sm:h-60 overflow-auto overscroll-contain p-3 grid place-items-center bg-black/[0.03] dark:bg-black/25",
                      zoomScale > 1
                        ? isDragging
                          ? "cursor-grabbing select-none"
                          : "cursor-grab select-none"
                        : "cursor-zoom-in"
                    )}
                  >
                    <img
                      src={previewUrl}
                      alt="Preview screenshot *#06#"
                      draggable={false}
                      onClick={() => {
                        if (dragStateRef.current.moved) {
                          dragStateRef.current.moved = false;
                          return;
                        }
                        setZoomScale((z) => (z >= 2.5 ? 1 : +(z + 0.75).toFixed(2)));
                      }}
                      style={
                        zoomScale <= 1
                          ? { maxHeight: "100%", width: "auto" }
                          : { width: `${Math.round(zoomScale * 260)}px`, maxWidth: "none" }
                      }
                      className="rounded-lg border border-border/60 object-contain transition-[width] duration-150 m-auto select-none"
                    />
                  </div>

                  <p className="text-[11px] text-muted-foreground px-3 py-1.5 text-center border-t border-border/60">
                    {zoomScale > 1
                      ? "Geser gambar untuk memeriksa angka IMEI dengan lebih detail"
                      : "Klik gambar atau tombol + untuk memperbesar dan mencocokkan IMEI"}
                  </p>
                </div>
              )}

              {scanning ? (
                <div className="py-6 flex flex-col items-center justify-center gap-2.5 text-center">
                  <Loader2 size={26} className="animate-spin text-brand-primary" />
                  <p className="text-sm font-semibold text-foreground">{scanStage}</p>
                  <p className="text-xs text-muted-foreground">
                    Memeriksa &amp; memvalidasi nomor IMEI...
                  </p>
                </div>
              ) : scanError ? (
                <div className="rounded-xl border border-red-500/25 bg-red-500/10 p-4 space-y-2">
                  <div className="flex items-start gap-2.5 text-red-700 dark:text-red-400">
                    <AlertTriangle size={16} className="shrink-0 mt-0.5" />
                    <div>
                      <p className="text-sm font-semibold">IMEI Tidak Terdeteksi</p>
                      <p className="text-xs mt-0.5 leading-relaxed">{scanError}</p>
                    </div>
                  </div>
                  <p className="text-[11px] text-muted-foreground pl-6">
                    Tips: Buka aplikasi <strong>Telepon</strong>, ketik <strong>*#06#</strong>, lalu ambil screenshot yang menampilkan barcode/angka IMEI secara utuh.
                  </p>
                </div>
              ) : detectedItems.length > 0 ? (
                <div className="space-y-3">
                  {/* Educational info banner */}
                  <div className="rounded-xl border border-blue-500/20 bg-blue-500/5 px-3.5 py-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                    <span className="inline-flex items-center gap-1.5 text-foreground">
                      <Smartphone size={13} className="text-blue-600 dark:text-blue-400 shrink-0" />
                      <strong>IMEI 1</strong> = SIM Fisik
                    </span>
                    <span className="inline-flex items-center gap-1.5 text-foreground">
                      <Cpu size={13} className="text-violet-600 dark:text-violet-400 shrink-0" />
                      <strong>IMEI 2</strong> = eSIM
                    </span>
                  </div>

                  {/* Header + select all */}
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <CheckCircle2 size={14} className="text-emerald-700 dark:text-emerald-400" />
                      <span>Ditemukan {detectedItems.length} IMEI valid</span>
                    </div>
                    {detectedItems.length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedImeis(allSelected ? [] : detectedItems.map((i) => i.imei))
                        }
                        className="text-xs font-semibold text-brand-primary hover:underline cursor-pointer"
                      >
                        {allSelected ? "Batal Pilih Semua" : "Pilih Semua"}
                      </button>
                    )}
                  </div>

                  {/* Selectable IMEI cards */}
                  <div className="space-y-2">
                    {detectedItems.map((item) => {
                      const checked = selectedImeis.includes(item.imei);
                      const isEsim = item.slotIndex === 2;
                      return (
                        <button
                          key={item.imei}
                          type="button"
                          onClick={() => toggleSelectImei(item.imei)}
                          className={cn(
                            "w-full flex items-center justify-between gap-3 px-4 py-3 rounded-xl border-2 text-left transition-all cursor-pointer",
                            checked
                              ? "border-brand-primary bg-brand-primary/5 dark:bg-brand-primary/10"
                              : "border-border bg-background hover:border-brand-primary/40"
                          )}
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <span
                              className={cn(
                                "w-5 h-5 rounded-md border flex items-center justify-center shrink-0 transition-colors",
                                checked
                                  ? "bg-brand-primary border-brand-primary text-white"
                                  : "border-slate-300 dark:border-slate-600 bg-card"
                              )}
                            >
                              {checked && <Check size={13} />}
                            </span>
                            <div className="min-w-0">
                              <div className="flex items-center flex-wrap gap-1.5">
                                <span className="text-xs font-bold text-foreground">
                                  {item.slotLabel}
                                </span>
                                <span
                                  className={cn(
                                    "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold",
                                    isEsim
                                      ? "bg-violet-500/10 text-violet-700 dark:text-violet-300"
                                      : "bg-blue-500/10 text-blue-700 dark:text-blue-300"
                                  )}
                                >
                                  {isEsim ? <Cpu size={10} /> : <Smartphone size={10} />}
                                  {item.slotHint}
                                </span>
                              </div>
                              <p className="text-sm sm:text-base font-mono font-bold tracking-wider text-foreground mt-0.5">
                                {item.imei}
                              </p>
                            </div>
                          </div>

                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 shrink-0">
                            <ShieldCheck size={13} />
                            Valid
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {/* Crosscheck reminder */}
                  <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/20 text-[11px] text-amber-800 dark:text-amber-300">
                    <AlertTriangle size={13} className="shrink-0 mt-0.5" />
                    <span>
                      Tetap periksa ulang kecocokan angka IMEI di atas dengan screenshot sebelum melakukan pembayaran.
                    </span>
                  </div>
                </div>
              ) : null}
            </div>

            {/* Footer */}
            <div className="flex items-center justify-between gap-2 px-4 sm:px-5 py-3 border-t border-border bg-muted/20 shrink-0">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={scanning}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-foreground border border-border rounded-lg bg-card hover:bg-muted transition-colors disabled:opacity-40 cursor-pointer whitespace-nowrap shrink-0"
              >
                <Upload size={13} />
                Ganti Gambar
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={closeScanModal}
                  disabled={scanning}
                  className="hidden sm:inline-flex px-3.5 py-2 text-xs font-medium text-muted-foreground hover:text-foreground rounded-lg hover:bg-muted transition-colors disabled:opacity-40 whitespace-nowrap"
                >
                  Batal
                </button>
                {detectedItems.length > 0 && (
                  <button
                    type="button"
                    onClick={handleApplyScanned}
                    disabled={scanning || selectedImeis.length === 0}
                    className="inline-flex items-center gap-1.5 px-3.5 sm:px-4 py-2 text-xs font-semibold text-white gradient-brand rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Check size={13} />
                    Gunakan {selectedImeis.length} IMEI
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}

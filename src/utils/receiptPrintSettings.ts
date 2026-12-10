/**
 * Receipt (80mm thermal) print layout settings.
 *
 * Stored per device, because every phone + printer pair lines up differently:
 * - fontScale: makes all receipt text bigger or smaller
 * - contentWidthMm: width of the printed area (most 80mm printers print ~72mm)
 * - offsetMm: moves the printed area left (-) or right (+) to centre it on the paper
 *
 * Used by the receipt printer (printHelper) and the live preview in Settings,
 * so the preview matches what is printed.
 */

export interface ReceiptPrintSettings {
  fontScale: number;
  contentWidthMm: number;
  offsetMm: number;
}

export const RECEIPT_PAGE_WIDTH_MM = 80;

export const DEFAULT_RECEIPT_PRINT_SETTINGS: ReceiptPrintSettings = {
  fontScale: 1.2,
  contentWidthMm: 72,
  offsetMm: 0
};

export const RECEIPT_LIMITS = {
  fontScale: { min: 0.8, max: 2, step: 0.05 },
  contentWidthMm: { min: 44, max: 80, step: 1 },
  offsetMm: { min: -15, max: 15, step: 0.5 }
};

const STORAGE_KEY = 'sb_receipt_print_settings_v1';

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

export const normalizeReceiptSettings = (s: Partial<ReceiptPrintSettings> | null | undefined): ReceiptPrintSettings => {
  const d = DEFAULT_RECEIPT_PRINT_SETTINGS;
  const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  return {
    fontScale: clamp(num(s?.fontScale, d.fontScale), RECEIPT_LIMITS.fontScale.min, RECEIPT_LIMITS.fontScale.max),
    contentWidthMm: clamp(num(s?.contentWidthMm, d.contentWidthMm), RECEIPT_LIMITS.contentWidthMm.min, RECEIPT_LIMITS.contentWidthMm.max),
    offsetMm: clamp(num(s?.offsetMm, d.offsetMm), RECEIPT_LIMITS.offsetMm.min, RECEIPT_LIMITS.offsetMm.max)
  };
};

export const loadReceiptPrintSettings = (): ReceiptPrintSettings => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return normalizeReceiptSettings(raw ? JSON.parse(raw) : null);
  } catch {
    return { ...DEFAULT_RECEIPT_PRINT_SETTINGS };
  }
};

export const saveReceiptPrintSettings = (s: ReceiptPrintSettings) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(normalizeReceiptSettings(s)));
  } catch {
    // storage unavailable: ignore
  }
};

/** Left margin (mm) that centres the printed area on the page, plus the user's shift. */
export const receiptLeftMarginMm = (s: ReceiptPrintSettings) =>
  Math.max(0, (RECEIPT_PAGE_WIDTH_MM - s.contentWidthMm) / 2 + s.offsetMm);

/**
 * CSS for the two wrappers around the receipt content:
 *  .rp-outer  – the full 80mm page, with a left margin that centres the content
 *  .rp-inner  – the content; `zoom` scales every font, and its width is divided by the
 *               zoom so the scaled result is exactly contentWidthMm wide
 */
export const receiptLayoutCss = (s: ReceiptPrintSettings) => {
  const n = normalizeReceiptSettings(s);
  return `
    .rp-outer {
      width: ${RECEIPT_PAGE_WIDTH_MM}mm !important;
      padding: 0 0 0 ${receiptLeftMarginMm(n).toFixed(2)}mm !important;
      margin: 0 !important;
      overflow: hidden !important;
    }
    .rp-inner {
      width: ${(n.contentWidthMm / n.fontScale).toFixed(3)}mm !important;
      zoom: ${n.fontScale};
      margin: 0 !important;
      padding: 0 !important;
    }
  `;
};

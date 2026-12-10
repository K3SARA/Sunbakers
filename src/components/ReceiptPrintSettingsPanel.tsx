import React, { useEffect, useState } from 'react';
import { Printer, RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import {
  DEFAULT_RECEIPT_PRINT_SETTINGS,
  RECEIPT_LIMITS,
  RECEIPT_PAGE_WIDTH_MM,
  ReceiptPrintSettings,
  loadReceiptPrintSettings,
  receiptLeftMarginMm,
  saveReceiptPrintSettings
} from '../utils/receiptPrintSettings';
import { printReceiptElement } from '../utils/printHelper';

/**
 * Receipt print layout controls (text size, print width, left/right shift) with a
 * live preview of an 80mm receipt. Saved on this device; used by every 80mm print.
 */

const SAMPLE_ID = 'receipt-print-settings-sample';

const SampleReceipt: React.FC = () => (
  <div className="receipt-80mm text-black font-mono text-[13px] leading-snug">
    <div className="text-center space-y-0.5 pb-1.5">
      <h2 className="text-base font-black tracking-wider uppercase leading-tight">Sunbakers Distributors</h2>
      <p className="text-[11.5px] font-semibold leading-tight">Andiramada, Hiriwadunna</p>
      <p className="text-[11.5px] font-bold">Tel: 0717874286 / 0717914437</p>
    </div>
    <div className="border-t-2 border-black my-1.5" />
    <div className="text-center font-black text-xs py-0.5 tracking-wider uppercase">*** SALES REP BILLS SUMMARY ***</div>
    <div className="border-t border-black border-dashed my-1.5" />
    <div className="space-y-0.5 text-[11.5px]">
      <div className="flex justify-between"><span>Date: 12/9/2026</span><span>Time: 17:29</span></div>
      <div className="flex justify-between font-bold"><span>Rep: NISSANKA</span><span>Van: LH-0761</span></div>
      <div className="flex justify-between"><span>Route: DAWLAGALA</span><span>Driver: NALEEN</span></div>
    </div>
    <div className="border-t border-black border-dashed my-2" />
    <div className="space-y-1 text-xs">
      <div className="flex justify-between font-black text-base"><span>TOTAL SALES:</span><span>Rs. 13,562.00</span></div>
      <div className="flex justify-between font-bold"><span>Cash Collected (2):</span><span>Rs. 4,596.00</span></div>
      <div className="flex justify-between font-bold"><span>Credit Issued (8):</span><span>Rs. 8,968.00</span></div>
    </div>
    <div className="border-t border-black border-dashed my-2" />
    <div className="space-y-1 text-[11.5px]">
      <div className="flex justify-between font-bold"><span>1. #4521 (16:24)</span><span>Rs. 1,155.00</span></div>
      <div className="flex justify-between"><span>Yash hotel</span><span>CREDIT (Due: 1155)</span></div>
      <div className="flex justify-between font-bold"><span>2. #4522 (16:17)</span><span>Rs. 600.00</span></div>
      <div className="flex justify-between"><span>Wijewardana st</span><span>CASH</span></div>
    </div>
    <div className="border-t-2 border-black my-2" />
    <div className="text-center text-[11px] font-bold">Thank you for your business!</div>
  </div>
);

interface ReceiptPrintSettingsPanelProps {
  /** Compact layout for use inside a modal */
  compact?: boolean;
}

export const ReceiptPrintSettingsPanel: React.FC<ReceiptPrintSettingsPanelProps> = ({ compact }) => {
  const [settings, setSettings] = useState<ReceiptPrintSettings>(() => loadReceiptPrintSettings());

  // Save on every change so prints (and the test print) always use the latest values
  useEffect(() => {
    saveReceiptPrintSettings(settings);
  }, [settings]);

  const set = (patch: Partial<ReceiptPrintSettings>) => setSettings((s) => ({ ...s, ...patch }));
  const leftMm = receiptLeftMarginMm(settings);
  const overflowMm = Math.max(0, leftMm + settings.contentWidthMm - RECEIPT_PAGE_WIDTH_MM);

  const slider = (
    label: string,
    hint: string,
    value: number,
    display: string,
    limits: { min: number; max: number; step: number },
    onChange: (v: number) => void
  ) => (
    <div>
      <div className="flex items-baseline justify-between mb-1">
        <label className="text-xs font-bold text-slate-800">{label}</label>
        <span className="text-xs font-mono font-bold text-blue-700">{display}</span>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => onChange(Math.max(limits.min, +(value - limits.step).toFixed(3)))}
          className="w-8 h-8 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold cursor-pointer shrink-0"
          aria-label={`Decrease ${label}`}
        >
          −
        </button>
        <input
          type="range"
          min={limits.min}
          max={limits.max}
          step={limits.step}
          value={value}
          onChange={(e) => onChange(parseFloat(e.target.value))}
          className="flex-1 accent-blue-600 cursor-pointer"
          aria-label={label}
        />
        <button
          type="button"
          onClick={() => onChange(Math.min(limits.max, +(value + limits.step).toFixed(3)))}
          className="w-8 h-8 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold cursor-pointer shrink-0"
          aria-label={`Increase ${label}`}
        >
          +
        </button>
      </div>
      <p className="text-[11px] text-slate-400 mt-1">{hint}</p>
    </div>
  );

  return (
    <div className={`grid gap-5 ${compact ? '' : 'lg:grid-cols-[1fr_auto]'}`}>
      {/* Controls */}
      <div className="space-y-4">
        {slider(
          'Text Size',
          'Makes every line on the receipt bigger or smaller.',
          settings.fontScale,
          `${Math.round(settings.fontScale * 100)}%`,
          RECEIPT_LIMITS.fontScale,
          (v) => set({ fontScale: v })
        )}
        {slider(
          'Print Width',
          'Most 80mm printers print about 72mm. Lower it if the right side is cut off.',
          settings.contentWidthMm,
          `${settings.contentWidthMm} mm`,
          RECEIPT_LIMITS.contentWidthMm,
          (v) => set({ contentWidthMm: v })
        )}
        {slider(
          'Shift Left / Right',
          'Move the print left (−) or right (+) until both edges have the same gap.',
          settings.offsetMm,
          `${settings.offsetMm > 0 ? '+' : ''}${settings.offsetMm} mm`,
          RECEIPT_LIMITS.offsetMm,
          (v) => set({ offsetMm: v })
        )}

        {overflowMm > 0 && (
          <p className="text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
            The print area goes {overflowMm.toFixed(1)} mm past the right edge of the paper. Reduce the width or shift it left.
          </p>
        )}

        <div className="flex flex-wrap gap-2 pt-1">
          <button
            type="button"
            onClick={() => printReceiptElement(SAMPLE_ID, '80mm', 'Test Receipt')}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" /> Print Test Receipt
          </button>
          <button
            type="button"
            onClick={() => setSettings({ ...DEFAULT_RECEIPT_PRINT_SETTINGS })}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" /> Reset
          </button>
        </div>
        <p className="text-[11px] text-slate-400">
          Saved automatically on this device. Each phone or computer keeps its own settings, so set it up on every device that prints.
        </p>
      </div>

      {/* Live preview: the 80mm paper, shown at real size */}
      <div className="flex flex-col items-center">
        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">Preview (80mm paper)</span>
        <div className="bg-slate-200 rounded-xl p-3 overflow-x-auto max-w-full">
          <div
            className="bg-white shadow-md relative"
            style={{ width: `${RECEIPT_PAGE_WIDTH_MM}mm`, fontFamily: "'Courier New', Courier, monospace", fontWeight: 700, color: '#000' }}
          >
            {/* Printed-area guides */}
            <div
              className="absolute inset-y-0 border-x border-dashed border-blue-300 pointer-events-none"
              style={{ left: `${leftMm}mm`, width: `${settings.contentWidthMm}mm` }}
            />
            <div style={{ paddingLeft: `${leftMm}mm`, paddingTop: '3mm', paddingBottom: '3mm', overflow: 'hidden' }}>
              <div
                id={SAMPLE_ID}
                style={{ width: `${settings.contentWidthMm / settings.fontScale}mm`, zoom: settings.fontScale } as React.CSSProperties}
              >
                <SampleReceipt />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

/** Modal wrapper so the settings can be opened next to any Print button. */
export const ReceiptPrintSettingsModal: React.FC<{ onClose: () => void }> = ({ onClose }) => (
  <div className="fixed inset-0 z-[120] bg-black/50 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4">
    <div className="bg-white rounded-2xl sm:rounded-3xl shadow-2xl w-full max-w-lg max-h-[95vh] flex flex-col overflow-hidden">
      <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between bg-slate-50/80">
        <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <SlidersHorizontal className="w-4 h-4 text-blue-600" /> Receipt Print Settings
        </h3>
        <button type="button" onClick={onClose} className="p-1.5 text-slate-400 hover:text-slate-600 rounded-xl hover:bg-slate-100 cursor-pointer">
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="p-5 overflow-y-auto">
        <ReceiptPrintSettingsPanel compact />
      </div>
      <div className="px-5 py-3 border-t border-slate-100 flex justify-end bg-slate-50/80">
        <button type="button" onClick={onClose} className="px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold cursor-pointer">
          Done
        </button>
      </div>
    </div>
  </div>
);

export default ReceiptPrintSettingsPanel;

/** Card for the Settings page. */
export const ReceiptPrintSettingsSection: React.FC = () => (
  <div className="bg-white border border-slate-200/80 rounded-3xl p-5 sm:p-7 shadow-2xs space-y-5">
    <div className="border-b border-slate-100 pb-3">
      <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
        <SlidersHorizontal className="w-5 h-5 text-blue-600" />
        Receipt Print Settings (80mm)
      </h2>
      <p className="text-xs text-slate-400 mt-0.5">
        Text size and position of printed receipts and bill summaries. Watch the preview while you adjust, then print a test receipt.
      </p>
    </div>
    <ReceiptPrintSettingsPanel />
  </div>
);

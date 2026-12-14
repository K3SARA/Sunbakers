import React, { useEffect, useState } from 'react';
import { Banknote, Fuel, Package, Printer, Receipt, RotateCcw, Truck, X } from 'lucide-react';
import { ReportService } from '../services/api';
import { printReport, fmtDate, PrintColumn, PrintTable } from '../utils/reportPrint';
import { useCurrency } from '../context/CurrencyContext';
import { LoadingDetailReport } from '../types';

interface LoadingDetailModalProps {
  loadingId: string;
  onClose: () => void;
  /** Open a bill (optional) */
  onViewBill?: (orderId: string) => void;
}

const fmtDateTime = (d?: string | null) =>
  d ? new Date(d).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '-';
const fmtTime = (d?: string | null) =>
  d ? new Date(d).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '';

const statusLabel = (s: string) => (s === 'SETTLED' ? 'Settled' : s === 'IN_TRANSIT' ? 'In transit' : 'Loaded');

// Which optional item columns this loading needs
const itemColumnFlags = (d: LoadingDetailReport) => ({
  transfers: d.items.some((i) => i.transferInQty > 0 || i.transferOutQty > 0),
  onLorry: d.status !== 'SETTLED',
  discrepancy: d.items.some((i) => i.discrepancyQty !== 0)
});

export const LoadingDetailModal: React.FC<LoadingDetailModalProps> = ({ loadingId, onClose, onViewBill }) => {
  const { formatMoney } = useCurrency();
  const [detail, setDetail] = useState<LoadingDetailReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    ReportService.getLoadingDetail(loadingId)
      .then((d) => alive && setDetail(d))
      .catch((err: any) => alive && setError(err?.response?.data?.error || err?.message || 'Failed to load this loading.'))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [loadingId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handlePrint = () => {
    if (!detail) return;
    const d = detail;
    const m = (v?: number | null) => formatMoney(v || 0);
    const f = itemColumnFlags(d);
    const t = d.totals;

    const itemCols: PrintColumn[] = [
      { label: '#' },
      { label: 'Product' },
      { label: 'Loaded', align: 'right' },
      { label: 'Free Loaded', align: 'right' },
      ...(f.transfers ? [{ label: 'Transfer In/Out', align: 'right' as const }] : []),
      { label: 'Sold', align: 'right' },
      { label: 'Free Issued', align: 'right' },
      { label: 'Returned', align: 'right' },
      ...(f.onLorry ? [{ label: 'On Lorry', align: 'right' as const }] : []),
      ...(f.discrepancy ? [{ label: 'Short/Excess', align: 'right' as const }] : [])
    ];
    const billReturns = d.bills.reduce((s, b) => s + b.returnAmount, 0);
    const sum = (k: keyof LoadingDetailReport['items'][number]) => d.items.reduce((s, i) => s + (Number(i[k]) || 0), 0);

    const tables: PrintTable[] = [
      {
        title: `Items (${d.items.length} products)`,
        columns: itemCols,
        rows: d.items.map((i, idx) => [
          String(idx + 1),
          `${i.productName}${i.sku ? ` (${i.sku})` : ''}`,
          `${i.loadedQty} ${i.unit}`.trim(),
          i.loadedFreeQty || '-',
          ...(f.transfers ? [`+${i.transferInQty} / -${i.transferOutQty}`] : []),
          i.soldQty,
          i.freeQty || '-',
          i.returnedQty || '-',
          ...(f.onLorry ? [i.onLorry] : []),
          ...(f.discrepancy ? [i.discrepancyQty || '-'] : [])
        ]),
        footer: [
          '',
          'Total',
          sum('loadedQty'),
          sum('loadedFreeQty'),
          ...(f.transfers ? [`+${sum('transferInQty')} / -${sum('transferOutQty')}`] : []),
          sum('soldQty'),
          sum('freeQty'),
          sum('returnedQty'),
          ...(f.onLorry ? [sum('onLorry')] : []),
          ...(f.discrepancy ? [sum('discrepancyQty')] : [])
        ],
        emptyText: 'No items on this loading'
      },
      {
        title: `Bills (${d.bills.length})`,
        columns: [
          { label: '#' }, { label: 'Bill #' }, { label: 'Time' }, { label: 'Customer' }, { label: 'Rep' },
          { label: 'Returns', align: 'right' }, { label: 'Net Total', align: 'right' }, { label: 'Cash', align: 'right' }, { label: 'Credit', align: 'right' }
        ],
        rows: d.bills.map((b, idx) => [
          String(idx + 1),
          b.billNumber,
          fmtTime(b.createdAt),
          `${b.customerName}${b.customerCode ? ` (${b.customerCode})` : ''}`,
          b.repName || '-',
          b.returnAmount > 0 ? `-${m(b.returnAmount)}` : '-',
          m(b.netTotal),
          m(b.cash),
          b.credit > 0.009 ? m(b.credit) : '-'
        ]),
        footer: [
          '', 'Total', '', '', '',
          billReturns > 0.009 ? `-${m(billReturns)}` : '-',
          m(d.bills.reduce((s, b) => s + b.netTotal, 0)),
          m(d.bills.reduce((s, b) => s + b.cash, 0)),
          m(d.bills.reduce((s, b) => s + b.credit, 0))
        ],
        emptyText: 'No bills recorded on this trip'
      }
    ];

    if (d.returns.length) {
      tables.push({
        title: `Customer Returns (${d.returns.length})`,
        columns: [
          { label: 'Product' }, { label: 'Customer / Bill' }, { label: 'Type' }, { label: 'Reason' },
          { label: 'Qty', align: 'right' }, { label: 'Rate', align: 'right' }, { label: 'Value', align: 'right' }
        ],
        rows: d.returns.map((r) => [
          `${r.productName}${r.sku ? ` (${r.sku})` : ''}`,
          `${r.customerName}${r.billNumber ? ` • #${r.billNumber}` : ''}`,
          r.returnType === 'RESALE' ? 'Resale' : 'Damage',
          r.reason || '-',
          `${r.quantity} ${r.unit}`.trim(),
          m(r.unitPrice),
          m(r.total)
        ]),
        footer: ['Total', '', '', '', d.returns.reduce((s, r) => s + r.quantity, 0), '', m(t.returnsValue)]
      });
    }
    if (d.collections.length) {
      tables.push({
        title: `Old Dues Collected (${d.collections.length})`,
        columns: [{ label: 'Receipt #' }, { label: 'Time' }, { label: 'Customer' }, { label: 'Method' }, { label: 'Amount', align: 'right' }],
        rows: d.collections.map((c) => [
          c.receiptNumber,
          fmtTime(c.createdAt),
          `${c.customerName}${c.customerCode ? ` (${c.customerCode})` : ''}`,
          `${c.paymentMethod.replace('_', ' ')}${c.chequeNumber ? ` #${c.chequeNumber}` : ''}`,
          m(c.amount)
        ]),
        footer: ['Total', '', '', '', m(t.collections)]
      });
    }
    if (d.expenses.length) {
      tables.push({
        title: `Trip Expenses (${d.expenses.length})`,
        columns: [{ label: 'Category' }, { label: 'Description' }, { label: 'Paid To' }, { label: 'Amount', align: 'right' }],
        rows: d.expenses.map((e) => [e.category.replace(/_/g, ' '), e.title, e.paidTo || '-', m(e.amount)]),
        footer: ['Total', '', '', m(t.expenses)]
      });
    }

    printReport({
      title: `Loading Sheet — ${d.loadingNumber}`,
      subtitle: `${d.lorry.vehicleNumber}${d.lorry.driverName ? ` • Driver: ${d.lorry.driverName}` : ''}${d.lorry.routeName ? ` • Route: ${d.lorry.routeName}` : ''} • Loaded ${fmtDateTime(d.date)}${d.settledAt ? ` • Settled ${fmtDateTime(d.settledAt)}` : ''} • ${statusLabel(d.status)}`,
      jobName: `Loading ${d.loadingNumber}`,
      orientation: 'portrait',
      summary: [
        { label: 'Loaded', value: d.quantities.loaded },
        { label: 'Sold', value: d.quantities.sold },
        { label: 'Free', value: d.quantities.free },
        { label: 'Returned', value: d.quantities.returned },
        { label: 'Total Sales', value: m(t.totalSales) },
        { label: 'Cash Sales', value: m(t.cashSales) },
        { label: 'Credit Sales', value: m(t.creditSales) },
        ...(t.returnsValue > 0 ? [{ label: 'Returns', value: m(t.returnsValue) }] : []),
        ...(t.collections > 0 ? [{ label: 'Old Dues Collected', value: m(t.collections) }] : []),
        ...(t.expenses > 0 ? [{ label: 'Expenses', value: m(t.expenses) }] : [])
      ],
      tables: [
        ...tables,
        ...(d.notes ? [{ title: 'Notes', columns: [{ label: '' }], rows: [[d.notes]] }] : []),
        {
          title: 'Sign-off',
          columns: [{ label: 'Loaded by' }, { label: 'Driver' }, { label: 'Settled by' }],
          rows: [[' ', ' ', ' '], ['Signature: ____________', 'Signature: ____________', 'Signature: ____________']]
        }
      ]
    });
  };

  const d = detail;
  const f = d ? itemColumnFlags(d) : null;

  const Stat: React.FC<{ label: string; value: React.ReactNode; tone?: string }> = ({ label, value, tone = 'text-slate-900' }) => (
    <div className="p-2.5 rounded-xl border border-slate-200 bg-slate-50/60">
      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{label}</div>
      <div className={`text-sm font-bold font-mono ${tone}`}>{value}</div>
    </div>
  );

  const SectionTitle: React.FC<{ icon: React.ReactNode; children: React.ReactNode }> = ({ icon, children }) => (
    <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5 mb-2">
      {icon}
      {children}
    </h4>
  );

  const th = 'py-2 px-3 font-bold text-[10px] uppercase tracking-wider text-slate-400';
  const td = 'py-1.5 px-3';

  return (
    <div className="fixed inset-0 z-[90] bg-black/50 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 print:hidden" onClick={onClose}>
      <div
        className="bg-white rounded-2xl sm:rounded-3xl shadow-2xl w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-100 flex items-start justify-between gap-3 bg-slate-50/80">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <Truck className="w-4 h-4 text-blue-600" />
              <h3 className="text-base font-bold text-slate-900 font-mono">{d?.loadingNumber || 'Loading…'}</h3>
              {d && (
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                    d.status === 'SETTLED' ? 'bg-slate-100 text-slate-600' : 'bg-blue-50 text-blue-700 border border-blue-200/60'
                  }`}
                >
                  {d.status}
                </span>
              )}
            </div>
            {d && (
              <p className="text-xs text-slate-500 mt-1">
                <strong className="text-slate-800">{d.lorry.vehicleNumber}</strong>
                {d.lorry.driverName && <> • {d.lorry.driverName}</>}
                {d.lorry.routeName && <> • {d.lorry.routeName}</>}
                {' • '}Loaded {fmtDateTime(d.date)}
                {d.settledAt && <> • Settled {fmtDateTime(d.settledAt)}</>}
              </p>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handlePrint}
              disabled={!d}
              className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-xs font-bold flex items-center gap-1.5 transition cursor-pointer"
              title="Print A4 loading sheet"
            >
              <Printer className="w-4 h-4" />
              <span>Print A4</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200 hover:text-slate-900 transition cursor-pointer"
              title="Close"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto">
          {loading ? (
            <div className="py-16 text-center text-xs text-slate-400 font-semibold">Loading…</div>
          ) : error || !d || !f ? (
            <div className="py-16 text-center text-xs text-rose-500 font-semibold">{error || 'Not found.'}</div>
          ) : (
            <div className="p-4 sm:p-5 space-y-6">
              {/* Summary */}
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
                <Stat label="Loaded" value={d.quantities.loaded} />
                <Stat label="Sold" value={d.quantities.sold} tone="text-emerald-700" />
                <Stat label="Free" value={d.quantities.free} tone="text-blue-700" />
                <Stat label="Returned" value={d.quantities.returned} tone="text-blue-700" />
                <Stat label="Total Sales" value={formatMoney(d.totals.totalSales)} />
                <Stat label="Cash Sales" value={formatMoney(d.totals.cashSales)} tone="text-emerald-700" />
                <Stat label="Credit Sales" value={formatMoney(d.totals.creditSales)} tone="text-amber-700" />
              </div>
              {(d.totals.returnsValue > 0 || d.totals.collections > 0 || d.totals.expenses > 0) && (
                <div className="grid grid-cols-3 gap-2">
                  <Stat label="Returns Value" value={formatMoney(d.totals.returnsValue)} />
                  <Stat label="Old Dues Collected" value={formatMoney(d.totals.collections)} tone="text-emerald-700" />
                  <Stat label="Trip Expenses" value={formatMoney(d.totals.expenses)} tone="text-rose-700" />
                </div>
              )}

              {/* Items */}
              <section>
                <SectionTitle icon={<Package className="w-3.5 h-3.5 text-slate-500" />}>Items ({d.items.length} products)</SectionTitle>
                <div className="border border-slate-200 rounded-xl overflow-x-auto">
                  <table className="w-full text-xs min-w-[640px]">
                    <thead className="bg-slate-50 border-b border-slate-100">
                      <tr>
                        <th className={`${th} text-left`}>Product</th>
                        <th className={`${th} text-right`}>Loaded</th>
                        <th className={`${th} text-right`}>Free Loaded</th>
                        {f.transfers && <th className={`${th} text-right`}>Transfer In / Out</th>}
                        <th className={`${th} text-right`}>Sold</th>
                        <th className={`${th} text-right`}>Free Issued</th>
                        <th className={`${th} text-right`}>Returned</th>
                        {f.onLorry && <th className={`${th} text-right`}>On Lorry</th>}
                        {f.discrepancy && <th className={`${th} text-right`}>Short / Excess</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {d.items.length === 0 ? (
                        <tr>
                          <td colSpan={9} className="py-4 text-center text-slate-400">No items on this loading.</td>
                        </tr>
                      ) : (
                        d.items.map((i, idx) => (
                          <tr key={idx} className="border-b border-slate-50 last:border-0">
                            <td className={`${td} text-slate-800 font-semibold`}>
                              {i.productName}
                              {i.sku && <span className="text-slate-400 font-normal"> ({i.sku})</span>}
                            </td>
                            <td className={`${td} text-right font-mono`}>{i.loadedQty} <span className="text-slate-400">{i.unit}</span></td>
                            <td className={`${td} text-right font-mono text-slate-500`}>{i.loadedFreeQty || '-'}</td>
                            {f.transfers && (
                              <td className={`${td} text-right font-mono text-slate-500`}>+{i.transferInQty} / -{i.transferOutQty}</td>
                            )}
                            <td className={`${td} text-right font-mono font-bold text-emerald-700`}>{i.soldQty}</td>
                            <td className={`${td} text-right font-mono text-blue-700`}>{i.freeQty || '-'}</td>
                            <td className={`${td} text-right font-mono text-slate-600`}>{i.returnedQty || '-'}</td>
                            {f.onLorry && <td className={`${td} text-right font-mono font-bold text-slate-900`}>{i.onLorry}</td>}
                            {f.discrepancy && (
                              <td className={`${td} text-right font-mono font-bold ${i.discrepancyQty ? 'text-rose-600' : 'text-slate-400'}`}>
                                {i.discrepancyQty || '-'}
                              </td>
                            )}
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Bills */}
              <section>
                <SectionTitle icon={<Receipt className="w-3.5 h-3.5 text-slate-500" />}>Bills on this trip ({d.bills.length})</SectionTitle>
                {d.bills.length === 0 ? (
                  <p className="text-xs text-slate-400 font-medium py-2">No bills recorded on this trip yet.</p>
                ) : (
                  <div className="border border-slate-200 rounded-xl overflow-x-auto">
                    <table className="w-full text-xs min-w-[720px]">
                      <thead className="bg-slate-50 border-b border-slate-100">
                        <tr>
                          <th className={`${th} text-left`}>Bill #</th>
                          <th className={`${th} text-left`}>Time</th>
                          <th className={`${th} text-left`}>Customer</th>
                          <th className={`${th} text-left`}>Rep</th>
                          <th className={`${th} text-right`}>Returns</th>
                          <th className={`${th} text-right`}>Net Total</th>
                          <th className={`${th} text-right`}>Cash</th>
                          <th className={`${th} text-right`}>Credit</th>
                        </tr>
                      </thead>
                      <tbody>
                        {d.bills.map((b) => (
                          <tr
                            key={b.id}
                            onClick={onViewBill ? () => onViewBill(b.id) : undefined}
                            className={`border-b border-slate-50 last:border-0 ${onViewBill ? 'hover:bg-blue-50/50 cursor-pointer' : ''}`}
                            title={onViewBill ? 'View bill' : undefined}
                          >
                            <td className={`${td} font-mono font-bold text-slate-900`}>{b.billNumber}</td>
                            <td className={`${td} text-slate-500 whitespace-nowrap`}>{fmtTime(b.createdAt)}</td>
                            <td className={`${td} text-slate-800`}>
                              {b.customerName}
                              {b.customerCode && <span className="text-slate-400"> ({b.customerCode})</span>}
                            </td>
                            <td className={`${td} text-slate-600`}>{b.repName || '-'}</td>
                            <td className={`${td} text-right font-mono text-slate-500`}>{b.returnAmount > 0 ? `-${formatMoney(b.returnAmount)}` : '-'}</td>
                            <td className={`${td} text-right font-mono font-bold text-slate-900 whitespace-nowrap`}>{formatMoney(b.netTotal)}</td>
                            <td className={`${td} text-right font-mono text-emerald-700 whitespace-nowrap`}>{formatMoney(b.cash)}</td>
                            <td className={`${td} text-right font-mono text-amber-700 whitespace-nowrap`}>{b.credit > 0.009 ? formatMoney(b.credit) : '-'}</td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot className="bg-slate-50 border-t border-slate-200 font-bold">
                        <tr>
                          <td className={`${td} text-slate-800`} colSpan={4}>Total</td>
                          <td className={`${td} text-right font-mono text-slate-600`}>{(() => { const r = d.bills.reduce((s, b) => s + b.returnAmount, 0); return r > 0.009 ? `-${formatMoney(r)}` : '-'; })()}</td>
                          <td className={`${td} text-right font-mono text-slate-900`}>{formatMoney(d.bills.reduce((s, b) => s + b.netTotal, 0))}</td>
                          <td className={`${td} text-right font-mono text-emerald-700`}>{formatMoney(d.bills.reduce((s, b) => s + b.cash, 0))}</td>
                          <td className={`${td} text-right font-mono text-amber-700`}>{formatMoney(d.bills.reduce((s, b) => s + b.credit, 0))}</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                )}
              </section>

              {/* Returns */}
              {d.returns.length > 0 && (
                <section>
                  <SectionTitle icon={<RotateCcw className="w-3.5 h-3.5 text-slate-500" />}>Customer Returns ({d.returns.length})</SectionTitle>
                  <div className="border border-slate-200 rounded-xl overflow-x-auto">
                    <table className="w-full text-xs min-w-[640px]">
                      <thead className="bg-slate-50 border-b border-slate-100">
                        <tr>
                          <th className={`${th} text-left`}>Product</th>
                          <th className={`${th} text-left`}>Customer / Bill</th>
                          <th className={`${th} text-left`}>Type</th>
                          <th className={`${th} text-right`}>Qty</th>
                          <th className={`${th} text-right`}>Value</th>
                        </tr>
                      </thead>
                      <tbody>
                        {d.returns.map((r) => (
                          <tr key={r.id} className="border-b border-slate-50 last:border-0">
                            <td className={`${td} text-slate-800`}>
                              {r.productName}
                              {r.reason && <div className="text-[10px] text-slate-400">{r.reason}</div>}
                            </td>
                            <td className={`${td} text-slate-600`}>
                              {r.customerName}
                              {r.billNumber && <span className="text-slate-400 font-mono"> • #{r.billNumber}</span>}
                            </td>
                            <td className={td}>
                              <span
                                className={`text-[10px] font-bold px-1.5 py-0.5 rounded-md ${
                                  r.returnType === 'RESALE' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
                                }`}
                              >
                                {r.returnType === 'RESALE' ? 'Resale' : 'Damage'}
                              </span>
                            </td>
                            <td className={`${td} text-right font-mono`}>{r.quantity} <span className="text-slate-400">{r.unit}</span></td>
                            <td className={`${td} text-right font-mono font-bold whitespace-nowrap`}>{formatMoney(r.total)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {/* Collections */}
              {d.collections.length > 0 && (
                <section>
                  <SectionTitle icon={<Banknote className="w-3.5 h-3.5 text-slate-500" />}>Old Dues Collected ({d.collections.length})</SectionTitle>
                  <div className="border border-slate-200 rounded-xl overflow-x-auto">
                    <table className="w-full text-xs min-w-[520px]">
                      <thead className="bg-slate-50 border-b border-slate-100">
                        <tr>
                          <th className={`${th} text-left`}>Receipt #</th>
                          <th className={`${th} text-left`}>Customer</th>
                          <th className={`${th} text-left`}>Method</th>
                          <th className={`${th} text-right`}>Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {d.collections.map((c) => (
                          <tr key={c.id} className="border-b border-slate-50 last:border-0">
                            <td className={`${td} font-mono text-slate-700`}>{c.receiptNumber}</td>
                            <td className={`${td} text-slate-800`}>{c.customerName}</td>
                            <td className={`${td} text-slate-600`}>{c.paymentMethod.replace('_', ' ')}{c.chequeNumber ? ` #${c.chequeNumber}` : ''}</td>
                            <td className={`${td} text-right font-mono font-bold whitespace-nowrap`}>{formatMoney(c.amount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {/* Expenses */}
              {d.expenses.length > 0 && (
                <section>
                  <SectionTitle icon={<Fuel className="w-3.5 h-3.5 text-slate-500" />}>Trip Expenses ({d.expenses.length})</SectionTitle>
                  <div className="border border-slate-200 rounded-xl overflow-x-auto">
                    <table className="w-full text-xs min-w-[480px]">
                      <thead className="bg-slate-50 border-b border-slate-100">
                        <tr>
                          <th className={`${th} text-left`}>Category</th>
                          <th className={`${th} text-left`}>Description</th>
                          <th className={`${th} text-right`}>Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {d.expenses.map((e) => (
                          <tr key={e.id} className="border-b border-slate-50 last:border-0">
                            <td className={`${td} text-slate-600`}>{e.category.replace(/_/g, ' ')}</td>
                            <td className={`${td} text-slate-800`}>{e.title}</td>
                            <td className={`${td} text-right font-mono font-bold whitespace-nowrap`}>{formatMoney(e.amount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {d.notes && (
                <section>
                  <SectionTitle icon={null}>Notes</SectionTitle>
                  <p className="text-xs text-slate-700 whitespace-pre-wrap bg-slate-50 border border-slate-200 rounded-xl p-3">{d.notes}</p>
                </section>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

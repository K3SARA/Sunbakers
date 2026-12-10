import React, { useMemo } from 'react';
import { CreditCard, Printer, RotateCcw, UserRound, Users } from 'lucide-react';
import { printReport, fmtDate } from '../utils/reportPrint';
import { RepDetailReport } from '../types';
import { useCurrency } from '../context/CurrencyContext';

interface RepCreditReturnsPanelProps {
  reps: { id: string; fullName: string }[];
  selectedRepId: string;
  onSelectRep: (repId: string) => void;
  detail: RepDetailReport | null;
  loading: boolean;
  periodLabel: string;
}

const fmtDay = (d?: string | null) =>
  d ? new Date(d).toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' }) : '';

export const RepCreditReturnsPanel: React.FC<RepCreditReturnsPanelProps> = ({
  reps,
  selectedRepId,
  onSelectRep,
  detail,
  loading,
  periodLabel
}) => {
  const { formatMoney } = useCurrency();
  const showDetail = !!selectedRepId && !!detail && detail.rep.id === selectedRepId;

  // One row per customer: their credit bills from this rep in the period, totalled
  const customerSummary = useMemo(() => {
    if (!detail) return [];
    const map = new Map<string, {
      key: string; name: string; code: string; phone: string;
      bills: number; billed: number; paid: number; due: number; oldest: string; latest: string;
    }>();
    for (const b of detail.creditBills) {
      const key = `${b.customerCode || ''}|${b.customerName}`;
      const row = map.get(key) || {
        key, name: b.customerName, code: b.customerCode || '', phone: b.customerPhone || '',
        bills: 0, billed: 0, paid: 0, due: 0, oldest: b.createdAt, latest: b.createdAt
      };
      row.bills += 1;
      row.billed += b.netTotal || 0;
      row.paid += b.paidAmount || 0;
      row.due += b.balance || 0;
      if (!row.phone && b.customerPhone) row.phone = b.customerPhone;
      if (new Date(b.createdAt) < new Date(row.oldest)) row.oldest = b.createdAt;
      if (new Date(b.createdAt) > new Date(row.latest)) row.latest = b.createdAt;
      map.set(key, row);
    }
    return Array.from(map.values()).sort((a, b) => b.due - a.due);
  }, [detail]);

  const handlePrintCustomers = () => {
    if (!detail) return;
    const m = (v?: number | null) => formatMoney(v || 0);
    const t = detail.creditTotals;
    printReport({
      title: `Credited Customers — ${detail.rep.fullName}`,
      subtitle: `Period: ${periodLabel}`,
      jobName: `Credited Customers - ${detail.rep.fullName} - ${periodLabel}`,
      orientation: 'portrait',
      summary: [
        { label: 'Sales Rep', value: detail.rep.fullName },
        { label: 'Customers', value: customerSummary.length },
        { label: 'Credit Bills', value: t.bills },
        { label: 'Billed', value: m(t.billed) },
        { label: 'Paid', value: m(t.paid) },
        { label: 'Outstanding', value: m(t.balance) }
      ],
      tables: [{
        title: 'Customer-wise credit summary',
        columns: [
          { label: '#' }, { label: 'Customer' }, { label: 'Phone' }, { label: 'Bills', align: 'right' },
          { label: 'Bill Dates' }, { label: 'Billed', align: 'right' }, { label: 'Paid', align: 'right' }, { label: 'Due', align: 'right' }
        ],
        rows: customerSummary.map((c, i) => [
          String(i + 1),
          `${c.name}${c.code ? ` (${c.code})` : ''}`,
          c.phone || '-',
          String(c.bills),
          c.oldest === c.latest ? fmtDate(c.oldest) : `${fmtDate(c.oldest)} – ${fmtDate(c.latest)}`,
          m(c.billed),
          m(c.paid),
          m(c.due)
        ]),
        footer: ['', 'Total', '', String(t.bills), '', m(t.billed), m(t.paid), m(t.balance)],
        emptyText: 'No credit customers in this period'
      }]
    });
  };

  // Clean A4 document of this rep's credit bills, item by item
  const handlePrintCredit = () => {
    if (!detail) return;
    const m = (v?: number | null) => formatMoney(v || 0);
    const t = detail.creditTotals;
    printReport({
      title: `Items Sold on Credit — ${detail.rep.fullName}`,
      subtitle: `Period: ${periodLabel}`,
      jobName: `Credit Items - ${detail.rep.fullName} - ${periodLabel}`,
      orientation: 'portrait',
      summary: [
        { label: 'Sales Rep', value: detail.rep.fullName },
        { label: 'Credit Bills', value: t.bills },
        { label: 'Billed', value: m(t.billed) },
        { label: 'Paid', value: m(t.paid) },
        { label: 'Outstanding', value: m(t.balance) }
      ],
      tables: detail.creditBills.map((b) => ({
        title: `Bill #${b.billNumber} • ${fmtDate(b.createdAt)} • ${b.customerName}${b.customerCode ? ` (${b.customerCode})` : ''}${b.customerPhone ? ` • ${b.customerPhone}` : ''} • ${b.paymentStatus === 'PARTIAL' ? 'Part-paid' : 'Unpaid'}`,
        columns: [
          { label: 'Item' }, { label: 'Qty', align: 'right' }, { label: 'Rate', align: 'right' }, { label: 'Amount', align: 'right' }
        ],
        rows: [
          ...b.items.map((it) => [
            `${it.productName}${it.sku ? ` (${it.sku})` : ''}`,
            `${it.quantity}${it.freeQuantity > 0 ? ` +${it.freeQuantity} free` : ''} ${it.unit}`.trim(),
            m(it.unitPrice),
            m(it.lineTotal)
          ]),
          ...(b.returnAmount > 0 ? [['Less: returns on this bill', '', '', `-${m(b.returnAmount)}`]] : [])
        ],
        footer: [`Bill ${m(b.netTotal)}  •  Paid ${m(b.paidAmount)}`, '', 'Due', m(b.balance)],
        emptyText: 'No items'
      })),
    });
  };

  return (
    <div className="bg-white border border-slate-200/80 rounded-2xl overflow-hidden shadow-2xs">
      <div className="px-5 py-3.5 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 bg-slate-50/50">
        <div>
          <span className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
            <UserRound className="w-3.5 h-3.5 text-blue-600" />
            Rep Credit Items &amp; Returns
          </span>
          <p className="text-[11px] text-slate-500 mt-0.5">
            Items sold on credit and return items deducted from the selected rep • {periodLabel}
          </p>
        </div>
        <select
          value={selectedRepId}
          onChange={(e) => onSelectRep(e.target.value)}
          className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 min-w-[200px] cursor-pointer"
        >
          <option value="">Select a rep…</option>
          {reps.map((r) => (
            <option key={r.id} value={r.id}>{r.fullName}</option>
          ))}
        </select>
      </div>

      {!selectedRepId ? (
        <div className="py-8 text-center text-xs text-slate-400 font-semibold">
          Select a rep to see their credit bills and the returns deducted from them.
        </div>
      ) : loading && !showDetail ? (
        <div className="py-8 text-center text-xs text-slate-400 font-semibold">Loading…</div>
      ) : !showDetail ? (
        <div className="py-8 text-center text-xs text-rose-500 font-semibold">Could not load this rep's details.</div>
      ) : (
        <div className="p-4 sm:p-5 space-y-6">
          {/* Totals */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="p-3 rounded-xl border border-slate-200 bg-slate-50/60">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Credit Bills</div>
              <div className="text-lg font-bold text-slate-900">{detail!.creditTotals.bills}</div>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 bg-slate-50/60">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Credit Outstanding</div>
              <div className="text-lg font-bold text-slate-900">{formatMoney(detail!.creditTotals.balance)}</div>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 bg-slate-50/60">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Return Items</div>
              <div className="text-lg font-bold text-slate-900">{detail!.returnTotals.quantity}</div>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 bg-slate-50/60">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Returns Deducted</div>
              <div className="text-lg font-bold text-slate-900">-{formatMoney(detail!.returnTotals.value)}</div>
            </div>
          </div>

          {/* Credited customers (one row per customer) */}
          <section>
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5 text-slate-500" />
                Credited Customers ({customerSummary.length})
              </h4>
              {customerSummary.length > 0 && (
                <button
                  type="button"
                  onClick={handlePrintCustomers}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-2xs transition cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  Print
                </button>
              )}
            </div>
            {customerSummary.length === 0 ? (
              <p className="text-xs text-slate-400 font-medium py-3">No customers on credit in this period.</p>
            ) : (
              <div className="border border-slate-200 rounded-xl overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-wider text-slate-400 bg-slate-50 border-b border-slate-100">
                      <th className="text-left font-bold py-2 px-3.5">Customer</th>
                      <th className="text-left font-bold py-2 px-3.5">Phone</th>
                      <th className="text-right font-bold py-2 px-3.5">Bills</th>
                      <th className="text-left font-bold py-2 px-3.5">Bill Dates</th>
                      <th className="text-right font-bold py-2 px-3.5">Billed</th>
                      <th className="text-right font-bold py-2 px-3.5">Paid</th>
                      <th className="text-right font-bold py-2 px-3.5">Due</th>
                    </tr>
                  </thead>
                  <tbody>
                    {customerSummary.map((c) => (
                      <tr key={c.key} className="border-b border-slate-50 last:border-0">
                        <td className="py-1.5 px-3.5 text-slate-800 font-semibold">
                          {c.name}
                          {c.code && <span className="text-slate-400 font-normal"> ({c.code})</span>}
                        </td>
                        <td className="py-1.5 px-3.5 text-slate-600 whitespace-nowrap">{c.phone || '-'}</td>
                        <td className="py-1.5 px-3.5 text-right text-slate-700">{c.bills}</td>
                        <td className="py-1.5 px-3.5 text-slate-500 whitespace-nowrap">
                          {c.oldest === c.latest ? fmtDay(c.oldest) : `${fmtDay(c.oldest)} – ${fmtDay(c.latest)}`}
                        </td>
                        <td className="py-1.5 px-3.5 text-right text-slate-700">{formatMoney(c.billed)}</td>
                        <td className="py-1.5 px-3.5 text-right text-slate-700">{formatMoney(c.paid)}</td>
                        <td className="py-1.5 px-3.5 text-right font-bold text-slate-900">{formatMoney(c.due)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="bg-slate-50 border-t border-slate-200 font-bold">
                      <td className="py-2 px-3.5 text-slate-800" colSpan={2}>Total</td>
                      <td className="py-2 px-3.5 text-right text-slate-800">{detail!.creditTotals.bills}</td>
                      <td />
                      <td className="py-2 px-3.5 text-right text-slate-800">{formatMoney(detail!.creditTotals.billed)}</td>
                      <td className="py-2 px-3.5 text-right text-slate-800">{formatMoney(detail!.creditTotals.paid)}</td>
                      <td className="py-2 px-3.5 text-right text-slate-900">{formatMoney(detail!.creditTotals.balance)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </section>

          {/* 1. Items sold on credit */}
          <section>
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                <CreditCard className="w-3.5 h-3.5 text-slate-500" />
                Items Sold on Credit ({detail!.creditBills.length} bills)
              </h4>
              {detail!.creditBills.length > 0 && (
                <button
                  type="button"
                  onClick={handlePrintCredit}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-2xs transition cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  Print
                </button>
              )}
            </div>
            {detail!.creditBills.length === 0 ? (
              <p className="text-xs text-slate-400 font-medium py-3">No unpaid or part-paid bills in this period.</p>
            ) : (
              <div className="space-y-2.5">
                {detail!.creditBills.map((b) => (
                  <div key={b.orderId} className="border border-slate-200 rounded-xl overflow-hidden">
                    <div className="px-3.5 py-2.5 bg-slate-50 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                      <div className="text-xs">
                        <span className="font-mono font-bold text-slate-900">#{b.billNumber}</span>
                        <span className="text-slate-400 mx-1.5">•</span>
                        <span className="text-slate-500">{fmtDay(b.createdAt)}</span>
                        <span className="text-slate-400 mx-1.5">•</span>
                        <span className="font-semibold text-slate-800">{b.customerName}</span>
                        {b.customerCode && <span className="text-slate-400"> ({b.customerCode})</span>}
                      </div>
                      <div className="text-xs flex items-center gap-3">
                        <span className="text-slate-500">Bill {formatMoney(b.netTotal)}</span>
                        <span className="text-slate-500">Paid {formatMoney(b.paidAmount)}</span>
                        <span className="font-bold text-slate-900">Due {formatMoney(b.balance)}</span>
                        <span className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${
                          b.paymentStatus === 'PARTIAL'
                            ? 'bg-amber-50 text-amber-700 border-amber-200'
                            : 'bg-slate-100 text-slate-700 border-slate-200'
                        }`}>
                          {b.paymentStatus === 'PARTIAL' ? 'Part-paid' : 'Unpaid'}
                        </span>
                      </div>
                    </div>
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-[10px] uppercase tracking-wider text-slate-400 border-b border-slate-100">
                          <th className="text-left font-bold py-1.5 px-3.5">Item</th>
                          <th className="text-right font-bold py-1.5 px-3.5">Qty</th>
                          <th className="text-right font-bold py-1.5 px-3.5">Rate</th>
                          <th className="text-right font-bold py-1.5 px-3.5">Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {b.items.map((it, idx) => (
                          <tr key={idx} className="border-b border-slate-50 last:border-0">
                            <td className="py-1.5 px-3.5 text-slate-800">
                              {it.productName}
                              {it.sku && <span className="text-slate-400"> ({it.sku})</span>}
                            </td>
                            <td className="py-1.5 px-3.5 text-right text-slate-700 whitespace-nowrap">
                              {it.quantity} {it.unit}
                              {it.freeQuantity > 0 && <span className="text-slate-400"> +{it.freeQuantity} free</span>}
                            </td>
                            <td className="py-1.5 px-3.5 text-right text-slate-700">{formatMoney(it.unitPrice)}</td>
                            <td className="py-1.5 px-3.5 text-right font-semibold text-slate-900">{formatMoney(it.lineTotal)}</td>
                          </tr>
                        ))}
                        {b.returnAmount > 0 && (
                          <tr>
                            <td colSpan={3} className="py-1.5 px-3.5 text-right text-slate-500">Returns on this bill</td>
                            <td className="py-1.5 px-3.5 text-right font-semibold text-slate-700">-{formatMoney(b.returnAmount)}</td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 2. Returns deducted from this rep */}
          <section>
            <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5 mb-2.5">
              <RotateCcw className="w-3.5 h-3.5 text-slate-500" />
              Return Items Deducted from This Rep ({detail!.returnItems.length})
            </h4>
            {detail!.returnItems.length === 0 ? (
              <p className="text-xs text-slate-400 font-medium py-3">No returns deducted from this rep in this period.</p>
            ) : (
              <div className="overflow-x-auto border border-slate-200 rounded-xl">
                <table className="w-full text-xs min-w-[760px]">
                  <thead className="bg-slate-50">
                    <tr className="text-[10px] uppercase tracking-wider text-slate-500 border-b border-slate-200">
                      <th className="text-left font-bold py-2 px-3">Date</th>
                      <th className="text-left font-bold py-2 px-3">Customer</th>
                      <th className="text-left font-bold py-2 px-3">Item</th>
                      <th className="text-right font-bold py-2 px-3">Qty</th>
                      <th className="text-right font-bold py-2 px-3">Rate</th>
                      <th className="text-right font-bold py-2 px-3">Value</th>
                      <th className="text-left font-bold py-2 px-3">Type</th>
                      <th className="text-left font-bold py-2 px-3">Original Bill</th>
                      <th className="text-left font-bold py-2 px-3">Collected On</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail!.returnItems.map((r) => (
                      <tr key={r.id} className="border-b border-slate-100 last:border-0">
                        <td className="py-2 px-3 text-slate-600 whitespace-nowrap">{fmtDay(r.createdAt)}</td>
                        <td className="py-2 px-3 text-slate-800 font-semibold">{r.customerName}</td>
                        <td className="py-2 px-3 text-slate-800">
                          {r.productName}
                          {r.reason && <div className="text-[10px] text-slate-400">{r.reason}</div>}
                        </td>
                        <td className="py-2 px-3 text-right text-slate-700 whitespace-nowrap">{r.quantity} {r.unit}</td>
                        <td className="py-2 px-3 text-right text-slate-700">{formatMoney(r.unitPrice)}</td>
                        <td className="py-2 px-3 text-right font-semibold text-slate-900">-{formatMoney(r.total)}</td>
                        <td className="py-2 px-3">
                          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${
                            r.returnType === 'RESALE'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-rose-50 text-rose-700 border-rose-200'
                          }`}>
                            {r.returnType === 'RESALE' ? 'Good' : 'Damaged'}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-slate-700 whitespace-nowrap">
                          {r.sourceBillNumber ? (
                            <>
                              <span className="font-mono">#{r.sourceBillNumber}</span>
                              <div className="text-[10px] text-slate-400">{fmtDay(r.sourceBillDate)}</div>
                            </>
                          ) : (
                            <span className="text-slate-400">Older paper bill</span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-slate-700 whitespace-nowrap">
                          <span className="font-mono">#{r.collectedBillNumber}</span>
                          {r.collectedByName && <div className="text-[10px] text-slate-400">by {r.collectedByName}</div>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-slate-50 border-t border-slate-200">
                    <tr className="font-bold text-slate-900">
                      <td colSpan={3} className="py-2 px-3">Total</td>
                      <td className="py-2 px-3 text-right">{detail!.returnTotals.quantity}</td>
                      <td />
                      <td className="py-2 px-3 text-right">-{formatMoney(detail!.returnTotals.value)}</td>
                      <td colSpan={3} />
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
};

export default RepCreditReturnsPanel;

import React, { forwardRef, useImperativeHandle, useMemo, useState } from 'react';
import { Banknote, Building2, FileCheck2, Printer, Receipt, Search, Wallet } from 'lucide-react';
import { printReport } from '../utils/reportPrint';
import { useCurrency } from '../context/CurrencyContext';
import { PaymentReceivedEntry, PaymentsReceivedReport } from '../types';

export interface PaymentsReceivedPanelHandle {
  print: () => void;
  exportCsv: () => void;
}

interface PaymentsReceivedPanelProps {
  data: PaymentsReceivedReport | null;
  loading: boolean;
  periodLabel: string;
}

type SourceFilter = 'ALL' | 'COLLECTION' | 'BILL';

const methodLabel = (m: string) =>
  m === 'BANK_TRANSFER' ? 'Bank Transfer' : m === 'CHEQUE' ? 'Cheque' : m === 'CASH' ? 'Cash' : m.replace(/_/g, ' ');

const chequeStatusLabel = (s: string) =>
  s === 'PENDING' ? 'In hand' : s === 'DEPOSITED' ? 'Deposited' : s === 'CLEARED' ? 'Cleared' : s === 'BOUNCED' ? 'Bounced' : s;

const isBounced = (e: PaymentReceivedEntry) => e.method === 'CHEQUE' && e.chequeStatus === 'BOUNCED';

const fmtDateTime = (d: string) =>
  new Date(d).toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

export const PaymentsReceivedPanel = forwardRef<PaymentsReceivedPanelHandle, PaymentsReceivedPanelProps>(
  ({ data, loading, periodLabel }, ref) => {
    const { formatMoney } = useCurrency();
    const [search, setSearch] = useState('');
    const [method, setMethod] = useState('ALL');
    const [source, setSource] = useState<SourceFilter>('ALL');
    const [collector, setCollector] = useState('ALL');

    const entries = data?.entries || [];
    const methods = useMemo(() => Array.from(new Set(entries.map((e) => e.method))).sort(), [entries]);
    const collectors = useMemo(
      () => Array.from(new Set(entries.map((e) => e.collectedBy).filter(Boolean))).sort((a, b) => a.localeCompare(b)),
      [entries]
    );

    const filtered = useMemo(() => {
      const q = search.trim().toLowerCase();
      return entries.filter(
        (e) =>
          (method === 'ALL' || e.method === method) &&
          (source === 'ALL' || e.kind === source) &&
          (collector === 'ALL' || e.collectedBy === collector) &&
          (!q ||
            e.customerName.toLowerCase().includes(q) ||
            e.customerCode.toLowerCase().includes(q) ||
            e.reference.toLowerCase().includes(q) ||
            e.chequeNumber.toLowerCase().includes(q) ||
            e.routeName.toLowerCase().includes(q) ||
            e.appliedTo.some((b) => b.toLowerCase().includes(q)))
      );
    }, [entries, search, method, source, collector]);

    // Bounced cheques are listed but not counted as money received
    const totals = useMemo(() => {
      const counted = filtered.filter((e) => !isBounced(e));
      const sumBy = (fn: (e: PaymentReceivedEntry) => boolean) => counted.filter(fn).reduce((s, e) => s + e.amount, 0);
      return {
        total: counted.reduce((s, e) => s + e.amount, 0),
        count: counted.length,
        cash: sumBy((e) => e.method === 'CASH'),
        cheque: sumBy((e) => e.method === 'CHEQUE'),
        bank: sumBy((e) => e.method === 'BANK_TRANSFER'),
        other: sumBy((e) => !['CASH', 'CHEQUE', 'BANK_TRANSFER'].includes(e.method)),
        collections: sumBy((e) => e.kind === 'COLLECTION'),
        atBilling: sumBy((e) => e.kind === 'BILL'),
        bouncedCount: filtered.length - counted.length,
        bounced: filtered.filter(isBounced).reduce((s, e) => s + e.amount, 0)
      };
    }, [filtered]);

    // Who collected what (rep / driver / staff)
    const byCollector = useMemo(() => {
      const map = new Map<string, { name: string; count: number; cash: number; cheque: number; bank: number; total: number }>();
      filtered.filter((e) => !isBounced(e)).forEach((e) => {
        const name = e.collectedBy || 'Not recorded';
        const row = map.get(name) || { name, count: 0, cash: 0, cheque: 0, bank: 0, total: 0 };
        row.count += 1;
        row.total += e.amount;
        if (e.method === 'CASH') row.cash += e.amount;
        else if (e.method === 'CHEQUE') row.cheque += e.amount;
        else if (e.method === 'BANK_TRANSFER') row.bank += e.amount;
        map.set(name, row);
      });
      return Array.from(map.values()).sort((a, b) => b.total - a.total);
    }, [filtered]);

    const filterNote = [
      method !== 'ALL' ? `Method: ${methodLabel(method)}` : '',
      source === 'COLLECTION' ? 'Collections only' : source === 'BILL' ? 'At billing only' : '',
      collector !== 'ALL' ? `Collected by: ${collector}` : '',
      search.trim() ? `Search: "${search.trim()}"` : ''
    ].filter(Boolean);

    const methodCell = (e: PaymentReceivedEntry) =>
      e.method === 'CHEQUE'
        ? `Cheque${e.chequeNumber ? ` #${e.chequeNumber}` : ''}${e.bankName ? ` (${e.bankName})` : ''} - ${chequeStatusLabel(e.chequeStatus)}`
        : methodLabel(e.method);

    const print = () => {
      const m = (v?: number | null) => formatMoney(v || 0);
      printReport({
        title: 'Payments Received',
        subtitle: `Period: ${periodLabel}${filterNote.length ? ` • ${filterNote.join(' • ')}` : ''}`,
        jobName: `Payments Received - ${periodLabel}`,
        orientation: 'landscape',
        summary: [
          { label: 'Total Received', value: m(totals.total) },
          { label: 'Payments', value: totals.count },
          { label: 'Cash', value: m(totals.cash) },
          { label: 'Cheque', value: m(totals.cheque) },
          { label: 'Bank Transfer', value: m(totals.bank) },
          ...(totals.other > 0 ? [{ label: 'Other', value: m(totals.other) }] : []),
          { label: 'Credit Collections', value: m(totals.collections) },
          { label: 'Paid at Billing', value: m(totals.atBilling) },
          ...(totals.bouncedCount > 0 ? [{ label: `Bounced (${totals.bouncedCount}, not counted)`, value: m(totals.bounced) }] : [])
        ],
        tables: [
          {
            title: `Payments (${filtered.length})`,
            columns: [
              { label: '#' }, { label: 'Date' }, { label: 'Receipt / Bill' }, { label: 'Type' }, { label: 'Customer' },
              { label: 'Route' }, { label: 'Method' }, { label: 'Collected By' }, { label: 'Applied To' }, { label: 'Amount', align: 'right' }
            ],
            rows: filtered.map((e, i) => [
              String(i + 1),
              fmtDateTime(e.date),
              e.reference,
              e.kind === 'BILL' ? 'At billing' : 'Collection',
              `${e.customerName}${e.customerCode ? ` (${e.customerCode})` : ''}`,
              e.routeName || '-',
              methodCell(e),
              `${e.collectedBy || '-'}${e.vehicleNumber ? ` / ${e.vehicleNumber}` : ''}`,
              e.kind === 'BILL' ? '-' : e.appliedTo.join(', ') || 'On account',
              isBounced(e) ? `(${m(e.amount)})` : m(e.amount)
            ]),
            footer: ['', '', '', '', 'Total received', '', '', '', '', m(totals.total)],
            note: totals.bouncedCount > 0 ? 'Bounced cheques are shown in brackets and are not included in the total.' : undefined,
            emptyText: 'No payments received in this period.'
          },
          {
            title: 'By collector',
            columns: [
              { label: 'Collected By' }, { label: 'Payments', align: 'right' }, { label: 'Cash', align: 'right' },
              { label: 'Cheque', align: 'right' }, { label: 'Bank', align: 'right' }, { label: 'Total', align: 'right' }
            ],
            rows: byCollector.map((c) => [c.name, String(c.count), m(c.cash), m(c.cheque), m(c.bank), m(c.total)]),
            footer: ['Total', String(totals.count), m(totals.cash), m(totals.cheque), m(totals.bank), m(totals.total)]
          }
        ]
      });
    };

    const exportCsv = () => {
      const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const lines = [
        ['Date', 'Receipt / Bill', 'Type', 'Customer Code', 'Customer', 'Route', 'Method', 'Cheque #', 'Bank', 'Cheque Status', 'Collected By', 'Lorry', 'Applied To', 'Amount'].join(','),
        ...filtered.map((e) =>
          [
            new Date(e.date).toLocaleString(), e.reference, e.kind === 'BILL' ? 'At billing' : 'Collection', e.customerCode, e.customerName,
            e.routeName, methodLabel(e.method), e.chequeNumber, e.bankName, e.chequeStatus ? chequeStatusLabel(e.chequeStatus) : '',
            e.collectedBy, e.vehicleNumber, e.appliedTo.join(' '), e.amount
          ].map(esc).join(',')
        )
      ];
      const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `payments_received_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    };

    useImperativeHandle(ref, () => ({ print, exportCsv }));

    const Stat: React.FC<{ icon: React.ReactNode; label: string; value: string; sub?: string; tone?: string }> = ({ icon, label, value, sub, tone = 'text-slate-900' }) => (
      <div className="p-3 rounded-xl border border-slate-200 bg-slate-50/60">
        <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1">{icon}{label}</div>
        <div className={`text-base font-bold font-mono ${tone}`}>{value}</div>
        {sub && <div className="text-[10px] text-slate-400 mt-0.5">{sub}</div>}
      </div>
    );

    if (loading && !data) return <div className="py-10 text-center text-xs text-slate-400 font-semibold">Loading…</div>;

    return (
      <div className="space-y-5">
        {/* Totals */}
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-2.5">
          <Stat icon={<Wallet className="w-3 h-3 text-slate-400" />} label="Total Received" value={formatMoney(totals.total)} sub={`${totals.count} payments`} />
          <Stat icon={<Banknote className="w-3 h-3 text-emerald-600" />} label="Cash" value={formatMoney(totals.cash)} tone="text-emerald-700" />
          <Stat icon={<FileCheck2 className="w-3 h-3 text-blue-600" />} label="Cheque" value={formatMoney(totals.cheque)} tone="text-blue-700"
            sub={totals.bouncedCount > 0 ? `${totals.bouncedCount} bounced (${formatMoney(totals.bounced)}) not counted` : undefined} />
          <Stat icon={<Building2 className="w-3 h-3 text-violet-600" />} label="Bank Transfer" value={formatMoney(totals.bank)} tone="text-violet-700" />
          <Stat icon={<Receipt className="w-3 h-3 text-slate-400" />} label="Collections / At Billing"
            value={formatMoney(totals.collections)} sub={`+ ${formatMoney(totals.atBilling)} paid at billing`} />
        </div>

        {/* Filters */}
        <div className="flex flex-col md:flex-row gap-2 print:hidden">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search customer, receipt, bill, cheque # or route…"
              className="w-full pl-8 pr-3 py-2 bg-white border border-slate-200 rounded-xl text-xs focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>
          <select value={source} onChange={(e) => setSource(e.target.value as SourceFilter)}
            className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer">
            <option value="ALL">All payments</option>
            <option value="COLLECTION">Credit collections only</option>
            <option value="BILL">Paid at billing only</option>
          </select>
          <select value={method} onChange={(e) => setMethod(e.target.value)}
            className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer">
            <option value="ALL">All methods</option>
            {methods.map((m) => <option key={m} value={m}>{methodLabel(m)}</option>)}
          </select>
          <select value={collector} onChange={(e) => setCollector(e.target.value)}
            className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer md:max-w-[200px]">
            <option value="ALL">Everyone</option>
            {collectors.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <button type="button" onClick={print} disabled={filtered.length === 0}
            className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-xs font-semibold shadow-2xs transition cursor-pointer">
            <Printer className="w-3.5 h-3.5" />
            Print A4
          </button>
        </div>

        {/* Payments list */}
        <div className="border border-slate-200 rounded-xl overflow-x-auto">
          <table className="w-full text-xs min-w-[980px]">
            <thead className="bg-slate-50 border-b border-slate-100">
              <tr className="text-[10px] uppercase tracking-wider text-slate-400">
                <th className="text-left font-bold py-2.5 px-3">Date</th>
                <th className="text-left font-bold py-2.5 px-3">Receipt / Bill</th>
                <th className="text-left font-bold py-2.5 px-3">Customer</th>
                <th className="text-left font-bold py-2.5 px-3">Route</th>
                <th className="text-left font-bold py-2.5 px-3">Method</th>
                <th className="text-left font-bold py-2.5 px-3">Collected By</th>
                <th className="text-left font-bold py-2.5 px-3">Applied To</th>
                <th className="text-right font-bold py-2.5 px-3">Amount</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr><td colSpan={8} className="py-8 text-center text-slate-400">No payments received in this period.</td></tr>
              ) : (
                filtered.map((e) => {
                  const bounced = isBounced(e);
                  return (
                    <tr key={`${e.kind}-${e.id}`} className={`border-b border-slate-50 last:border-0 hover:bg-slate-50/60 ${bounced ? 'opacity-60' : ''}`}>
                      <td className="py-2 px-3 text-slate-500 whitespace-nowrap">{fmtDateTime(e.date)}</td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <span className="font-mono font-semibold text-slate-800">{e.reference}</span>
                        <span className={`ml-1.5 text-[10px] font-bold px-1.5 py-0.5 rounded-md ${e.kind === 'BILL' ? 'bg-slate-100 text-slate-600' : 'bg-indigo-50 text-indigo-700'}`}>
                          {e.kind === 'BILL' ? 'At billing' : 'Collection'}
                        </span>
                      </td>
                      <td className="py-2 px-3 text-slate-800 font-semibold">
                        {e.customerName}
                        {e.customerCode && <span className="text-slate-400 font-normal"> ({e.customerCode})</span>}
                      </td>
                      <td className="py-2 px-3 text-slate-600">{e.routeName || '-'}</td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <span className={`font-semibold ${e.method === 'CASH' ? 'text-emerald-700' : e.method === 'CHEQUE' ? 'text-blue-700' : 'text-violet-700'}`}>
                          {methodLabel(e.method)}
                        </span>
                        {e.method === 'CHEQUE' && (
                          <div className="text-[10px] text-slate-500">
                            {e.chequeNumber && <span className="font-mono">#{e.chequeNumber}</span>}
                            {e.bankName && <> • {e.bankName}</>}
                            {' • '}
                            <span className={bounced ? 'text-rose-600 font-bold' : e.chequeStatus === 'CLEARED' ? 'text-emerald-600 font-semibold' : ''}>
                              {chequeStatusLabel(e.chequeStatus)}
                            </span>
                          </div>
                        )}
                      </td>
                      <td className="py-2 px-3 text-slate-600">
                        {e.collectedBy || '-'}
                        {e.vehicleNumber && <div className="text-[10px] text-slate-400">{e.vehicleNumber}</div>}
                      </td>
                      <td className="py-2 px-3 text-slate-500 font-mono text-[11px] max-w-[200px]">
                        {e.kind === 'BILL' ? '-' : e.appliedTo.length ? e.appliedTo.join(', ') : <span className="font-sans text-slate-400">On account</span>}
                      </td>
                      <td className={`py-2 px-3 text-right font-mono font-bold whitespace-nowrap ${bounced ? 'line-through text-rose-600' : 'text-slate-900'}`}>
                        {formatMoney(e.amount)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
            {filtered.length > 0 && (
              <tfoot>
                <tr className="bg-slate-50 border-t border-slate-200 font-bold">
                  <td colSpan={7} className="py-2.5 px-3 text-slate-800">
                    Total received{totals.bouncedCount > 0 && <span className="font-normal text-slate-500"> (excludes {totals.bouncedCount} bounced cheque{totals.bouncedCount > 1 ? 's' : ''})</span>}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono text-slate-900 whitespace-nowrap">{formatMoney(totals.total)}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>

        {/* By collector */}
        {byCollector.length > 0 && (
          <div>
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-600 mb-2">By collector</div>
            <div className="border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-xs min-w-[560px]">
                <thead className="bg-slate-50 border-b border-slate-100">
                  <tr className="text-[10px] uppercase tracking-wider text-slate-400">
                    <th className="text-left font-bold py-2 px-3">Collected By</th>
                    <th className="text-right font-bold py-2 px-3">Payments</th>
                    <th className="text-right font-bold py-2 px-3">Cash</th>
                    <th className="text-right font-bold py-2 px-3">Cheque</th>
                    <th className="text-right font-bold py-2 px-3">Bank</th>
                    <th className="text-right font-bold py-2 px-3">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {byCollector.map((c) => (
                    <tr key={c.name} className="border-b border-slate-50 last:border-0">
                      <td className="py-2 px-3 font-semibold text-slate-800">{c.name}</td>
                      <td className="py-2 px-3 text-right text-slate-600">{c.count}</td>
                      <td className="py-2 px-3 text-right font-mono text-emerald-700 whitespace-nowrap">{formatMoney(c.cash)}</td>
                      <td className="py-2 px-3 text-right font-mono text-blue-700 whitespace-nowrap">{formatMoney(c.cheque)}</td>
                      <td className="py-2 px-3 text-right font-mono text-violet-700 whitespace-nowrap">{formatMoney(c.bank)}</td>
                      <td className="py-2 px-3 text-right font-mono font-bold text-slate-900 whitespace-nowrap">{formatMoney(c.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <p className="text-[10px] text-slate-400">
          "At billing" is money taken on the bill when it was made (dated by the bill). "Collection" is a payment received later against credit (dated by the receipt).
          Bounced cheques are listed but not counted.
        </p>
      </div>
    );
  }
);
PaymentsReceivedPanel.displayName = 'PaymentsReceivedPanel';

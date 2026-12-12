import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Printer, RefreshCw, Search, Users } from 'lucide-react';
import { ReportService } from '../services/api';
import { printReport, fmtDate } from '../utils/reportPrint';
import { useCurrency } from '../context/CurrencyContext';
import { OutstandingAging, RouteCustomerOutstandingReport, RouteOutstandingCustomer, RouteOutstandingGroup } from '../types';

// Ageing buckets: one hue, light (recent) -> dark (oldest); opening balances in neutral gray
const AGING_BUCKETS: { key: keyof OutstandingAging; label: string; short: string; color: string }[] = [
  { key: 'd0_30', label: '0–30 days', short: '0–30', color: '#f9c39f' },
  { key: 'd31_60', label: '31–60 days', short: '31–60', color: '#f4935a' },
  { key: 'd61_90', label: '61–90 days', short: '61–90', color: '#dc5f1e' },
  { key: 'd90p', label: 'Over 90 days', short: '90+', color: '#9c3a0c' },
  { key: 'opening', label: 'Opening / other', short: 'Opening', color: '#a3a9b3' }
];

type SortKey = 'outstanding' | 'age' | 'name';

const fmtDay = (d?: string | null) =>
  d ? new Date(d).toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' }) : '-';

const AgingBar: React.FC<{ aging: OutstandingAging; total: number; formatMoney: (v: number) => string; height?: number }> = ({
  aging,
  total,
  formatMoney,
  height = 10
}) => {
  if (total <= 0) return <div className="w-full rounded-full bg-slate-100" style={{ height }} />;
  return (
    <div className="w-full flex gap-[2px] rounded-full overflow-hidden bg-white" style={{ height }}>
      {AGING_BUCKETS.map((b) => {
        const v = aging[b.key] || 0;
        if (v <= 0.009) return null;
        return (
          <div
            key={b.key}
            title={`${b.label}: ${formatMoney(v)} (${Math.round((v / total) * 100)}%)`}
            style={{ width: `${(v / total) * 100}%`, background: b.color, minWidth: 3 }}
            className="h-full first:rounded-l-full last:rounded-r-full"
          />
        );
      })}
    </div>
  );
};

export const RouteCustomerOutstandingPanel: React.FC = () => {
  const { formatMoney } = useCurrency();
  const [report, setReport] = useState<RouteCustomerOutstandingReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [routeFilter, setRouteFilter] = useState<string>('ALL');
  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('outstanding');
  const [overLimitOnly, setOverLimitOnly] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setReport(await ReportService.getRouteCustomerOutstanding());
    } catch (err: any) {
      setError(err?.response?.data?.error || err?.message || 'Failed to load outstanding customers.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const groupKey = (g: RouteOutstandingGroup) => g.id || 'none';

  // Apply route / search / over-limit filters and sorting; recompute each route's totals from what's shown
  const groups = useMemo(() => {
    if (!report) return [];
    const q = search.trim().toLowerCase();
    const sortFn = (a: RouteOutstandingCustomer, b: RouteOutstandingCustomer) =>
      sortKey === 'name'
        ? a.name.localeCompare(b.name)
        : sortKey === 'age'
          ? (b.daysOutstanding ?? -1) - (a.daysOutstanding ?? -1)
          : b.outstanding - a.outstanding;
    return report.routes
      .filter((g) => routeFilter === 'ALL' || groupKey(g) === routeFilter)
      .map((g) => {
        const customers = g.customers
          .filter((c) => !overLimitOnly || c.overLimit)
          .filter(
            (c) =>
              !q ||
              c.name.toLowerCase().includes(q) ||
              (c.code || '').toLowerCase().includes(q) ||
              (c.phone || '').toLowerCase().includes(q) ||
              (c.companyName || '').toLowerCase().includes(q)
          )
          .sort(sortFn);
        const aging: OutstandingAging = { d0_30: 0, d31_60: 0, d61_90: 0, d90p: 0, opening: 0 };
        customers.forEach((c) => AGING_BUCKETS.forEach((b) => (aging[b.key] += c.aging[b.key] || 0)));
        return {
          ...g,
          customers,
          aging,
          customersOwing: customers.length,
          totalOutstanding: customers.reduce((s, c) => s + c.outstanding, 0),
          unpaidBills: customers.reduce((s, c) => s + c.unpaidBills, 0),
          overLimitCount: customers.filter((c) => c.overLimit).length
        };
      });
  }, [report, routeFilter, search, sortKey, overLimitOnly]);

  const isFiltered = routeFilter !== 'ALL' || !!search.trim() || overLimitOnly;
  const visibleGroups = isFiltered ? groups.filter((g) => g.customers.length > 0) : groups;

  const totals = useMemo(() => {
    const aging: OutstandingAging = { d0_30: 0, d31_60: 0, d61_90: 0, d90p: 0, opening: 0 };
    groups.forEach((g) => AGING_BUCKETS.forEach((b) => (aging[b.key] += g.aging[b.key])));
    return {
      totalOutstanding: groups.reduce((s, g) => s + g.totalOutstanding, 0),
      customersOwing: groups.reduce((s, g) => s + g.customersOwing, 0),
      unpaidBills: groups.reduce((s, g) => s + g.unpaidBills, 0),
      overLimitCount: groups.reduce((s, g) => s + g.overLimitCount, 0),
      aging
    };
  }, [groups]);

  const toggle = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });
  const allExpanded = visibleGroups.length > 0 && visibleGroups.every((g) => expanded.has(groupKey(g)));
  const toggleAll = () =>
    setExpanded(allExpanded ? new Set() : new Set(visibleGroups.map(groupKey)));

  const handlePrint = () => {
    if (!report) return;
    const m = (v?: number | null) => formatMoney(v || 0);
    const filterBits = [
      routeFilter !== 'ALL' ? `Route: ${visibleGroups[0]?.name || ''}` : '',
      search.trim() ? `Search: "${search.trim()}"` : '',
      overLimitOnly ? 'Over credit limit only' : ''
    ].filter(Boolean);
    const printGroups = visibleGroups.filter((g) => g.customers.length > 0);
    const agingCells = (a: OutstandingAging) => AGING_BUCKETS.map((b) => (a[b.key] > 0.009 ? m(a[b.key]) : '-'));

    printReport({
      title: 'Customer Outstanding by Route',
      subtitle: `Current balances as at ${new Date().toLocaleString()}${filterBits.length ? ` • ${filterBits.join(' • ')}` : ''}`,
      jobName: `Customer Outstanding by Route - ${fmtDate(new Date().toISOString())}`,
      orientation: 'landscape',
      summary: [
        { label: 'Total Outstanding', value: m(totals.totalOutstanding) },
        { label: 'Customers Owing', value: totals.customersOwing },
        { label: 'Unpaid Bills', value: totals.unpaidBills },
        { label: 'Over Credit Limit', value: totals.overLimitCount },
        ...AGING_BUCKETS.map((b) => ({ label: b.label, value: m(totals.aging[b.key]) }))
      ],
      tables: [
        {
          title: 'Route summary',
          columns: [
            { label: 'Route' },
            { label: 'Owing / Outlets', align: 'right' },
            { label: 'Unpaid Bills', align: 'right' },
            ...AGING_BUCKETS.map((b) => ({ label: b.short, align: 'right' as const })),
            { label: 'Outstanding', align: 'right' },
            { label: 'Share', align: 'right' }
          ],
          rows: printGroups.map((g) => [
            `${g.code !== '-' ? `${g.code} ` : ''}${g.name}`,
            `${g.customersOwing} / ${g.customerCount}`,
            String(g.unpaidBills),
            ...agingCells(g.aging),
            m(g.totalOutstanding),
            totals.totalOutstanding > 0 ? `${Math.round((g.totalOutstanding / totals.totalOutstanding) * 100)}%` : '-'
          ]),
          footer: [
            'Total',
            String(totals.customersOwing),
            String(totals.unpaidBills),
            ...agingCells(totals.aging),
            m(totals.totalOutstanding),
            '100%'
          ],
          emptyText: 'No customers owe money.'
        },
        ...printGroups.map((g) => ({
          title: `${g.code !== '-' ? `${g.code} • ` : ''}${g.name} — ${g.customersOwing} of ${g.customerCount} customers owing • ${m(g.totalOutstanding)}`,
          columns: [
            { label: '#' },
            { label: 'Customer' },
            { label: 'Phone' },
            { label: 'Bills', align: 'right' as const },
            { label: 'Oldest Bill' },
            { label: 'Last Payment' },
            ...AGING_BUCKETS.map((b) => ({ label: b.short, align: 'right' as const })),
            { label: 'Credit Limit', align: 'right' as const },
            { label: 'Outstanding', align: 'right' as const }
          ],
          rows: g.customers.map((c, i) => [
            String(i + 1),
            `${c.name}${c.code ? ` (${c.code})` : ''}${c.companyName ? ` - ${c.companyName}` : ''}`,
            c.phone || '-',
            String(c.unpaidBills),
            c.oldestBillDate ? `${fmtDate(c.oldestBillDate)} (${c.daysOutstanding}d)` : '-',
            c.lastPaymentDate ? `${fmtDate(c.lastPaymentDate)} ${m(c.lastPaymentAmount)}` : 'Never',
            ...agingCells(c.aging),
            c.creditLimit > 0 ? m(c.creditLimit) : '-',
            `${m(c.outstanding)}${c.overLimit ? ' *' : ''}`
          ]),
          footer: [
            '',
            'Route total',
            '',
            String(g.unpaidBills),
            '',
            '',
            ...agingCells(g.aging),
            '',
            m(g.totalOutstanding)
          ],
          note: g.overLimitCount > 0 ? '* Over credit limit' : undefined
        }))
      ]
    });
  };

  return (
    <div className="bg-white border border-slate-200/80 rounded-2xl overflow-hidden shadow-2xs">
      {/* Header */}
      <div className="px-5 py-3.5 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 bg-slate-50/50">
        <div>
          <span className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
            <Users className="w-3.5 h-3.5 text-orange-600" />
            Customer Outstanding by Route
          </span>
          <p className="text-[11px] text-slate-500 mt-0.5">
            Every customer who owes money, route by route, with how old their unpaid bills are • current balances (all periods)
          </p>
        </div>
        <div className="flex items-center gap-1.5 print:hidden">
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="p-2 rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 transition cursor-pointer disabled:opacity-50"
            title="Refresh"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={handlePrint}
            disabled={!report || totals.customersOwing === 0}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-xs font-semibold shadow-2xs transition cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" />
            Print A4 Report
          </button>
        </div>
      </div>

      {loading && !report ? (
        <div className="py-10 text-center text-xs text-slate-400 font-semibold">Loading…</div>
      ) : error && !report ? (
        <div className="py-10 text-center text-xs text-rose-500 font-semibold">{error}</div>
      ) : report ? (
        <div className="p-4 sm:p-5 space-y-5">
          {/* Totals */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="p-3 rounded-xl border border-slate-200 bg-slate-50/60">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Total Outstanding</div>
              <div className="text-lg font-bold text-slate-900 font-mono">{formatMoney(totals.totalOutstanding)}</div>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 bg-slate-50/60">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Customers Owing</div>
              <div className="text-lg font-bold text-slate-900">{totals.customersOwing}</div>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 bg-slate-50/60">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Unpaid Bills</div>
              <div className="text-lg font-bold text-slate-900">{totals.unpaidBills}</div>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 bg-slate-50/60">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1">
                <AlertTriangle className="w-3 h-3 text-rose-500" />
                Over Credit Limit
              </div>
              <div className="text-lg font-bold text-slate-900">{totals.overLimitCount}</div>
            </div>
          </div>

          {/* Overall ageing */}
          <div className="space-y-2">
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-600">How old is the outstanding?</div>
            <AgingBar aging={totals.aging} total={totals.totalOutstanding} formatMoney={formatMoney} height={14} />
            <div className="flex flex-wrap gap-x-4 gap-y-1.5">
              {AGING_BUCKETS.map((b) => (
                <div key={b.key} className="flex items-center gap-1.5 text-[11px] text-slate-600">
                  <span className="w-2.5 h-2.5 rounded-sm" style={{ background: b.color }} />
                  <span className="font-semibold text-slate-700">{b.label}</span>
                  <span className="font-mono">{formatMoney(totals.aging[b.key])}</span>
                  <span className="text-slate-400">
                    {totals.totalOutstanding > 0 ? `${Math.round((totals.aging[b.key] / totals.totalOutstanding) * 100)}%` : ''}
                  </span>
                </div>
              ))}
            </div>
            <p className="text-[10px] text-slate-400">
              Age is counted from each unpaid bill's date. "Opening / other" is balance with no unpaid bill behind it (e.g. opening balances).
            </p>
          </div>

          {/* Filters */}
          <div className="flex flex-col md:flex-row gap-2 print:hidden">
            <select
              value={routeFilter}
              onChange={(e) => setRouteFilter(e.target.value)}
              className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer md:min-w-[200px]"
            >
              <option value="ALL">All routes</option>
              {report.routes.map((g) => (
                <option key={groupKey(g)} value={groupKey(g)}>
                  {g.code !== '-' ? `${g.code} • ` : ''}{g.name} ({g.customersOwing})
                </option>
              ))}
            </select>
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search customer, code, shop or phone…"
                className="w-full pl-8 pr-3 py-2 bg-white border border-slate-200 rounded-xl text-xs focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <select
              value={sortKey}
              onChange={(e) => setSortKey(e.target.value as SortKey)}
              className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer"
            >
              <option value="outstanding">Sort: Highest outstanding</option>
              <option value="age">Sort: Oldest unpaid bill</option>
              <option value="name">Sort: Customer name</option>
            </select>
            <label className="flex items-center gap-1.5 px-3 py-2 border border-slate-200 rounded-xl text-xs font-semibold text-slate-700 cursor-pointer select-none bg-white">
              <input type="checkbox" checked={overLimitOnly} onChange={(e) => setOverLimitOnly(e.target.checked)} />
              Over limit only
            </label>
          </div>

          {/* Routes */}
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-600">
              {visibleGroups.length} {visibleGroups.length === 1 ? 'route' : 'routes'}
            </span>
            {visibleGroups.length > 0 && (
              <button type="button" onClick={toggleAll} className="text-[11px] font-semibold text-blue-600 hover:underline cursor-pointer print:hidden">
                {allExpanded ? 'Collapse all' : 'Expand all'}
              </button>
            )}
          </div>

          {visibleGroups.length === 0 ? (
            <p className="text-xs text-slate-400 font-medium py-3 text-center">No customers match these filters.</p>
          ) : (
            <div className="space-y-2.5">
              {visibleGroups.map((g) => {
                const key = groupKey(g);
                const open = expanded.has(key);
                const share = totals.totalOutstanding > 0 ? (g.totalOutstanding / totals.totalOutstanding) * 100 : 0;
                return (
                  <div key={key} className="border border-slate-200 rounded-xl overflow-hidden">
                    <button
                      type="button"
                      onClick={() => toggle(key)}
                      className="w-full text-left px-3.5 py-3 bg-slate-50 hover:bg-slate-100/80 transition cursor-pointer"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
                        <div className="flex items-center gap-2 min-w-0">
                          {open ? <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" /> : <ChevronRight className="w-4 h-4 text-slate-500 shrink-0" />}
                          {g.code !== '-' && (
                            <span className="font-mono text-[11px] font-bold text-blue-600 bg-white px-1.5 py-0.5 rounded-md border border-slate-200">
                              {g.code}
                            </span>
                          )}
                          <span className="text-sm font-bold text-slate-900 truncate">{g.name}</span>
                          <span className="text-[11px] text-slate-500 whitespace-nowrap">
                            {g.customersOwing} of {g.customerCount} owing • {g.unpaidBills} bills
                          </span>
                          {g.overLimitCount > 0 && (
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-rose-50 text-rose-700 border border-rose-200 whitespace-nowrap">
                              {g.overLimitCount} over limit
                            </span>
                          )}
                        </div>
                        <div className="flex items-baseline gap-2">
                          <span className="text-[11px] text-slate-400">{Math.round(share)}%</span>
                          <span className="font-mono font-bold text-slate-900 text-sm">{formatMoney(g.totalOutstanding)}</span>
                        </div>
                      </div>
                      <div className="mt-2 pl-6">
                        <AgingBar aging={g.aging} total={g.totalOutstanding} formatMoney={formatMoney} height={8} />
                      </div>
                    </button>

                    {open && (
                      g.customers.length === 0 ? (
                        <p className="text-xs text-slate-400 font-medium px-3.5 py-3">No customers on this route owe money.</p>
                      ) : (
                        <div className="overflow-x-auto">
                          <table className="w-full text-xs min-w-[900px]">
                            <thead>
                              <tr className="text-[10px] uppercase tracking-wider text-slate-400 border-b border-slate-100">
                                <th className="text-left font-bold py-2 px-3">Customer</th>
                                <th className="text-left font-bold py-2 px-3">Phone</th>
                                <th className="text-right font-bold py-2 px-3">Bills</th>
                                <th className="text-left font-bold py-2 px-3">Oldest Bill</th>
                                <th className="text-left font-bold py-2 px-3">Last Payment</th>
                                <th className="text-left font-bold py-2 px-3 w-[160px]">Ageing</th>
                                <th className="text-right font-bold py-2 px-3">Credit Limit</th>
                                <th className="text-right font-bold py-2 px-3">Outstanding</th>
                              </tr>
                            </thead>
                            <tbody>
                              {g.customers.map((c) => (
                                <tr key={c.id} className="border-b border-slate-50 last:border-0 hover:bg-slate-50/60">
                                  <td className="py-2 px-3">
                                    <div className="font-semibold text-slate-800">
                                      {c.name}
                                      {c.code && <span className="text-slate-400 font-normal"> ({c.code})</span>}
                                    </div>
                                    {c.companyName && <div className="text-[10px] text-slate-400">{c.companyName}</div>}
                                  </td>
                                  <td className="py-2 px-3 text-slate-600 whitespace-nowrap font-mono">{c.phone || '-'}</td>
                                  <td className="py-2 px-3 text-right text-slate-700">{c.unpaidBills}</td>
                                  <td className="py-2 px-3 whitespace-nowrap">
                                    {c.oldestBillDate ? (
                                      <>
                                        <span className="text-slate-600">{fmtDay(c.oldestBillDate)}</span>
                                        <span
                                          className={`ml-1.5 text-[10px] font-bold px-1.5 py-0.5 rounded-md ${
                                            (c.daysOutstanding || 0) > 90
                                              ? 'bg-rose-50 text-rose-700'
                                              : (c.daysOutstanding || 0) > 30
                                                ? 'bg-amber-50 text-amber-700'
                                                : 'bg-slate-100 text-slate-600'
                                          }`}
                                        >
                                          {c.daysOutstanding}d
                                        </span>
                                      </>
                                    ) : (
                                      <span className="text-slate-400">-</span>
                                    )}
                                  </td>
                                  <td className="py-2 px-3 whitespace-nowrap">
                                    {c.lastPaymentDate ? (
                                      <>
                                        <span className="text-slate-600">{fmtDay(c.lastPaymentDate)}</span>
                                        <span className="text-slate-400 font-mono"> {formatMoney(c.lastPaymentAmount)}</span>
                                      </>
                                    ) : (
                                      <span className="text-slate-400">Never</span>
                                    )}
                                  </td>
                                  <td className="py-2 px-3">
                                    <AgingBar aging={c.aging} total={c.outstanding} formatMoney={formatMoney} height={8} />
                                  </td>
                                  <td className="py-2 px-3 text-right text-slate-500 font-mono whitespace-nowrap">
                                    {c.creditLimit > 0 ? formatMoney(c.creditLimit) : '-'}
                                  </td>
                                  <td className="py-2 px-3 text-right whitespace-nowrap">
                                    <span className="font-mono font-bold text-slate-900">{formatMoney(c.outstanding)}</span>
                                    {c.overLimit && (
                                      <span className="ml-1 text-[10px] font-bold text-rose-600" title="Over credit limit">
                                        Over limit
                                      </span>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                            <tfoot>
                              <tr className="bg-slate-50 border-t border-slate-200 font-bold">
                                <td className="py-2 px-3 text-slate-800" colSpan={2}>Route total</td>
                                <td className="py-2 px-3 text-right text-slate-800">{g.unpaidBills}</td>
                                <td colSpan={4} />
                                <td className="py-2 px-3 text-right font-mono text-slate-900">{formatMoney(g.totalOutstanding)}</td>
                              </tr>
                            </tfoot>
                          </table>
                        </div>
                      )
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
};

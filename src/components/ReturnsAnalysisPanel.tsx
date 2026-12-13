import React, { useMemo, useState } from 'react';
import { BarChart3, ChevronDown, ChevronRight, Package, Printer, Route as RouteIcon, Search, Users } from 'lucide-react';
import { printReport, fmtDate, PrintTable } from '../utils/reportPrint';
import { useCurrency } from '../context/CurrencyContext';
import { VehicleReturnItemDetail } from '../types';
import { RouteRankingChart } from './RouteRankingChart';

interface ReturnsAnalysisPanelProps {
  items: VehicleReturnItemDetail[];
  periodLabel: string;
  /** e.g. "All vehicles" or "LC-1271" */
  scopeLabel: string;
}

type View = 'ROUTE' | 'CUSTOMER' | 'ITEM';
type Condition = 'ALL' | 'DAMAGE' | 'RESALE';

interface Agg {
  key: string;
  label: string;
  code: string;
  units: number;
  damageUnits: number;
  resaleUnits: number;
  damageValue: number;
  resaleValue: number;
  value: number;
  bills: Set<string>;
  customers: Set<string>;
  routes: Set<string>;
  products: Set<string>;
  lastDate: string;
  reasons: Map<string, number>;
  lines: VehicleReturnItemDetail[];
}

const newAgg = (key: string, label: string, code = ''): Agg => ({
  key, label, code, units: 0, damageUnits: 0, resaleUnits: 0, damageValue: 0, resaleValue: 0, value: 0,
  bills: new Set(), customers: new Set(), routes: new Set(), products: new Set(), lastDate: '', reasons: new Map(), lines: []
});

const addLine = (a: Agg, r: VehicleReturnItemDetail) => {
  a.units += r.quantity;
  a.value += r.total;
  if (r.returnType === 'RESALE') {
    a.resaleUnits += r.quantity;
    a.resaleValue += r.total;
  } else {
    a.damageUnits += r.quantity;
    a.damageValue += r.total;
  }
  a.bills.add(r.orderId);
  a.customers.add(r.customerId);
  a.routes.add(r.routeName || '-');
  a.products.add(r.productId);
  if (!a.lastDate || r.date > a.lastDate) a.lastDate = r.date;
  const reason = (r.reason || '').trim();
  if (reason) a.reasons.set(reason, (a.reasons.get(reason) || 0) + r.quantity);
  a.lines.push(r);
};

const groupBy = (lines: VehicleReturnItemDetail[], keyOf: (r: VehicleReturnItemDetail) => [string, string, string]) => {
  const map = new Map<string, Agg>();
  for (const r of lines) {
    const [key, label, code] = keyOf(r);
    const a = map.get(key) || newAgg(key, label, code);
    addLine(a, r);
    map.set(key, a);
  }
  return Array.from(map.values()).sort((a, b) => b.value - a.value || b.units - a.units);
};

const topReason = (a: Agg) => {
  let best = '';
  let n = 0;
  a.reasons.forEach((v, k) => {
    if (v > n) {
      best = k;
      n = v;
    }
  });
  return best;
};

const routeKey = (r: VehicleReturnItemDetail): [string, string, string] => [r.routeName || 'No Route', r.routeName || 'No Route', r.routeCode || ''];
const customerKey = (r: VehicleReturnItemDetail): [string, string, string] => [r.customerId || r.customerName, r.customerName, r.customerCode || ''];
const productKey = (r: VehicleReturnItemDetail): [string, string, string] => [r.productId, r.productName, r.sku];

export const ReturnsAnalysisPanel: React.FC<ReturnsAnalysisPanelProps> = ({ items, periodLabel, scopeLabel }) => {
  const { formatMoney } = useCurrency();
  const [view, setView] = useState<View>('ROUTE');
  const [condition, setCondition] = useState<Condition>('ALL');
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);

  const lines = useMemo(() => (condition === 'ALL' ? items : items.filter((r) => r.returnType === condition)), [items, condition]);
  const totalValue = lines.reduce((s, r) => s + r.total, 0);
  const totalUnits = lines.reduce((s, r) => s + r.quantity, 0);

  const byRoute = useMemo(() => groupBy(lines, routeKey), [lines]);
  const byCustomer = useMemo(() => groupBy(lines, customerKey), [lines]);
  const byItem = useMemo(() => groupBy(lines, productKey), [lines]);

  const q = search.trim().toLowerCase();
  const matches = (a: Agg) => !q || a.label.toLowerCase().includes(q) || a.code.toLowerCase().includes(q);
  const shownCustomers = byCustomer.filter(matches);
  const shownItems = byItem.filter(matches);
  const shownRoutes = byRoute.filter(matches);

  const pct = (v: number) => (totalValue > 0 ? `${Math.round((v / totalValue) * 100)}%` : '-');
  const conditionLabel = condition === 'ALL' ? 'Damage & resale' : condition === 'DAMAGE' ? 'Damage / expired only' : 'Good resale only';

  const switchView = (v: View) => {
    setView(v);
    setExpanded(null);
    setSearch('');
  };

  // ---------- A4 print (built from the data, not the screen) ----------
  const handlePrint = () => {
    const m = (v?: number | null) => formatMoney(v || 0);
    const qty = (a: Agg) => `${a.units}${a.resaleUnits > 0 && a.damageUnits > 0 ? ` (${a.damageUnits} dmg / ${a.resaleUnits} res)` : ''}`;
    const subtitle = `Period: ${periodLabel} • ${scopeLabel} • ${conditionLabel}${q ? ` • Search: "${search.trim()}"` : ''}`;
    const summary = [
      { label: 'Return Value', value: m(totalValue) },
      { label: 'Units Returned', value: totalUnits },
      { label: 'Damage Value', value: m(lines.filter((r) => r.returnType !== 'RESALE').reduce((s, r) => s + r.total, 0)) },
      { label: 'Resale Value', value: m(lines.filter((r) => r.returnType === 'RESALE').reduce((s, r) => s + r.total, 0)) },
      { label: 'Bills', value: new Set(lines.map((r) => r.orderId)).size },
      { label: 'Customers', value: new Set(lines.map((r) => r.customerId)).size },
      { label: 'Items', value: new Set(lines.map((r) => r.productId)).size }
    ];
    const itemLines = (a: Agg, groupFn: typeof productKey | typeof customerKey) =>
      groupBy(a.lines, groupFn).map((g, i) => [
        String(i + 1),
        `${g.label}${g.code ? ` (${g.code})` : ''}`,
        qty(g),
        m(g.value),
        fmtDate(g.lastDate),
        topReason(g) || '-'
      ]);

    let title = '';
    let tables: PrintTable[] = [];

    if (view === 'ROUTE') {
      title = 'Returns by Route';
      tables = [
        {
          title: `Routes (${shownRoutes.length})`,
          columns: [
            { label: '#' }, { label: 'Route' }, { label: 'Bills', align: 'right' }, { label: 'Customers', align: 'right' },
            { label: 'Units', align: 'right' }, { label: 'Damage', align: 'right' }, { label: 'Resale', align: 'right' },
            { label: 'Total Value', align: 'right' }, { label: 'Share', align: 'right' }
          ],
          rows: shownRoutes.map((a, i) => [
            String(i + 1), `${a.code ? `${a.code} ` : ''}${a.label}`, String(a.bills.size), String(a.customers.size),
            String(a.units), m(a.damageValue), m(a.resaleValue), m(a.value), pct(a.value)
          ]),
          footer: [
            '', 'Total', String(new Set(lines.map((r) => r.orderId)).size), String(new Set(lines.map((r) => r.customerId)).size),
            String(totalUnits),
            m(shownRoutes.reduce((s, a) => s + a.damageValue, 0)), m(shownRoutes.reduce((s, a) => s + a.resaleValue, 0)),
            m(shownRoutes.reduce((s, a) => s + a.value, 0)), ''
          ],
          emptyText: 'No returns in this period.'
        },
        ...shownRoutes.map((a) => ({
          title: `${a.code ? `${a.code} • ` : ''}${a.label} — items returned (${m(a.value)})`,
          columns: [
            { label: '#' }, { label: 'Item' }, { label: 'Units', align: 'right' as const }, { label: 'Value', align: 'right' as const },
            { label: 'Last Return' }, { label: 'Main Reason' }
          ],
          rows: itemLines(a, productKey)
        }))
      ];
    } else if (view === 'CUSTOMER') {
      title = 'Returns by Customer';
      tables = [
        {
          title: `Customers (${shownCustomers.length})`,
          columns: [
            { label: '#' }, { label: 'Customer' }, { label: 'Route' }, { label: 'Bills', align: 'right' }, { label: 'Units', align: 'right' },
            { label: 'Damage', align: 'right' }, { label: 'Resale', align: 'right' }, { label: 'Total Value', align: 'right' }, { label: 'Share', align: 'right' }
          ],
          rows: shownCustomers.map((a, i) => [
            String(i + 1), `${a.label}${a.code ? ` (${a.code})` : ''}`, Array.from(a.routes).join(', '), String(a.bills.size),
            String(a.units), m(a.damageValue), m(a.resaleValue), m(a.value), pct(a.value)
          ]),
          footer: [
            '', 'Total', '', String(new Set(shownCustomers.flatMap((a) => Array.from(a.bills))).size),
            String(shownCustomers.reduce((s, a) => s + a.units, 0)),
            m(shownCustomers.reduce((s, a) => s + a.damageValue, 0)), m(shownCustomers.reduce((s, a) => s + a.resaleValue, 0)),
            m(shownCustomers.reduce((s, a) => s + a.value, 0)), ''
          ],
          emptyText: 'No returns in this period.'
        },
        ...shownCustomers.map((a, i) => ({
          title: `${i + 1}. ${a.label}${a.code ? ` (${a.code})` : ''} — ${a.units} units • ${m(a.value)}`,
          columns: [
            { label: '#' }, { label: 'Item' }, { label: 'Units', align: 'right' as const }, { label: 'Value', align: 'right' as const },
            { label: 'Last Return' }, { label: 'Main Reason' }
          ],
          rows: itemLines(a, productKey)
        }))
      ];
    } else {
      title = 'Returns by Item';
      tables = [
        {
          title: `Items (${shownItems.length})`,
          columns: [
            { label: '#' }, { label: 'Item' }, { label: 'Units', align: 'right' }, { label: 'Damage Units', align: 'right' },
            { label: 'Resale Units', align: 'right' }, { label: 'Customers', align: 'right' }, { label: 'Routes', align: 'right' },
            { label: 'Main Reason' }, { label: 'Value', align: 'right' }, { label: 'Share', align: 'right' }
          ],
          rows: shownItems.map((a, i) => [
            String(i + 1), `${a.label}${a.code ? ` (${a.code})` : ''}`, String(a.units), String(a.damageUnits), String(a.resaleUnits),
            String(a.customers.size), String(a.routes.size), topReason(a) || '-', m(a.value), pct(a.value)
          ]),
          footer: [
            '', 'Total', String(shownItems.reduce((s, a) => s + a.units, 0)), String(shownItems.reduce((s, a) => s + a.damageUnits, 0)),
            String(shownItems.reduce((s, a) => s + a.resaleUnits, 0)), '', '', '', m(shownItems.reduce((s, a) => s + a.value, 0)), ''
          ],
          emptyText: 'No returns in this period.'
        },
        ...shownItems.map((a, i) => ({
          title: `${i + 1}. ${a.label}${a.code ? ` (${a.code})` : ''} — returned by ${a.customers.size} customer${a.customers.size === 1 ? '' : 's'} • ${a.units} units • ${m(a.value)}`,
          columns: [
            { label: '#' }, { label: 'Customer' }, { label: 'Units', align: 'right' as const }, { label: 'Value', align: 'right' as const },
            { label: 'Last Return' }, { label: 'Main Reason' }
          ],
          rows: itemLines(a, customerKey)
        }))
      ];
    }

    printReport({ title, subtitle, jobName: `${title} - ${periodLabel}`, orientation: 'portrait', summary, tables });
  };

  // ---------- Screen ----------
  const tabBtn = (v: View, icon: React.ReactNode, label: string) => (
    <button
      type="button"
      onClick={() => switchView(v)}
      className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
        view === v ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
      }`}
    >
      {icon}
      {label}
    </button>
  );

  const th = 'py-2 px-3 font-bold text-[10px] uppercase tracking-wider text-slate-400';
  const td = 'py-2 px-3';

  // Expanded row: what this customer returned / who returned this item
  const Breakdown: React.FC<{ a: Agg; by: 'ITEM' | 'CUSTOMER' }> = ({ a, by }) => {
    const rows = groupBy(a.lines, by === 'ITEM' ? productKey : customerKey);
    return (
      <tr>
        <td colSpan={9} className="bg-slate-50/70 px-3 py-2.5">
          <table className="w-full text-[11px]">
            <thead>
              <tr className="text-[10px] uppercase tracking-wider text-slate-400">
                <th className="text-left font-bold py-1 px-2">{by === 'ITEM' ? 'Item' : 'Customer'}</th>
                <th className="text-right font-bold py-1 px-2">Units</th>
                <th className="text-right font-bold py-1 px-2">Damage / Resale</th>
                <th className="text-right font-bold py-1 px-2">Value</th>
                <th className="text-left font-bold py-1 px-2">Last Return</th>
                <th className="text-left font-bold py-1 px-2">Main Reason</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((g) => (
                <tr key={g.key} className="border-t border-slate-200/70">
                  <td className="py-1 px-2 text-slate-800 font-semibold">
                    {g.label}
                    {g.code && <span className="text-slate-400 font-normal"> ({g.code})</span>}
                  </td>
                  <td className="py-1 px-2 text-right font-mono">{g.units}</td>
                  <td className="py-1 px-2 text-right font-mono text-slate-500">{g.damageUnits} / {g.resaleUnits}</td>
                  <td className="py-1 px-2 text-right font-mono font-bold whitespace-nowrap">{formatMoney(g.value)}</td>
                  <td className="py-1 px-2 text-slate-500 whitespace-nowrap">{fmtDate(g.lastDate)}</td>
                  <td className="py-1 px-2 text-slate-500">{topReason(g) || '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </td>
      </tr>
    );
  };

  const ShareBar: React.FC<{ value: number; color: string }> = ({ value, color }) => (
    <div className="h-1.5 w-full bg-slate-100 rounded-full overflow-hidden mt-1">
      <div className="h-full rounded-full" style={{ width: `${totalValue > 0 ? (value / totalValue) * 100 : 0}%`, background: color, minWidth: value > 0 ? 3 : 0 }} />
    </div>
  );

  return (
    <div className="bg-white border border-slate-200/80 rounded-2xl overflow-hidden shadow-2xs">
      <div className="px-5 py-3.5 border-b border-slate-100 bg-slate-50/50 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
        <div>
          <span className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
            <BarChart3 className="w-3.5 h-3.5 text-rose-600" />
            Returns Analysis
          </span>
          <p className="text-[11px] text-slate-500 mt-0.5">
            Which routes, customers and items return the most • {periodLabel} • {scopeLabel}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 print:hidden">
          <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl">
            {tabBtn('ROUTE', <RouteIcon className="w-3.5 h-3.5 text-emerald-600" />, 'By Route')}
            {tabBtn('CUSTOMER', <Users className="w-3.5 h-3.5 text-blue-600" />, 'By Customer')}
            {tabBtn('ITEM', <Package className="w-3.5 h-3.5 text-amber-600" />, 'By Item')}
          </div>
          <select
            value={condition}
            onChange={(e) => setCondition(e.target.value as Condition)}
            className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer"
          >
            <option value="ALL">Damage &amp; resale</option>
            <option value="DAMAGE">Damage / expired</option>
            <option value="RESALE">Good resale</option>
          </select>
          <button
            type="button"
            onClick={handlePrint}
            disabled={lines.length === 0}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-xs font-semibold shadow-2xs transition cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" />
            Print A4
          </button>
        </div>
      </div>

      <div className="p-4 sm:p-5 space-y-4">
        {lines.length === 0 ? (
          <p className="py-8 text-center text-xs text-slate-400 font-semibold">No returns recorded for this period.</p>
        ) : (
          <>
            {view === 'ROUTE' && (
              <RouteRankingChart
                title="Return value by route"
                subtitle={`${conditionLabel} • ${periodLabel}`}
                color="#e5484d"
                formatValue={formatMoney}
                emptyText="No returns in this period."
                data={byRoute.map((a) => ({
                  id: a.key,
                  label: a.label,
                  code: a.code,
                  value: a.value,
                  detail: `${a.units} units • ${a.bills.size} bills • ${a.customers.size} customers`
                }))}
              />
            )}

            <div className="relative max-w-sm print:hidden">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={view === 'ROUTE' ? 'Search route…' : view === 'CUSTOMER' ? 'Search customer or code…' : 'Search item or SKU…'}
                className="w-full pl-8 pr-3 py-2 bg-white border border-slate-200 rounded-xl text-xs focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            <div className="border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-xs min-w-[760px]">
                <thead className="bg-slate-50 border-b border-slate-100">
                  <tr>
                    <th className={`${th} text-left w-8`}>#</th>
                    <th className={`${th} text-left`}>{view === 'ROUTE' ? 'Route' : view === 'CUSTOMER' ? 'Customer' : 'Item'}</th>
                    {view === 'CUSTOMER' && <th className={`${th} text-left`}>Route</th>}
                    {view === 'ITEM' && <th className={`${th} text-right`}>Customers</th>}
                    {view !== 'ITEM' && <th className={`${th} text-right`}>Bills</th>}
                    <th className={`${th} text-right`}>Units</th>
                    <th className={`${th} text-right`}>Damage</th>
                    <th className={`${th} text-right`}>Resale</th>
                    <th className={`${th} text-left`}>{view === 'ITEM' ? 'Main Reason' : view === 'CUSTOMER' ? 'Top Items' : 'Customers'}</th>
                    <th className={`${th} text-right w-[150px]`}>Value / Share</th>
                  </tr>
                </thead>
                <tbody>
                  {(view === 'ROUTE' ? shownRoutes : view === 'CUSTOMER' ? shownCustomers : shownItems).map((a, i) => {
                    const open = expanded === a.key;
                    const topItems = view === 'CUSTOMER' ? groupBy(a.lines, productKey).slice(0, 3).map((g) => `${g.label} (${g.units})`).join(', ') : '';
                    return (
                      <React.Fragment key={a.key}>
                        <tr
                          onClick={() => setExpanded(open ? null : a.key)}
                          className={`border-b border-slate-50 cursor-pointer transition ${open ? 'bg-blue-50/40' : 'hover:bg-slate-50/70'}`}
                          title={view === 'ITEM' ? 'Show customers who returned this item' : 'Show items returned'}
                        >
                          <td className={`${td} text-slate-400`}>
                            <span className="inline-flex items-center gap-0.5">
                              {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                              {i + 1}
                            </span>
                          </td>
                          <td className={`${td} font-semibold text-slate-800`}>
                            {view === 'ROUTE' && a.code && <span className="font-mono text-[11px] text-blue-600 mr-1.5">{a.code}</span>}
                            {a.label}
                            {view !== 'ROUTE' && a.code && <span className="text-slate-400 font-normal"> ({a.code})</span>}
                          </td>
                          {view === 'CUSTOMER' && <td className={`${td} text-slate-600`}>{Array.from(a.routes).join(', ')}</td>}
                          {view === 'ITEM' && <td className={`${td} text-right text-slate-600`}>{a.customers.size}</td>}
                          {view !== 'ITEM' && <td className={`${td} text-right text-slate-600`}>{a.bills.size}</td>}
                          <td className={`${td} text-right font-mono font-bold text-slate-900`}>{a.units}</td>
                          <td className={`${td} text-right font-mono text-rose-700`}>{a.damageUnits || '-'}</td>
                          <td className={`${td} text-right font-mono text-emerald-700`}>{a.resaleUnits || '-'}</td>
                          <td className={`${td} text-slate-500 max-w-[260px]`}>
                            {view === 'ITEM' ? topReason(a) || '-' : view === 'CUSTOMER' ? topItems : `${a.customers.size}`}
                          </td>
                          <td className={`${td} text-right`}>
                            <div className="font-mono font-bold text-slate-900 whitespace-nowrap">
                              {formatMoney(a.value)} <span className="text-[10px] text-slate-400 font-sans font-semibold">{pct(a.value)}</span>
                            </div>
                            <ShareBar value={a.value} color={view === 'ROUTE' ? '#e5484d' : view === 'CUSTOMER' ? '#257de0' : '#e5a000'} />
                          </td>
                        </tr>
                        {open && <Breakdown a={a} by={view === 'ITEM' ? 'CUSTOMER' : 'ITEM'} />}
                      </React.Fragment>
                    );
                  })}
                </tbody>
                <tfoot className="bg-slate-50 border-t border-slate-200 font-bold">
                  <tr>
                    <td className={td} />
                    <td className={`${td} text-slate-800`}>Total</td>
                    {view === 'CUSTOMER' && <td className={td} />}
                    {view === 'ITEM' ? (
                      <td className={`${td} text-right text-slate-800`}>{new Set(lines.map((r) => r.customerId)).size}</td>
                    ) : (
                      <td className={`${td} text-right text-slate-800`}>{new Set(lines.map((r) => r.orderId)).size}</td>
                    )}
                    <td className={`${td} text-right font-mono text-slate-900`}>{totalUnits}</td>
                    <td className={`${td} text-right font-mono text-rose-700`}>{lines.filter((r) => r.returnType !== 'RESALE').reduce((s, r) => s + r.quantity, 0)}</td>
                    <td className={`${td} text-right font-mono text-emerald-700`}>{lines.filter((r) => r.returnType === 'RESALE').reduce((s, r) => s + r.quantity, 0)}</td>
                    <td className={td} />
                    <td className={`${td} text-right font-mono text-slate-900 whitespace-nowrap`}>{formatMoney(totalValue)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
            <p className="text-[10px] text-slate-400">Click a row to see {view === 'ITEM' ? 'which customers returned that item' : 'the items returned'}. Print A4 prints the current view with full breakdowns.</p>
          </>
        )}
      </div>
    </div>
  );
};

import React, { useState } from 'react';

export interface RouteRankingDatum {
  id: string;
  label: string;
  code?: string;
  value: number;
  /** Secondary line shown in the tooltip, e.g. "3 bills with returns" */
  detail?: string;
}

interface RouteRankingChartProps {
  title: string;
  subtitle?: string;
  data: RouteRankingDatum[];
  /** Single series hue (validated categorical slot) */
  color: string;
  formatValue: (v: number) => string;
  emptyText: string;
  /** How many top bars get a direct value label (others show on hover) */
  labelTop?: number;
  onBarClick?: (id: string) => void;
  barClickHint?: string;
}

/**
 * Ranked horizontal bar chart (single series, one hue).
 * Bars are sorted largest-first so the top route reads instantly; only the top few
 * carry direct value labels, every bar has a hover/tap tooltip.
 */
export const RouteRankingChart: React.FC<RouteRankingChartProps> = ({
  title,
  subtitle,
  data,
  color,
  formatValue,
  emptyText,
  labelTop = 3,
  onBarClick,
  barClickHint
}) => {
  const [activeId, setActiveId] = useState<string | null>(null);

  const ranked = data.filter((d) => d.value > 0.009).sort((a, b) => b.value - a.value);
  const zeroCount = data.length - ranked.length;
  const max = ranked.length > 0 ? ranked[0].value : 0;
  const total = ranked.reduce((s, d) => s + d.value, 0);
  const leader = ranked[0];

  return (
    <div className="bg-white border border-slate-200/80 rounded-2xl p-5 shadow-2xs flex flex-col">
      {/* Title names the single series, so no legend box is needed */}
      <div className="flex items-start justify-between gap-3 mb-1">
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-[#191919] flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: color }} aria-hidden="true" />
            {title}
          </h3>
          {subtitle && <p className="text-[11px] text-[#666666] mt-0.5">{subtitle}</p>}
        </div>
        <div className="text-right shrink-0">
          <span className="text-[10px] text-[#666666] uppercase font-bold tracking-wider block">Total</span>
          <span className="font-mono font-bold text-[#191919] text-sm">{formatValue(total)}</span>
        </div>
      </div>

      {/* Headline: which route leads */}
      {leader ? (
        <p className="text-xs text-[#666666] mb-3">
          Highest: <strong className="text-[#191919]">{leader.label}</strong>{' '}
          <span className="font-mono">({formatValue(leader.value)}{total > 0 ? `, ${Math.round((leader.value / total) * 100)}% of total` : ''})</span>
        </p>
      ) : null}

      {ranked.length === 0 ? (
        <div className="flex-1 flex items-center justify-center py-10 text-sm text-[#666666]">{emptyText}</div>
      ) : (
        <div className="space-y-[2px]" role="list" aria-label={title}>
          {ranked.map((d, idx) => {
            const pct = max > 0 ? Math.max(1.5, (d.value / max) * 100) : 0;
            const isActive = activeId === d.id;
            const showLabel = idx < labelTop;
            return (
              <div
                key={d.id}
                role="listitem"
                tabIndex={0}
                aria-label={`${d.label}: ${formatValue(d.value)}${d.detail ? `, ${d.detail}` : ''}`}
                onMouseEnter={() => setActiveId(d.id)}
                onMouseLeave={() => setActiveId((cur) => (cur === d.id ? null : cur))}
                onFocus={() => setActiveId(d.id)}
                onBlur={() => setActiveId((cur) => (cur === d.id ? null : cur))}
                onClick={() => {
                  if (onBarClick) onBarClick(d.id);
                  else setActiveId((cur) => (cur === d.id ? null : d.id));
                }}
                className={`relative grid grid-cols-[minmax(0,9rem)_1fr] sm:grid-cols-[minmax(0,11rem)_1fr] items-center gap-3 py-1.5 px-1 rounded-lg outline-none transition ${
                  isActive ? 'bg-slate-50' : ''
                } ${onBarClick ? 'cursor-pointer' : 'cursor-default'} focus-visible:ring-2 focus-visible:ring-blue-500`}
              >
                {/* Category label */}
                <div className="min-w-0 text-xs text-[#191919] font-semibold truncate" title={d.label}>
                  {d.code && <span className="font-mono text-[10px] text-[#666666] mr-1">{d.code}</span>}
                  {d.label}
                </div>

                {/* Bar track + bar (anchored at baseline, rounded data end) */}
                <div className="flex items-center gap-2 min-w-0">
                  <div className="flex-1 h-3 relative">
                    <div
                      className="h-full rounded-r-[4px] transition-all duration-300"
                      style={{ width: `${pct}%`, backgroundColor: color, opacity: activeId && !isActive ? 0.55 : 1 }}
                    />
                  </div>
                  <span
                    className={`font-mono text-[11px] w-24 text-right shrink-0 ${
                      showLabel || isActive ? 'text-[#191919] font-bold' : 'text-transparent'
                    }`}
                  >
                    {formatValue(d.value)}
                  </span>
                </div>

                {/* Tooltip */}
                {isActive && (
                  <div className="absolute z-20 left-1/2 -translate-x-1/2 bottom-full mb-1 pointer-events-none whitespace-nowrap bg-[#191919] text-white text-[11px] rounded-lg px-2.5 py-1.5 shadow-lg">
                    <div className="font-bold flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-sm" style={{ backgroundColor: color }} />
                      {d.label}
                      {idx === 0 && <span className="ml-1 px-1 rounded bg-white/15 text-[9px] uppercase">Highest</span>}
                    </div>
                    <div className="font-mono">{formatValue(d.value)}{total > 0 ? ` · ${Math.round((d.value / total) * 100)}%` : ''}</div>
                    {d.detail && <div className="text-white/70">{d.detail}</div>}
                    {onBarClick && barClickHint && <div className="text-white/60 italic">{barClickHint}</div>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {zeroCount > 0 && ranked.length > 0 && (
        <p className="text-[10px] text-[#666666] mt-3">
          {zeroCount} other {zeroCount === 1 ? 'route' : 'routes'} with none.
        </p>
      )}
    </div>
  );
};

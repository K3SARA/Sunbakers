/**
 * Document-style report printing.
 *
 * Builds a clean, self-contained HTML document (company header, period, summary
 * figures and data tables) instead of printing the on-screen UI, then prints it via
 * a hidden iframe (desktop / web) or the native Android print dialog (APK).
 */
import { SettingsService } from '../services/api';
import { isNativeAndroid, ThermalPrinter } from '../services/nativePrinter';

export type PrintCell = string | number | null | undefined;

export interface PrintColumn {
  label: string;
  align?: 'left' | 'right' | 'center';
}

export interface PrintTable {
  title?: string;
  columns: PrintColumn[];
  rows: PrintCell[][];
  /** Totals row, aligned with columns */
  footer?: PrintCell[];
  /** Text shown when there are no rows */
  emptyText?: string;
  note?: string;
}

export interface PrintSummaryItem {
  label: string;
  value: PrintCell;
}

export interface PrintReport {
  title: string;
  /** e.g. "Period: Today" */
  subtitle?: string;
  summary?: PrintSummaryItem[];
  tables: PrintTable[];
  orientation?: 'portrait' | 'landscape';
  /** Filename-friendly job name */
  jobName?: string;
}

const escapeHtml = (v: PrintCell): string =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

let cachedCompany: { name: string; address?: string; phone?: string } | null = null;

async function getCompany() {
  if (cachedCompany) return cachedCompany;
  try {
    const s: any = await SettingsService.get();
    cachedCompany = {
      name: s?.companyName || 'sunbakers Distributors',
      address: s?.address,
      phone: s?.phone
    };
  } catch {
    cachedCompany = { name: 'sunbakers Distributors' };
  }
  return cachedCompany;
}

function renderTable(t: PrintTable): string {
  const align = (i: number) => t.columns[i]?.align || 'left';
  const head = t.columns
    .map((c, i) => `<th style="text-align:${align(i)}">${escapeHtml(c.label)}</th>`)
    .join('');
  const body = t.rows.length
    ? t.rows
        .map(
          (r) =>
            `<tr>${r.map((cell, i) => `<td style="text-align:${align(i)}">${escapeHtml(cell)}</td>`).join('')}</tr>`
        )
        .join('')
    : `<tr><td colspan="${t.columns.length}" class="empty">${escapeHtml(t.emptyText || 'No records for this period.')}</td></tr>`;
  const foot = t.footer
    ? `<tfoot><tr>${t.footer.map((cell, i) => `<td style="text-align:${align(i)}">${escapeHtml(cell)}</td>`).join('')}</tr></tfoot>`
    : '';
  return `
    <section class="block">
      ${t.title ? `<h2>${escapeHtml(t.title)}</h2>` : ''}
      <table>
        <thead><tr>${head}</tr></thead>
        <tbody>${body}</tbody>
        ${foot}
      </table>
      ${t.note ? `<p class="note">${escapeHtml(t.note)}</p>` : ''}
    </section>`;
}

export async function buildReportHtml(report: PrintReport): Promise<string> {
  const company = await getCompany();
  const orientation = report.orientation || 'portrait';
  const summary = report.summary?.length
    ? `<div class="summary">${report.summary
        .map((s) => `<div class="stat"><span>${escapeHtml(s.label)}</span><strong>${escapeHtml(s.value)}</strong></div>`)
        .join('')}</div>`
    : '';

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtml(report.jobName || report.title)}</title>
<style>
  @page { size: A4 ${orientation}; margin: 10mm; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  html, body { margin: 0; padding: 0; background: #fff; color: #000; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 11px; line-height: 1.35; }
  header { text-align: center; border-bottom: 2px solid #000; padding-bottom: 6px; margin-bottom: 8px; }
  header .company { font-size: 17px; font-weight: 800; }
  header .contact { font-size: 10px; }
  header h1 { font-size: 15px; margin: 6px 0 2px; }
  header .meta { font-size: 10px; }
  .summary { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0 10px; }
  .stat { flex: 1 1 140px; border: 1px solid #000; border-radius: 4px; padding: 5px 7px; }
  .stat span { display: block; font-size: 9px; text-transform: uppercase; letter-spacing: .03em; }
  .stat strong { font-size: 13px; }
  .block { margin-top: 10px; page-break-inside: auto; }
  h2 { font-size: 12px; margin: 0 0 4px; text-transform: uppercase; letter-spacing: .03em; }
  table { width: 100%; border-collapse: collapse; }
  thead { display: table-header-group; }
  tfoot { display: table-row-group; }
  tr { page-break-inside: avoid; }
  th { border-top: 1.5px solid #000; border-bottom: 1.5px solid #000; padding: 4px; font-weight: 800; font-size: 10px; }
  td { border-bottom: 1px solid #bbb; padding: 3px 4px; vertical-align: top; }
  tfoot td { border-top: 1.5px solid #000; border-bottom: 1.5px solid #000; font-weight: 800; }
  td.empty { text-align: center; padding: 10px; font-style: italic; }
  .note { font-size: 9px; margin: 4px 0 0; }
  footer { margin-top: 14px; font-size: 9px; text-align: right; }
</style>
</head>
<body>
  <header>
    <div class="company">${escapeHtml(company.name)}</div>
    ${company.address || company.phone ? `<div class="contact">${escapeHtml([company.address, company.phone ? `Tel: ${company.phone}` : ''].filter(Boolean).join(' • '))}</div>` : ''}
    <h1>${escapeHtml(report.title)}</h1>
    <div class="meta">${escapeHtml([report.subtitle, `Printed: ${new Date().toLocaleString()}`].filter(Boolean).join(' • '))}</div>
  </header>
  ${summary}
  ${report.tables.map(renderTable).join('')}
  <footer>— End of report —</footer>
</body>
</html>`;
}

function printViaIframe(html: string) {
  const existing = document.getElementById('report-print-iframe');
  if (existing) existing.remove();
  const iframe = document.createElement('iframe');
  iframe.id = 'report-print-iframe';
  iframe.style.position = 'fixed';
  iframe.style.left = '-10000px';
  iframe.style.top = '0';
  iframe.style.width = '210mm';
  iframe.style.height = '297mm';
  iframe.style.border = '0';
  document.body.appendChild(iframe);
  const doc = iframe.contentWindow?.document;
  if (!doc) return;
  doc.open();
  doc.write(html);
  doc.close();
  setTimeout(() => {
    try {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
    } finally {
      setTimeout(() => iframe.remove(), 4000);
    }
  }, 150);
}

export async function printReport(report: PrintReport): Promise<void> {
  try {
    const html = await buildReportHtml(report);
    if (isNativeAndroid()) {
      await ThermalPrinter.printHtml({ html, jobName: report.jobName || report.title });
    } else {
      printViaIframe(html);
    }
  } catch (err: any) {
    alert(err?.message || 'Printing failed.');
  }
}

/** Small formatting helpers for report builders */
export const fmtDate = (d?: string | Date | null) => (d ? new Date(d).toLocaleDateString() : '');
export const fmtPct = (n?: number | null) => `${Math.round(n || 0)}%`;

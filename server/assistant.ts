/**
 * In-app assistant (admins only), fully built in: no AI service, no API key, no running cost.
 *
 * It understands set kinds of questions by their words: how to use the app (from the built-in help
 * guide below) and live figures (sales, item-wise sales, sales by rep/lorry/route/customer, customer
 * balances, lorries and gate passes, stock, bills, expenses, cheques, profit, period comparisons, daily and
 * monthly trends, rep targets, settlements, returns, collections, slow and inactive customers/products).
 * Dates ("today", "last month", "1/12 to 15/12") and names of lorries, reps, routes, customers and products
 * are picked out of the question. Spelling mistakes, short forms and common Singlish words are understood,
 * and several questions can be asked in one message. Anything else gets "I don't understand" with ideas.
 */
import type { Express, Request, Response } from 'express';

export interface AssistantDeps {
  prisma: any;
  localYmd: (d: Date) => string;
  splitBillAtBilling: (o: any) => { paid: number; credit: number };
  computeLoadingTotals: (db: any, loadingId: string) => Promise<any>;
  isBillTimeCheque: (p: any) => boolean;
  /** Case-insensitive contains (Postgres needs mode: insensitive, SQLite rejects it) */
  textMatch: (value: string) => any;
  /** Same figures as the Profit & Loss page (to is inclusive) */
  computeProfitAndLoss: (from: Date, to: Date) => Promise<any>;
  /** One settled gate pass: cash expected vs handed over, stock missing */
  settlementSummary: (loadingId: string) => Promise<any>;
}

const MAX_MESSAGE_CHARS = 1000;
const LIST_CAP = 25;

export const DEFAULT_SUGGESTIONS = [
  'Sales today',
  'Compare this month with last month',
  'Profit this month',
  'Top 10 products this month',
  'Which customers owe the most?',
  "What's on each lorry now?",
  'Settlement shortages this week',
  'How do I settle a lorry?'
];

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const rs = (n: number) => 'Rs. ' + r2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qf = (n: number) => String(Math.round((Number(n) || 0) * 1000) / 1000);
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const fmtD = (d: Date) => `${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 1).toUpperCase()}${MONTHS[d.getMonth()].slice(1, 3)} ${d.getFullYear()}`;

/** lower case, letters/digits only, single spaces */
export const norm = (s: string) => s.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

// Short forms and common Singlish words, turned into the English the rest of the assistant understands
const SYNONYMS: Array<[RegExp, string]> = [
  [/\b(me|mee|meh) (masaye|mase|maase|maasaye|masey)\b/g, 'this month'],
  [/\b(giya|gihapu|giye) (masaye|mase|maase|maasaye|masey)\b/g, 'last month'],
  [/\b(me|mee) (sathiye|sathiya|sumane|sathie)\b/g, 'this week'],
  [/\b(giya|giye) (sathiye|sathiya|sumane|sathie)\b/g, 'last week'],
  [/\b(ada|adha|aja|adda|tdy|tday|2day)\b/g, 'today'],
  [/\b(iye|eeye|yday|ystrdy|yest|yesterdy|yestrday|yesturday)\b/g, 'yesterday'],
  [/\b(kiyada|kiyadha|keeyada|kochchara|kochara)\b/g, 'how much'],
  [/\b(kiyak|keeyak|kiyadenek)\b/g, 'how many'],
  [/\b(vikunuwa|wikunuwa|vikkuwa|wikkuwa|vikka|wikka|vikunapu|wikunapu|vikunuva|wikunuva)\b/g, 'sold'],
  [/\b(vikunum|wikunum|vikinum|wikinum)\b/g, 'sales'],
  [/\b(salli|mudal|mudala)\b/g, 'cash'],
  [/\b(naya|naye|nayata)\b/g, 'outstanding'],
  [/\b(badu|baduwa|bandu)\b/g, 'stock'],
  [/\b(ithuru|ithiri|ithuruwa)\b/g, 'left'],
  [/\b(laabaya|labaya|laabha|labha|laabe)\b/g, 'profit'],
  [/\b(viyadam|wiyadam|viyadama)\b/g, 'expenses'],
  [/\b(kadawal|kade|kadey)\b/g, 'customers'],
  [/\b(pls|plz|please|kindly|eke|ekak)\b/g, ' '],
  [/\bamt\b/g, 'amount'], [/\bqty\b/g, 'quantity'], [/\b(mnth|mth)\b/g, 'month'], [/\bwk\b/g, 'week'],
  [/\bstk\b/g, 'stock'], [/\bprods?\b/g, 'products'], [/\bcusts\b/g, 'customers'],
  [/\bp ?& ?l\b/g, 'profit'], [/\bpnl\b/g, 'profit']
];

// Words the questions are made of; a misspelt word is corrected to the nearest one
const VOCAB = new Set(('sales sale sold sell selling revenue income turnover today yesterday week month year last this daily monthly weekly ' +
  'products product items item stock inventory warehouse customers customer outstanding balance balances owe owes debtors ' +
  'expenses expense fuel cheques cheque lorry lorries vehicle gate pass bills bill invoice profit margin loss compare versus ' +
  'trend target targets settlement settlements settled shortage shortages short missing returns returned damage damaged ' +
  'collections collected payments payment inactive limit credit cash top best lowest least highest total much many which show list ' +
  'between from route routes rep reps slow moving average quantity amount summary previous compared against growth ' +
  'performance progress achievement quota bought ordered orders billed stopped dormant unsold remaining ' +
  'january february march april june july august september october november december ' +
  // common words that must never be "corrected" into another
  'settle where there about given units price prices value count store stores shops checks owing debts money spent spend ' +
  'trips driver drivers status worst biggest largest number numbers carried unload loaded loading during since until ' +
  'before after every average details detail please thanks hello morning evening night could would should right wrong ' +
  'today yesterday first second third people their these those other others things doing being going really').split(' '));
let helpWordsAdded = false;

function editDistance(a: string, b: string, max: number) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], prev2[j - 2] + 1); // swapped letters
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}
const allowedTypos = (len: number) => (len >= 8 ? 2 : len >= 5 ? 1 : 0);

/** The question in plain lower-case English: short forms and Singlish replaced, misspelt question words fixed */
export function cleanQuestion(text: string, nameWords: Set<string> = new Set()): string {
  if (!helpWordsAdded) {
    // the help guide's own words are known words too
    for (const h of HELP) for (const k of [...h.keys, h.title]) for (const w of norm(k).split(' ')) if (w.length >= 4) VOCAB.add(w);
    helpWordsAdded = true;
  }
  let t = ` ${text.toLowerCase().replace(/[’']/g, '')} `;
  for (const [re, to] of SYNONYMS) t = t.replace(re, to);
  return t.replace(/[a-z]+/g, (w) => {
    const max = allowedTypos(w.length);
    if (!max || VOCAB.has(w) || nameWords.has(w)) return w;
    let best = '', bestD = max + 1;
    for (const v of VOCAB) {
      const dd = editDistance(w, v, max);
      if (dd < bestD) { best = v; bestD = dd; }
    }
    return best || w;
  }).replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------
export interface Range { from: Date; to: Date; label: string } // to is exclusive

const startOfDay = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const addDays = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const MON_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const monthIdx = (s: string) => MONTHS.findIndex(m => m.startsWith(s.slice(0, 3)));

function findDates(raw: string, now: Date) {
  const out: Array<{ at: number; end: number; date: Date }> = [];
  const today = startOfDay(now);
  const push = (at: number, len: number, y: number | null, m: number, d: number) => {
    if (m < 0 || m > 11 || d < 1 || d > 31) return;
    let yr = y ?? today.getFullYear();
    if (yr < 100) yr += 2000;
    let dt = new Date(yr, m, d);
    if (y == null && dt > today) dt = new Date(yr - 1, m, d); // "15 dec" in early January means last year
    if (dt.getDate() !== d) return;
    out.push({ at, end: at + len, date: dt });
  };
  for (const m of raw.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)) push(m.index!, m[0].length, +m[1], +m[2] - 1, +m[3]);
  for (const m of raw.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) push(m.index!, m[0].length, m[3] ? +m[3] : null, +m[2] - 1, +m[1]);
  for (const m of raw.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MON_RE}\\b\\.?(?:,?\\s+(\\d{4}))?`, 'g'))) push(m.index!, m[0].length, m[3] ? +m[3] : null, monthIdx(m[2]), +m[1]);
  for (const m of raw.matchAll(new RegExp(`\\b${MON_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4}))?`, 'g'))) push(m.index!, m[0].length, m[3] ? +m[3] : null, monthIdx(m[1]), +m[2]);
  out.sort((a, b) => a.at - b.at || b.end - a.end);
  const kept: typeof out = [];
  for (const d of out) if (!kept.length || d.at >= kept[kept.length - 1].end) kept.push(d);
  return kept;
}

export function parseRange(text: string, now = new Date()): Range | null {
  const raw = text.toLowerCase();
  const t = startOfDay(now);
  const day = (d: Date, label: string): Range => ({ from: d, to: addDays(d, 1), label });

  const dates = findDates(raw, now);
  if (dates.length >= 2) {
    const [a, b] = [dates[0].date, dates[1].date].sort((x, y) => x.getTime() - y.getTime());
    return { from: a, to: addDays(b, 1), label: `${fmtD(a)} to ${fmtD(b)}` };
  }
  if (/\bday before yesterday\b/.test(raw)) { const d = addDays(t, -2); return day(d, fmtD(d)); }
  if (/\byesterday\b/.test(raw)) { const d = addDays(t, -1); return day(d, `yesterday (${fmtD(d)})`); }
  if (/\b(today|todays|today's|tonight|this morning|so far today)\b/.test(raw)) return day(t, `today (${fmtD(t)})`);
  const lastN = raw.match(/\b(?:last|past|previous)\s+(\d{1,3})\s+days?\b/);
  if (lastN) { const n = Math.max(1, +lastN[1]); return { from: addDays(t, -(n - 1)), to: addDays(t, 1), label: `the last ${n} days` }; }
  const monday = addDays(t, -((t.getDay() + 6) % 7));
  if (/\b(this|current) week\b/.test(raw)) return { from: monday, to: addDays(t, 1), label: `this week (from ${fmtD(monday)})` };
  if (/\b(last|previous) week\b/.test(raw)) return { from: addDays(monday, -7), to: monday, label: `last week (${fmtD(addDays(monday, -7))} to ${fmtD(addDays(monday, -1))})` };
  const m1 = new Date(t.getFullYear(), t.getMonth(), 1);
  if (/\b(this|current) month\b|\bmonth to date\b/.test(raw)) return { from: m1, to: addDays(t, 1), label: `this month (${cap(MONTHS[t.getMonth()])} ${t.getFullYear()})` };
  if (/\b(last|previous) month\b/.test(raw)) {
    const p = new Date(t.getFullYear(), t.getMonth() - 1, 1);
    return { from: p, to: m1, label: `last month (${cap(MONTHS[p.getMonth()])} ${p.getFullYear()})` };
  }
  if (/\b(this|current) year\b|\byear to date\b/.test(raw)) return { from: new Date(t.getFullYear(), 0, 1), to: addDays(t, 1), label: `this year (${t.getFullYear()})` };
  if (/\b(last|previous) year\b/.test(raw)) return { from: new Date(t.getFullYear() - 1, 0, 1), to: new Date(t.getFullYear(), 0, 1), label: `last year (${t.getFullYear() - 1})` };
  if (dates.length === 1) return day(dates[0].date, fmtD(dates[0].date));

  // A month on its own: "december", "sales in nov 2026" ("may" only as "in may" or "may 2026")
  for (const m of raw.matchAll(new RegExp(`(\\b(?:in|of|for|during)\\s+)?\\b${MON_RE}\\b(?:\\s+(\\d{4}))?`, 'g'))) {
    if (m[2] === 'may' && !m[1] && !m[3]) continue;
    let yr = m[3] ? +m[3] : t.getFullYear();
    const mi = monthIdx(m[2]);
    if (!m[3] && new Date(yr, mi, 1) > t) yr -= 1;
    return { from: new Date(yr, mi, 1), to: new Date(yr, mi + 1, 1), label: `${cap(MONTHS[mi])} ${yr}` };
  }
  return null;
}

const presetRange = (kind: 'today' | 'month', now = new Date()): Range =>
  kind === 'today' ? parseRange('today', now)! : parseRange('this month', now)!;

// ---------------------------------------------------------------------------
// Names in the question: lorries, reps, routes, customers, products
// ---------------------------------------------------------------------------
type Kind = 'lorry' | 'rep' | 'route' | 'customer' | 'product';
interface Ent { kind: Kind; id: string; name: string }
interface Keyed { ent: Ent; words: Array<{ k: string; w: number }>; compacts: Array<{ k: string; w: number }> }

// Words never used on their own to recognise a name (too common, or words of the questions themselves)
const NOT_A_NAME = new Set(('stores store centre center super mart shop shops trade traders trading grocery mini the and enterprises enterprise ' +
  'food foods city town road new pack packet packets loose route routes lorry lorries rep reps customer customers product products sales sale ' +
  'stock bill bills cash credit today month week year total balance balances expense expenses top best fuel cheque cheques sold sell item items ' +
  'unit units with from this that last what which show list much many left owe owes owing outstanding warehouse free issue issues return returns ' +
  'damage good fresh large small medium special mixed plain sweet milk').split(' '));

let entityCache: { at: number; list: Keyed[]; words: Set<string> } | null = null;

async function loadEntities(prisma: any): Promise<{ list: Keyed[]; words: Set<string> }> {
  if (entityCache && Date.now() - entityCache.at < 60_000) return entityCache;
  const [lorries, reps, routes, customers, products] = await Promise.all([
    prisma.lorry.findMany({ select: { id: true, vehicleNumber: true, driverName: true } }),
    prisma.user.findMany({ where: { role: 'REP' }, select: { id: true, fullName: true, username: true } }),
    prisma.route.findMany({ select: { id: true, name: true, code: true } }),
    prisma.customer.findMany({ select: { id: true, name: true, code: true } }),
    prisma.product.findMany({ select: { id: true, name: true, sku: true } })
  ]);
  const list: Keyed[] = [];
  const add = (ent: Ent, fulls: string[], wordsFrom: string[], compacts: string[] = []) => {
    const words: Keyed['words'] = [];
    for (const f of fulls) { const k = norm(f || ''); if (k.length >= 3) words.push({ k, w: 20 + k.length }); }
    for (const src of wordsFrom) {
      for (const k of norm(src || '').split(' ')) {
        if (k.length >= 4 && !/^\d+$/.test(k) && !NOT_A_NAME.has(k)) words.push({ k, w: k.length });
      }
    }
    list.push({ ent, words, compacts: compacts.map(c => compact(c)).filter(c => c.length >= 4).map(k => ({ k, w: 20 + k.length })) });
  };
  for (const l of lorries) add({ kind: 'lorry', id: l.id, name: l.vehicleNumber }, [], [], [l.vehicleNumber]);
  for (const u of reps) add({ kind: 'rep', id: u.id, name: u.fullName }, [u.fullName, u.username], [u.fullName]);
  for (const r of routes) add({ kind: 'route', id: r.id, name: r.name }, [r.name], [r.name], [r.code]);
  for (const c of customers) add({ kind: 'customer', id: c.id, name: c.name }, [c.name], [c.name], [c.code]);
  for (const p of products) add({ kind: 'product', id: p.id, name: p.name }, [p.name], [p.name], [p.sku]);
  const words = new Set<string>();
  for (const it of list) for (const w of it.words) for (const part of w.k.split(' ')) if (part.length >= 3) words.add(part);
  entityCache = { at: Date.now(), list, words };
  return entityCache;
}

export type Found = Partial<Record<Kind, Ent[]>>;

export function matchEntities(text: string, list: Keyed[]): Found {
  const qn = ` ${norm(text)} `;
  const qc = compact(text);
  const tokens = qn.trim().split(' ').filter(t => t.length >= 5 && !VOCAB.has(t) && !NOT_A_NAME.has(t));
  const digits: string[] = text.match(/\b\d{3,5}\b/g) || [];
  const lorryWord = /\b(lorry|lorries|vehicle|van|truck)\b/i.test(text);
  const best: Partial<Record<Kind, { w: number; ents: Ent[] }>> = {};
  for (const item of list) {
    let w = 0;
    for (const { k, w: kw } of item.words) {
      if (kw > w && (qn.includes(` ${k} `) || qn.includes(` ${k}s `))) w = kw;
    }
    for (const { k, w: kw } of item.compacts) if (kw > w && qc.includes(k)) w = kw;
    // A name word typed with a small mistake ("janahita" for Janahitha) counts, a little lower
    if (!w && tokens.length) {
      for (const { k, w: kw } of item.words) {
        if (k.includes(' ') || k.length < 5) continue;
        const max = allowedTypos(k.length);
        if (tokens.some(t => t[0] === k[0] && editDistance(t, k, max) <= max)) w = Math.max(w, Math.min(kw, 19) - 1);
      }
    }
    // "lorry 1001": the number at the end of a vehicle number
    if (!w && item.ent.kind === 'lorry' && lorryWord) {
      const tail = (item.ent.name.match(/(\d+)\D*$/) || [])[1];
      if (tail && digits.includes(tail)) w = 15;
    }
    if (!w) continue;
    const b = best[item.ent.kind];
    if (!b || w > b.w) best[item.ent.kind] = { w, ents: [item.ent] };
    else if (w === b.w) b.ents.push(item.ent);
  }
  const out: Found = {};
  for (const k of Object.keys(best) as Kind[]) out[k] = best[k]!.ents;
  return out;
}

// ---------------------------------------------------------------------------
// Built-in help guide
// ---------------------------------------------------------------------------
interface HelpTopic { title: string; keys: string[]; answer: string }

export const HELP: HelpTopic[] = [
  {
    title: 'Load a lorry (gate pass)',
    keys: ['load', 'loading', 'morning load', 'gate pass', 'dispatch', 'load lorry', 'top up', 'topup', 'add stock to lorry'],
    answer: `Loading a lorry (Morning Lorry Load, Step 2):
- Open Morning Lorry Load, pick the lorry, add the products and quantities (Kg and Litre items can take decimals like 1.5), then press Load.
- The stock leaves the warehouse and goes onto the lorry. The first loading opens the trip's gate pass.
- Loading again before settlement adds to the same gate pass (a top-up); the button shows "Add to Gate Pass ...".
- Print the gate pass from the loading screen (normal or Bluetooth printer).`
  },
  {
    title: 'Full settlement (unload the lorry)',
    keys: ['settle', 'settlement', 'day end', 'end of day', 'unload', 'reconcile', 'reconciliation', 'close lorry', 'close the trip', 'return stock'],
    answer: `Full settlement (Day Settlement, Step 4):
- Open Day Settlement, pick the lorry and keep "Full settlement (unload)" selected.
- For each product, enter what actually came back (Actual Returned). Any shortage shows in red.
- Add route expenses (fuel, meals) with "Add Route Slip" if needed; they reduce the expected cash.
- Enter the driver's cash handover and press "Complete Settlement & Return Stock".
- Unsold stock goes back to the warehouse, the gate pass closes, and the lorry is at 0. The next loading opens a new gate pass.
Make sure the rep's phone has sent all its bills first.`
  },
  {
    title: 'Cash-only settlement (stock stays on the lorry)',
    keys: ['cash only', 'cash-only', 'without unloading', 'without unload', 'stay on lorry', 'stays on lorry', 'keep stock', 'keep the stock', 'carried over', 'carry over', 'carried', 'cash handover only', 'only cash'],
    answer: `Cash-only settlement:
- In Day Settlement pick the lorry and choose "Cash only (stock stays on lorry)".
- Enter only the driver's cash handover and press "Settle Cash Only".
- The gate pass closes with its sales and cash. The items stay on the lorry and a new gate pass opens at once with them as "Carried over". Nothing goes back to the warehouse.
- Later loadings add to the new gate pass. The next Full settlement counts everything, carried items included.
Make sure the rep's phone has sent all its bills first.`
  },
  {
    title: 'Enter a bill in the office',
    keys: ['office bill', 'bill entry', 'enter bill', 'paper bill', 'make a bill', 'create bill', 'new bill', 'add bill', 'counter bill', 'invoice'],
    answer: `Office Bill Entry (Step 3):
- Pick the lorry (or counter sale), the customer and the paper bill number if there is one.
- Add items and free issues, any returns (Good/Resale or Damage), the discount and the payment: Cash, Credit, Partial or Cheque.
- Save. Stock comes off the lorry, the customer's balance and the trip's figures update.`
  },
  {
    title: 'Edit a bill / change cash and credit',
    keys: ['edit bill', 'change bill', 'correct bill', 'modify bill', 'cash to credit', 'credit to cash', 'change payment', 'wrong bill', 'fix bill', 'edit'],
    answer: `Editing a bill (admins):
- Open the bill (from Clients & Accounts, Reports > Sales & Bills, or the trip), then press Edit.
- You can change items, quantities, free units, prices, discount and the paper bill number.
- Under "Payment on this bill" switch between Cash (fully paid), Credit and Partial. Cheque bills can't be switched; walk-in bills must be fully paid; money already collected later stays.
- Save. Stock, the customer's balance and the trip's figures adjust automatically.`
  },
  {
    title: 'Cancel a bill',
    keys: ['cancel bill', 'delete bill', 'void bill', 'remove bill', 'cancel'],
    answer: `Cancelling a bill: open the bill and press Cancel (admins). Its stock goes back, and the customer's balance and the trip's figures are reversed. Cancelled bills stay in the records marked CANCELLED.`
  },
  {
    title: 'Bill numbers',
    keys: ['bill number', 'bill numbers', 'numbering', 'order number', 'ord'],
    answer: `Bill numbers count up per lorry per day: ORD-YYYYMMDD-<last 4 of the lorry number>-001, -002, -003... Office bills use ORD-YYYYMMDD-0001. You can also store the paper bill number on each bill.`
  },
  {
    title: 'Collect a payment from a customer',
    keys: ['collect', 'collection', 'payment', 'receive payment', 'pay old bill', 'old dues', 'settle customer', 'debt payment', 'receipt'],
    answer: `Collecting a customer payment:
- Office: Clients & Accounts > open the customer > Collect Payment. Choose cash, cheque or bank transfer; the amount is set against their oldest unpaid bills.
- Rep app: pick the customer and press Collect.
Collections later are "old dues collected", not cash sales of the day.`
  },
  {
    title: 'Cheques',
    keys: ['cheque', 'cheques', 'check', 'bounce', 'bounced', 'post dated', 'pdc', 'deposit cheque', 'clear cheque'],
    answer: `Cheque Management:
- Every cheque received (on a bill or as a payment) is listed with its date and status: In hand, Deposited, Cleared or Bounced.
- Mark a cheque Deposited, Cleared or Bounced there. A bounced cheque goes back onto the customer's balance.`
  },
  {
    title: 'Returns from customers',
    keys: ['return', 'returns', 'good return', 'damage return', 'stale', 'expired', 'resale', 'market return', 'direct return'],
    answer: `Customer returns:
- Add returns on a bill, or in the rep app use Return for a return without a bill.
- Good (Resale) returns go back to the warehouse's sellable stock. Damage returns go to damage stock.
- The return value reduces the bill (or the customer's balance) and the rep's sales.`
  },
  {
    title: 'Free issues',
    keys: ['free issue', 'free issues', 'free', 'promotion', 'buy get', 'free stock'],
    answer: `Free issues: set "buy X get Y free" on a product in Warehouse Stock. Free units are billed at Rs. 0 and come from free-issue stock. Billed Free Issues (menu and Reports tab) shows what was given, item-wise.`
  },
  {
    title: 'Products and stock',
    keys: ['add product', 'new product', 'product price', 'change price', 'warehouse stock', 'stock adjust', 'low stock alert', 'kg', 'litre', 'decimal', 'unit'],
    answer: `Warehouse Stock (Step 1):
- Add or edit products: name, SKU, unit, selling price, cost price, low-stock alert, free-issue offer, default discount.
- Units Kg and Litre allow decimal quantities (1.5 = 1 Kg 500 g); other units are whole numbers.
- Stock goes up with goods received from suppliers and production runs, and down with loadings.`
  },
  {
    title: 'Customers, credit limits and bill-to-bill',
    keys: ['add customer', 'new customer', 'credit limit', 'bill to bill', 'max bills', 'unpaid bills', 'customer route', 'customer account'],
    answer: `Clients & Accounts:
- Add customers with their route, credit limit and the most unpaid bills allowed (Bill-to-Bill).
- With Bill-to-Bill, the rep must collect the old bill when making a new one once the limit is reached.
- Open a customer to see bills, payments and the running balance.`
  },
  {
    title: 'Lorry to lorry exchange',
    keys: ['transfer', 'exchange', 'route exchange', 'lorry to lorry', 'swap stock', 'v2v'],
    answer: `Moving stock between lorries on the road: Day Settlement > "Record Route Exchange Slip". Pick the from and to lorries and the items. Both gate passes show the transfer in or out.`
  },
  {
    title: 'Expenses',
    keys: ['expense', 'expenses', 'fuel', 'opex', 'spend', 'cost', 'add expense', 'route slip', 'meal'],
    answer: `Expenses & Opex: record an expense with category, amount and payment method; link it to a lorry and trip for route costs. Route expenses added in Day Settlement are taken off the cash the driver hands over.`
  },
  {
    title: 'Profit & Loss',
    keys: ['profit', 'loss', 'p&l', 'pnl', 'p l', 'margin', 'gross profit', 'net profit'],
    answer: `Profit & Loss (menu, and Reports > P&L): pick a period to see revenue, cost of sales, returns, expenses and profit, plus a product-by-product profit and margin table.`
  },
  {
    title: 'Reports',
    keys: ['report', 'reports', 'audit', 'lorry audit', 'vehicle returns', 'sales report', 'item wise', 'itemwise', 'receivables', 'stock movement', 'csv', 'print report', 'export'],
    answer: `Reports & Audit tabs: P&L, Lorry Audit (each lorry and gate pass: loaded, sold, free, returned, sales, cash, credit), Vehicle Returns, Sales Reps, Routes, Sales & Bills, Billed Free Issues, Stock Movements, Receivables and Payments. Most have date filters, print and CSV. You can also ask me, e.g. "top 10 products this month".`
  },
  {
    title: 'Reps, users and targets',
    keys: ['add rep', 'new rep', 'add user', 'user', 'users', 'password', 'login', 'target', 'targets', 'commission', 'assign lorry'],
    answer: `Fleet & Settings: add users (admin or rep), set passwords, link each rep to a lorry, and set daily and monthly targets. Lorries and routes are set up there too. Rep sales and targets are in Reports > Sales Reps.`
  },
  {
    title: 'Rep mobile app',
    keys: ['apk', 'mobile app', 'rep app', 'phone', 'install', 'update app', 'offline', 'sync', 'android'],
    answer: `Rep mobile app (Android):
- The rep logs in, picks the route and customer, builds the bill and prints by Bluetooth.
- It works offline: bills, payments and expenses are saved on the phone and sent when back online, keeping their bill number and time.
- To update, install the new APK over the old one. Don't uninstall first, or unsent bills are lost.`
  },
  {
    title: 'Printing',
    keys: ['print', 'printer', 'bluetooth', 'receipt print', 'thermal'],
    answer: `Printing: bills, gate passes and reports can print to a normal printer or, from the rep app and loading screen, to a Bluetooth thermal printer. Pair the printer in the phone's Bluetooth settings first.`
  },
  {
    title: 'Manufacturing, recipes and overhead',
    keys: ['manufacturing', 'production', 'recipe', 'bom', 'batch', 'overhead', 'production run', 'raw material', 'ingredients'],
    answer: `Manufacturing & BOM:
- Recipes list the ingredients for one batch. "Est. Overhead Cost per Batch" (gas, power, labour) is added to the ingredient cost.
- A production run uses the recipe x number of batches: ingredients come off stock, the product goes up, and its cost price = (ingredients + overhead) / quantity made.
- Entered a wrong overhead on a batch? Manufacturing > Production Runs > View / Edit on that batch > Edit next to Overhead Cost, type the right amount, Save. The unit cost and the product's cost price are recalculated, so Profit & Loss and every other report use the corrected cost.`
  },
  {
    title: 'Suppliers and purchases',
    keys: ['supplier', 'suppliers', 'purchase', 'purchase order', 'goods received', 'grn', 'buy stock'],
    answer: `Suppliers: add suppliers, record purchase orders and goods received (stock goes up), and track what you owe each supplier and the payments made.`
  },
  {
    title: 'HR and payroll',
    keys: ['hr', 'payroll', 'salary', 'salaries', 'attendance', 'advance', 'employee', 'employees', 'leave'],
    answer: `HR & Payroll: add employees, mark attendance, record salary advances and run payroll. Rep commission is worked out on their sales less discounts and returns.`
  },
  {
    title: 'Live map',
    keys: ['map', 'gps', 'location', 'track', 'tracking', 'where is the lorry', 'live'],
    answer: `Live Fleet Map shows where each rep's phone last reported its position, with the time.`
  },
  {
    title: 'Backups',
    keys: ['backup', 'backups', 'restore', 'export data'],
    answer: `Backups are in Fleet & Settings: download a backup file of the data, or restore one.`
  },
  {
    title: 'Dashboard',
    keys: ['dashboard', 'home', 'tiles', 'period sale'],
    answer: `Dashboard: today's or a chosen period's sales, cash, credit and targets, with a tile per lorry.`
  }
];

export function bestHelp(text: string): { topic: HelpTopic; score: number } | null {
  const skip = (x: string) => ` ${x} `.replace(/ (a|an|the|my|our|some) /g, ' ').replace(/ (a|an|the|my|our|some) /g, ' ').trim();
  const qn = ` ${skip(norm(text.replace(/&/g, ' and ')))} `;
  let best: { topic: HelpTopic; score: number } | null = null;
  for (const topic of HELP) {
    let score = 0;
    for (const key of topic.keys) {
      const k = skip(norm(key));
      if (k && (qn.includes(` ${k} `) || qn.includes(` ${k}s `) || qn.includes(` ${k}ing `) || qn.includes(` ${k}d `))) {
        score += k.split(' ').length * 2 - 1;
      }
    }
    if (score > 0 && (!best || score > best.score)) best = { topic, score };
  }
  return best;
}

// ---------------------------------------------------------------------------
// Understanding the question
// ---------------------------------------------------------------------------
export type Intent =
  | { type: 'greeting' }
  | { type: 'thanks' }
  | { type: 'help'; topic: HelpTopic }
  | { type: 'sales' }
  | { type: 'salesBy'; by: 'rep' | 'lorry' | 'route' | 'customer' }
  | { type: 'products' }
  | { type: 'balances' }
  | { type: 'customer' }
  | { type: 'lorry' }
  | { type: 'stock' }
  | { type: 'bill'; number: string }
  | { type: 'expenses' }
  | { type: 'cheques' }
  | { type: 'capabilities' }
  | { type: 'compare' }
  | { type: 'trend'; by: 'day' | 'month' }
  | { type: 'profit' }
  | { type: 'targets' }
  | { type: 'settlements' }
  | { type: 'returns' }
  | { type: 'inactive' }
  | { type: 'overLimit' }
  | { type: 'notSelling' }
  | { type: 'collections' };

export interface Parsed { intent: Intent | null; range: Range | null; found: Found; text: string }

const has = (re: RegExp, s: string) => re.test(s);

function billNumberIn(raw: string): string | null {
  const ord = raw.match(/\bord-[a-z0-9-]+/i);
  if (ord) return ord[0].toUpperCase();
  const m = raw.match(/\b(?:bill|invoice|order|receipt)\s*(?:no\.?|number|num|#)?\s*[:#]?\s*([a-z0-9][a-z0-9-]*\d[a-z0-9-]*)\b/i);
  return m ? m[1] : null;
}

export function detectIntent(text: string, found: Found, range: Range | null, raw: string = text): Intent | null {
  const q = ` ${norm(text)} `;
  if (/^ (help|menu|options|commands|what can you do|what can i ask|what do you know|what are you|who are you)\b/.test(q) && q.trim().split(' ').length <= 6) return { type: 'capabilities' };
  if (/^\s*(hi|hello|hey|hai|good (morning|afternoon|evening)|ayubowan|vanakkam)\b/.test(q) && q.trim().split(' ').length <= 4) return { type: 'greeting' };
  if (/^\s*(thanks|thank you|thank u|thx|ok|okay|great|nice|good)\b/.test(q) && q.trim().split(' ').length <= 4) return { type: 'thanks' };

  const howTo = has(/^ (how|where|why|can|could|is it|explain|tell me how|steps?|help|what is the way|what does|what is the meaning|meaning)\b/, q)
    && !has(/^ (how much|how many|can you show|can you list|can you give|can i see the (total|figures))\b/, q);
  const dataish = has(/\b(how much|how many|total|amount|figure|figures|show|list|give me|value|what was|what were|top|best|highest|lowest|most|least)\b/, q)
    || !!range || Object.keys(found).length > 0;

  const billNo = billNumberIn(raw);
  const salesWords = /\b(sale|sales|sell|sold|selling|revenue|turnover|income|takings|billed|bills|earned|earn|made|business)\b/;
  const owesWords = /\b(owe|owes|owing|outstanding|debt|debts|dues|receivable|receivables|unpaid|arrears|balance|balances|credit customers|debtors?)\b/;
  const groupWord = q.match(/\b(reps?|sales ?reps?|lorry|lorries|vehicles?|routes?|customers?|shops?)\b/);
  const groupBy = groupWord ? (/rep/.test(groupWord[1]) ? 'rep' : /lorr|vehicle/.test(groupWord[1]) ? 'lorry' : /route/.test(groupWord[1]) ? 'route' : 'customer') : null;

  let data: Intent | null = null;
  if (billNo && has(/\b(bill|invoice|order|receipt|ord)\b/, q)) data = { type: 'bill', number: billNo };
  else if (has(/\b(compare|comparison|compared|vs|versus|growth|grew|increase|increased|decrease|decreased|dropped|better than|worse than)\b/, q)) data = { type: 'compare' };
  else if (has(/\b(trend|trends|daily|day by day|per day|each day|by day|every day|day wise|monthly|per month|each month|by month|month by month|month wise|graph|chart)\b/, q)
    && !has(/\b(target|targets|expenses?)\b/, q)) data = { type: 'trend', by: has(/\b(monthly|per month|each month|by month|month by month|month wise)\b/, q) ? 'month' : 'day' };
  else if (has(/\b(profit|profits|profitable|margin|margins|loss|earnings)\b/, q)) data = { type: 'profit' };
  else if (has(/\b(target|targets|quota|achievement|achieved|progress)\b/, q)) data = { type: 'targets' };
  else if (has(/\b(settlements?|settled|shortages?|short|missing|handed over|handover|discrepanc(y|ies))\b/, q)) data = { type: 'settlements' };
  else if (has(/\b(over (the |their )?(credit )?limits?|above (the |their )?(credit )?limits?|exceed(ed|ing|s)? (the |their )?(credit )?limits?|credit limits?|near (the |their )?limits?)\b/, q)) data = { type: 'overLimit' };
  else if (has(/\b(inactive|dormant|stopped buying|not buying|not billed|no bills? (for|in|since)|havent (bought|ordered|billed)|did not (buy|order)|didnt (buy|order)|not (bought|ordered)|lost customers?|no orders?)\b/, q)) data = { type: 'inactive' };
  else if (has(/\b(not selling|not sold|no sales|unsold|dead stock|never sold|zero sales|didnt sell|did not sell)\b/, q)) data = { type: 'notSelling' };
  else if (has(/\b(returns?|returned|damages?|damaged|stale|expired)\b/, q) && (dataish || !howTo)) data = { type: 'returns' };
  else if ((has(/\b(collections?|payments?|old dues|dues collected)\b/, q) || (has(/\b(collected|received)\b/, q) && !has(/\b(cash|sales?)\b/, q))) && !found.customer && !has(/\bcheques?\b/, q) && (dataish || !howTo)) data = { type: 'collections' };
  else if (has(/\b(cheques?|checks?|pdc)\b/, q) && !howTo) data = { type: 'cheques' };
  else if (has(owesWords, q) && !has(/\bstock\b/, q)) data = found.customer ? { type: 'customer' } : { type: 'balances' };
  else if (groupBy && has(/\b(by|per|each|wise|which|who|best|top|most|highest|lowest|least|ranking|rank|compare)\b/, q)
    && (has(salesWords, q) || has(/\b(top|best) (reps?|customers?|shops?|routes?|lorr(y|ies))\b/, q)) && !(groupBy === 'customer' && found.customer)) data = { type: 'salesBy', by: groupBy as any };
  else if (has(/\b(top|best|most|least|slow|slowest|fast|fastest|moving|popular|item ?wise|itemwise|product ?wise|which (products?|items?)|(products?|items?) sold|sold items|sold products)\b/, q)
    && (has(salesWords, q) || has(/\b(products?|items?)\b/, q))) data = { type: 'products' };
  else if (found.product && has(/\b(sold|sell|selling|sales|sale)\b/, q)) data = { type: 'products' };
  else if (has(/\b(expense|expenses|spent|spend|spending|fuel|opex)\b/, q)) data = { type: 'expenses' };
  else if ((found.lorry || found.rep || found.route) && has(salesWords, q) && !has(/\b(on the lorry|left|remaining|stock)\b/, q)) data = { type: 'sales' };
  else if (has(/\b(lorry|lorries|vehicles?|van|truck|gate ?pass|trip|fleet|on the road)\b/, q) || found.lorry) data = { type: 'lorry' };
  else if (has(/\b(stock|stocks|inventory|warehouse|in hand|remaining|reorder|out of stock|running out|low|left)\b/, q)) data = { type: 'stock' };
  else if (found.customer) data = { type: 'customer' };
  else if (has(salesWords, q) || has(/\b(cash|credit given|collections?|collected)\b/, q) || ((found.rep || found.route) && range)) data = { type: 'sales' };
  else if (found.product) data = { type: 'stock' };
  else if (range && has(/\b(total|totals|summary|figures|how did we do|how was)\b/, q)) data = { type: 'sales' };

  const help = bestHelp(text);
  if (data && (dataish || !howTo)) return data;
  if (help && help.score >= (howTo ? 1 : 2)) return { type: 'help', topic: help.topic };
  if (data) return data;
  if (help && howTo) return { type: 'help', topic: help.topic };
  return null;
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------
interface Answer { reply: string; suggestions?: string[] }

function filterText(f: Found) {
  const parts: string[] = [];
  if (f.lorry?.length === 1) parts.push(`lorry ${f.lorry[0].name}`);
  if (f.rep?.length === 1) parts.push(`rep ${f.rep[0].name}`);
  if (f.route?.length === 1) parts.push(`route ${f.route[0].name}`);
  if (f.customer?.length === 1) parts.push(f.customer[0].name);
  return parts.length ? ` for ${parts.join(', ')}` : '';
}

function orderFilter(f: Found) {
  return {
    ...(f.lorry?.length === 1 ? { lorryId: f.lorry[0].id } : {}),
    ...(f.rep?.length === 1 ? { repId: f.rep[0].id } : {}),
    ...(f.route?.length === 1 ? { routeId: f.route[0].id } : {}),
    ...(f.customer?.length === 1 ? { customerId: f.customer[0].id } : {})
  };
}

/** When a name matched several records, ask which one */
function ambiguity(f: Found, kinds: Kind[]): Answer | null {
  for (const k of kinds) {
    const list = f[k];
    if (list && list.length > 1) {
      const names = list.slice(0, 8).map(e => e.name);
      return {
        reply: `That matches ${list.length} ${k === 'lorry' ? 'lorries' : k + 's'}: ${names.join(', ')}${list.length > 8 ? ', ...' : ''}. Which one do you mean? Use the full name.`,
        suggestions: names.slice(0, 4)
      };
    }
  }
  return null;
}

function makeAnswerers(d: AssistantDeps) {
  const { prisma } = d;
  const when = (r: Range) => ({ gte: r.from, lt: r.to });

  async function sales(r: Range, f: Found): Promise<Answer> {
    const amb = ambiguity(f, ['lorry', 'rep', 'route', 'customer']); if (amb) return amb;
    const where = { status: { not: 'CANCELLED' }, createdAt: when(r), ...orderFilter(f) };
    const [orders, cancelled] = await Promise.all([
      prisma.order.findMany({
        where,
        select: { netTotal: true, subtotal: true, discountAmount: true, returnAmount: true, paidAmount: true, cashReceived: true, paymentMethod: true, customerId: true,
          allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } } }
      }),
      prisma.order.count({ where: { ...where, status: 'CANCELLED' } })
    ]);
    let net = 0, gross = 0, disc = 0, ret = 0, cash = 0, cheque = 0, credit = 0;
    for (const o of orders) {
      const s = d.splitBillAtBilling(o);
      net += o.netTotal || 0; gross += o.subtotal || 0; disc += o.discountAmount || 0; ret += o.returnAmount || 0; credit += s.credit;
      if (o.paymentMethod === 'CHEQUE') cheque += s.paid; else cash += s.paid;
    }
    const pf = orderFilter(f) as any;
    const pays = await prisma.customerPayment.findMany({
      where: { createdAt: when(r), ...(pf.lorryId ? { lorryId: pf.lorryId } : {}), ...(pf.customerId ? { customerId: pf.customerId } : {}) },
      select: { amount: true, paymentMethod: true, chequeStatus: true, createdAt: true, allocations: { select: { order: { select: { paymentMethod: true, createdAt: true } } } } }
    });
    const dues = pays.filter((p: any) => !d.isBillTimeCheque(p) && p.chequeStatus !== 'BOUNCED');
    const duesTotal = dues.reduce((s: number, p: any) => s + (p.amount || 0), 0);
    const duesCash = dues.filter((p: any) => p.paymentMethod === 'CASH').reduce((s: number, p: any) => s + (p.amount || 0), 0);
    if (!orders.length && !duesTotal) {
      return { reply: `No bills${filterText(f)} for ${r.label}.`, suggestions: ['Sales this month', 'Sales yesterday'] };
    }
    const lines = [
      `Sales${filterText(f)}, ${r.label}:`,
      `- Bills: ${orders.length}${cancelled ? ` (plus ${cancelled} cancelled)` : ''}${orders.length ? `, to ${new Set(orders.map((o: any) => o.customerId)).size} customers` : ''}`,
      `- Net sales: ${rs(net)}${orders.length ? ` (average bill ${rs(net / orders.length)})` : ''}`,
      `- Paid on the bills: ${rs(cash + cheque)}${cheque ? ` (cash ${rs(cash)}, cheque ${rs(cheque)})` : ''}`,
      `- Credit given: ${rs(credit)}`
    ];
    if (disc || ret) lines.push(`- Discounts ${rs(disc)}, returns taken off ${rs(ret)} (before these: ${rs(gross)})`);
    lines.push(`- Old dues collected: ${rs(duesTotal)}${duesTotal && duesCash !== duesTotal ? ` (cash ${rs(duesCash)})` : ''}`);
    if (pf.repId || pf.routeId) lines.push('(Old dues are counted for all reps and routes.)');
    const isToday = r.label.startsWith('today');
    return { reply: lines.join('\n'), suggestions: [isToday ? 'Compare today with yesterday' : `Compare ${r.label.split(' (')[0]} with the period before${filterText(f)}`, 'Top 10 products ' + (isToday ? 'today' : 'this month'), 'Sales by rep this month'] };
  }

  async function salesBy(r: Range, by: 'rep' | 'lorry' | 'route' | 'customer', f: Found, limit: number): Promise<Answer> {
    const key = by === 'rep' ? 'repId' : by === 'lorry' ? 'lorryId' : by === 'route' ? 'routeId' : 'customerId';
    const orders = await prisma.order.findMany({
      where: { status: { not: 'CANCELLED' }, createdAt: when(r), ...orderFilter(f) },
      select: { [key]: true, netTotal: true }
    });
    const m = new Map<string, { net: number; bills: number }>();
    for (const o of orders) {
      const k = (o as any)[key] || '';
      const v = m.get(k) || { net: 0, bills: 0 };
      v.net += o.netTotal || 0; v.bills++;
      m.set(k, v);
    }
    const ids = [...m.keys()].filter(Boolean);
    const names = new Map<string, string>();
    if (by === 'rep') for (const u of await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } })) names.set(u.id, u.fullName);
    if (by === 'lorry') for (const l of await prisma.lorry.findMany({ where: { id: { in: ids } }, select: { id: true, vehicleNumber: true } })) names.set(l.id, l.vehicleNumber);
    if (by === 'route') for (const x of await prisma.route.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })) names.set(x.id, x.name);
    if (by === 'customer') for (const c of await prisma.customer.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })) names.set(c.id, c.name);
    const rows = [...m.entries()].sort((a, b) => b[1].net - a[1].net);
    if (!rows.length) return { reply: `No bills for ${r.label}.` };
    const none = by === 'rep' ? '(office / no rep)' : by === 'lorry' ? '(office / no lorry)' : by === 'route' ? '(no route)' : '(unknown)';
    const total = rows.reduce((s, x) => s + x[1].net, 0);
    const shown = rows.slice(0, limit);
    return {
      reply: [`Sales by ${by}, ${r.label} (total ${rs(total)}):`,
        ...shown.map(([k, v], i) => `${i + 1}. ${k ? names.get(k) || k : none}: ${rs(v.net)} (${v.bills} bill${v.bills === 1 ? '' : 's'})`),
        ...(rows.length > shown.length ? [`...and ${rows.length - shown.length} more.`] : [])].join('\n')
    };
  }

  async function products(r: Range, f: Found, limit: number, least: boolean): Promise<Answer> {
    const amb = ambiguity(f, ['lorry', 'rep', 'route', 'customer']); if (amb) return amb;
    const where = { status: { not: 'CANCELLED' }, createdAt: when(r), ...orderFilter(f) };
    const only = f.product?.map(p => p.id);
    const items = await prisma.orderItem.findMany({
      where: { order: where, ...(only ? { productId: { in: only } } : {}) },
      select: { productId: true, quantity: true, freeQuantity: true, lineTotal: true }
    });
    const m = new Map<string, { units: number; free: number; amount: number }>();
    for (const i of items) {
      const v = m.get(i.productId) || { units: 0, free: 0, amount: 0 };
      v.units += i.quantity || 0; v.free += i.freeQuantity || 0; v.amount += i.lineTotal || 0;
      m.set(i.productId, v);
    }
    if (only) for (const id of only) if (!m.has(id)) m.set(id, { units: 0, free: 0, amount: 0 });
    const prods = await prisma.product.findMany({ where: { id: { in: [...m.keys()] } }, select: { id: true, name: true, unit: true } });
    const pn = new Map(prods.map((p: any) => [p.id, p]));
    const rows = [...m.entries()].sort((a, b) => least ? a[1].amount - b[1].amount : b[1].amount - a[1].amount);
    if (!rows.length) return { reply: `Nothing was sold${filterText(f)} in ${r.label}.` };
    const shown = rows.slice(0, only ? LIST_CAP : limit);
    const unit = (id: string) => (pn.get(id) as any)?.unit || '';
    return {
      reply: [
        only ? `Sales of ${only.length === 1 ? f.product![0].name : 'those products'}${filterText(f)}, ${r.label}:`
          : `${least ? 'Lowest' : 'Top'} ${shown.length} products by sales${filterText(f)}, ${r.label}:`,
        ...shown.map(([id, v], i) => `${i + 1}. ${(pn.get(id) as any)?.name || 'Item'}: ${qf(v.units)} ${unit(id)}${v.free ? ` (+${qf(v.free)} free)` : ''}, ${rs(v.amount)}`),
        ...(!only && rows.length > shown.length ? [`(${rows.length} products sold in all. Amounts are before bill discounts and returns.)`] : [])
      ].join('\n'),
      suggestions: least ? undefined : [`Lowest selling products ${r.label.split(' (')[0]}`]
    };
  }

  async function balances(f: Found, limit: number): Promise<Answer> {
    const amb = ambiguity(f, ['route']); if (amb) return amb;
    const where = { outstandingBalance: { gt: 0.009 }, ...(f.route?.length === 1 ? { routeId: f.route[0].id } : {}) };
    const [rows, agg] = await Promise.all([
      prisma.customer.findMany({ where, include: { route: { select: { name: true } } }, orderBy: { outstandingBalance: 'desc' }, take: limit }),
      prisma.customer.aggregate({ where, _sum: { outstandingBalance: true }, _count: { _all: true } })
    ]);
    if (!rows.length) return { reply: `No customer owes anything${filterText(f)}.` };
    return {
      reply: [`Customers owing${filterText(f)}: ${agg._count._all}, total ${rs(agg._sum.outstandingBalance || 0)}. Highest first:`,
        ...rows.map((c: any, i: number) => `${i + 1}. ${c.name} (${c.code}${c.route ? `, ${c.route.name}` : ''}): ${rs(c.outstandingBalance)}`)].join('\n'),
      suggestions: rows[0] ? [`Details of ${rows[0].name}`] : undefined
    };
  }

  async function customer(f: Found): Promise<Answer> {
    const amb = ambiguity(f, ['customer']); if (amb) return amb;
    const c = await prisma.customer.findUnique({ where: { id: f.customer![0].id }, include: { route: { select: { name: true } } } });
    if (!c) return { reply: 'I could not find that customer.' };
    const [bills, pays] = await Promise.all([
      prisma.order.findMany({ where: { customerId: c.id }, orderBy: { createdAt: 'desc' }, take: 5,
        select: { orderNumber: true, paperBillNumber: true, createdAt: true, netTotal: true, balanceAmount: true, paymentMethod: true, status: true } }),
      prisma.customerPayment.findMany({ where: { customerId: c.id }, orderBy: { createdAt: 'desc' }, take: 3,
        select: { createdAt: true, amount: true, paymentMethod: true, chequeStatus: true } })
    ]);
    const unpaid = await prisma.order.count({ where: { customerId: c.id, status: { not: 'CANCELLED' }, balanceAmount: { gt: 0.009 } } });
    const lines = [
      `${c.name} (${c.code}${c.route ? `, ${c.route.name}` : ''}${c.phone ? `, ${c.phone}` : ''}):`,
      `- Outstanding: ${rs(c.outstandingBalance)} (credit limit ${rs(c.creditLimit)}), unpaid bills: ${unpaid}`,
      bills.length ? '- Latest bills:' : '- No bills yet.',
      ...bills.map((b: any) => `   ${b.paperBillNumber || b.orderNumber}, ${fmtD(new Date(b.createdAt))}: ${rs(b.netTotal)}, ${b.status === 'CANCELLED' ? 'cancelled' : b.balanceAmount > 0.009 ? `${rs(b.balanceAmount)} due` : 'paid'} (${b.paymentMethod})`),
      ...(pays.length ? ['- Latest payments:', ...pays.map((p: any) => `   ${fmtD(new Date(p.createdAt))}: ${rs(p.amount)} ${p.paymentMethod}${p.chequeStatus && p.paymentMethod === 'CHEQUE' ? ` (${p.chequeStatus})` : ''}`)] : [])
    ];
    return { reply: lines.join('\n'), suggestions: [`Sales of ${c.name} this month`] };
  }

  async function lorries(f: Found): Promise<Answer> {
    const ids = f.lorry?.map(l => l.id);
    const list = await prisma.lorry.findMany({ where: ids ? { id: { in: ids } } : {}, include: { route: { select: { name: true } }, users: { select: { fullName: true } } }, orderBy: { vehicleNumber: 'asc' }, take: LIST_CAP });
    if (!list.length) return { reply: 'No lorries are set up yet. Add them in Fleet & Settings.' };
    const blocks: string[] = [];
    for (const l of list) {
      const open = await prisma.lorryLoading.findFirst({ where: { lorryId: l.id, status: { in: ['LOADED', 'IN_TRANSIT'] } }, orderBy: { date: 'desc' }, include: { items: true } });
      const stock = await prisma.lorryStock.findMany({ where: { lorryId: l.id, OR: [{ quantity: { gt: 0.0001 } }, { freeQuantity: { gt: 0.0001 } }] },
        include: { product: { select: { name: true, unit: true } } }, orderBy: { quantity: 'desc' } });
      const head = `${l.vehicleNumber} (${[l.driverName, l.route?.name, l.users.map((u: any) => u.fullName).join(', ')].filter(Boolean).join(', ')})`;
      const lines = [head];
      if (open) {
        const t = await d.computeLoadingTotals(prisma, open.id);
        const carried = open.items.reduce((s: number, i: any) => s + (i.carriedInQty || 0) + (i.carriedInFreeQty || 0), 0);
        lines.push(`- Gate pass ${open.loadingNumber}, opened ${fmtD(new Date(open.date))}: ${qf(open.totalLoadedItems)} units loaded${carried ? ` + ${qf(carried)} carried over` : ''}`);
        lines.push(`- Sold ${qf(t?.totalSoldItems)} units${t?.totalFreeItems ? ` (+${qf(t.totalFreeItems)} free)` : ''}, sales ${rs(t?.totalSalesAmount)}, cash ${rs(t?.cashCollected)}, credit ${rs(t?.creditGiven)}`);
      } else {
        lines.push('- No open gate pass (not loaded, or settled).');
      }
      if (stock.length) {
        const total = stock.reduce((s: number, x: any) => s + x.quantity + x.freeQuantity, 0);
        const show = stock.slice(0, ids ? LIST_CAP : 6).map((x: any) => `${x.product?.name} ${qf(x.quantity)}${x.freeQuantity ? ` (+${qf(x.freeQuantity)} free)` : ''}`);
        lines.push(`- On the lorry now (${qf(total)} units): ${show.join(', ')}${stock.length > show.length ? `, and ${stock.length - show.length} more` : ''}`);
      } else if (open) {
        lines.push('- Nothing left on the lorry.');
      }
      blocks.push(lines.join('\n'));
    }
    return { reply: blocks.join('\n\n') };
  }

  async function stock(text: string, f: Found): Promise<Answer> {
    const q = norm(text);
    if (f.product?.length) {
      const ids = f.product.map(p => p.id);
      const [prods, onLorries] = await Promise.all([
        prisma.product.findMany({ where: { id: { in: ids } }, orderBy: { name: 'asc' } }),
        prisma.lorryStock.groupBy({ by: ['productId'], where: { productId: { in: ids } }, _sum: { quantity: true, freeQuantity: true } })
      ]);
      const ol = new Map(onLorries.map((x: any) => [x.productId, (x._sum.quantity || 0) + (x._sum.freeQuantity || 0)]));
      return {
        reply: ['Stock now:', ...prods.slice(0, LIST_CAP).map((p: any) =>
          `- ${p.name}: ${qf(p.currentStock)} ${p.unit} in the warehouse${p.freeStock ? `, ${qf(p.freeStock)} free-issue` : ''}${p.damageStock ? `, ${qf(p.damageStock)} damaged` : ''}; ${qf(Number(ol.get(p.id) || 0))} on lorries${(p.currentStock || 0) <= (p.minStockAlert || 0) ? ' (LOW)' : ''}`)].join('\n')
      };
    }
    const all = await prisma.product.findMany({ orderBy: { name: 'asc' } });
    const low = all.filter((p: any) => (p.currentStock || 0) <= (p.minStockAlert || 0));
    const out = low.filter((p: any) => (p.currentStock || 0) <= 0);
    const rows = (/\b(out of stock|no stock|zero|finished)\b/.test(q) ? out : low).slice(0, LIST_CAP);
    const head = /\b(out of stock|no stock|zero|finished)\b/.test(q)
      ? `${out.length} products are out of stock:`
      : `${all.length} products; ${low.length} at or below their low-stock alert${out.length ? ` (${out.length} at 0)` : ''}:`;
    if (!rows.length) return { reply: low.length ? head : `All ${all.length} products are above their low-stock alert.`, suggestions: ['Stock of <product name>'] };
    return {
      reply: [head, ...rows.map((p: any) => `- ${p.name}: ${qf(p.currentStock)} ${p.unit} (alert at ${p.minStockAlert})${p.isRawMaterial ? ' [raw material]' : ''}`),
        ...(low.length > rows.length ? [`...and ${low.length - rows.length} more.`] : [])].join('\n')
    };
  }

  async function bill(number: string): Promise<Answer> {
    const n = number.trim();
    let match = await prisma.order.findFirst({ where: { OR: [{ orderNumber: n }, { paperBillNumber: n }] }, select: { id: true } });
    if (!match) {
      const like = await prisma.order.findMany({
        where: { OR: [{ orderNumber: d.textMatch(n) }, { paperBillNumber: d.textMatch(n) }] }, orderBy: { createdAt: 'desc' }, take: 8,
        select: { id: true, orderNumber: true, createdAt: true, netTotal: true, customer: { select: { name: true } } }
      });
      if (!like.length) return { reply: `No bill with number "${n}".` };
      if (like.length > 1) {
        return {
          reply: [`Several bills match "${n}" (latest first):`, ...like.map((b: any) => `- ${b.orderNumber}, ${fmtD(new Date(b.createdAt))}, ${b.customer?.name}: ${rs(b.netTotal)}`)].join('\n'),
          suggestions: like.slice(0, 3).map((b: any) => `Bill ${b.orderNumber}`)
        };
      }
      match = like[0];
    }
    const o = await prisma.order.findUnique({
      where: { id: match.id },
      include: { customer: true, lorry: true, items: { include: { product: true } }, returns: { include: { product: true } },
        allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } } }
    });
    const s = d.splitBillAtBilling(o);
    return {
      reply: [
        `Bill ${o.orderNumber}${o.paperBillNumber ? ` (paper ${o.paperBillNumber})` : ''}, ${fmtD(new Date(o.createdAt))}${o.status === 'CANCELLED' ? ', CANCELLED' : ''}`,
        `- Customer: ${o.customer?.name}${o.lorry ? `, lorry ${o.lorry.vehicleNumber}` : ''}`,
        ...o.items.slice(0, LIST_CAP).map((i: any) => `- ${i.product?.name}: ${qf(i.quantity)} x ${rs(i.unitPrice)} = ${rs(i.lineTotal)}${i.freeQuantity ? ` (+${qf(i.freeQuantity)} free)` : ''}`),
        ...o.returns.slice(0, LIST_CAP).map((x: any) => `- Return ${x.returnType === 'DAMAGE' ? '(damage)' : '(good)'}: ${x.product?.name} ${qf(x.quantity)} = -${rs(x.total)}`),
        `- Net total ${rs(o.netTotal)}${o.discountAmount ? ` after ${rs(o.discountAmount)} discount` : ''}; ${o.paymentMethod}, paid on the bill ${rs(s.paid)}; due now ${rs(o.status === 'CANCELLED' ? 0 : o.balanceAmount)}`
      ].join('\n')
    };
  }

  async function expenses(r: Range, f: Found): Promise<Answer> {
    const amb = ambiguity(f, ['lorry']); if (amb) return amb;
    const rows = await prisma.expense.findMany({ where: { date: when(r), ...(f.lorry?.length === 1 ? { lorryId: f.lorry[0].id } : {}) }, select: { category: true, amount: true } });
    if (!rows.length) return { reply: `No expenses${filterText(f)} for ${r.label}.` };
    const by = new Map<string, number>();
    for (const e of rows) by.set(e.category, (by.get(e.category) || 0) + (e.amount || 0));
    const total = rows.reduce((s: number, e: any) => s + (e.amount || 0), 0);
    return {
      reply: [`Expenses${filterText(f)}, ${r.label}: ${rs(total)} (${rows.length} entries)`,
        ...[...by.entries()].sort((a, b) => b[1] - a[1]).map(([c, a]) => `- ${c.replace(/_/g, ' ').toLowerCase()}: ${rs(a)}`)].join('\n')
    };
  }

  async function cheques(): Promise<Answer> {
    const inHand = await prisma.customerPayment.findMany({
      where: { paymentMethod: 'CHEQUE', chequeStatus: { in: ['PENDING', 'DEPOSITED'] } },
      include: { customer: { select: { name: true } } }, orderBy: { chequeDate: 'asc' }
    });
    const since = addDays(startOfDay(new Date()), -30);
    const bounced = await prisma.customerPayment.findMany({ where: { paymentMethod: 'CHEQUE', chequeStatus: 'BOUNCED', updatedAt: { gte: since } }, select: { amount: true } });
    const total = inHand.reduce((s: number, p: any) => s + (p.amount || 0), 0);
    const lines = [`Cheques not yet cleared: ${inHand.length}, total ${rs(total)}.`];
    for (const p of inHand.slice(0, 10)) {
      lines.push(`- ${p.customer?.name}: ${rs(p.amount)}, cheque ${p.chequeNumber || '-'}${p.bankName ? ` ${p.bankName}` : ''}, dated ${p.chequeDate ? fmtD(new Date(p.chequeDate)) : '-'} (${p.chequeStatus === 'DEPOSITED' ? 'deposited' : 'in hand'})`);
    }
    if (inHand.length > 10) lines.push(`...and ${inHand.length - 10} more (see Cheque Management).`);
    if (bounced.length) lines.push(`Bounced in the last 30 days: ${bounced.length}, ${rs(bounced.reduce((s: number, p: any) => s + (p.amount || 0), 0))}.`);
    return { reply: lines.join('\n') };
  }

  // Bills of a period, totalled (for comparisons and trends)
  async function salesTotals(r: Range, f: Found) {
    const orders = await prisma.order.findMany({
      where: { status: { not: 'CANCELLED' }, createdAt: when(r), ...orderFilter(f) },
      select: { netTotal: true, paidAmount: true, cashReceived: true, paymentMethod: true, customerId: true, createdAt: true,
        allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } } }
    });
    let net = 0, paid = 0, credit = 0;
    for (const o of orders) { const sp = d.splitBillAtBilling(o); net += o.netTotal || 0; paid += sp.paid; credit += sp.credit; }
    return { orders, net, paid, credit, bills: orders.length, customers: new Set(orders.map((o: any) => o.customerId)).size };
  }

  const change = (now: number, before: number, money = true) => {
    const fm = (n: number) => (money ? rs(n) : qf(n));
    if (Math.abs(before) < 0.005) return `${fm(now)} vs ${fm(before)}`;
    const pct = ((now - before) / Math.abs(before)) * 100;
    const how = Math.abs(pct) < 0.05 ? 'no change' : `${pct > 0 ? '▲ up' : '▼ down'} ${Math.abs(pct).toFixed(1)}%`;
    return `${fm(now)} vs ${fm(before)} (${how})`;
  };

  async function compare(a: Range, b: Range, f: Found, metric: 'sales' | 'expenses' | 'profit'): Promise<Answer> {
    const amb = ambiguity(f, ['lorry', 'rep', 'route', 'customer']); if (amb) return amb;
    if (metric === 'profit') {
      const [x, y] = await Promise.all([d.computeProfitAndLoss(a.from, new Date(a.to.getTime() - 1)), d.computeProfitAndLoss(b.from, new Date(b.to.getTime() - 1))]);
      return {
        reply: [`Profit, ${a.label} vs ${b.label}:`,
          `- Sales after discounts and returns: ${change(x.summary.netRevenue, y.summary.netRevenue)}`,
          `- Gross profit: ${change(x.summary.grossProfit, y.summary.grossProfit)}`,
          `- Expenses: ${change(x.summary.totalExpenses, y.summary.totalExpenses)}`,
          `- Net profit: ${change(x.summary.netOperatingProfit, y.summary.netOperatingProfit)}`,
          ...(Object.keys(f).length ? ['(Profit is for the whole business.)'] : [])].join('\n')
      };
    }
    if (metric === 'expenses') {
      const sum = async (r: Range) => (await prisma.expense.aggregate({ where: { date: when(r), ...(f.lorry?.length === 1 ? { lorryId: f.lorry[0].id } : {}) }, _sum: { amount: true } }))._sum.amount || 0;
      const [x, y] = await Promise.all([sum(a), sum(b)]);
      return { reply: `Expenses${f.lorry?.length === 1 ? ` for lorry ${f.lorry[0].name}` : ''}, ${a.label} vs ${b.label}:\n- ${change(x, y)}` };
    }
    const [x, y] = await Promise.all([salesTotals(a, f), salesTotals(b, f)]);
    return {
      reply: [`Sales${filterText(f)}, ${a.label} vs ${b.label}:`,
        `- Net sales: ${change(x.net, y.net)}`,
        `- Bills: ${change(x.bills, y.bills, false)}`,
        `- Average bill: ${change(x.bills ? x.net / x.bills : 0, y.bills ? y.net / y.bills : 0)}`,
        `- Customers billed: ${change(x.customers, y.customers, false)}`,
        `- Paid on the bills: ${change(x.paid, y.paid)}`,
        `- Given on credit: ${change(x.credit, y.credit)}`].join('\n'),
      suggestions: ['Daily sales this month', 'Compare profit this month with last month']
    };
  }

  async function trend(r: Range, by: 'day' | 'month', f: Found): Promise<Answer> {
    const amb = ambiguity(f, ['lorry', 'rep', 'route', 'customer']); if (amb) return amb;
    const end = new Date(Math.min(r.to.getTime(), addDays(startOfDay(new Date()), 1).getTime()));
    const days = Math.round((end.getTime() - r.from.getTime()) / 86400000);
    if (days <= 0) return { reply: `${cap(r.label)} has not started yet.` };
    if (by === 'day' && days > 62) by = 'month';
    const t = await salesTotals({ ...r, to: end }, f);
    const keyOf = (dt: Date) => (by === 'day' ? `${dt.getFullYear()}-${dt.getMonth()}-${dt.getDate()}` : `${dt.getFullYear()}-${dt.getMonth()}`);
    const buckets: Array<{ label: string; v: number; n: number }> = [];
    const idx = new Map<string, number>();
    for (let c = new Date(r.from); c < end; c = by === 'day' ? addDays(c, 1) : new Date(c.getFullYear(), c.getMonth() + 1, 1)) {
      idx.set(keyOf(c), buckets.length);
      buckets.push({
        label: by === 'day' ? `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][c.getDay()]} ${fmtD(c).replace(/ \d{4}$/, '')}` : `${cap(MONTHS[c.getMonth()]).slice(0, 3)} ${c.getFullYear()}`,
        v: 0, n: 0
      });
    }
    for (const o of t.orders) { const i = idx.get(keyOf(new Date(o.createdAt))); if (i !== undefined) { buckets[i].v += o.netTotal || 0; buckets[i].n++; } }
    const max = Math.max(...buckets.map(x => x.v), 1);
    const withSales = buckets.filter(x => x.n > 0);
    if (!withSales.length) return { reply: `No bills${filterText(f)} in ${r.label}.` };
    const best = withSales.reduce((a, x) => (x.v > a.v ? x : a));
    const worst = withSales.reduce((a, x) => (x.v < a.v ? x : a));
    const unit = by === 'day' ? 'day' : 'month';
    return {
      reply: [
        `${by === 'day' ? 'Daily' : 'Monthly'} sales${filterText(f)}, ${r.label}:`,
        ...withSales.map(x => `${x.label}: ${rs(x.v)} (${x.n} bill${x.n === 1 ? '' : 's'}) ${'█'.repeat(Math.max(1, Math.round((x.v / max) * 10)))}`),
        ...(withSales.length < buckets.length ? [`No bills on the other ${buckets.length - withSales.length} ${unit}${buckets.length - withSales.length === 1 ? '' : 's'}.`] : []),
        `Total ${rs(t.net)} from ${t.bills} bills; average ${rs(t.net / buckets.length)} a ${unit} over ${buckets.length} ${unit}s${withSales.length < buckets.length ? ` (${rs(t.net / withSales.length)} a ${unit} with sales)` : ''}.`,
        ...(withSales.length > 1 ? [`Best ${unit}: ${best.label} (${rs(best.v)}); lowest ${unit} with sales: ${worst.label} (${rs(worst.v)}).`] : [])
      ].join('\n')
    };
  }

  async function profit(r: Range, f: Found): Promise<Answer> {
    const pl = await d.computeProfitAndLoss(r.from, new Date(r.to.getTime() - 1));
    const sm = pl.summary;
    const pct = (n: number) => `${(Number(n) || 0).toFixed(1)}%`;
    if (f.product?.length) {
      const ids = new Set(f.product.map(p => p.id));
      const rows = (pl.productBreakdown || []).filter((p: any) => ids.has(p.productId));
      if (!rows.length) return { reply: `${f.product.map(p => p.name).join(', ')}: no sales in ${r.label}.` };
      return {
        reply: [`Profit by product, ${r.label}:`,
          ...rows.map((p: any) => `- ${p.name}: sold ${qf(p.unitsSold)}${p.unitsFree ? ` (+${qf(p.unitsFree)} free)` : ''} for ${rs(p.revenue)}, cost ${rs(p.totalCost)}, profit ${rs(p.grossProfit)} (margin ${pct(p.margin)})`)].join('\n')
      };
    }
    const top = (pl.productBreakdown || []).filter((p: any) => p.revenue > 0).slice(0, 3);
    return {
      reply: [
        `Profit, ${r.label}:`,
        `- Sales after discounts and returns: ${rs(sm.netRevenue)} (${sm.totalOrdersCount} bills)`,
        `- Cost of the goods sold, free issues included: ${rs(sm.totalCostOfSales)}`,
        `- Gross profit: ${rs(sm.grossProfit)} (margin ${pct(sm.grossProfitMargin)})`,
        `- Expenses: ${rs(sm.totalExpenses)}`,
        `- Net profit: ${rs(sm.netOperatingProfit)} (margin ${pct(sm.netProfitMargin)})`,
        ...(top.length ? ['Most profitable products:', ...top.map((p: any, i: number) => `${i + 1}. ${p.name}: ${rs(p.grossProfit)} (margin ${pct(p.margin)})`)] : []),
        `(Same figures as the Profit & Loss page${['lorry', 'rep', 'route', 'customer'].some(k => (f as any)[k]) ? '; profit is for the whole business' : ''}.)`
      ].join('\n'),
      suggestions: [`Compare profit ${r.label.split(' (')[0]} with the period before`]
    };
  }

  async function targets(f: Found): Promise<Answer> {
    const amb = ambiguity(f, ['rep']); if (amb) return amb;
    const reps = await prisma.user.findMany({
      where: { role: 'REP', status: 'ACTIVE', ...(f.rep?.length === 1 ? { id: f.rep[0].id } : {}) },
      select: { id: true, fullName: true, monthlyTarget: true, dailyTarget: true }, orderBy: { fullName: 'asc' }
    });
    if (!reps.length) return { reply: 'No active reps found.' };
    const month = presetRange('month'), today = presetRange('today');
    const sumBy = async (r: Range) => {
      const rows = await prisma.order.groupBy({ by: ['repId'], where: { status: { not: 'CANCELLED' }, createdAt: when(r), repId: { in: reps.map((x: any) => x.id) } }, _sum: { netTotal: true } });
      return new Map<string, number>(rows.map((x: any) => [x.repId, x._sum.netTotal || 0]));
    };
    const [m, t] = await Promise.all([sumBy(month), sumBy(today)]);
    const now = new Date();
    const daysLeft = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate() + 1;
    const lines = [`Targets, ${month.label} (${daysLeft} day${daysLeft === 1 ? '' : 's'} left, today included):`];
    for (const r of reps) {
      const done = m.get(r.id) || 0, td = t.get(r.id) || 0;
      let line = `- ${r.fullName}: ${rs(done)}`;
      if (r.monthlyTarget > 0) {
        const left = r.monthlyTarget - done;
        line += ` of ${rs(r.monthlyTarget)} (${((done / r.monthlyTarget) * 100).toFixed(1)}%); ${left > 0 ? `needs ${rs(left / daysLeft)} a day to reach it` : 'target reached'}`;
      } else line += ' (no monthly target set)';
      line += `; today ${rs(td)}${r.dailyTarget > 0 ? ` of ${rs(r.dailyTarget)} (${((td / r.dailyTarget) * 100).toFixed(0)}%)` : ''}`;
      lines.push(line);
    }
    lines.push("(Net totals of each rep's bills. Reports > Sales Reps has the full view.)");
    return { reply: lines.join('\n') };
  }

  async function settlements(r: Range, f: Found, onlyProblems: boolean): Promise<Answer> {
    const amb = ambiguity(f, ['lorry']); if (amb) return amb;
    const ids = await prisma.lorryLoading.findMany({
      where: { status: 'SETTLED', settledAt: when(r), ...(f.lorry?.length === 1 ? { lorryId: f.lorry[0].id } : {}) },
      select: { id: true }, orderBy: { settledAt: 'desc' }, take: 60
    });
    if (!ids.length) return { reply: `No lorries were settled${f.lorry?.length === 1 ? ` (lorry ${f.lorry[0].name})` : ''} in ${r.label}.`, suggestions: ['Settlements this month'] };
    const all: any[] = [];
    for (const x of ids) { const s = await d.settlementSummary(x.id); if (s) all.push(s); }
    const isBad = (x: any) => Math.abs(x.money.difference) >= 0.01 || x.stock.short > 0.0001 || x.stock.extra > 0.0001;
    const bad = all.filter(isBad);
    const list = onlyProblems ? bad : all;
    const short = all.reduce((a, x) => a + Math.max(0, -x.money.difference), 0);
    const missing = all.reduce((a, x) => a + (x.stock.short || 0), 0);
    const lines = [`Settlements${f.lorry?.length === 1 ? ` of lorry ${f.lorry[0].name}` : ''}, ${r.label}: ${all.length}; ${bad.length ? `${bad.length} need${bad.length === 1 ? 's' : ''} checking` : 'cash and stock matched on all of them'}.`];
    for (const x of list.slice(0, LIST_CAP)) {
      const diff = x.money.difference;
      const res = [Math.abs(diff) < 0.01 ? 'cash correct' : diff < 0 ? `cash SHORT ${rs(-diff)}` : `cash extra ${rs(diff)}`];
      if (x.type === 'FULL') res.push(x.stock.short > 0.0001 ? `${qf(x.stock.short)} units MISSING` : x.stock.extra > 0.0001 ? `${qf(x.stock.extra)} units extra` : 'stock correct');
      else res.push(x.stock.stayedOnLorry > 0.0001 ? `${qf(x.stock.stayedOnLorry)} units stayed on the lorry` : 'nothing stayed on the lorry');
      const at = new Date(x.settledAt);
      lines.push(`- ${x.lorry.vehicleNumber}, ${fmtD(at)} (${x.type === 'FULL' ? 'full' : 'cash only'}, ${x.loadingNumber}): handed over ${rs(x.money.handedOver)} of ${rs(x.money.expectedCash)} expected; ${res.join(', ')}`);
    }
    if (short > 0.009 || missing > 0.0001) lines.push(`Total cash short: ${rs(short)}; stock missing: ${qf(missing)} units.`);
    lines.push('Reports > Settlements shows each one in full.');
    return { reply: lines.join('\n') };
  }

  async function returns(r: Range, f: Found): Promise<Answer> {
    const amb = ambiguity(f, ['lorry', 'rep', 'route', 'customer']); if (amb) return amb;
    const rows = await prisma.orderReturn.findMany({
      where: { order: { status: { not: 'CANCELLED' }, createdAt: when(r), ...orderFilter(f) }, ...(f.product ? { productId: { in: f.product.map(p => p.id) } } : {}) },
      select: { quantity: true, total: true, returnType: true, product: { select: { name: true } }, order: { select: { customer: { select: { name: true } } } } }
    });
    if (!rows.length) return { reply: `No returns${filterText(f)} in ${r.label}.` };
    const good = rows.filter((x: any) => x.returnType !== 'DAMAGE'), dmg = rows.filter((x: any) => x.returnType === 'DAMAGE');
    const sum = (a: any[], k: 'quantity' | 'total') => a.reduce((s2: number, x: any) => s2 + (x[k] || 0), 0);
    const top = (key: (x: any) => string) => {
      const m = new Map<string, { v: number; q: number }>();
      for (const x of rows) { const k = key(x); const e = m.get(k) || { v: 0, q: 0 }; e.v += x.total || 0; e.q += x.quantity || 0; m.set(k, e); }
      return [...m.entries()].sort((a, b) => b[1].v - a[1].v).slice(0, 5);
    };
    return {
      reply: [
        `Returns${filterText(f)}, ${r.label}: ${rs(sum(rows, 'total'))}`,
        `- Good (back to sellable stock): ${qf(sum(good, 'quantity'))} units, ${rs(sum(good, 'total'))}`,
        `- Damaged: ${qf(sum(dmg, 'quantity'))} units, ${rs(sum(dmg, 'total'))}`,
        'Most returned products:', ...top(x => x.product?.name || 'Item').map(([k, v], i) => `${i + 1}. ${k}: ${qf(v.q)} units, ${rs(v.v)}`),
        ...(f.customer ? [] : ['Customers returning the most:', ...top(x => x.order?.customer?.name || 'Customer').map(([k, v], i) => `${i + 1}. ${k}: ${rs(v.v)}`)])
      ].join('\n')
    };
  }

  async function inactive(text: string, f: Found, limit: number): Promise<Answer> {
    const amb = ambiguity(f, ['route']); if (amb) return amb;
    const q = norm(text);
    const words: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, six: 6 };
    const span = q.match(/\b(\d{1,3}|a|an|one|two|three|four|six)?\s*(days?|weeks?|months?)\b/);
    const n = span ? (span[1] ? Number(span[1]) || words[span[1]] : 1) : 0;
    const days = span ? Math.max(1, n * (/^w/.test(span[2]) ? 7 : /^m/.test(span[2]) ? 30 : 1)) : 30;
    const cutoff = addDays(startOfDay(new Date()), -days);
    const custs = await prisma.customer.findMany({ where: f.route?.length === 1 ? { routeId: f.route[0].id } : {}, select: { id: true, name: true, code: true, outstandingBalance: true, route: { select: { name: true } } } });
    if (!custs.length) return { reply: 'No customers found.' };
    const last = await prisma.order.groupBy({ by: ['customerId'], where: { status: { not: 'CANCELLED' }, customerId: { in: custs.map((c: any) => c.id) } }, _max: { createdAt: true } });
    const lastMap = new Map<string, Date>(last.filter((x: any) => x._max.createdAt).map((x: any) => [x.customerId, new Date(x._max.createdAt)]));
    const quiet = custs.map((c: any) => ({ ...c, last: lastMap.get(c.id) || null }))
      .filter((c: any) => !c.last || c.last < cutoff)
      .sort((a: any, b: any) => (b.last?.getTime() || 0) - (a.last?.getTime() || 0));
    if (!quiet.length) return { reply: `Every customer${filterText(f)} was billed in the last ${days} days.` };
    const ago = (dt: Date) => Math.round((startOfDay(new Date()).getTime() - startOfDay(dt).getTime()) / 86400000);
    return {
      reply: [`${quiet.length} of ${custs.length} customers${filterText(f)} have no bill in the last ${days} days (most recent first):`,
        ...quiet.slice(0, limit).map((c: any) => `- ${c.name} (${c.code}${c.route ? `, ${c.route.name}` : ''}): ${c.last ? `last bill ${fmtD(c.last)}, ${ago(c.last)} days ago` : 'never billed'}${c.outstandingBalance > 0.009 ? `; owes ${rs(c.outstandingBalance)}` : ''}`),
        ...(quiet.length > limit ? [`...and ${quiet.length - limit} more.`] : [])].join('\n'),
      suggestions: [days === 30 ? 'Customers with no bills for 60 days' : 'Customers with no bills for 30 days']
    };
  }

  async function overLimit(f: Found, limit: number): Promise<Answer> {
    const amb = ambiguity(f, ['route']); if (amb) return amb;
    const rows = await prisma.customer.findMany({
      where: { outstandingBalance: { gt: 0.009 }, creditLimit: { gt: 0 }, ...(f.route?.length === 1 ? { routeId: f.route[0].id } : {}) },
      select: { name: true, code: true, outstandingBalance: true, creditLimit: true, route: { select: { name: true } } }
    });
    const over = rows.filter((c: any) => c.outstandingBalance > c.creditLimit + 0.009)
      .sort((a: any, b: any) => (b.outstandingBalance - b.creditLimit) - (a.outstandingBalance - a.creditLimit));
    const near = rows.filter((c: any) => c.outstandingBalance <= c.creditLimit + 0.009 && c.outstandingBalance >= c.creditLimit * 0.9)
      .sort((a: any, b: any) => b.outstandingBalance / b.creditLimit - a.outstandingBalance / a.creditLimit);
    if (!over.length && !near.length) return { reply: `No customer${filterText(f)} is over or close to their credit limit.` };
    return {
      reply: [
        `Over their credit limit${filterText(f)}: ${over.length ? over.length : 'none'}`,
        ...over.slice(0, limit).map((c: any) => `- ${c.name} (${c.code}${c.route ? `, ${c.route.name}` : ''}): owes ${rs(c.outstandingBalance)}, limit ${rs(c.creditLimit)}, over by ${rs(c.outstandingBalance - c.creditLimit)}`),
        ...(over.length > limit ? [`...and ${over.length - limit} more.`] : []),
        ...(near.length ? [`Close to the limit (90% or more): ${near.length}`, ...near.slice(0, 10).map((c: any) => `- ${c.name}: owes ${rs(c.outstandingBalance)} of ${rs(c.creditLimit)}`)] : [])
      ].join('\n')
    };
  }

  async function notSelling(r: Range, f: Found, limit: number): Promise<Answer> {
    const amb = ambiguity(f, ['lorry', 'rep', 'route', 'customer']); if (amb) return amb;
    const sold = await prisma.orderItem.findMany({ where: { order: { status: { not: 'CANCELLED' }, createdAt: when(r), ...orderFilter(f) } }, select: { productId: true }, distinct: ['productId'] });
    const soldIds = new Set(sold.map((x: any) => x.productId));
    const prods = await prisma.product.findMany({ where: { isRawMaterial: false }, select: { id: true, name: true, unit: true, currentStock: true }, orderBy: { currentStock: 'desc' } });
    const idle = prods.filter((p: any) => !soldIds.has(p.id));
    if (!idle.length) return { reply: `Every product sold at least once${filterText(f)} in ${r.label}.` };
    return {
      reply: [`${idle.length} of ${prods.length} products had no sales${filterText(f)} in ${r.label} (most stock first):`,
        ...idle.slice(0, limit).map((p: any) => `- ${p.name}: ${qf(p.currentStock)} ${p.unit} in the warehouse`),
        ...(idle.length > limit ? [`...and ${idle.length - limit} more.`] : [])].join('\n')
    };
  }

  async function collections(r: Range, f: Found): Promise<Answer> {
    const amb = ambiguity(f, ['lorry']); if (amb) return amb;
    const pays = await prisma.customerPayment.findMany({
      where: { createdAt: when(r), ...(f.lorry?.length === 1 ? { lorryId: f.lorry[0].id } : {}) },
      select: { amount: true, paymentMethod: true, chequeStatus: true, createdAt: true, customer: { select: { name: true } },
        allocations: { select: { order: { select: { paymentMethod: true, createdAt: true } } } } }
    });
    const real = pays.filter((p: any) => !d.isBillTimeCheque(p) && p.chequeStatus !== 'BOUNCED');
    if (!real.length) return { reply: `No payments were collected for old bills${f.lorry?.length === 1 ? ` by lorry ${f.lorry[0].name}` : ''} in ${r.label}.` };
    const by = new Map<string, number>(), who = new Map<string, number>();
    for (const p of real) {
      by.set(p.paymentMethod, (by.get(p.paymentMethod) || 0) + (p.amount || 0));
      const k = p.customer?.name || 'Customer';
      who.set(k, (who.get(k) || 0) + (p.amount || 0));
    }
    const label = (m: string) => (m === 'CASH' ? 'Cash' : m === 'CHEQUE' ? 'Cheque' : m === 'BANK_TRANSFER' ? 'Bank transfer' : cap(m.toLowerCase().replace(/_/g, ' ')));
    return {
      reply: [`Payments collected for old bills${f.lorry?.length === 1 ? ` by lorry ${f.lorry[0].name}` : ''}, ${r.label}: ${rs(real.reduce((a: number, p: any) => a + (p.amount || 0), 0))} (${real.length} payment${real.length === 1 ? '' : 's'})`,
        ...[...by.entries()].sort((a, b) => b[1] - a[1]).map(([m, v]) => `- ${label(m)}: ${rs(v)}`),
        'Paid the most:', ...[...who.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v], i) => `${i + 1}. ${k}: ${rs(v)}`)].join('\n')
    };
  }

  return { sales, salesBy, products, balances, customer, lorries, stock, bill, expenses, cheques,
    compare, trend, profit, targets, settlements, returns, inactive, overLimit, notSelling, collections };
}

const NOT_UNDERSTOOD = `Sorry, I didn't understand that. I can only help with this app: how to use it, and its figures (sales, profit, products, customers, lorries, settlements, stock, bills, expenses, cheques). Type "help" to see everything I can answer.
Try asking it like one of these:`;

const CAPABILITIES = `I answer questions about this app and its figures. For example:
- Sales: "sales today", "sales of lorry 1001 this month", "sales by rep last month"
- Compare: "compare this month with last month", "today vs yesterday", "profit this month vs last month"
- Trends: "daily sales this month", "monthly sales this year"
- Profit: "profit this month", "profit on <product> last month"
- Products: "top 10 products this week", "slow moving products", "products not selling for 30 days"
- Customers: "who owes the most", "customers over credit limit", "customers with no bills for 30 days", "details of <customer>"
- Lorries: "what's on each lorry", "settlements this week", "settlement shortages last month"
- Reps: "rep targets", "<rep name> target"
- Also: stock and low stock, returns, payments collected, cheques, expenses, a bill by its number
- How to: "how do I settle a lorry?", "how to edit a bill", "how to add a customer"
Add a period ("today", "last week", "december", "1/12 to 15/12") and a name (lorry, rep, route, customer or product). Small spelling mistakes, short forms and Singlish ("ada vikunuwa kiyada") are fine, and you can ask two or three questions at once, one per line.`;

/** The period a comparison is made against: today -> yesterday, this month -> the same days of last month */
export function previousPeriod(r: Range): Range {
  const days = Math.max(1, Math.round((r.to.getTime() - r.from.getTime()) / 86400000));
  const span = (a: Date, b: Date) => (Math.round((b.getTime() - a.getTime()) / 86400000) <= 1 ? fmtD(a) : `${fmtD(a)} to ${fmtD(addDays(b, -1))}`);
  if (r.label.startsWith('today')) { const y = addDays(r.from, -1); return { from: y, to: r.from, label: `yesterday (${fmtD(y)})` }; }
  if (r.label.startsWith('this month')) {
    const from = new Date(r.from.getFullYear(), r.from.getMonth() - 1, 1);
    const to = new Date(Math.min(addDays(from, days).getTime(), r.from.getTime()));
    return { from, to, label: `the same days of last month (${span(from, to)})` };
  }
  if (r.label.startsWith('this year')) {
    const from = new Date(r.from.getFullYear() - 1, 0, 1);
    return { from, to: addDays(from, days), label: `the same days of last year (${span(from, addDays(from, days))})` };
  }
  if (r.label.startsWith('this week')) {
    const from = addDays(r.from, -7);
    return { from, to: addDays(from, days), label: `the same days of last week (${span(from, addDays(from, days))})` };
  }
  // A whole calendar month -> the month before
  if (r.from.getDate() === 1 && r.to.getDate() === 1 && days >= 28 && days <= 31) {
    const from = new Date(r.from.getFullYear(), r.from.getMonth() - 1, 1);
    return { from, to: r.from, label: `${cap(MONTHS[from.getMonth()])} ${from.getFullYear()}` };
  }
  const from = addDays(r.from, -days);
  return { from, to: r.from, label: days === 1 ? fmtD(from) : `the ${days} days before (${span(from, r.from)})` };
}

/** "this month vs last month" -> both periods; one period -> it and the one before it */
export function compareRanges(text: string, now = new Date()): [Range, Range] {
  const parts = text.split(/\b(?:vs|versus|compared? (?:to|with)|against|with|and|than)\b/i)
    .map(p => parseRange(p, now)).filter(Boolean) as Range[];
  if (parts.length >= 2) return [parts[0], parts[1]];
  const one = parts[0] || parseRange(text, now) || presetRange('month', now);
  return [one, previousPeriod(one)];
}

export function createAssistant(deps: AssistantDeps) {
  const ans = makeAnswerers(deps);

  async function parse(text: string): Promise<Parsed> {
    const ents = await loadEntities(deps.prisma);
    const clean = cleanQuestion(text, ents.words);
    const range = parseRange(clean);
    const found = matchEntities(text, ents.list);
    return { intent: detectIntent(clean, found, range, text), range, found, text: clean };
  }

  /** Several questions in one message (one per line, or split by "?" or ";") are answered one by one */
  async function answerAll(question: string, previousQuestion?: string): Promise<Answer> {
    const parts = question.split(/\?+|\n+|;/).map(p => p.trim()).filter(p => p.split(/\s+/).length >= 2).slice(0, 3);
    if (parts.length <= 1) return answer(question, previousQuestion);
    const out: Answer[] = [];
    let prev = previousQuestion;
    for (const part of parts) { out.push(await answer(part, prev)); prev = part; }
    return { reply: out.map(o => o.reply).join('\n\n'), suggestions: out[out.length - 1].suggestions };
  }

  async function answer(question: string, previousQuestion?: string): Promise<Answer> {
    let p = await parse(question);
    // A follow-up like "and yesterday?" or "for lorry 1001?" reuses the previous question's kind
    const followUp = /^\s*(and|for|what about|how about|in|on|only|same|now for|then|just)\b/i.test(question) && question.trim().split(/\s+/).length <= 6;
    if ((!p.intent || (followUp && !['help', 'bill'].includes(p.intent.type))) && (p.range || Object.keys(p.found).length) && previousQuestion) {
      const prev = await parse(previousQuestion);
      if (prev.intent && !['greeting', 'thanks', 'help'].includes(prev.intent.type)) {
        p = { intent: prev.intent, range: p.range || prev.range, found: { ...prev.found, ...p.found }, text: `${prev.text} ${p.text}` };
      }
    }
    const it = p.intent;
    if (!it) {
      // A help topic that partly matches is offered first
      const h = bestHelp(p.text);
      return { reply: NOT_UNDERSTOOD, suggestions: [...(h ? [`How to: ${h.topic.title}`] : []), ...DEFAULT_SUGGESTIONS].slice(0, 8) };
    }
    const q = norm(p.text);
    const topN = Math.min(LIST_CAP, Math.max(1, Number((q.match(/\b(?:top|best|first|lowest|least|bottom)\s+(\d{1,2})\b/) || [])[1]) || 10));
    switch (it.type) {
      case 'greeting': return { reply: 'Hello! Ask me about the app or its figures, for example:', suggestions: DEFAULT_SUGGESTIONS };
      case 'thanks': return { reply: "You're welcome. Anything else?", suggestions: DEFAULT_SUGGESTIONS.slice(0, 3) };
      case 'help': return { reply: it.topic.answer };
      case 'sales': return ans.sales(p.range || presetRange('today'), p.found);
      case 'salesBy': return ans.salesBy(p.range || presetRange('month'), it.by, it.by === 'customer' ? { ...p.found, customer: undefined } : p.found, topN);
      case 'products': return ans.products(p.range || presetRange('month'), p.found, topN, /\b(least|lowest|slow|slowest|worst|bottom|not selling)\b/.test(q));
      case 'balances': return ans.balances(p.found, topN);
      case 'customer': return ans.customer(p.found);
      case 'lorry': return ans.lorries(p.found);
      case 'stock': return ans.stock(p.text, p.found);
      case 'bill': return ans.bill(it.number);
      case 'expenses': return ans.expenses(p.range || presetRange('month'), p.found);
      case 'cheques': return ans.cheques();
      case 'capabilities': return { reply: CAPABILITIES, suggestions: DEFAULT_SUGGESTIONS.slice(0, 4) };
      case 'compare': {
        const [a, b] = compareRanges(p.text);
        const metric = /\b(profit|profits|margin|loss)\b/.test(q) ? 'profit' : /\b(expenses?|spent|spend|fuel)\b/.test(q) ? 'expenses' : 'sales';
        return ans.compare(a, b, p.found, metric);
      }
      case 'trend': return ans.trend(p.range || (it.by === 'month' ? parseRange('this year')! : presetRange('month')), it.by, p.found);
      case 'profit': return ans.profit(p.range || presetRange('month'), p.found);
      case 'targets': return ans.targets(p.found);
      case 'settlements': return ans.settlements(p.range || parseRange('last 7 days')!, p.found, /\b(short|shortages?|missing|problems?|wrong|discrepanc(y|ies)|mismatch)\b/.test(q));
      case 'returns': return ans.returns(p.range || presetRange('month'), p.found);
      case 'inactive': return ans.inactive(p.text, p.found, topN === 10 ? 15 : topN);
      case 'overLimit': return ans.overLimit(p.found, topN === 10 ? 15 : topN);
      case 'notSelling': return ans.notSelling(p.range || parseRange('last 30 days')!, p.found, topN === 10 ? 15 : topN);
      case 'collections': return ans.collections(p.range || presetRange('today'), p.found);
    }
  }

  return { answer: answerAll, parse };
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------
export function registerAssistantRoutes(app: Express, deps: AssistantDeps) {
  const assistant = createAssistant(deps);

  app.post('/api/assistant/chat', async (req: Request, res: Response) => {
    const { userId, messages } = req.body || {};
    const user = typeof userId === 'string' && userId
      ? await deps.prisma.user.findUnique({ where: { id: userId }, select: { role: true, status: true } })
      : null;
    if (!user || user.role !== 'ADMIN' || user.status !== 'ACTIVE') {
      return res.status(403).json({ error: 'The assistant is available to admins only.' });
    }
    const asked = (Array.isArray(messages) ? messages : [])
      .filter((m: any) => m?.role === 'user' && typeof m.content === 'string' && m.content.trim())
      .map((m: any) => String(m.content).slice(0, MAX_MESSAGE_CHARS));
    const last = messages?.[messages.length - 1];
    if (!asked.length || last?.role !== 'user') return res.status(400).json({ error: 'Type a question.' });
    try {
      const out = await assistant.answer(asked[asked.length - 1], asked[asked.length - 2]);
      res.json(out);
    } catch (error) {
      console.error('[Assistant] failed', error);
      res.status(500).json({ error: 'The assistant could not answer. Try again.' });
    }
  });
}

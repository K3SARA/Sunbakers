import React, { useEffect, useMemo, useState } from 'react';
import { AlertCircle, Loader2, Pencil, Plus, Trash2, X } from 'lucide-react';
import { Order, Product } from '../types';
import { OrderService, ProductService } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { allowsDecimalQty, parseQtyInput } from '../utils/weightUnits';

/**
 * Admin-only bill editor: change items, quantities, free units, prices, the
 * bill discount and how the bill was paid (Cash / Credit / Partial). The server
 * adjusts stock and the customer's balance by the difference only; returns and
 * collections made on the bill later stay as they are.
 */

interface EditLine {
  key: string;
  productId: string;
  quantity: string;
  freeQuantity: string;
  unitPrice: string;
}

interface BillEditModalProps {
  order: Order;
  editorUserId: string;
  onClose: () => void;
  onSaved: (updated: Order) => void;
}

let lineSeq = 0;
const newKey = () => `line-${Date.now()}-${lineSeq++}`;
const num = (v: string) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

export const BillEditModal: React.FC<BillEditModalProps> = ({ order, editorUserId, onClose, onSaved }) => {
  const { formatMoney } = useCurrency();
  const [products, setProducts] = useState<Product[]>([]);
  const [lines, setLines] = useState<EditLine[]>(() =>
    (order.items || []).map((i) => ({
      key: newKey(),
      productId: i.productId,
      quantity: String(i.quantity),
      freeQuantity: String(i.freeQuantity || 0),
      unitPrice: String(i.unitPrice)
    }))
  );
  const [discountType, setDiscountType] = useState<'AMOUNT' | 'PERCENT'>('AMOUNT');
  const [discountValue, setDiscountValue] = useState<string>(String(order.discountAmount || 0));
  const [paperBillNumber, setPaperBillNumber] = useState<string>(order.paperBillNumber || '');
  // Payment switch: null = leave the payment as it is
  type PayMode = 'CASH' | 'CREDIT' | 'PARTIAL';
  const isChequeBill = order.paymentMethod === 'CHEQUE';
  const isWalkIn = order.customer?.code === 'WALK-IN';
  // A bill paid in full on the bill apart from later collections counts as Cash here
  const fullyPaidOnBill = (order.paidAtBilling ?? 0) >= (order.netTotal || 0) - (order.paidLater || 0) - 0.009;
  const initialPayMode: PayMode = order.paymentMethod === 'CREDIT' ? 'CREDIT' : order.paymentMethod === 'PARTIAL' && !fullyPaidOnBill ? 'PARTIAL' : 'CASH';
  const [payMode, setPayMode] = useState<PayMode | null>(null);
  const [partialPaid, setPartialPaid] = useState<string>(String(order.paidAtBilling ?? 0));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    ProductService.getAll()
      .then((all) => setProducts(all.filter((p) => !p.isRawMaterial)))
      .catch(() => setError('Could not load the product list. Check the connection and try again.'));
  }, []);

  const productById = useMemo(() => {
    const map = new Map<string, Product>();
    products.forEach((p) => map.set(p.id, p));
    // Keep products already on the bill even if they are no longer listed
    (order.items || []).forEach((i) => {
      if (i.product && !map.has(i.productId)) map.set(i.productId, i.product);
    });
    return map;
  }, [products, order.items]);

  const sortedProducts = useMemo(
    () => Array.from(productById.values()).sort((a, b) => a.name.localeCompare(b.name)),
    [productById]
  );

  // Kg / Litre items take decimals (1.5 = 1 Kg 500 g); other items whole units
  const unitOf = (l: EditLine) => productById.get(l.productId)?.unit;
  const qtyOf = (l: EditLine, v: string) => parseQtyInput(v, unitOf(l));
  const qtyChange = (l: EditLine, field: 'quantity' | 'freeQuantity', v: string) => {
    const t = v.replace(',', '.').trim();
    if (!(allowsDecimalQty(unitOf(l)) ? /^\d*\.?\d{0,3}$/ : /^\d*$/).test(t)) return;
    updateLine(l.key, { [field]: t });
  };

  const subtotal = lines.reduce((a, l) => a + qtyOf(l, l.quantity) * Math.max(0, num(l.unitPrice)), 0);
  const rawDiscount = discountType === 'PERCENT'
    ? (subtotal * Math.min(100, Math.max(0, num(discountValue)))) / 100
    : Math.max(0, num(discountValue));
  const discount = Math.min(subtotal, rawDiscount);
  const returnAmount = order.returnAmount || 0;
  const netTotal = Math.max(0, subtotal - discount - returnAmount);
  const oldPaid = Math.max(order.paidAmount || 0, order.cashReceived || 0);
  // Collections made later on this bill stay; only the part paid at billing can be switched
  const paidLater = order.paidLater || 0;
  const maxAtBilling = Math.max(0, Math.round((netTotal - paidLater) * 100) / 100);
  const newAtBilling = payMode === null
    ? null
    : payMode === 'CASH' ? maxAtBilling : payMode === 'CREDIT' ? 0 : Math.max(0, num(partialPaid));
  const paid = newAtBilling === null ? oldPaid : newAtBilling + paidLater;
  const oldBalance = Math.max(0, (order.netTotal || 0) - oldPaid);
  const newBalance = Math.max(0, netTotal - paid);
  const overpaid = Math.max(0, paid - netTotal);
  const outstandingChange = (newBalance - oldBalance) - (overpaid - Math.max(0, oldPaid - (order.netTotal || 0)));
  const shownPayMode: PayMode = payMode ?? initialPayMode;

  const updateLine = (key: string, patch: Partial<EditLine>) =>
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const handleProductChange = (key: string, productId: string) => {
    const p = productById.get(productId);
    const line = lines.find((l) => l.key === key);
    const whole = (v?: string) => String(Math.floor(num(v || '0')));
    updateLine(key, {
      productId,
      ...(line && p && !allowsDecimalQty(p.unit) ? { quantity: whole(line.quantity), freeQuantity: whole(line.freeQuantity) } : {}),
      unitPrice: p ? String(Math.max(0, p.unitPrice * (1 - (p.discountPercent || 0) / 100))) : '0'
    });
  };

  const addLine = () =>
    setLines((prev) => [...prev, { key: newKey(), productId: '', quantity: '1', freeQuantity: '0', unitPrice: '0' }]);

  const handleSave = async () => {
    setError(null);
    const payloadItems = lines
      .filter((l) => l.productId)
      .map((l) => ({
        productId: l.productId,
        quantity: qtyOf(l, l.quantity),
        freeQuantity: qtyOf(l, l.freeQuantity),
        unitPrice: Math.max(0, num(l.unitPrice))
      }))
      .filter((l) => l.quantity > 0 || l.freeQuantity > 0);

    if (lines.some((l) => !l.productId)) {
      setError('Choose a product for every line, or remove the empty line.');
      return;
    }
    if (payloadItems.length === 0 && returnAmount <= 0) {
      setError('A bill needs at least one item. To remove the whole bill, cancel it instead.');
      return;
    }

    if (newAtBilling !== null && payMode === 'PARTIAL') {
      if (!(num(partialPaid) > 0)) {
        setError('Enter the amount paid on the bill, or choose Credit.');
        return;
      }
      if (num(partialPaid) > maxAtBilling + 0.009) {
        setError(`At most ${formatMoney(maxAtBilling)} can be paid on this bill${paidLater > 0 ? ` (${formatMoney(paidLater)} was collected later)` : ''}. Choose Cash for a fully paid bill.`);
        return;
      }
    }

    setSaving(true);
    try {
      const updated = await OrderService.edit(order.id, {
        editedByUserId: editorUserId,
        items: payloadItems,
        discountAmount: Math.round(discount * 100) / 100,
        paperBillNumber,
        ...(newAtBilling !== null ? { paidAtBilling: Math.round(newAtBilling * 100) / 100 } : {})
      });
      onSaved(updated);
    } catch (err: any) {
      setError(err?.response?.data?.error || err?.message || 'Could not save the bill.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[110] bg-black/50 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4">
      <div className="bg-white rounded-2xl sm:rounded-3xl shadow-2xl w-full max-w-3xl max-h-[95vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/80">
          <div>
            <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <Pencil className="w-4 h-4 text-blue-600" />
              Edit Bill #{order.paperBillNumber || order.orderNumber}
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              {order.customer?.name || 'Walk-in'}
              {order.lorry?.vehicleNumber ? ` • ${order.lorry.vehicleNumber}` : ' • Warehouse counter'}
              {' • '}Stock and the customer balance are adjusted by the difference.
            </p>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 text-slate-400 hover:text-slate-600 rounded-xl hover:bg-slate-100 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4">
          <div className="max-w-xs">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block mb-1">Paper Bill #</label>
            <input
              type="text"
              value={paperBillNumber}
              onChange={(e) => setPaperBillNumber(e.target.value)}
              className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="Optional"
            />
          </div>

          {/* Items */}
          <div className="border border-slate-200 rounded-xl overflow-x-auto">
            <table className="w-full text-xs min-w-[620px]">
              <thead className="bg-slate-50">
                <tr className="text-[10px] uppercase tracking-wider text-slate-500 border-b border-slate-200">
                  <th className="text-left font-bold py-2 px-3">Item</th>
                  <th className="text-right font-bold py-2 px-3 w-20">Qty</th>
                  <th className="text-right font-bold py-2 px-3 w-20">Free</th>
                  <th className="text-right font-bold py-2 px-3 w-28">Rate</th>
                  <th className="text-right font-bold py-2 px-3 w-28">Amount</th>
                  <th className="w-10" />
                </tr>
              </thead>
              <tbody>
                {lines.map((l) => {
                  const amount = qtyOf(l, l.quantity) * Math.max(0, num(l.unitPrice));
                  const decimalQty = allowsDecimalQty(unitOf(l));
                  return (
                    <tr key={l.key} className="border-b border-slate-100 last:border-0">
                      <td className="py-1.5 px-3">
                        <select
                          value={l.productId}
                          onChange={(e) => handleProductChange(l.key, e.target.value)}
                          className="w-full bg-white border border-slate-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500"
                        >
                          <option value="">Select product…</option>
                          {sortedProducts.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}{p.sku ? ` (${p.sku})` : ''}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="py-1.5 px-3">
                        <input
                          type="text" inputMode={decimalQty ? 'decimal' : 'numeric'}
                          value={l.quantity}
                          onChange={(e) => qtyChange(l, 'quantity', e.target.value)}
                          title={decimalQty ? `Quantity in ${unitOf(l)} (1.5 = 1 ${unitOf(l)} 500)` : 'Quantity'}
                          className="w-full text-right bg-white border border-slate-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </td>
                      <td className="py-1.5 px-3">
                        <input
                          type="text" inputMode={decimalQty ? 'decimal' : 'numeric'}
                          value={l.freeQuantity}
                          onChange={(e) => qtyChange(l, 'freeQuantity', e.target.value)}
                          className="w-full text-right bg-white border border-slate-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </td>
                      <td className="py-1.5 px-3">
                        <input
                          type="number" min="0" step="any" inputMode="decimal"
                          value={l.unitPrice}
                          onChange={(e) => updateLine(l.key, { unitPrice: e.target.value })}
                          className="w-full text-right bg-white border border-slate-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </td>
                      <td className="py-1.5 px-3 text-right font-semibold text-slate-900 whitespace-nowrap">{formatMoney(amount)}</td>
                      <td className="py-1.5 px-2 text-center">
                        <button
                          type="button"
                          onClick={() => setLines((prev) => prev.filter((x) => x.key !== l.key))}
                          className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg hover:bg-rose-50 cursor-pointer"
                          title="Remove item"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {lines.length === 0 && (
                  <tr>
                    <td colSpan={6} className="py-4 text-center text-slate-400">No items on this bill.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <button
            type="button"
            onClick={addLine}
            className="flex items-center gap-1.5 text-xs font-semibold text-blue-700 hover:text-blue-800 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" /> Add item
          </button>

          {/* Discount & totals */}
          <div className="grid sm:grid-cols-2 gap-4">
            <div>
              <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block mb-1">Bill Discount</label>
              <div className="flex gap-2">
                <div className="flex bg-slate-100 p-0.5 rounded-lg text-xs font-semibold">
                  {(['AMOUNT', 'PERCENT'] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => {
                        if (t === discountType) return;
                        // Convert the current value so the discount stays the same when switching
                        setDiscountValue(
                          t === 'PERCENT'
                            ? (subtotal > 0 ? ((discount / subtotal) * 100).toFixed(2) : '0')
                            : discount.toFixed(2)
                        );
                        setDiscountType(t);
                      }}
                      className={`px-2.5 py-1 rounded-md cursor-pointer ${discountType === t ? 'bg-white text-blue-700 shadow-2xs' : 'text-slate-600'}`}
                    >
                      {t === 'AMOUNT' ? 'Rs.' : '%'}
                    </button>
                  ))}
                </div>
                <input
                  type="number" min="0" step="any" inputMode="decimal"
                  value={discountValue}
                  onChange={(e) => setDiscountValue(e.target.value)}
                  className="flex-1 text-right bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
              {rawDiscount > subtotal && (
                <p className="text-[11px] text-amber-700 mt-1">Discount is limited to the subtotal.</p>
              )}

              {/* Payment on the bill: switch Cash / Credit / Partial */}
              <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block mt-4 mb-1">Payment on this bill</label>
              {isChequeBill ? (
                <p className="text-[11px] text-slate-500 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
                  Paid by cheque. A cheque bill cannot be switched here; void or bounce the cheque from Cheques instead.
                </p>
              ) : (
                <>
                  <div className="flex bg-slate-100 p-0.5 rounded-lg text-xs font-semibold">
                    {(['CASH', 'CREDIT', 'PARTIAL'] as const).map((m) => {
                      const disabled = isWalkIn && m !== 'CASH';
                      return (
                        <button
                          key={m}
                          type="button"
                          disabled={disabled}
                          onClick={() => {
                            setPayMode(m);
                            if (m === 'PARTIAL' && !(num(partialPaid) > 0 && num(partialPaid) < maxAtBilling)) setPartialPaid('');
                          }}
                          title={disabled ? 'Walk-in bills must be fully paid' : undefined}
                          className={`flex-1 px-2.5 py-1.5 rounded-md cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                            shownPayMode === m
                              ? m === 'CREDIT' ? 'bg-rose-600 text-white shadow-2xs' : m === 'PARTIAL' ? 'bg-amber-500 text-white shadow-2xs' : 'bg-emerald-600 text-white shadow-2xs'
                              : 'text-slate-600'
                          }`}
                        >
                          {m === 'CASH' ? 'Cash (fully paid)' : m === 'CREDIT' ? 'Credit' : 'Partial'}
                        </button>
                      );
                    })}
                  </div>
                  {shownPayMode === 'PARTIAL' && (
                    <div className="flex items-center gap-2 mt-2">
                      <span className="text-[11px] text-slate-500 shrink-0">Paid on bill Rs.</span>
                      <input
                        type="number" min="0" step="any" inputMode="decimal"
                        value={payMode === null ? String(order.paidAtBilling ?? 0) : partialPaid}
                        onChange={(e) => { setPayMode('PARTIAL'); setPartialPaid(e.target.value); }}
                        placeholder="Amount paid"
                        className="flex-1 text-right bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                    </div>
                  )}
                  <p className="text-[11px] text-slate-500 mt-1">
                    {payMode === null
                      ? 'Unchanged. Pick an option to switch how this bill was paid.'
                      : `Paid on the bill: ${formatMoney(newAtBilling || 0)}; on credit: ${formatMoney(Math.max(0, maxAtBilling - (newAtBilling || 0)))}.`}
                    {paidLater > 0 && ` ${formatMoney(paidLater)} collected later stays as it is.`}
                  </p>
                  {payMode !== null && order.tripSettled && (
                    <p className="text-[11px] text-amber-700 mt-1 flex items-start gap-1">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-px" />
                      This lorry trip is already settled. Its handed-over cash will not change; sales and credit figures will.
                    </p>
                  )}
                </>
              )}
            </div>

            <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 text-xs space-y-1.5">
              <div className="flex justify-between"><span className="text-slate-500">Subtotal</span><span className="font-semibold">{formatMoney(subtotal)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">Discount</span><span className="font-semibold">-{formatMoney(discount)}</span></div>
              {returnAmount > 0 && (
                <div className="flex justify-between"><span className="text-slate-500">Returns (unchanged)</span><span className="font-semibold">-{formatMoney(returnAmount)}</span></div>
              )}
              <div className="flex justify-between border-t border-slate-200 pt-1.5 text-sm">
                <span className="font-bold text-slate-900">New Net Total</span>
                <span className="font-bold text-slate-900">{formatMoney(netTotal)}</span>
              </div>
              <div className="flex justify-between text-slate-500"><span>Was</span><span>{formatMoney(order.netTotal || 0)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">{payMode === null ? 'Paid (unchanged)' : 'Paid (new)'}</span><span className="font-semibold">{formatMoney(paid)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">Balance due</span><span className="font-semibold">{formatMoney(newBalance)}</span></div>
              {order.customer?.code !== 'WALK-IN' && Math.abs(outstandingChange) > 0.009 && (
                <div className="flex justify-between">
                  <span className="text-slate-500">Customer outstanding</span>
                  <span className="font-semibold">{outstandingChange > 0 ? '+' : '-'}{formatMoney(Math.abs(outstandingChange))}</span>
                </div>
              )}
            </div>
          </div>

          {overpaid > 0.009 && (
            <div className="flex items-start gap-2 p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-800">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                The customer has already paid {formatMoney(paid)}, more than the new total. The extra {formatMoney(overpaid)} will be
                taken off their outstanding balance as credit.
              </span>
            </div>
          )}

          {error && (
            <div className="flex items-start gap-2 p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-700">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-slate-100 flex justify-end gap-2 bg-slate-50/80">
          <button type="button" onClick={onClose} className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-100 cursor-pointer">
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="px-5 py-2 rounded-xl text-xs font-bold bg-blue-600 hover:bg-blue-700 text-white flex items-center gap-2 disabled:opacity-60 cursor-pointer"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {saving ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default BillEditModal;

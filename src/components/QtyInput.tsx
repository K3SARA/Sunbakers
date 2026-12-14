import React, { useEffect, useState } from 'react';
import { allowsDecimalQty, formatQty, parseQtyInput } from '../utils/weightUnits';

type BaseProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type' | 'inputMode'>;

interface QtyInputProps extends BaseProps {
  value: number | undefined | null;
  onValueChange: (qty: number) => void;
  /** Item unit: Kg / Litre items accept decimals (1.5 = 1 Kg 500 g), everything else whole numbers. */
  unit?: string;
  /** Show 0 instead of an empty box when the value is zero. */
  showZero?: boolean;
}

const toText = (value: number | undefined | null, showZero: boolean) =>
  value === undefined || value === null || (value === 0 && !showZero) ? '' : formatQty(value);

/**
 * Quantity box that keeps what the user is typing ("0.", "1.2") while reporting the parsed number,
 * so decimal quantities can be typed naturally on desktop and on the rep's phone keypad.
 */
export const QtyInput: React.FC<QtyInputProps> = ({ value, onValueChange, unit, showZero = false, ...rest }) => {
  const decimal = allowsDecimalQty(unit);
  const [text, setText] = useState(() => toText(value, showZero));

  // Follow changes made from outside (auto free issues, row resets, unit switch)
  useEffect(() => {
    if (parseQtyInput(text, unit) !== (Number(value) || 0)) setText(toText(value, showZero));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, unit, showZero]);

  return (
    <input
      {...rest}
      type="text"
      inputMode={decimal ? 'decimal' : 'numeric'}
      autoComplete="off"
      value={text}
      onChange={(e) => {
        const t = e.target.value.replace(',', '.').trim();
        if (!(decimal ? /^\d*\.?\d{0,3}$/ : /^\d*$/).test(t)) return;
        setText(t);
        onValueChange(parseQtyInput(t, unit));
      }}
    />
  );
};

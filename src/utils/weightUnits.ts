/**
 * Utility helpers for weight unit handling and conversion
 * Handles Grams (g) <-> Kilograms (KG) seamless conversions
 */

export const isGramUnit = (unit?: string): boolean => {
  if (!unit) return false;
  const u = unit.trim().toLowerCase();
  return u === 'g' || u === 'gram' || u === 'grams';
};

/** Unit name reduced to its letters: "Kilo Grams" -> "kilograms", "Ltr." -> "ltr", "1L" -> "l". */
const unitLetters = (unit?: string): string => (unit || '').toLowerCase().replace(/[^a-z]/g, '');

const KG_UNITS = ['kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms', 'kilogramme', 'kilogrammes'];
const LITRE_UNITS = ['l', 'lt', 'lts', 'ltr', 'ltrs', 'litr', 'litre', 'litres', 'liter', 'liters'];

export const isKgUnit = (unit?: string): boolean => KG_UNITS.includes(unitLetters(unit));

export const isWeightUnit = (unit?: string): boolean => {
  return isGramUnit(unit) || isKgUnit(unit);
};

/**
 * Format quantity and unit for display:
 * e.g.:
 * 1500 g -> "1.5 KG (1,500 g)"
 * 500 g  -> "500 g"
 * 2.5 KG -> "2.5 KG (2,500 g)"
 */
export const formatIngredientQty = (quantity: number, unit?: string): string => {
  const num = Number(quantity) || 0;
  const u = (unit || '').trim();

  if (isGramUnit(u)) {
    if (num >= 1000) {
      const kg = num / 1000;
      const formattedKg = Number.isInteger(kg) ? kg.toString() : parseFloat(kg.toFixed(3)).toString();
      return `${formattedKg} KG (${num.toLocaleString()} g)`;
    }
    return `${num.toLocaleString()} g`;
  }

  if (isKgUnit(u)) {
    const grams = num * 1000;
    const formattedKg = Number.isInteger(num) ? num.toString() : parseFloat(num.toFixed(3)).toString();
    return `${formattedKg} KG (${grams.toLocaleString()} g)`;
  }

  return `${num} ${unit || 'Units'}`;
};

/**
 * Convert quantity from input unit to raw material inventory base unit
 */
export const convertToInventoryBaseQty = (
  enteredQty: number,
  enteredUnit: string,
  baseInventoryUnit?: string
): number => {
  if (isGramUnit(baseInventoryUnit) && enteredUnit === 'KG') {
    return enteredQty * 1000;
  }
  if (isKgUnit(baseInventoryUnit) && enteredUnit === 'g') {
    return enteredQty / 1000;
  }
  return enteredQty;
};


export const isLitreUnit = (unit?: string): boolean => LITRE_UNITS.includes(unitLetters(unit));

/** Kg and Litre items can be billed and moved in decimals (1.5 = 1 Kg 500 g). Everything else is whole units. */
export const allowsDecimalQty = (unit?: string): boolean => isKgUnit(unit) || isLitreUnit(unit);

/** Parse a quantity typed into an input: up to 3 decimals for Kg/Litre items, whole numbers otherwise. */
export const parseQtyInput = (value: string | number, unit?: string): number => {
  const n = typeof value === 'number' ? value : parseFloat(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return allowsDecimalQty(unit) ? Math.round(n * 1000) / 1000 : Math.floor(n);
};

/** Input attributes for a quantity box, matched to the item's unit. */
export const qtyInputProps = (unit?: string, minQty: 0 | 1 = 1) =>
  allowsDecimalQty(unit)
    ? { step: '0.001', min: minQty ? '0.001' : '0', inputMode: 'decimal' as const }
    : { step: '1', min: String(minQty), inputMode: 'numeric' as const };

/** Show a quantity without float noise: 1.5, 2, 0.25. */
export const formatQty = (value: number | string | null | undefined): string => {
  const n = Number(value) || 0;
  return parseFloat(n.toFixed(3)).toString();
};

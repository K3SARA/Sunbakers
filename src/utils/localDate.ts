/** YYYY-MM-DD in the device's local time. toISOString() gives the UTC date, which in Sri Lanka
 *  is still yesterday between midnight and 05:30. */
export const localYmd = (d: Date | string | number = new Date()): string => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

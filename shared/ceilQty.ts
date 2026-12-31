
/**
 * Round a quantity up, ignoring floating point noise.
 * e.g. (28 / 100) * 100 = 28.000000000000004 must give 28, not 29.
 * Only the round-up step is affected; unrounded quantities are left as they are.
 */
export const ceilQty = (n: number): number => Math.ceil(Number(Number(n).toFixed(8)));
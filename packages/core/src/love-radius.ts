import { withinAdjustedRadius } from "./generated/loveRadius.ts";

/** Compare both travel limits without rounding distance or the privacy margin. Any negative or non-finite input, or overflowing sum, fails closed. */
export function withinMutualRadius(miles: number, margin: number, firstLimit: number, secondLimit: number): boolean {
  if (
    !Number.isFinite(miles) || miles < 0
    || !Number.isFinite(margin) || margin < 0
    || !Number.isFinite(firstLimit) || firstLimit < 0
    || !Number.isFinite(secondLimit) || secondLimit < 0
  ) return false;
  const adjusted = miles + margin;
  if (!Number.isFinite(adjusted)) return false;
  return withinAdjustedRadius(adjusted, firstLimit, secondLimit);
}

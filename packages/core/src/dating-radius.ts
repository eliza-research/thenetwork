import { withinAdjustedRadius } from "./generated/datingRadius.ts";

/** Compare both travel limits without rounding distance or the privacy margin. A negative or non-finite distance/margin fails closed. */
export function withinMutualRadius(miles: number, margin: number, firstLimit: number, secondLimit: number): boolean {
  if (!Number.isFinite(miles) || miles < 0 || !Number.isFinite(margin) || margin < 0) return false;
  if (!Number.isFinite(firstLimit) || firstLimit < 0 || !Number.isFinite(secondLimit) || secondLimit < 0) return false;
  return withinAdjustedRadius(miles + margin, firstLimit, secondLimit);
}

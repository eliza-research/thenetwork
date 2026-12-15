// The Network's enjoyment calibrator knots (read by attention.ts for every pack), moved verbatim from
// attention.ts. Data fitted on Network sim labels (seeds 101-104); every pack fits its own.
import type { Category } from "@thenetwork/core";

// Fitted constants shared by every pack through knotCalibrator's defaults:
// freeze them (and each knot) so one caller mutating the exported arrays
// cannot silently recalibrate every later run in the process.
const freezeKnots = (knots: [number, number][]): [number, number][] =>
  Object.freeze(knots.map((knot) => Object.freeze(knot))) as [number, number][];

export const DEFAULT_ENJOY_KNOTS: [number, number][] = freezeKnots([[0.3, 0.424], [0.382, 0.539], [0.427, 0.545], [0.443, 0.673], [0.488, 0.764]]);
export const DEFAULT_ENJOY_BY_CATEGORY: Partial<Record<Category, [number, number][]>> = Object.freeze({
  social: freezeKnots([[0.299, 0.486], [0.384, 0.497], [0.43, 0.532], [0.472, 0.723]]),
  romance: freezeKnots([[0.386, 0.714], [0.489, 0.809]]),
  hobby: freezeKnots([[0.355, 0.57], [0.426, 0.721], [0.504, 0.927]]),
  professional: freezeKnots([[0.335, 0.174], [0.393, 0.391], [0.455, 0.489]]),
});

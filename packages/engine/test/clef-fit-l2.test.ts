import { describe, expect, test } from "vitest";
import { L2_GRID, pickL2 } from "../src/packs/dating/clef-fit/fit.ts";

const cv = (losses: readonly number[]) => L2_GRID.map((l2, i) => ({ l2, logLoss: losses[i]! }));

describe("clef-fit l2 selection", () => {
  test("a chain of near-ties does not walk past the tie band", () => {
    // Each step is within 1e-4 of its neighbour, but 0.003 is 1.8e-4 worse than the best loss:
    // the strongest penalty within 1e-4 of the best is 0.001, not 0.003.
    expect(pickL2(cv([0, 0.00009, 0.00018, 1, 1, 1, 1]))).toBe(0.001);
    expect(pickL2(cv([0.69, 0.69002, 0.69004, 0.69006, 0.69008, 0.690099, 0.69012]))).toBe(0.1);
  });

  test("the strongest penalty inside the tie band wins, and only inside it", () => {
    expect(pickL2(cv([0, 0.000099, 1, 1, 1, 1, 1]))).toBe(0.001);
    expect(pickL2(cv([0, 0.0001, 1, 1, 1, 1, 1]))).toBe(0.0003);
    expect(pickL2(cv([0.00018, 0.00009, 0, 1, 1, 1, 1]))).toBe(0.003);
    expect(pickL2(cv([0.61, 0.61, 0.61, 0.6, 0.61, 0.61, 0.61]))).toBe(0.01);
    expect(pickL2(cv([0.69, 0.69, 0.69, 0.69, 0.69, 0.69, 0.69]))).toBe(0.3);
  });

  test("a fold with no usable pairs (Infinity loss) never wins over a finite loss", () => {
    expect(pickL2(cv([Infinity, 0.69, Infinity, Infinity, Infinity, Infinity, Infinity]))).toBe(0.001);
    expect(pickL2(cv([Infinity, Infinity, Infinity, Infinity, Infinity, Infinity, Infinity]))).toBe(0.3);
    expect(pickL2([])).toBe(0.01);
  });

  test("a NaN loss counts as Infinity instead of poisoning the selection", () => {
    expect(pickL2(cv([NaN, 0.69, NaN, NaN, NaN, NaN, NaN]))).toBe(0.001);
    expect(pickL2(cv([NaN, 0.69, 0.69005, 1, 1, 1, 1]))).toBe(0.003);
    expect(pickL2(cv([NaN, NaN, NaN, NaN, NaN, NaN, NaN]))).toBe(0.3);
  });
});

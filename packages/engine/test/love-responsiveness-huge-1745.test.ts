import { describe, expect, test } from "vitest";
import { responsiveness } from "../src/packs/love/score.ts";

const profile = (history: { yes: number; no: number; silent: number }) => ({ history }) as never;

describe("love responsiveness", () => {
  test("huge equal counts stay at one half instead of NaN", () => {
    expect(responsiveness(profile({ yes: 1e308, no: 1e308, silent: 0 }))).toBeCloseTo(0.5);
    expect(responsiveness(profile({ yes: 1e308, no: 0, silent: 0 }))).toBeCloseTo(1);
  });
  test("ordinary counts keep the smoothed rate", () => {
    expect(responsiveness(profile({ yes: 1, no: 1, silent: 0 }))).toBeCloseTo(0.475);
    expect(responsiveness(profile({ yes: 0, no: 0, silent: 0 }))).toBeCloseTo(0.45);
  });
});

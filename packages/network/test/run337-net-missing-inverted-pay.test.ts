import { describe, expect, test } from "vitest";
import { missing } from "../src/jobs.ts";

describe("net-missing-inverted-pay", () => {
  test("net-missing-inverted-pay", () => {
    const draft = (payMin: number, payMax: number) => ({ title: "barista", payMin, payMax, mode: "remote" }) as never;
    expect(missing(draft(200, 100))).toContain("pay");
    expect(missing(draft(NaN, 100))).toContain("pay");
    expect(missing(draft(100, 200))).not.toContain("pay");
    expect(missing(draft(5, 8))).toContain("pay"); expect(missing(draft(0, 0))).toContain("pay"); expect(missing(draft(100, 2000))).toContain("pay");
  });
});

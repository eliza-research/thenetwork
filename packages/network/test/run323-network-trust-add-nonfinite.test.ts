import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("network-trust-add-nonfinite", () => {
  test("network-trust-add-nonfinite", () => {
    const trust = new Trust(); trust.add("m" as never, 1000, "report_received", NaN); expect(trust.get("m" as never).score).toBe(0); expect(trust.get("m" as never).events).toEqual([]);
    const trust2 = new Trust(); trust2.add("m" as never, 1000, "report_received", 2); expect(trust2.get("m" as never).score).toBe(2);
  });
});

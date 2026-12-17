import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-side-donating", () => {
  test("net-extract-exchange-side-donating", () => {
    expect(validateUnderstood({ exchange: { side: "donating" } }).exchange?.side).toBe("offering");
    expect(validateUnderstood({ exchange: { side: "swap" } }).exchange?.side).toBe("swap");
    expect(validateUnderstood({ exchange: { side: "donating" } }).exchange?.priceCents).toBe(0); expect(validateUnderstood({ exchange: { side: "donating", priceCents: 500 } }).exchange?.priceCents).toBe(500); expect(validateUnderstood({ exchange: { side: "offering" } }).exchange?.priceCents).toBeUndefined(); expect(validateUnderstood({ exchange: { side: "seeking" } }).exchange?.side).toBe("seeking");
  });
});

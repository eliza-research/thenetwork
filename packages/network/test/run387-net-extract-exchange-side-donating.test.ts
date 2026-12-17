import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-side-donating", () => {
  test("net-extract-exchange-side-donating", () => {
    expect(validateUnderstood({ exchange: { side: "donating" } }).exchange?.side).toBe("offering");
    expect(validateUnderstood({ exchange: { side: "swap" } }).exchange?.side).toBe("swap");
  });
});

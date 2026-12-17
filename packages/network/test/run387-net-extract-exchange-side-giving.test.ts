import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-side-giving", () => {
  test("net-extract-exchange-side-giving", () => {
    expect(validateUnderstood({ exchange: { side: "giving" } }).exchange?.side).toBe("offering");
    expect(validateUnderstood({ exchange: { side: "swap" } }).exchange?.side).toBe("swap");
  });
});

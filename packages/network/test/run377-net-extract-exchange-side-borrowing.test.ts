import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-side-borrowing", () => {
  test("net-extract-exchange-side-borrowing", () => {
    expect(validateUnderstood({ exchange: { side: "borrowing" } }).exchange?.side).toBe("seeking");
    expect(validateUnderstood({ exchange: { side: "offering" } }).exchange?.side).toBe("offering");
  });
});

import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-side-requesting", () => {
  test("net-extract-exchange-side-requesting", () => {
    expect(validateUnderstood({ exchange: { side: "requesting" } }).exchange?.side).toBe("seeking");
    expect(validateUnderstood({ exchange: { side: "swap" } }).exchange?.side).toBe("swap");
  });
});

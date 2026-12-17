import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-side-wanting", () => {
  test("net-extract-exchange-side-wanting", () => {
    expect(validateUnderstood({ exchange: { side: "wanting" } }).exchange?.side).toBe("seeking");
    expect(validateUnderstood({ exchange: { side: "swap" } }).exchange?.side).toBe("swap");
  });
});

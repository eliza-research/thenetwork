import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-side-buying", () => {
  test("net-extract-exchange-side-buying", () => {
    expect(validateUnderstood({ exchange: { side: "buying" } }).exchange?.side).toBe("seeking");
    expect(validateUnderstood({ exchange: { side: "selling" } }).exchange?.side).toBe("offering");
  });
});

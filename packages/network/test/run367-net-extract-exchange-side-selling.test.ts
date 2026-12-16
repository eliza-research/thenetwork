import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-side-selling", () => {
  test("net-extract-exchange-side-selling", () => {
    expect(validateUnderstood({ exchange: { side: "selling" } }).exchange?.side).toBe("offering");
    expect(validateUnderstood({ exchange: { side: "seeking" } }).exchange?.side).toBe("seeking");
  });
});

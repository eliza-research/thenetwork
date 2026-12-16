import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-side-trading", () => {
  test("net-extract-exchange-side-trading", () => {
    expect(validateUnderstood({ exchange: { side: "trading" } }).exchange?.side).toBe("swap");
    expect(validateUnderstood({ exchange: { side: "seeking" } }).exchange?.side).toBe("seeking");
  });
});

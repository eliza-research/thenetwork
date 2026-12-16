import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-side-lending", () => {
  test("net-extract-exchange-side-lending", () => {
    expect(validateUnderstood({ exchange: { side: "lending" } }).exchange?.side).toBe("offering");
    expect(validateUnderstood({ exchange: { side: "seeking" } }).exchange?.side).toBe("seeking");
  });
});

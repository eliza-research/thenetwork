import { describe, expect, test } from "vitest";
import { reportKindOf } from "../src/reports.ts";
describe("reportKindOf wont stop", () => {
  test("won't stop contacting reads as harassment", () => {
    expect(reportKindOf("he won't stop texting me")).toBe("harassment");
    expect(reportKindOf("she will not stop calling")).toBe("harassment");
    expect(reportKindOf("he won't stop by the store")).toBe("other");
  });
});

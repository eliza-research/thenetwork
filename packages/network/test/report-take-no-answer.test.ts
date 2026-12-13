import { describe, expect, it } from "vitest";
import { reportKindOf } from "../src/reports.ts";
describe("reportKindOf take-no-for-an-answer", () => {
  it("reads it as harassment", () => {
    expect(reportKindOf("he wouldn't take no for an answer")).toBe("harassment");
    expect(reportKindOf("she refused to take no for an answer")).toBe("harassment");
    expect(reportKindOf("he wouldn't stop")).toBe("harassment");
  });
  it("controls: accepting a no is not a report", () => {
    expect(reportKindOf("he took no for an answer")).toBe("other");
  });
});

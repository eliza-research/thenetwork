import { describe, expect, test } from "vitest";
import { reportKindOf } from "../src/reports.ts";
describe("reportKindOf scam pronoun and dollar forms", () => {
  test("pronoun and dollar-amount asks read as scam", () => {
    expect(reportKindOf("he asked me to send him money")).toBe("scam");
    expect(reportKindOf("she asked me for $50")).toBe("scam");
    expect(reportKindOf("he asked me to send him the report")).toBe("other");
  });
});

import { describe, expect, test } from "vitest";
import { reportKindOf } from "../src/reports.ts";
describe("reportKindOf scam credential asks", () => {
  test("credential and cash asks read as scam", () => {
    for (const s of ["he asked me for $200", "she asked for my bank details", "he asked for a verification code", "she asked for my password", "he asked for money"]) {
      expect(reportKindOf(s), s).toBe("scam");
    }
  });
  test("controls: ordinary asks and negations are not scam", () => {
    expect(reportKindOf("he asked me for directions")).toBe("other");
    expect(reportKindOf("he never asked me for $200")).toBe("other");
  });
});

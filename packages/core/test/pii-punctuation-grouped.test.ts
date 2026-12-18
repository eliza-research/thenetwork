import { describe, expect, it } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("maskPii punctuation-grouped SSNs, card numbers and IBANs", () => {
  it.each([
    ["commas", ","],
    ["slashes", "/"],
    ["underscores", "_"],
    ["colons", ":"],
    ["semicolons", ";"],
    ["padded dashes", " - "],
    ["padded commas", " , "],
    ["padded slashes", " / "],
  ])("masks SSNs, card numbers and IBANs grouped with %s", (_label, separator) => {
    // Pasting from a CSV row, a table or a spreadsheet groups the same numbers
    // with commas, slashes, underscores, colons, semicolons or padded dashes;
    // the space/dot/dash-only masks left these whole (or, for underscores,
    // masked only a phone-shaped prefix and leaked the trailing digits).
    const ssn = ["123", "45", "6789"].join(separator);
    const card = ["4111", "1111", "1111", "1111"].join(separator);
    const iban = ["DE89", "3704", "0044", "0532", "0130", "00"].join(separator);
    expect(maskPii(`ssn ${ssn} here`)).toBe("ssn [REDACTED_SSN] here");
    expect(maskPii(`card ${card} here`)).toBe("card [number] here");
    expect(maskPii(`IBAN ${iban} here`)).toBe("IBAN [number] here");
  });

  it("keeps the short word after an IBAN", () => {
    // The trailing group must not swallow " here" (bare-space separator) or
    // ", here" (punctuation separator plus a letters-only word).
    expect(maskPii("IBAN DE89_3704_0044_0532_0130_00 here")).toBe("IBAN [number] here");
    expect(maskPii("IBAN DE89_3704_0044_0532_0130_00, here")).toBe("IBAN [number], here");
    expect(maskPii("IBAN DE89 3704 0044 0532 0130 00 here")).toContain(" here");
  });

  it("preserves year and date lists", () => {
    expect(maskPii("Years 1996, 2000, 2004, 2008")).toBe("Years 1996, 2000, 2004, 2008");
    expect(maskPii("Dates 2026/12/08 2026/12/09")).toBe("Dates 2026/12/08 2026/12/09");
    expect(maskPii("Dates 2026-12-08, 2026-12-09")).toBe("Dates 2026-12-08, 2026-12-09");
  });
});

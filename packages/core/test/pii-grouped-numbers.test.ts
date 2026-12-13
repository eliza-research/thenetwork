import { describe, expect, it } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("maskPii grouped card/account numbers and IBANs", () => {
  it("masks 15-19 digit space- and dash-grouped card/account numbers without leaking trailing digits", () => {
    expect(maskPii("card 4111 1111 1111 1111")).toBe("card [number]");
    expect(maskPii("acct 1234-5678-9012-3456")).toBe("acct [number]");
    expect(maskPii("card 4111–1111–1111–1111")).toBe("card [number]");
    expect(maskPii("amex 3782 822463 10005")).toBe("amex [number]");
    expect(maskPii("long 4111 1111 1111 1111 999")).toBe("long [number]");
  });

  it("masks spaced, hyphenated, and compact IBANs completely without leaking bank code or trailing digits", () => {
    expect(maskPii("IBAN DE89 3704 0044 0532 0130 00")).toBe("IBAN [number]");
    expect(maskPii("IBAN GB29 NWBK 6016 1331 9268 19")).toBe("IBAN [number]");
    expect(maskPii("IBAN FR76-3000-6000-0112-3456-7890-189")).toBe("IBAN [number]");
    expect(maskPii("IBAN NO93 8601 1117 947")).toBe("IBAN [number]");
    expect(maskPii("IBAN CH93 0076 2011 6238 5295 7")).toBe("IBAN [number]");
    expect(maskPii("iban de89370400440532013000")).toBe("iban [number]");
  });

  it.each([
    ["tabs", "\t"],
    ["dots", "."],
    ["double spaces", "  "],
    ["non-breaking spaces", "\u00a0"],
  ])("masks card numbers and IBANs grouped with %s", (_label, separator) => {
    const card = ["4111", "1111", "1111", "1111"].join(separator);
    const iban = ["DE89", "3704", "0044", "0532", "0130", "00"].join(separator);
    expect(maskPii(`Use card ${card}. Done!`)).toBe("Use card [number]. Done!");
    expect(maskPii(`Use IBAN ${iban}. Done!`)).toBe("Use IBAN [number]. Done!");
  });

  it("masks SSNs, card numbers and IBANs grouped one group per line", () => {
    expect(maskPii("ssn 123\n45\n6789")).toBe("ssn [REDACTED_SSN]");
    expect(maskPii("ssn 123\r\n45\r\n6789")).toBe("ssn [REDACTED_SSN]");
    expect(maskPii("ssn 123 \n45\n6789")).toBe("ssn [REDACTED_SSN]");
    expect(maskPii("ssn 123\n 45\n6789")).toBe("ssn [REDACTED_SSN]");
    expect(maskPii("ssn 123 \r\n 45 \r\n 6789")).toBe("ssn [REDACTED_SSN]");
    expect(maskPii("card 4111\n1111\n1111\n1111")).toBe("card [number]");
    expect(maskPii("IBAN DE89\n3704\n0044\n0532\n0130\n00")).toBe("IBAN [number]");
  });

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

  it("preserves year and ISO date lists with repeated spaces", () => {
    expect(maskPii("Years 1996    2000    2004    2008")).toBe("Years 1996    2000    2004    2008");
    expect(maskPii("Dates 2026-12-08    2026-12-09")).toBe("Dates 2026-12-08    2026-12-09");
    expect(maskPii("Years 1996, 2000, 2004, 2008")).toBe("Years 1996, 2000, 2004, 2008");
    expect(maskPii("Dates 2026/12/08 2026/12/09")).toBe("Dates 2026/12/08 2026/12/09");
    expect(maskPii("Dates 2026-12-08, 2026-12-09")).toBe("Dates 2026-12-08, 2026-12-09");
  });

  it("preserves ZIP codes, ISO dates, SSNs, phone labels, and long ungrouped runs", () => {
    expect(maskPii("zip 10001 on 2026-12-08")).toBe("zip 10001 on 2026-12-08");
    expect(maskPii("ssn 123-45-6789")).toBe("ssn [REDACTED_SSN]");
    expect(maskPii("call 415 555 2671")).toBe("call [phone]");
    expect(maskPii("call +44 7911 123456")).toBe("call [phone]");
    expect(maskPii("order 123456")).toBe("order [number]");
    expect(maskPii("ref 12345678901234567890")).toBe("ref [number]");
    expect(maskPii("ref 1234567890123456789012")).toBe("ref [number]");
  });
});

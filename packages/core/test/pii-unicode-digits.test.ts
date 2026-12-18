import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("maskPii numbers written in non-ASCII digits", () => {
  test("masks an SSN in Arabic-Indic and Devanagari digits", () => {
    expect(maskPii("ssn ١٢٣-٤٥-٦٧٨٩ here")).toBe("ssn [REDACTED_SSN] here");
    expect(maskPii("ssn १२३-४५-६७८९ here")).toBe("ssn [REDACTED_SSN] here");
  });

  test("masks a long digit run in non-ASCII digits", () => {
    expect(maskPii("order ١٢٣٤٥٦٧٨٩ done")).toBe("order [number] done");
    expect(maskPii("order ๑๒๓๔๕๖๗๘๙ done")).toBe("order [number] done");
  });

  test("keeps non-ASCII digits that are not a masked number", () => {
    expect(maskPii("order ٣ items for ٢٠٢٦-١٢-١١")).toBe("order ٣ items for ٢٠٢٦-١٢-١١");
  });
});

import { describe, expect, it } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("maskPii slash-grouped numbers", () => {
  it("masks a slash-grouped SSN and card number", () => {
    expect(maskPii("ssn 123/45/6789")).toBe("ssn [REDACTED_SSN]");
    expect(maskPii("card 4111/1111/1111/1111")).toBe("card [number]");
  });
  it("still preserves a slash year list and a short date", () => {
    expect(maskPii("Years 1996/2000/2004/2008")).toBe("Years 1996/2000/2004/2008");
    expect(maskPii("on 12/25/2026")).toBe("on 12/25/2026");
  });
});

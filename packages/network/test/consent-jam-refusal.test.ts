import { describe, expect, test } from "vitest";
import { consentOf, parseYesNo } from "../src/classify.ts";

describe("consent jam refusal", () => {
  test('"not my jam" reads as a refusal like "not my thing"', () => {
    expect(parseYesNo("not my jam")).toBe("no");
    expect(consentOf("not my jam").why).toBe("refusal");
  });

  test("jam as a favourite is not a refusal", () => {
    expect(parseYesNo("that's my jam")).not.toBe("no");
  });

  test("neighbouring refusals keep their readings", () => {
    expect(parseYesNo("not my thing")).toBe("no");
    expect(parseYesNo("not my cup of tea")).toBe("no");
    expect(parseYesNo("i'll skip")).toBe("no");
    expect(parseYesNo("not happening")).toBe("no");
  });
});

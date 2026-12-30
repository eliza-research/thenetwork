import { describe, expect, test } from "vitest";
import { consentOf, parseYesNo } from "../src/classify.ts";

describe("consent vocative address", () => {
  const refused = [
    "no señor",
    "no señora",
    "no señorita",
    "No señor.",
    "no señor, gracias",
    "no mate",
    "no mate, sorry",
  ];
  for (const text of refused) {
    test(`"${text}" reads as a refusal`, () => {
      expect(parseYesNo(text)).toBe("no");
      expect(consentOf(text).why).toBe("refusal");
    });
  }

  test("the address word alone, or glued to another word, is not an answer", () => {
    expect(parseYesNo("señor")).toBe("unclear");
    expect(parseYesNo("mate")).toBe("unclear");
    expect(parseYesNo("no senorx")).toBe("unclear");
    expect(parseYesNo("no heavy networking")).toBe("unclear");
  });

  test("si + verb stays a condition, not a yes", () => {
    expect(parseYesNo("si puedes")).toBe("unclear");
    expect(parseYesNo("si quieres")).toBe("unclear");
  });

  test("sí señor never refuses or counters", () => {
    // The yes completes when the core reader learns the same address word (#26324);
    // until then the shared reader holds it at unclear. It must never read as a refusal.
    const answer = parseYesNo("sí señor");
    expect(answer).not.toBe("no");
    expect(answer).not.toBe("counter");
  });

  test("neighbouring address forms keep their readings", () => {
    expect(parseYesNo("no sir")).toBe("no");
    expect(parseYesNo("sí claro")).toBe("yes");
    expect(parseYesNo("no gracias")).toBe("no");
  });
});

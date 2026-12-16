import { describe, expect, test } from "vitest";
import { headlineLeadOf, headlineTailOf } from "../src/components/Headline.tsx";

describe("ui-headline-padded-lead-tail", () => {
  test("ui-headline-padded-lead-tail", () => {
    expect(headlineLeadOf("  Meet your   ")).toBe("Meet your "); expect(headlineTailOf("   friends  ")).toBe(" friends");
    expect(headlineLeadOf("   ")).toBe(""); expect(headlineTailOf("   ")).toBe(""); expect(headlineLeadOf("Meet your ")).toBe("Meet your ");
  });
});

import { describe, expect, test } from "vitest";
import { disclosureSummaryOf } from "../src/components/Disclosure.tsx";

describe("ui-disclosure-padded-summary", () => {
  test("ui-disclosure-padded-summary", () => {
    expect(disclosureSummaryOf("  Details  ")).toBe("Details");
    expect(disclosureSummaryOf("Details")).toBe("Details"); expect(disclosureSummaryOf("History")).toBe("History");
  });
});

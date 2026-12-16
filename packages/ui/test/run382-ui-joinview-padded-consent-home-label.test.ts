import { describe, expect, test } from "vitest";
import { joinHomeLabelOf, joinConsentTextOf } from "../src/components/JoinView.tsx";

describe("ui-joinview-padded-consent-home-label", () => {
  test("ui-joinview-padded-consent-home-label", () => {
    expect(joinConsentTextOf("  I agree to texts  ")).toBe("I agree to texts"); expect(joinHomeLabelOf("  Back to peon.biz  ")).toBe("Back to peon.biz");
    expect(joinHomeLabelOf("   ")).toBe("Back home"); expect(joinConsentTextOf("I agree")).toBe("I agree");
  });
});

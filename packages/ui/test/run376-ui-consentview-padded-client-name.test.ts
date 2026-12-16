import { describe, expect, test } from "vitest";
import { consentClientOf } from "../src/components/ConsentView.tsx";

describe("ui-consentview-padded-client-name", () => {
  test("ui-consentview-padded-client-name", () => {
    expect(consentClientOf("  Sam Assistant  ")).toBe("Sam Assistant");
    expect(consentClientOf(null)).toBe("An unnamed assistant"); expect(consentClientOf("   ")).toBe("An unnamed assistant"); expect(consentClientOf("Sam Assistant")).toBe("Sam Assistant");
  });
});

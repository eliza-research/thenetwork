import { describe, expect, test } from "vitest";
import { consentRedirectHostOf, consentRidOf } from "../src/components/ConsentView.tsx";

describe("ui-consentview-padded-rid-redirect-host", () => {
  test("ui-consentview-padded-rid-redirect-host", () => {
    expect(consentRidOf("  req-1  ")).toBe("req-1"); expect(consentRedirectHostOf("  peon.biz  ")).toBe("peon.biz");
    expect(consentRidOf("req-1")).toBe("req-1"); expect(consentRedirectHostOf("   ")).toBe("");
  });
});

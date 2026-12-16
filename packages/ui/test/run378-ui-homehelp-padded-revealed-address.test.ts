import { describe, expect, test } from "vitest";
import { revealedAddressOf } from "../src/components/HomeHelpPageView.tsx";

describe("ui-homehelp-padded-revealed-address", () => {
  test("ui-homehelp-padded-revealed-address", () => {
    expect(revealedAddressOf("  12 Bedford Ave  ")).toBe("12 Bedford Ave");
    expect(revealedAddressOf("   ")).toBe("No address shown."); expect(revealedAddressOf("12 Bedford Ave")).toBe("12 Bedford Ave");
  });
});

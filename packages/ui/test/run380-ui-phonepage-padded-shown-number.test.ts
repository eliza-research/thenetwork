import { describe, expect, test } from "vitest";
import { shownNumberOf } from "../src/components/PhonePageView.tsx";

describe("ui-phonepage-padded-shown-number", () => {
  test("ui-phonepage-padded-shown-number", () => {
    expect(shownNumberOf("  ••• 0100  ")).toBe("••• 0100");
    expect(shownNumberOf("   ")).toBe("your new number"); expect(shownNumberOf("••• 0100")).toBe("••• 0100");
  });
});

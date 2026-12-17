import { describe, expect, test } from "vitest";
import { phoneInputLabelOf } from "../src/components/PhoneInput.tsx";

describe("ui-phoneinput-padded-aria-label", () => {
  test("ui-phoneinput-padded-aria-label", () => {
    expect(phoneInputLabelOf("  Phone number  ")).toBe("Phone number");
    expect(phoneInputLabelOf("   ")).toBeUndefined(); expect(phoneInputLabelOf(undefined)).toBeUndefined(); expect(phoneInputLabelOf("Phone number")).toBe("Phone number");
  });
});

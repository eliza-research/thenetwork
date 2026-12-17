import { describe, expect, test } from "vitest";
import { disclosureLabelOf, disclosureRoleOf } from "../src/components/Disclosure.tsx";

describe("ui-disclosure-padded-aria-label", () => {
  test("ui-disclosure-padded-aria-label", () => {
    expect(disclosureLabelOf("  More detail  ")).toBe("More detail"); expect(disclosureRoleOf("More detail", undefined)).toBe("region"); expect(disclosureRoleOf("   ", undefined)).toBeUndefined(); expect(disclosureRoleOf("More detail", "group")).toBe("group");
    expect(disclosureLabelOf("   ")).toBeUndefined(); expect(disclosureLabelOf(undefined)).toBeUndefined(); expect(disclosureLabelOf("More detail")).toBe("More detail");
  });
});

import { describe, expect, test } from "vitest";
import { memberLinkLabelOf } from "../src/components/console/SubjectLink.tsx";

describe("ui-memberlink-padded-aria-label", () => {
  test("ui-memberlink-padded-aria-label", () => {
    expect(memberLinkLabelOf("  Maya  ")).toBe("Maya");
    expect(memberLinkLabelOf("   ")).toBeUndefined(); expect(memberLinkLabelOf(undefined)).toBeUndefined(); expect(memberLinkLabelOf("Maya")).toBe("Maya");
  });
});

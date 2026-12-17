import { describe, expect, test } from "vitest";
import { opportunityLinkLabelOf } from "../src/components/console/SubjectLink.tsx";

describe("ui-opportunitylink-padded-aria-label", () => {
  test("ui-opportunitylink-padded-aria-label", () => {
    expect(opportunityLinkLabelOf("  Maya  ")).toBe("Maya");
    expect(opportunityLinkLabelOf("   ")).toBeUndefined(); expect(opportunityLinkLabelOf(undefined)).toBeUndefined(); expect(opportunityLinkLabelOf("Maya")).toBe("Maya");
  });
});

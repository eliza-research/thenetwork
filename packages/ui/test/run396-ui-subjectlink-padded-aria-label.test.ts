import { describe, expect, test } from "vitest";
import { subjectLinkLabelOf } from "../src/components/console/SubjectLink.tsx";

describe("ui-subjectlink-padded-aria-label", () => {
  test("ui-subjectlink-padded-aria-label", () => {
    expect(subjectLinkLabelOf("  Maya  ")).toBe("Maya");
    expect(subjectLinkLabelOf("   ")).toBeUndefined(); expect(subjectLinkLabelOf(undefined)).toBeUndefined(); expect(subjectLinkLabelOf("Maya")).toBe("Maya");
  });
});

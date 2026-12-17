import { describe, expect, test } from "vitest";
import { venueLinkLabelOf } from "../src/components/console/SubjectLink.tsx";

describe("ui-venuelink-padded-aria-label", () => {
  test("ui-venuelink-padded-aria-label", () => {
    expect(venueLinkLabelOf("  Show venue  ")).toBe("Show venue");
    expect(venueLinkLabelOf("   ")).toBeUndefined(); expect(venueLinkLabelOf(undefined)).toBeUndefined(); expect(venueLinkLabelOf("Show venue")).toBe("Show venue");
  });
});

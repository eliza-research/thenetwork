import { describe, expect, test } from "vitest";
import { areaLinkLabelOf } from "../src/components/console/SubjectLink.tsx";

describe("ui-arealink-padded-aria-label", () => {
  test("ui-arealink-padded-aria-label", () => {
    expect(areaLinkLabelOf("  Maya  ")).toBe("Maya");
    expect(areaLinkLabelOf("   ")).toBeUndefined(); expect(areaLinkLabelOf(undefined)).toBeUndefined(); expect(areaLinkLabelOf("Maya")).toBe("Maya");
  });
});

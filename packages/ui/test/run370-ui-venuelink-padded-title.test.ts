import { describe, expect, test } from "vitest";
import { venueLinkTitleOf } from "../src/components/console/SubjectLink.tsx";

describe("ui-venuelink-padded-title", () => {
  test("ui-venuelink-padded-title", () => {
    expect(venueLinkTitleOf("  Show on the map  ")).toBe("Show on the map");
    expect(venueLinkTitleOf("Show on the map")).toBe("Show on the map"); expect(venueLinkTitleOf("   ")).toBe("Show on the map"); expect(venueLinkTitleOf(undefined)).toBe("Show on the map");
  });
});

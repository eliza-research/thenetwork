import { describe, expect, test } from "vitest";
import { VenueLink } from "../src/components/console/SubjectLink.tsx";

describe("ui-venuelink-blank-children", () => {
  test("ui-venuelink-blank-children", () => {
    { expect(VenueLink({ onShow: () => {}, children: "   " })).toBeNull(); expect(VenueLink({ onShow: () => {}, children: " ", "aria-label": "  " })).toBeNull(); }
    { expect(JSON.stringify(VenueLink({ onShow: () => {}, children: "Central Park" }))).toContain("Central Park"); }
  });
});

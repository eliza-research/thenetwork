import { describe, expect, test } from "vitest";
import { VenueLink } from "../src/components/console/SubjectLink.tsx";

describe("ui-venuelink-blank-title", () => {
  test("ui-venuelink-blank-title", () => {
    { expect(JSON.stringify(VenueLink({ onShow: () => {}, title: "   ", children: "Central Park" }))).toContain("Show on the map"); }
    { expect(JSON.stringify(VenueLink({ onShow: () => {}, title: "Fly to venue", children: "Central Park" }))).toContain("Fly to venue"); }
  });
});

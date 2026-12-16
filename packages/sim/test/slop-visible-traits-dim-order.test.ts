import { expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/slop/visible.ts";
import type { SlopSnapshot } from "../src/apps/slop/snapshot.ts";

const snapshotWith = (tags: string[]) => ({
  now: 0,
  members: [{ id: "m1", name: "M", age: 30, homeCity: "nyc", state: "normal", prefs: { romanceOptIn: true } }],
  facets: [{ id: "f1", memberId: "m1", kind: "preference", value: "their type (stated)", tags, scope: "agent_private", provenance: "stated", confidence: 1 }],
  presence: [],
}) as unknown as SlopSnapshot;

test("visible trait vectors are read in dimension order, not tag order", () => {
  const reversed = [
    "slop:wants:homebody=+0.90", "slop:wants:ambitious=+0.40", "slop:wants:artsy=+0.30",
    "slop:wants:intellectual=+0.20", "slop:wants:adventurous=+0.10",
    "slop:self:homebody=-0.50", "slop:self:ambitious=-0.40", "slop:self:artsy=-0.30",
    "slop:self:intellectual=-0.20", "slop:self:adventurous=-0.10",
  ];
  const profile = visibleProfiles(snapshotWith(reversed)).get("m1")!;
  // TASTE_DIMS order: adventurous, intellectual, artsy, ambitious, homebody.
  expect(profile.wantsTraits).toEqual([0.1, 0.2, 0.3, 0.4, 0.9]);
  expect(profile.selfTraits).toEqual([-0.1, -0.2, -0.3, -0.4, -0.5]);

  const duplicated = [...reversed.slice(0, 4), "slop:wants:homebody=+0.90"];
  expect(visibleProfiles(snapshotWith(duplicated)).get("m1")!.wantsTraits).toBeUndefined();
});

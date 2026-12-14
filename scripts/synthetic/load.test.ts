import { describe, expect, test } from "vitest";
import { toSnapshot, type PublicData } from "./load.ts";

const NOW = 1_000_000;
const member = (id: string) => ({
  synthetic: true, id, name: id, homeCity: "sf", state: "normal",
  prefs: { categoriesOptIn: ["social"], quietHours: [22, 7], romanceOptIn: false, formats: ["one_to_one"], maxTravelMinutes: 30, onlyWhenAsked: false },
  joinedAt: 0, age: 30, unansweredProactive: 0, segment: "adult",
  profile: { pronouns: "they/them", neighborhood: "Mission", bio: "bio", bioSource: "summary", voice: { style: "plain", samples: [] }, contact: { phone: "+1-415-555-0100", email: "a@example.com" }, enrichment: "template", chatMessages: 0 },
});
const edge = (createdAt: number) => ({ synthetic: true, from: "a", to: "b", type: "vouched_for", strength: 0.8, explicit: true, createdAt, relation: "vouch" });

function data(edges: ReturnType<typeof edge>[]): PublicData {
  return {
    manifest: { snapshotNow: NOW }, members: [member("a"), member("b")],
    facets: [], intents: [], presence: [], edges,
  } as unknown as PublicData;
}

describe("toSnapshot edge as-of filtering", () => {
  test("edges created after the snapshot time are excluded, edges at/before it are kept", () => {
    const snap = toSnapshot(data([edge(NOW - 1), edge(NOW), edge(NOW + 1)]));
    expect(snap.edges.map(e => e.createdAt)).toEqual([NOW - 1, NOW]);
  });

  test("an explicit earlier `now` excludes edges created after it", () => {
    const snap = toSnapshot(data([edge(NOW - 10), edge(NOW - 1)]), { now: NOW - 5 });
    expect(snap.edges.map(e => e.createdAt)).toEqual([NOW - 10]);
  });
});

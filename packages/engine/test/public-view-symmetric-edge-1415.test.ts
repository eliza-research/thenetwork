import { describe, expect, test } from "vitest";
import { buildPublicView } from "../src/packs/network/judgeContext.ts";

const now = Date.UTC(2026, 11, 20, 12);
const member = (id: string) => ({
  id, age: 30, homeCity: "nyc", state: "open", joinedAt: now,
  prefs: { formats: [], categoriesOptIn: [], romanceOptIn: false, maxTravelMinutes: 30, onlyWhenAsked: false },
});
const view = (edges: { from: string; to: string; type: string }[]) => buildPublicView(
  { now, members: [member("a"), member("b")], facets: [], intents: [], presence: [], edges } as never,
  { participants: ["a", "b"], roles: {}, kind: "intro", category: "social", objective: "meet", city: "nyc", window: { start: now, end: now + 86_400_000 } } as never,
);

describe("buildPublicView symmetric edges", () => {
  test("a knows edge both ways is one relationship; blocked stays directional", () => {
    expect(view([
      { from: "a", to: "b", type: "knows" },
      { from: "b", to: "a", type: "knows" },
    ]).relationships).toEqual([{ a: "P1", b: "P2", type: "knows" }]);
    expect(view([
      { from: "a", to: "b", type: "blocked" },
      { from: "b", to: "a", type: "blocked" },
    ]).relationships).toHaveLength(2);
  });
});

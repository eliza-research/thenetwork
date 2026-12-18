import { describe, expect, test } from "vitest";
import { careerSeats } from "../src/packs/career/seats.ts";

const owner = { id: "owner1", name: "Owner", homeCity: "nyc", state: "open", prefs: {}, joinedAt: 1, age: 30, unansweredProactive: 0 } as any;
const posting = (details: string) => ({
  id: "p1", memberId: "owner1", objective: "Hire", category: "professional",
  details, horizonDays: 90, status: "active", createdAt: 2,
}) as any;
const snapshot = (details: string) => ({
  members: [owner], facets: [], intents: [posting(details), posting(details)], presence: [], edges: [],
}) as any;

describe("careerSeats: a duplicated posting intent", () => {
  test("projects one job seat, not two members with the same id", () => {
    const out = careerSeats(snapshot("career:job"));
    expect(out.members.filter((m: any) => m.id === "job:p1")).toHaveLength(1);
    expect(out.facets.filter((f: any) => f.id === "job:p1:openings")).toHaveLength(1);
    expect(out.intents.filter((i: any) => i.memberId === "job:p1")).toHaveLength(1);
  });

  test("projects one gig seat, not two members with the same id", () => {
    const out = careerSeats(snapshot("career:gig"));
    expect(out.members.filter((m: any) => m.id === "gig:p1")).toHaveLength(1);
    expect(out.facets.filter((f: any) => f.id === "gig:p1:openings")).toHaveLength(1);
    expect(out.intents.filter((i: any) => i.memberId === "gig:p1")).toHaveLength(1);
  });
});

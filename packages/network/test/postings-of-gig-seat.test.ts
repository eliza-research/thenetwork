import { describe, expect, test } from "vitest";
import { postingsOf } from "../src/jobs.ts";

const snap = {
  members: [
    { id: "job:p1", seatOwner: "mgr" },
    { id: "gig:g1", seatOwner: "mgr" },
  ],
  intents: [
    { memberId: "job:p1", objective: "Hire: Data Analyst", details: "peon:job", status: "active" },
    { memberId: "gig:g1", objective: "Gig: Move a sofa", details: "peon:gig", status: "active" },
  ],
  facets: [
    { id: "job:p1:openings", tags: ["peon:openings:2"] },
    { id: "gig:g1:openings", tags: ["peon:openings:1"] },
  ],
} as never;

describe("postingsOf gig seat", () => {
  test("lists job postings only, not the manager's gig seats", () => {
    expect(postingsOf(snap, "mgr")).toEqual([
      { id: "p1", seat: "job:p1", title: "Data Analyst", active: true, openings: 2 },
    ]);
  });

  test("still lists nothing for another manager", () => {
    expect(postingsOf(snap, "other")).toEqual([]);
  });
});

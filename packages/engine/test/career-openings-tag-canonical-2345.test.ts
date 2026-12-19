import { describe, expect, test } from "vitest";
import { careerSeats } from "../src/packs/career/seats.ts";

const snapWithOpenings = (openingsTag: string) => ({
  members: [{ id: "owner", age: 30, state: "open" }],
  facets: [{ id: "f1", memberId: "owner", tags: ["career:posting:p1", openingsTag] }],
  intents: [{ id: "p1", memberId: "owner", category: "professional", details: "career:job", status: "active", createdAt: 0 }],
  presence: [],
  edges: [],
});

const seatOpenings = (openingsTag: string): string[] => {
  const out = careerSeats(snapWithOpenings(openingsTag) as never) as { facets: { id: string; tags: string[] }[] };
  return out.facets.find(f => f.id === "job:p1:openings")!.tags;
};

describe("careerSeats openings tag", () => {
  test("a hex, decimal or empty openings value is not a headcount", () => {
    expect(seatOpenings("career:openings:0x10")).toContain("career:openings:1");
    expect(seatOpenings("career:openings:3.0")).toContain("career:openings:1");
    expect(seatOpenings("career:openings:")).toContain("career:openings:1");
  });

  test("a plain count still sets the seat capacity", () => {
    expect(seatOpenings("career:openings:3")).toContain("career:openings:3");
    expect(seatOpenings("career:openings:0")).toContain("career:openings:0");
  });
});

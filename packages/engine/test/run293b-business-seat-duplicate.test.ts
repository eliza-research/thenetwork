import { describe, expect, test } from "vitest";
import { businessSeats } from "../src/packs/business/seats.ts";

describe("businessSeats duplicate posting", () => {
  test("the same posting intent twice yields one seat member", () => {
    const owner = { id: "owner-1", age: 30, state: "normal" };
    const posting = {
      id: "posting-1",
      memberId: "owner-1",
      category: "professional",
      details: "peon:job",
      status: "active",
      createdAt: 1000,
    };
    const snap = {
      members: [owner],
      facets: [],
      intents: [posting, { ...posting }],
      presence: [],
      edges: [],
    };
    const out = businessSeats(snap as never) as unknown as { members: { id: string }[] };
    expect(out.members.filter((m) => m.id === "job:posting-1")).toHaveLength(1);
  });
});

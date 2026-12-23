import { describe, expect, it } from "vitest";
import type { GameSource } from "../src/sources/game.ts";
import { rowsFromGame } from "./writer.ts";

describe("apps/observatory/db/writer hardening", () => {
  it("normalizes non-finite timestamps to null, deduplicates participations, and guards prototype keys in status/enjoyment", () => {
    const members = new Map([
      [
        "toString",
        {
          id: "toString",
          name: "Alex",
          city: "nyc",
          joined: true,
          state: "open",
          joinedAt: Number.NaN,
          declined: false,
        },
      ],
      [
        "alt-1",
        {
          id: "alt-1",
          name: "Sam",
          city: "nyc",
          joined: true,
          state: "open",
          joinedAt: Number.POSITIVE_INFINITY,
          declined: false,
        },
      ],
    ]);

    const opps = new Map([
      [
        "opp-1",
        {
          id: "opp-1",
          kind: "intro",
          state: "probing",
          source: "live",
          generator: "test",
          city: "nyc",
          objective: "coffee",
          score: 0.8,
          explanations: {},
          exploration: false,
          participants: ["toString", "toString"],
          alternates: ["alt-1", "alt-1", "toString"],
          status: {},
          enjoyment: {},
          meetingAt: Number.NaN,
          createdAt: Number.NaN,
          updatedAt: Number.POSITIVE_INFINITY,
        },
      ],
    ]);

    const game = {
      app: "ntwrk",
      store: {
        members,
        edges: new Map(),
        opps,
        runs: [],
      },
      world: {
        snapshot: () => ({
          members: [],
          facets: [],
          intents: [],
          presence: [],
        }),
        personaList: () => [],
        channel: { all: () => [] },
        records: [
          {
            type: "feedback",
            memberId: "toString",
            proposalId: "opp-1",
            text: "nice",
            t: Number.NaN,
          },
        ],
      },
      selectedCity: () => "nyc",
    } as unknown as GameSource;

    const rows = rowsFromGame(game);

    // Non-finite timestamps become null instead of Invalid Date
    expect(rows.members.every(m => m.joined_at === null)).toBe(true);
    expect(rows.opportunities[0]?.created_at).toBeNull();
    expect(rows.opportunities[0]?.updated_at).toBeNull();
    expect(rows.opportunities[0]?.meeting_at).toBeNull();

    // Duplicate participants & alternates deduplicated cleanly
    expect(rows.participations).toHaveLength(2);
    expect(rows.participations.map(p => [p.member_id, p.role])).toEqual([
      ["toString", "participant"],
      ["alt-1", "alternate"],
    ]);
    // Prototype-named member ID gets default status & null enjoyment instead of Object.prototype.toString
    expect(rows.participations[0]?.status).toBe("pending");
    expect(rows.participations[0]?.enjoyment).toBeNull();

    // Feedback uses own-property enjoyment lookup and null timestamp for NaN
    expect(rows.feedback[0]?.sentiment).toBeNull();
    expect(rows.feedback[0]?.would_meet_again).toBeNull();
    expect(rows.feedback[0]?.at).toBeNull();
  });

  it("normalizes finite out-of-range Date timestamps to null instead of Invalid Date", () => {
    const members = new Map([
      [
        "m-overflow",
        {
          id: "m-overflow",
          name: "Overflow",
          city: "nyc",
          joined: true,
          state: "open",
          joinedAt: 8_640_000_000_000_001,
          declined: false,
        },
      ],
      [
        "m-underflow",
        {
          id: "m-underflow",
          name: "Underflow",
          city: "nyc",
          joined: true,
          state: "open",
          joinedAt: -8_640_000_000_000_001,
          declined: false,
        },
      ],
    ]);
    const game = {
      app: "ntwrk",
      store: { members, edges: new Map(), opps: new Map(), runs: [] },
      world: {
        snapshot: () => ({ members: [], facets: [], intents: [], presence: [] }),
        personaList: () => [],
        channel: { all: () => [] },
        records: [],
      },
      selectedCity: () => "nyc",
    } as unknown as GameSource;

    const rows = rowsFromGame(game);
    expect(rows.members).toHaveLength(2);
    expect(rows.members.every(m => m.joined_at === null)).toBe(true);
  });
});

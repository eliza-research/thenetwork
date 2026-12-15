import { describe, expect, test } from "vitest";
import { standingKey } from "../src/match/standing.ts";

describe("eng-standing-key-blank-member", () => {
  test("eng-standing-key-blank-member", () => {
    expect(standingKey({ memberId: " m1 ", lane: "Friend", side: "Peer" } as never)).toBe(standingKey({ memberId: "m1", lane: "Friend", side: "Peer" } as never));
    expect(standingKey({ memberId: "m2", lane: "Friend", side: "Peer" } as never)).not.toBe(standingKey({ memberId: "m1", lane: "Friend", side: "Peer" } as never));
  });
});

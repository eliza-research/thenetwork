import { describe, expect, test } from "vitest";
import { sortCapitalEventsForReplay } from "../src/capital.ts";

describe("net-capital-replay-tie-id", () => {
  test("net-capital-replay-tie-id", () => {
    const ev = (id: string) => ({ id, t: 1000, type: "review_completed", member: "a", items: 1 }) as never;
    expect(sortCapitalEventsForReplay([ev("b"), ev("a")]).map(e => e.id)).toEqual(["a", "b"]);
    expect(sortCapitalEventsForReplay([ev("a"), ev("b")]).map(e => e.id)).toEqual(["a", "b"]);
    const evX = { id: "z", t: NaN, type: "member_joined" } as never; const evY = { id: "a", t: 0, type: "fraud_confirmed" } as never; const evZ = { id: "b", t: 10, type: "member_joined" } as never; for (const perm of [[evX, evY, evZ], [evY, evZ, evX], [evZ, evX, evY]]) expect(sortCapitalEventsForReplay(perm as never[]).map(e => e.id)).toEqual(["a", "b", "z"]);
  });
});

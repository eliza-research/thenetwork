import { describe, expect, test } from "vitest";
import { requiredPairValues } from "../src/filters.ts";
const world = {
  match: {
    profileIn: (id: string, lane: string) => ({ id: `p:${id}`, memberId: id, lane, side: "Peers" }),
    value: (a: { memberId: string }, b: { memberId: string }) => (a.memberId === b.memberId ? 99 : 7),
  },
} as never;
const seats = (participants: string[]) => ({ participants, lane: "Friend" }) as never;
describe("requiredPairValues deduplication", () => {
  test("a duplicated participant adds no self-pair and no doubled pair", () => {
    expect(requiredPairValues(world, seats(["a", "a", "b"]))).toEqual([7]);
    expect(requiredPairValues(world, seats(["a", "a"]))).toBeNull();
    expect(requiredPairValues(world, seats(["a", "b"]))).toEqual([7]);
  });
});

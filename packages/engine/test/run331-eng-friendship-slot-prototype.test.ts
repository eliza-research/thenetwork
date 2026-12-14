import { describe, expect, test } from "vitest";
import { friendshipInfo } from "../src/packs/friendship/info.ts";

describe("eng-friendship-slot-prototype", () => {
  test("eng-friendship-slot-prototype", () => {
    const world = { input: { facets: [{ memberId: "f1", scope: "matchable", tags: ["friends:free:constructor"] }] }, ids: ["f1"], canonical: (id: string) => id, now: 0, get: () => ({ m: { homeCity: "nyc", joinedAt: 0 }, presence: [] }) }; expect(friendshipInfo(world as never).get("f1" as never)!.standing).toEqual([]);
    const world2 = { input: { facets: [{ memberId: "f1", scope: "matchable", tags: ["friends:free:fri_eve"] }] }, ids: ["f1"], canonical: (id: string) => id, now: 0, get: () => ({ m: { homeCity: "nyc", joinedAt: 0 }, presence: [] }) }; expect(friendshipInfo(world2 as never).get("f1" as never)!.standing).toHaveLength(1);
  });
});

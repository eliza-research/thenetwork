import { describe, expect, test } from "vitest";
import { friendshipInfo } from "../src/packs/friendship/info.ts";

describe("friendshipInfo often neighborhoods", () => {
  test("a neighborhood named by two presence rows is listed once", () => {
    const world = {
      ids: ["m1"], now: 0,
      canonical: (id: string) => id,
      get: () => ({
        m: { homeCity: "nyc", joinedAt: 0 },
        presence: [
          { city: "nyc", type: "home", areas: ["Chelsea", "Williamsburg", "Williamsburg"] },
          { city: "nyc", type: "routine", areas: ["Williamsburg", "Astoria"] },
        ],
      }),
      input: { facets: [] },
    };
    const info = friendshipInfo(world as never).get("m1" as never);
    expect(info?.often.map(n => n.id)).toEqual(["williamsburg", "astoria"]);
  });
});

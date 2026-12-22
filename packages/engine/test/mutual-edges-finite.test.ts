import { describe, expect, test } from "vitest";
import { mutualEdges } from "../src/match/search.ts";

describe("mutualEdges self/non-finite entries", () => {
  test("self-edges and NaN values are dropped, finite mutual edges kept", () => {
    const profile = (id: string) => ({ id }) as never;
    const edges = mutualEdges([
      { profile: profile("a"), result: { kept: [
        { profile: profile("a"), value: 10 },
        { profile: profile("b"), value: Number.NaN },
        { profile: profile("c"), value: 42 },
      ] } },
    ] as never);
    expect(edges).toEqual([{ a: "a", b: "c", value: 42, key: edges[0]!.key }]);
  });
});
